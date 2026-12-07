import { describe, expect, it } from "vitest";
import { MockAccountBody } from "@elysia-aid/shared";
import { clearPendingInvite, formatInvite, formatPairCode, loadPendingInvite, newMockKey, randomEvmAddress, savePendingInvite } from "../src/format.js";

describe("code auto-format", () => {
  it("inserts the hyphen, upper-cases, ignores spaces and stray hyphens, cuts the length", () => {
    expect(formatInvite("abcdefghjk")).toBe("ABCDE-FGHJK");
    expect(formatInvite("ABCDE-FGHJK")).toBe("ABCDE-FGHJK");
    expect(formatInvite(" abcde - fgh jk ")).toBe("ABCDE-FGHJK");
    expect(formatInvite("ABCDE")).toBe("ABCDE");
    expect(formatInvite("ABCDEF")).toBe("ABCDE-F");
    expect(formatInvite("ABCDEFGHJKXXX")).toBe("ABCDE-FGHJK");
    expect(formatPairCode("abcdefgh")).toBe("ABCD-EFGH");
    expect(formatPairCode("abc")).toBe("ABC");
  });

  it("keeps a pending invite for 7 days", () => {
    clearPendingInvite();
    expect(loadPendingInvite()).toBeNull();
    savePendingInvite("abcdefghjk", 1000);
    expect(loadPendingInvite(1000 + 86_400_000)).toBe("ABCDE-FGHJK");
    expect(loadPendingInvite(1000 + 8 * 86_400_000)).toBeNull();
    clearPendingInvite();
    expect(loadPendingInvite()).toBeNull();
  });
});

describe("mock helpers", () => {
  it("random EVM address and mock key match the formats the server accepts", () => {
    const a = randomEvmAddress();
    expect(a).toMatch(/^0x[0-9a-f]{40}$/);
    expect(randomEvmAddress()).not.toBe(a);
    const k = newMockKey();
    expect(MockAccountBody.safeParse({ access_key: k.accessKey, secret: k.secret }).success).toBe(true);
  });
});
