import { z } from "zod";
import { AddressBookEntry, VaultPolicy } from "@elysia-aid/shared";
import { b64u, randomBytes, unb64u } from "./b64.js";

/**
 * 금고 봉투 암호화 (금고 저장 형식).
 *   PRF 출력 → HKDF-SHA256(salt = prf_salt, info = "elysia-aid/vault/v1") → KEK(AES-GCM 256)
 *   무작위 DEK(32B) ─ KEK로 감쌈 → wrapped_dek
 *   payload(JSON) ─ DEK로 암호화 → payload
 * PRF 출력을 그대로 키로 쓰지 않는다. 두 암호문 모두 레코드 헤더(v, user_id, credential_id, prf_salt)를
 * AAD로 묶어, 다른 레코드의 암호문을 끼워 넣으면 복호화가 실패한다.
 */

export const HKDF_INFO = "elysia-aid/vault/v1";
const enc = new TextEncoder();
const dec = new TextDecoder();

const B64u = z.string().regex(/^[A-Za-z0-9_-]+$/);
const Sealed = z.strictObject({ iv: B64u, ct: B64u });
export type Sealed = z.infer<typeof Sealed>;

/**
 * v2 payload(#2, 11/20): 시크릿 원본을 담지 않는다. 실행 키는 입력 순간 추출 불가 CryptoKey로 바꿔
 * IndexedDB에 따로 두고(signing-key.ts), payload에는 그 키의 id만 봉인한다. 키를 바꿔치기하면 id가 달라 거부된다.
 */
export const SigningKeyId = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);

/**
 * 금고 키 목록(#42, 설계 v2 D18·D38). 용도·권한별로 키를 여러 개 둔다.
 * - purpose: 사용자가 고른 용도 표시(거래 / 출금 / 합친 키). **권한 근거가 아니다.** 실제 쓰임은 check의 권한 판정으로
 *   keyUsage(packages/shared)가 정하고, 판정이 없으면 모든 권한이 있는 것으로 본다(vaultKeyPermissions).
 * - check: 권한 판정(KeyPermissions) + 확인 시각 + 출처. 출처는 근거의 종류다(설계 v2 D39 6절).
 *   via_server가 붙은 출처는 서버를 거친 결과라 더 엄격한 쪽(막는 쪽)으로만 쓴다. 이 파일은 저장만 하고 허용 판단을 하지 않는다.
 */
export const KeyPurpose = z.enum(["trade", "withdraw", "combined"]);
export type KeyPurpose = z.infer<typeof KeyPurpose>;
const PermissionState = z.enum(["yes", "no", "unknown"]);
export const KeyCheckSource = z.enum([
  /** 지갑이 서명한 탐침을 서버가 전송한 결과(안내용) */
  "wallet_probe_via_server",
  /** PC 로컬 서명기가 서명한 탐침을 서버가 전송한 결과(안내용) */
  "signer_probe_via_server",
  /** enclave가 자기 TLS로 직접 탐침한 결과. 라벨만으로는 근거가 아니다(enclave 서명 검증은 이후 작업, vaultKeyPermissions) */
  "enclave_probe",
  /** 사용자가 거래소 화면에서 직접 확인한 기록 */
  "user_confirmed",
]);
export type KeyCheckSource = z.infer<typeof KeyCheckSource>;
export const KeyCheck = z.strictObject({
  permissions: z.strictObject({ read: PermissionState, trade: PermissionState, withdraw: PermissionState }),
  checked_at: z.iso.datetime({ offset: true }),
  source: KeyCheckSource,
});
export type KeyCheck = z.infer<typeof KeyCheck>;
export const VaultKey = z.strictObject({
  purpose: KeyPurpose,
  access_key: z.string().min(1).max(128),
  signing_key_id: SigningKeyId,
  /** 화면에 보여 줄 공개 힌트(VaultMeta.access_key_hint와 같은 규칙). 시크릿이 아니다. */
  hint: z.string().max(16),
  /** 없으면 아직 확인하지 않은 키: 모든 권한이 있는 것으로 본다 */
  check: KeyCheck.optional(),
});
export type VaultKey = z.infer<typeof VaultKey>;
/** 용도마다 키 1개, 최대 3개(거래 / 출금 / 합친 키) */
export const MAX_VAULT_KEYS = 3;

