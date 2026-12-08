import { AddressBookEntry, purposeFit, VaultPolicy, type KeyPermissions, type PurposeFit } from "@elysia-aid/shared";
import { probeSignerFor, probeWithSigner, signerForVaultKey, type SendProbe } from "./key-probe.js";
import {
  hasExchangeKey,
  hasVirtualKeys,
  MAX_VAULT_KEYS,
  openVault,
  sealVault,
  vaultKeyPermissions,
  vaultKeyReportedPermissions,
  vaultKeys,
  type KeyCheck,
  type KeyPurpose,
  type KeyedVaultPayload,
  type VaultKey,
  type VaultPayload,
  type VaultRecord,
} from "./envelope.js";
import { checkPrimaryKey, noExchangeKeyText } from "./session.js";
import { unb64u } from "./b64.js";
import { loadRecord, saveRecord, saveRecordAndDeleteExtraKey, saveRecordAndExtraKey, saveRecordAndKey, saveRecordReplaceExtraKey } from "./store.js";
import { newSigningKey } from "./signing-key.js";
import { t } from "./i18n/index.js";

/**
 * 금고 수정(A-4). 승인과 같은 원칙: 생체 인증(PRF)으로 열고 → 바꾸고 → 같은 패스키·salt로 다시 봉인한다.
 * v1 금고는 먼저 v2로 옮긴 뒤 수정한다(checkPrimaryKey).
 */
async function openV2(record: VaultRecord, prf: BufferSource, dbName?: string): Promise<{ record: VaultRecord; payload: VaultPayload }> {
  // 주 키 확인 + v1 이전. 추가 키는 열지 않는다: 추가 키 자리가 빠진 금고도 수정·키 삭제로 고칠 수 있어야 한다(#43 리뷰 2회차)
  await checkPrimaryKey(record, prf, dbName);
  const current = (await loadRecord(dbName)) ?? record;
  const payload = await openVault(current, prf);
  if ("secret_key" in payload) throw new Error(t("set.err.migrateFailed"));
  return { record: current, payload };
}

function resealInput(r: VaultRecord, meta: VaultRecord["meta"]) {
  return { user_id: r.user_id, credential_id: r.credential_id, prf_salt: unb64u(r.prf_salt), meta };
}

/** 키를 다루는 수정은 거래소 키가 있는 금고에서만 한다(#128). 없으면 먼저 addExchangeKey */
async function openKeyed(record: VaultRecord, prf: BufferSource, dbName?: string): Promise<{ record: VaultRecord; payload: KeyedVaultPayload }> {
  const { record: r, payload } = await openV2(record, prf, dbName);
  if (!hasExchangeKey(payload)) throw new Error(noExchangeKeyText());
  return { record: r, payload };
}

/**
 * 예전 가상거래소 금고(hasVirtualKeys)에 실제 키(mock- 아님)를 넣지 않는다(#128 리뷰 2회차).
 * 그 금고에는 예전 모의 등록이 자동으로 채운 한도가 봉인돼 있어, 실제 키가 사용자가 확인하지 않은 한도와 함께 들어가게 된다.
 * 화면(서버 모드 키 관리)도 숨기지만 함수 단계에서 한 번 더 막는다. 실제 거래소는 새 금고(재등록)에서 쓴다.
 * 업비트 금고는 대상이 아니다: 실제 업비트 어댑터가 없어 그 금고의 키는 어느 것이든 가상 업비트에서만 쓰인다(데모의 키 추가가 그대로 동작해야 한다).
 */
function assertNoRealKeyInVirtual(payload: VaultPayload, accessKey: string): void {
  if (payload.exchange === "mexc" && hasVirtualKeys(payload) && !accessKey.trim().startsWith("mock-")) throw new Error(t("set.err.noRealKeyInVirtual"));
}

/**
 * 수정 화면의 "현재 한도 불러오기"(#45, #54 운영 메모). 모든 키를 여는 openWithPasskey 대신 주 키만 확인하는 수정 경로로 연다:
 * 추가 키 자리가 빠진 금고도 화면에서 한도를 고칠 수 있다. 서명기는 만들지 않는다.
 * exchange: 거래소 키 없는 금고(#128)는 null(한도 입력은 MEXC 자산·심볼로 한다. 거래소 키는 MEXC만 더할 수 있다).
 */
