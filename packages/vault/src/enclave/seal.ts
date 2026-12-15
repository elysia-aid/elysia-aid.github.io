import {
  ArbMandate,
  CexTradeKey,
  PYTH_UPDATE_MAX_BYTES,
  type ArbMandateInput,
  BUNDLE_FORMAT,
  SEAL_FORMAT,
  type Sealed,
  SealedBundle,
  type SealedBundleInput,
  isCexProbeVenue,
  sealForEnclave,
} from "@elysia-aid/shared";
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
 * - 거래 전용 키: DEX는 금고가 만든 키, CEX는 사용자가 넣은 키(CexTradeKey). 두 다리는 서로 다른 키여야 한다.
 * - CEX 키(Bybit·Bybit 테스트넷·MEXC 다리)는 이 금고가 방금 만든 D39 탐침 판정(plan/cex-keys.ts, 같은 키·같은 거래소·10분 안·통과)이 있어야만 봉인한다.
 * - real 위임장은 빌드 고정 실행 스위치(liveSwitch, 앱은 PLAN_LIVE_SWITCH)가 켜져 있고 모든 다리가 탐침을 통과한 CEX 다리일 때만 봉인한다.
 *   그 밖의 real 다리(계정형·온체인 DEX)는 여기서 열지 않는다. test 위임장의 가상 거래소·DEX 다리는 예전과 같다.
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
  /** real 위임장인데 실행 스위치가 꺼져 있거나 CEX가 아닌 다리가 있다(그 다리의 실제 봉인 경로는 아직 없다) */
  | "mode_not_allowed"
  /** CEX 키 다리에 이 키로 방금 통과한 탐침 판정(D39)이 없다 */
  | "probe_required"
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
  /** params.legs 순서의 거래 전용 키: 금고가 만든 32바이트 hex, CEX 다리는 사용자가 넣은 CexTradeKey */
  trade_keys: [string | CexTradeKey, string | CexTradeKey];
  /**
   * 위임장 검사 입력. **금고 봉투 기록에서만 만든다**(E5 전제 조건): 서버·BAS가 준 값을 그대로 넣지 않는다.
   * last_receipt는 증명에 묶인 서명 키로 검증한 영수증만, previous_exit_allowance는 금고 기록에서 만든다(규칙 1 예외 1).
   * 이 함수는 형식만 검사하고 값의 출처는 확인하지 않는다.
   */
  check: SealedBundleInput["check"];
  /** Phoenix 다리의 수수료 SOL 반환 비밀이 필요하면 true(금고가 새로 만든다) */
  fee_return?: boolean;
  /** params.legs 순서의 CEX 키 탐침 판정(plan/cex-keys.ts runCexProbe가 만든 것만 인정). CEX가 아닌 다리는 null */
  probes?: readonly [ProbeVerdictLike | null, ProbeVerdictLike | null];
  /** 빌드 고정 실행 스위치(plan/live-switch.ts PLAN_LIVE_SWITCH). real 위임장은 true일 때만 */
  liveSwitch?: boolean;
}

/** 봉인 관문이 보는 탐침 판정 모양(plan/cex-keys.ts VaultCexVerdict) */
export interface ProbeVerdictLike {
  venue: string;
  ok: boolean;
  key_id: string;
  checked_at_ms: number;
}

/** 탐침 판정을 봉인에 쓸 수 있는 시간(10분). 넘으면 다시 탐침한다 */
export const PROBE_VERDICT_MAX_AGE_MS = 10 * 60_000;

const verifiedVerdicts = new WeakSet<object>();

/** 이 금고의 탐침 판정기(plan/cex-keys.ts)만 부른다: 판정을 봉인에 쓸 수 있다고 표시한다 */
export function markProbeVerdict<T extends ProbeVerdictLike>(v: T): T {
  Object.freeze(v);
  verifiedVerdicts.add(v);
  return v;
}

