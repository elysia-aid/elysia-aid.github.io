import { ArbPlanDraft, isPhoenixVenue, type ArbPlanVenue } from "@elysia-aid/shared";
import { errorText, h, mount } from "../dom.js";
import { fmtDateTime, t, type MsgKey } from "../i18n/index.js";
import { lamportsToSol } from "../phoenix/sol-return.js";
import type { AllowlistReview } from "../plan/allowlist-gate.js";
import { cexKeyIssues, cexKeyOf, cexMainAccount, dedicatedRequired, dedicatedUnconfirmed, needsScreenConfirm, runCexProbe, type CexKeyEntry, type VaultCexVerdict } from "../plan/cex-keys.js";
import { approvePlan, PlanFlowError, type PlanDeps } from "../plan/flow.js";
import { buildPlanScope, isCexKeyVenue, type CexKeyVenue, type PlanProblem, type PlanRowKey, type PlanScope } from "../plan/scope.js";
import { rehearsalRealLegs, rehearsalVault } from "../plan/rehearsal.js";
import { launchPhantom } from "./phantom-launch.js";
import { deviceKind } from "./guide.js";

/**
 * 화면 #/plan/<계획 ID>: 자동 아비트리지 계획 승인(시안 G4, 이슈 #131 할 일 1).
 *
 * - 값은 금고가 초안에서 직접 만든 범위(buildPlanScope)에서만 가져온다(규칙 3). 서버가 보낸 요약 숫자는 쓰지 않는다.
 * - 빠진 칸이 하나라도 있거나 문제가 있으면 승인 버튼을 열지 않는다(규칙 12). 정책 값으로 채운 칸은 "기본값(정책)"으로 표시한다.
 * - 공유 계정 다리는 위험(정상 운영 실행 몫, BAS 탈취 시 최대 2배, 미체결이어도 보낸 진입 수량 기준)을 보여 주고
 *   사용자가 이 화면에서 직접 체크해야 연다. 초안의 personal_reduction_accepted는 체크 기본값으로 쓰지 않는다.
 * - 최악의 경우: 강제되는 값의 최악 손실과, 강제 아닌 것(한쪽 다리 정리·BAS 탈취·정지·서명기 재부팅·미체결·장애)을 늘 보인다.
 * - 버튼 하나(생체 인증 1회)로 위임장·키·봉인·수수료 SOL(Phantom 1회)까지 한다. 취소하면 아무것도 보내지 않는다.
 * 서버가 준 글자(마켓 기호 등)는 textContent로만 넣는다(dom.ts).
 * - CEX 다리(Bybit·MEXC): 사용자가 거래소에서 만든 거래 전용 키를 이 화면에 넣는다(키 만들기 안내, BAS 출구 IP, 서브 계정 권장 D-ARB-14,
 *   MEXC 화면 확인). "키 권한 확인"으로 D39 탐침을 돌려 결과를 보이고, 통과한 키에서만 승인 버튼을 연다. 승인하면 봉인 직전에 다시 탐침한다.
 * - 전용 서브계정(사용자 결정 2026-12-14): MEXC 다리는 "이 실행만 쓰는 MEXC 전용 서브계정의 키" 체크가 필수다(손절 트리거 주문에 주문 ID가
 *   없어 공유 계정에서는 실행의 손절을 가려낼 수 없다). Bybit 다리는 "전용 서브계정" 선택 체크(기본 공유, 공유 위험 고지는 그대로).
 *   전용 다리는 개인 포지션 감소 고지 대신 "실행이 그 계정의 이 마켓 포지션 전체를 닫을 수 있음"(MEXC는 트리거 주문 전체 취소도)을 보인다.
 *   키·시크릿은 이 화면 상태에만 있고 서버·AI로 보내지 않는다(탐침 요청에는 키 이름과 서명값만 간다).
 * - 거래소가 서브계정인지 확인해 주지 않는 전용 다리(MEXC는 언제나)는 "이 실행만 쓰는 서브계정 키임을 다시 확인" 체크가 더 있어야 연다.
 *   MEXC 전용 다리는 다리 칸과 최악의 경우에 "실행이 끝난 뒤 그 계정의 이 마켓 트리거(계획) 주문 전체 취소(planorder/cancel_all {symbol})"를
 *   적는다(PR #206 리뷰 3, 사용자 결정 2026-12-15).
 */


const hours = (s: number) => String(Math.round((s / 3600) * 100) / 100);
const venueName = (v: ArbPlanVenue) => t(`plan.venue.${v}` as MsgKey);
const sideName = (s: "long" | "short") => t(s === "long" ? "plan.leg.long" : "plan.leg.short");
const pct = (bps: number) => String(bps / 100);

