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
    await expect(sealVault({ ...payload, address_book: [] }, prf, { user_id: "u", credential_id: "AQ", prf_salt: newPrfSalt(), meta })).rejects.toThrow();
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
