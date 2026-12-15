import { z } from "zod";
import { ArbMandate, MAX_RECEIPT_STOPS, canonicalJson, isFeeReturnedLamports, type ArbMandateInput } from "./arb-mandate.js";
import { CanonicalDecimal, UsdcAmount } from "./arb-decimal.js";
import { PHOENIX_VENUES } from "./arb-policy.js";
import { EnclaveRevokeAck } from "./enclave/revoke.js";

/**
 * enclave 봉인 형식과 금고 쪽 암호(이슈 #156, 자동 실행 E4). 예전에는 packages/enclave-rules(seal.ts·bundle.ts)에 있었다.
 * 금고(공개본: vault + shared만 나간다)가 같은 형식으로 봉인해야 하므로 shared로 옮겼고, enclave-rules는 이 파일을 다시 내보낸다
 * (가짜·진짜 enclave와 금고가 형식 한 벌을 쓴다).
 *
 * 봉인(규칙 1 예외 1, D-ARB-12·18):
 * - enclave는 부팅마다 새 ECDH P-256 키쌍(봉인 키)을 메모리에만 만든다. 재부팅하면 개인키가 사라져 예전 봉인을 풀 수 없다.
 * - 금고(sealForEnclave)는 임시 ECDH 키로 공유 비밀을 만들고 HKDF-SHA256 → AES-256-GCM으로 묶음을 암호화한다.
 *   HKDF salt는 부팅 ID, 부팅 ID는 AES-GCM 추가 인증 데이터(AAD)다. 다른 부팅에 맞춘 봉인은 풀리지 않는다.
 * - 형식 이름은 "enclave"다(이슈 #172 사용자 결정 2026-12-08 2: 예전 "fake-enclave"에서 바꿈. 실제 측정값이 허용 목록에 들어가기 전에
 *   바꿨다). 이 이름은 enclave 이미지에 들어가므로 바꾸면 PCR이 바뀌고, 예전 이름의 봉인·묶음은 열리지 않는다.
 *
 * 묶음: 위임장 + 다리별 거래 전용 키 + 철회 비밀 + 위임장 검사 입력(금고 쪽 값).
 * 위임장은 서버·BAS가 얻을 수 없는 거래 전용 키와 한 묶음이어야 믿는다(규칙 2). 검사 입력도 이 묶음 안의 값만 쓰고,
 * 서버·BAS가 따로 준 값은 쓰지 않는다(#71 인계서 "enclave 이슈" 조건).
 */

export const SEAL_FORMAT = "elysia-aid.enclave-seal";
export const BUNDLE_FORMAT = "elysia-aid.enclave-bundle";

const enc = new TextEncoder();
const utf8 = (s: string): Uint8Array<ArrayBuffer> => enc.encode(s);
const HEX = /^(?:[0-9a-f]{2})*$/;
function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  if (!HEX.test(hex)) throw new Error("not lowercase hex");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function toHex(buf: ArrayBuffer | Uint8Array): string {
  let s = "";
  for (const b of buf instanceof Uint8Array ? buf : new Uint8Array(buf)) s += b.toString(16).padStart(2, "0");
  return s;
}

/** HKDF info(봉인 키 도출 문맥). 형식 이름과 함께 바꿨다(이슈 #172) */
export const SEAL_HKDF_INFO = "elysia-aid enclave seal v1";
const INFO = utf8(SEAL_HKDF_INFO);
const B64URL = /^[A-Za-z0-9_-]{43}$/;

export const Sealed = z.strictObject({
  format: z.literal(SEAL_FORMAT),
  version: z.literal(1),
  boot_id: z.string().regex(/^[0-9a-f]{32}$/),
  /** 금고 임시 공개키(JWK, P-256) */
  epk: z.strictObject({ kty: z.literal("EC"), crv: z.literal("P-256"), x: z.string().regex(B64URL), y: z.string().regex(B64URL) }),
  iv: z.string().regex(/^[0-9a-f]{24}$/),
  ct: z.string().min(34).max(2_097_152).regex(/^(?:[0-9a-f]{2})+$/),
});
export type Sealed = z.infer<typeof Sealed>;

