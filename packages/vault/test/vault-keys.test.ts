import { describe, expect, it } from "vitest";
import { keyUsage, MexcSigner } from "@elysia-aid/shared";
import {
  HKDF_INFO,
  newPrfSalt,
  openVault,
  sealVault,
  sealVaultV1,
  vaultKeyPermissions,
  vaultKeyReportedPermissions,
  vaultKeys,
  VaultPayload,
  type KeyCheck,
  type VaultRecord,
} from "../src/envelope.js";
import { deleteRecord, loadExtraSigningKey, loadRecord, loadSigningKey, saveNewVault, saveRecord, saveSigningKey } from "../src/store.js";
import { keyKind, newSigningKey } from "../src/signing-key.js";
import { openWithPrf } from "../src/session.js";
import { addVaultKey, removeVaultKey, replaceExecutionKey, updatePolicy } from "../src/vault-edit.js";
import { b64u, unb64u } from "../src/b64.js";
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
const tradeCheck: KeyCheck = {
  permissions: { read: "yes", trade: "yes", withdraw: "no" },
  checked_at: "2026-12-03T00:00:00Z",
  source: "wallet_probe_via_server",
};

async function hmacHex(secret: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, true, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(QUERY)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** v2 payload로 연다(이 파일의 레코드는 모두 v2) */
async function open2(r: VaultRecord, prfOut: BufferSource): Promise<VaultPayload> {
  const p = await openVault(r, prfOut);
  if ("secret_key" in p) throw new Error("expected a v2 payload");
  return p;
}

/** 지금(키 목록이 생기기 전) 형식의 금고: keys 없음 */
async function setupLegacy(name: string) {
  const sk = await newSigningKey("dummy-old-secret");
  const r = await sealVault({ ...base, signing_key_id: sk.id }, prf, { ...seal, prf_salt: newPrfSalt() });
  await saveSigningKey(sk, name);
  await saveRecord(r, name);
  return { r, primaryId: sk.id };
}

/**
 * 봉인 헤더(AAD)를 문서에 적힌 그대로 다시 구현해 연다. envelope.ts의 AAD·HKDF 형식이 바뀌면 이 테스트가 깨진다.
 * AAD = JSON([HKDF_INFO, part, v, user_id, credential_id, prf_salt])
 */
async function openByDocumentedAad(r: VaultRecord, prfOut: Uint8Array<ArrayBuffer>): Promise<unknown> {
  const enc = new TextEncoder();
  const aad = (part: string) => enc.encode(JSON.stringify(["elysia-aid/vault/v1", part, r.v, r.user_id, r.credential_id, r.prf_salt]));
  const ikm = await crypto.subtle.importKey("raw", prfOut, "HKDF", false, ["deriveKey"]);
  const kek = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: unb64u(r.prf_salt), info: enc.encode("elysia-aid/vault/v1") },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
  const dekRaw = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64u(r.wrapped_dek.iv), additionalData: aad("dek") }, kek, unb64u(r.wrapped_dek.ct));
  const dek = await crypto.subtle.importKey("raw", dekRaw, "AES-GCM", false, ["decrypt"]);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64u(r.payload.iv), additionalData: aad("payload") }, dek, unb64u(r.payload.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}

