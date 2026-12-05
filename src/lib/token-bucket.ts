import type { Redis } from "ioredis";

/**
 * Token bucket in one atomic Lua script. Unlike a fixed window, it allows short
 * bursts (fast typists sending several lines) while capping the sustained rate,
 * which is what a chat needs. State is two numbers per key, shared across instances.
 */
const SCRIPT = `
local capacity = tonumber(ARGV[1])
local refill = tonumber(ARGV[2])   -- tokens per millisecond
local now = tonumber(ARGV[3])
local state = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(state[1]) or capacity
local ts = tonumber(state[2]) or now
tokens = math.min(capacity, tokens + math.max(0, now - ts) * refill)
local allowed = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', tostring(now))
redis.call('PEXPIRE', KEYS[1], math.ceil(capacity / refill) + 1000)
local retry = 0
if allowed == 0 then retry = math.ceil((1 - tokens) / refill) end
return {allowed, retry}`;

export class TokenBucket {
  constructor(
    private readonly redis: Redis,
    private readonly opts: { capacity: number; refillPerSec: number; prefix: string },
  ) {}

  async take(key: string, now = Date.now()): Promise<{ allowed: boolean; retryAfterMs: number }> {
    const [allowed, retry] = (await this.redis.eval(
      SCRIPT,
      1,
      `${this.opts.prefix}:${key}`,
      this.opts.capacity,
      this.opts.refillPerSec / 1000,
      now,
    )) as [number, number];
    return { allowed: allowed === 1, retryAfterMs: retry };
  }
}
