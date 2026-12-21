// ─────────────────────────────────────────────────────────────
//  guardo  ·  tests/concurrency.test.ts
//  Race-condition regressions: the attempt limit, rate limits,
//  single-use OTPs, refresh-token rotation and OAuth state must
//  all hold when requests arrive at the same time.
// ─────────────────────────────────────────────────────────────

import { OtpModule } from "../src/core/otp";
import { RateLimiter } from "../src/core/ratelimit";
import { AuthModule } from "../src/core/auth";
import { JwtModule } from "../src/core/jwt";
import { SessionModule } from "../src/core/session";
import { OAuthModule } from "../src/core/oauth";
import { MemoryStore } from "../src/adapters/memory";
import { RedisStore } from "../src/adapters/redis";
import type {
  Notifier,
  NotifyPayload,
  OAuthProvider,
  OAuthTokenResponse,
  OAuthUserProfile,
  StorageAdapter,
  User,
} from "../src/types";

// ── Test stores ───────────────────────────────────────────────

/** Yield to the event loop, like a network round-trip to a real store. */
const roundTrip = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Models a networked store WITH atomic operations (e.g. RedisStore): every
 * call crosses an event-loop turn, so concurrent requests really interleave.
 */
class SlowAtomicStore implements StorageAdapter {
  protected readonly inner = new MemoryStore();
  async set(key: string, value: string, ttl?: number): Promise<void> {
    await roundTrip();
    return this.inner.set(key, value, ttl);
  }
  async get(key: string): Promise<string | null> {
    await roundTrip();
    return this.inner.get(key);
  }
  async delete(key: string): Promise<void> {
    await roundTrip();
    return this.inner.delete(key);
  }
  async keys(prefix: string): Promise<string[]> {
    await roundTrip();
    return this.inner.keys(prefix);
  }
  async increment(key: string, ttl?: number): Promise<number> {
    await roundTrip();
    return this.inner.increment(key, ttl);
  }
  async getAndDelete(key: string): Promise<string | null> {
    await roundTrip();
    return this.inner.getAndDelete(key);
  }
}

/**
 * Models a custom adapter written before the atomic methods existed: only the
 * four original methods, each crossing an event-loop turn. Exercises the
 * in-process locking fallback.
 */
class SlowLegacyStore implements StorageAdapter {
  private readonly inner = new MemoryStore();
  async set(key: string, value: string, ttl?: number): Promise<void> {
    await roundTrip();
    return this.inner.set(key, value, ttl);
  }
  async get(key: string): Promise<string | null> {
    await roundTrip();
    return this.inner.get(key);
  }
  async delete(key: string): Promise<void> {
    await roundTrip();
    return this.inner.delete(key);
  }
  async keys(prefix: string): Promise<string[]> {
    await roundTrip();
    return this.inner.keys(prefix);
  }
}

const STORES: [string, () => StorageAdapter][] = [
  ["MemoryStore", () => new MemoryStore()],
  ["networked store with atomic operations", () => new SlowAtomicStore()],
  ["legacy adapter without atomic operations", () => new SlowLegacyStore()],
];

// ── Shared fixtures ───────────────────────────────────────────

class CaptureNotifier implements Notifier {
  public lastCode: string | null = null;
  async sendOTP(payload: NotifyPayload): Promise<void> {
    this.lastCode = payload.code;
  }
}

const SECRET = "test-secret-at-least-16-chars-long";
const USER: User = { id: "u1", email: "u1@example.com", role: "member" };
const ID = "victim@example.test";
const WRONG = "not-the-code";

const tally = (codes: (string | undefined)[]): Record<string, number> =>
  codes.reduce<Record<string, number>>((acc, code) => {
    const key = code ?? "OK";
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});

