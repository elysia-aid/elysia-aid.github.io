import type { PacificaSendResponse } from "@elysia-aid/shared";
import { h } from "../dom.js";
import type { PacificaReview } from "../pacifica/trade-flow.js";
import { orderExpired, timeChip } from "./phoenix-order.js";
import { t } from "../i18n/index.js";

/**
 * Pacifica 주문 화면 조각(#152 할 일 6). Phoenix 조각(ui/phoenix-order.ts, #144 시안 12·I-3)과 같은 구조·같은 타이머(data-expires, tickOrder)를 쓴다.
 * - 상태를 인자로만 받는 표시 함수다. 승인 검사·서명은 하지 않는다(버튼 동작은 ui/pacifica.ts가 붙인다).
 * - 값은 금고가 params에서 직접 만든 PacificaReview에서만 가져온다(규칙 3). intent_text는 "자세히" 안에서 textContent로만.
 * - 실제 모드·메인넷·실제 자금 표시(규칙 11)는 카드 맨 위에 늘 둔다(서버 mode로 낮추지 않는다).
 * 다른 점: Pacifica 주문은 메인 지갑 서명이 없다(agent 키만, 생체 인증 1회). 그래서 주문 카드에는 Phantom 단계가 없고,
 * Phantom은 켜기(agent 키 등록 = bind_agent_wallet 메인 지갑 서명)에서만 쓴다.
 */

/** 큰 줄: "Long BTC-PERP 0.0005 BTC" / "Cancel order on BTC-PERP" */
export function pacificaHeadline(rev: PacificaReview): string {
  const a = rev.approval;
  if (a.kind === "cancel") return t("pact.ui.headCancel", { market: `${a.params.symbol}-PERP` });
  const p = a.params;
  const side = p.reduce_only
    ? p.side === "sell" ? t("ord.side.reduceLong") : t("ord.side.reduceShort")
    : p.side === "buy" ? t("ord.side.long") : t("ord.side.short");
  // ord.headline이 "-PERP"를 붙인다(Phoenix와 같은 문구)
  return t("ord.headline", { side, market: p.symbol, amount: `${p.amount} ${p.symbol}` });
}

function pick(rev: PacificaReview, label: string): string | null {
  return rev.lines.find(([k]) => k === label)?.[1] ?? null;
}

/** 값 행(거래소·방식·수량·지정가·명목가·서명)과 접는 "Details"(금고가 만든 전체 값 목록) */
export function pacificaSummaryView(rev: PacificaReview, now: number, id?: string): HTMLElement {
  const a = rev.approval;
  const rows: (HTMLElement | false)[] = [h("dt", {}, t("ord.row.venue")), h("dd", {}, t("pact.ui.venue"))];
  if (a.kind === "order") {
    const p = a.params;
    rows.push(
      h("dt", {}, t("ord.row.type")), h("dd", {}, `${t("ord.type.ioc")}${p.reduce_only ? t("ord.type.reduceOnly") : ""}`),
      h("dt", {}, t("ord.row.size")), h("dd", {}, `${p.amount} ${p.symbol}`),
    );
    // 지정가·명목가·서명자는 접지 않는다(서명할 값은 늘 보이게, 규칙 3)
    for (const label of [t("pact.review.limitPrice"), t("pact.review.notional")]) {
      const v = pick(rev, label);
      if (v !== null) rows.push(h("dt", {}, label), h("dd", { class: label === t("pact.review.limitPrice") ? "order-limit" : "" }, v));
    }
  } else {
    rows.push(h("dt", {}, t("pact.review.target")), h("dd", { class: "mono small" }, a.params.target_approval_id));
  }
  const signer = pick(rev, t("pact.review.signer"));
  if (signer !== null) rows.push(h("dt", {}, t("pact.review.signer")), h("dd", { class: "order-signers" }, signer));
  return h(
    "div",
    { class: "order-summary", "data-expires": a.expires_at, ...(id ? { id } : {}) },
    h("p", { class: "warn real-badge" }, t("phx.realModeBadge")),
    h("div", { class: "order-head" }, h("div", { class: "amount order-headline" }, pacificaHeadline(rev)), timeChip(a.expires_at, now)),
    h("dl", { class: "kv order-rows" }, ...rows),
    h("details", { class: "other order-details" },
      h("summary", {}, t("ord.details")),
      h("dl", { class: "kv" }, ...rev.lines.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]))),
  );
}

export interface PacificaCardParts {
  now: number;
  /** 승인 버튼이 막힌 이유(버튼 바로 위에 모은다) */
  why: string[];
  primary: HTMLElement | false;
  before?: (HTMLElement | false)[];
  after?: (HTMLElement | false)[];
  result: HTMLElement;
}

