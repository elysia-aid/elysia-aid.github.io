import {
  ARB_PLAN_END_CHOICES,
  ARB_POLICY,
  ArbPlanDraft,
  microToUsdc,
  usdcToMicro,
  type ArbExchangePosition,
  type ArbFeeSolReturnPrepareResponse,
  type ArbPlanEndChoice,
  type ArbPlanStatus,
  type ArbVenue,
} from "@elysia-aid/shared";
import { errorText, h, mount } from "../dom.js";
import { fmtDateTime, t, type MsgKey } from "../i18n/index.js";
import { lamportsToSol } from "../phoenix/sol-return.js";
import {
  confirmNotOpened,
  endPlan,
  feeReturnAmount,
  loadPositions,
  pastFeeSolRuns,
  PlanFlowError,
  refreshStatus,
  remainingShares,
  requestFeeReturn,
  resealAllowance,
  resealPlan,
  returnPastFeeSol,
  revokePlan,
  type PastFeeSolView,
  type PlanDeps,
  type ResealLeg,
} from "../plan/flow.js";
import { isCexKeyVenue } from "../plan/scope.js";
import { confirmedNotOpenedRuns, displayRun, planActive, planNeverSent, stateReceipt, type PlanBook, type PlanState } from "../plan/state.js";
import { connectedWalletNote } from "./phoenix-order.js";
import { flowErrorText } from "./plan-approve.js";

/**
 * 거래소에 지울 키가 없는 가상 거래소(철회 확인 안 됨 화면의 키 삭제 안내, 이슈 #164). 거래소를 더하면 이 표에도 적어야 컴파일된다.
 * shared 기능표(`ARB_VENUE_CAPABILITIES`의 `kind: "mock"`)와 같은지는 시험(plan-screen.test.ts)이 대조한다.
 * 기능표를 직접 가져오지 않는 것은 그 표의 근거 문장(내부 문서 경로)이 금고 번들에 들어가 공개본 번들과 달라지기 때문이다
 */
export const VIRTUAL_VENUE: Readonly<Record<ArbVenue, boolean>> = Object.freeze({
  "mock-cex-a": true,
  "mock-cex-b": true,
  "mock-dex": true,
  "mock-phoenix": true,
  mexc: false,
  pacifica: false,
  "pacifica-testnet": false,
  phoenix: false,
  bybit: false,
  "bybit-testnet": false,
});

/** 실행의 모든 다리가 가상 거래소면 true(거래소에서 지울 키가 없다). 표에 없는 거래소는 false(키 삭제 안내를 보인다) */
export function runHasNoExchangeKey(legs: readonly { venue: string }[]): boolean {
  return legs.every((l) => Object.prototype.hasOwnProperty.call(VIRTUAL_VENUE, l.venue) && VIRTUAL_VENUE[l.venue as ArbVenue] === true);
}

/**
 * 화면 #/plan: 지금 자동 아비트리지 실행(이슈 #131 할 일 2~4).
 *
 * 순서: (철회 결과) → (재부팅이면 재봉인 칸) → 실행 중(G5) 또는 종료(G6) → 수수료 SOL → 출금(G7, 화면 연결까지).
 * - 영수증은 봉인 때 증명받은 서명 키로 검증한 것만 보인다(refreshStatus). 금액·거래 수·갭은 BAS 보고값이다.
 * - 철회는 enclave가 서명한 확인 응답이 있어야 "철회됨". 아니면 "철회 확인 안 됨"을 그대로 보인다.
 * - 재봉인: 마지막 영수증 값·시각과 "그 뒤 사용량은 모름", 새 일련번호 탈출 전용(남은 예산 0), 다리별 탈출 허용 계산을 보이고 생체 인증.
 * - 종료: 남은 공유 다리 실행 몫·손절을 보이고 청산 / 손절 취소 / 그대로 두기를 생체 인증으로 고른다(고르기 전까지 손절 유지).
 * 서버가 준 글자는 textContent로만 넣는다(dom.ts).
 */

const venueLabel = (venue: string) => {
  if (venue === "phoenix" || venue === "mock-phoenix") return t("plan.venue.phoenix");
  if (venue === "pacifica" || venue === "pacifica-testnet") return t("plan.venue.pacifica");
  if (venue === "bybit") return t("plan.venue.bybit");
  if (venue === "bybit-testnet") return t("plan.venue.bybitTestnet");
  if (venue === "mexc") return t("plan.venue.mexc");
  return t("plan.venue.virtual");
};
const sideName = (s: string) => t(s === "long" ? "plan.leg.long" : "plan.leg.short");

