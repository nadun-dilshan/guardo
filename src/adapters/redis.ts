// ─────────────────────────────────────────────────────────────
//  guardo  ·  adapters/redis.ts
//  Redis-backed store for production use.
//  Requires `ioredis` as a peer dependency.
// ─────────────────────────────────────────────────────────────

import type { StorageAdapter } from "../types";

/** Minimal interface so we don't hard-depend on ioredis types */
interface RedisClient {
  set(key: string, value: string, ex: "EX", ttl: number): Promise<unknown>;
  set(key: string, value: string): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
  keys(pattern: string): Promise<string[]>;
  eval(
    script: string,
    numKeys: number,
    ...args: (string | number)[]
  ): Promise<unknown>;
}

// Lua runs atomically on the Redis server, so these hold across every
// instance sharing the database.

/** INCR, setting the expiry only when the counter is created. */
const INCREMENT_SCRIPT = `
local count = redis.call("INCR", KEYS[1])
if count == 1 and tonumber(ARGV[1]) > 0 then
  redis.call("EXPIRE", KEYS[1], ARGV[1])
end
return count
`;

/** GET + DEL in one step (works on Redis versions without GETDEL). */
const GET_AND_DELETE_SCRIPT = `
local value = redis.call("GET", KEYS[1])
if value then
  redis.call("DEL", KEYS[1])
end
return value
`;

export class RedisStore implements StorageAdapter {
  constructor(private readonly client: RedisClient) {}

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    if (ttlSeconds) {
      await this.client.set(key, value, "EX", ttlSeconds);
    } else {
      await this.client.set(key, value);
    }
  }

  async get(key: string): Promise<string | null> {
    return this.client.get(key);
  }

  async delete(key: string): Promise<void> {
    await this.client.del(key);
  }

  async increment(key: string, ttlSeconds?: number): Promise<number> {
    const result = await this.client.eval(
      INCREMENT_SCRIPT,
      1,
      key,
      ttlSeconds ?? 0
    );
    return Number(result);
  }

  async getAndDelete(key: string): Promise<string | null> {
    const result = await this.client.eval(GET_AND_DELETE_SCRIPT, 1, key);
    return typeof result === "string" ? result : null;
  }

  async keys(prefix: string): Promise<string[]> {
    // KEYS is O(N) - acceptable for moderate datasets.
    // For high-traffic apps consider SCAN instead.
    return this.client.keys(`${prefix}*`);
  }
}
