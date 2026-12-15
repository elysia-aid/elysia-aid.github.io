import { z } from "zod";
import { base64UrlToBytes } from "./bytes.js";

/**
 * Nitro enclave와 호스트(부모 인스턴스) 사이 vsock 요청·응답 형식(이슈 #136, 자동 실행 E1).
 *
 * - 본문은 UTF-8 JSON이고 프레임(frame.ts)에 담아 보낸다. 호스트 중계는 본문을 바꾸지 않는다.
 * - E1 요청: ping, boot_info, attest. E2 요청(이슈 #154): open(봉인 묶음 열기), sign(구조화된 서명 요청), receipt(사용량 영수증),
 *   revoke(철회). E2 요청의 안쪽 값(sealed·oracle·request·revoke)은 enclave 규칙(packages/enclave-rules)이 검사한다.
 *   규칙이 거부하면 code "refused"와 규칙 코드(rule)를 돌려준다.
 * - enclave는 요청자를 믿지 않는다: 누가 보냈든 봉인 묶음 안 위임장의 범위로만 판단한다(호출자 인증은 중계 쪽 보조, enclave-host).
 * - attest는 NSM 증명 문서를 돌려준다. 문서의 public_key는 이번 부팅 봉인 공개키(SEC1 비압축 65바이트), nonce는 요청 값이다.
 * - user_data는 enclave가 스스로 채운다(이슈 #156, E4): 부팅 ID·봉인 공개키·서명 공개키의 해시(attestation.ts `enclaveAttestUserData`).
 *   요청에서는 받지 않는다(user_data 필드가 있는 attest 요청은 bad_request). 그래서 호스트가 원하는 user_data로 증명을 받을 수 없고,
 *   금고는 이 값으로 서명 공개키(영수증·철회 확인 응답)가 증명에 묶였는지 확인한다. 문서의 서명·인증서 사슬 검증은 금고가 한다.
 */

export const ENCLAVE_WIRE_VERSION = 1 as const;
/** enclave가 vsock에서 듣는 포트 */
export const ENCLAVE_VSOCK_PORT = 5000;
/** 요청 프레임 상한: 봉인 묶음(실행 목록 포함)과 Pyth 갱신(hex 128 KiB)을 받도록 1 MiB(이슈 #154) */
export const ENCLAVE_MAX_REQUEST_BYTES = 1024 * 1024;
/** 응답 프레임 상한(증명 문서 base64 포함) */
export const ENCLAVE_MAX_RESPONSE_BYTES = 256 * 1024;

/** NSM 한도(nonce 512바이트) 안에서 더 좁게 잡는다. nonce는 금고가 고르는 새 값이다 */
export const ATTEST_NONCE_MIN_BYTES = 16;
export const ATTEST_NONCE_MAX_BYTES = 64;
/** 증명 문서 크기 상한(NSM 응답 버퍼 0x3000) */
export const ATTESTATION_DOCUMENT_MAX_BYTES = 0x3000;

const hexBytes = (min: number, max: number) =>
  z
    .string()
    .regex(/^(?:[0-9a-f]{2})*$/, "lowercase hex")
    .min(min * 2)
    .max(max * 2);

const B64URL_32 = /^[A-Za-z0-9_-]{43}$/;

/** 부팅 공개키(ECDH·ECDSA P-256 JWK). 개인키 필드(d)는 받지 않는다 */
export const EnclavePublicJwk = z.strictObject({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: z.string().regex(B64URL_32),
  y: z.string().regex(B64URL_32),
});
export type EnclavePublicJwk = z.infer<typeof EnclavePublicJwk>;

export const EnclaveRequestId = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/);

const base = { v: z.literal(ENCLAVE_WIRE_VERSION), id: EnclaveRequestId };

