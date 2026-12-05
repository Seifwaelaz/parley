import { MongoClient, type Collection, type Db, type ObjectId } from "mongodb";

/** A guest as embedded in messages: denormalized on purpose (see README). */
export type Author = { id: string; name: string; color: string };

export type RoomDoc = {
  _id: ObjectId;
  slug: string;
  name: string;
  ownerKeyHash: string;
  createdAt: Date;
  lastActivityAt: Date;
  /** TTL index target: the room disappears after this, unless activity pushes it out. */
  expiresAt: Date;
  messageCount: number;
};

export type MessageDoc = {
  _id: ObjectId; // ObjectIds are time-ordered, so _id doubles as the pagination cursor
  roomId: ObjectId;
  /** Client-generated id: retries of the same send are deduplicated by a unique index. */
  clientId: string;
  author: Author;
  text: string;
  createdAt: Date;
  editedAt?: Date;
  deletedAt?: Date;
  /** emoji → guest ids. Embedded: reactions are always read with their message. */
  reactions: Record<string, string[]>;
  expiresAt: Date;
};

export type Collections = { rooms: Collection<RoomDoc>; messages: Collection<MessageDoc> };
export type MongoHandle = {
  client: MongoClient;
  db: Db;
  collections: Collections;
  close: () => Promise<void>;
};

/**
 * Connects to MONGODB_URL, or starts a real in-memory mongod (mongodb-memory-server)
 * when none is given, so development and tests need no database install.
 */
export async function connectMongo(url: string | undefined, dbName: string): Promise<MongoHandle> {
  let stopMemoryServer: (() => Promise<unknown>) | undefined;
  if (!url) {
    const { MongoMemoryServer } = await import("mongodb-memory-server");
    const server = await MongoMemoryServer.create();
    url = server.getUri();
    stopMemoryServer = () => server.stop();
  }
  // Small pool: serverless instances are many and short-lived; Atlas limits connections.
  const client = await MongoClient.connect(url, { maxPoolSize: 10, appName: "parley" });
  const db = client.db(dbName);
  return {
    client,
    db,
    collections: {
      rooms: db.collection<RoomDoc>("rooms"),
      messages: db.collection<MessageDoc>("messages"),
    },
    close: async () => {
      await client.close();
      await stopMemoryServer?.();
    },
  };
}

/**
 * Creates collections with server-side JSON Schema validation, plus indexes.
 * Idempotent: run on every deploy (`npm run db:setup`) and on dev/test startup.
 */
export async function setupDatabase(db: Db): Promise<{ changed: string[] }> {
  const existing = new Map(
    (await db.listCollections().toArray()).map((c) => [
      c.name,
      (c as { options?: { validator?: unknown } }).options?.validator,
    ]),
  );
  const changed: string[] = [];

  const validators = {
    rooms: {
      $jsonSchema: {
        bsonType: "object",
        required: [
          "slug",
          "name",
          "ownerKeyHash",
          "createdAt",
          "lastActivityAt",
          "expiresAt",
          "messageCount",
        ],
        properties: {
          slug: { bsonType: "string", pattern: "^[0-9A-Za-z]{8}$" },
          name: { bsonType: "string", minLength: 1, maxLength: 80 },
          ownerKeyHash: { bsonType: "string", minLength: 64, maxLength: 64 },
          messageCount: { bsonType: ["int", "long"], minimum: 0 },
        },
      },
    },
    messages: {
      $jsonSchema: {
        bsonType: "object",
        required: ["roomId", "clientId", "author", "text", "createdAt", "reactions", "expiresAt"],
        properties: {
          roomId: { bsonType: "objectId" },
          clientId: { bsonType: "string", maxLength: 64 },
          text: { bsonType: "string", maxLength: 2000 },
          author: {
            bsonType: "object",
            required: ["id", "name", "color"],
            properties: { name: { bsonType: "string", minLength: 1, maxLength: 32 } },
          },
          reactions: { bsonType: "object" },
        },
      },
    },
  };

  // The database itself rejects malformed documents, whichever code path wrote them.
  // Validators are only modified when they actually differ: `collMod` needs the
  // dbAdmin role, which a least-privilege app user (Atlas "readWrite") doesn't have,
  // so routine deploys must not depend on it.
  for (const [name, validator] of Object.entries(validators)) {
    if (!existing.has(name)) {
      await db.createCollection(name, { validator, validationLevel: "strict" });
      changed.push(name);
    } else if (JSON.stringify(existing.get(name)) !== JSON.stringify(validator)) {
      try {
        await db.command({ collMod: name, validator, validationLevel: "strict" });
        changed.push(name);
      } catch (err) {
        throw new Error(
          `The "${name}" validator changed, but this database user can't update it (needs the dbAdmin role, or update it once in Atlas).`,
          { cause: err },
        );
      }
    }
  }

  await db.collection("rooms").createIndexes([
    { key: { slug: 1 }, unique: true, name: "slug_unique" },
    { key: { expiresAt: 1 }, expireAfterSeconds: 0, name: "ttl" },
  ]);
  await db.collection("messages").createIndexes([
    // History queries: newest-first within a room. Also serves `after` catch-up queries.
    { key: { roomId: 1, _id: -1 }, name: "room_history" },
    { key: { roomId: 1, clientId: 1 }, unique: true, name: "dedupe" },
    { key: { expiresAt: 1 }, expireAfterSeconds: 0, name: "ttl" },
  ]);
  return { changed };
}
