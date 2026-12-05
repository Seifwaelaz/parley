import { z } from "zod";

const schema = z.object({
  PORT: z.coerce.number().int().default(3001),
  LOG_LEVEL: z.enum(["silent", "error", "warn", "info", "debug"]).default("info"),
  /** MongoDB connection string. Unset → an in-memory mongod (dev/test only). */
  MONGODB_URL: z.string().optional(),
  MONGODB_DB: z.string().default("parley"),
  /** Redis URL. Unset → in-memory emulator (single process only). */
  REDIS_URL: z.string().optional(),
  /** Namespaces every Redis key, so several apps can share one (free-tier) Redis database. */
  REDIS_KEY_PREFIX: z.string().default("parley:"),
  /** HMAC key for guest tokens. Must be long and secret in production. */
  TOKEN_SECRET: z.string().min(32).default("dev-only-secret-do-not-use-in-production"),
  /** Days of inactivity before a room (and its messages) is deleted by a TTL index. */
  ROOM_TTL_DAYS: z.coerce.number().int().positive().default(30),
  /** Message rate limit: burst size and refill per second, per guest. */
  MESSAGE_BURST: z.coerce.number().int().positive().default(8),
  MESSAGE_REFILL_PER_SEC: z.coerce.number().positive().default(1),
  /** Rooms a single IP may create per hour. */
  ROOMS_PER_HOUR: z.coerce.number().int().positive().default(20),
  /** Allowed browser origin for WebSocket connections (defaults to same origin only). */
  ALLOWED_ORIGIN: z.string().optional(),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));
  const config = schema.parse(cleaned);
  if (env.VERCEL && (!config.MONGODB_URL || !config.REDIS_URL || !cleaned.TOKEN_SECRET)) {
    throw new Error("MONGODB_URL, REDIS_URL and TOKEN_SECRET must be set on Vercel.");
  }
  return config;
}