function leftText(seconds: number): string {
  const s = Math.max(0, seconds);
  return t("plan.run.left", { h: Math.floor(s / 3600), m: Math.floor((s % 3600) / 60) });
}

function receiptView(s: PlanState, rejected: boolean): HTMLElement {
  const r = stateReceipt(s);
  return h(
    "div",
    { class: "plan-receipt", id: "plan-receipt" },
    h("p", { class: "muted small" }, t("plan.receipt.title")),
    rejected && h("p", { class: "bad small", id: "plan-receipt-rejected" }, t("plan.receipt.rejected")),
    r
      ? h(
          "div",
          { id: "plan-receipt-body", "data-seq": String(r.seq) },
          h("p", { class: "small" }, t("plan.receipt.at", { at: fmtDateTime(r.issued_at_s * 1000), seq: r.seq, serial: r.serial })),
          ...r.legs.map((l) =>
            h(
              "p",
              { class: "small mono", "data-venue": l.venue },
              t("plan.receipt.leg", {
                venue: venueLabel(l.venue),
                market: l.market,
                side: sideName(l.side),
                entry: l.entry_qty,
                exit: l.exit_qty,
                stop: l.stop_reserved_qty,
                baseline: l.baseline_trigger ?? t("plan.receipt.noBaseline"),
                spent: l.spent_notional_usdc,
              }),
            ),
          ),
        )
      : h("p", { class: "small", id: "plan-receipt-none" }, t("plan.receipt.none")),
  );
}

/** G5 실행 중 */
function runningView(s: PlanState, st: ArbPlanStatus | null, nowMs: number): HTMLElement {
  const w = s.mandate.params.window;
  const nowS = Math.floor(nowMs / 1000);
  const long = s.mandate.params.legs.find((l) => l.side === "long")!;
  const short = s.mandate.params.legs.find((l) => l.side === "short")!;
  const loss = s.mandate.params.stop.run_loss_limit_usdc;
  const progress = h("progress", { id: "plan-progress", max: String(w.entry_expires_s - w.entry_start_s), value: String(Math.min(Math.max(nowS - w.entry_start_s, 0), w.entry_expires_s - w.entry_start_s)) });
  return h(
    "div",
    { id: "plan-running" },
    h("h2", {}, t("plan.run.title", { left: leftText(w.entry_expires_s - nowS) })),
    progress,
    s.mandate.entry === "exit_only" && h("p", { class: "warn small", id: "plan-exit-only" }, t("plan.run.exitOnly")),
    h(
      "div",
      { class: "plan-run-card" },
      h("p", {}, h("strong", {}, long.market === short.market ? long.market : `${long.market} / ${short.market}`)),
      h("p", { id: "plan-run-legs" }, t("plan.run.legs", { long: venueLabel(long.venue), short: venueLabel(short.venue) })),
      h(
        "dl",
        { class: "kv" },
        h("dt", {}, t("plan.run.gap")),
        h("dd", { id: "plan-gap-now" }, st?.gap_pct_now != null ? t("plan.run.gapValue", { gap: st.gap_pct_now }) : t("plan.run.unknown")),
        h("dt", {}, t("plan.run.fees")),
        h("dd", { id: "plan-fees" }, st ? `${st.fees_usdc} USDC` : t("plan.run.unknown")),
        h("dt", {}, t("plan.run.maxLoss")),
        h("dd", { id: "plan-run-max-loss" }, stateReceipt(s) ? t("plan.run.withinPlan", { loss }) : t("plan.run.noReceipt", { loss })),
      ),
    ),
  );
}

/** 실행의 거래소 키 다리 이름(Bybit·MEXC). 없으면 빈 목록 */
function cexVenueNames(s: PlanState): string[] {
  return [...new Set(s.mandate.params.legs.filter((l) => isCexKeyVenue(l.venue)).map((l) => venueLabel(l.venue)))];
}