export async function readPolicyForEdit(record: VaultRecord, prf: BufferSource, dbName?: string): Promise<{ record: VaultRecord; policy: VaultPolicy; exchange: VaultPayload["exchange"] | null }> {
  const { record: r, payload } = await openV2(record, prf, dbName);
  return { record: r, policy: payload.policy, exchange: payload.exchange ?? null };
}

/**
 * 주소록 보기(#128 설정의 주소록 화면). virtual: 예전 가상거래소 금고(주소록을 바꾸지 않는다, updateAddressBook)
 */
export async function readAddressBookForEdit(record: VaultRecord, prf: BufferSource, dbName?: string): Promise<{ record: VaultRecord; addressBook: AddressBookEntry[]; virtual: boolean }> {
  const { record: r, payload } = await openV2(record, prf, dbName);
  return { record: r, addressBook: payload.address_book, virtual: hasVirtualKeys(payload) };
}

/**
 * 출금 주소록 바꾸기(#128, 사용자 결정 2026-12-08 1번: 주소록은 설정에서 나중에 더한다). 생체 인증(PRF)으로 열고 같은 패스키로 다시 봉인한다.
 * - MEXC형 지갑만 받는다(업비트 지갑은 가상 업비트 금고에만 있었다). 라벨은 겹칠 수 없다.
 * - 예전 가상거래소 금고(hasVirtualKeys)는 바꾸지 않는다: 연습 키로 서명하는 출금 대상을 늘리지 않는다. 실제 거래소는 새 금고에서 쓴다.
 * - 서버 사본은 호출자가 저장 뒤에 보낸다(syncAddressBook). 금고 정책은 이 봉인된 주소록만 본다.
 */
export async function updateAddressBook(record: VaultRecord, prf: BufferSource, entries: AddressBookEntry[], dbName?: string): Promise<VaultRecord> {
  const parsed = entries.map((e) => AddressBookEntry.parse(e));
  if (parsed.some((e) => e.exchange !== undefined && e.exchange !== "mexc")) throw new Error(t("set.err.mexcWalletOnly"));
  if (parsed.some((e) => e.secondary_address !== undefined)) throw new Error(t("set.err.memoWallet"));
  if (new Set(parsed.map((e) => e.label)).size !== parsed.length) throw new Error(t("set.err.dupLabel"));
  const { record: r, payload } = await openV2(record, prf, dbName);
  if (hasVirtualKeys(payload)) throw new Error(t("set.err.virtualAddressBook"));
  const next = await sealVault({ ...payload, address_book: parsed }, prf, resealInput(r, r.meta));
  await saveRecord(next, dbName);
  return next;
}

/**
 * 가입 03에서 연결한 Phantom 지갑을 출금 주소록에 한 줄 더한다(#142, 사용자 결정 2026-12-08 1번 (가)).
 * 호출자는 주소를 **전체로** 보여 주고 사용자가 "주소록에 저장"을 확인한 뒤에만 부른다(연결 응답은 소유 증명이 아니다 — 서버 중계로 위조될 수 있다).
 * 받은 PRF 하나로 열고 다시 봉인한다(생체 인증 1회). updateAddressBook과 같은 규칙(MEXC형, 라벨 중복 거부, 가상 금고 거부)을 그대로 거친다.
 * 같은 네트워크·주소가 이미 있으면 바꾸지 않고 그대로 돌려준다(added=false). 라벨만 다른 같은 주소를 두 줄로 만들지 않는다.
 * 돌려주는 entries는 봉인한 주소록 전체다: 호출자가 서버 사본(syncAddressBook)으로 보낸다.
 */
