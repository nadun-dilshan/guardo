// ─────────────────────────────────────────────────────────────
//  guardo  ·  core/ratelimit.ts
//  Fixed-window rate limiter - per-identifier AND per-IP.
// ─────────────────────────────────────────────────────────────

import type { StorageAdapter, RateLimitRule } from "../types";
import { atomicIncrement } from "./atomic";

export class RateLimiter {
  constructor(
    private readonly store: StorageAdapter,
    private readonly rules: {
      otpSend: RateLimitRule;
      otpVerify: RateLimitRule;
      otpSendPerIp: RateLimitRule;
      otpVerifyPerIp: RateLimitRule;
    }
  ) {}

  private async check(
    prefix: string,
    identifier: string,
    rule: RateLimitRule
  ): Promise<{ allowed: boolean; remaining: number; resetInSeconds: number }> {
    // Each window gets its own counter key, so one atomic increment both
    // counts the request and decides it. A read-then-write here would let
    // concurrent requests all see the same count and slip past the limit.
    const now = Date.now();
    const windowMs = Math.max(1, rule.windowSeconds) * 1000;
    const windowIndex = Math.floor(now / windowMs);
    const key = `ratelimit:${prefix}:${identifier}:${windowIndex}`;

    const count = await atomicIncrement(this.store, key, rule.windowSeconds);

    const allowed = count <= rule.max;
    const remaining = Math.max(0, rule.max - count);
    const resetInSeconds = Math.max(
      1,
      Math.ceil(((windowIndex + 1) * windowMs - now) / 1000)
    );

    return { allowed, remaining, resetInSeconds };
  }

  async checkOtpSend(
    identifier: string,
    ip?: string
  ): Promise<{ allowed: boolean; remaining: number; resetInSeconds: number }> {
    const byId = await this.check("otp_send", identifier, this.rules.otpSend);
    if (!byId.allowed) return byId;

    if (ip) {
      const byIp = await this.check("otp_send_ip", ip, this.rules.otpSendPerIp);
      if (!byIp.allowed) return byIp;
    }

    return byId;
  }

  async checkOtpVerify(
    identifier: string,
    ip?: string
  ): Promise<{ allowed: boolean; remaining: number; resetInSeconds: number }> {
    const byId = await this.check("otp_verify", identifier, this.rules.otpVerify);
    if (!byId.allowed) return byId;

    if (ip) {
      const byIp = await this.check("otp_verify_ip", ip, this.rules.otpVerifyPerIp);
      if (!byIp.allowed) return byIp;
    }

    return byId;
  }
}