/** 재봉인 칸: 마지막 영수증·모르는 사용량·탈출 허용 계산·생체 인증 */
function resealView(s: PlanState, legs: ResealLeg[] | null, why: "ok" | "no_receipt" | "no_positions", onReseal: (cexConfirmed: boolean) => void): HTMLElement {
  const r = stateReceipt(s);
  // CEX 다리: 같은 키를 봉인 전에 다시 탐침한다. MEXC는 출금·IP를 조회할 수 없어 재봉인마다 거래소 화면 확인을 다시 받는다
  const hasCex = cexVenueNames(s).length > 0;
  const mexc = s.mandate.params.legs.some((l) => l.venue === "mexc");
  const confirm = h("input", { type: "checkbox", id: "plan-reseal-cex-confirm" }) as HTMLInputElement;
  return h(
    "div",
    { class: "card warn-card", id: "plan-reseal" },
    h("h3", {}, t("plan.reseal.title")),
    h("p", { class: "small" }, t("plan.reseal.why")),
    r ? h("p", { class: "small", id: "plan-reseal-last" }, t("plan.reseal.last", { at: fmtDateTime(r.issued_at_s * 1000), serial: r.serial })) : h("p", { class: "bad small", id: "plan-reseal-no-receipt" }, t("plan.reseal.noReceipt")),
    why === "no_positions" && h("p", { class: "bad small", id: "plan-reseal-no-positions" }, t("plan.reseal.noPositions")),
    legs &&
      h(
        "div",
        { id: "plan-reseal-allowance" },
        h("p", { class: "small", id: "plan-reseal-budget0" }, t("plan.reseal.budget0", { serial: s.mandate.serial + 1 })),
        ...legs.map((l, i) =>
          h(
            "p",
            { class: "small mono", id: `plan-reseal-leg-${i}`, "data-allowance": l.allowance },
            t("plan.reseal.leg", { venue: venueLabel(l.venue), market: l.market, side: sideName(l.side), room: l.room, entry: l.entry, exit: l.exit, stop: l.stop, granted: l.granted, position: l.position, allowance: l.allowance }),
          ),
        ),
        legs.some((l) => l.shared) && h("p", { class: "warn small", id: "plan-reseal-shared" }, t("plan.reseal.shared")),
        h("p", { class: "muted small" }, t("plan.reseal.newBudget")),
      ),
    hasCex && h("p", { class: "muted small", id: "plan-reseal-cex-note" }, t("plan.reseal.cexNote")),
    mexc && h("label", { class: "check small" }, confirm, " ", t("plan.reseal.cexConfirm")),
    h("button", { id: "plan-reseal-btn", disabled: why !== "ok" || !legs, onclick: () => onReseal(confirm.checked) }, t("plan.reseal.btn")),
    h("div", { class: "small", id: "plan-reseal-result", role: "status" }),
  );
}

/** G6 종료 요약 + 남은 공유 다리 + 선택 */
function endView(s: PlanState, st: ArbPlanStatus | null, canChoose: boolean, onChoose: (c: ArbPlanEndChoice) => void): HTMLElement {
  const shares = remainingShares(stateReceipt(s));
  let net = "—";
  try {
    if (st) {
      const g = st.gap_captured_usdc.startsWith("-") ? -usdcToMicro(st.gap_captured_usdc.slice(1)) : usdcToMicro(st.gap_captured_usdc);
      const n = g - usdcToMicro(st.fees_usdc);
      net = `${n < 0n ? `-${microToUsdc(-n)}` : microToUsdc(n)} USDC`;
    }
  } catch {
    net = "—";
  }
  const choiceKey: Record<ArbPlanEndChoice, MsgKey> = { close: "plan.end.close", cancel_stop: "plan.end.cancelStop", keep: "plan.end.keep" };
  return h(
    "div",
    { id: "plan-end" },
    h("div", { class: "plan-done-mark", "aria-hidden": "true" }, "✓"),
    h("h2", {}, t("plan.end.title")),
    h(
      "dl",
      { class: "kv", id: "plan-summary" },
      h("dt", {}, t("plan.end.trades")),
      h("dd", { id: "plan-trades" }, st ? String(st.trades) : "—"),
      h("dt", {}, t("plan.end.gap")),
      h("dd", { id: "plan-gap-captured" }, st ? `${st.gap_captured_usdc} USDC` : "—"),
      h("dt", {}, t("plan.end.fees")),
      h("dd", { id: "plan-end-fees" }, st ? `${st.fees_usdc} USDC` : "—"),
      h("dt", {}, t("plan.end.net")),
      h("dd", { id: "plan-net" }, net),
    ),
    st && h("p", { class: st.positions_closed ? "ok small" : "warn small", id: "plan-closed" }, t(st.positions_closed ? "plan.end.closed" : "plan.end.open")),
    h("p", { class: "muted small" }, t("plan.end.reported")),
    shares.length > 0 &&
      h(
        "div",
        { id: "plan-end-shares" },
        h("p", { class: "small" }, h("strong", {}, t("plan.end.shares"))),
        ...shares.map((x) => h("p", { class: "small mono" }, t("plan.end.share", { venue: venueLabel(x.venue), market: x.market, side: sideName(x.side), open: x.open, stop: x.stop }))),
        h("p", { class: "warn small", id: "plan-end-keep-stops" }, t("plan.end.keepStops")),
      ),
    s.end_choice
      ? h("p", { class: "ok small", id: "plan-end-chosen", "data-choice": s.end_choice }, t(`plan.end.chosen.${s.end_choice}` as MsgKey))
      : canChoose &&
          h(
            "div",
            { id: "plan-end-choices" },
            ...ARB_PLAN_END_CHOICES.map((c) => h("button", { class: c === "close" ? "" : "secondary", id: `plan-end-${c}`, onclick: () => onChoose(c) }, t(choiceKey[c]))),
          ),
    canChoose && h("p", { class: "muted small", id: "plan-end-not-enforced" }, t("plan.end.notEnforced")),
    h("div", { class: "small", id: "plan-end-result", role: "status" }),
  );
}

