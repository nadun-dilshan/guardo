// ─────────────────────────────────────────────────────────────
//  guardo  ·  core/atomic.ts
//  Atomic counter + read-and-delete over any StorageAdapter.
//  Security-critical: the attempt limit, rate limits, single-use
//  OTPs and refresh-token rotation all depend on these.
// ─────────────────────────────────────────────────────────────

import type { StorageAdapter } from "../types";

// ── In-process fallback lock ──────────────────────────────────
// Used only for adapters without `increment` / `getAndDelete`. It serialises
// work per key inside this process; it cannot coordinate separate processes.

const locks = new WeakMap<StorageAdapter, Map<string, Promise<void>>>();
const warned = new WeakSet<StorageAdapter>();

async function withKeyLock<T>(
  store: StorageAdapter,
  key: string,
  work: () => Promise<T>
): Promise<T> {
  let perStore = locks.get(store);
  if (!perStore) {
    perStore = new Map();
    locks.set(store, perStore);
  }

  const previous = perStore.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  perStore.set(key, tail);

  await previous;
  try {
    return await work();
  } finally {
    release();
    if (perStore.get(key) === tail) perStore.delete(key);
  }
}

function warnOnce(store: StorageAdapter): void {
  if (warned.has(store)) return;
  warned.add(store);
  console.warn(
    "[guardo] The configured store does not implement increment() and " +
      "getAndDelete(). Falling back to in-process locking, which does not " +
      "protect OTP attempt limits, rate limits or single-use guarantees " +
      "across multiple server instances. Implement both methods on your " +
      "StorageAdapter (see the Custom Store docs)."
  );
}

// ── Public helpers ────────────────────────────────────────────

/**
 * Add 1 to a counter and return the new value. No two callers ever receive
 * the same value for the same key.
 */
export async function atomicIncrement(
  store: StorageAdapter,
  key: string,
  ttlSeconds?: number
): Promise<number> {
  if (store.increment) return store.increment(key, ttlSeconds);

  warnOnce(store);
  return withKeyLock(store, key, async () => {
    const raw = await store.get(key);
    const next = (raw ? Number.parseInt(raw, 10) || 0 : 0) + 1;
    await store.set(key, String(next), ttlSeconds);
    return next;
  });
}

/**
 * Read a key and delete it. Of several concurrent callers, exactly one
 * receives the value; the rest receive `null`.
 */
export async function atomicGetAndDelete(
  store: StorageAdapter,
  key: string
): Promise<string | null> {
  if (store.getAndDelete) return store.getAndDelete(key);

  warnOnce(store);
  return withKeyLock(store, key, async () => {
    const value = await store.get(key);
    if (value !== null) await store.delete(key);
    return value;
  });
}