function problemText(p: PlanProblem): string {
  switch (p.code) {
    case "venue_not_connected":
    case "venue_auto_blocked":
    case "venue_unavailable":
      return t(`plan.problem.${p.code}`, { venue: venueName(p.venue) });
    case "market_unknown":
      return t("plan.problem.market_unknown", { venue: venueName(p.venue), market: p.market });
    case "params":
      return t("plan.problem.params", { codes: p.failures.join(", ") || "-" });
    case "worst_case":
      return t("plan.problem.worst_case", { reason: p.reason });
    default:
      return t(`plan.problem.${p.code}` as MsgKey);
  }
}

function rowValue(key: PlanRowKey, s: PlanScope): string {
  const d = s.draft!;
  const p = s.draftParams;
  switch (key) {
    case "duration":
      return d.duration_s !== undefined ? t("plan.val.duration", { hours: hours(d.duration_s) }) : "";
    case "markets":
      return d.asset !== undefined && s.minGapPct !== null ? t("plan.val.markets", { asset: d.asset, gap: s.minGapPct }) : "";
    case "venues":
      return s.legs.map((l) => venueName(l.venue)).join(", ");
    case "budget":
      return p && s.budgetUsdc ? t("plan.val.budget", { total: s.budgetUsdc, leg: p.legs[0].notional_budget_usdc, margin: p.legs[0].margin_budget_usdc }) : "";
    case "leverage":
      return d.leverage !== undefined ? t("plan.val.leverage", { x: d.leverage }) : "";
    case "orderSize":
      return p ? t("plan.val.orderSize", { size: p.legs[0].max_order_notional_usdc }) : "";
    case "tolerance":
      return p ? t("plan.val.tolerance", { entry: pct(p.price_tolerance_bps.entry), exit: pct(p.price_tolerance_bps.exit) }) : "";
    case "stop":
      return p ? t("plan.val.stop", { stop: pct(p.stop.price_bps), limit: pct(p.stop.limit_tolerance_bps) }) : "";
    case "expiry":
      return p ? t("plan.val.expiry", { entry: fmtDateTime(p.window.entry_expires_s * 1000), exit: fmtDateTime(p.window.exit_expires_s * 1000) }) : "";
    case "maxLoss":
      return d.max_loss_usdc !== undefined ? t("plan.val.maxLoss", { loss: d.max_loss_usdc }) : "";
    case "entryRound":
      return p ? t("plan.val.entryRound", { min: Math.round((p.entry_window_s ?? 300) / 60) }) : "";
  }
}

/** 최악의 경우(접는 행, 기본 펼침). 강제 아님 항목은 늘 보인다 */
function worstView(s: PlanScope): HTMLElement {
  const w = s.worst;
  const small = s.draftParams?.limit_class === "small";
  return h(
    "details",
    { class: "plan-worst", id: "plan-worst", open: true },
    h("summary", {}, t("plan.worst.title")),
    w && h("p", { class: "warn small", id: "plan-worst-total" }, t("plan.worst.total", { total: w.worst_total_usdc })),
    h("p", { class: "warn small", id: "plan-worst-one-leg" }, t("plan.worst.oneLeg", { wait: s.draftParams?.one_leg_wait_s ?? 30 })),
    h("p", { class: "warn small", id: "plan-worst-bas" }, t("plan.worst.bas")),
    h("p", { class: "warn small", id: "plan-worst-enclave" }, t("plan.worst.enclave")),
    h("p", { class: "warn small", id: "plan-worst-unfilled" }, t("plan.worst.unfilled")),
    h("p", { class: "warn small", id: "plan-worst-outage" }, t("plan.worst.outage")),
    small && h("p", { class: "muted small", id: "plan-worst-small" }, t("plan.worst.small")),
    // 손절에 주문 ID가 없는 거래소(MEXC) 전용 다리: 실행이 끝난 뒤 그 계정의 이 마켓 트리거 주문을 모두 취소한다(planorder/cancel_all {symbol})
    ...(w?.legs ?? [])
      .filter((l) => l.cancels_all_trigger_orders)
      .map((l) => h("p", { class: "warn small", id: `plan-worst-cancel-stops-${l.venue}` }, t("plan.worst.cancelStops", { venue: venueName(l.venue as ArbPlanVenue), market: l.market }))),
  );
}