/** 수수료 SOL(E-2): 보낸 양, 반환 누적(영수증), 실행 키 잔고(BAS), 반환 버튼(건마다 생체 인증) */
function feeView(s: PlanState, st: ArbPlanStatus | null, ended: boolean, onReturn: (lamports: bigint) => void): HTMLElement | false {
  if (!s.fee_sol) return false;
  // 반환 누적은 이 실행의 Phoenix 다리(위임장과 같은 거래소·마켓) 영수증 값만
  const phxLeg = s.mandate.params.legs.find((l) => l.phoenix_account);
  const returned = stateReceipt(s)?.legs.find((l) => phxLeg && l.venue === phxLeg.venue && l.market === phxLeg.market && l.side === phxLeg.side)?.fee_returned_lamports ?? "0";
  const sent = BigInt(s.fee_sol.lamports);
  // 반환 금액에는 BAS가 보고한 실행 키 잔고가 들어간다(금고에 체인 조회 경로가 아직 없다, E6). 검사 근거로 쓰지 않는다:
  // 금고 기록(보낸 양 − 영수증 반환 누적)이 상한이고, 수령처는 위임장의 메인 지갑으로 MAC에 묶이며, enclave가 상한을 다시 강제한다.
  // 금액은 버튼에 보이고 건마다 생체 인증을 받는다
  const balance = st?.fee_sol_balance_lamports != null ? BigInt(st.fee_sol_balance_lamports) : null;
  // 반환 가능 양: 잔고 − 반환 이체 수수료(5,000), 보낸 양 − 반환 누적 이하
  const room = sent - BigInt(returned);
  const want = balance !== null ? balance - 5_000n : 0n;
  const lamports = want < room ? want : room;
  return h(
    "div",
    { class: "plan-fee", id: "plan-fee" },
    h("p", { class: "small" }, h("strong", {}, t("plan.fee.title"))),
    h("p", { class: "small", id: "plan-fee-sent" }, s.fee_sol.skipped ? t("plan.fee.skipped") : t("plan.fee.sent", { sol: lamportsToSol(sent) })),
    !s.fee_sol.skipped && h("p", { class: "small", id: "plan-fee-returned" }, t("plan.fee.returned", { sol: lamportsToSol(BigInt(returned)) })),
    !s.fee_sol.skipped && balance !== null && h("p", { class: "small", id: "plan-fee-balance" }, t("plan.fee.balance", { sol: lamportsToSol(balance) })),
    // 반환은 계획이 끝난 뒤에만(E-2). 실행 중에는 손절·탈출 수수료로 남겨 둔다(enclave도 열린 포지션이면 거부)
    ended && !s.fee_sol.skipped && lamports > 0n && h("button", { class: "secondary", id: "plan-fee-return-btn", onclick: () => onReturn(lamports) }, t("plan.fee.return", { sol: lamportsToSol(lamports) })),
    h("div", { class: "small", id: "plan-fee-result", role: "status" }),
  );
}

/**
 * 지난 실행·전송 실패 실행의 수수료 SOL 반환(#180). 금고 기록(pastFeeSolRuns)에 상한이 남은 실행만 보인다.
 * 1) 잔고 확인(서버 조회, 실행 키를 금고 기록과 대조) → 받는 곳·잔고·금액을 보인다 → 2) 생체 인증으로 돌려받기(금고가 이체를 만든다).
 */
function pastFeeSection(book: PlanBook, d: PlanDeps, nowS: number): HTMLElement | false {
  // 메인넷 스위치가 꺼진 빌드에서는 보이지 않는다(returnPastFeeSol도 다시 막는다)
  if (d.liveSwitch !== true) return false;
  const runs = pastFeeSolRuns(book, nowS);
  if (!runs.length) return false;
  return h(
    "section",
    { class: "card", id: "plan-past-fee" },
    h("h3", {}, t("plan.past.title")),
    h("p", { class: "muted small" }, t("plan.past.note")),
    ...runs.map((v, i) => pastFeeRow(v, i, d)),
  );
}

