import { describe, expect, it } from "vitest";
import { MexcSigner } from "@elysia-aid/shared";
import { hasExchangeKey, hasVirtualKeys, newPrfSalt, openVault, sealVault, VaultPayload, vaultKeys, type VaultRecord } from "../src/envelope.js";
import { base58Encode } from "@elysia-aid/shared";
import { loadPhoenixDelegateKey, loadRecord, loadSigningKey, savePhoenixDelegateKey, saveNewKeylessVault, saveRecord, saveSigningKey, vaultExistsText } from "../src/store.js";
import { newPhoenixDelegateKey } from "../src/phoenix/flow.js";
import { openPhoenixPrivateKey, phoenixKeyBinding } from "../src/phoenix/sealed-key.js";
import { onboardingRoute } from "../src/ui/onboarding.js";
import { newSigningKey } from "../src/signing-key.js";
import { noExchangeKeyText, openWithPrf, viewWithPrf } from "../src/session.js";
import { addExchangeKey, addVaultKey, listVaultKeys, readAddressBookForEdit, readPolicyForEdit, replaceExecutionKey, replaceVaultKey, updateAddressBook, updatePolicy } from "../src/vault-edit.js";
import { recommendedPolicy } from "../src/ui/policy-form.js";
import { vaultKeyRows } from "../src/ui/home.js";
import { b64u } from "../src/b64.js";

/**
 * 이슈 #128, 사용자 결정 2026-12-08
 * 1번: 가입은 거래소 키 없이 금고를 만든다(한도는 추천값). 주소록과 거래소 키는 설정에서 나중에 더한다.
 * 2번: 예전 가상거래소 키가 든 금고도 그대로 열리고, 그 키는 화면에서 숨긴다.
 * 더미 값만 쓴다(실제 거래소로는 아무것도 보내지 않는다).
 */

const prf = new Uint8Array(32).fill(9);
const meta = { created_at: "2026-12-08T00:00:00Z", origin: "https://vault.test", standalone: false, prf_via: "create" as const, access_key_hint: "", exchange: "none" as const };
const seal = { user_id: "usr_keyless", credential_id: b64u(new Uint8Array([4, 5, 6])), meta };
const db = () => `aid-vault-keyless-${Math.random()}`;
const NOW = new Date("2026-12-08T03:00:00Z");
const WALLET = { label: "내 지갑", netWork: "ETH", address: "0x000000000000000000000000000000000000dEaD" };
const REAL_LIKE = { accessKey: "mx0-dummy-access-key-01", secret: "dummy-secret-not-real-0001", hint: "mx0-…y-01" };

async function setupKeyless(name: string): Promise<VaultRecord> {
  const r = await sealVault({ address_book: [], policy: recommendedPolicy() }, prf, { ...seal, prf_salt: newPrfSalt() });
  await saveNewKeylessVault(r, name);
  return r;
}

describe("keyless vault payload (#128)", () => {
  it("accepts a payload with no exchange key and an empty address book; key fields are all-or-none", () => {
    const policy = recommendedPolicy();
    expect(VaultPayload.safeParse({ address_book: [], policy }).success).toBe(true);
    // 셋 중 일부만 있으면 거부
    expect(VaultPayload.safeParse({ address_book: [], policy, exchange: "mexc" }).success).toBe(false);
    expect(VaultPayload.safeParse({ address_book: [], policy, exchange: "mexc", access_key: "mx0vglDUMMY" }).success).toBe(false);
    expect(VaultPayload.safeParse({ address_book: [], policy, access_key: "mx0vglDUMMY", signing_key_id: "dummy-signing-key-id-0001" }).success).toBe(false);
    // 키 없는 금고에는 키 목록·업비트 지갑을 둘 수 없다
    expect(VaultPayload.safeParse({ address_book: [], policy, keys: [] }).success).toBe(false);
    expect(VaultPayload.safeParse({ address_book: [{ ...WALLET, exchange: "upbit" }], policy }).success).toBe(false);
    const p = VaultPayload.parse({ address_book: [WALLET], policy });
    expect(hasExchangeKey(p)).toBe(false);
    expect(hasVirtualKeys(p)).toBe(false);
    expect(vaultKeys(p, meta)).toEqual([]);
  });

  it("recommended policy fills every limit and symbol (fail-closed: no empty limits)", () => {
    const p = recommendedPolicy();
    expect(Object.keys(p.limits).length).toBeGreaterThan(0);
    expect(p.symbols.length).toBeGreaterThan(0);
    for (const s of p.symbols) expect(p.limits[s.base], s.symbol).toBeDefined();
  });

  it("detects old virtual-exchange vaults (mock- keys or the upbit venue) for display only", () => {
    const policy = recommendedPolicy();
    const signing_key_id = "dummy-signing-key-id-0001";
    expect(hasVirtualKeys(VaultPayload.parse({ exchange: "mexc", access_key: "mock-main-access-key-00001", signing_key_id, address_book: [WALLET], policy }))).toBe(true);
    expect(hasVirtualKeys(VaultPayload.parse({ exchange: "mexc", access_key: "mx0-dummy-access-key-01", signing_key_id, address_book: [WALLET], policy }))).toBe(false);
  });
});