function legView(s: PlanScope, i: 0 | 1, accepted: boolean, onAccept: (v: boolean) => void): HTMLElement {
  const l = s.legs[i]!;
  const wl = s.worst?.legs.find((x) => x.venue === l.arbVenue && x.market === l.market);
  const box = h("input", { type: "checkbox", id: `plan-accept-${i}` }) as HTMLInputElement;
  box.checked = accepted;
  box.addEventListener("change", () => onAccept(box.checked));
  return h(
    "div",
    { class: "plan-leg", id: `plan-leg-${i}`, "data-venue": l.venue, "data-shared": l.shared ? "1" : "0" },
    h("p", {}, h("strong", {}, t("plan.leg.head", { venue: venueName(l.venue), market: l.market, side: sideName(l.side) }))),
    l.shared &&
      h(
        "div",
        { class: "warn small", id: `plan-shared-${i}` },
        h("p", {}, t("plan.leg.shared", { venue: venueName(l.venue) })),
        h("p", { id: `plan-shared-normal-${i}` }, t("plan.leg.sharedNormal", { n: wl?.personal_reduction_notional_usdc ?? "-" })),
        h("p", { id: `plan-shared-worst-${i}` }, t("plan.leg.sharedWorst", { n2: wl?.personal_reduction_worst_notional_usdc ?? "-" })),
        h("p", { id: `plan-shared-unfilled-${i}` }, t("plan.leg.sharedUnfilled")),
        h("label", { class: "check" }, box, " ", t("plan.leg.accept", { venue: venueName(l.venue) })),
      ),
    !l.shared &&
      h(
        "div",
        { class: "warn small", id: `plan-dedicated-${i}` },
        h("p", {}, t("plan.leg.dedicated", { venue: venueName(l.venue) })),
        h("p", { id: `plan-dedicated-whole-${i}` }, t("plan.leg.dedicatedWhole", { market: l.market })),
        (wl?.cancels_all_trigger_orders ?? l.dedicatedRequired) && h("p", { id: `plan-dedicated-stops-${i}` }, t("plan.leg.dedicatedStops", { market: l.market, venue: venueName(l.venue) })),
      ),
  );
}

/** 승인 화면의 CEX 다리 키 입력 상태(이 화면 메모리에만 둔다) */
export interface CexUiLeg extends CexKeyEntry {
  /** 마지막 탐침 판정과 그때의 입력값(입력이 바뀌면 판정을 쓰지 않는다) */
  verdict: VaultCexVerdict | null;
  checkedFor: { api_key: string; secret: string; screenConfirmed: boolean } | null;
  checking: boolean;
}

export const emptyCexLeg = (): CexUiLeg => ({ api_key: "", secret: "", subaccount: false, mainAccountAccepted: false, screenConfirmed: false, dedicated: false, dedicatedReconfirmed: false, verdict: null, checkedFor: null, checking: false });

/** 이 다리의 판정이 지금 입력값에 대한 통과 판정이고 확인 체크가 모두 있는지 */
export function cexLegReady(venue: CexKeyVenue, l: CexUiLeg | null): boolean {
  if (!l || !l.verdict || !l.verdict.ok || !l.checkedFor) return false;
  const same = l.checkedFor.api_key === l.api_key.trim() && l.checkedFor.secret === l.secret.trim() && l.checkedFor.screenConfirmed === l.screenConfirmed;
  return same && cexKeyIssues(venue, l, l.verdict).length === 0;
}

export interface PlanApproveUi {
  accepted: [boolean, boolean];
  /** CEX 다리별 키 입력(그 밖 다리는 null). 없으면 빈 입력으로 본다 */
  cex?: [CexUiLeg | null, CexUiLeg | null];
  /** 서버가 알려 준 BAS 출구 IP(사용자가 키를 묶을 IP). 모르면 빈 목록 */
  egressIps?: string[];
  allowlistOk: boolean;
  /** 이 화면에 그린 허용 목록(버전·요약값). 승인은 이 값으로만 한다(그리지 않았으면 null) */
  shownList: { version: number; digest: string } | null;
  reviewedAtS: number;
}

const short = (hex: string, n = 12) => `${hex.slice(0, n)}…`;

/**
 * 허용 측정값 목록 재승인 칸(#131 운영 결정 1번): "enclave 버전이 바뀌었습니다"와 새 목록 항목(빌드 커밋·측정값 요약·사유)·변경 이력을 보이고,
 * 사용자가 체크하면 계획 승인과 같은 생체 인증 1회로 승인한다. 이력이 없으면(형식상 있을 수 없음) null → 승인 버튼을 열지 않는다.
 * 목록 글자는 금고 내장 목록에서만 오고 textContent로만 넣는다.
 */
