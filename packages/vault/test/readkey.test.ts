import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpVaultApi } from "../src/api.js";

const TOKEN = "t".repeat(43);
const BODY = { access_key: "mx0-read-only", secret: "read-secret-dummy", confirmed_read_only: true as const, confirmed_ip_bound: true as const };

afterEach(() => vi.restoreAllMocks());

describe("read key client", () => {
  it("PUT sends the key once with confirmations; 422 rejection is returned as a reason, not thrown", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, reason: "has_trade_permission" }), { status: 422 }));
    const api = new HttpVaultApi("https://aid.test", () => TOKEN);
    expect(await api.putReadKey(BODY)).toEqual({ ok: false, reason: "has_trade_permission" });
    const [url, init] = spy.mock.calls[0]!;
    expect(url).toBe("https://aid.test/vault/read-key");
    expect(init!.method).toBe("PUT");
    expect(init!.credentials).toBe("omit");
    expect(JSON.parse(init!.body as string)).toEqual(BODY);
  });

  it("success returns status; other errors throw; confirmations are mandatory", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, status: { registered: true, hint: "mx0-…only", verified_at: "2026-11-13T00:00:00Z" } }), { status: 200 }))
      .mockResolvedValueOnce(new Response("{}", { status: 500 }));
    const api = new HttpVaultApi("https://aid.test", () => TOKEN);
    const r = await api.putReadKey(BODY);
    expect(r.ok && r.status.hint).toBe("mx0-…only");
    await expect(api.putReadKey(BODY)).rejects.toThrow(/서버 오류 500/);
    await expect(api.putReadKey({ ...BODY, confirmed_ip_bound: false as unknown as true })).rejects.toThrow();
  });
});