const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;

async function aesKey(priv: CryptoKey, pub: CryptoKey, bootId: string, subtle: SubtleCrypto): Promise<CryptoKey> {
  const shared = await subtle.deriveBits({ name: "ECDH", public: pub }, priv, 256);
  const ikm = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: fromHex(bootId), info: INFO }, ikm, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/** enclave 쪽: 이번 부팅의 봉인 키쌍(가짜 enclave·시험용. 진짜 enclave는 packages/enclave keys.ts) */
export async function generateSealKeyPair(subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<{ keyPair: CryptoKeyPair; publicJwk: JsonWebKey }> {
  const keyPair = (await subtle.generateKey(ECDH, false, ["deriveBits"])) as CryptoKeyPair;
  const { kty, crv, x, y } = await subtle.exportKey("jwk", keyPair.publicKey);
  return { keyPair, publicJwk: { kty, crv, x, y } };
}

/** 금고 쪽: enclave의 이번 부팅 공개키로 평문을 봉인한다 */
export async function sealForEnclave(enclavePublicJwk: JsonWebKey, bootId: string, plaintext: Uint8Array<ArrayBuffer>, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<Sealed> {
  const pub = await subtle.importKey("jwk", enclavePublicJwk, ECDH, false, []);
  const eph = (await subtle.generateKey(ECDH, true, ["deriveBits"])) as CryptoKeyPair;
  const key = await aesKey(eph.privateKey, pub, bootId, subtle);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8(bootId) }, key, plaintext);
  const { x, y } = await subtle.exportKey("jwk", eph.publicKey);
  return Sealed.parse({ format: SEAL_FORMAT, version: 1, boot_id: bootId, epk: { kty: "EC", crv: "P-256", x, y }, iv: toHex(iv), ct: toHex(ct) });
}

/** enclave 쪽: 봉인을 푼다. 다른 부팅의 봉인, 변조, 모양 오류는 null */
export async function openSeal(sealed: Sealed, bootId: string, priv: CryptoKey, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<Uint8Array | null> {
  if (sealed.boot_id !== bootId) return null;
  try {
    const epk = await subtle.importKey("jwk", sealed.epk, ECDH, false, []);
    const key = await aesKey(priv, epk, bootId, subtle);
    const pt = await subtle.decrypt({ name: "AES-GCM", iv: fromHex(sealed.iv), additionalData: utf8(bootId) }, key, fromHex(sealed.ct));
    return new Uint8Array(pt);
  } catch {
    return null;
  }
}

/**
 * 다리 거래 전용 키(32바이트 hex). 가상 거래소는 테스트용 HMAC 비밀, pacifica-testnet은 금고가 만든 Ed25519 seed(테스트에서는
 * 메모리에서 만든 일회용 키). 실제 키는 이 저장소에 두지 않는다
 */
const HexTradeKey = z.string().regex(/^[0-9a-f]{64}$/, "test trade key");
/**
 * 실제 CEX 다리의 거래 전용 키(사용자가 거래소에서 만들어 금고에 넣은 것, D-ARB-18). 출금·이체 권한이 없다는 것은 금고가 봉인 전
 * 탐침(D39)으로 확인한다. secret은 거래소가 준 문자열 그대로이고 enclave는 UTF-8 바이트로 HMAC 키를 만든다.
 * api_key는 비밀이 아니지만(요청 헤더에 실린다) Bybit 서명 대상이라 같은 묶음에 둔다. enclave는 secret을 응답·로그에 내보내지 않는다.
 */
export const CexTradeKey = z.strictObject({
  kind: z.literal("cex"),
  api_key: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/, "api key"),
  secret: z.string().regex(/^[\x21-\x7e]{8,256}$/, "api secret"),
});
export type CexTradeKey = z.infer<typeof CexTradeKey>;
/** 다리 거래 전용 키: 금고가 만든 32바이트 hex(가상 거래소·DEX) 또는 사용자가 넣은 CEX 키 */
const TradeKey = z.union([HexTradeKey, CexTradeKey]);

