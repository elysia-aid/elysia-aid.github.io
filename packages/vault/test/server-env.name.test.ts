import { describe, expect, it } from "vitest";
import { venueNameFor } from "../src/server-env.js";

describe("vault exchange display name by mode (issue #19)", () => {
  it("demo (no server) is always the simulated exchange", () => {
    expect(venueNameFor("upbit", false, null)).toBe("가상거래소(테스트)");
    expect(venueNameFor("mexc", false, null)).toBe("MEXC");
  });

  it("mock-upbit server: upbit family shows 가상거래소(테스트), MEXC stays MEXC", () => {
    expect(venueNameFor("upbit", true, "mock-upbit")).toBe("가상거래소(테스트)");
    expect(venueNameFor("mexc", true, "mock-upbit")).toBe("MEXC");
  });

  it("server info not loaded or failed: real name, never 가상 (fail safe)", () => {
    expect(venueNameFor("upbit", true, null)).toBe("업비트");
  });

  it("MEXC server: an upbit-family name is the real name", () => {
    expect(venueNameFor("upbit", true, "mexc")).toBe("업비트");
    expect(venueNameFor("mexc", true, "mexc")).toBe("MEXC");
  });
});