export async function addWalletToAddressBook(record: VaultRecord, prf: BufferSource, entry: AddressBookEntry, dbName?: string): Promise<{ record: VaultRecord; entries: AddressBookEntry[]; added: boolean }> {
  const add = AddressBookEntry.parse(entry);
  const { payload } = await openV2(record, prf, dbName);
  const current = payload.address_book;
  if (current.some((e) => e.netWork.toUpperCase() === add.netWork.toUpperCase() && e.address === add.address)) {
    return { record: (await loadRecord(dbName)) ?? record, entries: current, added: false };
  }
  const entries = [...current, add];
  const next = await updateAddressBook(record, prf, entries, dbName);
  return { record: next, entries, added: true };
}

/**
 * 거래소 키 없는 금고에 첫 거래소 키(MEXC)를 넣는다(#128, 사용자 결정 2026-12-08 1번: 거래소 키는 설정에서 나중에 더한다).
 * 가입 때 거래소 키 단계와 같은 규칙: 시크릿은 바로 추출 불가 키로 바꾸고 버린다. 주 키 자리에 "합친 키"로 둔다(키 목록 없음 = 주 키 하나를 합친 키로 읽음).
 * 새 키와 그 id를 봉인한 레코드를 한 트랜잭션으로 저장한다. 이미 거래소 키가 있으면 거부한다(키 관리의 교체·추가를 쓴다).
 * 서버가 거래소에 연결돼 있는지는 화면이 확인한다(server-env serverHasExchange). 연결이 없는 서버에서는 이 화면을 열지 않는다.
 * policy: 사용자가 이 화면에서 확인한 한도·허용 심볼. 가입 때 자동으로 넣은 추천값을 실제 키에 그대로 쓰지 않는다(리뷰 1회차, 막는 쪽):
 * 키와 한도를 한 번에 봉인하므로 한도를 보지 않고 실제 키만 들어가는 경로가 없다.
 */
export async function addExchangeKey(record: VaultRecord, prf: BufferSource, key: { accessKey: string; secret: string; hint: string }, policy: VaultPolicy, dbName?: string, now = new Date()): Promise<VaultRecord> {
  const accessKey = key.accessKey.trim();
  if (!accessKey || !key.secret.trim()) throw new Error(t("set.err.bothKeys"));
  if (accessKey.startsWith("mock-")) throw new Error(t("set.err.mockKey"));
  const checked = VaultPolicy.parse(policy);
  const { record: r, payload } = await openV2(record, prf, dbName);
  if (hasExchangeKey(payload)) throw new Error(t("set.err.hasExchangeKey"));
  const sk = await newSigningKey(key.secret.trim(), now, "mexc");
  const meta = { ...r.meta, exchange: "mexc" as const, access_key_hint: key.hint };
  const next = await sealVault({ ...payload, policy: checked, exchange: "mexc", access_key: accessKey, signing_key_id: sk.id }, prf, resealInput(r, meta));
  await saveRecordAndKey(next, sk, dbName);
  return next;
}

/** 한도·허용 심볼만 바꾼다. 실행 키·주소록은 그대로. */
export async function updatePolicy(record: VaultRecord, prf: BufferSource, policy: VaultPolicy, dbName?: string): Promise<VaultRecord> {
  const { record: r, payload } = await openV2(record, prf, dbName);
  const next = await sealVault({ ...payload, policy }, prf, resealInput(r, r.meta));
  await saveRecord(next, dbName);
  return next;
}

/**
 * 실행 키 교체. 새 시크릿은 즉시 추출 불가 키로 바꾸고, 새 키와 레코드를 한 트랜잭션으로 저장해 이전 키를 대체한다.
 * 이전 키는 거래소에서 삭제하라고 화면에서 안내한다.
 */
