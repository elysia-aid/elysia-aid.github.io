import {
  ARB_MANDATE_FORMAT,
  ARB_MANDATE_VERSION,
  ArbMandate,
  ArbPlanStatus,
  PHOENIX_FEE_SOL_MAX_LAMPORTS,
  buildPhoenixFeeReturnMessage,
  bytesToBase64,
  checkArbMandate,
  compareDecimal,
  decimalToUnits,
  importPacificaSecret,
  isPhoenixVenue,
  serializeTransaction,
  signSolanaMessage,
  unitsToDecimal,
  verifySignedTransaction,
  type ArbExchangePosition,
  type ArbFeeSolReturnPrepareResponse,
  type PhoenixSendResponse,
  type ArbMandateFailure,
  type ArbMandateInput,
  type ArbMode,
  type ArbPlanEndChoice,
} from "@elysia-aid/shared";
import { EnclaveResponse, bytesToHex, feeReturnMacMessage } from "@elysia-aid/shared/enclave";
import { randomBytes } from "../b64.js";
import { emptyLedger, handleRevokeResponse, runRecord, sealRunBundle, startRevoke, tradeKeyId, VaultSealError, withRevokeRequested } from "../enclave/index.js";
import type { ArbPlanApi } from "./api.js";
import { cexKeyIssues, cexKeyOf, runCexProbe, verdictCodes, type CexKeyEntry, type VaultCexVerdict } from "./cex-keys.js";
import { rehearsalRealLegs } from "./rehearsal.js";
import { mainnetFeeSolAllowed, type FeeSolSender } from "./fee-sol.js";
import { legTradeKeys } from "./keys.js";
import { receiptForCheck, verifyUsageReceipt, type VerifiedReceipt } from "./receipt.js";
import { buildPlanScope, isCexKeyVenue, type PlanConnected } from "./scope.js";
import {
  grantsOf,
  openPlanSecrets,
  planActive,
  planBusy,
  planMayBeOpen,
  planNeverSent,
  runRegistry,
  runsUsingKeyIds,
  withRun,
  type PlanBook,
  sealPlanSecrets,
  stateReceipt,
  type PlanBinding,
  type PlanSecrets,
  type PlanState,
  type PlanStore,
} from "./state.js";
import type { SealTargetSource } from "./target.js";

/**
 * 자동 아비트리지 계획의 금고 흐름(이슈 #131). 화면(ui/plan-*.ts)은 이 함수들만 부른다.
 *
 * 공통 원칙
 * - **생체 인증이 먼저다.** 승인·재봉인·철회·종료·수수료 반환 모두 unlock(패스키 PRF)을 맨 앞에서 부른다. 취소하면 예외가 나고
 *   그 뒤의 어떤 요청(증명·봉인 전달·Phantom·철회)도 나가지 않는다.
 * - 위임장은 금고가 초안에서 직접 만든 범위(buildPlanScope)로만 만든다(규칙 3). 서버·BAS 값은 영수증(enclave 서명 검증)만 쓴다.
 * - 봉인은 위임장 + 다리별 거래 전용 키 + 철회 비밀을 한 묶음으로(sealRunBundle), 증명 관문을 통과한 대상에만 한다(규칙 1 예외 1·규칙 2).
 * - 재봉인 = 새 일련번호의 탈출 전용 위임장(남은 진입 예산 0) + 생체 인증. 같은 실행의 검증된 영수증이 없으면 하지 않는다.
 * - 철회는 enclave가 증명에 묶인 키로 서명한 확인 응답을 받아야만 "철회됨"이다. 그 밖은 "철회 확인 안 됨"으로 남긴다.
 * - CEX 다리(Bybit·MEXC)의 키는 사용자가 승인 화면에 넣은 것을 쓰고(금고가 만들지 않음), 봉인·재봉인 직전마다(생체 인증 뒤) D39 탐침을
 *   다시 돌려 통과할 때만 봉인한다(plan/cex-keys.ts). 재봉인은 CEX 키를 바꾸지 않고 PlanSecrets의 키를 다시 탐침한다.
 */

export type PlanFlowCode =
  | "not_approvable"
  | "active_run"
  | "allowlist_approval_required"
  | "mandate_rejected"
  | "attest_failed"
  | "seal_failed"
  | "fee_sol_cancelled"
  | "fee_sol_failed"
  | "fee_sol_not_available"
  | "no_run"
  | "receipt_required"
  | "positions_required"
  | "not_rebooted"
  | "already_revoked"
  | "revoke_pending"
  | "expired"
  | "not_ended"
  | "review_stale"
  | "stale_state"
  | "not_open_failed"
  | "not_opened_unchecked"
  | "relay_failed"
  | "fee_sol_mismatch"
  | "fee_return_unavailable"
  | "fee_return_nothing"
  | "fee_return_failed"
  /** CEX 다리의 키·확인 체크가 없거나 형식이 틀렸다(생체 인증 전에 막는다) */
  | "cex_key_required"
  /** CEX 키 탐침(D39)이 통과하지 않았다: 출금·이체 권한, IP, 계정 모드, 결론 없음 등(봉인하지 않았다) */
  | "cex_probe_failed"
  /** 재봉인: MEXC 키의 출금·이체 없음·IP 묶음을 거래소 화면에서 다시 확인했다는 체크가 없다 */
  | "cex_confirm_required"
  /** 같은 CEX 키가 아직 열려 있을 수 있는 다른 실행에 봉인돼 있다(먼저 그 실행을 철회한다) */
  | "trade_key_in_other_run"
  /** 로컬 리허설 금고에 real 위임장이나 실제(테스트넷이 아닌) 거래소 다리가 왔다(PR #206 리뷰 7) */
  | "rehearsal_real_venue";

export class PlanFlowError extends Error {
  constructor(
    readonly code: PlanFlowCode,
    readonly detail = "",
    readonly reasons: readonly { code: ArbMandateFailure; detail: string }[] = [],
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "PlanFlowError";
  }
}

import type { PlanAllowlistGate } from "./allowlist-gate.js";
export type { PlanAllowlistGate };

export interface PlanDeps {
  api: ArbPlanApi;
  target: SealTargetSource;
  feeSol: FeeSolSender;
  /** 생체 인증으로 이 금고 패스키의 PRF 출력을 받는다. 취소·실패하면 예외 */
  unlock: () => Promise<BufferSource>;
  binding: PlanBinding;
  store: PlanStore;
  mode: ArbMode;
  /** 빌드 고정 실행 스위치(plan/live-switch.ts PLAN_LIVE_SWITCH). 없으면 꺼짐. 메인넷 수수료 SOL 마무리를 다시 확인할 때 쓴다 */
  liveSwitch?: boolean;
  /** 로컬 리허설 금고(plan/rehearsal.ts). true면 real 위임장·실제 거래소 다리를 받지 않는다(rehearsalRealLegs, PR #206 리뷰 7) */
  rehearsal?: boolean;
  connected: PlanConnected;
  now: () => number;
  allowlist?: PlanAllowlistGate;
  /**
   * 다리별 거래소 현재 포지션: 금고가 그 거래소에 직접 만든 조회(공개 주소 기준)의 결과만 넣는다. 서버·BAS가 준 값을 넣지 않는다.
   * 지금 금고 빌드에는 조회 경로가 없다(E6·E8). 없으면 재봉인을 하지 않는다
   */
  positions?: (legs: readonly { venue: string; market: string; side: "long" | "short" }[]) => Promise<[ArbExchangePosition, ArbExchangePosition]>;
  /** 철회를 다시 보내기 전 대기(시험에서 바꿔 넣는다). 없으면 setTimeout */
  sleep?: (ms: number) => Promise<void>;
}

/** 철회 진행 알림(화면의 "확인 중" 표시용): 몇 번째로 다시 보내는지, 보내기 전 기다리는 시간 */
export interface RevokeProgress {
  retry: number;
  wait_ms: number;
}

/** 승인 화면을 그린 뒤 승인까지 받아 주는 시간(초). 넘으면 화면을 다시 그려 새 기간을 보인다 */
export const REVIEW_MAX_AGE_S = 60;

/** 금고 밖으로 나간 적 없는 봉인 묶음의 실행(open_error 앞머리). 금고 자기 기록이라 열리지 않았음이 확실하다 */
export const NOT_SENT = "not_sent:";

const newRunId = () => `run_${bytesToHex(randomBytes(16))}`;
const nowSec = (ms: number) => Math.floor(ms / 1000);

/**
 * enclave open 응답을 실행 상태로. open_failed는 표시일 뿐 끝난 근거가 아니다(중계 오류·서명 없는 거부는 BAS가 꾸밀 수 있어
 * enclave에서는 열렸을 수 있다). 그래서 open_failed 실행도 탈출 만료 전에는 활성으로 보고 철회 버튼을 남긴다(state.ts planActive).
 */
async function finishOpen(state: PlanState, send: () => Promise<unknown>): Promise<PlanState> {
  let raw: unknown;
  try {
    raw = await send();
  } catch (e) {
    return { ...state, status: "open_failed", open_error: `relay: ${e instanceof Error ? e.message.slice(0, 160) : "failed"}` };
  }
  const r = EnclaveResponse.safeParse(raw);
  if (!r.success) return { ...state, status: "open_failed", open_error: "response_invalid" };
  if (r.data.ok && r.data.type === "open" && "result" in r.data && r.data.result.run_id === state.run_id && r.data.result.serial === state.mandate.serial) {
    return { ...state, status: "running", open_error: null };
  }
  const err = !r.data.ok ? (r.data.code === "refused" ? (r.data.rule ?? "refused") : r.data.code) : "response_invalid";
  return { ...state, status: "open_failed", open_error: err };
}

let localPlanChain: Promise<unknown> = Promise.resolve();

