import { afterEach, describe, expect, it, vi } from "vitest";
import { renameStoredPasskey } from "../src/passkey.js";

type PKC = { signalCurrentUserDetails?: unknown };
const pkc = globalThis.PublicKeyCredential as unknown as PKC;
const original = pkc.signalCurrentUserDetails;

afterEach(() => {
  if (original === undefined) delete pkc.signalCurrentUserDetails;
  else pkc.signalCurrentUserDetails = original;
});

describe("rename stored passkey (Signal API)", () => {
  it("signals the new name when the browser supports it", async () => {
    const spy = vi.fn(async () => undefined);
    pkc.signalCurrentUserDetails = spy;
    expect(await renameStoredPasskey("elysia.land", "dXNlcg", "테스터 · 2026-11-18")).toBe("signalled");
    expect(spy).toHaveBeenCalledWith({ rpId: "elysia.land", userId: "dXNlcg", name: "테스터 · 2026-11-18", displayName: "테스터 · 2026-11-18" });
  });

  it("reports unsupported browsers instead of failing", async () => {
    delete pkc.signalCurrentUserDetails;
    expect(await renameStoredPasskey("elysia.land", "dXNlcg", "x")).toBe("unsupported");
  });
});
