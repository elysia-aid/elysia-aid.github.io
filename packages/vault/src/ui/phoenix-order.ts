import { isSolanaPubkey, microToUsdc, type PhoenixFeePayerMode, type PhoenixSendResponse } from "@elysia-aid/shared";
import { h } from "../dom.js";
import type { OrderReview } from "../phoenix/flow.js";
import { t } from "../i18n/index.js";

/**
 * 주문·출금 화면 조각(#144, 디자이너 시안 2단 12·I-3·13·G7). 모두 상태를 인자로만 받는 표시 함수다(미리보기·시험이 예시 상태로 그린다).
 * - 승인 검사·서명은 하지 않는다. 버튼 동작은 부르는 쪽(ui/phoenix.ts)이 붙인다.
 * - 화면의 값은 금고가 params에서 직접 만든 OrderReview에서만 가져온다(규칙 3). 서버가 준 글자(intent_text)는 "자세히" 안에서 textContent로만 보인다.
 * - 실제 모드·메인넷·실제 자금 표시(규칙 11)는 카드 맨 위에 늘 둔다.
 */

/** 남은 시간 칩 글자: "2:59 left" / "Expired" */
export function timeChipText(expiresAt: string, now: number): string {
  const ms = Date.parse(expiresAt) - now;
  if (!(ms > 0)) return t("ord.time.expired");
  const s = Math.ceil(ms / 1000);
  return t("ord.time.left", { m: Math.floor(s / 60), s: String(s % 60).padStart(2, "0") });
}

export function orderExpired(expiresAt: string, now: number): boolean {
  return !(Date.parse(expiresAt) - now > 0);
}

/** 남은 시간 칩. data-expires에 만료 시각을 두고 tickOrder가 고친다 */
export function timeChip(expiresAt: string, now: number): HTMLElement {
  const expired = orderExpired(expiresAt, now);
  return h("span", { class: `badge time-chip${expired ? " expired" : ""}`, "data-expires": expiresAt, role: "timer" }, timeChipText(expiresAt, now));
}

/** 큰 숫자 줄: "Long SOL-PERP $75". 명목가를 계산할 수 없으면(표 없음) 수량으로 */
export function orderHeadline(rev: OrderReview): string {
  const p = rev.approval.params;
  const amount = rev.displayNotionalMicro > 0n ? `$${microToUsdc(rev.displayNotionalMicro)}` : `${p.size} ${p.market}`;
  // reduce-only는 새 포지션을 열지 않는다: 매도면 롱 줄이기, 매수면 숏 줄이기(리뷰 1회차)
  const side = p.reduce_only
    ? p.side === "sell" ? t("ord.side.reduceLong") : t("ord.side.reduceShort")
    : p.side === "buy" ? t("ord.side.long") : t("ord.side.short");
  return t("ord.headline", { side, market: p.market, amount });
}

/** 늘 보이는 행으로 올릴 값(리뷰 1회차): reviewOrder가 같은 언어로 만든 줄에서 라벨로 고른다 */
function pickLine(rev: OrderReview, label: string): string | null {
  return rev.lines.find(([k]) => k === label)?.[1] ?? null;
}

/** 값 행(Venue / Type / Size)과 접는 "Details"(금고가 만든 전체 값 목록) */
export function orderSummaryView(rev: OrderReview, now: number, id?: string): HTMLElement {
  const p = rev.approval.params;
  // 지정가와 서명자·수수료 지불자는 접지 않는다(리뷰 1회차: 서명할 값은 늘 보이게, 규칙 3)
  const limit = pickLine(rev, t("phx.review.limitPrice"));
  const signers = pickLine(rev, t("phx.review.signers"));
  return h(
    "div",
    { class: "order-summary", "data-expires": rev.approval.expires_at, ...(id ? { id } : {}) },
    h("p", { class: "warn real-badge" }, t("phx.realModeBadge")),
    h("div", { class: "order-head" },
      h("div", { class: "amount order-headline" }, orderHeadline(rev)),
      timeChip(rev.approval.expires_at, now)),
    h("dl", { class: "kv order-rows" },
      h("dt", {}, t("ord.row.venue")), h("dd", {}, t("ord.venue.phoenix")),
      h("dt", {}, t("ord.row.type")), h("dd", {}, `${t("ord.type.ioc")}${p.reduce_only ? t("ord.type.reduceOnly") : ""}`),
      h("dt", {}, t("ord.row.size")), h("dd", {}, `${p.size} ${p.market}`),
      limit !== null && h("dt", {}, t("phx.review.limitPrice")), limit !== null && h("dd", { class: "order-limit" }, limit),
      signers !== null && h("dt", {}, t("phx.review.signers")), signers !== null && h("dd", { class: "order-signers" }, signers)),
    h("details", { class: "other order-details" },
      h("summary", {}, t("ord.details")),
      h("dl", { class: "kv" }, ...rev.lines.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]))),
  );
}

/**
 * Phantom 2단계 진행 표시(운영 결정, 시안에 없음): ① Phantom에서 네트워크 수수료 서명 ② 돌아와서 Face ID로 한 번 승인.
 * 수수료를 메인 지갑(Phantom)이 내는 주문에만 쓴다. current: 지금 단계
 */
