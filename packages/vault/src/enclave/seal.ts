import { ArbMandate, PYTH_UPDATE_MAX_BYTES, type ArbMandateInput, BUNDLE_FORMAT, SEAL_FORMAT, type Sealed, SealedBundle, type SealedBundleInput, sealForEnclave } from "@elysia-aid/shared";
import { ENCLAVE_MAX_REQUEST_BYTES, bytesToHex } from "@elysia-aid/shared/enclave";
import { randomBytes } from "../b64.js";
import { isVerifiedSealTarget, type SealTarget, sealTargetFresh } from "./attest.js";
import { MAX_SEALS_PER_RUN, type RunLedger, runBlocked, runRecord, runsSharingKeys, withSeal } from "./ledger.js";

/**
 * 거래 전용 키 + 위임장을 한 묶음으로 enclave에 봉인한다(이슈 #156 할 일 4, 규칙 1 예외 1·규칙 2·규칙 3).
 *
 * - 대상은 증명 관문(attest.ts `verifyEnclaveForSeal`)을 통과한 SealTarget만, 검증 뒤 5분 안에만 쓴다.
 * - 위임장만 따로 봉인하지 않는다: 묶음 형식(shared `SealedBundle`)이 거래 전용 키 두 개와 위임장을 함께 요구한다.
 *   위임장은 화면(E5)이 `params`에서 직접 만든 값을 받는다(규칙 3). 이 함수는 형식 검사만 하고 서버 문자열을 받지 않는다.
 * - 거래 전용 키: DEX는 금고가 만든 키, CEX는 사용자가 넣은 키(실제 키 생성·등록 연결은 E6·E8). 두 다리는 서로 다른 키여야 한다.
 * - revoke_secret은 **언제나** 새로 만들어 넣는다(E2 결정 1-A, 규칙 12 "언제든 철회"). 돌려준 기록(ledger)에 넣어 금고 봉투에만 둔다.
 * - 같은 실행은 일련번호가 커지는 새 위임장으로만 다시 봉인한다(재봉인 = 새 승인). 철회했거나 같은 키 실행의 철회로 무효가 된 실행은 봉인하지 않는다.
 * - 크기: 진짜 enclave 요청 상한(1 MiB) 안에 open 요청(봉인 + 오라클 가격 몫)이 들어가는지 봉인 전에 확인한다(E2 리뷰 넘김 조건 4).
 */

/** open 요청에 함께 실리는 오라클 가격 몫: Pyth 갱신 hex(상한 64 KiB → 128 KiB 글자) + 테스트 오라클 서명·JSON 여유 */
export const OPEN_ORACLE_RESERVE_BYTES = PYTH_UPDATE_MAX_BYTES * 2 + 8 * 1024;
/** open 요청의 요청 ID 상한(wire EnclaveRequestId 64자) */
const MAX_REQUEST_ID = "x".repeat(64);

export type VaultSealFailure =
  /** 증명 관문을 통과하지 않은 대상 */
  | "target_unverified"
  /** 검증한 지 5분이 지난 대상(새로 증명받는다) */
  | "target_stale"
  /** 철회했거나 같은 키 실행의 철회로 무효가 된 실행 */
  | "run_blocked"
  /** 일련번호가 이 실행에서 봉인한 가장 큰 일련번호보다 크지 않다 */
  | "serial_not_increasing"
  /** 같은 거래 키가 아직 살아 있는 다른 실행에 봉인돼 있다(먼저 그 실행을 철회한다) */
  | "trade_key_in_other_run"
  /** 이 실행의 봉인 기록이 상한(256)에 찼다 */
  | "ledger_full"
  /** test 모드가 아닌 위임장(키 권한 탐침·생체 인증 증표 연결 전, E6·E8) */
  | "mode_not_allowed"
  /** 묶음 형식 오류(위임장·키·검사 입력) */
  | "bundle_invalid"
  /** open 요청이 enclave 요청 상한(1 MiB)을 넘는다 */
  | "bundle_too_large";

export class VaultSealError extends Error {
  constructor(
    readonly code: VaultSealFailure,
    message: string,
  ) {
    super(`seal: ${message}`);
    this.name = "VaultSealError";
  }
}

export interface SealRunInput {
  /** 금고가 params에서 직접 만든 위임장(규칙 3) */
  mandate: ArbMandateInput;
  /** params.legs 순서의 거래 전용 키(32바이트 hex) */
  trade_keys: [string, string];
  /**
   * 위임장 검사 입력. **금고 봉투 기록에서만 만든다**(E5 전제 조건): 서버·BAS가 준 값을 그대로 넣지 않는다.
   * last_receipt는 증명에 묶인 서명 키로 검증한 영수증만, previous_exit_allowance는 금고 기록에서 만든다(규칙 1 예외 1).
   * 이 함수는 형식만 검사하고 값의 출처는 확인하지 않는다.
   */
  check: SealedBundleInput["check"];
  /** Phoenix 다리의 수수료 SOL 반환 비밀이 필요하면 true(금고가 새로 만든다) */
  fee_return?: boolean;
}

export interface SealedRun {
  /** BAS를 거쳐 enclave open 요청의 sealed로 보낸다 */
  sealed: Sealed;
  run_id: string;
  serial: number;
  boot_id: string;
  /** 봉인 기록을 더한 새 실행 기록(철회 비밀 포함: 금고 봉투에만 저장) */
  ledger: RunLedger;
  /** fee_return을 요청했을 때의 반환 요청 비밀(금고 봉투에만 저장) */
  fee_return_secret: string | null;
  /** open 요청 크기(오라클 몫 제외) */
  open_request_bytes: number;
}

const enc = new TextEncoder();