describe("keyless vault: open, view and refuse to sign (#128)", () => {
  it("never produces a signer: opening for signing fails closed with a clear message", async () => {
    const name = db();
    const r = await setupKeyless(name);
    await expect(openWithPrf(r, prf, name)).rejects.toThrow(noExchangeKeyText());
    expect(await loadSigningKey(name)).toBeNull();
  });

  it("can be viewed (limits, address book) without a signing key", async () => {
    const name = db();
    const r = await setupKeyless(name);
    const v = await viewWithPrf(r, prf, name);
    expect(v).toMatchObject({ exchange: null, virtual: false, addressBook: [] });
    expect(v.policy).toEqual(recommendedPolicy());
    const pol = await readPolicyForEdit(r, prf, name);
    expect(pol.exchange).toBeNull();
    const dl = document.createElement("dl");
    dl.append(...vaultKeyRows(v, r.meta.access_key_hint));
    expect(dl.textContent).toContain("없음");
  });

  it("key management refuses a keyless vault until a key is added", async () => {
    const name = db();
    const r = await setupKeyless(name);
    await expect(listVaultKeys(r, prf, name)).rejects.toThrow(noExchangeKeyText());
  });

  it("limits can still be changed on a keyless vault", async () => {
    const name = db();
    const r = await setupKeyless(name);
    const policy = { ...recommendedPolicy(), limits: { ...recommendedPolicy().limits, USDT: "50" } };
    const next = await updatePolicy(r, prf, policy, name);
    expect((await viewWithPrf(next, prf, name)).policy.limits.USDT).toBe("50");
  });
});

describe("address book in settings (#128)", () => {
  it("adds, then removes, MEXC wallets; the sealed copy is what the vault reads", async () => {
    const name = db();
    const r = await setupKeyless(name);
    const r2 = await updateAddressBook(r, prf, [WALLET], name);
    expect(await loadRecord(name)).toEqual(r2);
    expect((await readAddressBookForEdit(r2, prf, name)).addressBook).toEqual([WALLET]);
    const r3 = await updateAddressBook(r2, prf, [], name);
    expect((await viewWithPrf(r3, prf, name)).addressBook).toEqual([]);
  });

  it("refuses duplicate labels, memo wallets and upbit wallets, and saves nothing", async () => {
    const name = db();
    const r = await setupKeyless(name);
    await expect(updateAddressBook(r, prf, [WALLET, { ...WALLET, address: "0x000000000000000000000000000000000000bEEF" }], name)).rejects.toThrow("같은 라벨");
    await expect(updateAddressBook(r, prf, [{ ...WALLET, secondary_address: "123" }], name)).rejects.toThrow("메모");
    await expect(updateAddressBook(r, prf, [{ ...WALLET, exchange: "upbit" }], name)).rejects.toThrow("MEXC형");
    expect(await loadRecord(name)).toEqual(r);
  });

  it("an old virtual-exchange vault still opens, but its address book is not changed (decision 2)", async () => {
    const name = db();
    const sk = await newSigningKey("dummy-mock-secret-not-real");
    const r = await sealVault(
      { exchange: "mexc", access_key: "mock-main-access-key-00001", signing_key_id: sk.id, address_book: [WALLET], policy: recommendedPolicy() },
      prf,
      { ...seal, meta: { ...meta, exchange: "mexc", access_key_hint: "mock…0001" }, prf_salt: newPrfSalt() },
    );
    await saveSigningKey(sk, name);
    await saveRecord(r, name);
    // 예전처럼 열린다(서명 경로 포함)
    const opened = await openWithPrf(r, prf, name);
    expect(opened.keys.map((k) => k.accessKey)).toEqual(["mock-main-access-key-00001"]);
    const v = await viewWithPrf(r, prf, name);
    expect(v.virtual).toBe(true);
    // 화면에는 키를 보이지 않는다
    const dl = document.createElement("dl");
    dl.append(...vaultKeyRows(v, r.meta.access_key_hint));
    expect(dl.textContent).toContain("숨겼습니다");
    expect(dl.textContent).not.toContain("mock");
    expect((await readAddressBookForEdit(r, prf, name)).virtual).toBe(true);
    await expect(updateAddressBook(r, prf, [{ ...WALLET, label: "새 지갑" }], name)).rejects.toThrow("가상거래소");
    // 실제 키도 넣지 않는다(예전 모의 등록 한도와 함께 들어가지 않게, 리뷰 2회차)
    await expect(addVaultKey(r, prf, { purpose: "withdraw", accessKey: REAL_LIKE.accessKey, secret: REAL_LIKE.secret, hint: REAL_LIKE.hint }, name, NOW)).rejects.toThrow("실제 거래소 키");
    await expect(replaceExecutionKey(r, prf, { accessKey: REAL_LIKE.accessKey, secret: REAL_LIKE.secret }, REAL_LIKE.hint, name, NOW)).rejects.toThrow("실제 거래소 키");
    await expect(replaceVaultKey(r, prf, sk.id, REAL_LIKE, undefined, name, NOW)).rejects.toThrow("실제 거래소 키");
    expect(await loadRecord(name)).toEqual(r);
  });
});