export function phantomStepsView(current: 1 | 2): HTMLElement {
  const steps = [t("ord.steps.phantom"), t("ord.steps.faceId")];
  return h(
    "div",
    { class: "order-steps", id: "order-steps", "data-step": String(current) },
    h("p", { class: "muted small", id: "order-step-now" }, t("ord.steps.now", { n: current })),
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
  );
}

/** 이 주문에 Phantom 2단계를 보일지: 수수료를 메인 지갑이 낼 때만 */
export function showsPhantomSteps(feeMode: PhoenixFeePayerMode | null): boolean {
  return feeMode === "main_wallet";
}

export interface OrderCardParts {
  now: number;
  /** Phantom 2단계 중 지금 단계. null이면 표시하지 않는다(수수료가 메인 지갑이 아님) */
  step: 1 | 2 | null;
  /** 승인 버튼이 막힌 이유(버튼 바로 위에 모은다) */
  why: string[];
  /** 주 버튼(승인). 없으면 false */
  primary: HTMLElement | false;
  /** 주 버튼 위에 둘 보조 조각(예: Phantom 연결) */
  before?: (HTMLElement | false)[];
  /** 주 버튼 아래(거절 등) */
  after?: (HTMLElement | false)[];
  result: HTMLElement;
  id?: string;
}

/**
 * 12 주문 승인 카드: 실제 모드 표시 → 큰 숫자 + 남은 시간 칩 → 값 행 → Details → Phantom 2단계 → 막힌 이유 → 주 버튼
 * → "Your signature works only for these values." → 거절·결과.
 */
export function orderCardView(rev: OrderReview, parts: OrderCardParts): HTMLElement {
  const id = rev.approval.approval_id;
  const expired = orderExpired(rev.approval.expires_at, parts.now);
  return h(
    "div",
    { class: "approval order-card", id: parts.id ?? `phoenix-order-${id}`, "data-expires": rev.approval.expires_at },
    orderSummaryView(rev, parts.now),
    parts.step !== null && phantomStepsView(parts.step),
    parts.why.length > 0 && h("div", { class: "why-blocked", id: `phoenix-why-${id}`, role: "note" }, ...parts.why.map((p) => h("p", { class: "bad small" }, p))),
    h("p", { class: "bad small order-expired", hidden: !expired }, t("ord.expired")),
    ...(parts.before ?? []),
    parts.primary,
    h("p", { class: "muted small only-these" }, t("ord.onlyThese")),
    ...(parts.after ?? []),
    parts.result,
  );
}

/**
 * 남은 시간을 고친다(1초마다 부른다). 만료되면 12와 I-3 모두 같은 처리: 칩을 "Expired"로, data-expire-off 버튼을 막고 만료 안내를 보인다.
 * 돌려주는 값: 만료됐는지
 */
export function tickOrder(box: HTMLElement, now: number): boolean {
  const expiresAt = box.dataset.expires ?? "";
  const expired = orderExpired(expiresAt, now);
  for (const chip of box.querySelectorAll<HTMLElement>(".time-chip")) {
    chip.textContent = timeChipText(chip.dataset.expires ?? expiresAt, now);
    chip.classList.toggle("expired", expired);
  }
  if (expired) {
    for (const b of box.querySelectorAll<HTMLButtonElement>("button[data-expire-off]")) b.disabled = true;
    for (const p of box.querySelectorAll<HTMLElement>(".order-expired")) p.hidden = false;
  }
  return expired;
}

/** box가 화면에 있는 동안 1초마다 tickOrder. 화면을 떠나면 멈춘다 */
export function startOrderTimer(root: HTMLElement, box: HTMLElement, now: () => number): void {
  const timer = setInterval(() => {
    if (!root.contains(box)) return clearInterval(timer);
    if (tickOrder(box, now())) clearInterval(timer);
  }, 1000);
}

export interface NeedsVenueParts {
  now: number;
  feeMode: PhoenixFeePayerMode | null;
  /** 지금 할 수 있는 동작(켜기, Phantom 연결, 설정 열기) */
  actions: (HTMLElement | false)[];
  /** 동작 위의 안내(키 없음·Phantom 연결 필요 등) */
  notes: string[];
  after?: (HTMLElement | false)[];
  result: HTMLElement;
}

/**
 * I-3: 거래소가 꺼진 상태의 주문("This order needs Phoenix"). 같은 주문의 내용과 같은 타이머를 보이고, 켜고 나면 같은 주문(12)으로 돌아온다.
 * 할 일 목록은 실제 흐름을 그대로 적는다: 켜기 확인(금고 Face ID) → Phantom 위임 서명 → (수수료가 메인 지갑이면) Phantom 수수료 서명 → Face ID 승인.
 */
