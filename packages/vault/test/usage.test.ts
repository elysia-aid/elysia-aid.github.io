import { describe, expect, it } from "vitest";
import { recordUsage, usedLast24h, WINDOW_MS } from "../src/usage.js";

describe("usage log for the daily limit (D26)", () => {
  it("sums the last 24 hours per asset and drops older entries", async () => {
    const db = `usage-test-${Math.random()}`;
    const now = Date.parse("2026-12-03T12:00:00Z");
    await recordUsage({ at: now - WINDOW_MS - 1, asset: "EL", amount: "999" }, db);
    await recordUsage({ at: now - 3600_000, asset: "EL", amount: "100.5" }, db);
    await recordUsage({ at: now - 60_000, asset: "EL", amount: "0.5" }, db);
    await recordUsage({ at: now - 60_000, asset: "USDT", amount: "10" }, db);
    expect(await usedLast24h(now, db)).toEqual({ EL: "101", USDT: "10" });
    // 오래된 기록은 지워져 시간이 지나도 다시 세지 않는다
    expect(await usedLast24h(now + WINDOW_MS, db)).toEqual({});
  });
});