export async function replaceExecutionKey(
  record: VaultRecord,
  prf: BufferSource,
  key: { accessKey: string; secret: string },
  hint: string,
  dbName?: string,
  now = new Date(),
): Promise<VaultRecord> {
  const { record: r, payload } = await openKeyed(record, prf, dbName);
  assertNoRealKeyInVirtual(payload, key.accessKey);
  // 새 키도 이 금고의 거래소 알고리즘으로 만든다(업비트 = HMAC-SHA512)
  const sk = await newSigningKey(key.secret, now, payload.exchange);
  const meta = { ...r.meta, access_key_hint: hint, key_rotated_at: now.toISOString() };
  // 키 목록이 있으면 주 키 항목도 함께 바꾼다. 새 키는 아직 확인하지 않았으므로 권한 판정을 지운다(모든 권한이 있는 것으로 봄).
  const keys = payload.keys?.map((k): VaultKey =>
    k.signing_key_id === payload.signing_key_id ? { purpose: k.purpose, access_key: key.accessKey, signing_key_id: sk.id, hint } : k,
  );
  const next = await sealVault(
    { ...payload, access_key: key.accessKey, signing_key_id: sk.id, ...(keys ? { keys } : {}) },
    prf,
    resealInput(r, meta),
  );
  await saveRecordAndKey(next, sk, dbName);
  return next;
}

export interface NewVaultKey {
  purpose: KeyPurpose;
  accessKey: string;
  secret: string;
  hint: string;
  /** 등록 때 확인한 권한 판정. 없으면 모든 권한이 있는 것으로 본다. */
  check?: KeyCheck;
}

/**
 * 키 추가(#42). 키 목록이 없는 기존 금고는 먼저 주 키를 "합친 키"로 목록에 올린다(vaultKeys).
 * 주 키는 바꾸지 않는다(서명 키는 요청 종류로 고른다, #43). 새 키는 이 금고의 거래소 알고리즘으로 추출 불가 키를 만들어 레코드와 한 트랜잭션으로 저장한다.
 * 용도마다 키 1개만 둔다. 같은 용도의 키를 바꾸려면 지우고 다시 추가한다.
 */
export async function addVaultKey(record: VaultRecord, prf: BufferSource, key: NewVaultKey, dbName?: string, now = new Date()): Promise<VaultRecord> {
  const { record: r, payload } = await openKeyed(record, prf, dbName);
  assertNoRealKeyInVirtual(payload, key.accessKey);
  const keys = vaultKeys(payload, r.meta);
  assertCanAdd(keys, key);
  const sk = await newSigningKey(key.secret, now, payload.exchange);
  const entry: VaultKey = { purpose: key.purpose, access_key: key.accessKey, signing_key_id: sk.id, hint: key.hint, ...(key.check ? { check: key.check } : {}) };
  const next = await sealVault({ ...payload, keys: [...keys, entry] }, prf, resealInput(r, r.meta));
  await saveRecordAndExtraKey(next, sk, dbName);
  return next;
}

function assertCanAdd(keys: VaultKey[], key: { purpose: KeyPurpose; accessKey: string }): void {
  if (keys.some((k) => k.purpose === key.purpose)) throw new Error(t("set.err.samePurposeReplace"));
  if (keys.some((k) => k.access_key === key.accessKey)) throw new Error(t("set.err.alreadyAdded"));
  // 용도가 3가지라 위 검사에 먼저 걸리지만, 용도가 늘어날 때를 위한 방어 코드
  if (keys.length >= MAX_VAULT_KEYS) throw new Error(t("set.err.maxKeys", { max: MAX_VAULT_KEYS }));
}

/**
 * 키 목록 보기(#45 키 관리 화면). 주 키만 확인하는 수정 경로(checkPrimaryKey)로 연다:
 * 추가 키 자리가 빠진 금고도 목록을 보고 그 키를 지우거나 교체해 고칠 수 있다(#43·#54 운영 메모).
 * 서명기는 만들지 않는다.
 */
export async function listVaultKeys(record: VaultRecord, prf: BufferSource, dbName?: string): Promise<KeyList> {
  const { record: r, payload } = await openKeyed(record, prf, dbName);
  return { record: r, keys: vaultKeys(payload, r.meta), primaryId: payload.signing_key_id };
}

/** 키 목록과 주 키 id(주 키는 지울 수 없고 교체만 된다) */
export interface KeyList {
  record: VaultRecord;
  keys: VaultKey[];
  primaryId: string;
}

