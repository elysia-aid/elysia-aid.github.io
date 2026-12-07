import { describe, expect, it } from "vitest";
import { newPrfSalt, openVault, sealVault, sealVaultV1, type VaultPayloadV1 } from "../src/envelope.js";
import { deleteRecord, loadRecord, loadSigningKey, saveRecord, saveSigningKey } from "../src/store.js";
import { newSigningKey } from "../src/signing-key.js";
import { openWithPrf } from "../src/session.js";
import { b64u } from "../src/b64.js";
import { primaryKey } from "./opened-helpers.js";

// 더미 값만 쓴다. 서명 기대값은 같은 시크릿의 HMAC-SHA256(WebCrypto 추출 가능 키로 계산).
const SECRET = "dummy-secret-not-a-real-key";
const QUERY = "symbol=ELUSDT&side=BUY&type=MARKET&quoteOrderQty=10&recvWindow=10000&timestamp=1763000000000";
const prf = new Uint8Array(32).fill(7);
const meta = { created_at: "2026-11-20T00:00:00Z", origin: "https://vault.test", standalone: false, prf_via: "create" as const, access_key_hint: "mx0-…cess" };
const v1Payload: VaultPayloadV1 = {
  exchange: "mexc",
  access_key: "mx0-dummy-access",
  secret_key: SECRET,
  address_book: [{ label: "내 메타마스크", netWork: "ETH", address: "0x000000000000000000000000000000000000dEaD" }],
  policy: { limits: { EL: "5000" }, symbols: [{ symbol: "ELUSDT", base: "EL", quote: "USDT" }] },
};
const seal = { user_id: "usr_test", credential_id: b64u(new Uint8Array([1, 2, 3])), meta };
const db = () => `aid-vault-test-${Math.random()}`;