/**
 * exchange: 이 금고가 서명하는 거래소(mexc = HMAC-SHA256 쿼리, upbit = HS512 JWT). 금고 하나는 거래소 하나만 쓴다.
 * 업비트 금고의 주소록은 업비트 지갑 정확히 1개다(거래소당 출금 지갑 1개, 관리자 결정). MEXC 금고는 기존처럼 여러 항목을 둘 수 있다.
 *
 * access_key·signing_key_id는 **주 키**다(IndexedDB signing_key 자리). 주문·출금 서명 키는 요청 종류로 목록에서 고른다(#43, key-select.ts).
 * keys(#42)는 추가만 한 필드다. 없으면 주 키 하나를 "합친 키"로 읽는다(vaultKeys). 있으면 주 키가 목록에 정확히 한 번 들어 있어야 한다.
 * 스키마가 strict라 keys가 있는 레코드는 이 필드를 모르는 예전 코드에서 열리지 않는다(#31과 같음).
 *
 * 거래소 키 없는 금고(#128, 사용자 결정 2026-12-08 1번): 가입 때는 거래소 키 없이 금고를 만든다. 그 금고는
 * exchange·access_key·signing_key_id·keys가 모두 없고(셋은 함께 있거나 함께 없다), 주소록은 비어 있을 수 있다.
 * 거래소 키와 주소록은 설정에서 나중에 더한다(vault-edit.ts addExchangeKey·updateAddressBook).
 * 거래소 키가 없는 금고는 거래소 요청에 서명하지 않는다(session.ts openWithPrf가 열지 않는다). Phoenix 위임 키는 금고 레코드 헤더와
 * 패스키 PRF에만 묶이므로(phoenix/sealed-key.ts) 이 금고로도 쓴다.
 * 주소록이 비어 있으면 모든 출금이 금고 정책(address_not_in_book)에서 거부된다(막는 쪽). 그래서 거래소 키가 있는 금고도
 * 주소록 없이 둘 수 있다(키를 먼저 더하고 주소록을 나중에 더하는 경우).
 */
export const VaultPayload = z
  .strictObject({
    exchange: z.enum(["mexc", "upbit"]).optional(),
    access_key: z.string().min(1).max(128).optional(),
    signing_key_id: SigningKeyId.optional(),
    address_book: z.array(AddressBookEntry).max(50),
    policy: VaultPolicy,
    keys: z.array(VaultKey).min(1).max(MAX_VAULT_KEYS).optional(),
  })
  .superRefine((p, ctx) => {
    const keyFields = [p.exchange, p.access_key, p.signing_key_id].filter((v) => v !== undefined).length;
    if (keyFields !== 0 && keyFields !== 3) {
      ctx.addIssue({ code: "custom", path: ["exchange"], message: "exchange, access_key and signing_key_id go together" });
      return;
    }
    if (keyFields === 0) {
      if (p.keys) ctx.addIssue({ code: "custom", path: ["keys"], message: "a vault without an exchange key has no key list" });
      // 거래소 키 없는 금고에는 MEXC형 주소록만 더한다(업비트 지갑은 가상 업비트 금고에만 있었다)
      if (p.address_book.some((e) => e.exchange !== undefined && e.exchange !== "mexc")) {
        ctx.addIssue({ code: "custom", path: ["address_book"], message: "only mexc wallets in a vault without an exchange key" });
      }
      return;
    }
    if (p.keys) {
      const ids = new Set(p.keys.map((k) => k.signing_key_id));
      const accessKeys = new Set(p.keys.map((k) => k.access_key));
      const purposes = new Set(p.keys.map((k) => k.purpose));
      if (ids.size !== p.keys.length || accessKeys.size !== p.keys.length) {
        ctx.addIssue({ code: "custom", path: ["keys"], message: "duplicate key in vault key list" });
      }
      if (purposes.size !== p.keys.length) {
        ctx.addIssue({ code: "custom", path: ["keys"], message: "one key per purpose" });
      }
      const primary = p.keys.filter((k) => k.signing_key_id === p.signing_key_id);
      if (primary.length !== 1 || primary[0]!.access_key !== p.access_key) {
        ctx.addIssue({ code: "custom", path: ["keys"], message: "primary key must appear in the key list" });
      }
    }
    if (p.exchange !== "upbit") return;
    if (p.address_book.length !== 1 || p.address_book[0]!.exchange !== "upbit") {
      ctx.addIssue({ code: "custom", path: ["address_book"], message: "upbit vault needs exactly one upbit wallet" });
    }
  });
