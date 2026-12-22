// ─────────────────────────────────────────────────────────────
//  guardo  ·  adapters/memory.ts
//  Simple in-memory store - great for development & tests.
//  NOT suitable for production (data is lost on restart).
// ─────────────────────────────────────────────────────────────

import type { StorageAdapter } from "../types";

interface Entry {
  value: string;
  expiresAt: number | null; // ms timestamp, null = no expiry
}

const SWEEP_EVERY_WRITES = 500;

export class MemoryStore implements StorageAdapter {
  private store = new Map<string, Entry>();
  private writesSinceSweep = 0;

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    const expiresAt = ttlSeconds ? Date.now() + ttlSeconds * 1000 : null;
    this.store.set(key, { value, expiresAt });
    this.sweepIfDue();
  }

  async get(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) return null;

    if (entry.expiresAt !== null && Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }

    return entry.value;
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async keys(prefix: string): Promise<string[]> {
    const now = Date.now();
    const result: string[] = [];
    for (const [key, entry] of this.store) {
      if (entry.expiresAt !== null && now > entry.expiresAt) {
        this.store.delete(key);
        continue;
      }
      if (key.startsWith(prefix)) result.push(key);
    }
    return result;
  }

  /**
   * Atomic counter. The body has no `await`, so it runs to completion before
   * any other call can observe the key.
   */
  async increment(key: string, ttlSeconds?: number): Promise<number> {
    const now = Date.now();
    const entry = this.store.get(key);

    if (entry && (entry.expiresAt === null || now <= entry.expiresAt)) {
      const next = (Number.parseInt(entry.value, 10) || 0) + 1;
      entry.value = String(next); // keep the original expiry
      return next;
    }

    const expiresAt = ttlSeconds ? now + ttlSeconds * 1000 : null;
    this.store.set(key, { value: "1", expiresAt });
    this.sweepIfDue();
    return 1;
  }

  /** Atomic read-and-delete - see `increment` for why this is atomic. */
  async getAndDelete(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) return null;

    this.store.delete(key);
    if (entry.expiresAt !== null && Date.now() > entry.expiresAt) return null;
    return entry.value;
  }

  /** Convenience: wipe everything (useful in tests) */
  clear(): void {
    this.store.clear();
  }

  /** Drop expired entries every so often so short-lived keys don't pile up. */
  private sweepIfDue(): void {
    if (++this.writesSinceSweep < SWEEP_EVERY_WRITES) return;
    this.writesSinceSweep = 0;

    const now = Date.now();
    for (const [key, entry] of this.store) {
      if (entry.expiresAt !== null && now > entry.expiresAt) this.store.delete(key);
    }
  }
}