describe("vault key list: existing records (#42)", () => {
  it("a vault without a key list opens and reads its key as one combined key with no permission check", async () => {
    const name = db();
    const { r, primaryId } = await setupLegacy(name);
    const p = await open2(r, prf);
    expect(p.keys).toBeUndefined();
    const keys = vaultKeys(p, r.meta);
    expect(keys).toEqual([{ purpose: "combined", access_key: "mx0-dummy-old-access", signing_key_id: primaryId, hint: "mx0-…old1" }]);
    // 확인 기록이 없으면 모든 권한이 있는 것으로 본다: 출금 포함, 매번 폰 승인, 위임·로컬 서명기 조건 불충족
    const usage = keyUsage(vaultKeyPermissions(keys[0]!));
    expect(usage.effective).toEqual({ read: true, trade: true, withdraw: true });
    expect(usage.approvalEveryUse).toBe(true);
    expect(usage.delegate).toBe(false);
    // 열면 키 하나(합친 키 = 주 키), 권한은 모두 unknown
    const o = await openWithPrf(r, prf, name);
    expect(o.keys.map((k) => [k.purpose, k.accessKey, k.primary])).toEqual([["combined", "mx0-dummy-old-access", true]]);
    expect(o.keys[0]!.permissions).toEqual({ read: "unknown", trade: "unknown", withdraw: "unknown" });
    expect(await primaryKey(o).signer.sign(QUERY)).toBe(await hmacHex("dummy-old-secret"));
  });

  it("a v1 vault (secret inside) is migrated and then a key can be added", async () => {
    const name = db();
    const old = await sealVaultV1({ ...base, secret_key: "dummy-old-secret" }, prf, { ...seal, prf_salt: newPrfSalt() });
    await saveRecord(old, name);
    const next = await addVaultKey(old, prf, { purpose: "trade", accessKey: "mx0-dummy-trade", secret: "dummy-trade-secret", hint: "mx0-…trad" }, name);
    expect(next.v).toBe(2);
    const p = await open2(next, prf);
    expect(JSON.stringify(p)).not.toContain("dummy-old-secret");
    expect(JSON.stringify(p)).not.toContain("dummy-trade-secret");
    expect(p.keys!.map((k) => k.purpose)).toEqual(["combined", "trade"]);
    expect(await primaryKey(await openWithPrf(next, prf, name)).signer.sign(QUERY)).toBe(await hmacHex("dummy-old-secret"));
  });
});

