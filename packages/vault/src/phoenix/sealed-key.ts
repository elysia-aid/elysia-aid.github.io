import { signSolanaMessage, verifySolanaSignature } from "@elysia-aid/shared";
import { b64u, randomBytes, unb64u } from "../b64.js";
import type { VaultRecord } from "../envelope.js";
import { t } from "../i18n/index.js";

/**
 * Phoenix 위임 키를 금고 패스키 봉투 안에 둔다(#100, 운영 결정 2026-12-07: 메인넷 키는 봉투 밖에 두지 않는다).
 *
 *   패스키 PRF 출력(생체 인증) → HKDF-SHA256(salt = 금고 레코드의 prf_salt, info = PHOENIX_KEY_HKDF_INFO) → KEK(AES-GCM 256, wrap/unwrap 전용)
 *   위임 개인키(Ed25519) ─ WebCrypto wrapKey("pkcs8")로 KEK 암호화 → sealed.ct
 *
 * - 저장소(IndexedDB)에는 암호문과 공개 정보만 둔다. 개인키 CryptoKey는 저장하지 않는다.
 * - 개인키 바이트는 JS에 나타나지 않는다: 만들 때는 wrapKey가, 쓸 때는 unwrapKey가 WebCrypto 안에서 처리한다.
 *   만든 직후 잠깐 존재하는 추출 가능 CryptoKey는 봉인 뒤 버린다. 풀 때는 **추출 불가**로만 푼다.
 * - info 문자열을 금고 본문 봉투("elysia-aid/vault/v1")와 다르게 써서, 같은 PRF 출력이어도 KEK가 다르다.
 * - AAD로 레코드 헤더(user_id, credential_id, prf_salt)와 키 공개 정보(id, 공개키, 메인 지갑, 계정 번호)를 묶는다.
 *   다른 금고·다른 키의 암호문을 끼우거나 공개 정보를 바꾸면 풀리지 않는다.
 * - 푼 뒤 고정 문구에 서명해 저장된 공개키로 검증한다(다른 키가 풀려 다른 주소로 서명하는 일을 막는다).
 * - 서명할 때마다 생체 인증(PRF) → 풀기 → 서명 → 버린다. 잠금 해제 상태를 두지 않는다(session.ts와 같은 원칙).
 */

export const PHOENIX_KEY_HKDF_INFO = "elysia-aid/vault/phoenix-delegate/v1";
const ED25519 = { name: "Ed25519" } as const;
const enc = new TextEncoder();

/** 위임 키를 묶는 금고 레코드 헤더(패스키 PRF를 다시 받을 때도 같은 값을 쓴다) */
export interface PhoenixKeyBinding {
  user_id: string;
  credential_id: string;
  /** base64url */
  prf_salt: string;
}

export function phoenixKeyBinding(record: Pick<VaultRecord, "user_id" | "credential_id" | "prf_salt">): PhoenixKeyBinding {
  return { user_id: record.user_id, credential_id: record.credential_id, prf_salt: record.prf_salt };
}

/** 저장되는 봉인 형태 */
export interface SealedPhoenixKey {
  v: 1;
  iv: string;
  ct: string;
  /** 봉인에 쓴 패스키(표시·대조용, AAD에도 들어간다) */
  credential_id: string;
}

/** AAD에 묶는 키 공개 정보 */
export interface PhoenixKeyPublic {
  id: string;
  publicKey: string;
  authority: string;
  trader_pda_index: number;
}

function aad(b: PhoenixKeyBinding, k: PhoenixKeyPublic): Uint8Array<ArrayBuffer> {
  return enc.encode(JSON.stringify([PHOENIX_KEY_HKDF_INFO, b.user_id, b.credential_id, b.prf_salt, k.id, k.publicKey, k.authority, k.trader_pda_index]));
}

async function deriveKek(prf: BufferSource, b: PhoenixKeyBinding, subtle: SubtleCrypto): Promise<CryptoKey> {
  const ikm = await subtle.importKey("raw", prf, "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: unb64u(b.prf_salt), info: enc.encode(PHOENIX_KEY_HKDF_INFO) },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["wrapKey", "unwrapKey"],
  );
}

/** 추출 가능 위임 개인키를 봉인한다. 호출자는 이 뒤 원래 CryptoKey를 버린다 */
export async function sealPhoenixPrivateKey(privateKey: CryptoKey, pub: PhoenixKeyPublic, prf: BufferSource, b: PhoenixKeyBinding, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<SealedPhoenixKey> {
  const kek = await deriveKek(prf, b, subtle);
  const iv = randomBytes(12);
  const ct = await subtle.wrapKey("pkcs8", privateKey, kek, { name: "AES-GCM", iv, additionalData: aad(b, pub) });
  return { v: 1, iv: b64u(iv), ct: b64u(ct), credential_id: b.credential_id };
}

/**
 * 봉인된 위임 키를 추출 불가 서명 키로 푼다. PRF가 다르거나(다른 패스키·생체 인증 실패), 다른 금고의 암호문이거나,
 * 공개 정보가 바뀌었거나, 풀린 키가 저장된 공개키와 다르면 예외. 돌려준 키는 서명 한 번에 쓰고 버린다.
 */
export async function openPhoenixPrivateKey(
  stored: PhoenixKeyPublic & { sealed: SealedPhoenixKey },
  prf: BufferSource,
  b: PhoenixKeyBinding,
  subtle: SubtleCrypto = globalThis.crypto.subtle,
): Promise<CryptoKey> {
  if (stored.sealed.v !== 1 || stored.sealed.credential_id !== b.credential_id) throw new Error(t("phx.sealed.notThisVault"));
  const kek = await deriveKek(prf, b, subtle);
  let key: CryptoKey;
  try {
    key = await subtle.unwrapKey("pkcs8", unb64u(stored.sealed.ct), kek, { name: "AES-GCM", iv: unb64u(stored.sealed.iv), additionalData: aad(b, stored) }, ED25519, false, ["sign"]);
  } catch {
    throw new Error(t("phx.sealed.unwrapFailed"));
  }
  if (key.extractable) throw new Error(t("phx.sealed.extractable"));
  // 서명하는 고정 문구다(화면 문구가 아니다). 번역하지 않는다
  const check = enc.encode(`elysia-aid phoenix delegate key check ${stored.id}`);
  const sig = await signSolanaMessage(key, check, subtle);
  if (!(await verifySolanaSignature(stored.publicKey, check, sig, subtle))) throw new Error(t("phx.sealed.pubMismatch"));
  return key;
}