function pastFeeRow(v: PastFeeSolView, i: number, d: PlanDeps): HTMLElement {
  const out = h("div", { class: "small", id: `plan-past-fee-result-${i}`, role: "status" });
  const review = h("div", { id: `plan-past-fee-review-${i}` });
  const fail = (e: unknown) => {
    out.className = "bad small";
    out.textContent = flowErrorText(e);
  };
  const check = h(
    "button",
    {
      class: "secondary",
      id: `plan-past-fee-check-${i}`,
      onclick: async () => {
        out.textContent = "";
        review.replaceChildren();
        if (!d.api.feeSolReturnPrepare) {
          out.className = "muted small";
          out.textContent = t("plan.past.unavailable");
          return;
        }
        let prep: ArbFeeSolReturnPrepareResponse;
        try {
          prep = await d.api.feeSolReturnPrepare(v.run.run_id, v.executionKey);
        } catch (e) {
          return fail(e);
        }
        // 서버 값은 잔고·blockhash만 쓴다. 실행 키가 다르면 보이지도 않는다(returnPastFeeSol도 다시 거부한다)
        if (prep.execution_key !== v.executionKey) return fail(new PlanFlowError("fee_sol_mismatch", "execution_key"));
        const lamports = feeReturnAmount(v, BigInt(prep.balance_lamports));
        review.replaceChildren(
          h("p", { class: "small mono", id: `plan-past-fee-to-${i}` }, t("plan.past.review", { to: v.recipient, balance: lamportsToSol(BigInt(prep.balance_lamports)) })),
          lamports > 0n
            ? h(
                "button",
                {
                  id: `plan-past-fee-return-${i}`,
                  "data-lamports": lamports.toString(),
                  onclick: async (ev: Event) => {
                    const btn = ev.currentTarget as HTMLButtonElement;
                    btn.disabled = true;
                    try {
                      // 화면이 보여 준 금액을 넘긴다. 저장된 기록으로 다시 계산한 금액과 다르면 서명하지 않는다
                      const r = await returnPastFeeSol(v.run, prep, d, { expected: lamports });
                      // 보냈으면 이 행은 예전 상한을 들고 있으므로 다시 누를 수 없게 둔다(다시 열면 저장된 기록으로 새로 그린다)
                      if (r.send.status === "sent") (check as HTMLButtonElement).disabled = true;
                      else btn.disabled = false;
                      out.className = r.send.status === "sent" ? "ok small" : "bad small";
                      out.textContent = r.send.status === "sent" ? t("plan.past.done", { sol: lamportsToSol(r.lamports) }) : t("plan.past.failed", { detail: r.send.detail ?? r.send.status });
                    } catch (e) {
                      btn.disabled = false;
                      fail(e);
                    }
                  },
                },
                t("plan.past.return", { sol: lamportsToSol(lamports) }),
              )
            : h("p", { class: "muted small" }, t("plan.flow.fee_return_nothing")),
        );
      },
    },
    t("plan.past.check"),
  );
  return h(
    "div",
    { class: "plan-past-fee-run", id: `plan-past-fee-${i}`, "data-run": v.run.run_id, "data-room": v.room.toString() },
    h("p", { class: "small mono" }, t("plan.past.run", { run: `${v.run.run_id.slice(0, 16)}…`, sent: lamportsToSol(v.sent), returned: lamportsToSol(v.returned), room: lamportsToSol(v.room) })),
    check,
    review,
    out,
  );
}

/**
 * 열기 실패 실행의 "열리지 않았음 확인"(운영 결정 2026-12-09 (b)): 해제 예정 시각(탈출 만료)을 보이고,
 * 거래소에서 주문·포지션이 없음을 확인했다는 체크 뒤 생체 인증으로 서버에 보낸다
 */