describe("vault key list: new format (#42)", () => {
  it("seals and opens a payload with a key list; header (AAD) format and version are unchanged", async () => {
    const payload: VaultPayload = {
      ...base,
      signing_key_id: "dummy-signing-key-id-0001",
      keys: [
        { purpose: "combined", access_key: "mx0-dummy-old-access", signing_key_id: "dummy-signing-key-id-0001", hint: "mx0-…old1" },
        { purpose: "trade", access_key: "mx0-dummy-trade", signing_key_id: "dummy-signing-key-id-0002", hint: "mx0-…trad", check: tradeCheck },
      ],
    };
    const r = await sealVault(payload, prf, { ...seal, prf_salt: newPrfSalt() });
    expect(r.v).toBe(2);
    expect(HKDF_INFO).toBe("elysia-aid/vault/v1");
    expect(await open2(r, prf)).toEqual(payload);
    expect(await openByDocumentedAad(r, prf)).toEqual(payload);
    // 헤더를 바꿔 끼우면 여전히 열리지 않는다
    await expect(openVault({ ...r, user_id: "usr_other" }, prf)).rejects.toThrow();
    expect(vaultKeys(await open2(r, prf), r.meta)).toEqual(payload.keys);
    // 저장된 판정은 화면 안내용으로 그대로 읽힌다
    expect(vaultKeyReportedPermissions(payload.keys![1]!)).toEqual({ permissions: tradeCheck.permissions, source: "wallet_probe_via_server" });
  });

  it("permission source: a stored 'no' is never trusted for use, whatever the source label (D39, fail closed until verified evidence exists)", () => {
    const key = (check?: KeyCheck) => ({
      purpose: "trade" as const,
      access_key: "mx0-dummy-trade",
      signing_key_id: "dummy-signing-key-id-0002",
      hint: "h",
      ...(check ? { check } : {}),
    });
    const no = { read: "yes", trade: "yes", withdraw: "no" } as const;
    for (const source of ["wallet_probe_via_server", "signer_probe_via_server", "user_confirmed", "enclave_probe"] as const) {
      const perms = vaultKeyPermissions(key({ ...tradeCheck, permissions: no, source }));
      expect(perms).toEqual({ read: "yes", trade: "yes", withdraw: "unknown" });
      const u = keyUsage(perms);
      expect([u.delegate, u.localSigner, u.approvalEveryUse]).toEqual([false, false, true]);
      // 서버를 거친 결과가 권한을 보이면 그대로(더 엄격한 쪽)
      expect(vaultKeyPermissions(key({ ...tradeCheck, permissions: { read: "no", trade: "no", withdraw: "yes" }, source }))).toEqual({
        read: "unknown",
        trade: "unknown",
        withdraw: "yes",
      });
    }
    // 화면 안내용으로는 저장된 값과 출처가 그대로 보인다
    expect(vaultKeyReportedPermissions(key({ ...tradeCheck, permissions: no, source: "enclave_probe" }))).toEqual({ permissions: no, source: "enclave_probe" });
    expect(vaultKeyPermissions(key())).toEqual({ read: "unknown", trade: "unknown", withdraw: "unknown" });
    expect(vaultKeyReportedPermissions(key())).toEqual({ permissions: { read: "unknown", trade: "unknown", withdraw: "unknown" }, source: null });
  });

  it("refuses inconsistent key lists", () => {
    const k = (purpose: "trade" | "withdraw" | "combined", n: number) => ({
      purpose,
      access_key: `mx0-dummy-${n}`,
      signing_key_id: `dummy-signing-key-id-000${n}`,
      hint: `mx0-…${n}`,
    });
    const p = (keys: unknown[], extra: object = {}) =>
      VaultPayload.safeParse({ ...base, access_key: "mx0-dummy-1", signing_key_id: "dummy-signing-key-id-0001", keys, ...extra }).success;
    expect(p([k("combined", 1)])).toBe(true);
    expect(p([k("combined", 1), k("trade", 2), k("withdraw", 3)])).toBe(true);
    // 주 키가 목록에 없음
    expect(p([k("trade", 2)])).toBe(false);
    // 주 키 id는 있으나 access_key가 다름
    expect(p([{ ...k("combined", 1), access_key: "mx0-dummy-other" }])).toBe(false);
    // 같은 용도 2개
    expect(p([k("trade", 1), k("trade", 2)])).toBe(false);
    // 같은 키 id·access key 중복
    expect(p([k("combined", 1), { ...k("trade", 2), signing_key_id: "dummy-signing-key-id-0001" }])).toBe(false);
    expect(p([k("combined", 1), { ...k("trade", 2), access_key: "mx0-dummy-1" }])).toBe(false);
    // 빈 목록, 4개 이상
    expect(p([])).toBe(false);
    expect(p([k("combined", 1), k("trade", 2), k("withdraw", 3), { ...k("trade", 4), purpose: "combined" }])).toBe(false);
    // 모르는 필드·잘못된 판정 값은 받지 않는다(strict)
    expect(p([{ ...k("combined", 1), secret: "x" }])).toBe(false);
    expect(p([{ ...k("combined", 1), check: { ...tradeCheck, source: "server" } }])).toBe(false);
    expect(p([{ ...k("combined", 1), check: { ...tradeCheck, permissions: { read: "yes", trade: "yes", withdraw: "maybe" } } }])).toBe(false);
    expect(p([{ ...k("combined", 1), check: { ...tradeCheck, checked_at: "어제" } }])).toBe(false);
  });
});

