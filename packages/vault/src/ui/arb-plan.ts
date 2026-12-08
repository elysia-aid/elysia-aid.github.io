import { h } from "../dom.js";
import type { ArbPlanSummary } from "../arb-pair/flow.js";
import { timeChip } from "./phoenix-order.js";
import { t } from "../i18n/index.js";

/**
 * 아비트리지 계획 승인 카드(시안 G4: 예산·최대 손실·기간·마켓·레버리지). 수동 아비트리지(#153)가 먼저 쓰고,
 * 자동 아비트리지(E5 #131)의 계획 승인 화면이 같은 구성 요소를 이어받는다(운영 세션 지시 2026-12-08).
 * - 상태를 인자로만 받는 표시 함수다. 승인 검사·서명은 하지 않는다(버튼은 부르는 쪽이 붙인다).
 * - 값은 금고가 params에서 계산한 ArbPlanSummary에서만 가져온다(규칙 3).
 * - 시작 시각·기간 칸: 수동은 "지금"·승인 유효 시간 고정 표시. 자동에서는 같은 칸에 시각과 기간이 들어간다.
 * - 예산은 USDC로 보이고(서명 값), 원화 환산 칸은 자리만 둔다(환율 출처는 나중에 정한다).
 * - 최악 손실: 한쪽만 체결되는 경우를 "강제 아님"과 함께 늘 보인다(이슈 #153 할 일 2).
 */

const minutes = (s: number) => Math.max(1, Math.round(s / 60));

export function arbPlanHeadline(plan: ArbPlanSummary, kind: "open" | "close"): string {
  const long = plan.legs.find((l) => l.side === "long")!;
  const short = plan.legs.find((l) => l.side === "short")!;
  return t(kind === "open" ? "arbp.ui.headOpen" : "arbp.ui.headClose", { market: plan.market, size: long.size, long: t(`arbp.venue.${long.venue}`), short: t(`arbp.venue.${short.venue}`) });
}

/** 최악 손실 블록(한쪽만 체결, 강제 아님). id = arb-worst */
export function arbWorstView(plan: ArbPlanSummary): HTMLElement {
  const gapNegative = plan.gapUsdc.startsWith("-");
  return h(
    "div",
    { class: "arb-worst", id: "arb-worst" },
    h("p", { class: "warn small", id: "arb-worst-one-leg" }, t("arbp.ui.worst.oneLeg", { exposure: plan.oneLegExposureUsdc, move: String(plan.exampleMoveBps / 100), loss: plan.oneLegExampleLossUsdc })),
    h("p", { class: "warn small", id: "arb-worst-not-enforced" }, t("arbp.ui.worst.notEnforced")),
    h("p", { class: gapNegative ? "bad small" : "muted small", id: "arb-gap" }, gapNegative ? t("arbp.ui.gap.cost", { gap: plan.gapUsdc.slice(1) }) : t("arbp.ui.gap.edge", { gap: plan.gapUsdc })),
  );
}

/**
 * 계획 카드: 실제 모드 → 큰 줄 + 남은 시간 → G4 행(예산·최대 손실·시작·기간·마켓·레버리지) → 다리 표 → 최악 손실 블록.
 * expiresAt은 승인 요청 만료(타이머). id를 주면 카드 요소에 붙인다.
 */
export function arbPlanView(plan: ArbPlanSummary, o: { kind: "open" | "close"; now: number; expiresAt: string; id?: string }): HTMLElement {
  const legRow = (l: ArbPlanSummary["legs"][number]) =>
    h(
      "tr",
      { "data-venue": l.venue },
      h("td", {}, t(`arbp.venue.${l.venue}`)),
      h("td", {}, l.reduceOnly ? (l.action === "sell" ? t("ord.side.reduceLong") : t("ord.side.reduceShort")) : l.side === "long" ? t("ord.side.long") : t("ord.side.short")),
      h("td", {}, `${l.size} ${plan.market}`),
      h("td", { class: "order-limit" }, l.action === "buy" ? t("arbp.ui.leg.limitBuy", { price: l.limitPrice }) : t("arbp.ui.leg.limitSell", { price: l.limitPrice })),
      h("td", {}, `${l.notionalUsdc} USDC`),
    );
  return h(
    "div",
    { class: "order-summary arb-plan", "data-expires": o.expiresAt, ...(o.id ? { id: o.id } : {}) },
    h("p", { class: "warn real-badge" }, t("phx.realModeBadge")),
    h("div", { class: "order-head" }, h("div", { class: "amount order-headline", id: "arb-headline" }, arbPlanHeadline(plan, o.kind)), timeChip(o.expiresAt, o.now)),
    h(
      "dl",
      { class: "kv order-rows arb-g4" },
      h("dt", {}, t("arbp.ui.row.budget")),
      h("dd", { id: "arb-budget" }, `${plan.budgetUsdc} USDC`, h("span", { class: "muted small", id: "arb-budget-krw" }, plan.budgetKrw ? ` ≈ ${plan.budgetKrw} KRW` : t("arbp.ui.krwPending"))),
      h("dt", {}, t("arbp.ui.row.maxLoss")),
      h("dd", { id: "arb-max-loss" }, t("arbp.ui.maxLossValue", { loss: plan.oneLegExampleLossUsdc, move: String(plan.exampleMoveBps / 100) })),
      h("dt", {}, t("arbp.ui.row.start")),
      h("dd", { id: "arb-start" }, plan.start === "now" ? t("arbp.ui.startNow") : new Date(plan.start.at * 1000).toISOString()),
      h("dt", {}, t("arbp.ui.row.duration")),
      h("dd", { id: "arb-duration" }, t("arbp.ui.durationValue", { min: minutes(plan.durationS), entries: plan.entries })),
      h("dt", {}, t("arbp.ui.row.market")),
      h("dd", {}, `${plan.market}-PERP`),
      h("dt", {}, t("arbp.ui.row.leverage")),
      h("dd", { id: "arb-leverage" }, t("arbp.ui.leverageValue", { x: plan.leverage })),
    ),
    h(
      "table",
      { class: "arb-legs small", id: "arb-legs" },
      h("thead", {}, h("tr", {}, ...["arbp.ui.leg.venue", "arbp.ui.leg.side", "arbp.ui.leg.size", "arbp.ui.leg.limit", "arbp.ui.leg.notional"].map((k) => h("th", {}, t(k as Parameters<typeof t>[0]))))),
      h("tbody", {}, ...plan.legs.map(legRow)),
    ),
    arbWorstView(plan),
    // 닫기는 reduce-only라 같은 마켓의 개인 포지션도 줄일 수 있다(리뷰 1회차)
    o.kind === "close" && h("p", { class: "warn small", id: "arb-personal" }, t("arbp.ui.personal")),
  );
}