function notOpenedView(s: PlanState, onConfirm: (checked: boolean) => void): HTMLElement {
  const box = h("input", { type: "checkbox", id: "plan-not-opened-check" }) as HTMLInputElement;
  const btn = h("button", { class: "secondary", id: "plan-not-opened-btn", disabled: true, onclick: () => onConfirm(box.checked) }, t("plan.notOpened.btn")) as HTMLButtonElement;
  box.addEventListener("change", () => (btn.disabled = !box.checked));
  return h(
    "div",
    { class: "card warn-card", id: "plan-not-opened" },
    h("p", { class: "small", id: "plan-not-opened-hold" }, t("plan.notOpened.hold", { at: fmtDateTime(s.mandate.params.window.exit_expires_s * 1000), hours: (ARB_POLICY.maxEntryWindowSec + ARB_POLICY.maxExitGraceSec + 3600) / 3600 })),
    h("label", { class: "small" }, box, " ", t("plan.notOpened.check")),
    h("p", { class: "warn small" }, t("plan.notOpened.risk")),
    btn,
    h("div", { class: "small", id: "plan-not-opened-result", role: "status" }),
  );
}

/**
 * "열리지 않았음 확인"했지만 탈출 만료 전인 실행(지난 실행 포함)마다 철회 버튼(리뷰): 확인이 틀려 서명기에서 열려 있었다면
 * 새 계획을 승인한 뒤에도 철회할 수 있어야 한다(규칙 12 "언제든 철회")
 */
function notOpenedRevokeList(book: PlanBook, nowMs: number, rerender: () => void, d: PlanDeps): HTMLElement | false {
  const runs = confirmedNotOpenedRuns(book, Math.floor(nowMs / 1000));
  if (runs.length === 0) return false;
  const out = h("div", { class: "small", id: "plan-not-opened-revoke-result", role: "status" });
  return h(
    "section",
    { class: "card warn-card", id: "plan-not-opened-runs" },
    h("p", { class: "small" }, t("plan.notOpened.listTitle")),
    ...runs.map((r) =>
      h(
        "p",
        { class: "small", "data-run": r.run_id },
        t("plan.notOpened.listItem", { plan: r.plan_id, at: fmtDateTime(r.mandate.params.window.exit_expires_s * 1000) }),
        " ",
        h(
          "button",
          {
            class: "danger",
            id: `plan-not-opened-revoke-${r.run_id}`,
            onclick: (ev: Event) => {
              const btn = ev.currentTarget as HTMLButtonElement;
              btn.disabled = true;
              revokePlan(r, d).then(rerender, (e) => {
                btn.disabled = false;
                out.textContent = flowErrorText(e);
                out.className = "bad small";
              });
            },
          },
          r.revoke !== null && r.revoke.state !== "confirmed" ? t("plan.revoke.retry") : t("plan.revoke"),
        ),
      ),
    ),
    out,
  );
}

/** G7 출금(화면 연결까지. 출금 트랜잭션은 다음 이슈) */
function withdrawView(s: PlanState): HTMLElement {
  const phx = s.mandate.params.legs.find((l) => l.phoenix_account);
  const address = phx?.phoenix_account?.authority ?? null;
  return h(
    "section",
    { class: "card", id: "plan-withdraw" },
    h("h3", {}, t("plan.wd.title")),
    h("p", { class: "muted" }, t("plan.wd.from")),
    h(
      "dl",
      { class: "kv" },
      h("dt", {}, t("plan.wd.to")),
      h("dd", {}, h("strong", {}, t("plan.wd.toLabel"))),
      address && h("dt", {}, ""),
      address && h("dd", { class: "mono", id: "plan-withdraw-address" }, address),
      h("dt", {}, t("plan.wd.network")),
      h("dd", {}, t("plan.wd.networkValue")),
    ),
    address && connectedWalletNote(),
    h("p", { class: "small", id: "plan-withdraw-always" }, t("plan.wd.always")),
    h("button", { id: "plan-withdraw-btn", disabled: true }, t("plan.wd.btn")),
    h("p", { class: "muted small", id: "plan-withdraw-next" }, t("plan.wd.next")),
  );
}

/** 홈 진입 카드: 이 금고에 실행 기록이 있을 때만(자동 실행 알림도 #/plan으로 온다) */
export async function planHomeCard(go: (r: string) => void, load: () => Promise<PlanBook>, nowMs: number = Date.now()): Promise<HTMLElement | false> {
  let cur: PlanState | null = null;
  let unsure = false;
  try {
    const b = await load();
    cur = displayRun(b, Math.floor(nowMs / 1000));
    // "열리지 않았음 확인"한 실행도 탈출 만료 전에는 철회 진입점을 보인다(확인이 틀렸을 때)
    unsure = confirmedNotOpenedRuns(b, Math.floor(nowMs / 1000)).length > 0;
  } catch {
    return false;
  }
  // 살아 있을 수 있는 실행(금고 기록 기준)이면 보인다: 종료 선택 뒤에도 탈출 만료 전에는 철회할 수 있어야 한다
  if (!planActive(cur, Math.floor(nowMs / 1000)) && !unsure) return false;
  return h("section", { class: "card", id: "plan-home" }, h("p", {}, h("strong", {}, t("plan.home.running"))), h("button", { onclick: () => go("#/plan") }, t("plan.home.open")));
}