beforeEach(() => {
  // The legacy-adapter fallback warns once per store; keep test output clean.
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

// ── OTP ───────────────────────────────────────────────────────

describe.each(STORES)("concurrent OTP verification - %s", (_name, makeStore) => {
  function setup() {
    const store = makeStore();
    const notifier = new CaptureNotifier();
    const otp = new OtpModule({ length: 6, expiry: 300, store, notifier });
    return { store, notifier, otp };
  }

  it("compares at most 5 of 200 parallel wrong guesses, then locks out", async () => {
    const { otp, store } = setup();
    await otp.send({ identifier: ID });

    const results = await Promise.all(
      Array.from({ length: 200 }, () => otp.verify({ identifier: ID, otp: WRONG }))
    );
    const counts = tally(results.map((r) => r.code));

    expect(counts.OTP_INVALID).toBe(5);
    expect(results.every((r) => !r.verified)).toBe(true);
    expect(await store.get(`otp:${ID}`)).toBeNull(); // code destroyed
  });

  it("keeps the code locked out across repeated bursts", async () => {
    const { otp, notifier } = setup();
    await otp.send({ identifier: ID });
    const code = notifier.lastCode!;

    let compared = 0;
    for (let burst = 0; burst < 5; burst++) {
      const results = await Promise.all(
        Array.from({ length: 50 }, () => otp.verify({ identifier: ID, otp: WRONG }))
      );
      compared += results.filter((r) => r.code === "OTP_INVALID").length;
    }

    expect(compared).toBe(5);
    expect((await otp.verify({ identifier: ID, otp: code })).verified).toBe(false);
  });

  it("lets exactly one of 20 parallel requests redeem a correct code", async () => {
    const { otp, notifier } = setup();
    await otp.send({ identifier: ID });
    const code = notifier.lastCode!;

    const results = await Promise.all(
      Array.from({ length: 20 }, () => otp.verify({ identifier: ID, otp: code }))
    );

    expect(results.filter((r) => r.verified)).toHaveLength(1);
  });

  it("gives a fresh attempt budget after a new code is sent", async () => {
    const { otp, notifier } = setup();
    await otp.send({ identifier: ID });
    await Promise.all(
      Array.from({ length: 20 }, () => otp.verify({ identifier: ID, otp: WRONG }))
    );

    await otp.send({ identifier: ID });
    const result = await otp.verify({ identifier: ID, otp: notifier.lastCode! });
    expect(result.verified).toBe(true);
  });
});

// ── Rate limiter ──────────────────────────────────────────────

describe.each(STORES)("concurrent rate limiting - %s", (_name, makeStore) => {
  function setup() {
    const store = makeStore();
    const rl = new RateLimiter(store, {
      otpSend: { max: 3, windowSeconds: 60 },
      otpVerify: { max: 10, windowSeconds: 60 },
      otpSendPerIp: { max: 7, windowSeconds: 60 },
      otpVerifyPerIp: { max: 30, windowSeconds: 60 },
    });
    return { store, rl };
  }

  beforeEach(() => {
    // Pin the clock mid-window so a burst can't straddle a window boundary.
    jest.spyOn(Date, "now").mockReturnValue(1_700_000_030_000);
  });

  it("allows exactly `max` of 100 parallel checks", async () => {
    const { rl } = setup();
    const results = await Promise.all(
      Array.from({ length: 100 }, () => rl.checkOtpVerify("alice"))
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(10);
  });

  it("keeps blocking after a burst (the burst is fully counted)", async () => {
    const { rl } = setup();
    await Promise.all(Array.from({ length: 100 }, () => rl.checkOtpVerify("alice")));
    expect((await rl.checkOtpVerify("alice")).allowed).toBe(false);
  });

  it("enforces the per-IP limit under concurrency", async () => {
    const { rl } = setup();
    const results = await Promise.all(
      Array.from({ length: 50 }, (_v, i) => rl.checkOtpSend(`user-${i}`, "203.0.113.7"))
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(7);
  });

  it("delivers only `max` of 50 parallel OTP sends", async () => {
    const { store, rl } = setup();
    let delivered = 0;
    const notifier: Notifier = {
      async sendOTP(): Promise<void> {
        delivered++;
      },
    };
    const otp = new OtpModule({ length: 6, expiry: 300, store, notifier, rateLimiter: rl });

    await Promise.allSettled(
      Array.from({ length: 50 }, () => otp.send({ identifier: ID }))
    );
    expect(delivered).toBe(3);
  });
});

// ── Login + refresh-token rotation ────────────────────────────

describe.each(STORES)("concurrent login and refresh - %s", (_name, makeStore) => {
  function setup() {
    const store = makeStore();
    const jwt = new JwtModule({ secret: SECRET });
    const session = new SessionModule(store, 3600);
    const notifier = new CaptureNotifier();
    const otp = new OtpModule({ length: 6, expiry: 300, store, notifier });
    const auth = new AuthModule(otp, jwt, session);
    return { store, jwt, session, otp, notifier, auth };
  }

  it("creates exactly one session from 20 parallel logins with one code", async () => {
    const { otp, notifier, auth, session } = setup();
    await otp.send({ identifier: ID });
    const code = notifier.lastCode!;

    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => auth.loginWithOtp({ identifier: ID, otp: code }))
    );

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await session.list(ID)).toHaveLength(1);
  });

  it("treats 10 parallel refreshes of one token as reuse and leaves no session alive", async () => {
    const { jwt, session, auth } = setup();
    const other = await session.create(USER.id); // another device
    const s1 = await session.create(USER.id);
    const token = jwt.issueRefreshToken(USER, s1.sessionId);

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => auth.refreshTokens(token))
    );
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected"
    );

    // At most one request can win the rotation; every other one is reuse.
    expect(results.filter((r) => r.status === "fulfilled").length).toBeLessThanOrEqual(1);
    expect(rejected.length).toBeGreaterThanOrEqual(9);
    for (const r of rejected) {
      expect(r.reason).toMatchObject({ code: "REFRESH_TOKEN_REUSE" });
    }

    // Reuse was detected, so nothing survives - not the other device, and not
    // a session issued to whichever request won the race.
    expect(await session.list(USER.id)).toHaveLength(0);
    expect(await session.isValid(other.sessionId)).toBe(false);
  });

  it("still rotates normally when a refresh token is used once", async () => {
    const { jwt, session, auth } = setup();
    const s1 = await session.create(USER.id);

    const result = await auth.refreshTokens(jwt.issueRefreshToken(USER, s1.sessionId));

    expect(await session.isValid(s1.sessionId)).toBe(false);
    expect(await session.isValid(result.sessionId)).toBe(true);
    expect(await session.list(USER.id)).toHaveLength(1);
  });

  it("reports only one successful revoke when a session is revoked in parallel", async () => {
    const { session } = setup();
    const s1 = await session.create(USER.id);

    const results = await Promise.all(
      Array.from({ length: 10 }, () => session.revoke(s1.sessionId))
    );

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await session.list(USER.id)).toHaveLength(0);
  });
});