function allowlistReviewView(p: AllowlistReview, ui: PlanApproveUi, change: () => void): HTMLElement | null {
  if (p.list.changes.length === 0) return null;
  const isNew = (v: number) => p.approved_version === null || v > p.approved_version;
  return h(
    "div",
    { id: "plan-allowlist", "data-version": String(p.list.version), "data-reason": p.reason },
    h("p", { class: "warn small", id: "plan-allowlist-head" }, t(p.reason === "list_changed" ? "plan.allowlist.changed" : "plan.allowlist.first", { from: p.approved_version ?? "-", to: p.list.version })),
    h("p", { class: "small" }, t("plan.allowlist.entries")),
    p.list.entries.length === 0
      ? h("p", { class: "muted small", id: "plan-allowlist-empty" }, t("plan.allowlist.none"))
      : h(
          "ul",
          { class: "small", id: "plan-allowlist-entries" },
          ...p.list.entries.map((e, i) =>
            h(
              "li",
              { id: `plan-allowlist-entry-${i}`, class: "mono" },
              t("plan.allowlist.entry", { commit: short(e.commit), build: e.build, pcr0: short(e.pcr0), pcr1: short(e.pcr1), pcr2: short(e.pcr2), added: fmtDateTime(e.added_at) }),
              h("br", {}),
              h("span", { class: "muted" }, e.reason),
            ),
          ),
        ),
    h("p", { class: "small" }, t("plan.allowlist.history")),
    h(
      "ol",
      { class: "small", id: "plan-allowlist-changes" },
      ...p.list.changes.map((c) =>
        h("li", { "data-version": String(c.version), "data-new": isNew(c.version) ? "1" : "0", class: isNew(c.version) ? "" : "muted" }, `v${c.version} · ${fmtDateTime(c.date)} · `, c.summary, isNew(c.version) ? ` (${t("plan.allowlist.new")})` : ""),
      ),
    ),
    h(
      "label",
      { class: "check" },
      (() => {
        const b = h("input", { type: "checkbox", id: "plan-allowlist-accept" }) as HTMLInputElement;
        b.checked = ui.allowlistOk;
        b.addEventListener("change", () => {
          ui.allowlistOk = b.checked;
          change();
        });
        return b;
      })(),
      " ",
      t("plan.allowlist.accept"),
    ),
  );
}

function cexVerdictView(i: number, v: VaultCexVerdict, venue: CexKeyVenue): HTMLElement {
  const f = v.facts;
  const facts: string[] = [];
  if (v.ok) {
    facts.push(t(f.basis === "user_confirmed" ? "plan.cex.fact.noWithdrawConfirmed" : "plan.cex.fact.noWithdraw"));
    if (f.ips) facts.push(t("plan.cex.fact.ips", { ips: f.ips.join(", ") }));
    else facts.push(t("plan.cex.fact.ipsConfirmed"));
    if (f.unified && f.marginMode) facts.push(t("plan.cex.fact.isolated"));
    facts.push(t("plan.cex.fact.trade"));
    if (f.master !== null) facts.push(t(f.master ? "plan.cex.fact.master" : "plan.cex.fact.sub"));
  }
  return h(
    "div",
    { id: `plan-cex-result-${i}`, "data-ok": v.ok ? "1" : "0", "data-venue": venue },
    h("p", { class: v.ok ? "ok small" : "bad small" }, t(v.ok ? "plan.cex.passed" : "plan.cex.failed")),
    v.ok
      ? h("ul", { class: "small", id: `plan-cex-facts-${i}` }, ...facts.map((x) => h("li", {}, x)))
      : h("ul", { class: "bad small", id: `plan-cex-reasons-${i}` }, ...v.reasons.map((r) => h("li", { "data-code": r.code }, t(`plan.cex.reason.${r.code}` as MsgKey, { detail: r.detail })))),
    h("p", { class: "muted small" }, t("plan.cex.viaServer")),
  );
}

/**
 * CEX 다리 키 입력 칸: 안내(권한·IP·격리 마진·서브 계정) → 키·시크릿 → 확인 체크 → 키 권한 확인(D39 탐침) → 결과.
 * 키·시크릿 입력은 다시 그리지 않고(입력 중 화면이 바뀌지 않게) 판정만 지우고 승인 버튼을 다시 계산한다(sync)
 */