/** #/plan: 실행이 없으면 승인 대기 초안 목록 */
export async function renderPlanRun(root: HTMLElement, go: (r: string) => void, d: PlanDeps): Promise<void> {
  const book = await d.store.load();
  const s0 = displayRun(book, Math.floor(d.now() / 1000));
  // 봉인 묶음이 금고 밖으로 나간 적 없는 실행(금고 자기 기록)은 열렸을 수 없다: 실행 화면 대신 초안 목록과 안내를 보인다.
  // 그 실행의 키는 다음 승인 때 지난 기록(past)으로 보관된다
  const neverSent = s0 !== null && planNeverSent(s0);
  if (!s0 || neverSent) {
    let drafts: unknown[] = [];
    try {
      drafts = await d.api.drafts();
    } catch {
      drafts = [];
    }
    const ok = drafts.map((x) => ArbPlanDraft.safeParse(x)).flatMap((p) => (p.success ? [p.data] : []));
    return mount(
      root,
      h(
        "section",
        { class: "card", id: "plan-list" },
        h("h2", {}, t("plan.list.title")),
        neverSent && h("p", { class: "muted small", id: "plan-never-sent" }, t("plan.run.neverSent")),
        ok.length === 0 ? h("p", { class: "muted" }, t("plan.list.none")) : h("ul", {}, ...ok.map((p) => h("li", {}, h("button", { class: "link", onclick: () => go(`#/plan/${p.plan_id}`) }, `${t("plan.list.open")} · ${p.plan_id}`)))),
        h("button", { class: "secondary", onclick: () => go("#/") }, t("plan.back")),
      ),
      notOpenedRevokeList(book, d.now(), () => void renderPlanRun(root, go, d), d),
      pastFeeSection(book, d, Math.floor(d.now() / 1000)),
    );
  }
  const view = await refreshStatus(s0, d);
  let s = view.state;
  const st = view.status;
  const nowMs = d.now();

  // 재봉인 준비: 영수증·포지션(금고 조회)이 있어야 허용 수량을 계산한다
  let resealLegs: ResealLeg[] | null = null;
  let resealWhy: "ok" | "no_receipt" | "no_positions" = "ok";
  let positions: [ArbExchangePosition, ArbExchangePosition] | null = null;
  // 금고 기록으로만 판단한다(BAS 보고값을 쓰지 않는다): 철회는 탈출 만료 전이고 철회 확인이 없으면 언제나,
  // 재봉인은 그중 철회를 시작하지 않은 실행만
  const live = planActive(s, Math.floor(nowMs / 1000));
  const canReseal = live && s.revoke === null;
  if (view.rebooted && canReseal) {
    if (!stateReceipt(s)) resealWhy = "no_receipt";
    else if (!d.positions) resealWhy = "no_positions";
    else {
      try {
        positions = await loadPositions(s, d);
        resealLegs = resealAllowance(s, positions);
        if (!resealLegs) resealWhy = "no_receipt";
      } catch {
        resealWhy = "no_positions";
      }
    }
  }

  const rerender = () => void renderPlanRun(root, go, d);
  const busyRun = async (outSel: string, f: () => Promise<void>) => {
    const out = root.querySelector<HTMLElement>(outSel);
    root.querySelectorAll("button").forEach((b) => ((b as HTMLButtonElement).disabled = true));
    try {
      await f();
      rerender();
    } catch (e) {
      root.querySelectorAll("button").forEach((b) => ((b as HTMLButtonElement).disabled = false));
      if (out) {
        out.textContent = flowErrorText(e);
        out.className = "bad small";
      }
    }
  };

  // 종료 화면은 금고 기록으로만: 진입 만료 또는 철회 확인. BAS의 positions_closed는 요약 표시에만 쓴다
  const entryOver = nowMs >= s.mandate.params.window.entry_expires_s * 1000;
  const ended = entryOver || s.revoke?.state === "confirmed";
  // 철회 확인 안 됨이면 거래소 키 삭제 안내를 함께 보인다(이슈 #164 운영 결정 2). 확인 중으로 남은 기록(앱이 꺼짐)은 "다시 철회"로 이어서 확인한다
  // 가상 거래소(mock-*)만 쓰는 실행은 거래소에 지울 키가 없다
  const deleteKey = h(
    "p",
    { class: "warn small", id: "plan-revoke-delete-key" },
    t(runHasNoExchangeKey(s.mandate.params.legs) ? "plan.revoke.deleteKeyMock" : "plan.revoke.deleteKey"),
  );
  const revokeBox =
    s.revoke?.state === "confirmed"
      ? h("p", { class: "ok", id: "plan-revoked" }, t("plan.revoke.done"))
      : s.revoke?.state === "unconfirmed"
        ? h("div", { id: "plan-revoke-unconfirmed-box" }, h("p", { class: "bad", id: "plan-revoke-unconfirmed" }, t("plan.revoke.unconfirmed", { reason: s.revoke.reason ?? "-" })), deleteKey)
        : s.revoke?.state === "checking"
          ? h("div", { id: "plan-revoke-checking-box" }, h("p", { class: "warn", id: "plan-revoke-checking" }, t("plan.revoke.checkingStale")), deleteKey)
          : false;

  mount(
    root,
    h(
      "section",
      { class: "card plan-run", id: "plan-run", "data-status": s.status, "data-serial": String(s.mandate.serial) },
      h("p", { class: s.mandate.mode === "real" ? "warn real-badge" : "muted small mode-badge" }, t(s.mandate.mode === "real" ? "plan.mode.real" : "plan.mode.test")),
      revokeBox,
      s.status === "opening" && h("p", { class: "muted small", id: "plan-opening" }, t("plan.run.opening")),
      s.status === "open_failed" && h("p", { class: "bad small", id: "plan-open-failed" }, t("plan.run.openFailed", { detail: s.open_error ?? "-" })),
      s.status === "open_failed" && s.not_opened && h("p", { class: "ok small", id: "plan-not-opened-done" }, t("plan.notOpened.done", { at: fmtDateTime(s.not_opened.at_ms) })),
      s.status === "open_failed" && live && notOpenedView(s, (checked) =>
        busyRun("#plan-not-opened-result", async () => {
          s = await confirmNotOpened(s, checked, d);
        }),
      ),
      view.rebooted &&
        canReseal &&
        resealView(s, resealLegs, resealWhy, (cexConfirmed) =>
          busyRun("#plan-reseal-result", async () => {
            s = await resealPlan(s, positions!, d, { cexConfirmed });
          }),
        ),
      ended
        ? endView(s, st, entryOver, (c) =>
            busyRun("#plan-end-result", async () => {
              s = await endPlan(s, c, d);
            }),
          )
        : runningView(s, st, nowMs),
      receiptView(s, view.receiptRejected),
      live &&
        h(
          "button",
          {
            class: "danger",
            id: "plan-revoke",
            onclick: () =>
              busyRun("#plan-revoke-result", async () => {
                const out = root.querySelector<HTMLElement>("#plan-revoke-result");
                s = await revokePlan(s, d, (p) => {
                  // 서명기가 바쁘다고 답해 다시 보내는 중: "확인 중" 표시(운영 결정 2)
                  if (out) {
                    out.textContent = t("plan.revoke.checking", { n: p.retry, s: Math.ceil(p.wait_ms / 1000) });
                    out.className = "warn small";
                  }
                });
              }),
          },
          s.revoke !== null && s.revoke.state !== "confirmed" ? t("plan.revoke.retry") : t("plan.revoke"),
        ),
      live && s.revoke?.state !== "confirmed" && h("p", { class: "muted small", id: "plan-revoke-note" }, t("plan.revoke.note")),
      // 거래소 키 다리(Bybit·MEXC): 거래소에서 그 키를 지우는 방법도 안내한다(규칙 12 "CEX는 거래소에서 그 키를 지우는 방법도 안내")
      live && cexVenueNames(s).length > 0 && h("p", { class: "warn small", id: "plan-revoke-cex-hint" }, t("plan.revoke.cexHint", { venues: cexVenueNames(s).join(", ") })),
      h("div", { class: "small", id: "plan-revoke-result", role: "status" }),
      feeView(s, st, ended, (lamports) => {
        const out = root.querySelector<HTMLElement>("#plan-fee-result")!;
        void requestFeeReturn(s, lamports, d).then(
          (r) => {
            out.textContent = r.ok ? t("plan.fee.returnDone") : t("plan.fee.returnFailed", { detail: r.detail });
          },
          (e) => {
            out.textContent = errorText(e);
          },
        );
      }),
    ),
    ended && withdrawView(s),
    notOpenedRevokeList(book, nowMs, rerender, d),
    pastFeeSection(book, d, Math.floor(nowMs / 1000)),
    h("button", { class: "secondary", onclick: () => go("#/") }, t("plan.back")),
  );
}