// ── OAuth state ───────────────────────────────────────────────

describe.each(STORES)("concurrent OAuth callbacks - %s", (_name, makeStore) => {
  const profile: OAuthUserProfile = { id: "999", email: "octo@example.com", raw: {} };

  it("accepts a given `state` exactly once", async () => {
    let exchanges = 0;
    const provider: OAuthProvider = {
      id: "fake",
      usePKCE: false,
      buildAuthorizationUrl: ({ state }) => `https://provider.test/authorize?state=${state}`,
      async exchangeCode(): Promise<OAuthTokenResponse> {
        exchanges++;
        return { access_token: "tok" };
      },
      async fetchProfile(): Promise<OAuthUserProfile> {
        return profile;
      },
    };
    const store = makeStore();
    const oauth = new OAuthModule({
      config: { providers: [provider], redirectUri: "https://app.test/cb" },
      store,
      session: new SessionModule(store, 3600),
      jwt: new JwtModule({ secret: SECRET }),
    });

    const { state } = await oauth.start("fake");
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => oauth.callback("fake", { code: "abc", state }))
    );

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(exchanges).toBe(1);
  });
});

// ── Adapters ──────────────────────────────────────────────────

describe("MemoryStore atomic operations", () => {
  it("increment counts from 1 and never hands out a duplicate", async () => {
    const store = new MemoryStore();
    const values = await Promise.all(
      Array.from({ length: 100 }, () => store.increment("counter", 60))
    );
    expect(new Set(values).size).toBe(100);
    expect(Math.max(...values)).toBe(100);
  });

  it("increment sets the expiry on creation only", async () => {
    const store = new MemoryStore();
    let now = 1_700_000_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);

    expect(await store.increment("counter", 60)).toBe(1);
    now += 50_000;
    expect(await store.increment("counter", 60)).toBe(2); // must not extend
    now += 11_000; // 61s after creation
    expect(await store.increment("counter", 60)).toBe(1); // expired -> fresh
  });

  it("getAndDelete returns the value once, then null", async () => {
    const store = new MemoryStore();
    await store.set("k", "v", 60);

    const values = await Promise.all(
      Array.from({ length: 10 }, () => store.getAndDelete("k"))
    );
    expect(values.filter((v) => v === "v")).toHaveLength(1);
    expect(values.filter((v) => v === null)).toHaveLength(9);
    expect(await store.get("k")).toBeNull();
  });

  it("getAndDelete treats an expired key as missing", async () => {
    const store = new MemoryStore();
    let now = 1_700_000_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);

    await store.set("k", "v", 60);
    now += 61_000;
    expect(await store.getAndDelete("k")).toBeNull();
  });
});

