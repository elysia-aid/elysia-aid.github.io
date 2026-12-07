import { describe, expect, it } from "vitest";
import { LimitShareBody } from "@elysia-aid/shared";
import { dailyLimitSummary, limitShareBody } from "../src/ui/limits.js";

describe("limit share body (D16)", () => {
  it("copies only limits and symbols plus a timestamp; nothing else from the opened vault", () => {
    // 금고를 연 결과처럼 정책 객체에 다른 값이 붙어 있어도 내보내지 않는다
    const policy = { limits: { USDT: "80", EL: "10000" }, symbols: [{ symbol: "ELUSDT", base: "EL", quote: "USDT", extra: "x" }], secret: "s" };
    const body = limitShareBody(policy as never, Date.parse("2026-11-24T12:00:00Z"));
    expect(body).toEqual({
      policy: { limits: { USDT: "80", EL: "10000" }, symbols: [{ symbol: "ELUSDT", base: "EL", quote: "USDT" }] },
      checked_at: "2026-11-24T12:00:00.000Z",
    });
    expect(LimitShareBody.safeParse(body).success).toBe(true);
    expect(JSON.stringify(body)).not.toMatch(/secret|extra/);
  });

  it("vault without daily limits shares the same body as before (no daily_limits key)", () => {
    for (const daily of [undefined, {}]) {
      const body = limitShareBody({ limits: { USDT: "80" }, symbols: [], ...(daily ? { daily_limits: daily } : {}) }, 0);
      expect("daily_limits" in body.policy).toBe(false);
      expect(LimitShareBody.safeParse(body).success).toBe(true);
    }
  });

  it("includes daily limits (D26) when set, but no usage", () => {
    const policy = { limits: { USDT: "80", EL: "10000" }, symbols: [], daily_limits: { EL: "20000" }, usedLast24h: { EL: "5000" } };
    const body = limitShareBody(policy as never, 0);
    expect(body.policy.daily_limits).toEqual({ EL: "20000" });
    expect(LimitShareBody.safeParse(body).success).toBe(true);
    expect(JSON.stringify(body)).not.toMatch(/used|5000/);
  });
});

describe("home daily limit summary (D26)", () => {
  it("is hidden when no daily limit is set", () => {
    expect(dailyLimitSummary({ limits: { EL: "1" }, symbols: [] })).toBeNull();
    expect(dailyLimitSummary({ limits: { EL: "1" }, symbols: [], daily_limits: {} })).toBeNull();
  });

  it("lists each asset like the single-order summary", () => {
    expect(dailyLimitSummary({ limits: { EL: "1", USDT: "1" }, symbols: [], daily_limits: { EL: "20000", USDT: "500" } })).toBe("20000 EL, 500 USDT");
  });
});