async function expected(): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, true, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(QUERY)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("execution key is stored non-extractable (#2)", () => {
  it("stored key cannot be exported, survives IndexedDB, and signs the same as the secret", async () => {
    const name = db();
    const sk = await newSigningKey(SECRET);
    await saveSigningKey(sk, name);
    const loaded = (await loadSigningKey(name))!;
    expect(loaded.id).toBe(sk.id);
    expect(loaded.key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("raw", loaded.key)).rejects.toThrow();
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", loaded.key, new TextEncoder().encode(QUERY)));
    expect([...sig].map((b) => b.toString(16).padStart(2, "0")).join("")).toBe(await expected());
  });

  it("refuses to store an extractable key", async () => {
    const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, true, ["sign"]);
    await expect(saveSigningKey({ id: "x".repeat(22), key: k, created_at: "" }, db())).rejects.toThrow(/추출 불가/);
  });

  it("v2 record holds no secret; opening uses the stored key", async () => {
    const name = db();
    const sk = await newSigningKey(SECRET);
    const { secret_key: _s, ...rest } = v1Payload;
    const r = await sealVault({ ...rest, signing_key_id: sk.id }, prf, { ...seal, prf_salt: newPrfSalt() });
    expect(r.v).toBe(2);
    expect(JSON.stringify(await openVault(r, prf))).not.toContain(SECRET);
    await saveSigningKey(sk, name);
    await saveRecord(r, name);
    const o = await openWithPrf(r, prf, name);
    expect(await primaryKey(o).signer.sign(QUERY)).toBe(await expected());
  });

  it("v1 record is migrated on open: key stored, record resealed as v2 without the secret, same signature", async () => {
    const name = db();
    const old = await sealVaultV1(v1Payload, prf, { ...seal, prf_salt: newPrfSalt() });
    await saveRecord(old, name);
    expect(await loadSigningKey(name)).toBeNull();
    const o = await openWithPrf(old, prf, name);
    expect(await primaryKey(o).signer.sign(QUERY)).toBe(await expected());
    const now = (await loadRecord(name))!;
    expect(now.v).toBe(2);
    expect(now.prf_salt).toBe(old.prf_salt);
    const p = await openVault(now, prf);
    expect(JSON.stringify(p)).not.toContain(SECRET);
    expect("signing_key_id" in p && p.signing_key_id).toBe((await loadSigningKey(name))!.id);
    // 옮긴 뒤 다시 열어도 같은 서명
    expect(await primaryKey(await openWithPrf(now, prf, name)).signer.sign(QUERY)).toBe(await expected());
  });

  it("keys record exchange + algorithm; a key saved before that field existed is MEXC / HMAC-SHA256", async () => {
    const mx = await newSigningKey(SECRET);
    expect([mx.exchange, mx.alg, (mx.key.algorithm as HmacKeyAlgorithm).hash.name]).toEqual(["mexc", "HMAC-SHA256", "SHA-256"]);
    const up = await newSigningKey(SECRET, new Date(), "upbit");
    expect([up.exchange, up.alg, (up.key.algorithm as HmacKeyAlgorithm).hash.name, up.key.extractable]).toEqual(["upbit", "HMAC-SHA512", "SHA-512", false]);
    // 예전 형식 키(거래소·알고리즘 칸 없음)는 그대로 MEXC 금고를 연다
    const name = db();
    const { exchange: _e, alg: _a, ...legacy } = mx;
    const { secret_key: _s, ...rest } = v1Payload;
    const r = await sealVault({ ...rest, signing_key_id: mx.id }, prf, { ...seal, prf_salt: newPrfSalt() });
    await saveSigningKey(legacy, name);
    await saveRecord(r, name);
    const o = await openWithPrf(r, prf, name);
    expect(o.exchange).toBe("mexc");
    expect(await primaryKey(o).signer.sign(QUERY)).toBe(await expected());
  });

  it("upbit vault opens with its HMAC-SHA512 key and an UpbitSigner; a key of the other exchange is refused", async () => {
    const name = db();
    const up = await newSigningKey(SECRET, new Date(), "upbit");
    const payload = {
      exchange: "upbit" as const,
      access_key: "mock-dummy-upbit-access-0000",
      signing_key_id: up.id,
      address_book: [{ label: "테스트 지갑", netWork: "ETH", address: "0x000000000000000000000000000000000000dEaD", exchange: "upbit" as const }],
      policy: { limits: { KRW: "100000" }, symbols: [{ symbol: "KRW-BTC", base: "BTC", quote: "KRW" }] },
    };
    const r = await sealVault(payload, prf, { ...seal, meta: { ...meta, exchange: "upbit" }, prf_salt: newPrfSalt() });
    await saveRecord(r, name);
    await saveSigningKey(up, name);
    const o = await openWithPrf(r, prf, name);
    expect(o.exchange).toBe("upbit");
    if (o.exchange !== "upbit") return;
    const jwt = await primaryKey(o).signer.token(primaryKey(o).accessKey, "market=KRW-BTC&side=bid&price=10000&ord_type=price&identifier=aidx");
    expect(jwt.split(".")[2]).toHaveLength(86);
    // 같은 id라도 MEXC(SHA-256) 키면 열지 않는다
    const mxSameId = { ...(await newSigningKey(SECRET)), id: up.id };
    await saveSigningKey(mxSameId, name);
    await expect(openWithPrf(r, prf, name)).rejects.toThrow(/거래소가 금고와 다릅니다/);
    // 표기만 upbit로 바꾼 SHA-256 키도 열지 않는다(UpbitSigner.fromKey가 알고리즘을 다시 확인)
    await saveSigningKey({ ...mxSameId, exchange: "upbit", alg: "HMAC-SHA512" }, name);
    await expect(openWithPrf(r, prf, name)).rejects.toThrow(/HMAC-SHA512/);
  });

  it("upbit payload must hold exactly one upbit wallet", async () => {
    const up = await newSigningKey(SECRET, new Date(), "upbit");
    const w = { label: "a", netWork: "ETH", address: "0x000000000000000000000000000000000000dEaD", exchange: "upbit" as const };
    const base = { exchange: "upbit" as const, access_key: "mock-x", signing_key_id: up.id, policy: { limits: { KRW: "1" }, symbols: [] } };
    const s = { ...seal, prf_salt: newPrfSalt() };
    await expect(sealVault({ ...base, address_book: [w, { ...w, label: "b" }] }, prf, s)).rejects.toThrow();
    await expect(sealVault({ ...base, address_book: [{ ...w, exchange: undefined }] }, prf, s)).rejects.toThrow();
    await expect(sealVault({ ...base, address_book: [w] }, prf, s)).resolves.toBeTruthy();
  });

  it("a swapped key (id mismatch) or a missing key is refused; delete removes both", async () => {
    const name = db();
    const sk = await newSigningKey(SECRET);
    const { secret_key: _s, ...rest } = v1Payload;
    const r = await sealVault({ ...rest, signing_key_id: sk.id }, prf, { ...seal, prf_salt: newPrfSalt() });
    await saveRecord(r, name);
    await expect(openWithPrf(r, prf, name)).rejects.toThrow(/실행 키를 찾을 수 없습니다/);
    await saveSigningKey(await newSigningKey("other-dummy-secret"), name);
    await expect(openWithPrf(r, prf, name)).rejects.toThrow(/실행 키를 찾을 수 없습니다/);
    await saveSigningKey(sk, name);
    await deleteRecord(name);
    expect(await loadRecord(name)).toBeNull();
    expect(await loadSigningKey(name)).toBeNull();
  });
});
