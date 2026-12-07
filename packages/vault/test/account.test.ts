import { describe, expect, it, vi } from "vitest";

vi.mock("../src/passkey.js", async (orig) => ({
  ...(await orig<typeof import("../src/passkey.js")>()),
  loginAccountPasskey: vi.fn(async () => ({ registration: null, response: { id: "abc" } })),
}));

const { loginInVault, LoginCancelledError, storedTokenActive } = await import("../src/account.js");

const ORIGIN = "https://aid.test";
const FLOW = "f".repeat(43);
const CONFIRM = "c".repeat(43);
const TOKEN = "t".repeat(43);
const existing = { name: "Android 홈 화면 앱", created_at: "2026-11-24T00:00:00.000Z" };

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

function server(verify: Response) {
  return vi.fn(async (url: string, _init: RequestInit) => {
    if (url.endsWith("/login/options")) return json(200, { flow_id: FLOW, options: { challenge: "ch".repeat(10) } });
    if (url.endsWith("/login/verify")) return verify;
    if (url.endsWith("/login/replace")) return json(200, { device_token: TOKEN, user_hint: "테스터" });
    return json(404, {});
  });
}

describe("loginInVault: existing device (4-1)", () => {
  it("no existing device → link straight from verify, never asks", async () => {
    const f = server(json(200, { device_token: TOKEN, user_hint: "테스터" }));
    const ask = vi.fn(async () => true);
    const r = await loginInVault(ORIGIN, null, ask, f as unknown as typeof fetch);
    expect(r.link.token).toBe(TOKEN);
    expect(ask).not.toHaveBeenCalled();
    expect(f.mock.calls.some(([u]) => u.endsWith("/login/replace"))).toBe(false);
  });

  it("409 → shows the existing device, replace only after the user agrees", async () => {
    const f = server(json(409, { error: "device_exists", existing_device: existing, confirm_id: CONFIRM }));
    const ask = vi.fn(async () => true);
    const r = await loginInVault(ORIGIN, null, ask, f as unknown as typeof fetch);
    expect(ask).toHaveBeenCalledWith(existing);
    expect(r.link.token).toBe(TOKEN);
    const rep = f.mock.calls.find(([u]) => u.endsWith("/login/replace"))!;
    expect(JSON.parse(rep[1].body as string)).toMatchObject({ confirm_id: CONFIRM });
    expect(rep[1].credentials).toBe("omit");
  });

  it("409 and the user cancels → LoginCancelledError, no replace call", async () => {
    const f = server(json(409, { error: "device_exists", existing_device: existing, confirm_id: CONFIRM }));
    await expect(loginInVault(ORIGIN, null, async () => false, f as unknown as typeof fetch)).rejects.toBeInstanceOf(LoginCancelledError);
    expect(f.mock.calls.some(([u]) => u.endsWith("/login/replace"))).toBe(false);
  });

  it("other errors still surface as before", async () => {
    const f = server(json(400, { error: "등록되지 않은 패스키입니다" }));
    await expect(loginInVault(ORIGIN, null, async () => true, f as unknown as typeof fetch)).rejects.toThrow(/등록되지 않은 패스키/);
  });
});

describe("storedTokenActive: same storage means the 'existing device' is this one", () => {
  const link = { serverOrigin: ORIGIN, token: TOKEN, userHint: "u", pairedAt: "2026-11-24T00:00:00Z" };
  const status = { exchange: "mock", push_enabled: true, address_book: 1, read_key: false, read_key_required: false, ai_clients: 1, whitelist_wait_hours: null, account: { name: null, code: "AB12", vault_device: null } };

  it("stored token still accepted by the server → true (no prompt needed)", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json(200, status));
    expect(await storedTokenActive(ORIGIN, async () => link)).toBe(true);
    expect((spy.mock.calls[0]![1] as RequestInit).headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
    spy.mockRestore();
  });

  it("revoked token, no stored link, other server, or storage error → false (ask)", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json(401, { error: "device_replaced", replaced_at: "2026-11-24T00:00:00Z", new_device: null }));
    expect(await storedTokenActive(ORIGIN, async () => link)).toBe(false);
    expect(await storedTokenActive(ORIGIN, async () => null)).toBe(false);
    expect(await storedTokenActive(ORIGIN, async () => ({ ...link, serverOrigin: "https://other.test" }))).toBe(false);
    expect(await storedTokenActive(ORIGIN, async () => Promise.reject(new Error("idb")))).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});
