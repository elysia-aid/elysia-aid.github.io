import { describe, expect, it } from "vitest";
import { normalizeLimitInput, policyForm } from "../src/ui/policy-form.js";

describe("limit input commas", () => {
  it("accepts only thousands separators", () => {
    expect(normalizeLimitInput("1,000")).toBe("1000");
    expect(normalizeLimitInput(" 100,000 ")).toBe("100000");
    expect(normalizeLimitInput("1,000,000.5")).toBe("1000000.5");
    expect(normalizeLimitInput("0.001")).toBe("0.001");
  });

  it("refuses a comma that may be a decimal mark (limit would grow 10x or more)", () => {
    for (const v of ["1,00", "1,5", "0,001", "0,5", "1,0000", ",100", "1,000,", "10,00.5"]) expect(normalizeLimitInput(v), v).toBeNull();
  });

  it("the form shows an error instead of sealing a wrong limit", () => {
    const f = policyForm({ limits: {}, symbols: () => true }, "upbit");
    const btc = f.fields.filter((e): e is HTMLInputElement => e instanceof HTMLInputElement && e.type !== "checkbox")[1]!; // KRW, BTC, ETH, USDT
    btc.value = "1,5";
    expect(typeof f.read()).toBe("string");
    btc.value = "1,000";
    const ok = f.read();
    expect(typeof ok).toBe("object");
    expect((ok as { limits: Record<string, string> }).limits.BTC).toBe("1000");
  });
});

describe("daily limits (D26)", () => {
  const dailyInputs = (f: ReturnType<typeof policyForm>) =>
    f.fields.flatMap((e) => (e instanceof HTMLDetailsElement ? [...e.querySelectorAll("input")] : [])) as HTMLInputElement[];

  it("is optional and saved only when entered", () => {
    const f = policyForm({ limits: { EL: "5000" }, symbols: () => true }, "mexc");
    expect((f.read() as { daily_limits?: unknown }).daily_limits).toBeUndefined();
    dailyInputs(f)[0]!.value = "20,000"; // EL
    expect((f.read() as { daily_limits?: Record<string, string> }).daily_limits).toEqual({ EL: "20000" });
  });

  it("refuses a daily limit below the single limit or for an asset without a single limit", () => {
    const f = policyForm({ limits: { EL: "5000" }, symbols: () => true }, "mexc");
    const [el, usdt] = dailyInputs(f);
    el!.value = "100";
    expect(typeof f.read()).toBe("string");
    el!.value = "";
    usdt!.value = "100";
    expect(typeof f.read()).toBe("string");
  });

  it("shows existing daily limits for editing", () => {
    const f = policyForm({ limits: { EL: "5000" }, daily: { EL: "9000" }, symbols: () => true }, "mexc");
    expect(dailyInputs(f)[0]!.value).toBe("9000");
  });
});