function cexKeyView(
  s: PlanScope,
  i: 0 | 1,
  leg: CexUiLeg,
  ips: readonly string[],
  on: { change: () => void; sync: () => void; check: () => void },
): HTMLElement {
  const l = s.legs[i]!;
  const venue = l.arbVenue as CexKeyVenue;
  // 개발·테스트 모드의 Bybit 다리는 테스트넷 키다(api-testnet.bybit.com): 이름에 테스트넷을 붙여 실제 계정 키를 넣지 않게 한다
  const name = venue === "bybit-testnet" ? t("plan.venue.bybitTestnet") : venueName(l.venue);
  const bybit = venue !== "mexc";
  const input = (id: string, type: string, value: string, field: "api_key" | "secret", label: string) => {
    const el = h("input", { id, type, autocomplete: "off", autocapitalize: "off", spellcheck: "false", class: "mono" }) as HTMLInputElement;
    el.value = value;
    el.addEventListener("input", () => {
      leg[field] = el.value;
      leg.verdict = null;
      leg.checkedFor = null;
      document.getElementById(`plan-cex-result-${i}`)?.replaceChildren();
      on.sync();
    });
    return h("label", { class: "small" }, label, h("br", {}), el);
  };
  const box = (id: string, checked: boolean, set: (v: boolean) => void, label: string) => {
    const b = h("input", { type: "checkbox", id }) as HTMLInputElement;
    b.checked = checked;
    b.addEventListener("change", () => {
      set(b.checked);
      on.change();
    });
    return h("label", { class: "check small" }, b, " ", label);
  };
  const main = cexMainAccount(leg, leg.verdict);
  // MEXC: 전용 서브계정 체크가 필수(사용자 결정 2026-12-14). Bybit: 선택
  const mustDedicate = dedicatedRequired(venue);
  return h(
    "div",
    { class: "plan-cex card", id: `plan-cex-${i}`, "data-venue": venue },
    h("h3", {}, t("plan.cex.title", { venue: name })),
    h(
      "ol",
      { class: "small", id: `plan-cex-guide-${i}` },
      h("li", {}, t("plan.cex.guide.create", { venue: name })),
      h("li", {}, t(bybit ? "plan.cex.guide.permsBybit" : "plan.cex.guide.permsMexc")),
      h(
        "li",
        {},
        t("plan.cex.guide.ip"),
        ips.length > 0 ? h("ul", { class: "mono", id: `plan-cex-ips-${i}` }, ...ips.map((ip) => h("li", {}, ip))) : h("p", { class: "bad small", id: `plan-cex-no-ips-${i}` }, t("plan.cex.noEgress")),
      ),
      bybit && h("li", { id: `plan-cex-isolated-${i}` }, t("plan.cex.guide.isolated")),
      mustDedicate ? h("li", { id: `plan-cex-guide-dedicated-${i}` }, t("plan.cex.guide.subMexc")) : h("li", {}, t("plan.cex.guide.sub")),
    ),
    h("p", { class: "muted small", id: `plan-cex-local-${i}` }, t("plan.cex.local")),
    input(`plan-cex-key-${i}`, "text", leg.api_key, "api_key", t("plan.cex.apiKey")),
    input(`plan-cex-secret-${i}`, "password", leg.secret, "secret", t("plan.cex.secret")),
    mustDedicate
      ? h(
          "div",
          { id: `plan-cex-dedicated-box-${i}`, "data-required": "1" },
          box(`plan-cex-dedicated-${i}`, leg.dedicated === true, (v) => (leg.dedicated = v), t("plan.cex.dedicatedMexc")),
          h("p", { class: "muted small", id: `plan-cex-dedicated-why-${i}` }, t("plan.cex.dedicatedMexcWhy")),
          leg.dedicated !== true && h("p", { class: "bad small", id: `plan-cex-dedicated-missing-${i}` }, t("plan.cex.dedicatedMissing")),
        )
      : box(`plan-cex-sub-${i}`, leg.subaccount, (v) => (leg.subaccount = v), t("plan.cex.sub", { venue: name })),
    !mustDedicate &&
      h(
        "div",
        { id: `plan-cex-dedicated-box-${i}`, "data-required": "0" },
        box(`plan-cex-dedicated-${i}`, leg.dedicated === true, (v) => (leg.dedicated = v), t("plan.cex.dedicatedToggle", { venue: name })),
        h("p", { class: "muted small", id: `plan-cex-dedicated-why-${i}` }, t("plan.cex.dedicatedToggleWhy")),
      ),
    leg.dedicated === true && leg.verdict?.facts.master === true && h("p", { class: "bad small", id: `plan-cex-dedicated-master-${i}` }, t("plan.cex.dedicatedMaster", { venue: name })),
    // 거래소가 서브계정인지 확인해 주지 않으면(MEXC는 언제나) 이 실행만 쓰는 서브계정 키임을 한 번 더 확인받는다(PR #206 리뷰 3)
    dedicatedUnconfirmed(venue, leg, leg.verdict) &&
      h(
        "div",
        { class: "warn small", id: `plan-cex-reconfirm-box-${i}` },
        box(`plan-cex-reconfirm-${i}`, leg.dedicatedReconfirmed === true, (v) => (leg.dedicatedReconfirmed = v), t("plan.cex.dedicatedReconfirm")),
        leg.dedicatedReconfirmed !== true && h("p", { class: "bad small", id: `plan-cex-reconfirm-missing-${i}` }, t("plan.cex.dedicatedReconfirmMissing")),
      ),
    main &&
      h(
        "div",
        { class: "warn small", id: `plan-cex-main-${i}` },
        h("p", {}, t("plan.cex.mainWarn", { venue: name })),
        box(`plan-cex-main-ack-${i}`, leg.mainAccountAccepted, (v) => (leg.mainAccountAccepted = v), t("plan.cex.mainAck", { venue: name })),
      ),
    needsScreenConfirm(venue) && box(`plan-cex-screen-${i}`, leg.screenConfirmed, (v) => (leg.screenConfirmed = v), t("plan.cex.screenMexc")),
    h("button", { class: "secondary", id: `plan-cex-check-${i}`, disabled: leg.checking || ips.length === 0, onclick: on.check }, leg.checking ? t("plan.cex.checking") : t("plan.cex.check")),
    leg.verdict ? cexVerdictView(i, leg.verdict, venue) : h("div", { id: `plan-cex-result-${i}` }),
    h("p", { class: "muted small", id: `plan-cex-revoke-${i}` }, t("plan.cex.revokeHint", { venue: name })),
  );
}