export const EnclavePingRequest = z.strictObject({ ...base, type: z.literal("ping") });
export const EnclaveBootInfoRequest = z.strictObject({ ...base, type: z.literal("boot_info") });
/** attest: nonce만 받는다. public_key·user_data는 enclave가 정한다(strict라 다른 필드는 거부) */
export const EnclaveAttestRequest = z.strictObject({
  ...base,
  type: z.literal("attest"),
  nonce: hexBytes(ATTEST_NONCE_MIN_BYTES, ATTEST_NONCE_MAX_BYTES),
});
/**
 * 봉인 묶음 열기: sealed = 봉인(금고가 이번 부팅 봉인 공개키에), oracle = 첫 다리 피드의 서명 가격.
 * oracle이 없으면 겉모양 오류(bad_request)가 아니라 규칙이 oracle_invalid로 거부한다(가짜 enclave와 같은 답).
 */
export const EnclaveOpenRequest = z.strictObject({ ...base, type: z.literal("open"), sealed: z.unknown(), oracle: z.unknown().optional() });
/** 서명: request = 구조화된 서명 요청(endpoint·run_id·venue·market·값·oracle). 문자열을 그대로 서명하지 않는다(규칙 3) */
export const EnclaveSignRequest = z.strictObject({ ...base, type: z.literal("sign"), request: z.unknown() });
export const EnclaveReceiptRequest = z.strictObject({ ...base, type: z.literal("receipt"), run_id: z.string().min(1).max(80) });
/** 철회: revoke = EnclaveRevokeRequest(revoke.ts) */
export const EnclaveRevokeWireRequest = z.strictObject({ ...base, type: z.literal("revoke"), revoke: z.unknown() });

export const EnclaveRequest = z.discriminatedUnion("type", [
  EnclavePingRequest,
  EnclaveBootInfoRequest,
  EnclaveAttestRequest,
  EnclaveOpenRequest,
  EnclaveSignRequest,
  EnclaveReceiptRequest,
  EnclaveRevokeWireRequest,
]);
export type EnclaveRequest = z.infer<typeof EnclaveRequest>;

/** enclave가 처리하는 요청 종류(E1 + E2). 그 밖은 unsupported */
export const ENCLAVE_REQUEST_TYPES = ["ping", "boot_info", "attest", "open", "sign", "receipt", "revoke"] as const;
/** 위임장·서명 규칙으로 처리하는 요청 종류(E2) */
export const ENCLAVE_RULE_REQUEST_TYPES = ["open", "sign", "receipt", "revoke"] as const;

export const ENCLAVE_BOOT_FORMAT = "elysia-aid.enclave-boot";

export const EnclaveBootInfo = z.strictObject({
  format: z.literal(ENCLAVE_BOOT_FORMAT),
  version: z.literal(1),
  /** 이번 부팅 ID(16바이트 hex). 재부팅하면 바뀐다 */
  boot_id: z.string().regex(/^[0-9a-f]{32}$/),
  /** E1 골격은 "disabled", E2부터 "enabled"(위임장 범위 안에서만 서명) */
  signing: z.enum(["disabled", "enabled"]),
  /**
   * 규칙 모드(E2). test 빌드는 "test", real 빌드(packages/enclave build-config-real.ts, 실제 CEX 다리)는 "real"(docs/cex-live-contract.md).
   * 증명에 묶이지 않는 값이라(attestation.ts enclaveAttestUserData) 금고는 PCR(허용 목록)로 빌드 종류를 판단한다
   */
  mode: z.enum(["test", "real"]).optional(),
  /** 봉인 공개키(ECDH P-256). 증명 문서 public_key는 이 키의 SEC1 비압축 값이다 */
  seal_public_key: EnclavePublicJwk,
  /** 서명 공개키(ECDSA P-256, 사용량 영수증·철회 확인 응답용). 증명 문서 user_data(키 묶음 해시)로 증명에 묶인다(E4) */
  sign_public_key: EnclavePublicJwk,
});
export type EnclaveBootInfo = z.infer<typeof EnclaveBootInfo>;