export function isMarkedProbeVerdict(v: unknown): v is ProbeVerdictLike {
  return typeof v === "object" && v !== null && verifiedVerdicts.has(v);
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

/** CEX 키 요약값의 구분 머리(hex 키 요약과 섞이지 않게) */
const CEX_KEY_ID_INFO = "elysia-aid/vault/cex-trade-key-id/v1\n";

/**
 * 실행 기록(ledger)·계획 기록에 남기는 거래 키 요약값(SHA-256 hex). 키 자체는 남기지 않는다.
 * CEX 키는 API 키 이름(api_key)으로 만든다: 같은 거래소 키를 두 실행에 봉인하면(시크릿을 다시 받아도) 같은 값이 되어 runsSharingKeys가 잡는다
 */
export async function tradeKeyId(k: string | CexTradeKey): Promise<string> {
  if (typeof k === "string") return keyId(k);
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(CEX_KEY_ID_INFO + k.api_key))));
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
  const legs = mandate.data.params.legs;
  // real 위임장: 빌드 고정 실행 스위치 + 모든 다리가 사용자가 넣은 CEX 키 다리(탐침은 아래에서 다리마다 본다).
  // 계정형·온체인 DEX의 real 봉인 경로는 아직 없다(막는 쪽 기본값, 규칙 12)
  if (mandate.data.mode !== "test") {
    if (input.liveSwitch !== true) throw new VaultSealError("mode_not_allowed", "real-mode mandates are sealed only when the build live switch is on");
    if (!legs.every((l) => isCexProbeVenue(l.venue))) throw new VaultSealError("mode_not_allowed", "real-mode mandates are sealed only for CEX legs whose keys passed the probe");
  }
  const runId = mandate.data.run_id;
  const serial = mandate.data.serial;
  if (runBlocked(ledger, runId)) throw new VaultSealError("run_blocked", "this run was revoked or invalidated");
  const prev = runRecord(ledger, runId);
  const maxSerial = prev ? Math.max(0, ...prev.seals.map((s) => s.serial)) : 0;
  if (serial <= maxSerial) throw new VaultSealError("serial_not_increasing", `serial ${serial} must be above ${maxSerial}`);
  if (prev && prev.seals.length >= MAX_SEALS_PER_RUN) throw new VaultSealError("ledger_full", `this run already has ${MAX_SEALS_PER_RUN} seal records`);
  // 다리와 키 종류가 맞아야 한다: CEX 다리는 CexTradeKey, 그 밖은 금고가 만든 32바이트 hex
  for (let i = 0; i < 2; i++) {
    const k = input.trade_keys[i]!;
    const cexLeg = isCexProbeVenue(legs[i]!.venue);
    const ok = cexLeg ? typeof k !== "string" && CexTradeKey.safeParse(k).success : typeof k === "string" && /^[0-9a-f]{64}$/.test(k);
    if (!ok) throw new VaultSealError("bundle_invalid", `trade_keys.${i}`);
  }
  const trade_key_ids: [string, string] = [await tradeKeyId(input.trade_keys[0]), await tradeKeyId(input.trade_keys[1])];
  if (trade_key_ids[0] === trade_key_ids[1]) throw new VaultSealError("bundle_invalid", "each leg needs its own trade key");
  // CEX 키 다리: 이 금고가 방금(10분 안) 같은 키·같은 거래소로 통과시킨 탐침 판정이 있어야 한다(D39, 규칙 1 예외 1 "CEX")
  for (let i = 0; i < 2; i++) {
    if (!isCexProbeVenue(legs[i]!.venue)) continue;
    const v = input.probes?.[i] ?? null;
    const fresh = v !== null && nowMs >= v.checked_at_ms && nowMs - v.checked_at_ms <= PROBE_VERDICT_MAX_AGE_MS;
    if (!isMarkedProbeVerdict(v) || !v.ok || v.venue !== legs[i]!.venue || v.key_id !== trade_key_ids[i] || !fresh) {
      throw new VaultSealError("probe_required", `leg ${i}: the CEX key needs a passing permission probe (D39) just before sealing`);
    }
  }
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