/** 12 주문 승인 카드(Pacifica): 실제 모드 → 큰 줄 + 남은 시간 → 값 행 → Details → 막힌 이유 → 주 버튼 → "이 값에만" → 거절·결과 */
export function pacificaCardView(rev: PacificaReview, parts: PacificaCardParts): HTMLElement {
  const id = rev.approval.approval_id;
  const expired = orderExpired(rev.approval.expires_at, parts.now);
  return h(
    "div",
    { class: "approval order-card", id: `pacifica-order-${id}`, "data-expires": rev.approval.expires_at },
    pacificaSummaryView(rev, parts.now),
    parts.why.length > 0 && h("div", { class: "why-blocked", id: `pacifica-why-${id}`, role: "note" }, ...parts.why.map((p) => h("p", { class: "bad small" }, p))),
    h("p", { class: "bad small order-expired", hidden: !expired }, t("ord.expired")),
    ...(parts.before ?? []),
    parts.primary,
    h("p", { class: "muted small only-these" }, t("ord.onlyThese")),
    ...(parts.after ?? []),
    parts.result,
  );
}

/**
 * Phantom 2단계 진행 표시(Pacifica 켜기): ① Phantom에서 agent 키 등록 메시지 서명 ② 돌아와서 마무리(30초 안).
 * 시작 전 금고 생체 인증 1회는 화면의 확인 단계다(지갑 확장 경로와 같다).
 */
export function pacificaPhantomStepsView(current: 1 | 2): HTMLElement {
  const steps = [t("pact.ui.step.phantom"), t("pact.ui.step.finish")];
  return h(
    "div",
    { class: "order-steps", id: "pacifica-steps", "data-step": String(current) },
    h("p", { class: "muted small" }, t("ord.steps.now", { n: current })),
    h(
      "ol",
      { class: "flow order-flow", "aria-label": t("ord.steps.aria") },
      ...steps.map((label, i) => {
        const k = i + 1;
        const state = k < current ? "done" : k === current ? "now" : "todo";
        return h("li", { class: state, "data-state": state, ...(state === "now" ? { "aria-current": "step" } : {}) },
          h("span", { class: "mark", "aria-hidden": "true" }, state === "done" ? "✓" : String(k)),
          h("span", { class: "label" }, label));
      }),
    ),
    h("p", { class: "muted small" }, t("pact.ui.step.within")),
  );
}

export interface PacificaNeedsParts {
  now: number;
  actions: (HTMLElement | false)[];
  notes: string[];
  after?: (HTMLElement | false)[];
  result: HTMLElement;
}

/**
 * I-3(Pacifica): 이 금고에서 Pacifica가 아직 켜지지 않은 상태(agent 키 등록·등록 확인 전)의 주문. 같은 주문 내용과 타이머를 보이고,
 * 켜는 일은 Pacifica 화면에서 하고 같은 주문으로 돌아온다. 할 일: agent 키 만들기 → 등록(메인 지갑 서명) → 등록 확인 → 주문 승인.
 */
export function pacificaNeedsView(rev: PacificaReview, parts: PacificaNeedsParts): HTMLElement {
  const id = rev.approval.approval_id;
  const expired = orderExpired(rev.approval.expires_at, parts.now);
  const steps = [t("pact.ui.needs.s.key"), t("pact.ui.needs.s.bind"), t("pact.ui.needs.s.check"), t("pact.ui.needs.s.approve")];
  return h(
    "div",
    { class: "approval order-card needs-venue", id: `pacifica-needs-${id}`, "data-expires": rev.approval.expires_at },
    h("h2", { id: "needs-title" }, t("pact.ui.needs.title")),
    pacificaSummaryView(rev, parts.now),
    h("p", { class: "small" }, t("pact.ui.needs.body")),
    h("p", { class: "small" }, h("strong", {}, t("ord.needs.stepsTitle"))),
    h("ol", { class: "steps small", id: "needs-steps" }, ...steps.map((s) => h("li", {}, s))),
    h("p", { class: "muted small" }, t("ord.needs.firstOnly")),
    h("p", { class: "bad small order-expired", hidden: !expired }, t("ord.expired")),
    ...parts.notes.map((n) => h("p", { class: "warn small needs-note" }, n)),
    ...parts.actions,
    ...(parts.after ?? []),
    parts.result,
  );
}

/** 완료 조각: 결과(보냄·실패)와 거래소 주문 번호. detail·order_id는 서버가 준 글자다(textContent로만). Pacifica는 체인 거래 서명이 없어 Solscan 링크가 없다 */
export function pacificaDoneView(send: PacificaSendResponse, kind: "order" | "cancel"): HTMLElement {
  const sent = send.status === "sent";
  return h(
    "div",
    { class: "order-done", id: "order-done", "data-status": send.status },
    h("p", { class: sent ? "ok" : "bad", id: "order-done-title" },
      sent ? (kind === "cancel" ? t("pact.ui.done.cancelSent") : t("ord.done.title")) : t("ord.done.failed", { detail: send.detail ?? send.status })),
    sent && kind === "order" && h("p", { class: "muted small" }, t("pact.ui.done.note")),
    send.order_id && h("dl", { class: "kv" }, h("dt", {}, t("pact.ui.done.orderId")), h("dd", { class: "mono small", id: "order-done-id" }, send.order_id)),
  );
}
