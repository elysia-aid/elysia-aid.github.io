import {
  ATTESTATION_MAX_SKEW_MS,
  EnclaveAttestResponse,
  EnclaveBootInfoResponse,
  type EnclaveAttestationFailure,
  type EnclavePublicJwk,
  base64ToBytes,
  bytesToHex,
  canSealTo,
  hexToBytes,
  verifyEnclaveAttestation,
} from "@elysia-aid/shared/enclave";
import { randomBytes } from "../b64.js";
import { type AllowlistState, allowlistState, overrideModeAllowed } from "./allowlist-approval.js";

/**
 * 금고의 enclave 증명 관문(이슈 #156 할 일 2·3·5, 규칙 1 예외 1). 봉인(seal.ts)은 이 관문을 통과한 대상(SealTarget)에만 한다.
 *
 * 순서:
 * 1. `createAttestChallenge`: 봉인 직전에 32바이트 nonce를 새로 만든다. 이 nonce로 attest 요청을 보낸다(BAS·중계가 전달).
 * 2. `verifyEnclaveForSeal`: boot_info·attest 응답을 받아
 *    - challenge는 **한 번만** 쓴다(성공·실패 모두 쓴 것으로 표시, 같은 nonce 재사용 거부). 만든 지 5분이 지나면 거부.
 *    - 허용 목록 승인 상태(allowlist-approval.ts)가 ready가 아니면 거부(재승인 필요·되돌리기·형식 오류).
 *    - 증명 문서: COSE 서명·AWS Nitro 루트까지의 사슬·인증서 유효 기간·timestamp(±5분)·nonce·public_key·user_data(shared).
 *    - PCR0/1/2는 `canSealTo`(허용 목록 형식·재승인·정확 일치) **하나로만** 받는다. 디버그 판정은 쓰지 않는다(0 PCR은 목록 형식이 거부).
 * 3. 통과하면 얼린 SealTarget을 돌려준다. 이 모듈이 만든 대상만 봉인·철회 확인에 쓸 수 있다(WeakSet으로 확인).
 *    SealTarget의 서명 공개키는 증명에 묶인 키다(철회 확인 응답은 이 키로만 검증한다).
 */

/** challenge 유효 시간: 만든 뒤 이 안에 검증까지 끝낸다 */
export const ATTEST_CHALLENGE_TTL_MS = 5 * 60 * 1000;

export interface AttestChallenge {
  readonly nonce: string;
  readonly createdAtMs: number;
  /** enclave에 보낼 attest 요청 본문(그대로 전달) */
  readonly request: { readonly v: 1; readonly id: string; readonly type: "attest"; readonly nonce: string };
}

const issued = new WeakMap<AttestChallenge, { used: boolean }>();
/** 이 페이지에서 쓴 nonce(만든 순간 등록). 같은 nonce의 다른 challenge가 나와도 받지 않는다 */
const usedNonces = new Set<string>();

export function createAttestChallenge(nowMs: number = Date.now()): AttestChallenge {
  const nonce = bytesToHex(randomBytes(32));
  if (usedNonces.has(nonce)) throw new Error("nonce collision");
  usedNonces.add(nonce);
  const c: AttestChallenge = Object.freeze({
    nonce,
    createdAtMs: nowMs,
    request: Object.freeze({ v: 1 as const, id: `attest-${nonce.slice(0, 16)}`, type: "attest" as const, nonce }),
  });
  issued.set(c, { used: false });
  return c;
}

/** 증명을 통과한 봉인 대상(이번 부팅 enclave) */
export interface SealTarget {
  readonly boot_id: string;
  readonly seal_public_key: EnclavePublicJwk;
  /** 증명에 묶인 서명 공개키(영수증·철회 확인 응답) */
  readonly sign_public_key: EnclavePublicJwk;
  readonly pcrs: { readonly pcr0: string; readonly pcr1: string; readonly pcr2: string };
  /** 승인한 허용 목록 버전 */
  readonly allowlist_version: number;
  readonly attestation_timestamp_ms: number;
  readonly verified_at_ms: number;
}

const verifiedTargets = new WeakSet<SealTarget>();

/** 이 모듈의 관문을 통과해 만들어진 대상인지(같은 모양의 객체를 손으로 만들어도 false) */
export function isVerifiedSealTarget(t: unknown): t is SealTarget {
  return typeof t === "object" && t !== null && verifiedTargets.has(t as SealTarget);
}

export type VaultAttestFailure =
  | EnclaveAttestationFailure
  /** 이 모듈이 만들지 않은 challenge */
  | "challenge_unknown"
  /** 이미 쓴 challenge(nonce 재사용) */
  | "nonce_reused"
  /** challenge를 만든 지 5분이 지났다 */
  | "challenge_expired"
  /** boot_info·attest 응답 모양이 틀리거나 오류 응답 */
  | "response_invalid"
  /** 허용 목록: 형식 오류, 되돌리기, 재승인 필요 */
  | "allowlist_invalid"
  | "allowlist_downgrade"
  /** 저장된 승인 기록을 읽을 수 없다(사람이 명시적으로 초기화하기 전에는 막는다) */
  | "allowlist_record_invalid"
  /** 금고 빌드에서 내장 목록이 아닌 허용 목록을 넘겼다 */
  | "allowlist_not_built_in"
  | "allowlist_approval_required"
  /** PCR0/1/2가 승인한 허용 목록의 어떤 항목과도 정확히 같지 않다 */
  | "pcr_not_allowed";