export const ENCLAVE_ERROR_CODES = [
  /** 프레임 길이 오류(그 연결은 닫힌다) */
  "bad_frame",
  /** UTF-8 JSON이 아님 */
  "bad_json",
  /** 형식 오류 */
  "bad_request",
  /** 모르는 요청 종류 */
  "unsupported",
  /** 서명·봉인 요청(E1 빌드의 거부. E2 빌드는 쓰지 않는다) */
  "signing_disabled",
  /** 위임장·서명 규칙의 거부(rule에 규칙 코드) */
  "refused",
  /** NSM 호출 실패 */
  "nsm_failed",
  "internal",
] as const;
export const EnclaveErrorCode = z.enum(ENCLAVE_ERROR_CODES);
export type EnclaveErrorCode = z.infer<typeof EnclaveErrorCode>;

const ok = { v: z.literal(ENCLAVE_WIRE_VERSION), id: EnclaveRequestId, ok: z.literal(true) };

export const EnclavePingResponse = z.strictObject({ ...ok, type: z.literal("ping"), boot_id: z.string().regex(/^[0-9a-f]{32}$/) });
export const EnclaveBootInfoResponse = z.strictObject({ ...ok, type: z.literal("boot_info"), boot: EnclaveBootInfo });
export const EnclaveAttestResponse = z.strictObject({
  ...ok,
  type: z.literal("attest"),
  boot_id: z.string().regex(/^[0-9a-f]{32}$/),
  /** NSM 증명 문서(COSE_Sign1 CBOR)의 표준 base64 */
  document: z
    .string()
    .min(4)
    .max(Math.ceil(ATTESTATION_DOCUMENT_MAX_BYTES / 3) * 4)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/),
});
/** E2 규칙 요청의 성공 응답. result는 규칙 결과(open: 실행 요약, sign: 서명 메시지·영수증, receipt: 서명 영수증, revoke: 서명 확인 응답) */
export const EnclaveRuleResponse = z.strictObject({
  ...ok,
  type: z.enum(["open", "sign", "receipt", "revoke"]),
  result: z.record(z.string(), z.unknown()),
});
const RuleCode = z.string().regex(/^[a-z0-9_]{1,64}$/);
export const EnclaveErrorResponse = z.strictObject({
  v: z.literal(ENCLAVE_WIRE_VERSION),
  /** 요청 ID를 읽지 못했으면 null */
  id: EnclaveRequestId.nullable(),
  ok: z.literal(false),
  code: EnclaveErrorCode,
  detail: z.string().max(200),
  /** code가 refused일 때: 규칙 거부 코드 */
  rule: RuleCode.optional(),
  /** code가 refused이고 위임장 검사에서 거부됐을 때: 위임장 검사 사유들 */
  reasons: z
    .array(z.strictObject({ code: RuleCode, detail: z.string().max(200) }))
    .max(32)
    .optional(),
});
export const EnclaveResponse = z.union([EnclavePingResponse, EnclaveBootInfoResponse, EnclaveAttestResponse, EnclaveRuleResponse, EnclaveErrorResponse]);
export type EnclaveResponse = z.infer<typeof EnclaveResponse>;

/** 증명 문서 public_key에 넣는 봉인 공개키 바이트: SEC1 비압축(0x04 || x || y, 65바이트) */
export function sealKeySec1(jwk: EnclavePublicJwk): Uint8Array {
  return p256JwkSec1(jwk);
}

/** P-256 공개키 JWK → SEC1 비압축(0x04 || x || y, 65바이트). 봉인 공개키·서명 공개키 모두 */
export function p256JwkSec1(jwk: EnclavePublicJwk): Uint8Array {
  const k = EnclavePublicJwk.parse(jwk);
  const x = base64UrlToBytes(k.x);
  const y = base64UrlToBytes(k.y);
  if (x.length !== 32 || y.length !== 32) throw new Error("P-256 coordinate must be 32 bytes");
  const out = new Uint8Array(65);
  out[0] = 0x04;
  out.set(x, 1);
  out.set(y, 33);
  return out;
}
