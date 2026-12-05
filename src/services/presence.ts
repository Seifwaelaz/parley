import type { Redis } from "ioredis";
import type { Author } from "../db/mongo.js";

/**
 * Who's online, shared across all server instances.
 *
 * Each socket is a member of a per-room sorted set scored by its last heartbeat,
 * with its guest stored in a hash. Instances refresh their own sockets' scores, so if
 * an instance dies (or a serverless function is frozen) its sockets simply age out
 * after STALE_MS: no cleanup coordinator needed. A guest with two tabs counts once.
 */
export const STALE_MS = 60_000;
const zKey = (slug: string) => `presence:${slug}:z`;
const hKey = (slug: string) => `presence:${slug}:h`;

export class PresenceService {
  constructor(private readonly redis: Redis) {}

  async join(slug: string, socketId: string, guest: Author, now = Date.now()): Promise<void> {
    await this.redis
      .multi()
      .zadd(zKey(slug), now, socketId)
      .hset(hKey(slug), socketId, JSON.stringify(guest))
      .pexpire(zKey(slug), STALE_MS * 2)
      .pexpire(hKey(slug), STALE_MS * 2)
      .exec();
  }

  async heartbeat(slug: string, socketId: string, now = Date.now()): Promise<void> {
    await this.redis
      .multi()
      .zadd(zKey(slug), "XX", now, socketId) // XX: only refresh existing members
      .pexpire(zKey(slug), STALE_MS * 2)
      .pexpire(hKey(slug), STALE_MS * 2)
      .exec();
  }

  async leave(slug: string, socketId: string): Promise<void> {
    await this.redis.multi().zrem(zKey(slug), socketId).hdel(hKey(slug), socketId).exec();
  }

  /** Distinct live guests, in join order. */
  async online(slug: string, now = Date.now()): Promise<Author[]> {
    const stale = await this.redis.zrangebyscore(zKey(slug), "-inf", now - STALE_MS);
    if (stale.length) {
      await this.redis
        .multi()
        .zrem(zKey(slug), ...stale)
        .hdel(hKey(slug), ...stale)
        .exec();
    }
    const live = await this.redis.zrange(zKey(slug), 0, -1);
    if (live.length === 0) return [];
    const raw = await this.redis.hmget(hKey(slug), ...live);
    const byId = new Map<string, Author>();
    for (const r of raw) {
      if (!r) continue;
      const g = JSON.parse(r) as Author;
      if (!byId.has(g.id)) byId.set(g.id, g);
    }
    return [...byId.values()];
  }
}