const Position = z.strictObject({ side: z.enum(["long", "short", "flat"]), qty: CanonicalDecimal });
const ReceiptLeg = z.strictObject({
  venue: z.string().max(64),
  market: z.string().max(64),
  side: z.enum(["long", "short"]),
  account_scope: z.enum(["dedicated", "shared"]),
  entry_qty: CanonicalDecimal,
  exit_qty: CanonicalDecimal,
  stop_reserved_qty: CanonicalDecimal,
  /**
   * 살아 있을 수 있는 손절 ID(처음 수량, 남은 예약, 청산 쌍 누적). 값 사이 관계는 checkArbMandate가 검사한다(이슈 #81).
   * 목록이 없는 예전 영수증은 이어받을 ID가 없고, 청산 쌍 누적이 없는 ID는 다시 서명하지 않는다
   */
  stop_orders: z
    .array(z.strictObject({ client_order_id: z.string().max(64), qty: CanonicalDecimal, reserved_qty: CanonicalDecimal, paired_qty: CanonicalDecimal.optional(), trigger: CanonicalDecimal.optional() }))
    .max(MAX_RECEIPT_STOPS)
    .optional(),
  baseline_trigger: CanonicalDecimal.nullable(),
  spent_notional_usdc: UsdcAmount,
  /** 수수료 SOL 반환 누적(lamports, Phoenix 다리, 이슈 #170). 재부팅 뒤 재봉인 때 enclave가 이어받는다 */
  fee_returned_lamports: z.string().refine(isFeeReturnedLamports, "lamports (u64)").optional(),
}).refine((l) => l.fee_returned_lamports === undefined || (PHOENIX_VENUES as readonly string[]).includes(l.venue), "fee_returned_lamports on a Phoenix leg only");
/** 금고가 같은 실행의 탈출 전용 위임장에서 승인한 다리별 탈출 허용(금고 자기 기록, 그 위임장의 일련번호 포함) */
const ExitGrant = z.strictObject({
  serial: z.number().int().nonnegative(),
  venue: z.string().max(64),
  market: z.string().max(64),
  side: z.enum(["long", "short"]),
  qty: CanonicalDecimal,
});
const RunId = z.string().max(80);

export const SealedBundle = z.strictObject({
  format: z.literal(BUNDLE_FORMAT),
  version: z.literal(1),
  mandate: ArbMandate,
  /** params.legs 순서의 거래 전용 키. 다리마다 다른 키 */
  trade_keys: z.tuple([TradeKey, TradeKey]),
  /**
   * 철회 메시지 인증 비밀(32바이트 hex, 금고가 실행마다 새로 만든다. 이슈 #154, 사용자 결정 2026-12-08 1-A).
   * 철회는 HMAC-SHA256(revoke_secret, revokeMacMessage(run_id, serial, nonce))로만 인증한다. real 위임장은 필수이고(규칙 12),
   * test 위임장은 빼도 되지만 그러면 메시지로 철회할 수 없다. 금고(E4)는 언제나 넣는다. enclave는 이 값을 응답·로그에 내보내지 않는다
   */
  revoke_secret: z
    .string()
    .regex(/^[0-9a-f]{64}$/, "revoke secret (32 bytes hex)")
    .optional(),
  /**
   * 수수료 SOL 반환 요청 인증 비밀(32바이트 hex, 금고가 실행마다 새로 만든다. 이슈 #157, CLAUDE.md 규칙 1 "Phoenix 위임 키의 예외").
   * 반환 이체는 HMAC-SHA256(fee_return_secret, feeReturnMacMessage(…))가 맞는 요청에만 서명한다. 없으면 반환 이체를 서명하지 않는다.
   * 철회 비밀과 같은 값이면 열지 않는다(용도가 다른 비밀을 섞지 않음). enclave는 이 값을 응답·로그에 내보내지 않는다
   */
  fee_return_secret: z
    .string()
    .regex(/^[0-9a-f]{64}$/, "fee return secret (32 bytes hex)")
    .optional(),
  /**
   * checkArbMandate 입력 중 금고 쪽 값. 필요 없는 것은 null.
   * 크기 주의(이슈 #154 리뷰): 아래 상한(runs.used 10만 개 등)을 다 채운 묶음은 진짜 enclave의 요청 상한(ENCLAVE_MAX_REQUEST_BYTES, 1 MiB)을
   * 넘어 열리지 않는다(닫힌 쪽 실패). 금고(E4)는 봉인 전에 open 요청 크기가 1 MiB 안인지 확인한다(packages/vault/src/enclave/seal.ts).
   */
  check: z.strictObject({
    runs: z.strictObject({ active: z.array(RunId).max(1000), used: z.array(RunId).max(100_000) }).nullable(),
    exchange_positions: z.tuple([Position, Position]).nullable(),
    previous_run_id: RunId.nullable(),
    previous_exit_expires_s: z.number().int().nullable(),
    last_receipt: z.strictObject({ run_id: RunId, serial: z.number().int(), legs: z.tuple([ReceiptLeg, ReceiptLeg]) }).nullable(),
    /** 같은 실행에서 승인한 탈출 전용 위임장들의 탈출 허용. 승인한 적 없으면 null(재봉인에서만 의미) */
    previous_exit_allowance: z.array(ExitGrant).max(64).nullable(),
  }),
});
export type SealedBundle = z.infer<typeof SealedBundle>;
export type SealedBundleInput = Omit<z.input<typeof SealedBundle>, "format" | "version" | "mandate"> & { mandate: ArbMandateInput };