/**
 * 계획 기록의 읽기·확인·쓰기를 탭 사이에서 한 번에 하나씩 한다(#131 리뷰: 두 탭의 읽고-쓰기가 엇갈려 두 실행이 함께 열리거나
 * 철회 기록이 덮이지 않게). 브라우저의 Web Locks(같은 출처의 모든 탭)를 쓰고, 없으면 이 페이지 안에서만 줄 세운다.
 * 잠금 안에서는 기록 읽기·쓰기만 한다(생체 인증·네트워크를 기다리지 않는다).
 */
export async function withPlanLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
  if (locks?.request) return (await locks.request("elysia-aid.plan-book", () => fn())) as T;
  const run = localPlanChain.then(fn, fn);
  localPlanChain = run.catch(() => undefined);
  return run;
}

/** 화면 상태가 금고 기록의 같은 실행과 같은 판(재봉인·철회·종료·비밀)인지. 영수증 갱신은 판을 바꾸지 않는다 */
function sameVersion(a: PlanState, b: PlanState): boolean {
  const key = (s: PlanState) => JSON.stringify([s.mandate.serial, s.boot_id, s.secrets.iv, s.revoke, s.end_choice, s.status, s.grants.length, s.not_opened ?? null]);
  return key(a) === key(b);
}

function storedRun(b: PlanBook, runId: string): PlanState | null {
  return b.current?.run_id === runId ? b.current : (b.past.find((p) => p.run_id === runId) ?? null);
}

/**
 * 승인 중인 실행을 기록에 저장한다(잠금 안에서 다시 읽어 합치기, #131 리뷰).
 * - current가 이 실행이면 바꾼다. past에 있던 같은 실행은 뺀다.
 * - current가 다른 실행이고 살아 있을 수 있으면(다른 탭의 승인이 먼저 열렸다):
 *   - 아직 BAS에 넘기지 않은 저장(sent=false)이면 키를 잃지 않게 "넘기지 않음"(NOT_SENT)으로 past에 남기고 active_run으로 멈춘다.
 *     이 저장은 잠금 안에서 BAS 전달 전에 늘 있으므로 두 실행이 함께 넘어가지 않는다.
 *   - 이미 넘긴 뒤(sent=true, 잠금 때문에 일어나지 않아야 한다)면 실제 상태 그대로 past에 남긴다(활성이면 계속 막고, 화면이 철회를 보인다).
 * - current가 끝난 다른 실행이면 past로 옮긴다.
 */
async function saveOwnRun(d: Pick<PlanDeps, "store" | "now">, s: PlanState, sent: boolean, base: PlanState | null): Promise<PlanState> {
  return withPlanLock(async () => {
    const b = await d.store.load();
    const nowS = nowSec(d.now());
    const used = [...new Set([...b.used_run_ids, s.run_id])].slice(-10_000);
    // 이 실행이 이미 기록에 있고 그 사이 다른 탭이 판을 바꿨으면(철회·영수증 등) 그 기록 위에 열기 결과만 올린다(#131 리뷰: 철회 기록을 덮지 않게)
    const stored = storedRun(b, s.run_id);
    // 한 번 저장한 실행이 기록에서 사라졌으면(그 사이 금고 삭제·재등록) 다시 만들지 않고 멈춘다: 비밀을 열 금고가 없어 철회할 수 없는 실행을 BAS에 넘기지 않게(#131 리뷰 4회차)
    if (base && !stored) throw new PlanFlowError("stale_state");
    const other = b.current && b.current.run_id !== s.run_id ? b.current : null;
    if (stored && base && !sameVersion(stored, base)) {
      // 넘기기 전인데 다른 살아 있는 실행이 current면 일반 경로처럼 멈춘다(방어)
      if (!sent && other && planBusy(other, nowS)) throw new PlanFlowError("active_run");
      // 그 사이 "넘기지 않음"으로 정리된 실행(다른 탭의 새 승인·정리)은 넘기는 상태(opening 등)로 되살리지 않는다(#180 리뷰: 두 실행이 함께 넘어가지 않게).
      // 저장된 기록(fee_sol 포함)은 그대로 둔다 → 보낸 SOL은 반환 화면에서 돌려받는다
      if (planNeverSent(stored) && stored.status === "open_failed" && !planNeverSent(s)) throw new PlanFlowError("stale_state", "not_sent");
      // 다른 탭이 재봉인해 위임장 판이 바뀌었으면 예전 판의 열기 결과로 상태를 덮지 않는다
      const sameMandate = stored.mandate.serial === s.mandate.serial;
      const merged: PlanState = {
        ...stored,
        status: stored.revoke?.state === "confirmed" ? "revoked" : sameMandate ? s.status : stored.status,
        open_error: sameMandate ? s.open_error : stored.open_error,
        fee_sol: stored.fee_sol ?? s.fee_sol,
      };
      await d.store.save(withRun(b, merged));
      return merged;
    }
    const past = b.past.filter((p) => p.run_id !== s.run_id);
    if (other && planBusy(other, nowS)) {
      const kept: PlanState = sent ? s : { ...s, status: "open_failed", open_error: `${NOT_SENT}superseded` };
      await d.store.save({ v: 1, current: other, past: trimPast([...past, kept], nowS), used_run_ids: used });
      if (!sent) throw new PlanFlowError("active_run");
      return kept;
    }
    await d.store.save({ v: 1, current: s, past: trimPast([...past, ...(other ? [retireFeeSolWait(other)] : [])], nowS), used_run_ids: used });
    return s;
  });
}

/**
 * Phantom 수수료 SOL 서명을 기다리던 실행(unsent + sealed_pending)이 새 승인에 밀려 past로 갈 때 정리한다(#180 리뷰 3):
 * 보관한 봉인 묶음을 지우고 "넘기지 않음"으로 둔다. 금고가 보낸 이체가 없으므로 보낸 SOL로 남기지 않는다(fee_sol 없음).
 * 그 뒤 돌아온 Phantom 응답은 planFeeSolCheck가 stale_state로 거부한다
 */
function retireFeeSolWait(s: PlanState): PlanState {
  if (s.status !== "unsent" || !s.sealed_pending) return s;
  const { sealed_pending: _drop, ...rest } = s;
  // 보내는 중 표시가 남은 실행(보내다 탭이 닫혔다)은 진입 만료 뒤에만 여기 온다(그 전에는 planBusy). 이체가 나갔을 수 있으므로
  // 실행 키와 보낸 양을 남겨 반환 화면에서 돌려받게 한다
  if (s.fee_sol?.sending_at_ms !== undefined) return { ...rest, status: "open_failed", open_error: `${NOT_SENT}fee_sol_unknown`, fee_sol: feeWithoutRequest(s.fee_sol) };
  return { ...rest, status: "open_failed", open_error: `${NOT_SENT}fee_sol_abandoned`, fee_sol: null };
}

/** 지난 실행을 16개로 줄일 때 살아 있을 수 있는 실행(철회 비밀)은 빼지 않고, 끝난 것 중 오래된 것부터 뺀다(#131 리뷰) */
function trimPast(past: PlanState[], nowS: number): PlanState[] {
  const out = [...past];
  while (out.length > 16) {
    const i = out.findIndex((p) => !planMayBeOpen(p, nowS));
    if (i < 0) break;
    out.splice(i, 1);
  }
  return out.slice(-16);
}

/**
 * 승인을 그만둘 때 이 실행만 기록에서 뺀다(기록 전체를 승인 전 값으로 되돌리지 않는다, #131 리뷰).
 * 이 실행이 current면 승인 전 current(past로 옮겼던 것)를 되돌려 놓는다. kept가 있으면(키를 보관할 실행) past에 남긴다.
 */
async function dropOwnRun(d: Pick<PlanDeps, "store" | "now">, runId: string, prevCurrentId: string | null, kept: PlanState | null): Promise<void> {
  await withPlanLock(async () => {
    const b = await d.store.load();
    const mine = b.current?.run_id === runId;
    const prev = mine && prevCurrentId ? (b.past.find((p) => p.run_id === prevCurrentId) ?? null) : null;
    const past = b.past.filter((p) => p.run_id !== runId && p.run_id !== prev?.run_id);
    await d.store.save({ v: 1, current: mine ? prev : b.current, past: trimPast([...past, ...(kept ? [kept] : [])], nowSec(d.now())), used_run_ids: b.used_run_ids });
  });
}

/** 이 실행이 금고 기록에 화면과 같은 판으로 있는지. 오래된 화면 상태(다른 탭에서 철회·재봉인한 뒤)는 생체 인증 전에 막는다 */
async function assertKnownRun(d: Pick<PlanDeps, "store">, s: PlanState): Promise<void> {
  const stored = storedRun(await d.store.load(), s.run_id);
  if (!stored || !sameVersion(stored, s)) throw new PlanFlowError("stale_state");
}

/**
 * 실행 하나를 그 자리(current·past)에 저장한다(잠금 안에서). base(작업을 시작한 화면 상태)와 지금 기록이 같은 판일 때만 쓰고,
 * 다르면(그 사이 다른 탭이 철회·재봉인·종료했다) stale_state로 거부해 그 기록을 덮지 않는다. 영수증은 기록 쪽(더 새것일 수 있다)을 남긴다.
 */
async function saveRun(d: Pick<PlanDeps, "store">, base: PlanState, out: PlanState): Promise<void> {
  await withPlanLock(async () => {
    const b = await d.store.load();
    const stored = storedRun(b, base.run_id);
    if (!stored || !sameVersion(stored, base)) throw new PlanFlowError("stale_state");
    await d.store.save(withRun(b, { ...out, receipt: stored.boot_id === out.boot_id ? stored.receipt : out.receipt }));
  });
}

/** 철회 결과의 앞뒤: 없음 → 확인 중 → 확인 안 됨 → 확인됨 방향으로만 올린다 */
const revokeRank = (r: PlanState["revoke"]) => (r === null ? 0 : r.state === "checking" ? 1 : r.state === "unconfirmed" ? 2 : 3);

/**
 * 철회 결과는 잃지 않는다(#131 리뷰): 판이 같으면 그대로 저장하고, 그 사이 다른 탭이 판을 바꿨으면(종료·재봉인)
 * 그 기록 위에 철회 결과만 올린다(null → 확인 안 됨 → 확인됨 방향으로만). 그래야 철회를 시작한 실행이 다시 봉인되지 않고,
 * 서명기가 확인한 철회가 화면에서 사라지지 않는다. 이때 다른 탭이 새로 만든 비밀(ledger)은 덮지 않는다.
 */