export type SealTargetResult = { ok: true; target: SealTarget } | { ok: false; code: VaultAttestFailure; detail: string };

export interface VerifyContext {
  /**
   * 허용 목록. 넘기지 않으면 금고에 내장한 목록을 쓴다. **시험 모드에서만** 다른 목록을 받는다:
   * 금고 빌드에서 내장 목록이 아닌 목록을 넘기면 allowlist_not_built_in으로 거부한다(E3 운영 조건 4).
   */
  allowlist?: unknown;
  /** 금고 봉투에 저장한 허용 목록 승인 기록(없으면 null) */
  approval: unknown;
  nowMs: number;
  /** **시험 전용**: 믿는 루트 인증서. 금고 화면 코드는 넘기지 않는다(고정 AWS Nitro 루트를 쓴다) */
  testTrustRoot?: Uint8Array;
}

const fail = (code: VaultAttestFailure, detail: string): SealTargetResult => ({ ok: false, code, detail });

const REFUSED = {
  list_invalid: "allowlist_invalid",
  downgrade: "allowlist_downgrade",
  record_invalid: "allowlist_record_invalid",
  not_built_in: "allowlist_not_built_in",
} as const satisfies Record<Extract<AllowlistState, { state: "refused" }>["reason"], VaultAttestFailure>;

export async function verifyEnclaveForSeal(challenge: AttestChallenge, responses: { boot_info: unknown; attest: unknown }, ctx: VerifyContext): Promise<SealTargetResult> {
  const slot = issued.get(challenge);
  if (!slot) return fail("challenge_unknown", "challenge was not created by this vault");
  if (slot.used) return fail("nonce_reused", "this attestation challenge was already used");
  slot.used = true;
  if (!Number.isFinite(ctx.nowMs) || ctx.nowMs < challenge.createdAtMs || ctx.nowMs - challenge.createdAtMs > ATTEST_CHALLENGE_TTL_MS) {
    return fail("challenge_expired", "attestation challenge is older than 5 minutes");
  }

  // 믿는 루트 바꾸기는 시험 실행(vitest MODE=test)과 로컬 리허설 개발 서버(MODE=rehearsal)에서만. 금고 빌드(production·development)에서는 넘기면 거부한다(리뷰 반영)
  if (ctx.testTrustRoot !== undefined && !overrideModeAllowed(import.meta.env.MODE)) return fail("response_invalid", "testTrustRoot is only accepted in tests");

  const st = allowlistState(ctx.allowlist, ctx.approval);
  if (st.state === "refused") return fail(REFUSED[st.reason], st.detail);
  if (st.state === "approval_required") return fail("allowlist_approval_required", `allowlist ${st.reason}`);

  const info = EnclaveBootInfoResponse.safeParse(responses.boot_info);
  const att = EnclaveAttestResponse.safeParse(responses.attest);
  if (!info.success || !att.success) return fail("response_invalid", "boot_info or attest response is malformed");
  let document: Uint8Array;
  try {
    document = base64ToBytes(att.data.document);
  } catch {
    return fail("response_invalid", "attestation document is not base64");
  }

  const res = await verifyEnclaveAttestation(
    { document, boot: info.data.boot, attestBootId: att.data.boot_id, nonce: hexToBytes(challenge.nonce) },
    { nowMs: ctx.nowMs, ...(ctx.testTrustRoot ? { trustRoot: ctx.testTrustRoot } : {}) },
  );
  if (!res.ok) return res;
  const v = res.value;
  // 받는 기준은 허용 목록과의 정확한 일치 하나(형식·재승인 포함, E3 `canSealTo`)
  // 판단 목록은 위에서 정한 목록(금고 빌드에서는 내장 목록)뿐이다. 호출자가 준 원본을 다시 쓰지 않는다
  if (!canSealTo(st.list, { version: st.record.version, digest: st.record.digest }, v.pcrs)) {
    return fail("pcr_not_allowed", "PCR0/1/2 do not exactly match an entry of the approved allowlist");
  }
  const target: SealTarget = Object.freeze({
    boot_id: v.boot.boot_id,
    seal_public_key: Object.freeze({ ...v.boot.seal_public_key }),
    sign_public_key: Object.freeze({ ...v.boot.sign_public_key }),
    pcrs: Object.freeze({ ...v.pcrs }),
    allowlist_version: st.record.version,
    attestation_timestamp_ms: v.timestampMs,
    verified_at_ms: ctx.nowMs,
  });
  verifiedTargets.add(target);
  return { ok: true, target };
}

/** 봉인 대상이 아직 쓸 만한지(검증 뒤 5분 안) */
export function sealTargetFresh(t: SealTarget, nowMs: number): boolean {
  return isVerifiedSealTarget(t) && nowMs >= t.verified_at_ms && nowMs - t.verified_at_ms <= ATTESTATION_MAX_SKEW_MS;
}
