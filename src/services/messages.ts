import { MongoServerError, ObjectId, type Filter } from "mongodb";
import type { Author, Collections, MessageDoc, RoomDoc } from "../db/mongo.js";

export const REACTIONS = ["👍", "❤️", "😂", "🎉", "😮", "🙏"] as const;
export type Reaction = (typeof REACTIONS)[number];
export const MAX_MESSAGE_LENGTH = 2000;

export type PublicMessage = {
  id: string;
  clientId: string;
  author: Author;
  text: string;
  createdAt: string;
  editedAt: string | null;
  deleted: boolean;
  reactions: Record<string, string[]>;
};

export const toPublicMessage = (m: MessageDoc): PublicMessage => ({
  id: m._id.toHexString(),
  clientId: m.clientId,
  author: m.author,
  text: m.deletedAt ? "" : m.text,
  createdAt: m.createdAt.toISOString(),
  editedAt: m.editedAt?.toISOString() ?? null,
  deleted: Boolean(m.deletedAt),
  // Drop emptied reaction lists so clients don't render "0" chips.
  reactions: Object.fromEntries(Object.entries(m.reactions).filter(([, ids]) => ids.length > 0)),
});

export class MessageError extends Error {
  constructor(
    public readonly code: "NOT_FOUND" | "FORBIDDEN" | "INVALID",
    message: string,
  ) {
    super(message);
  }
}

const toObjectId = (id: string) =>
  ObjectId.isValid(id) && id.length === 24 ? new ObjectId(id) : null;

export class MessageService {
  constructor(
    private readonly c: Collections,
    private readonly ttlDays: number,
  ) {}

  /**
   * Idempotent: a client retrying after a dropped ack sends the same clientId, and the
   * unique (roomId, clientId) index turns the retry into a lookup instead of a duplicate.
   */
  async send(
    room: RoomDoc,
    author: Author,
    clientId: string,
    text: string,
  ): Promise<{ message: MessageDoc; created: boolean }> {
    const now = new Date();
    const doc: MessageDoc = {
      _id: new ObjectId(),
      roomId: room._id,
      clientId,
      author,
      text,
      createdAt: now,
      reactions: {},
      expiresAt: new Date(now.getTime() + this.ttlDays * 86_400_000),
    };
    try {
      await this.c.messages.insertOne(doc);
      return { message: doc, created: true };
    } catch (err) {
      if (err instanceof MongoServerError && err.code === 11000) {
        const existing = await this.c.messages.findOne({ roomId: room._id, clientId });
        if (existing) return { message: existing, created: false };
      }
      throw err;
    }
  }

  /**
   * Cursor pagination on _id (ObjectIds are time-ordered). Unlike skip/offset, it
   * stays fast at any depth and doesn't shift when new messages arrive.
   * - before: older history (infinite scroll), returned oldest → newest
   * - after:  catch-up after a reconnect
   */
  async history(
    roomId: ObjectId,
    opts: { before?: string | undefined; after?: string | undefined; limit: number },
  ): Promise<{ messages: MessageDoc[]; hasMore: boolean }> {
    const filter: Filter<MessageDoc> = { roomId };
    const before = opts.before ? toObjectId(opts.before) : null;
    const after = opts.after ? toObjectId(opts.after) : null;
    if ((opts.before && !before) || (opts.after && !after)) {
      throw new MessageError("INVALID", "Invalid cursor");
    }

    if (after) {
      filter._id = { $gt: after };
      const rows = await this.c.messages
        .find(filter)
        .sort({ _id: 1 })
        .limit(opts.limit + 1)
        .toArray();
      return { messages: rows.slice(0, opts.limit), hasMore: rows.length > opts.limit };
    }
    if (before) filter._id = { $lt: before };
    const rows = await this.c.messages
      .find(filter)
      .sort({ _id: -1 })
      .limit(opts.limit + 1)
      .toArray();
    return { messages: rows.slice(0, opts.limit).reverse(), hasMore: rows.length > opts.limit };
  }

  async edit(room: RoomDoc, author: Author, id: string, text: string): Promise<MessageDoc> {
    const _id = this.id(id);
    // The filter enforces the rules atomically: right room, own message, not deleted.
    const updated = await this.c.messages.findOneAndUpdate(
      { _id, roomId: room._id, "author.id": author.id, deletedAt: { $exists: false } },
      { $set: { text, editedAt: new Date() } },
      { returnDocument: "after" },
    );
    if (!updated) throw await this.explain(room, _id, "edit");
    return updated;
  }