describe("adding the first exchange key in settings (#128)", () => {
  // 사용자가 키 추가 화면에서 정한 한도(추천값과 다르다)
  const CHOSEN = { limits: { EL: "1000" }, symbols: [{ symbol: "ELUSDT", base: "EL", quote: "USDT" }] };

  it("stores a non-extractable key with the sealed record and the limits chosen on that screen; the vault can then sign with it", async () => {
    const name = db();
    const r = await setupKeyless(name);
    const r2 = await addExchangeKey(r, prf, REAL_LIKE, CHOSEN, name, NOW);
    expect(r2.meta.exchange).toBe("mexc");
    expect(r2.meta.access_key_hint).toBe(REAL_LIKE.hint);
    expect(await loadRecord(name)).toEqual(r2);
    const stored = await loadSigningKey(name);
    expect(stored?.key.extractable).toBe(false);
    const payload = await openVault(r2, prf);
    if ("secret_key" in payload) throw new Error("expected v2");
    expect(payload).toMatchObject({ exchange: "mexc", access_key: REAL_LIKE.accessKey, signing_key_id: stored!.id });
    // 시크릿 평문은 봉인된 내용에도 없다
    expect(JSON.stringify(payload)).not.toContain(REAL_LIKE.secret);
    const opened = await openWithPrf(r2, prf, name);
    const want = await (await MexcSigner.fromSecret(REAL_LIKE.secret)).sign("a=1");
    expect(opened.exchange).toBe("mexc");
    expect(await opened.keys[0]!.signer.sign("a=1")).toBe(want);
    // 가입 때 자동으로 넣은 추천 한도가 아니라, 키와 함께 확인한 한도로 서명한다(리뷰 1회차)
    expect(opened.policy).toEqual(CHOSEN);
    expect(opened.policy).not.toEqual(recommendedPolicy());
  });

  it("refuses empty values, practice (mock-) keys and a vault that already has a key; nothing is saved", async () => {
    const name = db();
    const r = await setupKeyless(name);
    await expect(addExchangeKey(r, prf, { ...REAL_LIKE, secret: " " }, CHOSEN, name, NOW)).rejects.toThrow("모두 입력");
    await expect(addExchangeKey(r, prf, { ...REAL_LIKE, accessKey: "mock-anything-000001" }, CHOSEN, name, NOW)).rejects.toThrow("연습용");
    // 형식이 틀린 한도도 거부(키만 들어가지 않는다)
    await expect(addExchangeKey(r, prf, REAL_LIKE, { limits: { EL: "-1" }, symbols: [] }, name, NOW)).rejects.toThrow();
    expect(await loadRecord(name)).toEqual(r);
    expect(await loadSigningKey(name)).toBeNull();
    const r2 = await addExchangeKey(r, prf, REAL_LIKE, CHOSEN, name, NOW);
    await expect(addExchangeKey(r2, prf, { ...REAL_LIKE, accessKey: "mx0-dummy-access-key-02" }, CHOSEN, name, NOW)).rejects.toThrow("이미 거래소 키");
    expect(await loadRecord(name)).toEqual(r2);
  });

  it("after adding a key, address book changes are what the signing path checks", async () => {
    const name = db();
    const r = await addExchangeKey(await setupKeyless(name), prf, REAL_LIKE, CHOSEN, name, NOW);
    const r2 = await updateAddressBook(r, prf, [WALLET], name);
    expect((await openWithPrf(r2, prf, name)).addressBook).toEqual([WALLET]);
    const r3 = await updateAddressBook(r2, prf, [], name);
    expect((await openWithPrf(r3, prf, name)).addressBook).toEqual([]);
  });
});

