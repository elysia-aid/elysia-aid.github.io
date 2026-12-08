import {
  ARB_MANDATE_FORMAT,
  ARB_MANDATE_VERSION,
  ArbMandate,
  ArbPlanStatus,
  checkArbMandate,
  compareDecimal,
  decimalToUnits,
  isPhoenixVenue,
  unitsToDecimal,
  type ArbExchangePosition,
  type ArbMandateFailure,
  type ArbMandateInput,
  type ArbMode,
  type ArbPlanEndChoice,
} from "@elysia-aid/shared";
import { EnclaveResponse, bytesToHex, feeReturnMacMessage } from "@elysia-aid/shared/enclave";
import { randomBytes } from "../b64.js";
import { emptyLedger, handleRevokeResponse, sealRunBundle, startRevoke, VaultSealError, withRevokeRequested } from "../enclave/index.js";
import type { ArbPlanApi } from "./api.js";
import type { FeeSolSender } from "./fee-sol.js";
import { newLegTradeKeys } from "./keys.js";
import { receiptForCheck, verifyUsageReceipt, type VerifiedReceipt } from "./receipt.js";
import { buildPlanScope, type PlanConnected } from "./scope.js";
import { grantsOf, openPlanSecrets, planActive, runRegistry, withRun, type PlanBook, sealPlanSecrets, stateReceipt, type PlanBinding, type PlanSecrets, type PlanState, type PlanStore } from "./state.js";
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
  | "relay_failed";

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
  connected: PlanConnected;
  now: () => number;
  allowlist?: PlanAllowlistGate;
  /**
   * 다리별 거래소 현재 포지션: 금고가 그 거래소에 직접 만든 조회(공개 주소 기준)의 결과만 넣는다. 서버·BAS가 준 값을 넣지 않는다.
   * 지금 금고 빌드에는 조회 경로가 없다(E6·E8). 없으면 재봉인을 하지 않는다
   */
  positions?: (legs: readonly { venue: string; market: string; side: "long" | "short" }[]) => Promise<[ArbExchangePosition, ArbExchangePosition]>;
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
  const key = (s: PlanState) => JSON.stringify([s.mandate.serial, s.boot_id, s.secrets.iv, s.revoke, s.end_choice, s.status, s.grants.length]);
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
      if (!sent && other && planActive(other, nowS)) throw new PlanFlowError("active_run");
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
    if (other && planActive(other, nowS)) {
      const kept: PlanState = sent ? s : { ...s, status: "open_failed", open_error: `${NOT_SENT}superseded` };
      await d.store.save({ v: 1, current: other, past: trimPast([...past, kept], nowS), used_run_ids: used });
      if (!sent) throw new PlanFlowError("active_run");
      return kept;
    }
    await d.store.save({ v: 1, current: s, past: trimPast([...past, ...(other ? [other] : [])], nowS), used_run_ids: used });
    return s;
  });
}