async function saveRevoke(d: Pick<PlanDeps, "store">, base: PlanState, out: PlanState): Promise<PlanState> {
  return withPlanLock(async () => {
    const b = await d.store.load();
    const stored = storedRun(b, base.run_id);
    if (!stored) throw new PlanFlowError("stale_state");
    if (sameVersion(stored, base)) {
      const saved = { ...out, receipt: stored.boot_id === out.boot_id ? stored.receipt : out.receipt };
      await d.store.save(withRun(b, saved));
      return saved;
    }
    const revoke = revokeRank(out.revoke) > revokeRank(stored.revoke) ? out.revoke : stored.revoke;
    const merged: PlanState = { ...stored, revoke, status: revoke?.state === "confirmed" ? "revoked" : stored.status };
    await d.store.save(withRun(b, merged));
    return merged;
  });
}

function phoenixLegIndex(m: Pick<ArbMandate, "params">): 0 | 1 | null {
  const i = m.params.legs.findIndex((l) => isPhoenixVenue(l.venue));
  return i < 0 ? null : (i as 0 | 1);
}

async function sealOrThrow(f: () => Promise<Awaited<ReturnType<typeof sealRunBundle>>>) {
  try {
    return await f();
  } catch (e) {
    if (e instanceof VaultSealError) throw new PlanFlowError("seal_failed", e.code);
    throw e;
  }
}

// ── G4 계획 승인 ─────────────────────────────────────────────────────

/**
 * 계획 승인: 범위 검사 → **생체 인증** → (허용 목록 승인 저장) → 거래 전용 키 → 위임장 → 금고 쪽 위임장 검사 → 증명 → 봉인
 * → 수수료 SOL(Phantom 1회, Phoenix 다리) → 금고 기록 저장 → BAS에 봉인 묶음 전달.
 * accepted는 금고 화면의 공유 계정 수락 체크다(다른 출처의 값을 넣지 않는다).
 */
export async function approvePlan(
  raw: unknown,
  accepted: readonly [boolean, boolean],
  d: PlanDeps,
  /**
   * approveAllowlist: 화면에 보인 허용 목록(버전·요약값)과 사용자가 확인했다는 표시. 바뀐 목록이면 없거나 다르면 거부
   * onWallet: 메인넷 수수료 SOL을 Phantom으로 보내야 할 때(#180) 그 주소로 페이지를 옮긴다. 이때 approvePlan은 봉인 묶음을 금고에만
   *   보관하고(unsent) 돌아온다. BAS 전달은 돌아온 뒤 completePlanFeeSol이 한다
   */
  opts: {
    approveAllowlist?: { version: number; digest: string };
    reviewedAtS?: number;
    onWallet?: (url: string) => void;
    /** CEX 다리(scope.cexLegs)마다 사용자가 넣은 키와 확인 체크. 그 밖 다리는 null */
    cexKeys?: readonly [CexKeyEntry | null, CexKeyEntry | null];
    /** 화면에 보인(사용자가 키를 묶은) BAS 출구 IP */
    egressIps?: readonly string[];
    /** 봉인 직전 탐침 판정을 받는다(화면 표시용) */
    onProbe?: (i: 0 | 1, v: VaultCexVerdict) => void;
  } = {},
): Promise<PlanState> {
  // 화면에 보인 기간·만료 그대로 봉인한다(규칙 3): 화면을 그린 시각(reviewedAtS)을 위임장 발급 시각으로 쓴다.
  // 화면이 오래 열려 있었으면(60초 초과) 막고 다시 그리게 한다(보인 것보다 늦은 만료를 서명하지 않게)
  const reviewedAtS = opts.reviewedAtS ?? nowSec(d.now());
  if (Math.abs(nowSec(d.now()) - reviewedAtS) > REVIEW_MAX_AGE_S) throw new PlanFlowError("review_stale");
  // 전용 서브계정 표시는 키 입력 단계의 사용자 체크에서만 가져온다(MEXC는 체크가 필수이고 표시와 상관없이 전용, 사용자 결정 2026-12-14)
  const dedicated: [boolean, boolean] = [opts.cexKeys?.[0]?.dedicated === true, opts.cexKeys?.[1]?.dedicated === true];
  const review = buildPlanScope(raw, { mode: d.mode, nowS: reviewedAtS, connected: d.connected, accepted, dedicated });
  if (!review.approvable || !review.params || !review.draft) throw new PlanFlowError("not_approvable");
  // 로컬 리허설 금고: 테스트넷·가상 거래소 다리의 test 위임장만(키를 받거나 탐침하기 전, 생체 인증 전에 막는다)
  if (d.rehearsal === true) {
    const real = rehearsalRealLegs(d.mode, review.params.legs.map((l) => l.venue));
    if (real.length > 0) throw new PlanFlowError("rehearsal_real_venue", real.join(", "));
  }
  const book = await d.store.load();
  // 살아 있을 수 있는 실행(지난 실행 포함)이 있으면 새 예산을 받지 않는다: 금고 기록(철회 확인·탈출 만료)으로만 판단
  if (runRegistry(book, nowSec(d.now())).active.length > 0) throw new PlanFlowError("active_run");
  // 허용 목록이 바뀌었으면(운영 결정 1번) 화면에 보인 목록과 지금 목록이 같고 사용자가 확인했을 때만, 계획과 같은 생체 인증 1회로 승인한다
  const pendingList = d.allowlist?.pending() ?? null;
  const shown = opts.approveAllowlist;
  if (pendingList && (!shown || shown.version !== pendingList.list.version || shown.digest !== pendingList.digest)) {
    throw new PlanFlowError("allowlist_approval_required");
  }
  // CEX 다리: 사용자가 넣은 키·확인 체크(생체 인증 전에 막는다). 키 요약값으로 같은 키가 살아 있을 수 있는 다른 실행에 있는지 본다
  const cexKeys: [ReturnType<typeof cexKeyOf>, ReturnType<typeof cexKeyOf>] = [null, null];
  for (const i of review.cexLegs) {
    const venue = review.params.legs[i].venue;
    const entry = opts.cexKeys?.[i] ?? null;
    if (!isCexKeyVenue(venue) || cexKeyIssues(venue, entry).length > 0) throw new PlanFlowError("cex_key_required", `leg ${i}`);
    cexKeys[i] = cexKeyOf(entry!);
  }
  const cexIds = await Promise.all(cexKeys.map((k) => (k ? tradeKeyId(k) : null)));
  const usedCexIds = cexIds.filter((x): x is string => x !== null);
  if (new Set(usedCexIds).size !== usedCexIds.length) throw new PlanFlowError("cex_key_required", "same key on both legs");
  if (usedCexIds.length && runsUsingKeyIds(book, nowSec(d.now()), usedCexIds).length > 0) throw new PlanFlowError("trade_key_in_other_run");

  // 생체 인증. 취소하면 여기서 예외가 나고 아래의 어떤 요청도 나가지 않는다(허용 목록 승인 기록도 저장하지 않는다)
  const prf = await d.unlock();
  if (pendingList) {
    try {
      await d.allowlist!.approve(d.now(), shown!);
    } catch {
      throw new PlanFlowError("allowlist_approval_required");
    }
  }

  const venues = [review.params.legs[0].venue, review.params.legs[1].venue] as const;
  // CEX 키 탐침(D39): 생체 인증 뒤, 증명·봉인 전에 다시 돌린다. 하나라도 통과하지 않으면 봉인하지 않는다
  const probes: [VaultCexVerdict | null, VaultCexVerdict | null] = [null, null];
  for (const i of review.cexLegs) {
    const venue = venues[i];
    if (!isCexKeyVenue(venue)) throw new PlanFlowError("cex_key_required", `leg ${i}`);
    const entry = opts.cexKeys![i]!;
    const v = await runCexProbe(venue, cexKeys[i]!, { egressIps: opts.egressIps ?? [], screenConfirmed: entry.screenConfirmed }, d.api.probe?.bind(d.api), d.now());
    opts.onProbe?.(i, v);
    if (!v.ok) throw new PlanFlowError("cex_probe_failed", `${venue}: ${verdictCodes(v)}`);
    // 거래소 조회가 주 계정 키라고 답하면 계정 전체 위험 확인이 있어야 하고(D-ARB-14), 전용 서브계정 표시는 받지 않는다.
    // 서브계정인지 답하지 못했으면 전용 표시에 다시 확인 체크가 있어야 한다(PR #206 리뷰 3)
    const issues = cexKeyIssues(venue, entry, v);
    if (issues.length > 0) throw new PlanFlowError("cex_key_required", `leg ${i}: ${issues.join(", ")}`);
    probes[i] = v;
  }
  const keys = await legTradeKeys(venues, cexKeys);
  // 생체 인증이 오래 걸렸어도 다시 본다(보인 window와 봉인 window가 같아야 한다)
  if (Math.abs(nowSec(d.now()) - reviewedAtS) > REVIEW_MAX_AGE_S) throw new PlanFlowError("review_stale");
  const issued = reviewedAtS;
  const scope = buildPlanScope(raw, { mode: d.mode, nowS: issued, connected: d.connected, accepted, dedicated, feePayers: [keys[0].publicKey, keys[1].publicKey], issuedAtS: issued });
  if (!scope.approvable || !scope.params) throw new PlanFlowError("not_approvable");
  const runId = newRunId();
  const mandateIn: ArbMandateInput = {
    format: ARB_MANDATE_FORMAT,
    version: ARB_MANDATE_VERSION,
    mode: d.mode,
    serial: 1,
    previous_serial: null,
    run_id: runId,
    issued_at_s: issued,
    entry: "enabled",
    exit_qty_allowance: null,
    params: scope.params,
  };
  const mandate = ArbMandate.parse(mandateIn);
  // 생체 인증을 기다리는 동안 다른 탭의 승인이 끝났을 수 있다: 기록을 다시 읽고 활성 실행을 다시 본다(그 기록으로 실행 목록을 만든다)
  const fresh = await d.store.load();
  if (runRegistry(fresh, nowSec(d.now())).active.length > 0) throw new PlanFlowError("active_run");
  if (usedCexIds.length && runsUsingKeyIds(fresh, nowSec(d.now()), usedCexIds).length > 0) throw new PlanFlowError("trade_key_in_other_run");
  const registry = runRegistry(fresh, issued);
  const checked = checkArbMandate(mandate, { mode: d.mode, lastSerial: null, nowS: issued, runs: registry });
  if (!checked.ok) throw new PlanFlowError("mandate_rejected", checked.reasons.map((r) => r.code).join(", "), checked.reasons);

  const tgt = await d.target.get(d.now());
  if (!tgt.ok) throw new PlanFlowError("attest_failed", tgt.code);
  const phx = phoenixLegIndex(mandate);
  const sealed = await sealOrThrow(() =>
    sealRunBundle(
      tgt.target,
      {
        mandate: mandateIn,
        trade_keys: [keys[0].key, keys[1].key],
        check: { runs: { active: [...registry.active], used: [...registry.used] }, exchange_positions: null, previous_run_id: null, previous_exit_expires_s: null, last_receipt: null, previous_exit_allowance: null },
        fee_return: phx !== null,
        probes,
        liveSwitch: d.liveSwitch === true,
      },
      emptyLedger(),
      d.now(),
    ),
  );

  const secrets = await sealPlanSecrets({ trade_keys: [keys[0].key, keys[1].key], ledger: sealed.ledger, fee_return_secret: sealed.fee_return_secret }, prf, d.binding, review.draft.plan_id, runId);
  const sealRec = runRecord(sealed.ledger, runId)?.seals.at(-1);
  let state: PlanState = {
    v: 1,
    plan_id: review.draft.plan_id,
    run_id: runId,
    mandate,
    boot_id: tgt.target.boot_id,
    sign_public_key: { ...tgt.target.sign_public_key },
    receipt: null,
    grants: [],
    // 봉인 묶음을 BAS에 넘기기 직전까지는 unsent: 이 사이에 앱이 끝나도(Phantom으로 페이지 이동 등) 새 승인을 막지 않는다(#131 운영 결정)
    status: "unsent",
    open_error: null,
    revoke: null,
    fee_sol: null,
    end_choice: null,
    approved_at_ms: d.now(),
    ...(sealRec ? { trade_key_ids: [sealRec.trade_key_ids[0], sealRec.trade_key_ids[1]] as [string, string] } : {}),
    secrets,
  };
  // 거래 키·철회 비밀을 잃지 않게 SOL 전송·BAS 전달 전에 저장한다. 지난 실행은 덮어쓰지 않고 past로 옮긴다(비밀 보관).
  // 저장할 때마다 기록을 다시 읽어 합친다(다른 탭의 승인·갱신을 덮지 않게). 그 사이 다른 실행이 열렸으면 이 실행은 넘기지 않는다
  const prevCurrentId = fresh.current?.run_id ?? null;
  // 마지막으로 저장한 판을 기준으로 다음 저장을 비교한다(그 사이 다른 탭의 철회를 덮지 않게)
  let lastSaved: PlanState | null = null;
  const save = async (s: PlanState, sent = false) => {
    lastSaved = await saveOwnRun(d, s, sent, lastSaved);
    return lastSaved;
  };
  await save(state);

  // 수수료 SOL(E-2): 메인 지갑 → 이 실행의 Phoenix 실행 키. 거절·실패하면 BAS에 아무것도 넘기지 않고(봉인 묶음이 금고 밖으로 나간 적 없음) 기록을 되돌린다
  if (phx !== null && scope.feeSolLamports !== null) {
    const to = keys[phx].publicKey!;
    const lamports = scope.feeSolLamports;
    const from = mandate.params.legs[phx].phoenix_account?.authority ?? "";
    let res: Awaited<ReturnType<FeeSolSender["send"]>>;
    try {
      res = await d.feeSol.send({ to, lamports, virtual: mandate.params.legs[phx].venue === "mock-phoenix", from, plan_id: state.plan_id, run_id: runId });
    } catch {
      res = { ok: false, reason: "failed" };
    }
    if (res.ok === "wallet") {
      // 메인넷(#180): Phantom으로 페이지를 옮긴다. 봉인 묶음은 금고에만 보관하고(enclave 공개키 암호문) BAS에는 아직 넘기지 않는다(unsent).
      // 돌아온 이체가 금고가 만든 바이트와 같고 보내졌을 때만 completePlanFeeSol이 넘긴다
      state = { ...state, fee_sol: { lamports: lamports.toString(), to, signature: null, skipped: false, request_id: res.request_id }, sealed_pending: sealed.sealed };
      await save(state);
      opts.onWallet?.(res.url);
      return state;
    }
    if (!res.ok) {
      // 거절·준비 안 됨: 지갑이 아무것도 보내지 않았다 → 기록을 되돌린다.
      // 실패(failed): 지갑이 보낸 뒤 실패를 돌려줬을 수 있다 → 실행 키(SOL을 되찾을 비밀)와 보낸 양(반환 상한)을 잃지 않게 past에 남긴다.
      // 어느 쪽이든 봉인 묶음은 금고 밖으로 나가지 않았으므로 이 실행은 활성이 아니다(NOT_SENT)
      // 기록 전체를 되돌리지 않고 이 실행만 뺀다(그 사이 다른 탭이 저장한 것은 그대로 둔다)
      const kept: PlanState = { ...state, status: "open_failed", open_error: `${NOT_SENT}fee_sol_failed`, fee_sol: { lamports: lamports.toString(), to, signature: null, skipped: false } };
      await dropOwnRun(d, state.run_id, prevCurrentId, res.reason === "failed" ? kept : null);
      throw new PlanFlowError(res.reason === "cancelled" ? "fee_sol_cancelled" : res.reason === "not_available" ? "fee_sol_not_available" : "fee_sol_failed");
    }
    state = { ...state, fee_sol: { lamports: lamports.toString(), to, signature: res.signature, skipped: res.signature === null } };
    await save(state);
  }

  // 넘기기 직전에 opening으로 저장한다. 여기부터는 enclave에서 열렸을 수 있으므로 탈출 만료·철회 확인 전에는 활성이다
  state = { ...state, status: "opening" };
  await save(state);
  state = await finishOpen(state, () => d.api.open(state.plan_id, sealed.sealed, state.mandate));
  return save(state, true);
}