  /** Soft delete: the message keeps its place in the timeline as "message deleted". */
  async delete(room: RoomDoc, actor: Author, id: string, isOwner: boolean): Promise<MessageDoc> {
    const _id = this.id(id);
    const updated = await this.c.messages.findOneAndUpdate(
      {
        _id,
        roomId: room._id,
        deletedAt: { $exists: false },
        ...(isOwner ? {} : { "author.id": actor.id }), // room owners can moderate anything
      },
      { $set: { text: "", deletedAt: new Date(), reactions: {} } },
      { returnDocument: "after" },
    );
    if (!updated) throw await this.explain(room, _id, "delete");
    return updated;
  }

  /**
   * Atomic toggle with an aggregation-pipeline update: "add me if absent, else remove
   * me" happens inside MongoDB in one operation, so two rapid clicks (or two tabs)
   * can't race each other into a wrong state the way read-then-write would.
   */
  async toggleReaction(
    room: RoomDoc,
    actor: Author,
    id: string,
    emoji: Reaction,
  ): Promise<MessageDoc> {
    const _id = this.id(id);
    const field = `reactions.${emoji}`;
    const current = { $ifNull: [`$${field}`, []] };
    const updated = await this.c.messages.findOneAndUpdate(
      { _id, roomId: room._id, deletedAt: { $exists: false } },
      [
        {
          $set: {
            [field]: {
              $cond: [
                { $in: [actor.id, current] },
                { $setDifference: [current, [actor.id]] },
                { $concatArrays: [current, [actor.id]] },
              ],
            },
          },
        },
      ],
      { returnDocument: "after" },
    );
    if (!updated) throw new MessageError("NOT_FOUND", "Message not found");
    return updated;
  }

  /** Room analytics in one aggregation pipeline, computed by the database. */
  async stats(roomId: ObjectId, now = new Date()) {
    const since = new Date(now.getTime() - 24 * 3_600_000);
    const [result] = await this.c.messages
      .aggregate<{
        perHour: { hour: Date; count: number }[];
        topAuthors: { id: string; name: string; color: string; count: number }[];
        reactions: { emoji: string; count: number }[];
        totals: { messages: number; participants: number }[];
      }>([
        { $match: { roomId, deletedAt: { $exists: false } } },
        {
          $facet: {
            perHour: [
              { $match: { createdAt: { $gte: since } } },
              {
                $group: {
                  _id: { $dateTrunc: { date: "$createdAt", unit: "hour" } },
                  count: { $sum: 1 },
                },
              },
              { $project: { _id: 0, hour: "$_id", count: 1 } },
              { $sort: { hour: 1 } },
            ],
            topAuthors: [
              {
                $group: {
                  _id: "$author.id",
                  name: { $last: "$author.name" },
                  color: { $last: "$author.color" },
                  count: { $sum: 1 },
                },
              },
              { $sort: { count: -1 } },
              { $limit: 5 },
              { $project: { _id: 0, id: "$_id", name: 1, color: 1, count: 1 } },
            ],
            reactions: [
              { $project: { r: { $objectToArray: "$reactions" } } },
              { $unwind: "$r" },
              { $group: { _id: "$r.k", count: { $sum: { $size: "$r.v" } } } },
              { $match: { count: { $gt: 0 } } },
              { $sort: { count: -1 } },
              { $project: { _id: 0, emoji: "$_id", count: 1 } },
            ],
            totals: [
              {
                $group: { _id: null, messages: { $sum: 1 }, authors: { $addToSet: "$author.id" } },
              },
              { $project: { _id: 0, messages: 1, participants: { $size: "$authors" } } },
            ],
          },
        },
      ])
      .toArray();

    // Fill empty hours so the chart has a steady 24-bar axis.
    const byHour = new Map(result?.perHour.map((h) => [h.hour.getTime(), h.count]));
    const startHour = Math.floor(since.getTime() / 3_600_000) * 3_600_000 + 3_600_000;
    const perHour = Array.from({ length: 24 }, (_, i) => {
      const t = startHour + i * 3_600_000;
      return { hour: new Date(t).toISOString(), count: byHour.get(t) ?? 0 };
    });
    return {
      perHour,
      topAuthors: result?.topAuthors ?? [],
      reactions: result?.reactions ?? [],
      totals: result?.totals[0] ?? { messages: 0, participants: 0 },
    };
  }

  private id(id: string): ObjectId {
    const _id = toObjectId(id);
    if (!_id) throw new MessageError("NOT_FOUND", "Message not found");
    return _id;
  }

  /** Turns a failed conditional update into the right error. */
  private async explain(room: RoomDoc, _id: ObjectId, action: string): Promise<MessageError> {
    const exists = await this.c.messages.findOne({
      _id,
      roomId: room._id,
      deletedAt: { $exists: false },
    });
    return exists
      ? new MessageError("FORBIDDEN", `You can only ${action} your own messages`)
      : new MessageError("NOT_FOUND", "Message not found");
  }
}