/** 키 추가·교체 결과. fit은 용도 검사(warn이면 화면에 경고), check는 방금 확인한 권한(안내용), probeError는 확인하지 못한 이유 */
export interface KeyChangeOutcome extends KeyList {
  fit: PurposeFit;
  check?: KeyCheck;
  probeError?: string;
}

/**
 * 새 키의 권한 탐침(가상거래소에서만 send를 넘긴다). 저장 전에, 방금 만든 추출 불가 키로 서명한다.
 * 실패해도 추가·교체는 계속한다(판정 없음 = 모든 권한이 있는 것으로 봄). 실제 키(mock- 아님)는 buildProbeBundle이 서명하지 않는다(#44).
 */
async function probeNewKey(venue: KeyedVaultPayload["exchange"], key: CryptoKey, accessKey: string, send: SendProbe | undefined, now: Date): Promise<{ check?: KeyCheck; probeError?: string }> {
  if (!send) return {};
  try {
    return { check: await probeWithSigner(probeSignerFor(venue, key), accessKey, send, now) };
  } catch (e) {
    return { probeError: e instanceof Error ? e.message : String(e) };
  }
}

/** 용도 검사(#44 purposeFit). block이면 저장하지 않는다 */
function checkFit(entry: VaultKey): PurposeFit {
  const fit = purposeFit(entry.purpose, purposeCheckPermissions(entry));
  if (fit.level === "block") throw new Error(fit.messages.join(" "));
  return fit;
}

/**
 * 화면의 키 추가(#45, 단계형 온보딩 3단계 등). addVaultKey와 같은 규칙에 더해:
 * - 가상거래소면 저장 전에 새 키의 권한을 탐침해 판정을 함께 봉인한다(서버를 거친 안내용).
 * - 용도 검사(purposeFit + purposeCheckPermissions)로 맞지 않는 용도는 막는다(#55 운영 메모). 출금 "없음"은 검증된 근거만 인정하므로
 *   지금은 "거래 키" 용도가 언제나 막힌다. 화면은 거래에 쓸 키를 "합친 키"로 추가한다(관리자 결정 2026-12-04: 출금 권한이 있어도 막지 않고,
 *   거래 권한만 있는 키를 권장하되 그 책임은 사용자에게 있다). 합친 키는 모든 실행에 폰 승인을 받는다(D38).
 */
export async function addKeyChecked(
  record: VaultRecord,
  prf: BufferSource,
  key: Omit<NewVaultKey, "check">,
  send?: SendProbe,
  dbName?: string,
  now = new Date(),
): Promise<KeyChangeOutcome> {
  const { record: r, payload } = await openKeyed(record, prf, dbName);
  assertNoRealKeyInVirtual(payload, key.accessKey);
  const keys = vaultKeys(payload, r.meta);
  assertCanAdd(keys, key);
  const sk = await newSigningKey(key.secret, now, payload.exchange);
  const probed = await probeNewKey(payload.exchange, sk.key, key.accessKey, send, now);
  const entry: VaultKey = { purpose: key.purpose, access_key: key.accessKey, signing_key_id: sk.id, hint: key.hint, ...(probed.check ? { check: probed.check } : {}) };
  const fit = checkFit(entry);
  const next = [...keys, entry];
  const sealed = await sealVault({ ...payload, keys: next }, prf, resealInput(r, r.meta));
  await saveRecordAndExtraKey(sealed, sk, dbName);
  return { record: sealed, keys: next, primaryId: payload.signing_key_id, fit, ...probed };
}

/**
 * 키 교체(#45 키 관리). 용도는 그대로 두고 키만 바꾼다. 새 키는 아직 확인하지 않았으므로 이전 판정은 버리고,
 * 가상거래소면 새 키를 탐침한 판정을 넣는다. 용도 검사(block이면 저장 안 함)는 키 추가와 같다.
 * - 주 키: 레코드의 access_key·signing_key_id·힌트·교체 시각을 함께 바꾸고 주 키 자리에 저장한다(replaceExecutionKey와 같은 저장).
 * - 추가 키: 새 키를 넣고 이전 키 자리를 지우는 것을 한 트랜잭션으로 한다.
 * 키 목록이 없는 기존 금고는 목록이 생긴다(#42·#44와 같음). 이전 키는 거래소에서 지우라고 화면에서 안내한다(D33).
 */