export type VaultPayload = z.infer<typeof VaultPayload>;

/** 거래소 키가 있는 금고(주 키 자리가 채워져 있다) */
export type KeyedVaultPayload = VaultPayload & { exchange: "mexc" | "upbit"; access_key: string; signing_key_id: string };

/** 거래소 키가 있는 금고인지(#128). 스키마가 세 칸을 함께 두므로 셋을 모두 본다 */
export function hasExchangeKey(p: VaultPayload): p is KeyedVaultPayload {
  return p.exchange !== undefined && p.access_key !== undefined && p.signing_key_id !== undefined;
}

/**
 * 예전 가상거래소 키가 든 금고인지(#128, 사용자 결정 2026-12-08 2번: 그대로 열되 그 키는 화면에서 숨긴다).
 * 업비트 금고는 가상 업비트뿐이었고(실제 업비트 어댑터 없음), MEXC형 연습 키는 이 기기에서 만든 "mock-" 키다(format.ts newMockKey).
 * 표시 판단용이다. 서명·정책 판단에 쓰지 않는다.
 */
export function hasVirtualKeys(p: VaultPayload): boolean {
  if (!hasExchangeKey(p)) return false;
  if (p.exchange === "upbit") return true;
  return [p.access_key, ...(p.keys ?? []).map((k) => k.access_key)].some((a) => a.startsWith("mock-"));
}

/**
 * 금고의 키 목록. keys가 없는 기존 금고는 주 키 하나를 "합친 키(거래+출금)"로 읽는다(D38 구성 C·D).
 * 힌트는 기존 금고에서 meta.access_key_hint에 있었으므로 그 값을 쓴다. 권한 판정은 없음(= 모든 권한이 있는 것으로 봄).
 * 거래소 키 없는 금고(#128)는 빈 목록이다.
 */
export function vaultKeys(payload: VaultPayload, meta: Pick<VaultMeta, "access_key_hint">): VaultKey[] {
  if (!hasExchangeKey(payload)) return [];
  if (payload.keys) return payload.keys.map((k) => ({ ...k }));
  return [{ purpose: "combined", access_key: payload.access_key, signing_key_id: payload.signing_key_id, hint: meta.access_key_hint }];
}

const ALL_UNKNOWN: KeyCheck["permissions"] = { read: "unknown", trade: "unknown", withdraw: "unknown" };

/**
 * 실제 쓰임(keyUsage 입력)에 쓰는 권한 판정. 실패 시 닫힘:
 * - 확인 기록이 없으면 모두 unknown(= 있는 것으로 봄).
 * - 저장된 "권한 없음(no)"은 **출처와 상관없이** unknown으로 바꾼다. check.source는 봉인된 라벨일 뿐 검증된 근거가 아니다:
 *   서버를 거친 탐침(*_via_server)은 막는 쪽으로만 쓰고(설계 v2 D39), enclave 직접 탐침은 enclave 키 서명·증명서를
 *   금고가 검증해야 근거가 되며(흐름 3), 사용자 확인은 PC 로컬 서명기 판정에서 서명기 탐침과 함께만 쓴다.
 *   그 검증 코드가 생기면(#43~#45) 검증된 근거를 담는 별도 판정을 둔다. 그 전까지 이 함수로는 "no"가 나오지 않는다.
 * - "yes"·"unknown"은 그대로 둔다(더 엄격한 쪽).
 */
