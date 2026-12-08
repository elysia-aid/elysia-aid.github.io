import { signPacificaMessage, verifyPacificaSignature } from "@elysia-aid/shared";
import { b64u, randomBytes, unb64u } from "../b64.js";
import type { PhoenixKeyBinding } from "../phoenix/sealed-key.js";
import { t } from "../i18n/index.js";

/**
 * Pacifica 메인넷 agent 키를 금고 패스키 봉투 안에 둔다(#152). Phoenix 위임 키(phoenix/sealed-key.ts)와 같은 방식이다
 * (운영 결정 2026-12-07: 메인넷 키는 봉투 밖에 두지 않는다).
 *
 *   패스키 PRF 출력(생체 인증) → HKDF-SHA256(salt = 금고 레코드의 prf_salt, info = PACIFICA_KEY_HKDF_INFO) → KEK(AES-GCM 256, wrap/unwrap 전용)
 *   agent 개인키(Ed25519) ─ WebCrypto wrapKey("pkcs8") → sealed.ct
 *
 * - info 문자열이 Phoenix·금고 본문과 달라 같은 PRF여도 KEK가 다르다.
 * - AAD로 금고 레코드 헤더와 키 공개 정보(id, 공개키, 메인 계정)를 묶는다.
 * - 풀 때는 추출 불가로만 풀고, 고정 문구 서명을 저장된 공개키로 검증한다.
 * - 서명할 때마다 생체 인증 → 풀기 → 서명 → 버린다.
 * 테스트넷 agent 키(#84, store.ts PACIFICA_AGENT_KEY, 봉투 밖 추출 불가 키)와 다른 칸·다른 방식이다.
 */

export const PACIFICA_KEY_HKDF_INFO = "elysia-aid/vault/pacifica-agent/v1";
const ED25519 = { name: "Ed25519" } as const;
const enc = new TextEncoder();

export interface SealedPacificaKey {
  v: 1;
  iv: string;
  ct: string;
  credential_id: string;
}

/** AAD에 묶는 키 공개 정보 */
export interface PacificaKeyPublic {
  id: string;
  /** agent_wallet(base58) */
  publicKey: string;
  /** 메인 지갑 계정(base58) */
  account: string;
}

function aad(b: PhoenixKeyBinding, k: PacificaKeyPublic): Uint8Array<ArrayBuffer> {
  return enc.encode(JSON.stringify([PACIFICA_KEY_HKDF_INFO, b.user_id, b.credential_id, b.prf_salt, k.id, k.publicKey, k.account]));
}

async function deriveKek(prf: BufferSource, b: PhoenixKeyBinding, subtle: SubtleCrypto): Promise<CryptoKey> {
  const ikm = await subtle.importKey("raw", prf, "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: unb64u(b.prf_salt), info: enc.encode(PACIFICA_KEY_HKDF_INFO) },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["wrapKey", "unwrapKey"],
  );
}

export async function sealPacificaPrivateKey(privateKey: CryptoKey, pub: PacificaKeyPublic, prf: BufferSource, b: PhoenixKeyBinding, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<SealedPacificaKey> {
  const kek = await deriveKek(prf, b, subtle);
  const iv = randomBytes(12);
  const ct = await subtle.wrapKey("pkcs8", privateKey, kek, { name: "AES-GCM", iv, additionalData: aad(b, pub) });
  return { v: 1, iv: b64u(iv), ct: b64u(ct), credential_id: b.credential_id };
}

/** 봉인된 agent 키를 추출 불가 서명 키로 푼다. 다른 패스키·다른 금고·바뀐 공개 정보·다른 공개키면 예외 */
export async function openPacificaPrivateKey(
  stored: PacificaKeyPublic & { sealed: SealedPacificaKey },
  prf: BufferSource,
  b: PhoenixKeyBinding,
  subtle: SubtleCrypto = globalThis.crypto.subtle,
): Promise<CryptoKey> {
  if (stored.sealed.v !== 1 || stored.sealed.credential_id !== b.credential_id) throw new Error(t("pact.sealed.notThisVault"));
  const kek = await deriveKek(prf, b, subtle);
  let key: CryptoKey;
  try {
    key = await subtle.unwrapKey("pkcs8", unb64u(stored.sealed.ct), kek, { name: "AES-GCM", iv: unb64u(stored.sealed.iv), additionalData: aad(b, stored) }, ED25519, false, ["sign"]);
  } catch {
    throw new Error(t("pact.sealed.unwrapFailed"));
  }
  if (key.extractable) throw new Error(t("pact.sealed.extractable"));
  // 서명하는 고정 문구다(화면 문구가 아니다). 번역하지 않는다
  const check = `elysia-aid pacifica agent key check ${stored.id}`;
  const sig = await signPacificaMessage({ privateKey: key }, check);
  if (!(await verifyPacificaSignature(stored.publicKey, check, sig))) throw new Error(t("pact.sealed.pubMismatch"));
  return key;
}
