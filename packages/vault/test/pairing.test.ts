import { describe, expect, it, vi } from "vitest";
import { HttpVaultApi, pairDevice, UnpairedError } from "../src/api.js";
import { deleteDevice, loadDevice, saveDevice } from "../src/store.js";

const TOKEN = "t".repeat(43);

describe("pairing client", () => {
  it("normalises the code, returns a device link, never sends credentials", async () => {
    const fetchFn = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ device_token: TOKEN, user_hint: "테스터" }), { status: 200 }));
    const link = await pairDevice("https://aid.test", " abcd-efgh ", "Android", fetchFn as unknown as typeof fetch);
    expect(link).toMatchObject({ serverOrigin: "https://aid.test", token: TOKEN, userHint: "테스터" });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("https://aid.test/vault/pair");
    expect(JSON.parse(init.body as string)).toEqual({ code: "ABCDEFGH", device_name: "Android" });
    expect(init.credentials).toBe("omit");
  });

  it("maps bad code and rate limit to user-facing errors", async () => {
    const bad = (async () => new Response("{}", { status: 400 })) as unknown as typeof fetch;
    await expect(pairDevice("https://aid.test", "ABCDEFGH", "x", bad)).rejects.toThrow(/만료/);
    const limited = (async () => new Response("{}", { status: 429 })) as unknown as typeof fetch;
    await expect(pairDevice("https://aid.test", "ABCDEFGH", "x", limited)).rejects.toThrow(/잠시 후/);
  });

  it("HttpVaultApi: no token → UnpairedError without a request; 401 → UnpairedError", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    await expect(new HttpVaultApi("https://aid.test", () => null).pending()).rejects.toBeInstanceOf(UnpairedError);
    expect(spy).not.toHaveBeenCalled();
    spy.mockResolvedValueOnce(new Response("{}", { status: 401 }));
    await expect(new HttpVaultApi("https://aid.test", () => TOKEN).pending()).rejects.toBeInstanceOf(UnpairedError);
    expect((spy.mock.calls[0]![1] as RequestInit).headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
    spy.mockRestore();
  });

  it("onboarding status asks for the new display fields with ?ext=1 (old cached vaults do not, so the server leaves them out)", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const st = { exchange: "mock-upbit", push_enabled: true, address_book: 1, read_key: true, read_key_required: true, ai_clients: 1, ai_client_names: ["Claude"], server_limits: { per_tx_usd: 100, per_day_usd: 300 }, whitelist_wait_hours: null, account: { name: "u", code: "ABCD", vault_device: null } };
    spy.mockResolvedValueOnce(new Response(JSON.stringify(st), { status: 200, headers: { "Content-Type": "application/json" } }));
    const got = await new HttpVaultApi("https://aid.test", () => TOKEN).onboardingStatus();
    expect(String(spy.mock.calls[0]![0])).toBe("https://aid.test/vault/onboarding?ext=1");
    expect(got?.ai_client_names).toEqual(["Claude"]);
    spy.mockRestore();
  });

  it("401 device_replaced → UnpairedError that says where and when (4-1); other 401s stay generic", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const body = { error: "device_replaced", replaced_at: "2026-11-24T01:02:03.000Z", new_device: { name: "iPhone Safari", created_at: "2026-11-24T01:02:03.000Z" } };
    spy.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 401 }));
    const e = await new HttpVaultApi("https://aid.test", () => TOKEN).pending().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(UnpairedError);
    expect((e as UnpairedError).replaced).toBe(true);
    expect((e as UnpairedError).message).toMatch(/iPhone Safari/);
    // 메시지는 "왜"만 말하고, "무엇을 누를지"는 끊김 카드(replacedCard, guide.test.ts)가 이어서 안내한다
    expect((e as UnpairedError).message).toMatch(/같은 계정으로 로그인했습니다/);
    expect((e as UnpairedError).message).toMatch(/연결이 끊겼/);
    spy.mockResolvedValueOnce(new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }));
    const g = await new HttpVaultApi("https://aid.test", () => TOKEN).pending().catch((x: unknown) => x);
    expect((g as UnpairedError).replaced).toBe(false);
    spy.mockRestore();
  });
});

describe("device store (IndexedDB v2)", () => {
  it("saves, loads and deletes the link next to the vault record store", async () => {
    const db = `aid-vault-dev-${Math.random()}`;
    expect(await loadDevice(db)).toBeNull();
    const link = { serverOrigin: "https://aid.test", token: TOKEN, userHint: "u", pairedAt: "2026-11-12T00:00:00Z" };
    await saveDevice(link, db);
    expect(await loadDevice(db)).toEqual(link);
    await deleteDevice(db);
    expect(await loadDevice(db)).toBeNull();
  });
});