// ── G5 실행 중: 상태·영수증 ────────────────────────────────────────────

export interface StatusView {
  state: PlanState;
  status: ArbPlanStatus | null;
  /** BAS가 본 enclave 부팅이 봉인한 부팅과 다르다(재봉인 필요) */
  rebooted: boolean;
  /** 서명이 맞지 않아 버린 영수증이 있었다 */
  receiptRejected: boolean;
}

/** BAS 상태를 받아 영수증을 검증·보관한다(서명 공개키는 봉인 때 증명받은 키만) */
export async function refreshStatus(state: PlanState, d: Pick<PlanDeps, "api" | "store">): Promise<StatusView> {
  let status: ArbPlanStatus;
  try {
    status = await d.api.status(state.run_id);
  } catch {
    return { state, status: null, rebooted: false, receiptRejected: false };
  }
  if (status.run_id !== state.run_id) return { state, status: null, rebooted: false, receiptRejected: false };
  const rebooted = status.boot_id !== state.boot_id;
  let receiptRejected = false;
  let next = state;
  if (status.receipt !== null && !rebooted) {
    const r = await verifyUsageReceipt(state.sign_public_key, status.receipt, { run_id: state.run_id, boot_id: state.boot_id });
    if (!r) receiptRejected = true;
    else {
      const prev = stateReceipt(state);
      // 같은 부팅이면 순번이 더 큰 것만, 다른 부팅(재봉인 뒤 첫 영수증)이면 일련번호가 같거나 큰 것만
      const newer = !prev || (prev.boot_id === r.boot_id ? r.seq > prev.seq : r.serial >= prev.serial);
      if (newer && r.serial <= state.mandate.serial) next = { ...state, receipt: r };
    }
  }
  if (next !== state && next.receipt) {
    // 영수증만 합친다(잠금 안에서 다시 읽어서): 그 사이 다른 탭이 철회·재봉인·종료한 기록을 화면의 예전 상태로 덮지 않는다
    const r = next.receipt;
    await withPlanLock(async () => {
      const book = await d.store.load();
      const stored = book.current?.run_id === state.run_id ? book.current : null;
      if (!stored || stored.boot_id !== state.boot_id) return;
      const sr = stored.receipt;
      const newer = !sr || (sr.boot_id === r.boot_id ? r.seq > sr.seq : r.serial >= sr.serial);
      if (newer && r.serial <= stored.mandate.serial) await d.store.save({ ...book, current: { ...stored, receipt: r } });
    });
  }
  return { state: next, status, rebooted, receiptRejected };
}

// ── 재봉인(탈출 전용) ─────────────────────────────────────────────────

export interface ResealLeg {
  venue: string;
  market: string;
  side: "long" | "short";
  shared: boolean;
  /** 영수증 값 */
  entry: string;
  exit: string;
  stop: string;
  /** 직전에 승인한 탈출 허용 합(쓴 것으로 보고 뺀다) */
  granted: string;
  /** 영수증 기준 남은 몫 = max(진입 − 탈출 − 손절 예약 − 승인한 허용, 0) */
  room: string;
  /** 거래소 포지션(같은 방향만) */
  position: string;
  /** 탈출 허용 수량 = 공유 min(남은 몫, 포지션), 전용 포지션 */
  allowance: string;
}