export function needsVenueView(rev: OrderReview, parts: NeedsVenueParts): HTMLElement {
  const id = rev.approval.approval_id;
  const expired = orderExpired(rev.approval.expires_at, parts.now);
  const steps = [t("ord.needs.s.confirm"), t("ord.needs.s.delegate"), ...(showsPhantomSteps(parts.feeMode) ? [t("ord.needs.s.fee")] : []), t("ord.needs.s.faceId")];
  return h(
    "div",
    { class: "approval order-card needs-venue", id: `phoenix-needs-${id}`, "data-expires": rev.approval.expires_at },
    h("h2", { id: "needs-title" }, t("ord.needs.title")),
    orderSummaryView(rev, parts.now),
    h("p", { class: "small" }, t("ord.needs.body")),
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

/** Solscan 거래 주소. 서명이 base58 모양(64바이트 서명의 base58 길이)일 때만, 아니면 null */
export function solscanTxUrl(sig: string | undefined | null): string | null {
  if (!sig || !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(sig)) return null;
  return `https://solscan.io/tx/${encodeURIComponent(sig)}`;
}

/**
 * 완료 화면 조각: 결과(보냄·실패)와 거래 서명, Solscan 링크(외부 페이지로 이동만, 금고는 그 페이지를 부르지 않는다).
 * detail·tx_signature는 서버가 준 글자다(textContent로만).
 */
export function orderDoneView(send: PhoenixSendResponse, slots?: { slot: string; last: string }): HTMLElement {
  const sent = send.status === "sent";
  const url = solscanTxUrl(send.tx_signature);
  return h(
    "div",
    { class: "order-done", id: "order-done", "data-status": send.status },
    h("p", { class: sent ? "ok" : "bad", id: "order-done-title" }, sent ? t("ord.done.title") : t("ord.done.failed", { detail: send.detail ?? send.status })),
    sent && h("p", { class: "muted small" }, t("ord.done.note")),
    send.tx_signature && h("dl", { class: "kv" }, h("dt", {}, t("ord.done.sig")), h("dd", { class: "mono small", id: "order-done-sig" }, send.tx_signature)),
    url && h("a", { class: "button secondary", id: "order-solscan", href: url, target: "_blank", rel: "noopener noreferrer" }, t("ord.done.solscan")),
    url && h("p", { class: "muted small" }, t("ord.done.solscanNote")),
    slots && h("p", { class: "muted small" }, t("phx.common.slots", { slot: slots.slot, last: slots.last })),
  );
}

// ---- 13·G7 출금 ----

/**
 * 주소가 이 금고에 연결한 지갑인지(정확히 같은 글자). 화면 표시만 바꾼다(주소록·한도 검사와 무관).
 * 연결 지갑은 Solana(Phantom) 주소이므로 Solana 네트워크 출금일 때만 맞춰 본다(리뷰 1회차)
 */
export function isConnectedWallet(address: string, wallets: readonly string[], network?: string): boolean {
  if (network !== undefined && !/^(SOL|SOLANA)$/i.test(network.trim())) return false;
  return wallets.some((w) => w.length > 0 && w === address);
}

/** "Your connected wallet" 표시(13, C 결정). "처음 보내는 주소" 경고 자리에 둔다 */
export function connectedWalletNote(): HTMLElement {
  return h("p", { class: "ok small", id: "withdraw-connected" }, h("strong", {}, t("ord.wd.connected")), " — ", t("ord.wd.connectedNote"));
}

/**
 * G7 Phoenix → 내 지갑 출금 화면 틀. 출금 경로가 아직 없어 미리보기에서만 그린다(버튼 동작 없음).
 * 값은 예시이고, 실제로 만들 때는 params에서 직접 만든다(규칙 3).
 * "Your connected wallet"은 넘겨받은 연결 지갑 목록(connectedWalletAddresses와 같은 기준)과 정확히 같을 때만 보인다(리뷰 3회차)
 */
export function phoenixWithdrawFrame(v: { amount: string; to_label: string; address: string }, now: number, expiresAt: string, wallets: readonly string[]): HTMLElement[] {
  const addressOk = isSolanaPubkey(v.address) && isConnectedWallet(v.address, wallets);
  return [
    h("section", { class: "card", id: "phoenix-withdraw" },
      h("p", { class: "warn real-badge" }, t("phx.realModeBadge")),
      h("p", { class: "muted" }, t("ord.pwd.title")),
      h("div", { class: "order-head" }, h("div", { class: "amount" }, `${v.amount} USDC`), timeChip(expiresAt, now)),
      h("dl", { class: "kv" },
        h("dt", {}, t("ord.pwd.to")), h("dd", {}, h("strong", {}, v.to_label)),
        h("dt", {}, t("apv.field.addressFull")), h("dd", { class: "mono" }, v.address),
        h("dt", {}, t("ord.pwd.network")), h("dd", {}, t("ord.pwd.networkValue"))),
      addressOk && connectedWalletNote(),
      h("p", { class: "small", id: "phoenix-withdraw-always" }, t("ord.pwd.always")),
      h("p", { class: "muted small" }, t("ord.pwd.notYet")),
      h("button", { disabled: true }, t("ord.pwd.approve")),
      h("p", { class: "muted small only-these" }, t("ord.onlyThese"))),
  ];
}
