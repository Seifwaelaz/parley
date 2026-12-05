import type { Config } from "./config.js";
import { connectMongo, setupDatabase, type MongoHandle } from "./db/mongo.js";
import { TokenBucket } from "./lib/token-bucket.js";
import { createRedisClients, type RedisClients } from "./redis.js";
import { MessageService } from "./services/messages.js";
import { PresenceService } from "./services/presence.js";
import { RoomService } from "./services/rooms.js";

export type Logger = Pick<Console, "info" | "warn" | "error">;

export type AppContext = {
  config: Config;
  mongo: MongoHandle;
  redis: RedisClients;
  log: Logger;
  rooms: RoomService;
  messages: MessageService;
  presence: PresenceService;
  messageLimiter: TokenBucket;
  roomLimiter: TokenBucket;
};

export async function createContext(
  config: Config,
  opts: { keyPrefix?: string; mongo?: MongoHandle; setupDb?: boolean; log?: Logger } = {},
): Promise<AppContext> {
  const mongo = opts.mongo ?? (await connectMongo(config.MONGODB_URL, config.MONGODB_DB));
  // A fresh in-memory database always needs collections/indexes; real ones get them from `db:setup`.
  if (opts.setupDb ?? !config.MONGODB_URL) await setupDatabase(mongo.db);
  const redis = await createRedisClients(
    config.REDIS_URL,
    opts.keyPrefix ?? config.REDIS_KEY_PREFIX,
  );
  const log: Logger =
    opts.log ?? (config.LOG_LEVEL === "silent" ? { info() {}, warn() {}, error() {} } : console);
  return {
    config,
    mongo,
    redis,
    log,
    rooms: new RoomService(mongo.collections, config.ROOM_TTL_DAYS),
    messages: new MessageService(mongo.collections, config.ROOM_TTL_DAYS),
    presence: new PresenceService(redis.redis),
    messageLimiter: new TokenBucket(redis.redis, {
      capacity: config.MESSAGE_BURST,
      refillPerSec: config.MESSAGE_REFILL_PER_SEC,
      prefix: "rl:msg",
    }),
    roomLimiter: new TokenBucket(redis.redis, {
      capacity: config.ROOMS_PER_HOUR,
      refillPerSec: config.ROOMS_PER_HOUR / 3600,
      prefix: "rl:room",
    }),
  };
}