/** 재봉인 탈출 허용 수량(사용자 결정 2026-12-06): 금고 기록(영수증·승인한 허용)과 금고가 만든 포지션 조회로만 계산한다 */
export function resealAllowance(state: PlanState, positions: readonly [ArbExchangePosition, ArbExchangePosition]): ResealLeg[] | null {
  const r = stateReceipt(state);
  if (!r) return null;
  const m = state.mandate;
  const out: ResealLeg[] = [];
  for (let i = 0; i < 2; i++) {
    const leg = m.params.legs[i]!;
    const rl = r.legs.find((x) => x.venue === leg.venue && x.market === leg.market && x.side === leg.side);
    if (!rl) return null;
    const pos = positions[i]!;
    const posQty = pos.side === leg.side ? pos.qty : "0";
    const shared = leg.account_scope === "shared";
    const granted = state.grants
      .filter((g) => g.venue === leg.venue && g.market === leg.market && g.side === leg.side && g.serial >= r.serial && g.serial <= m.serial)
      .reduce((a, g) => a + decimalToUnits(g.qty), 0n);
    const used = decimalToUnits(rl.exit_qty) + decimalToUnits(rl.stop_reserved_qty) + granted;
    const entry = decimalToUnits(rl.entry_qty);
    const room = entry > used ? entry - used : 0n;
    const roomS = unitsToDecimal(room);
    const allowance = shared ? (compareDecimal(roomS, posQty) <= 0 ? roomS : posQty) : posQty;
    out.push({ venue: leg.venue, market: leg.market, side: leg.side, shared, entry: rl.entry_qty, exit: rl.exit_qty, stop: rl.stop_reserved_qty, granted: unitsToDecimal(granted), room: roomS, position: posQty, allowance });
  }
  return out;
}

/** 다리 순서대로 거래소 포지션을 금고 조회로 받는다(없으면 재봉인 불가) */
export async function loadPositions(state: PlanState, d: Pick<PlanDeps, "positions">): Promise<[ArbExchangePosition, ArbExchangePosition]> {
  if (!d.positions) throw new PlanFlowError("positions_required");
  return d.positions(state.mandate.params.legs.map((l) => ({ venue: l.venue, market: l.market, side: l.side })));
}

/**
 * 재봉인: 영수증 확인 → **생체 인증** → 비밀 열기 → 새 일련번호 탈출 전용 위임장(진입 예산 0, 탈출 허용 = resealAllowance)
 * → 금고 쪽 위임장 검사(영수증·포지션·승인한 허용) → 새 부팅 증명 → 같은 키로 봉인 → 기록(허용 추가) → BAS 전달.
 */
export async function resealPlan(
  state: PlanState,
  positions: readonly [ArbExchangePosition, ArbExchangePosition],
  d: PlanDeps,
  /** cexConfirmed: MEXC 키의 출금·이체 없음·BAS IP 묶음을 거래소 화면에서 다시 확인했다는 체크(재봉인마다, 계약 §6). onProbe: 탐침 판정 표시 */
  opts: { cexConfirmed?: boolean; onProbe?: (i: 0 | 1, v: VaultCexVerdict) => void } = {},
): Promise<PlanState> {
  if (state.revoke?.state === "confirmed" || state.status === "revoked") throw new PlanFlowError("already_revoked");
  // 철회를 시작한 실행(확인 안 됨 포함)은 다시 봉인하지 않는다(생체 인증 전에 막는다)
  if (state.revoke !== null) throw new PlanFlowError("revoke_pending");
  if (nowSec(d.now()) >= state.mandate.params.window.exit_expires_s) throw new PlanFlowError("expired");
  const r = stateReceipt(state);
  if (!r) throw new PlanFlowError("receipt_required");
  const legs = resealAllowance(state, positions);
  if (!legs) throw new PlanFlowError("receipt_required");

  // 재봉인은 지금 실행(current)만: 오래된 화면 상태로 다른 실행을 덮지 않게
  if ((await d.store.load()).current?.run_id !== state.run_id) throw new PlanFlowError("stale_state");
  // 다른 탭에서 철회·재봉인한 뒤의 예전 화면 상태면 막는다(철회 시작한 실행을 다시 봉인하지 않게)
  await assertKnownRun(d, state);
  // MEXC 키는 출금·IP를 탐침으로 볼 수 없어 재봉인마다 사용자의 거래소 화면 확인을 다시 받는다(생체 인증 전에 막는다)
  const cexIdx = ([0, 1] as const).filter((i) => isCexKeyVenue(state.mandate.params.legs[i].venue));
  if (cexIdx.some((i) => state.mandate.params.legs[i].venue === "mexc") && opts.cexConfirmed !== true) throw new PlanFlowError("cex_confirm_required");
  const prf = await d.unlock();
  const secrets = await openPlanSecrets(state, prf, d.binding);
  // CEX 키는 바꾸지 않는다(PlanSecrets의 키). 봉인 전에 지금 BAS 출구 IP로 다시 탐침하고, 하나라도 통과하지 않으면 봉인하지 않는다
  const probes: [VaultCexVerdict | null, VaultCexVerdict | null] = [null, null];
  if (cexIdx.length > 0) {
    let egress: string[] = [];
    try {
      egress = d.api.planList ? (await d.api.planList()).bas_egress_ips : [];
    } catch {
      egress = [];
    }
    for (const i of cexIdx) {
      const venue = state.mandate.params.legs[i].venue;
      const key = secrets.trade_keys[i];
      if (!isCexKeyVenue(venue) || typeof key === "string") throw new PlanFlowError("cex_probe_failed", `leg ${i}: no CEX key`);
      const v = await runCexProbe(venue, key, { egressIps: egress, screenConfirmed: opts.cexConfirmed === true }, d.api.probe?.bind(d.api), d.now());
      opts.onProbe?.(i, v);
      if (!v.ok) throw new PlanFlowError("cex_probe_failed", `${venue}: ${verdictCodes(v)}`);
      probes[i] = v;
    }
  }
  const nowS = nowSec(d.now());
  const m = state.mandate;
  const nextIn: ArbMandateInput = {
    ...m,
    serial: m.serial + 1,
    previous_serial: m.serial,
    issued_at_s: nowS,
    entry: "exit_only",
    exit_qty_allowance: [legs[0]!.allowance, legs[1]!.allowance],
  };
  const next = ArbMandate.parse(nextIn);
  const grants = grantsOf(state);
  const lastReceipt = receiptForCheck(r);
  const checked = checkArbMandate(next, {
    mode: d.mode,
    // 재부팅한 enclave는 이 키의 일련번호를 모른다(null). 금고는 대체하는 위임장(previous_serial)과 같은 실행인지로 사슬을 본다
    lastSerial: null,
    nowS,
    exchangePositions: [positions[0], positions[1]],
    previousRunId: m.run_id,
    previousExitExpiresS: m.params.window.exit_expires_s,
    lastReceipt,
    previousExitAllowance: grants.length ? grants : null,
  });
  if (!checked.ok) throw new PlanFlowError("mandate_rejected", checked.reasons.map((x) => x.code).join(", "), checked.reasons);
  const tgt = await d.target.get(d.now());
  if (!tgt.ok) throw new PlanFlowError("attest_failed", tgt.code);
  if (tgt.target.boot_id === state.boot_id) throw new PlanFlowError("not_rebooted");
  const phx = phoenixLegIndex(next);
  const sealed = await sealOrThrow(() =>
    sealRunBundle(
      tgt.target,
      {
        mandate: nextIn,
        trade_keys: secrets.trade_keys,
        check: {
          runs: null,
          exchange_positions: [{ ...positions[0] }, { ...positions[1] }],
          previous_run_id: m.run_id,
          previous_exit_expires_s: m.params.window.exit_expires_s,
          last_receipt: lastReceipt,
          previous_exit_allowance: grants.length ? grants : null,
        },
        fee_return: phx !== null,
        probes,
        liveSwitch: d.liveSwitch === true,
      },
      secrets.ledger,
      d.now(),
    ),
  );
  const newGrants = [...state.grants, ...legs.map((l) => ({ serial: next.serial, venue: l.venue, market: l.market, side: l.side, qty: l.allowance }))].slice(-64);
  const secretsNext: PlanSecrets = { trade_keys: secrets.trade_keys, ledger: sealed.ledger, fee_return_secret: sealed.fee_return_secret ?? secrets.fee_return_secret };
  let out: PlanState = {
    ...state,
    mandate: next,
    boot_id: tgt.target.boot_id,
    sign_public_key: { ...tgt.target.sign_public_key },
    grants: newGrants,
    status: "opening",
    open_error: null,
    secrets: await sealPlanSecrets(secretsNext, prf, d.binding, state.plan_id, state.run_id),
  };
  await saveRun(d, state, out);
  const opening = out;
  out = await finishOpen(out, () => d.api.open(state.plan_id, sealed.sealed, next));
  await saveRun(d, opening, out);
  return out;
}

// ── 철회 ─────────────────────────────────────────────────────────

/**
 * 철회: **생체 인증** → 비밀 열기 → 지금 부팅 증명 → 철회 요청(이 부팅으로 봉인한 가장 큰 일련번호부터) → enclave 확인 응답 검증.
 * 증명에 묶인 키로 서명한 이 요청의 확인 응답이 있어야만 confirmed. 그 밖(재부팅으로 이 부팅에 봉인 없음·거부·서명 오류·중계 실패)은
 * unconfirmed로 남기고 화면이 "철회 확인 안 됨"을 보인다. 어느 경우든 금고 기록은 이 실행을 철회 시작으로 표시해 다시 봉인하지 않는다.
 */