export function vaultKeyPermissions(k: VaultKey): KeyCheck["permissions"] {
  if (!k.check) return { ...ALL_UNKNOWN };
  const p = k.check.permissions;
  const strict = (s: KeyCheck["permissions"]["read"]) => (s === "no" ? "unknown" : s);
  return { read: strict(p.read), trade: strict(p.trade), withdraw: strict(p.withdraw) };
}

/** 화면 안내용(D31 "할 수 있는 일 / 없는 일"): 저장된 판정을 그대로 돌려준다. 허용 판단에 쓰지 않는다. 출처를 함께 표시한다. */
export function vaultKeyReportedPermissions(k: VaultKey): { permissions: KeyCheck["permissions"]; source: KeyCheckSource | null } {
  return k.check ? { permissions: { ...k.check.permissions }, source: k.check.source } : { permissions: { ...ALL_UNKNOWN }, source: null };
}

/** v1 payload(이전 금고). 열 때 한 번 v2로 옮긴다(session.ts). 새로 만들지 않는다. */
export const VaultPayloadV1 = z.strictObject({
  exchange: z.literal("mexc"),
  access_key: z.string().min(1).max(128),
  secret_key: z.string().min(1).max(256),
  address_book: z.array(AddressBookEntry).min(1).max(50),
  policy: VaultPolicy,
});
export type VaultPayloadV1 = z.infer<typeof VaultPayloadV1>;

export const VaultMeta = z.strictObject({
  created_at: z.string(),
  origin: z.string(),
  standalone: z.boolean(),
  prf_via: z.enum(["create", "get"]),
  /** 승인 화면에서 보여 줄 공개 정보. 시크릿이 아니다. */
  access_key_hint: z.string().max(16),
  /**
   * 패스키 rpId(서버 계정 패스키를 같이 쓰면 예: elysia.land). 없으면 현재 도메인(이전 금고·데모 모드).
   * 금고를 열 때 어느 rpId로 PRF를 요청할지만 정한다. 바꿔도 다른 패스키로는 PRF 값이 달라 열리지 않는다.
   */
  rp_id: z.string().regex(/^[a-z0-9.-]+$/).max(253).optional(),
  /** 실행 키를 마지막으로 교체한 시각(A-4). 보안 점검 화면(B5)에서 보여 준다. 없으면 등록 이후 교체 없음. */
  key_rotated_at: z.string().max(40).optional(),
  /**
   * 화면 표시용 거래소(금고를 열지 않고 데모 요청 종류·안내를 고르는 데만 쓴다). 없으면 mexc.
   * none: 거래소 키 없이 만든 금고(#128). 거래소 키를 더하면 mexc로 바꾼다.
   * 서명·정책은 이 값을 쓰지 않고 봉인된 payload.exchange와 저장 키의 거래소만 본다.
   */
  exchange: z.enum(["mexc", "upbit", "none"]).optional(),
});
export type VaultMeta = z.infer<typeof VaultMeta>;

export const VaultRecord = z.strictObject({
  v: z.union([z.literal(1), z.literal(2)]),
  user_id: z.string().min(1).max(64),
  credential_id: B64u,
  prf_salt: B64u,
  wrapped_dek: Sealed,
  payload: Sealed,
  meta: VaultMeta,
});
export type VaultRecord = z.infer<typeof VaultRecord>;

type Header = Pick<VaultRecord, "v" | "user_id" | "credential_id" | "prf_salt">;

