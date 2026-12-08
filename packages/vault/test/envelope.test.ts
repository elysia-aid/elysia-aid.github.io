import { describe, expect, it } from "vitest";
import { newPrfSalt, openVault, sealVault, type VaultPayload, type VaultRecord } from "../src/envelope.js";
import { deleteRecord, loadRecord, saveRecord } from "../src/store.js";
import { b64u } from "../src/b64.js";

// 더미 값만 쓴다.
const payload: VaultPayload = {
  exchange: "mexc",
  access_key: "mx0-dummy-access",
  signing_key_id: "dummy-signing-key-id-0001",
  address_book: [{ label: "내 메타마스크", netWork: "ETH", address: "0x000000000000000000000000000000000000dEaD" }],
  policy: { limits: { EL: "5000", USDT: "100" }, symbols: [{ symbol: "ELUSDT", base: "EL", quote: "USDT" }] },
};
const prf = new Uint8Array(32).fill(7);
const meta = { created_at: "2026-11-12T00:00:00Z", origin: "https://vault.test", standalone: false, prf_via: "create" as const, access_key_hint: "mx0-…cess" };

async function seal(): Promise<VaultRecord> {
  return sealVault(payload, prf, { user_id: "usr_test", credential_id: b64u(new Uint8Array([1, 2, 3])), prf_salt: newPrfSalt(), meta });
}

describe("envelope (Chromium WebCrypto)", () => {
  it("seals and opens with the same PRF output", async () => {
    const r = await seal();
    expect(r.v).toBe(2);
    expect(JSON.stringify(r)).not.toContain("dummy-secret");
    expect(await openVault(r, prf)).toEqual(payload);
  });

  it("fails with a different PRF output", async () => {
    const r = await seal();
    await expect(openVault(r, new Uint8Array(32).fill(8))).rejects.toThrow();
  });

  it("fails when the payload ciphertext is modified", async () => {
    const r = await seal();
    const ct = r.payload.ct;
    const flipped = (ct[5] === "A" ? "B" : "A");
    await expect(openVault({ ...r, payload: { ...r.payload, ct: ct.slice(0, 5) + flipped + ct.slice(6) } }, prf)).rejects.toThrow();
  });

  it("fails when the header is swapped (AAD binds credential_id and user_id)", async () => {
    const r = await seal();
    await expect(openVault({ ...r, credential_id: b64u(new Uint8Array([9])) }, prf)).rejects.toThrow();
    await expect(openVault({ ...r, user_id: "usr_other" }, prf)).rejects.toThrow();
  });

  it("fails when payload of another record is spliced in", async () => {
    const a = await seal();
    const b = await seal();
    await expect(openVault({ ...a, payload: b.payload }, prf)).rejects.toThrow();
  });

  it("refuses to seal an invalid payload", async () => {
    const header = { user_id: "u", credential_id: "AQ", prf_salt: newPrfSalt(), meta };
    // 거래소 키 칸은 셋 다 있거나 셋 다 없어야 한다(#128: 빈 주소록은 이제 허용, 키 일부만 있는 금고는 거부)
    const { signing_key_id: _drop, ...partial } = payload;
    await expect(sealVault(partial as VaultPayload, prf, header)).rejects.toThrow();
    await expect(sealVault({ ...payload, address_book: Array.from({ length: 51 }, (_, i) => ({ ...payload.address_book[0]!, label: `w${i}` })) }, prf, header)).rejects.toThrow();
  });

  it("an empty address book is allowed (#128: addresses are added later in settings)", async () => {
    const r = await sealVault({ ...payload, address_book: [] }, prf, { user_id: "u", credential_id: "AQ", prf_salt: newPrfSalt(), meta });
    expect(await openVault(r, prf)).toEqual({ ...payload, address_book: [] });
  });
});

describe("vault meta rp_id", () => {
  it("is optional (older records open) and is kept when set", async () => {
    const old = await seal();
    expect(old.meta.rp_id).toBeUndefined();
    expect(await openVault(old, prf)).toEqual(payload);
    const r = await sealVault(payload, prf, { user_id: "u", credential_id: "AQ", prf_salt: newPrfSalt(), meta: { ...meta, rp_id: "elysia.land" } });
    expect(r.meta.rp_id).toBe("elysia.land");
    expect(await openVault(r, prf)).toEqual(payload);
    await expect(sealVault(payload, prf, { user_id: "u", credential_id: "AQ", prf_salt: newPrfSalt(), meta: { ...meta, rp_id: "https://x" } })).rejects.toThrow();
  });
});

describe("store (IndexedDB)", () => {
  it("saves, loads and deletes the record", async () => {
    const db = `aid-vault-test-${Math.random()}`;
    expect(await loadRecord(db)).toBeNull();
    const r = await seal();
    await saveRecord(r, db);
    expect(await loadRecord(db)).toEqual(r);
    await deleteRecord(db);
    expect(await loadRecord(db)).toBeNull();
  });
});