export async function revokePlan(state: PlanState, d: PlanDeps, onProgress?: (p: RevokeProgress) => void): Promise<PlanState> {
  await assertKnownRun(d, state);
  const prf = await d.unlock();
  let secrets = await openPlanSecrets(state, prf, d.binding);
  let ledger = secrets.ledger;
  let result: NonNullable<PlanState["revoke"]>;
  // 저장 기준(판). "확인 중"을 저장하면 그 저장본이 다음 저장의 기준이 된다
  let base = state;
  let retries = 0;
  /**
   * 철회 결과를 저장한다. 그 사이 다른 탭이 판을 바꿨으면 saveRevoke는 그 기록 위에 철회 상태만 올리고 그 탭의 비밀(ledger)을 남긴다.
   * 그러면 이 철회의 ledger 기록(철회 시작·확인, 같은 키 실행 무효 표시)이 빠지므로, 그 탭의 비밀을 열어 이 실행 기록만 얹어 다시 저장한다
   */
  const saveWithLedger = async (from: PlanState, rv: NonNullable<PlanState["revoke"]>): Promise<PlanState> => {
    const out: PlanState = {
      ...from,
      status: rv.state === "confirmed" ? "revoked" : from.status,
      revoke: rv,
      secrets: await sealPlanSecrets({ ...secrets, ledger }, prf, d.binding, state.plan_id, state.run_id),
    };
    let saved = await saveRevoke(d, from, out);
    let mineSecrets = out.secrets;
    // 병합 저장 뒤 다시 저장하기 전에 또 다른 쓰기가 끼면 다시 병합한다(상한 3번. 그래도 끼면 PlanState.revoke는 남아 재봉인은 막힌다)
    for (let i = 0; i < 3 && saved.secrets !== mineSecrets; i++) {
      const theirs = await openPlanSecrets(saved, prf, d.binding);
      const mine = runRecord(ledger, state.run_id);
      const their = runRecord(theirs.ledger, state.run_id);
      const rec = their ?? mine;
      let merged = theirs.ledger;
      if (rec) {
        const revoke = mine?.revoke?.state === "confirmed" ? mine.revoke : (rec.revoke ?? mine?.revoke ?? null);
        merged = { v: 1, runs: { ...theirs.ledger.runs, [state.run_id]: { ...rec, revoke } } };
      }
      merged = withRevokeRequested(merged, state.run_id, d.now());
      secrets = theirs;
      ledger = merged;
      mineSecrets = await sealPlanSecrets({ ...theirs, ledger: merged }, prf, d.binding, state.plan_id, state.run_id);
      saved = await saveRevoke(d, saved, { ...saved, secrets: mineSecrets });
    }
    return saved;
  };
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const tgt = await d.target.get(d.now());
  if (!tgt.ok) {
    ledger = withRevokeRequested(ledger, state.run_id, d.now());
    result = { state: "unconfirmed", at_ms: d.now(), reason: `attest: ${tgt.code}` };
  } else {
    const start = await startRevoke(ledger, state.run_id, tgt.target, d.now());
    ledger = start.ledger;
    if (!start.ok) result = { state: "unconfirmed", at_ms: d.now(), reason: start.reason };
    else {
      let attempt = start.attempt;
      for (;;) {
        let resp: unknown;
        try {
          resp = await d.api.enclave(attempt.wire);
        } catch {
          result = { state: "unconfirmed", at_ms: d.now(), reason: "relay_failed" };
          break;
        }
        const o = await handleRevokeResponse(ledger, attempt, resp, tgt.target, d.now());
        ledger = o.ledger;
        if (o.kind === "confirmed") {
          result = { state: "confirmed", at_ms: d.now(), reason: null };
          break;
        }
        if (o.kind === "retry") {
          attempt = o.attempt;
          if (o.delay_ms > 0) {
            // enclave가 busy·timeout·no_mandate로 답했다(이슈 #164). 기다리기 전에 "확인 중"과 철회 시작 기록(ledger)을 먼저 저장한다
            // (운영 결정 2: 앱이 꺼져도 이 실행을 다시 봉인하지 않고, 다시 열면 "다시 철회"로 이어서 확인한다)
            if (retries === 0) base = await saveWithLedger(base, { state: "checking", at_ms: d.now(), reason: null });
            retries++;
            onProgress?.({ retry: retries, wait_ms: o.delay_ms });
            await sleep(o.delay_ms);
          }
          continue;
        }
        result = { state: "unconfirmed", at_ms: d.now(), reason: o.reason };
        break;
      }
    }
  }
  return saveWithLedger(base, result);
}

// ── 열리지 않았음 확인 ─────────────────────────────────────────────────

/**
 * 열기 실패 실행의 "열리지 않았음 확인"(운영 결정 2026-12-09 (b)): 사용자가 거래소에서 이 실행의 주문·포지션이 없음을 확인했다고 체크하고
 * **생체 인증** 뒤 금고가 만든 확인(계획 ID·실행 ID·시각)을 서버에 보낸다. 서버가 받으면(활성 자리 해제) 금고 기록에도 남기고,
 * 그 뒤 이 실행은 활성이 아니다(planActive). 생체 인증을 취소하면 아무것도 보내지 않는다.
 * 사람이 거래소 화면을 보고 판단한 것이라 완벽하지 않다(추후 보완: enclave 서명 거부, 거래소 조회 대조).
 */
export async function confirmNotOpened(state: PlanState, checked: boolean, d: Pick<PlanDeps, "unlock" | "api" | "store" | "now">): Promise<PlanState> {
  if (state.status !== "open_failed" || planNeverSent(state) || state.not_opened) throw new PlanFlowError("not_open_failed");
  if (state.revoke?.state === "confirmed") throw new PlanFlowError("already_revoked");
  if (!checked) throw new PlanFlowError("not_opened_unchecked");
  await assertKnownRun(d, state);
  await d.unlock();
  const at = d.now();
  try {
    await d.api.notOpened(state.plan_id, { run_id: state.run_id, at_ms: at });
  } catch (e) {
    throw new PlanFlowError("relay_failed", e instanceof Error ? e.message.slice(0, 160) : "");
  }
  const out: PlanState = { ...state, not_opened: { at_ms: at } };
  await saveRun(d, state, out);
  return out;
}

// ── G6 종료 ─────────────────────────────────────────────────────────

/**
 * 기한 종료 선택(청산 / 손절 취소 / 그대로 두기): 진입 만료(금고 기록) 뒤에만, **생체 인증** 뒤 BAS에 알린다.
 * 이 선택은 BAS에 전달될 뿐 enclave가 확인하지 않는다(강제 아님, E7에서 정함). "ended"여도 탈출 만료 전에는 철회할 수 있다(planActive).
 */
export async function endPlan(state: PlanState, choice: ArbPlanEndChoice, d: Pick<PlanDeps, "unlock" | "api" | "store" | "now">): Promise<PlanState> {
  if (nowSec(d.now()) < state.mandate.params.window.entry_expires_s) throw new PlanFlowError("not_ended");
  await assertKnownRun(d, state);
  await d.unlock();
  await d.api.end(state.run_id, choice);
  const out: PlanState = { ...state, end_choice: choice, status: state.status === "revoked" ? "revoked" : "ended" };
  await saveRun(d, state, out);
  return out;
}

/** 남은 공유 다리 실행 몫(영수증: 진입 누적 − 탈출 누적)과 손절 예약 */
export function remainingShares(r: VerifiedReceipt | null): { venue: string; market: string; side: string; open: string; stop: string }[] {
  if (!r) return [];
  return r.legs
    .filter((l) => l.account_scope === "shared")
    .map((l) => {
      const open = decimalToUnits(l.entry_qty) - decimalToUnits(l.exit_qty);
      return { venue: l.venue, market: l.market, side: l.side, open: unitsToDecimal(open > 0n ? open : 0n), stop: l.stop_reserved_qty };
    });
}

// ── 수수료 SOL 반환(E-2) ───────────────────────────────────────────

const enc = new TextEncoder();

async function hmacHex(secretHex: string, message: string): Promise<string> {
  const raw = new Uint8Array(secretHex.length / 2);
  for (let i = 0; i < raw.length; i++) raw[i] = parseInt(secretHex.slice(i * 2, i * 2 + 2), 16);
  try {
    const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return bytesToHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message))));
  } finally {
    raw.fill(0);
  }
}

/**
 * 남은 수수료 SOL 반환 요청: **생체 인증** → 반환 비밀로 MAC(수령처 = 위임장의 메인 지갑) → BAS가 enclave에 전달.
 * 건마다 사람이 승인한다(자동 권한 아님, 규칙 12). 금액 상한(보낸 양 − 반환 누적)은 enclave가 강제한다.
 */
export async function requestFeeReturn(state: PlanState, lamports: bigint, d: Pick<PlanDeps, "unlock" | "api" | "binding">): Promise<{ ok: boolean; detail: string }> {
  const i = phoenixLegIndex(state.mandate);
  if (i === null) return { ok: false, detail: "no_phoenix_leg" };
  const leg = state.mandate.params.legs[i];
  const recipient = leg.phoenix_account?.authority;
  if (!recipient || lamports <= 0n) return { ok: false, detail: "invalid" };
  const prf = await d.unlock();
  const secrets = await openPlanSecrets(state, prf, d.binding);
  if (!secrets.fee_return_secret) return { ok: false, detail: "no_fee_return_secret" };
  const nonce = bytesToHex(randomBytes(32));
  const l = lamports.toString();
  const mac = await hmacHex(secrets.fee_return_secret, feeReturnMacMessage({ run_id: state.run_id, serial: state.mandate.serial, venue: leg.venue, market: leg.market, recipient, lamports: l, nonce }));
  let raw: unknown;
  try {
    raw = await d.api.feeReturn(state.run_id, { venue: leg.venue, market: leg.market, lamports: l, nonce, mac });
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message.slice(0, 200) : "relay_failed" };
  }
  const r = EnclaveResponse.safeParse(raw);
  if (!r.success) return { ok: false, detail: "response_invalid" };
  if (!r.data.ok) return { ok: false, detail: r.data.code === "refused" ? (r.data.rule ?? "refused") : r.data.code };
  return { ok: true, detail: "" };
}

// ── 메인넷 수수료 SOL 보내기 마무리(#180) ─────────────────────────────

/** Phantom 기다리는 요청에 적어 둔 수수료 SOL 보내기 내용(공개 값). 돌아와서 금고 기록과 대조한다 */
export interface PlanFeeSolPending {
  plan_id: string;
  run_id: string;
  request_id: string;
  /** 보내는 쪽(메인 지갑) */
  authority: string;
  /** 받는 쪽(이번 계획의 Phoenix 실행 키) */
  to: string;
  lamports: string;
}

