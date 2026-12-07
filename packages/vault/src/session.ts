import { MexcSigner, UpbitSigner, type AddressBookEntry, type KeyPermissions, type VaultPolicy } from "@elysia-aid/shared";
import { openVault, sealVault, vaultKeyPermissions, vaultKeys, type KeyPurpose, type VaultPayload, type VaultRecord } from "./envelope.js";
import { evaluatePrf } from "./passkey.js";
import { unb64u } from "./b64.js";
import { loadExtraSigningKey, loadSigningKey, saveRecord, saveSigningKey, type StoredSigningKey } from "./store.js";
import { keyKind, newSigningKey, SIGNING_ALG } from "./signing-key.js";

/**
 * 금고 열기. 잠금 해제 세션을 두지 않는다: 승인할 때마다 생체 인증 → 복호화 → 사용 → 버린다
 * (design-v1 흐름 2의 "Face ID → 복호화 → 서명", 보안 모델 L3).
 * 실행 키는 추출 불가 CryptoKey로 따로 저장돼 있고(#2), 봉인된 payload의 id와 맞을 때만 쓴다.
 * 거래소별 서명기: MEXC = HMAC-SHA256, 업비트 = HMAC-SHA512(JWT). 저장 키의 거래소·알고리즘이 payload와 다르면 열지 않는다.
 *
 * 키 목록(#42·#43): 금고의 모든 키(주 키 + 추가 키)를 서명기로 연다. 어느 키로 서명할지는 sign.ts가
 * 요청 종류로 고른다(key-select.ts). 목록의 키 하나라도 저장 키가 없거나 거래소·알고리즘이 다르면 금고를 열지 않는다
 * (빠진 키를 건너뛰면 거래 키 대신 합친 키로 서명하는 식으로 조용히 다른 키가 쓰일 수 있다).
 */
interface OpenedBase {
  addressBook: AddressBookEntry[];
  policy: VaultPolicy;
}

/** 열린 금고의 키 하나 */
interface OpenedKeyBase {
  /** 사용자가 고른 용도(서명 키 선택에 쓴다). 권한 근거는 아니다 */
  purpose: KeyPurpose;
  accessKey: string;
  signingKeyId: string;
  /** 주 키(payload.access_key·signing_key_id) 여부. 표시·테스트용이며 서명 키 선택에 쓰지 않는다 */
  primary: boolean;
  /** 쓰임 판단용 권한(vaultKeyPermissions: 저장된 "no"를 믿지 않는다) */
  permissions: KeyPermissions;
}
export type MexcOpenedKey = OpenedKeyBase & { signer: MexcSigner };
export type UpbitOpenedKey = OpenedKeyBase & { signer: UpbitSigner };
export type OpenedKey = MexcOpenedKey | UpbitOpenedKey;

export type Opened = (OpenedBase & { exchange: "mexc"; keys: MexcOpenedKey[] }) | (OpenedBase & { exchange: "upbit"; keys: UpbitOpenedKey[] });

export async function openWithPasskey(record: VaultRecord): Promise<Opened> {
  const prf = await evaluatePrf(record.credential_id, unb64u(record.prf_salt), record.meta.rp_id);
  return openWithPrf(record, prf);
}

const MISSING_KEY = "이 금고의 실행 키를 찾을 수 없습니다. 금고를 재등록해 주세요.";
const WRONG_EXCHANGE = "저장된 실행 키의 거래소가 금고와 다릅니다. 금고를 재등록해 주세요.";

/**
 * PRF 출력으로 금고를 연다. v1 레코드(시크릿 포함)는 이 자리에서 한 번 v2로 옮긴다:
 * 시크릿 → 추출 불가 키 저장 → 시크릿 없는 v2로 다시 봉인. 키를 먼저 저장하므로 중간에 끊겨도 v1이 남아 다음에 다시 옮긴다.
 * v1은 MEXC만 있었다.
 */
export async function openWithPrf(record: VaultRecord, prf: BufferSource, dbName?: string): Promise<Opened> {
  const { payload, primary } = await openPrimary(record, prf, dbName);
  const stored: { entry: ReturnType<typeof vaultKeys>[number]; key: StoredSigningKey }[] = [];
  for (const entry of vaultKeys(payload, record.meta)) {
    const isPrimary = entry.signing_key_id === payload.signing_key_id;
    const key = isPrimary ? primary : await loadExtraSigningKey(entry.signing_key_id, dbName);
    if (!key || key.id !== entry.signing_key_id) throw new Error(MISSING_KEY);
    const kind = keyKind(key);
    if (kind.exchange !== payload.exchange || kind.alg !== SIGNING_ALG[payload.exchange]) throw new Error(WRONG_EXCHANGE);
    stored.push({ entry, key });
  }
  const base = (e: (typeof stored)[number]["entry"]): OpenedKeyBase => ({
    purpose: e.purpose,
    accessKey: e.access_key,
    signingKeyId: e.signing_key_id,
    primary: e.signing_key_id === payload.signing_key_id,
    permissions: vaultKeyPermissions(e),
  });
  const common = { addressBook: payload.address_book, policy: payload.policy };
  // fromKey가 키 알고리즘(SHA-256/512)을 다시 확인한다
  return payload.exchange === "upbit"
    ? { ...common, exchange: "upbit", keys: stored.map(({ entry, key }) => ({ ...base(entry), signer: UpbitSigner.fromKey(key.key) })) }
    : { ...common, exchange: "mexc", keys: stored.map(({ entry, key }) => ({ ...base(entry), signer: MexcSigner.fromKey(key.key) })) };
}

/**
 * 금고 수정(vault-edit.ts) 전용: v1 이전과 주 키 확인만 하고 추가 키는 열지 않는다. 추가 키 자리가 빠진 금고도
 * 한도 수정·키 삭제로 고칠 수 있게 하기 위해서다. 서명기를 돌려주지 않으므로 이 경로로는 서명할 수 없다.
 */
export async function checkPrimaryKey(record: VaultRecord, prf: BufferSource, dbName?: string): Promise<void> {
  const { payload, primary } = await openPrimary(record, prf, dbName);
  const kind = keyKind(primary);
  if (kind.exchange !== payload.exchange || kind.alg !== SIGNING_ALG[payload.exchange]) throw new Error(WRONG_EXCHANGE);
}

/** 복호화 + v1 이전 + 주 키 id 확인 */
async function openPrimary(record: VaultRecord, prf: BufferSource, dbName?: string): Promise<{ payload: VaultPayload; primary: StoredSigningKey }> {
  const opened = await openVault(record, prf);
  let payload: VaultPayload;
  if ("secret_key" in opened) {
    const sk = await newSigningKey(opened.secret_key);
    await saveSigningKey(sk, dbName);
    const { secret_key: _drop, ...rest } = opened;
    payload = { ...rest, signing_key_id: sk.id };
    const v2 = await sealVault(payload, prf, {
      user_id: record.user_id,
      credential_id: record.credential_id,
      prf_salt: unb64u(record.prf_salt),
      meta: record.meta,
    });
    await saveRecord(v2, dbName);
  } else {
    payload = opened;
  }
  const primary = await loadSigningKey(dbName);
  if (!primary || primary.id !== payload.signing_key_id) throw new Error(MISSING_KEY);
  return { payload, primary };
}
