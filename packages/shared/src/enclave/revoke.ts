import { z } from "zod";

/**
 * 위임 철회 메시지와 enclave 확인 응답 형식(이슈 #154, 사용자 결정 2026-12-08 1-A·2, 규칙 12).
 *
 * - 금고는 실행마다 32바이트 revoke_secret을 만들어 위임장과 한 봉인 묶음에 넣는다. 철회 요청은
 *   mac = HMAC-SHA256(revoke_secret, revokeMacMessage(run_id, serial, nonce))로 인증한다(BAS·호스트는 비밀을 모르므로 꾸밀 수 없다).
 * - nonce는 금고가 철회마다 새로 고르는 32바이트이고, enclave는 이 부팅에서 받은 nonce를 다시 받지 않는다.
 * - 확인 응답(ack)은 enclave 이번 부팅의 서명 키(boot_info sign_public_key, ECDSA P-256 SHA-256)로 canonicalJson(ack)에 서명한다.
 *   금고는 이 응답을 받아야 철회됨으로 본다. 철회 뒤 enclave는 그 실행에 아무것도 서명하지 않는다(청산만 허용 모드 없음).
 * 이 폴더는 enclave 이미지의 wire 형식이라 shared 바깥 모듈(사용량 영수증 형식 등)을 가져오지 않는다. 영수증은 모양만 본다.
 */

export const REVOKE_ACK_FORMAT = "elysia-aid.enclave-revoke-ack";
const MAC_DOMAIN = "elysia-aid.enclave-revoke v1";

const hex = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`), `${bytes} bytes lowercase hex`);
/** run_id: 출력 가능한 ASCII(공백·줄바꿈 없음). MAC 입력을 줄 단위로 나누므로 줄바꿈을 받지 않는다 */
const RunId = z.string().regex(/^[\x21-\x7e]{1,80}$/, "run id");
/** 위임장 serial(arb-mandate: 안전한 정수)과 같은 범위. 좁으면 그보다 큰 serial의 실행을 메시지로 철회할 수 없다 */
const Serial = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const EnclaveRevokeRequest = z.strictObject({
  run_id: RunId,
  /** 철회할 위임장의 일련번호(enclave의 지금 위임장 일련번호와 같아야 한다) */
  serial: Serial,
  nonce: hex(32),
  mac: hex(32),
});
export type EnclaveRevokeRequest = z.infer<typeof EnclaveRevokeRequest>;

/** HMAC 입력 문자열(UTF-8로 인코딩해 쓴다) */
export function revokeMacMessage(runId: string, serial: number, nonce: string): string {
  return `${MAC_DOMAIN}\n${runId}\n${serial}\n${nonce}`;
}

export const EnclaveRevokeAckBody = z.strictObject({
  format: z.literal(REVOKE_ACK_FORMAT),
  version: z.literal(1),
  boot_id: z.string().regex(/^[0-9a-f]{32}$/),
  run_id: RunId,
  serial: Serial,
  /** 이 응답을 부른 요청의 nonce(금고가 자기 요청의 응답인지 확인한다) */
  nonce: hex(32),
  /** 철회한 enclave 시각(검증한 오라클 서명 시각 중 최신, 유닉스 초) */
  revoked_at_s: z.number().int().nonnegative(),
  /** 철회한 순간의 사용량 영수증 본문(elysia-aid.arb-usage-receipt). 응답 서명이 함께 덮는다 */
  receipt: z.looseObject({ format: z.literal("elysia-aid.arb-usage-receipt"), run_id: RunId, serial: Serial }),
});
export type EnclaveRevokeAckBody = z.infer<typeof EnclaveRevokeAckBody>;

export const EnclaveRevokeAck = z.strictObject({
  ack: EnclaveRevokeAckBody,
  /** ECDSA P-256 SHA-256 raw(r‖s) 서명 hex */
  signature: hex(64),
});
export type EnclaveRevokeAck = z.infer<typeof EnclaveRevokeAck>;
