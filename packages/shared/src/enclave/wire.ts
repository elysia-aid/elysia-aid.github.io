import { z } from "zod";
import { base64UrlToBytes } from "./bytes.js";

/**
 * Nitro enclave와 호스트(부모 인스턴스) 사이 vsock 요청·응답 형식(이슈 #136, 자동 실행 E1).
 *
 * - 본문은 UTF-8 JSON이고 프레임(frame.ts)에 담아 보낸다. 호스트 중계는 본문을 바꾸지 않는다.
 * - E1이 받는 요청은 ping, boot_info, attest뿐이다. 위임장 봉인 열기·서명 요청(E2)은 signing_disabled로 거부한다.
 * - attest는 NSM 증명 문서를 돌려준다. 문서의 public_key는 이번 부팅 봉인 공개키(SEC1 비압축 65바이트),
 *   nonce·user_data는 요청 값 그대로다. 문서의 서명·인증서 사슬 검증은 금고(E4)가 한다.
 * - user_data는 호출자(호스트·BAS)가 정한 값이다. enclave의 주장이 아니므로 키 묶기 근거로 쓰지 않는다
 *   (E4에서 서명 공개키를 증명에 묶을 때는 enclave가 user_data를 스스로 채우도록 바꾼다).
 */

export const ENCLAVE_WIRE_VERSION = 1 as const;
/** enclave가 vsock에서 듣는 포트 */
export const ENCLAVE_VSOCK_PORT = 5000;
/** 요청 프레임 상한(E2 봉인 묶음을 받을 때 다시 정한다) */
export const ENCLAVE_MAX_REQUEST_BYTES = 64 * 1024;
/** 응답 프레임 상한(증명 문서 base64 포함) */
export const ENCLAVE_MAX_RESPONSE_BYTES = 256 * 1024;

/** NSM 한도(user_data·nonce 512바이트) 안에서 더 좁게 잡는다. nonce는 금고가 고르는 새 값이다 */
export const ATTEST_NONCE_MIN_BYTES = 16;
export const ATTEST_NONCE_MAX_BYTES = 64;
export const ATTEST_USER_DATA_MAX_BYTES = 512;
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
export const EnclaveAttestRequest = z.strictObject({
  ...base,
  type: z.literal("attest"),
  nonce: hexBytes(ATTEST_NONCE_MIN_BYTES, ATTEST_NONCE_MAX_BYTES),
  user_data: hexBytes(0, ATTEST_USER_DATA_MAX_BYTES).optional(),
});
export const EnclaveRequest = z.discriminatedUnion("type", [EnclavePingRequest, EnclaveBootInfoRequest, EnclaveAttestRequest]);
export type EnclaveRequest = z.infer<typeof EnclaveRequest>;

/** E1이 처리하는 요청 종류 */
export const ENCLAVE_E1_REQUEST_TYPES = ["ping", "boot_info", "attest"] as const;

/**
 * 위임장 봉인 열기·서명 요청 종류(BAS EnclaveClient의 open·signEntry·signExit·signStop·signCancel에 맞춘 이름).
 * E1 enclave는 이 요청을 형식 검사 전에 signing_disabled로 거부한다. 형식은 E2에서 정한다
 */
export const ENCLAVE_SIGNING_REQUEST_TYPES = ["open", "sign_entry", "sign_exit", "sign_stop", "sign_cancel"] as const;

export const ENCLAVE_BOOT_FORMAT = "elysia-aid.enclave-boot";

export const EnclaveBootInfo = z.strictObject({
  format: z.literal(ENCLAVE_BOOT_FORMAT),
  version: z.literal(1),
  /** 이번 부팅 ID(16바이트 hex). 재부팅하면 바뀐다 */
  boot_id: z.string().regex(/^[0-9a-f]{32}$/),
  /** E1 골격은 서명하지 않는다(E2에서 바뀐다) */
  signing: z.literal("disabled"),
  /** 봉인 공개키(ECDH P-256). 증명 문서 public_key는 이 키의 SEC1 비압축 값이다 */
  seal_public_key: EnclavePublicJwk,
  /** 서명 공개키(ECDSA P-256, 사용량 영수증용). E1에서는 증명 문서에 묶지 않는다(E4에서 정한다) */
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
  /** 서명·봉인 요청(E2 전까지 거부) */
  "signing_disabled",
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
export const EnclaveErrorResponse = z.strictObject({
  v: z.literal(ENCLAVE_WIRE_VERSION),
  /** 요청 ID를 읽지 못했으면 null */
  id: EnclaveRequestId.nullable(),
  ok: z.literal(false),
  code: EnclaveErrorCode,
  detail: z.string().max(200),
});
export const EnclaveResponse = z.union([EnclavePingResponse, EnclaveBootInfoResponse, EnclaveAttestResponse, EnclaveErrorResponse]);
export type EnclaveResponse = z.infer<typeof EnclaveResponse>;

/** 증명 문서 public_key에 넣는 봉인 공개키 바이트: SEC1 비압축(0x04 || x || y, 65바이트) */
export function sealKeySec1(jwk: EnclavePublicJwk): Uint8Array {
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
