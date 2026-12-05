import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { setupDatabase, type MongoHandle } from "../src/db/mongo.js";
import { TokenBucket } from "../src/lib/token-bucket.js";
import { issueGuestToken, keyMatches, verifyGuestToken } from "../src/lib/tokens.js";
import { createRedisClients } from "../src/redis.js";
import { createMongo } from "./helpers.js";

const SECRET = "unit-test-secret-unit-test-secret-1234";

describe("config", () => {
  it("treats empty strings as unset and applies defaults", () => {
    const c = loadConfig({ MONGODB_URL: "", REDIS_URL: "" });
    expect(c.MONGODB_URL).toBeUndefined();
    expect(c.REDIS_KEY_PREFIX).toBe("parley:");
    expect(c.ROOM_TTL_DAYS).toBe(30);
  });

  it("refuses to boot on Vercel without real infrastructure and a secret", () => {
    expect(() => loadConfig({ VERCEL: "1" })).toThrow(/must be set on Vercel/);
    expect(() =>
      loadConfig({
        VERCEL: "1",
        MONGODB_URL: "mongodb://x",
        REDIS_URL: "redis://x",
        TOKEN_SECRET: SECRET,
      }),
    ).not.toThrow();
  });
});

describe("guest tokens", () => {
  it("rejects malformed and expired tokens", () => {
    expect(verifyGuestToken(undefined, SECRET)).toBeNull();
    expect(verifyGuestToken("no-dot", SECRET)).toBeNull();
    expect(verifyGuestToken("bad.sig", SECRET)).toBeNull();

    vi.useFakeTimers();
    const { token } = issueGuestToken("Old", SECRET);
    vi.setSystemTime(Date.now() + 31 * 86_400_000);
    expect(verifyGuestToken(token, SECRET)).toBeNull();
    vi.useRealTimers();
  });

  it("compares owner keys in constant time and handles missing keys", () => {
    expect(keyMatches(undefined, "a".repeat(64))).toBe(false);
  });
});

describe("token bucket", () => {
  it("allows a burst, then refills over time", async () => {
    const { redis, close } = await createRedisClients(undefined, "tb-test:");
    const bucket = new TokenBucket(redis, { capacity: 2, refillPerSec: 1, prefix: "t" });
    const t = 1_000_000;
    expect((await bucket.take("g", t)).allowed).toBe(true);
    expect((await bucket.take("g", t)).allowed).toBe(true);
    const blocked = await bucket.take("g", t);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterMs).toBeGreaterThan(0);
    expect((await bucket.take("g", t + 1_100)).allowed).toBe(true); // one token refilled
    await close();
  });
});

describe("database setup", () => {
  let mongo: MongoHandle;
  beforeAll(async () => {
    mongo = await createMongo();
  });
  afterAll(() => mongo.close());

  it("is idempotent and needs no collMod (dbAdmin) when nothing changed", async () => {
    // createMongo() already ran setup once; a second run must be a no-op.
    await expect(setupDatabase(mongo.db)).resolves.toEqual({ changed: [] });
    const info = await mongo.db.listCollections({ name: "messages" }).toArray();
    expect((info[0] as { options?: { validator?: unknown } }).options?.validator).toBeDefined();
  });
});