export async function replaceVaultKey(
  record: VaultRecord,
  prf: BufferSource,
  signingKeyId: string,
  key: { accessKey: string; secret: string; hint: string },
  send?: SendProbe,
  dbName?: string,
  now = new Date(),
): Promise<KeyChangeOutcome> {
  const { record: r, payload } = await openKeyed(record, prf, dbName);
  assertNoRealKeyInVirtual(payload, key.accessKey);
  const keys = vaultKeys(payload, r.meta);
  const old = keys.find((k) => k.signing_key_id === signingKeyId);
  if (!old) throw new Error(t("set.err.noSuchKey"));
  if (keys.some((k) => k.access_key === key.accessKey)) throw new Error(t("set.err.alreadyAddedNew"));
  const sk = await newSigningKey(key.secret, now, payload.exchange);
  const probed = await probeNewKey(payload.exchange, sk.key, key.accessKey, send, now);
  const entry: VaultKey = { purpose: old.purpose, access_key: key.accessKey, signing_key_id: sk.id, hint: key.hint, ...(probed.check ? { check: probed.check } : {}) };
  const fit = checkFit(entry);
  const next = keys.map((k) => (k.signing_key_id === signingKeyId ? entry : k));
  let sealed: VaultRecord;
  const primary = signingKeyId === payload.signing_key_id;
  if (primary) {
    const meta = { ...r.meta, access_key_hint: key.hint, key_rotated_at: now.toISOString() };
    sealed = await sealVault({ ...payload, access_key: key.accessKey, signing_key_id: sk.id, keys: next }, prf, resealInput(r, meta));
    await saveRecordAndKey(sealed, sk, dbName);
  } else {
    sealed = await sealVault({ ...payload, keys: next }, prf, resealInput(r, r.meta));
    await saveRecordReplaceExtraKey(sealed, sk, signingKeyId, dbName);
  }
  return { record: sealed, keys: next, primaryId: primary ? sk.id : payload.signing_key_id, fit, ...probed };
}

export interface ProbeOutcome extends KeyList {
  /** 탐침 뒤의 키 목록(판정 포함) */
  keys: VaultKey[];
  /** 탐침하지 못한 키와 이유. 그 키의 이전 판정은 그대로 둔다 */
  failures: { signing_key_id: string; error: string }[];
}

/**
 * 키 권한 탐침(#44): 금고의 모든 키에 대해 탐침을 서명·전송·판정하고, 판정을 키 목록(check)에 저장한다.
 * 키 목록이 없는 기존 금고는 주 키를 "합친 키"로 목록에 올려 저장한다(vaultKeys). 그러면 이 레코드는 키 목록을 모르는 예전 금고 코드에서 열리지 않는다(#42와 같음).
 * 판정은 서버를 거친 결과(wallet_probe_via_server)라 화면 안내용이다. 쓰임 판단은 vaultKeyPermissions가 "no"를 unknown으로 바꿔 한다(D39).
 * 하나도 탐침하지 못하면 레코드를 바꾸지 않는다.
 */
export async function probeVaultKeys(record: VaultRecord, prf: BufferSource, send: SendProbe, dbName?: string, now = new Date()): Promise<ProbeOutcome> {
  const { record: r, payload } = await openKeyed(record, prf, dbName);
  const keys = vaultKeys(payload, r.meta);
  const failures: ProbeOutcome["failures"] = [];
  let changed = false;
  const next: VaultKey[] = [];
  for (const k of keys) {
    try {
      const check = await probeWithSigner(await signerForVaultKey(payload, k, dbName), k.access_key, send, now);
      next.push({ ...k, check });
      changed = true;
    } catch (e) {
      failures.push({ signing_key_id: k.signing_key_id, error: e instanceof Error ? e.message : String(e) });
      next.push(k);
    }
  }
  if (!changed) return { record: r, keys, primaryId: payload.signing_key_id, failures };
  const sealed = await sealVault({ ...payload, keys: next }, prf, resealInput(r, r.meta));
  await saveRecord(sealed, dbName);
  return { record: sealed, keys: next, primaryId: payload.signing_key_id, failures };
}