async function keyId(hex: string): Promise<string> {
  const b = new Uint8Array(hex.length / 2);
  for (let i = 0; i < b.length; i++) b[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  try {
    return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", b)));
  } finally {
    b.fill(0);
  }
}

/** 봉인한 open 요청 본문 크기(바이트). 암호문 길이 = 평문 + GCM 태그 16바이트, hex로 두 배 */
function openRequestBytes(plainBytes: number, bootId: string): number {
  const sealedShape: Sealed = {
    format: SEAL_FORMAT,
    version: 1,
    boot_id: bootId,
    epk: { kty: "EC", crv: "P-256", x: "A".repeat(43), y: "A".repeat(43) },
    iv: "0".repeat(24),
    ct: "0".repeat(2 * (plainBytes + 16)),
  };
  return enc.encode(JSON.stringify({ v: 1, id: MAX_REQUEST_ID, type: "open", sealed: sealedShape, oracle: null })).length;
}

export async function sealRunBundle(target: SealTarget, input: SealRunInput, ledger: RunLedger, nowMs: number): Promise<SealedRun> {
  if (!isVerifiedSealTarget(target)) throw new VaultSealError("target_unverified", "the enclave was not verified by the vault attestation gate");
  if (!sealTargetFresh(target, nowMs)) throw new VaultSealError("target_stale", "attestation is older than 5 minutes; attest again");

  const mandate = ArbMandate.safeParse(input.mandate);
  if (!mandate.success) throw new VaultSealError("bundle_invalid", `mandate: ${mandate.error.issues[0]?.path.join(".") ?? ""}`);
  // 키 권한 탐침(D39, 출금·이체 권한 없음)과 생체 인증 증표는 아직 이 함수에 연결되지 않았다(E6·E8).
  // 그 연결 전에는 test 모드 위임장만 봉인한다(리뷰 반영: 막는 쪽 기본값, 규칙 12).
  if (mandate.data.mode !== "test") throw new VaultSealError("mode_not_allowed", "only test-mode mandates are sealed until the key-permission probe and biometric proof are wired in (E6/E8)");
  const runId = mandate.data.run_id;
  const serial = mandate.data.serial;
  if (runBlocked(ledger, runId)) throw new VaultSealError("run_blocked", "this run was revoked or invalidated");
  const prev = runRecord(ledger, runId);
  const maxSerial = prev ? Math.max(0, ...prev.seals.map((s) => s.serial)) : 0;
  if (serial <= maxSerial) throw new VaultSealError("serial_not_increasing", `serial ${serial} must be above ${maxSerial}`);
  if (prev && prev.seals.length >= MAX_SEALS_PER_RUN) throw new VaultSealError("ledger_full", `this run already has ${MAX_SEALS_PER_RUN} seal records`);
  if (input.trade_keys[0] === input.trade_keys[1]) throw new VaultSealError("bundle_invalid", "each leg needs its own trade key");
  if (!input.trade_keys.every((k) => /^[0-9a-f]{64}$/.test(k))) throw new VaultSealError("bundle_invalid", "trade_keys");
  const trade_key_ids: [string, string] = [await keyId(input.trade_keys[0]), await keyId(input.trade_keys[1])];
  const sharing = runsSharingKeys(ledger, runId, trade_key_ids);
  if (sharing.length > 0) throw new VaultSealError("trade_key_in_other_run", `a trade key is still sealed to another run (${sharing[0]}); revoke it first`);

  const revokeSecret = bytesToHex(randomBytes(32));
  let feeReturnSecret = input.fee_return ? bytesToHex(randomBytes(32)) : null;
  // 철회 비밀과 같으면 enclave가 열지 않는다(용도가 다른 비밀을 섞지 않음). 32바이트 난수라 사실상 없지만 막는 쪽으로
  while (feeReturnSecret !== null && feeReturnSecret === revokeSecret) feeReturnSecret = bytesToHex(randomBytes(32));

  const bundle = {
    format: BUNDLE_FORMAT,
    version: 1,
    mandate: input.mandate,
    trade_keys: input.trade_keys,
    revoke_secret: revokeSecret,
    ...(feeReturnSecret ? { fee_return_secret: feeReturnSecret } : {}),
    check: input.check,
  };
  const parsed = SealedBundle.safeParse(bundle);
  if (!parsed.success) {
    // 오류 설명에 값(키·비밀)을 넣지 않는다: 경로와 규칙 이름만
    throw new VaultSealError("bundle_invalid", parsed.error.issues.map((i) => i.path.join(".")).join(", ").slice(0, 200));
  }
  // enclave가 여는 것과 같은 값(형식 검사를 통과한 원본)을 봉인한다
  const plain = enc.encode(JSON.stringify(bundle));
  const size = openRequestBytes(plain.length, target.boot_id);
  if (size + OPEN_ORACLE_RESERVE_BYTES > ENCLAVE_MAX_REQUEST_BYTES) {
    plain.fill(0);
    throw new VaultSealError("bundle_too_large", `open request would be ${size} bytes plus the oracle reserve (limit ${ENCLAVE_MAX_REQUEST_BYTES})`);
  }
  let sealed: Sealed;
  try {
    sealed = await sealForEnclave(target.seal_public_key, target.boot_id, plain);
  } finally {
    plain.fill(0);
  }
  return {
    sealed,
    run_id: runId,
    serial,
    boot_id: target.boot_id,
    ledger: withSeal(ledger, runId, { serial, boot_id: target.boot_id, revoke_secret: revokeSecret, trade_key_ids, sealed_at_ms: Math.floor(nowMs) }),
    fee_return_secret: feeReturnSecret,
    open_request_bytes: size,
  };
}