function aad(h: Header, part: "dek" | "payload"): Uint8Array<ArrayBuffer> {
  return enc.encode(JSON.stringify([HKDF_INFO, part, h.v, h.user_id, h.credential_id, h.prf_salt]));
}

async function deriveKek(prfOutput: BufferSource, prfSalt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey("raw", prfOutput, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: prfSalt, info: enc.encode(HKDF_INFO) },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function sealBytes(key: CryptoKey, data: Uint8Array<ArrayBuffer>, additionalData: Uint8Array<ArrayBuffer>): Promise<Sealed> {
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, data);
  return { iv: b64u(iv), ct: b64u(ct) };
}

async function openBytes(key: CryptoKey, s: Sealed, additionalData: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64u(s.iv), additionalData }, key, unb64u(s.ct));
  return new Uint8Array(pt);
}

/** 새 PRF salt(32B). 패스키 PRF 입력이자 HKDF salt로 쓴다. */
export function newPrfSalt(): Uint8Array<ArrayBuffer> {
  return randomBytes(32);
}

export interface SealInput {
  user_id: string;
  credential_id: string;
  prf_salt: Uint8Array<ArrayBuffer>;
  meta: VaultMeta;
}

export async function sealVault(payload: VaultPayload, prfOutput: BufferSource, input: SealInput): Promise<VaultRecord> {
  return sealAny(2, VaultPayload.parse(payload), prfOutput, input);
}

/** 이전 형식(v1, 시크릿 포함). 이전(migration) 테스트에서만 쓴다. */
export async function sealVaultV1(payload: VaultPayloadV1, prfOutput: BufferSource, input: SealInput): Promise<VaultRecord> {
  return sealAny(1, VaultPayloadV1.parse(payload), prfOutput, input);
}

async function sealAny(v: 1 | 2, valid: VaultPayload | VaultPayloadV1, prfOutput: BufferSource, input: SealInput): Promise<VaultRecord> {
  const header: Header = { v, user_id: input.user_id, credential_id: input.credential_id, prf_salt: b64u(input.prf_salt) };
  const kek = await deriveKek(prfOutput, input.prf_salt);
  const dekRaw = randomBytes(32);
  try {
    const dek = await crypto.subtle.importKey("raw", dekRaw, "AES-GCM", false, ["encrypt"]);
    const wrapped_dek = await sealBytes(kek, dekRaw, aad(header, "dek"));
    const sealedPayload = await sealBytes(dek, enc.encode(JSON.stringify(valid)), aad(header, "payload"));
    return VaultRecord.parse({ ...header, wrapped_dek, payload: sealedPayload, meta: input.meta });
  } finally {
    dekRaw.fill(0);
  }
}

/**
 * 실패하면 예외(OperationError 등). 호출자는 "잠금 해제 실패"로만 보여 준다.
 * v1 레코드는 v1 payload(시크릿 포함)를 돌려준다. 호출자(session.ts)가 즉시 v2로 옮긴다.
 */
export async function openVault(record: VaultRecord & { v: 2 }, prfOutput: BufferSource): Promise<VaultPayload>;
export async function openVault(record: VaultRecord, prfOutput: BufferSource): Promise<VaultPayload | VaultPayloadV1>;
export async function openVault(record: VaultRecord, prfOutput: BufferSource): Promise<VaultPayload | VaultPayloadV1> {
  const r = VaultRecord.parse(record);
  const salt = unb64u(r.prf_salt);
  const kek = await deriveKek(prfOutput, salt);
  const dekRaw = await openBytes(kek, r.wrapped_dek, aad(r, "dek"));
  try {
    const dek = await crypto.subtle.importKey("raw", dekRaw, "AES-GCM", false, ["decrypt"]);
    const pt = await openBytes(dek, r.payload, aad(r, "payload"));
    const json: unknown = JSON.parse(dec.decode(pt));
    return r.v === 1 ? VaultPayloadV1.parse(json) : VaultPayload.parse(json);
  } finally {
    dekRaw.fill(0);
  }
}