/** 묶음을 enclave의 이번 부팅 공개키에 봉인한다(형식 검사 없음: 시험에서 틀린 묶음도 봉인할 수 있게. 금고는 vault/src/enclave/seal.ts를 쓴다) */
export async function sealBundle(target: { boot_id: string; seal_public_key: JsonWebKey }, bundle: SealedBundleInput, subtle?: SubtleCrypto): Promise<Sealed> {
  const full = { format: BUNDLE_FORMAT, version: 1, ...bundle };
  return sealForEnclave(target.seal_public_key, target.boot_id, utf8(JSON.stringify(full)), subtle);
}

const ECDSA_KEY = { name: "ECDSA", namedCurve: "P-256" } as const;
const RECEIPT_SIGN = { name: "ECDSA", hash: "SHA-256" } as const;

/**
 * 금고 쪽: 내가 보낸 철회 요청의 확인 응답인지까지 본다(형식·run_id·serial·nonce·boot_id + 서명).
 * 영수증과 확인 응답은 같은 부팅 키로 서명하므로, 서명만 보면 다른 서명 본문과 헷갈릴 수 있다. 금고는 이 함수를 쓴다.
 * 서명 공개키는 증명에 묶인 키(E4 `verifyEnclaveAttestation`을 통과한 boot_info의 sign_public_key)로만 넘긴다.
 * 호스트가 따로 준 키로 검증하면 탈취된 호스트가 꾸민 응답도 통과한다.
 */
export async function verifyRevokeAckFor(
  receiptPublicJwk: JsonWebKey,
  signed: unknown,
  expected: { run_id: string; serial: number; nonce: string; boot_id: string },
  subtle: SubtleCrypto = globalThis.crypto.subtle,
): Promise<boolean> {
  const p = EnclaveRevokeAck.safeParse(signed);
  if (!p.success) return false;
  const a = p.data.ack;
  if (a.run_id !== expected.run_id || a.serial !== expected.serial || a.nonce !== expected.nonce || a.boot_id !== expected.boot_id) return false;
  if (a.receipt.run_id !== expected.run_id || a.receipt.serial !== expected.serial) return false;
  try {
    const key = await subtle.importKey("jwk", receiptPublicJwk, ECDSA_KEY, false, ["verify"]);
    // 영수증 본문은 형식(looseObject)만 본 채로 서명이 덮는다. 서명 대상은 enclave와 같은 canonicalJson(ack)
    return await subtle.verify(RECEIPT_SIGN, key, fromHex(p.data.signature), utf8(canonicalJson(p.data.ack)));
  } catch {
    return false;
  }
}