describe("RedisStore atomic operations", () => {
  function fakeClient(evalResult: unknown) {
    const calls: unknown[][] = [];
    const client = {
      set: async () => "OK",
      get: async () => null,
      del: async () => 1,
      keys: async () => [],
      eval: async (...args: unknown[]) => {
        calls.push(args);
        return evalResult;
      },
    };
    return { client, calls };
  }

  it("increment runs one server-side script with the key and TTL", async () => {
    const { client, calls } = fakeClient(4);
    const store = new RedisStore(client);

    expect(await store.increment("counter", 60)).toBe(4);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toEqual(expect.stringContaining("INCR"));
    expect(calls[0].slice(1)).toEqual([1, "counter", 60]);
  });

  it("increment passes 0 when no TTL is given", async () => {
    const { client, calls } = fakeClient(1);
    await new RedisStore(client).increment("counter");
    expect(calls[0].slice(1)).toEqual([1, "counter", 0]);
  });

  it("getAndDelete runs one server-side script and maps nil to null", async () => {
    const hit = fakeClient("value");
    expect(await new RedisStore(hit.client).getAndDelete("k")).toBe("value");
    expect(hit.calls[0].slice(1)).toEqual([1, "k"]);

    const miss = fakeClient(null);
    expect(await new RedisStore(miss.client).getAndDelete("k")).toBeNull();
  });
});

// ── Fallback warning ──────────────────────────────────────────

describe("adapters without atomic operations", () => {
  it("warn once per store that only single-process protection applies", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = new SlowLegacyStore();
    const otp = new OtpModule({ length: 6, expiry: 300, store, notifier: new CaptureNotifier() });

    await otp.send({ identifier: ID });
    await otp.verify({ identifier: ID, otp: WRONG });
    await otp.verify({ identifier: ID, otp: WRONG });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("increment()");
  });

  it("do not warn for the built-in stores", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const otp = new OtpModule({
      length: 6,
      expiry: 300,
      store: new MemoryStore(),
      notifier: new CaptureNotifier(),
    });

    await otp.send({ identifier: ID });
    await otp.verify({ identifier: ID, otp: WRONG });

    expect(warn).not.toHaveBeenCalled();
  });
});