/** 지난 실행을 16개로 줄일 때 살아 있을 수 있는 실행(철회 비밀)은 빼지 않고, 끝난 것 중 오래된 것부터 뺀다(#131 리뷰) */
function trimPast(past: PlanState[], nowS: number): PlanState[] {
  const out = [...past];
  while (out.length > 16) {
    const i = out.findIndex((p) => !planActive(p, nowS));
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

const revokeRank = (r: PlanState["revoke"]) => (r === null ? 0 : r.state === "unconfirmed" ? 1 : 2);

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
  /** approveAllowlist: 화면에 보인 허용 목록(버전·요약값)과 사용자가 확인했다는 표시. 바뀐 목록이면 없거나 다르면 거부 */
  opts: { approveAllowlist?: { version: number; digest: string }; reviewedAtS?: number } = {},
): Promise<PlanState> {
  // 화면에 보인 기간·만료 그대로 봉인한다(규칙 3): 화면을 그린 시각(reviewedAtS)을 위임장 발급 시각으로 쓴다.
  // 화면이 오래 열려 있었으면(60초 초과) 막고 다시 그리게 한다(보인 것보다 늦은 만료를 서명하지 않게)
  const reviewedAtS = opts.reviewedAtS ?? nowSec(d.now());
  if (Math.abs(nowSec(d.now()) - reviewedAtS) > REVIEW_MAX_AGE_S) throw new PlanFlowError("review_stale");
  const review = buildPlanScope(raw, { mode: d.mode, nowS: reviewedAtS, connected: d.connected, accepted });
  if (!review.approvable || !review.params || !review.draft) throw new PlanFlowError("not_approvable");
  const book = await d.store.load();
  // 살아 있을 수 있는 실행(지난 실행 포함)이 있으면 새 예산을 받지 않는다: 금고 기록(철회 확인·탈출 만료)으로만 판단
  if (runRegistry(book, nowSec(d.now())).active.length > 0) throw new PlanFlowError("active_run");
  // 허용 목록이 바뀌었으면(운영 결정 1번) 화면에 보인 목록과 지금 목록이 같고 사용자가 확인했을 때만, 계획과 같은 생체 인증 1회로 승인한다
  const pendingList = d.allowlist?.pending() ?? null;
  const shown = opts.approveAllowlist;
  if (pendingList && (!shown || shown.version !== pendingList.list.version || shown.digest !== pendingList.digest)) {
    throw new PlanFlowError("allowlist_approval_required");
  }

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
  const keys = await newLegTradeKeys(venues);
  // 생체 인증이 오래 걸렸어도 다시 본다(보인 window와 봉인 window가 같아야 한다)
  if (Math.abs(nowSec(d.now()) - reviewedAtS) > REVIEW_MAX_AGE_S) throw new PlanFlowError("review_stale");
  const issued = reviewedAtS;
  const scope = buildPlanScope(raw, { mode: d.mode, nowS: issued, connected: d.connected, accepted, feePayers: [keys[0].publicKey, keys[1].publicKey], issuedAtS: issued });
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
        trade_keys: [keys[0].hex, keys[1].hex],
        check: { runs: { active: [...registry.active], used: [...registry.used] }, exchange_positions: null, previous_run_id: null, previous_exit_expires_s: null, last_receipt: null, previous_exit_allowance: null },
        fee_return: phx !== null,
      },
      emptyLedger(),
      d.now(),
    ),
  );

  const secrets = await sealPlanSecrets({ trade_keys: [keys[0].hex, keys[1].hex], ledger: sealed.ledger, fee_return_secret: sealed.fee_return_secret }, prf, d.binding, review.draft.plan_id, runId);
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
    let res: Awaited<ReturnType<FeeSolSender["send"]>>;
    try {
      res = await d.feeSol.send({ to, lamports: scope.feeSolLamports, virtual: mandate.params.legs[phx].venue === "mock-phoenix" });
    } catch {
      res = { ok: false, reason: "failed" };
    }
    if (!res.ok) {
      // 거절·준비 안 됨: 지갑이 아무것도 보내지 않았다 → 기록을 되돌린다.
      // 실패(failed): 지갑이 보낸 뒤 실패를 돌려줬을 수 있다 → 실행 키(SOL을 되찾을 비밀)를 잃지 않게 past에 남긴다.
      // 어느 쪽이든 봉인 묶음은 금고 밖으로 나가지 않았으므로 이 실행은 활성이 아니다(NOT_SENT)
      // 기록 전체를 되돌리지 않고 이 실행만 뺀다(그 사이 다른 탭이 저장한 것은 그대로 둔다)
      await dropOwnRun(d, state.run_id, prevCurrentId, res.reason === "failed" ? { ...state, status: "open_failed", open_error: `${NOT_SENT}fee_sol_failed` } : null);
      throw new PlanFlowError(res.reason === "cancelled" ? "fee_sol_cancelled" : res.reason === "not_available" ? "fee_sol_not_available" : "fee_sol_failed");
    }
    state = { ...state, fee_sol: { lamports: scope.feeSolLamports.toString(), to, signature: res.signature, skipped: res.signature === null } };
    await save(state);
  }

  // 넘기기 직전에 opening으로 저장한다. 여기부터는 enclave에서 열렸을 수 있으므로 탈출 만료·철회 확인 전에는 활성이다
  state = { ...state, status: "opening" };
  await save(state);
  state = await finishOpen(state, () => d.api.open(state.plan_id, sealed.sealed));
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
export async function resealPlan(state: PlanState, positions: readonly [ArbExchangePosition, ArbExchangePosition], d: PlanDeps): Promise<PlanState> {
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
  const prf = await d.unlock();
  const secrets = await openPlanSecrets(state, prf, d.binding);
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
  out = await finishOpen(out, () => d.api.open(state.plan_id, sealed.sealed));
  await saveRun(d, opening, out);
  return out;
}

// ── 철회 ─────────────────────────────────────────────────────────

/**
 * 철회: **생체 인증** → 비밀 열기 → 지금 부팅 증명 → 철회 요청(이 부팅으로 봉인한 가장 큰 일련번호부터) → enclave 확인 응답 검증.
 * 증명에 묶인 키로 서명한 이 요청의 확인 응답이 있어야만 confirmed. 그 밖(재부팅으로 이 부팅에 봉인 없음·거부·서명 오류·중계 실패)은
 * unconfirmed로 남기고 화면이 "철회 확인 안 됨"을 보인다. 어느 경우든 금고 기록은 이 실행을 철회 시작으로 표시해 다시 봉인하지 않는다.
 */
export async function revokePlan(state: PlanState, d: PlanDeps): Promise<PlanState> {
  await assertKnownRun(d, state);
  const prf = await d.unlock();
  const secrets = await openPlanSecrets(state, prf, d.binding);
  let ledger = secrets.ledger;
  let result: NonNullable<PlanState["revoke"]>;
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
          continue;
        }
        result = { state: "unconfirmed", at_ms: d.now(), reason: o.reason };
        break;
      }
    }
  }
  const out: PlanState = {
    ...state,
    status: result.state === "confirmed" ? "revoked" : state.status,
    revoke: result,
    secrets: await sealPlanSecrets({ ...secrets, ledger }, prf, d.binding, state.plan_id, state.run_id),
  };
  return saveRevoke(d, state, out);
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