const omitPending = (s: PlanState): PlanState => {
  const { sealed_pending: _drop, ...rest } = s;
  return rest;
};
const feeWithoutRequest = (f: NonNullable<PlanState["fee_sol"]>): NonNullable<PlanState["fee_sol"]> => {
  const { request_id: _drop, sending_at_ms: _sending, ...rest } = f;
  return rest;
};

/** 보낸 수수료 SOL을 잃지 않게, 넘기지 않은 실행의 기록에 보낸 이체(받는 쪽·금액·서명)를 남긴다(잠금 안에서). 봉인 묶음 보관은 지운다 */
async function keepSentFeeSol(d: Pick<PlanDeps, "store">, sent: PlanState): Promise<void> {
  await withPlanLock(async () => {
    const b = await d.store.load();
    const stored = storedRun(b, sent.run_id);
    if (!stored || !planNeverSent(stored)) return;
    const { sealed_pending: _drop, ...rest } = stored;
    const fee = sent.fee_sol ? feeWithoutRequest(sent.fee_sol) : null;
    await d.store.save(withRun(b, { ...rest, status: "open_failed", open_error: stored.status === "open_failed" ? stored.open_error : `${NOT_SENT}superseded`, fee_sol: fee }));
  });
}

/** 가져간 Phantom 요청을 기다리던 실행(그대로 남아 있을 때만)을 "넘기지 않음"으로 정리한다. 보낸 것이 없으므로 fee_sol은 지운다 */
async function abandonFeeSolWait(p: PlanFeeSolPending, d: Pick<PlanDeps, "store">): Promise<void> {
  await withPlanLock(async () => {
    const b = await d.store.load();
    const s = b.current;
    if (!s || s.run_id !== p.run_id || s.status !== "unsent" || !s.sealed_pending) return;
    if (!s.fee_sol || s.fee_sol.request_id !== p.request_id || s.fee_sol.signature !== null) return;
    await d.store.save(withRun(b, { ...omitPending(s), status: "open_failed", open_error: `${NOT_SENT}fee_sol_check`, fee_sol: null }));
  });
}

/**
 * 돌아온 Phantom 응답을 쓰기 전(지갑 서명 검사·전송 전) 금고 기록과 대조한다. 하나라도 다르면 PlanFlowError(아무것도 보내지 않는다).
 * - 메인넷 보내기가 열려 있다(위임장 모드 real + 빌드 고정 스위치). 스위치가 꺼져 있으면 언제나 fee_sol_not_available
 * - 이 실행이 지금 실행(current)이고, 봉인 묶음을 금고 밖으로 낸 적 없고(unsent), 철회를 시작하지 않았다
 * - 기다리는 요청 ID·받는 쪽·금액·보내는 쪽이 금고 기록·위임장과 같다. 금액은 상한(PHOENIX_FEE_SOL_MAX_LAMPORTS) 이하
 * - 살아 있을 수 있는 다른 실행이 없고, 진입 만료 전이다
 */
export async function planFeeSolCheck(p: PlanFeeSolPending, d: Pick<PlanDeps, "store" | "now" | "mode" | "liveSwitch">): Promise<PlanState> {
  if (!mainnetFeeSolAllowed({ mode: d.mode, liveSwitch: d.liveSwitch === true })) throw new PlanFlowError("fee_sol_not_available");
  const book = await d.store.load();
  const s = book.current;
  if (!s || s.run_id !== p.run_id || s.plan_id !== p.plan_id) throw new PlanFlowError("stale_state");
  if (s.mandate.mode !== "real") throw new PlanFlowError("fee_sol_not_available");
  if (s.status !== "unsent" || s.revoke !== null || !s.sealed_pending) throw new PlanFlowError("stale_state");
  const f = s.fee_sol;
  const i = phoenixLegIndex(s.mandate);
  const acct = i === null ? null : s.mandate.params.legs[i].phoenix_account;
  const ok =
    f !== null &&
    !f.skipped &&
    f.signature === null &&
    f.request_id === p.request_id &&
    f.to === p.to &&
    f.lamports === p.lamports &&
    acct !== null &&
    acct !== undefined &&
    acct.authority === p.authority &&
    acct.fee_payer === p.to &&
    acct.fee_sol_sent_lamports === p.lamports &&
    /^[1-9]\d{0,19}$/.test(p.lamports) &&
    BigInt(p.lamports) <= PHOENIX_FEE_SOL_MAX_LAMPORTS;
  if (!ok) throw new PlanFlowError("fee_sol_mismatch");
  const nowS = nowSec(d.now());
  if (runRegistry(book, nowS).active.length > 0) throw new PlanFlowError("active_run");
  if (nowS >= s.mandate.params.window.entry_expires_s) throw new PlanFlowError("expired");
  return s;
}

/**
 * 메인넷 수수료 SOL 보내기 마무리(#180): 금고 기록 대조(planFeeSolCheck) → send(바이트를 대조한 지갑 서명 이체를 서버로 보내기)
 * → 보냈으면 기록(서명) → opening 저장 → 보관한 봉인 묶음을 BAS에 넘긴다(finishOpen).
 * 보내지 못했으면 봉인 묶음을 넘기지 않고(NOT_SENT) 실행 키와 보낸 양을 남긴다(지갑이 서명했으므로 체인에 갔을 수 있다 → 반환 화면).
 * send는 Phantom 마무리(phantom-flow.ts)가 지갑 서명 검사와 1회 가져가기(claim)를 마친 뒤에만 부른다.
 */
export async function completePlanFeeSol(
  p: PlanFeeSolPending,
  send: () => Promise<{ ok: true; signature: string } | { ok: false; detail: string }>,
  d: PlanDeps,
): Promise<PlanState> {
  let base: PlanState;
  try {
    // 대조와 "보내는 중" 표시를 한 잠금 안에서 한다(#180 리뷰: 두 탭 경합). 표시가 있는 동안 다른 탭의 새 승인은 active_run으로 막히고
    // (runRegistry·saveOwnRun이 planBusy를 본다) 이 실행은 정리(retireFeeSolWait)되지 않는다
    base = await withPlanLock(async () => {
      const checked = await planFeeSolCheck(p, d);
      const b = await d.store.load();
      const marked: PlanState = { ...checked, fee_sol: { ...checked.fee_sol!, sending_at_ms: d.now() } };
      await d.store.save(withRun(b, marked));
      return marked;
    });
  } catch (e) {
    // Phantom 마무리가 요청을 이미 가져갔으므로(1회용) 같은 요청으로 다시 이어 갈 수 없다. 이 요청을 기다리던 실행이 그대로면
    // "넘기지 않음"(NOT_SENT)으로 정리한다. 서명된 이체는 보내지 않았으므로 보낸 SOL로 남기지 않는다(fee_sol 없음, #180 리뷰)
    await abandonFeeSolWait(p, d);
    throw e;
  }
  const sealed = base.sealed_pending!;
  let res: { ok: true; signature: string } | { ok: false; detail: string };
  try {
    res = await send();
  } catch (e) {
    res = { ok: false, detail: e instanceof Error ? e.message.slice(0, 160) : "failed" };
  }
  if (!res.ok) {
    const failed: PlanState = { ...omitPending(base), status: "open_failed", open_error: `${NOT_SENT}fee_sol_failed`, fee_sol: feeWithoutRequest(base.fee_sol!) };
    await saveOwnRun(d, failed, false, base);
    throw new PlanFlowError("fee_sol_failed", res.detail);
  }
  let state: PlanState = { ...omitPending(base), fee_sol: { ...feeWithoutRequest(base.fee_sol!), signature: res.signature }, status: "opening" };
  // 넘기기 직전에 opening으로 저장한다(approvePlan과 같은 순서). 여기부터는 enclave에서 열렸을 수 있다.
  // 그 사이 이 실행이 "넘기지 않음"으로 정리됐으면 saveOwnRun이 stale_state로 멈춘다(넘기지 않는다). SOL은 보냈으므로 반환할 수 있게 기록만 남긴다
  let last: PlanState;
  try {
    last = await saveOwnRun(d, state, false, base);
  } catch (e) {
    await keepSentFeeSol(d, state);
    throw e;
  }
  state = await finishOpen(state, () => d.api.open(state.plan_id, sealed, state.mandate));
  last = await saveOwnRun(d, state, true, last);
  return last;
}

// ── 지난 실행·전송 실패 실행의 수수료 SOL 반환(#180) ───────────────────

/** 반환 이체 수수료(서명 1개) */
export const FEE_RETURN_TX_LAMPORTS = 5_000n;

export interface PastFeeSolView {
  run: PlanState;
  /** 이번 계획의 실행 키(보낸 곳) */
  executionKey: string;
  /** 받는 쪽: 위임장의 메인 지갑 */
  recipient: string;
  sent: bigint;
  /** 돌려받은 양 = enclave 영수증 반환 누적 + 금고가 직접 돌려받은 누적 */
  returned: bigint;
  /** 상한 = 보낸 양 − 돌려받은 양 */
  room: bigint;
}

/**
 * 금고가 직접 반환할 수 있는 실행인지와 그 상한. 금고 기록으로만 정한다(서버 값을 쓰지 않는다).
 * - 살아 있을 수 있는 실행(planActive)은 아니다: enclave가 그 키로 수수료를 내는 중일 수 있으므로 enclave 반환(requestFeeReturn)을 쓴다
 * - Phantom 서명을 기다리는 실행(unsent)은 아니다: 아직 보낸 것이 없다
 * - 체인에 보냈거나 보냈을 수 있는 수수료 SOL이 있다(가상 Phoenix 건너뜀은 아님). 실행 키 = 위임장 fee_payer
 */