/** 새 Phoenix 위임 키(봉인)를 만들어 이 금고 DB에 둔다. 메인 지갑 주소는 실행 중 만든 더미 공개키다 */
async function addPhoenixKey(r: VaultRecord, name: string) {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign"])) as CryptoKeyPair;
  const authority = base58Encode(new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)));
  const k = await newPhoenixDelegateKey(authority, 0, prf, phoenixKeyBinding(r), NOW);
  await savePhoenixDelegateKey(k, name);
  return k;
}

describe("sign-up never overwrites an existing vault (#128 ops review)", () => {
  it("#/onboarding on a device that has a vault goes home; only re-registration replaces a vault", () => {
    expect(onboardingRoute("onboarding", true)).toBe("home");
    expect(onboardingRoute("onboarding", false)).toBe("new");
    expect(onboardingRoute("reregister/start", true)).toBe("reregister");
    expect(onboardingRoute("reregister/start", false)).toBe("reregister");
  });

  it("saving a new vault is refused when one exists: the old vault, its signing key and the Phoenix delegate key stay", async () => {
    const name = db();
    const r = await addExchangeKey(await setupKeyless(name), prf, REAL_LIKE, { limits: { EL: "1000" }, symbols: [{ symbol: "ELUSDT", base: "EL", quote: "USDT" }] }, name, NOW);
    const phoenix = await addPhoenixKey(r, name);
    const signing = await loadSigningKey(name);
    const other = await sealVault({ address_book: [], policy: recommendedPolicy() }, prf, { ...seal, user_id: "usr_other", prf_salt: newPrfSalt() });
    await expect(saveNewKeylessVault(other, name)).rejects.toThrow(vaultExistsText());
    expect(await loadRecord(name)).toEqual(r);
    expect((await loadSigningKey(name))?.id).toBe(signing!.id);
    expect(await loadPhoenixDelegateKey(name)).toEqual(phoenix);
    // 기존 금고의 Phoenix 위임 키는 그대로 풀린다
    await expect(openPhoenixPrivateKey((await loadPhoenixDelegateKey(name))!, prf, phoenixKeyBinding(r))).resolves.toBeInstanceOf(CryptoKey);
    // 재등록(replace)만 비우고 바꾼다
    await saveNewKeylessVault(other, name, { replace: true });
    expect(await loadRecord(name)).toEqual(other);
    expect(await loadSigningKey(name)).toBeNull();
    expect(await loadPhoenixDelegateKey(name)).toBeNull();
  });
});

describe("Phoenix delegation survives vault reseals (#128 ops review)", () => {
  it("after updateAddressBook and addExchangeKey re-seal the vault, the delegate key still opens with the same passkey", async () => {
    const name = db();
    const r = await setupKeyless(name);
    const phoenix = await addPhoenixKey(r, name);
    const r2 = await updateAddressBook(r, prf, [WALLET], name);
    const r3 = await addExchangeKey(r2, prf, REAL_LIKE, { limits: { EL: "1000" }, symbols: [{ symbol: "ELUSDT", base: "EL", quote: "USDT" }] }, name, NOW);
    // 재봉인해도 레코드 헤더(user_id·credential_id·prf_salt)는 같다: 위임 키 봉투가 묶인 값
    for (const next of [r2, r3]) expect(phoenixKeyBinding(next)).toEqual(phoenixKeyBinding(r));
    const loaded = (await loadPhoenixDelegateKey(name))!;
    expect(loaded).toEqual(phoenix);
    const key = await openPhoenixPrivateKey(loaded, prf, phoenixKeyBinding(r3));
    expect(key.extractable).toBe(false);
    // 다른 PRF로는 풀리지 않는다(봉투는 그대로 이 패스키에만 묶여 있다)
    await expect(openPhoenixPrivateKey(loaded, new Uint8Array(32).fill(1), phoenixKeyBinding(r3))).rejects.toThrow(/풀지 못했습니다/);
  });
});

describe("sign-up storage (#128)", () => {
  it("a new keyless vault replaces the previous vault's signing key (no old key left to sign with)", async () => {
    const name = db();
    const old = await newSigningKey("dummy-old-secret-not-real");
    await saveSigningKey(old, name);
    expect(await loadSigningKey(name)).not.toBeNull();
    const r = await setupKeyless(name);
    expect(await loadSigningKey(name)).toBeNull();
    expect(await loadRecord(name)).toEqual(r);
  });
});