/**
 * 승인 카드. accepted·allowlistOk는 이 화면 상태(사용자 체크)다. onChange는 체크가 바뀌면 다시 그리게 부른다.
 */
export function planApproveView(
  raw: unknown,
  d: Pick<PlanDeps, "mode" | "connected" | "now" | "allowlist" | "rehearsal"> & { api?: Pick<PlanDeps["api"], "probe"> },
  ui: PlanApproveUi,
  on: { change: () => void; approve: () => void; decline: () => void },
): { el: HTMLElement; scope: PlanScope; canApprove: boolean } {
  // 화면에 보이는 기간·만료는 reviewedAtS 기준이고, 승인은 같은 값으로 봉인한다(approvePlan reviewedAtS)
  // 전용 서브계정 표시는 이 화면의 키 입력 체크에서만(MEXC는 표시와 상관없이 전용, 체크는 필수)
  const dedicated: [boolean, boolean] = [ui.cex?.[0]?.dedicated === true, ui.cex?.[1]?.dedicated === true];
  const s = buildPlanScope(raw, { mode: d.mode, nowS: ui.reviewedAtS, connected: d.connected, accepted: ui.accepted, dedicated });
  // 허용 목록이 바뀌었으면(운영 결정 1번) 이 화면에 목록·이력을 보이고, 보인 목록(버전·요약값)을 승인 근거로 넘긴다
  const pendingList = d.allowlist?.pending() ?? null;
  const listView = pendingList ? allowlistReviewView(pendingList, ui, on.change) : null;
  ui.shownList = pendingList && listView ? { version: pendingList.list.version, digest: pendingList.digest } : null;
  const sharedOk = s.legs.length === 2 && s.legs.every((l) => !l.shared || l.accepted);
  // CEX 다리: 키 입력 상태(이 화면 메모리). 다리가 바뀌면 그 칸만 새로 둔다
  const cex: [CexUiLeg | null, CexUiLeg | null] = ui.cex ?? [null, null];
  for (const i of [0, 1] as const) {
    const want = s.cexLegs.includes(i);
    if (want && !cex[i]) cex[i] = emptyCexLeg();
    if (!want) cex[i] = null;
  }
  ui.cex = cex;
  // 로컬 리허설 금고: real 위임장·실제 거래소 다리면 승인도 키 입력도 열지 않는다(실제 키를 붙여 넣을 칸을 보이지 않는다, PR #206 리뷰 7)
  const rehearsalReal = d.rehearsal === true ? rehearsalRealLegs(d.mode, s.legs.map((l) => l.arbVenue)) : [];
  const cexReady = () => s.cexLegs.every((i) => isCexKeyVenue(s.legs[i]!.arbVenue) && cexLegReady(s.legs[i]!.arbVenue as CexKeyVenue, cex[i]!));
  // 목록·이력을 보이지 못했으면(listView 없음) 열지 않는다
  const baseOk = s.approvable && rehearsalReal.length === 0 && (!pendingList || (listView !== null && ui.allowlistOk));
  const canApprove = baseOk && cexReady();
  const problems = [
    ...(s.missing.length ? [t("plan.problem.missing", { keys: s.missing.map((k) => t(`plan.row.${k}` as MsgKey)).join(", ") })] : []),
    ...s.problems.map(problemText),
    ...(s.legs.length === 2 && !sharedOk ? [t("plan.problem.accept")] : []),
    ...(s.cexLegs.length > 0 && !cexReady() ? [t("plan.problem.cexKey")] : []),
    ...(rehearsalReal.length > 0 ? [t("plan.problem.rehearsalReal", { venues: rehearsalReal.join(", ") })] : []),
  ];
  let approveBtn: HTMLButtonElement | null = null;
  const sync = () => {
    if (approveBtn) approveBtn.disabled = !(baseOk && cexReady());
  };
  const cexViews = (rehearsalReal.length > 0 ? [] : s.cexLegs).map((i) =>
    cexKeyView(s, i, cex[i]!, ui.egressIps ?? [], {
      change: on.change,
      sync,
      check: async () => {
        const leg = cex[i]!;
        const venue = s.legs[i]!.arbVenue as CexKeyVenue;
        const key = cexKeyOf(leg);
        if (!key) {
          leg.verdict = null;
          const out = document.getElementById(`plan-cex-result-${i}`);
          if (out) {
            out.textContent = t("plan.cex.badFormat");
            out.className = "bad small";
          }
          return;
        }
        leg.checking = true;
        on.change();
        const snap = { api_key: key.api_key, secret: key.secret, screenConfirmed: leg.screenConfirmed };
        try {
          const v = await runCexProbe(venue, key, { egressIps: ui.egressIps ?? [], screenConfirmed: leg.screenConfirmed }, d.api?.probe?.bind(d.api), d.now());
          // 확인하는 동안 입력이 바뀌었으면 이 판정을 쓰지 않는다
          if (leg.api_key.trim() === snap.api_key && leg.secret.trim() === snap.secret && leg.screenConfirmed === snap.screenConfirmed) {
            leg.verdict = v;
            leg.checkedFor = snap;
          }
        } finally {
          leg.checking = false;
          on.change();
        }
      },
    }),
  );
  const d0 = s.draft;
  const card = h(
    "section",
    { class: "card plan-approve", id: "plan-approve", "data-approvable": canApprove ? "1" : "0" },
    h("p", { class: d.mode === "real" ? "warn real-badge" : "muted small mode-badge", id: "plan-mode", "data-mode": d.mode }, t(d.mode === "real" ? "plan.mode.real" : "plan.mode.test")),
    // 로컬 리허설 금고(vite --mode rehearsal)만: 이 컴퓨터의 리허설 서명기에 봉인한다는 것을 보인다
    rehearsalVault() !== null && h("p", { class: "warn", id: "plan-rehearsal" }, t("plan.mode.rehearsal")),
    // 실제 모드(규칙 11): 실제 다리만(가상 거래소 없음, Pacifica 자동 다리는 E8 전까지 막힘)
    d.mode === "real" && h("p", { class: "warn small", id: "plan-real-legs" }, t("plan.realLegs")),
    // 거래소(CEX) 다리가 있으면 보관 방식을 쉬운 말로 보인다: 폰에만 두기(키 맡기기 계획은 브로커 계획 승인 화면, ui/broker.ts)
    s.cexLegs.length > 0 && h("p", { class: "muted small", id: "plan-custody", "data-custody": "vault" }, t("plan.custody.vault")),
    h("h2", {}, t("plan.title")),
    h(
      "div",
      { class: "plan-big" },
      h("div", { class: "plan-big-cell", id: "plan-budget" }, h("div", { class: "muted small" }, t("plan.big.budget")), h("div", { class: "amount" }, s.budgetUsdc ? `${s.budgetUsdc} USDC` : "—")),
      h(
        "div",
        { class: "plan-big-cell", id: "plan-max-loss" },
        h("div", { class: "muted small" }, t("plan.big.maxLoss")),
        h("div", { class: "amount" }, d0?.max_loss_usdc !== undefined ? `${d0.max_loss_usdc} USDC` : "—"),
      ),
    ),
    h("p", { class: "muted small", id: "plan-max-loss-note" }, t("plan.big.maxLossNote")),
    d0 &&
      h(
        "dl",
        { class: "kv order-rows", id: "plan-scope" },
        ...s.rows.flatMap((r) => [
          h("dt", {}, t(`plan.row.${r.key}` as MsgKey)),
          h(
            "dd",
            { id: `plan-row-${r.key}`, "data-missing": r.missing ? "1" : "0", "data-policy": r.fromPolicy ? "1" : "0" },
            r.missing ? h("span", { class: "bad" }, t("plan.val.missing")) : rowValue(r.key, s),
            r.fromPolicy && !r.missing ? h("span", { class: "muted small" }, ` · ${t("plan.val.policy")}`) : false,
          ),
        ]),
      ),
    worstView(s),
    s.legs.length === 2 &&
      h(
        "div",
        { id: "plan-legs" },
        legView(s, 0, ui.accepted[0], (v) => {
          ui.accepted[0] = v;
          on.change();
        }),
        legView(s, 1, ui.accepted[1], (v) => {
          ui.accepted[1] = v;
          on.change();
        }),
      ),
    s.feeSolLamports !== null &&
      h(
        "p",
        { class: "small", id: "plan-fee-sol" },
        t("plan.feeSol", { sol: lamportsToSol(s.feeSolLamports) }),
        s.draftParams?.legs.some((l) => isPhoenixVenue(l.venue) && l.venue === "mock-phoenix") ? ` ${t("plan.feeSol.virtual")}` : "",
        // 메인넷 다리(실제 모드)면 Phantom 왕복을 미리 알린다(#180)
        s.draftParams?.legs.some((l) => l.venue === "phoenix") ? ` ${t("plan.feeSol.wallet")}` : "",
      ),
    ...cexViews,
    listView ?? false,
    problems.length > 0 && h("ul", { class: "bad small", id: "plan-problems" }, ...problems.map((p) => h("li", {}, p))),
    h("div", { class: "plan-box muted small", id: "plan-box" }, h("p", {}, t("plan.box.phone")), h("p", {}, t("plan.box.checked")), h("p", { id: "plan-box-sealed" }, t("plan.box.sealed"))),
    (approveBtn = h("button", { id: "plan-approve-btn", disabled: !canApprove, onclick: on.approve }, t("plan.approve")) as HTMLButtonElement),
    h("button", { class: "secondary", id: "plan-decline", onclick: on.decline }, t("plan.decline")),
    h("p", { class: "muted small only-these" }, t("plan.only")),
    h("div", { class: "small", id: "plan-result", role: "status" }),
  );
  return { el: card, scope: s, canApprove };
}