describe("vault key add/remove (#42)", () => {
  it("adds a key: the primary key and meta stay, the new key is stored non-extractable and signs with its own secret", async () => {
    const name = db();
    const { r, primaryId } = await setupLegacy(name);
    const next = await addVaultKey(r, prf, { purpose: "trade", accessKey: "mx0-dummy-trade", secret: "dummy-trade-secret", hint: "mx0-…trad", check: tradeCheck }, name);
    expect(next.meta).toEqual(r.meta);
    expect(next.prf_salt).toBe(r.prf_salt);
    expect((await loadRecord(name))!.payload).toEqual(next.payload);
    const p = await open2(next, prf);
    expect(p.signing_key_id).toBe(primaryId);
    expect(p.access_key).toBe("mx0-dummy-old-access");
    expect(JSON.stringify(p)).not.toContain("dummy-trade-secret");
    const [combined, trade] = p.keys!;
    expect(combined).toEqual({ purpose: "combined", access_key: "mx0-dummy-old-access", signing_key_id: primaryId, hint: "mx0-…old1" });
    expect(trade).toMatchObject({ purpose: "trade", access_key: "mx0-dummy-trade", hint: "mx0-…trad", check: tradeCheck });
    const extra = (await loadExtraSigningKey(trade!.signing_key_id, name))!;
    expect(extra.key.extractable).toBe(false);
    expect(await MexcSigner.fromKey(extra.key).sign(QUERY)).toBe(await hmacHex("dummy-trade-secret"));
    // 주 키 자리는 그대로
    expect((await loadSigningKey(name))!.id).toBe(primaryId);
    expect(await primaryKey(await openWithPrf(next, prf, name)).signer.sign(QUERY)).toBe(await hmacHex("dummy-old-secret"));
  });

  it("refuses a second key of the same purpose and a duplicate access key", async () => {
    const name = db();
    const { r } = await setupLegacy(name);
    await expect(addVaultKey(r, prf, { purpose: "combined", accessKey: "mx0-dummy-x", secret: "s", hint: "h" }, name)).rejects.toThrow(/같은 용도/);
    await expect(addVaultKey(r, prf, { purpose: "trade", accessKey: "mx0-dummy-old-access", secret: "s", hint: "h" }, name)).rejects.toThrow(/이미 등록된/);
    const a = await addVaultKey(r, prf, { purpose: "trade", accessKey: "mx0-dummy-trade", secret: "s1", hint: "h" }, name);
    await expect(addVaultKey(a, prf, { purpose: "trade", accessKey: "mx0-dummy-trade2", secret: "s2", hint: "h" }, name)).rejects.toThrow(/같은 용도/);
    // 실패한 시도는 레코드를 바꾸지 않는다
    expect((await loadRecord(name))!.payload).toEqual(a.payload);
  });

  it("a failed add (record would not seal) leaves no stored extra key behind", async () => {
    const name = db();
    const { r } = await setupLegacy(name);
    await expect(addVaultKey(r, prf, { purpose: "trade", accessKey: "mx0-dummy-trade", secret: "s", hint: "x".repeat(17) }, name)).rejects.toThrow();
    expect((await loadRecord(name))!.payload).toEqual(r.payload);
    // 저장소에 레코드와 주 키 말고 남은 값이 없다
    const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => {
        const g = req.result.transaction("vault", "readonly").objectStore("vault").getAllKeys();
        g.onsuccess = () => (req.result.close(), resolve(g.result));
        g.onerror = () => reject(g.error);
      };
      req.onerror = () => reject(req.error);
    });
    expect([...keys].sort()).toEqual(["record", "signing_key"]);
  });

  it("saving a new vault (onboarding) clears the previous vault's added keys", async () => {
    const name = db();
    const { r } = await setupLegacy(name);
    const added = await addVaultKey(r, prf, { purpose: "trade", accessKey: "mx0-dummy-trade", secret: "s", hint: "h" }, name);
    const oldExtra = (await open2(added, prf)).keys![1]!.signing_key_id;
    const sk = await newSigningKey("dummy-fresh-secret");
    const fresh = await sealVault({ ...base, signing_key_id: sk.id }, prf, { ...seal, prf_salt: newPrfSalt() });
    await saveNewVault(fresh, sk, name);
    expect(await loadExtraSigningKey(oldExtra, name)).toBeNull();
    expect((await loadSigningKey(name))!.id).toBe(sk.id);
    expect(await primaryKey(await openWithPrf(fresh, prf, name)).signer.sign(QUERY)).toBe(await hmacHex("dummy-fresh-secret"));
  });

  it("removes an added key and its stored signing key; the primary key cannot be removed", async () => {
    const name = db();
    const { r, primaryId } = await setupLegacy(name);
    const added = await addVaultKey(r, prf, { purpose: "withdraw", accessKey: "mx0-dummy-wd", secret: "dummy-wd-secret", hint: "mx0-…wd" }, name);
    const wdId = (await open2(added, prf)).keys![1]!.signing_key_id;
    await expect(removeVaultKey(added, prf, primaryId, name)).rejects.toThrow(/주 키는 지울 수 없습니다/);
    await expect(removeVaultKey(added, prf, "dummy-signing-key-id-none", name)).rejects.toThrow(/없는 키/);
    // 거부된 삭제는 레코드·주 키·추가 키를 건드리지 않는다
    expect((await loadRecord(name))!.payload).toEqual(added.payload);
    expect((await loadSigningKey(name))!.id).toBe(primaryId);
    expect(await loadExtraSigningKey(wdId, name)).not.toBeNull();
    const next = await removeVaultKey(added, prf, wdId, name);
    expect((await open2(next, prf)).keys).toEqual([{ purpose: "combined", access_key: "mx0-dummy-old-access", signing_key_id: primaryId, hint: "mx0-…old1" }]);
    expect(await loadExtraSigningKey(wdId, name)).toBeNull();
    expect((await loadRecord(name))!.payload).toEqual(next.payload);
    expect(await primaryKey(await openWithPrf(next, prf, name)).signer.sign(QUERY)).toBe(await hmacHex("dummy-old-secret"));
  });

  it("replacing the primary key updates its list entry, drops its old check and keeps the other keys", async () => {
    const name = db();
    const { r } = await setupLegacy(name);
    const added = await addVaultKey(r, prf, { purpose: "trade", accessKey: "mx0-dummy-trade", secret: "dummy-trade-secret", hint: "mx0-…trad", check: tradeCheck }, name);
    const tradeBefore = (await open2(added, prf)).keys![1]!;
    const next = await replaceExecutionKey(added, prf, { accessKey: "mx0-dummy-new-access", secret: "dummy-new-secret" }, "mx0-…new1", name);
    const p = await open2(next, prf);
    expect(p.keys).toEqual([{ purpose: "combined", access_key: "mx0-dummy-new-access", signing_key_id: p.signing_key_id, hint: "mx0-…new1" }, tradeBefore]);
    expect(await primaryKey(await openWithPrf(next, prf, name)).signer.sign(QUERY)).toBe(await hmacHex("dummy-new-secret"));
    // 다른 키와 같은 access key로는 교체되지 않는다
    const primaryBefore = (await loadSigningKey(name))!.id;
    await expect(replaceExecutionKey(next, prf, { accessKey: "mx0-dummy-trade", secret: "x" }, "h", name)).rejects.toThrow();
    // 거부된 교체는 레코드·주 키를 건드리지 않는다
    expect((await loadRecord(name))!.payload).toEqual(next.payload);
    expect((await loadSigningKey(name))!.id).toBe(primaryBefore);
  });

  it("policy edits keep the key list", async () => {
    const name = db();
    const { r } = await setupLegacy(name);
    const added = await addVaultKey(r, prf, { purpose: "trade", accessKey: "mx0-dummy-trade", secret: "s", hint: "h" }, name);
    const before = (await open2(added, prf)).keys;
    const next = await updatePolicy(added, prf, { limits: { EL: "9000" }, symbols: [] }, name);
    expect((await open2(next, prf)).keys).toEqual(before);
  });

  it("an added key on an upbit vault uses the upbit algorithm", async () => {
    const name = db();
    const sk = await newSigningKey("dummy-upbit-secret", new Date(), "upbit");
    const r = await sealVault(
      {
        exchange: "upbit",
        access_key: "dummy-upbit-access",
        signing_key_id: sk.id,
        address_book: [{ label: "업비트", exchange: "upbit", netWork: "ETH", address: "0x000000000000000000000000000000000000dEaD" }],
        policy: base.policy,
      } as VaultPayload,
      prf,
      { ...seal, prf_salt: newPrfSalt() },
    );
    await saveSigningKey(sk, name);
    await saveRecord(r, name);
    const next = await addVaultKey(r, prf, { purpose: "trade", accessKey: "dummy-upbit-trade", secret: "dummy-upbit-trade-secret", hint: "upb…trad" }, name);
    const id = (await open2(next, prf)).keys![1]!.signing_key_id;
    expect(keyKind((await loadExtraSigningKey(id, name))!)).toEqual({ exchange: "upbit", alg: "HMAC-SHA512" });
  });

  it("deleting the vault deletes added keys too", async () => {
    const name = db();
    const { r } = await setupLegacy(name);
    const added = await addVaultKey(r, prf, { purpose: "trade", accessKey: "mx0-dummy-trade", secret: "s", hint: "h" }, name);
    const id = (await open2(added, prf)).keys![1]!.signing_key_id;
    await deleteRecord(name);
    expect(await loadRecord(name)).toBeNull();
    expect(await loadSigningKey(name)).toBeNull();
    expect(await loadExtraSigningKey(id, name)).toBeNull();
  });
});
