import { Redis } from "ioredis";

export type RedisClients = {
  /** Commands (presence, rate limits). */
  redis: Redis;
  /** Pub/sub pair for the Socket.IO adapter (a subscribed connection can't run commands). */
  pub: Redis;
  sub: Redis;
  close: () => Promise<void>;
};

/**
 * Real Redis when REDIS_URL is set; otherwise ioredis-mock, which emulates pub/sub
 * between instances in the same process (enough for dev and the multi-instance tests).
 */
export async function createRedisClients(url?: string, keyPrefix = ""): Promise<RedisClients> {
  let redis: Redis;
  if (url) {
    redis = new Redis(url, { keyPrefix, maxRetriesPerRequest: 2 });
  } else {
    const { default: RedisMock } = await import("ioredis-mock");
    redis = new RedisMock({ keyPrefix });
  }
  // Pub/sub channels aren't prefixed by ioredis, so the adapter gets its own key option.
  const pub = redis.duplicate({ keyPrefix: "" });
  const sub = redis.duplicate({ keyPrefix: "" });
  return {
    redis,
    pub,
    sub,
    close: async () => {
      await Promise.allSettled([redis.quit(), pub.quit(), sub.quit()]);
    },
  };
}