export function flowErrorText(e: unknown): string {
  if (e instanceof PlanFlowError) return t(`plan.flow.${e.code}` as MsgKey, { detail: e.detail });
  return errorText(e);
}

/**
 * #/plan/<id>: 서버의 초안 목록에서 그 계획을 찾아 그린다.
 * navigate: 메인넷 수수료 SOL을 Phantom으로 보낼 때 그 주소로 옮긴다(#180, 스위치가 켜졌을 때만 불린다)
 */
export async function renderPlanApprove(
  root: HTMLElement,
  go: (r: string) => void,
  planId: string,
  d: PlanDeps,
  navigate: (url: string) => void = (url) => launchPhantom(url, deviceKind()),
): Promise<void> {
  let drafts: unknown[] = [];
  let egressIps: string[] = [];
  try {
    if (d.api.planList) {
      const l = await d.api.planList();
      drafts = l.plans;
      egressIps = l.bas_egress_ips;
    } else drafts = await d.api.drafts();
  } catch (e) {
    return mount(root, h("section", { class: "card" }, h("p", { class: "bad" }, errorText(e)), h("button", { onclick: () => go("#/") }, t("plan.back"))));
  }
  const raw = drafts.find((x) => ArbPlanDraft.shape.plan_id.safeParse((x as { plan_id?: unknown })?.plan_id).success && (x as { plan_id: string }).plan_id === planId);
  if (!raw) return mount(root, h("section", { class: "card", id: "plan-none" }, h("p", {}, t("plan.list.none")), h("button", { onclick: () => go("#/") }, t("plan.back"))));
  // 체크 기본값은 언제나 꺼짐(초안의 personal_reduction_accepted를 쓰지 않는다)
  const ui: PlanApproveUi = { accepted: [false, false], cex: [null, null], egressIps, allowlistOk: false, shownList: null, reviewedAtS: Math.floor(d.now() / 1000) };
  let busy = false;
  let first = true;
  const draw = (notice?: string) => {
    // 그릴 때마다 지금 시각으로 기간을 다시 계산해 보인다(승인은 이 값 그대로, 60초 안에만)
    ui.reviewedAtS = Math.floor(d.now() / 1000);
    const v = planApproveView(raw, d, ui, {
      change: () => draw(),
      approve: async () => {
        if (busy) return;
        busy = true;
        const out = root.querySelector<HTMLElement>("#plan-result")!;
        const btn = root.querySelector<HTMLButtonElement>("#plan-approve-btn")!;
        btn.disabled = true;
        out.textContent = t("plan.working");
        try {
          let wallet = false;
          const cexKeys = (ui.cex ?? [null, null]).map((l) =>
            l ? { api_key: l.api_key, secret: l.secret, subaccount: l.subaccount, mainAccountAccepted: l.mainAccountAccepted, screenConfirmed: l.screenConfirmed, dedicated: l.dedicated === true } : null,
          ) as [CexKeyEntry | null, CexKeyEntry | null];
          await approvePlan(raw, [ui.accepted[0], ui.accepted[1]], d, {
            approveAllowlist: ui.allowlistOk && ui.shownList ? ui.shownList : undefined,
            reviewedAtS: ui.reviewedAtS,
            onWallet: (url) => {
              wallet = true;
              navigate(url);
            },
            cexKeys,
            egressIps: ui.egressIps ?? [],
          });
          // 봉인했으면 화면 메모리의 키·시크릿을 지운다(PRF 암호화 기록과 봉인 묶음에만 남는다)
          ui.cex = [null, null];
          // Phantom으로 간 경우 돌아오면 Phantom 마무리 화면이 이어 간다
          if (!wallet) go("#/plan");
        } catch (e) {
          // 화면이 오래 열려 있었다: 새 기간으로 다시 그리고 다시 확인하게 한다
          if (e instanceof PlanFlowError && e.code === "review_stale") {
            busy = false;
            draw(flowErrorText(e));
            return;
          }
          out.textContent = flowErrorText(e);
          out.className = "bad small";
          btn.disabled = false;
        } finally {
          busy = false;
        }
      },
      decline: async () => {
        try {
          await d.api.decline(planId);
          mount(root, h("section", { class: "card", id: "plan-declined" }, h("p", {}, t("plan.declined")), h("button", { onclick: () => go("#/") }, t("plan.back"))));
        } catch (e) {
          root.querySelector<HTMLElement>("#plan-result")!.textContent = errorText(e);
        }
      },
    });
    // 체크를 바꿀 때는 다시 그려도 화면 위치를 옮기지 않는다
    if (first) mount(root, v.el);
    else root.replaceChildren(v.el);
    first = false;
    if (notice) {
      const out = root.querySelector<HTMLElement>("#plan-result")!;
      out.textContent = notice;
      out.className = "warn small";
    }
  };
  draw();
}