/**
 * 용도 검사(purposeFit)에 넣을 권한. 서버를 거친 판정은 막는 쪽으로만 쓴다(D39 2절):
 * - 출금: 검증된 판정(vaultKeyPermissions)이 "no"일 때만 no. 지금은 검증된 근거가 없어 언제나 yes 또는 unknown이다
 *   → 서버가 "출금 권한 없음"을 꾸며도 출금 권한 키를 거래 키로 바꿀 수 없다. 거래 키 지정은 검증된 근거(#43~#45) 뒤에 열린다.
 * - 조회·거래: 안내용 판정을 그대로 쓴다. 여기서 "no"는 막는 쪽(용도 거부·경고)으로만 작용한다.
 */
export function purposeCheckPermissions(k: VaultKey): KeyPermissions {
  const reported = vaultKeyReportedPermissions(k).permissions;
  const strict = vaultKeyPermissions(k);
  return { read: reported.read, trade: reported.trade, withdraw: strict.withdraw === "no" ? "no" : reported.withdraw === "yes" ? "yes" : "unknown" };
}

/**
 * 키 용도 바꾸기(#44 완료 기준: 권한에 맞지 않는 용도를 고르면 막거나 경고).
 * purposeCheckPermissions로 purposeFit을 보고 block이면 저장하지 않는다. warn이면 저장하고 경고를 돌려준다.
 * 판정이 없는 키는 모든 권한이 unknown이라 "거래 키"로 바꿀 수 없다(실패 시 닫힘). 용도는 라벨일 뿐 권한 근거가 아니다.
 */
export async function setVaultKeyPurpose(
  record: VaultRecord,
  prf: BufferSource,
  signingKeyId: string,
  purpose: KeyPurpose,
  dbName?: string,
): Promise<KeyList & { fit: PurposeFit }> {
  const { record: r, payload } = await openKeyed(record, prf, dbName);
  const keys = vaultKeys(payload, r.meta);
  const target = keys.find((k) => k.signing_key_id === signingKeyId);
  if (!target) throw new Error(t("set.err.noSuchKey"));
  if (keys.some((k) => k.purpose === purpose && k.signing_key_id !== signingKeyId)) throw new Error(t("set.err.samePurpose"));
  const fit = checkFit({ ...target, purpose });
  const next = keys.map((k) => (k.signing_key_id === signingKeyId ? { ...k, purpose } : k));
  const sealed = await sealVault({ ...payload, keys: next }, prf, resealInput(r, r.meta));
  await saveRecord(sealed, dbName);
  // 바뀐 목록을 함께 돌려준다: 화면이 제목(용도)을 다시 그린다(#55 운영 메모)
  return { record: sealed, fit, keys: next, primaryId: payload.signing_key_id };
}

/**
 * 키 삭제(#42). 주 키는 레코드의 access_key·signing_key_id 자리라 지울 수 없다(바꾸려면 replaceExecutionKey).
 * 저장된 추가 키와 레코드를 한 트랜잭션으로 바꾼다. 거래소에서도 키를 지우라고 화면에서 안내한다(#45).
 */
export async function removeVaultKey(record: VaultRecord, prf: BufferSource, signingKeyId: string, dbName?: string): Promise<VaultRecord> {
  const { record: r, payload } = await openKeyed(record, prf, dbName);
  if (signingKeyId === payload.signing_key_id) throw new Error(t("set.err.primaryNoDelete"));
  const keys = vaultKeys(payload, r.meta);
  if (!keys.some((k) => k.signing_key_id === signingKeyId)) throw new Error(t("set.err.noSuchKey"));
  const next = await sealVault({ ...payload, keys: keys.filter((k) => k.signing_key_id !== signingKeyId) }, prf, resealInput(r, r.meta));
  await saveRecordAndDeleteExtraKey(next, signingKeyId, dbName);
  return next;
}