export function pastFeeSolView(s: PlanState, nowS: number): PastFeeSolView | null {
  // 메인넷 수수료 SOL은 real 위임장에서만 보낸다(test 위임장은 가상 Phoenix라 건너뜀). real이 아니면 반환 대상도 아니다
  // planMayBeOpen: "열리지 않았음 확인"(#181)은 사람의 판단이라 틀릴 수 있다. 서명기에서 열려 있으면 그 키로 수수료를 내는 중일 수 있으므로
  // 탈출 만료 전에는 금고가 직접 반환하지 않는다(enclave 반환을 쓴다, 막는 쪽)
  if (s.mandate.mode !== "real" || planMayBeOpen(s, nowS) || s.status === "unsent" || !s.fee_sol || s.fee_sol.skipped) return null;
  const i = phoenixLegIndex(s.mandate);
  if (i === null) return null;
  const leg = s.mandate.params.legs[i];
  const acct = leg.phoenix_account;
  if (!acct || acct.fee_payer !== s.fee_sol.to || acct.authority === s.fee_sol.to) return null;
  const sent = BigInt(s.fee_sol.lamports);
  const viaEnclave = BigInt(stateReceipt(s)?.legs.find((l) => l.venue === leg.venue && l.market === leg.market && l.side === leg.side)?.fee_returned_lamports ?? "0");
  const returned = viaEnclave + BigInt(s.fee_sol.returned_lamports ?? "0");
  const room = sent > returned ? sent - returned : 0n;
  return { run: s, executionKey: s.fee_sol.to, recipient: acct.authority, sent, returned, room };
}

/** 기록 묶음에서 금고가 직접 반환할 수 있는 실행들(지금 실행 + 지난 실행, 상한이 남은 것만) */
export function pastFeeSolRuns(b: PlanBook, nowS: number): PastFeeSolView[] {
  return [...(b.current ? [b.current] : []), ...[...b.past].reverse()].flatMap((s) => {
    const v = pastFeeSolView(s, nowS);
    return v && v.room > 0n ? [v] : [];
  });
}

/** 반환할 양 = min(잔고 − 이체 수수료, 상한). 잔고는 서버 조회값이라 꾸밀 수 있다(받는 쪽은 메인 지갑으로 고정, 실제보다 많으면 체인이 거부) */
export function feeReturnAmount(v: Pick<PastFeeSolView, "room">, balanceLamports: bigint): bigint {
  const want = balanceLamports - FEE_RETURN_TX_LAMPORTS;
  if (want <= 0n) return 0n;
  if (want <= v.room) return want; // 잔고를 모두 돌려받는다(0을 남긴다)
  // 상한 때문에 일부만 돌려받으면 남는 잔액이 rent 면제 최소액 이상이어야 체인이 받는다(0 < 남는 양 < 최소액이면 실패, #180 리뷰 2)
  const out = want - v.room >= SYSTEM_ACCOUNT_RENT_EXEMPT_LAMPORTS ? v.room : want - SYSTEM_ACCOUNT_RENT_EXEMPT_LAMPORTS;
  return out > 0n ? out : 0n;
}

/** 데이터 0바이트 System 계정의 rent 면제 최소액(lamports) */
export const SYSTEM_ACCOUNT_RENT_EXEMPT_LAMPORTS = 890_880n;

const hexBytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g)!.map((x) => parseInt(x, 16)));

/**
 * 지난 실행·전송 실패 실행의 수수료 SOL을 금고가 직접 돌려받는다(#170 위임 키 반환과 같은 규칙, 건마다 생체 인증, 자동 권한 아님).
 * 대조(실행 키·상한) → **생체 인증** → 금고 기록의 실행 키 비밀 열기 → 이체(실행 키 → 위임장의 메인 지갑, 금액 ≤ 보낸 양 − 돌려받은 양)를
 * 금고가 직접 만들어 서명 → 스스로 재검증 → 서버 전송. 돌려받은 누적은 잠금 안에서 서명 전에 예약하고, 보내지 않은 것이 확실할 때만 되돌린다.
 * 서버가 준 주소는 대조만 하고 쓰지 않는다(규칙 3·4).
 */
export async function returnPastFeeSol(
  s: PlanState,
  prep: ArbFeeSolReturnPrepareResponse,
  d: Pick<PlanDeps, "api" | "unlock" | "binding" | "store" | "now" | "liveSwitch">,
  opts: { expected?: bigint } = {},
): Promise<{ state: PlanState; lamports: bigint; send: PhoenixSendResponse }> {
  // 메인넷 SOL 이체 서명이므로 시작 전송과 같은 스위치 뒤에 둔다(#180 리뷰). 스위치가 꺼져 있으면 언제나 닫힘
  if (!mainnetFeeSolAllowed({ mode: s.mandate.mode, liveSwitch: d.liveSwitch === true })) throw new PlanFlowError("fee_return_unavailable", "switch_off");
  // 잠금은 기록 읽기·쓰기에만 쓴다(생체 인증·네트워크를 잠금 안에서 기다리지 않는다, withPlanLock 설명·#180 리뷰 3).
  // (가) 잠금 안: 저장된 최신 기록으로 상한·금액을 정하고 그 금액을 돌려받은 누적에 먼저 예약한다(다른 탭·예전 화면 상태로 두 번 반환해도 합계가 상한을 넘지 않게)
  const { s: s1, v, lamports } = await withPlanLock(() => reserveFeeReturn(s, prep, d, opts.expected));
  // 예약 되돌리기: 보내지 않은 것이 확실할 때만(전송 전 실패·서버가 보내지 않았다고 답함). 전송 중 예외는 보냈을 수 있으므로 예약을 남긴다(막는 쪽)
  const release = () => withPlanLock(() => adjustReturned(d, s1.run_id, -lamports));
  let tx: string;
  try {
    // (나) 잠금 밖: 생체 인증 → 실행 키 비밀 열기 → 이체를 금고가 만들어 서명 → 스스로 재검증
    const i = phoenixLegIndex(s1.mandate)!;
    const prf = await d.unlock();
    const secrets = await openPlanSecrets(s1, prf, d.binding);
    const phxKey = secrets.trade_keys[i];
    if (typeof phxKey !== "string") throw new PlanFlowError("fee_sol_mismatch", "key");
    const raw = hexBytes(phxKey);
    let signer: Awaited<ReturnType<typeof importPacificaSecret>>;
    try {
      signer = await importPacificaSecret(raw);
    } finally {
      raw.fill(0);
    }
    if (signer.publicKey !== v.executionKey) throw new PlanFlowError("fee_sol_mismatch", "key");
    const message = buildPhoenixFeeReturnMessage({ delegate: v.executionKey, authority: v.recipient, lamports, recentBlockhash: prep.recent_blockhash });
    tx = bytesToBase64(serializeTransaction([await signSolanaMessage(signer.privateKey, message)], message));
    const self = await verifySignedTransaction(tx, { message, signers: [v.executionKey] });
    if (!self.ok) throw new PlanFlowError("fee_return_failed", self.reason);
  } catch (e) {
    await release();
    throw e;
  }
  const send = await d.api.feeSolReturnSubmit!(s1.run_id, { execution_key: v.executionKey, lamports: lamports.toString(), transaction: tx });
  // (다) 서버가 보내지 않았다고 답하면 예약을 되돌린다. 보냈다는 답은 서버 값이다(남는 위험: 인계서 — 받는 쪽은 메인 지갑으로 고정)
  if (send.status !== "sent") {
    await release();
    return { state: s1, lamports, send };
  }
  const state = storedRun(await d.store.load(), s1.run_id) ?? s1;
  return { state, lamports, send };
}

/** 반환 예약(잠금 안에서 부른다): 최신 기록으로 대조·금액 계산 → 돌려받은 누적에 금액을 더해 저장 */
async function reserveFeeReturn(
  s0: PlanState,
  prep: ArbFeeSolReturnPrepareResponse,
  d: Pick<PlanDeps, "api" | "store" | "now">,
  expected: bigint | undefined,
): Promise<{ s: PlanState; v: PastFeeSolView; lamports: bigint }> {
  const nowS = nowSec(d.now());
  const b = await d.store.load();
  // 화면이 가진 상태가 아니라 금고에 저장된 최신 기록으로 상한을 정한다
  const s = storedRun(b, s0.run_id);
  if (!s || !sameVersion(s, s0)) throw new PlanFlowError("stale_state");
  if (planMayBeOpen(s, nowS)) throw new PlanFlowError("active_run");
  const v = pastFeeSolView(s, nowS);
  if (!v) throw new PlanFlowError("fee_return_unavailable", "no_fee_sol");
  if (prep.execution_key !== v.executionKey) throw new PlanFlowError("fee_sol_mismatch", "execution_key");
  const lamports = feeReturnAmount(v, BigInt(prep.balance_lamports));
  if (lamports <= 0n) throw new PlanFlowError("fee_return_nothing");
  // 화면이 보여 준 금액과 다르면(그 사이 다른 탭이 반환·영수증 갱신) 서명하지 않고 다시 그리게 한다(규칙 3: 보여 준 값 = 서명 값)
  if (expected !== undefined && expected !== lamports) throw new PlanFlowError("stale_state", "amount");
  if (!d.api.feeSolReturnSubmit) throw new PlanFlowError("fee_return_unavailable", "no_server_route");
  const prev = BigInt(s.fee_sol!.returned_lamports ?? "0");
  const reserved: PlanState = { ...s, fee_sol: { ...s.fee_sol!, returned_lamports: (prev + lamports).toString() } };
  await d.store.save(withRun(b, reserved));
  return { s: reserved, v, lamports };
}

/** 돌려받은 누적을 delta만큼 바꾼다(잠금 안에서 부른다). 0 아래로는 내리지 않는다 */
async function adjustReturned(d: Pick<PlanDeps, "store">, runId: string, delta: bigint): Promise<void> {
  const b = await d.store.load();
  const stored = storedRun(b, runId);
  if (!stored?.fee_sol) return;
  const next = BigInt(stored.fee_sol.returned_lamports ?? "0") + delta;
  await d.store.save(withRun(b, { ...stored, fee_sol: { ...stored.fee_sol, returned_lamports: (next > 0n ? next : 0n).toString() } }));
}
