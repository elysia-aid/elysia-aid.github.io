import { describe, expect, it } from "vitest";
import { newPrfSalt, openVault, sealVault, sealVaultV1, type VaultPayloadV1 } from "../src/envelope.js";
import { loadRecord, loadSigningKey, saveRecord, saveSigningKey } from "../src/store.js";
import { newSigningKey } from "../src/signing-key.js";
import { openWithPrf } from "../src/session.js";
import { replaceExecutionKey, updatePolicy } from "../src/vault-edit.js";
import { b64u } from "../src/b64.js";
import { primaryKey } from "./opened-helpers.js";

// 더미 값만 쓴다.
const QUERY = "symbol=ELUSDT&side=BUY&type=MARKET&quoteOrderQty=10&recvWindow=10000&timestamp=1763000000000";
const prf = new Uint8Array(32).fill(7);
const meta = { created_at: "2026-11-20T00:00:00Z", origin: "https://vault.test", standalone: false, prf_via: "create" as const, access_key_hint: "mx0-…old1" };
const base = {
  exchange: "mexc" as const,
  access_key: "mx0-dummy-old-access",
  address_book: [{ label: "내 메타마스크", netWork: "ETH", address: "0x000000000000000000000000000000000000dEaD" }],
  policy: { limits: { EL: "5000" }, symbols: [{ symbol: "ELUSDT", base: "EL", quote: "USDT" }] },
};
const seal = { user_id: "usr_test", credential_id: b64u(new Uint8Array([1, 2, 3])), meta };
const db = () => `aid-vault-test-${Math.random()}`;

async function hmacHex(secret: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, true, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(QUERY)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function setup(name: string) {
  const sk = await newSigningKey("dummy-old-secret");
  const r = await sealVault({ ...base, signing_key_id: sk.id }, prf, { ...seal, prf_salt: newPrfSalt() });
  await saveSigningKey(sk, name);
  await saveRecord(r, name);
  return r;
}

describe("vault edit (A-4)", () => {
  it("updatePolicy changes only the policy; the key, address book and salt stay", async () => {
    const name = db();
    const r = await setup(name);
    const keyBefore = (await loadSigningKey(name))!.id;
    const next = await updatePolicy(r, prf, { limits: { EL: "9000", USDT: "50" }, symbols: [] }, name);
    expect(next.prf_salt).toBe(r.prf_salt);
    expect((await loadRecord(name))!.payload).toEqual(next.payload);
    const p = await openVault(next, prf);
    expect(p.policy).toEqual({ limits: { EL: "9000", USDT: "50" }, symbols: [] });
    expect(p.address_book).toEqual(base.address_book);
    expect((await loadSigningKey(name))!.id).toBe(keyBefore);
    expect(await primaryKey(await openWithPrf(next, prf, name)).signer.sign(QUERY)).toBe(await hmacHex("dummy-old-secret"));
  });

  it("replaceExecutionKey swaps key and access key atomically, records the rotation, old key no longer signs", async () => {
    const name = db();
    const r = await setup(name);
    const now = new Date("2026-11-21T09:00:00Z");
    const next = await replaceExecutionKey(r, prf, { accessKey: "mx0-dummy-new-access", secret: "dummy-new-secret" }, "mx0-…new1", name, now);
    expect(next.meta.access_key_hint).toBe("mx0-…new1");
    expect(next.meta.key_rotated_at).toBe(now.toISOString());
    const p = await openVault(next, prf);
    expect(p.access_key).toBe("mx0-dummy-new-access");
    expect(JSON.stringify(p)).not.toContain("dummy-new-secret");
    const stored = (await loadSigningKey(name))!;
    expect("signing_key_id" in p && p.signing_key_id).toBe(stored.id);
    expect(stored.key.extractable).toBe(false);
    const o = await openWithPrf(next, prf, name);
    expect(primaryKey(o).accessKey).toBe("mx0-dummy-new-access");
    expect(await primaryKey(o).signer.sign(QUERY)).toBe(await hmacHex("dummy-new-secret"));
    // 이전 레코드(이전 키 id)는 더 이상 열리지 않는다
    await expect(openWithPrf(r, prf, name)).rejects.toThrow(/실행 키를 찾을 수 없습니다/);
  });

  it("a v1 vault is migrated first, then edited", async () => {
    const name = db();
    const v1: VaultPayloadV1 = { ...base, secret_key: "dummy-old-secret" };
    const old = await sealVaultV1(v1, prf, { ...seal, prf_salt: newPrfSalt() });
    await saveRecord(old, name);
    const next = await updatePolicy(old, prf, { limits: { BTC: "0.1" }, symbols: [] }, name);
    expect(next.v).toBe(2);
    expect(JSON.stringify(await openVault(next, prf))).not.toContain("dummy-old-secret");
    expect(await primaryKey(await openWithPrf(next, prf, name)).signer.sign(QUERY)).toBe(await hmacHex("dummy-old-secret"));
  });
});
