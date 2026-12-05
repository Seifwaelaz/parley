import { MongoServerError, ObjectId } from "mongodb";
import type { Collections, RoomDoc } from "../db/mongo.js";
import { generateOwnerKey, generateSlug, hashKey, keyMatches } from "../lib/tokens.js";

export type PublicRoom = { slug: string; name: string; createdAt: string; messageCount: number };

export const toPublicRoom = (r: RoomDoc): PublicRoom => ({
  slug: r.slug,
  name: r.name,
  createdAt: r.createdAt.toISOString(),
  messageCount: r.messageCount,
});

export class RoomService {
  constructor(
    private readonly c: Collections,
    private readonly ttlDays: number,
  ) {}

  private expiry(from = new Date()) {
    return new Date(from.getTime() + this.ttlDays * 86_400_000);
  }

  async create(name: string): Promise<{ room: RoomDoc; ownerKey: string }> {
    const ownerKey = generateOwnerKey();
    const now = new Date();
    for (let attempt = 0; attempt < 5; attempt++) {
      const room: RoomDoc = {
        _id: new ObjectId(),
        slug: generateSlug(),
        name,
        ownerKeyHash: hashKey(ownerKey),
        createdAt: now,
        lastActivityAt: now,
        expiresAt: this.expiry(now),
        messageCount: 0,
      };
      try {
        await this.c.rooms.insertOne(room);
        return { room, ownerKey };
      } catch (err) {
        if (!(err instanceof MongoServerError && err.code === 11000)) throw err; // slug collision: retry
      }
    }
    throw new Error("Could not allocate a room slug");
  }

  findBySlug(slug: string): Promise<RoomDoc | null> {
    return this.c.rooms.findOne({ slug });
  }

  isOwner(room: RoomDoc, ownerKey: string | undefined): boolean {
    return keyMatches(ownerKey, room.ownerKeyHash);
  }

  rename(room: RoomDoc, name: string): Promise<RoomDoc | null> {
    return this.c.rooms.findOneAndUpdate(
      { _id: room._id },
      { $set: { name } },
      { returnDocument: "after" },
    );
  }

  /** Bumps activity (and pushes the TTL out) as part of recording a message. */
  async touch(roomId: ObjectId, messageDelta: number): Promise<void> {
    const now = new Date();
    await this.c.rooms.updateOne(
      { _id: roomId },
      {
        $set: { lastActivityAt: now, expiresAt: this.expiry(now) },
        $inc: { messageCount: messageDelta },
      },
    );
  }
}
