import type { PacificaInfoResponse, PacificaLink, PhoenixInfoResponse } from "@elysia-aid/shared";
import { h, copyButton } from "../dom.js";
import type { PhoenixApi } from "../phoenix/api.js";
import { phantomStatus, type PhantomStore } from "../phoenix/phantom-flow.js";
import type { StoredPacificaMainnetKey, StoredPhoenixDelegateKey } from "../store.js";
import { replacedCard } from "./guide.js";
import { pendingButton, pendingProblem, pendingReplaced, type CollectedPending } from "./pending.js";
import { t, type MsgKey } from "../i18n/index.js";

/**
 * 홈 재설계(#143, 디자이너 시안 F·I, 실거래 피드백 12·13). 서버 모드에서 기기가 연결된 금고의 홈을 이 조각들로 그린다.
 * 모든 조각은 상태를 인자로만 받는다(시험·미리보기가 예시 상태로 그린다). 서버·지갑이 준 글자는 textContent로만 넣는다(dom.ts).
 *
 * - Ask Claude(F): 거래소 상태에 따른 예시 문장, 시작 문장(피드백 13)과 복사, 프로젝트 지침 안내, "go" 안내.
 * - 통합 승인함: 일반 승인·Phoenix 주문·한도 공유를 한 목록으로(ui/pending.ts collectPending). "All requests >"는 #/requests.
 * - 거래소 목록: Phoenix(상태·잔고, 입구는 여기), Pacifica(#152: 서버 info로 열림·닫힘, 닫히면 "준비 중"과 닫힌 이유).
 *   Phoenix 켜짐 = 서버의 위임 기록(link)이 있음(사용자 결정 2026-12-08 3번). Pacifica 켜짐 = 등록 확인까지 끝남.
 * - Gap Arbitrage(I-2): 실제 가격 출처는 후속 이슈다(사용자 결정 2026-12-08 1번). 출처가 없거나 Pacifica가 닫혀 있으면 "준비 중"으로 보인다.
 *   버튼은 켠 거래소 수(0·1·2)로 정한다. 표시만 하고 주문·서명을 하지 않는다. "정보 제공용"을 늘 표시한다.
 */

/**
 * Pacifica 상태(#152 할 일 6). 서버 GET /vault/pacifica/info로 정한다: 닫혀 있으면 closed(닫힌 이유를 보인다),
 * 열려 있으면 이 금고의 agent 키가 등록되고 등록 확인까지 끝났을 때만 enabled(Phoenix의 "위임 기록 있음"에 해당, 운영 세션 지시 2026-12-08).
 * 등록만 되고 확인 전이면 registered. closed의 hasKey: 이 기기에 agent 키가 있는지(있으면 해지하러 갈 수 있어야 한다, #160 결정).
 */
export type PacificaVenue =
  | { kind: "closed"; reasons: string[]; hasKey: boolean }
  | { kind: "unknown" }
  | { kind: "off" }
  | { kind: "registered" }
  | { kind: "enabled" };

export type PacificaBound = "none" | "other" | "unchecked" | "refused" | "bound";

/**
 * 서버 등록 기록(link)이 이 금고의 agent 키이고 등록 확인(없는 주문 취소)이 끝났는지. 허용 목록으로 본다:
 * 서명 오류가 아닌 거부(other_refused·permission_refused)일 때만 "bound". 인증 오류·응답 없음·받아들여짐(없는 주문 취소가
 * 받아들여진 예상 밖 응답)은 등록됐다고 보지 않는다. 등록 확인 코드 표(PACIFICA_AGENT_PROBE_TABLE)는 실측 뒤 사람이 채우므로
 * 지금은 코드까지 맞추지 않는다(화면 문구도 "코드 미확정"이라고 말한다. 자동 실행 판정 judgeAgentProbe는 따로 막힘).
 * 표시와 주문 화면의 I-3 분기에만 쓴다(서명·재검증은 이 값을 쓰지 않는다).
 */
export function pacificaBoundOf(link: PacificaLink | null, key: Pick<StoredPacificaMainnetKey, "publicKey" | "account"> | null): PacificaBound {
  if (!link) return "none";
  if (!key || link.agent_wallet !== key.publicKey || link.account !== key.account) return "other";
  if (!link.probe) return "unchecked";
  return link.probe.agent_bound === "other_refused" || link.probe.agent_bound === "permission_refused" ? "bound" : "refused";
}

export function pacificaVenueOf(info: PacificaInfoResponse | null, key: StoredPacificaMainnetKey | null): PacificaVenue {
  if (!info) return { kind: "unknown" };
  if (!info.enabled) return { kind: "closed", reasons: info.reasons, hasKey: !!key };
  const b = pacificaBoundOf(info.link, key);
  if (b === "bound") return { kind: "enabled" };
  return b === "none" ? { kind: "off" } : { kind: "registered" };
}

export type BalanceState = { kind: "loading" } | { kind: "none" } | { kind: "failed" } | { kind: "ok"; usdc: string };

/** Phoenix 상태. enabled = 서버에 위임 기록(link)이 있다. wallet = Phantom 지갑만 연결됨 */
export type PhoenixVenue =
  | { kind: "closed" }
  | { kind: "unknown" }
  | { kind: "off" }
  | { kind: "wallet" }
  | { kind: "enabled"; keyMismatch: boolean };

export interface VenueState {
  phoenix: PhoenixVenue;
  pacifica: PacificaVenue;
}

/** Pacifica를 이 서버에서 켤 수 있는지(열림 여부를 모르면 화면에서 다시 확인하게 연다) */
export function pacificaOpen(v: VenueState): boolean {
  return v.pacifica.kind !== "closed";
}

/**
 * 켠 거래소 수(예시 문장·갭 버튼이 쓴다). Pacifica는 등록 확인까지 끝났을 때만 센다.
 * 위임 기록(link)이 있으면 켜짐으로 센다(사용자 결정 2026-12-08 3번). 이 폰의 위임 키가 달라도(keyMismatch) 센다:
 * 표시용이고, 주문 승인·서명 경로는 이 값을 쓰지 않는다. 어긋남은 거래소 목록의 상태 문구와 할 일("확인 필요")이 알린다.
 */
export function enabledVenues(v: VenueState): number {
  return (v.phoenix.kind === "enabled" ? 1 : 0) + (v.pacifica.kind === "enabled" ? 1 : 0);
}

/**
 * Phoenix 상태를 정한다(표시용). 서버 위임 기록(link)이 있으면 켜짐(사용자 결정 2026-12-08 3번).
 * 이 폰의 위임 키가 그 기록과 다르면 켜짐으로 두되 확인하라고 알린다.
 */
export function phoenixVenueOf(info: PhoenixInfoResponse | null, key: StoredPhoenixDelegateKey | null, walletConnected: boolean): PhoenixVenue {
  if (!info) return { kind: "unknown" };
  if (!info.enabled) return { kind: "closed" };
  if (info.link) return { kind: "enabled", keyMismatch: !key || key.publicKey !== info.link.delegate || key.authority !== info.link.authority };
  return walletConnected ? { kind: "wallet" } : { kind: "off" };
}

export interface PacificaVenueSource {
  info: () => Promise<PacificaInfoResponse>;
  loadKey: () => Promise<StoredPacificaMainnetKey | null>;
}

/** 서버·저장소에서 거래소 상태를 읽는다. 실패하면 unknown(홈을 막지 않는다). Pacifica 출처가 없으면 unknown */
export async function loadVenueState(
  api: Pick<PhoenixApi, "info">,
  store: PhantomStore,
  loadKey: () => Promise<StoredPhoenixDelegateKey | null>,
  now: () => number = Date.now,
  pacifica: PacificaVenueSource | null = null,
): Promise<VenueState> {
  const [info, pInfo] = await Promise.all([api.info().catch(() => null), pacifica ? pacifica.info().catch(() => null) : Promise.resolve(null)]);
  const session = await store.loadSession().catch(() => null);
  const key = await loadKey().catch(() => null);
  const pKey = pacifica ? await pacifica.loadKey().catch(() => null) : null;
  return { phoenix: phoenixVenueOf(info, key, phantomStatus(session, now()).state === "connected"), pacifica: pacificaVenueOf(pInfo, pKey) };
}

// ---- Ask Claude (F) ----

/** 켠 거래소 수에 따른 예시 문장 키: 0곳 정보 조회, 1곳 잔고·포지션, 2곳 아비트리지까지 */
export function exampleKeys(enabled: number): MsgKey[] {
  if (enabled <= 0) return ["hub.ask.ex.capabilities", "hub.ask.ex.gap"];
  if (enabled === 1) return ["hub.ask.ex.balance", "hub.ask.ex.positions"];
  return ["hub.ask.ex.balance", "hub.ask.ex.positions", "hub.ask.ex.arb"];
}

/** 주문 문장을 만들 수 있는 거래소(켜진 곳만) */
export type OrderVenue = "phoenix" | "pacifica";
const ORDER_VENUE_NAME: Record<OrderVenue, string> = { phoenix: "Phoenix", pacifica: "Pacifica" };

export function orderVenues(v: VenueState): OrderVenue[] {
  return [...(v.phoenix.kind === "enabled" ? (["phoenix"] as const) : []), ...(v.pacifica.kind === "enabled" ? (["pacifica"] as const) : [])];
}

export interface OrderDraft {
  venue: OrderVenue;
  market: string;
  side: "buy" | "sell";
  size: string;
  limit: string;
}

const POSITIVE_DECIMAL = /^(0|[1-9]\d*)(\.\d+)?$/;

/**
 * AI에게 보낼 주문 문장. 거래소·마켓·방향·수량·가격 한도가 모두 있어야 만든다(하나라도 비거나 잘못되면 null).
 * 값을 사용자가 정해 문장에 담으므로 AI가 대신 투자 판단을 할 일이 없다. 실행은 여전히 금고 승인 뒤다.
 */
export function orderSentence(d: OrderDraft): string | null {
  const market = d.market.trim().toUpperCase();
  const size = d.size.trim();
  const limit = d.limit.trim();
  if (!/^[A-Z0-9]{1,20}$/.test(market)) return null;
  if (!POSITIVE_DECIMAL.test(size) || !(Number(size) > 0)) return null;
  if (!POSITIVE_DECIMAL.test(limit) || !(Number(limit) > 0)) return null;
  return t("hub.order.sentence", {
    venue: ORDER_VENUE_NAME[d.venue],
    market,
    size,
    side: t(d.side === "buy" ? "hub.order.buy" : "hub.order.sell"),
    limitWord: t(d.side === "buy" ? "hub.order.limitWordBuy" : "hub.order.limitWordSell"),
    limit,
  });
}

/** 주문 문장 만들기(켜진 거래소가 있을 때만). 입력이 바뀔 때마다 문장을 다시 만들고, 다 채워져야 복사할 수 있다 */
export function orderBuilder(venues: OrderVenue[]): HTMLElement | false {
  if (venues.length === 0) return false;
  const venue = h("select", { id: "order-venue" }, ...venues.map((v) => h("option", { value: v }, ORDER_VENUE_NAME[v])));
  const market = h("input", { id: "order-market", type: "text", value: "SOL", autocapitalize: "characters", spellcheck: "false", maxlength: "20" });
  const side = h("select", { id: "order-side" }, h("option", { value: "buy" }, t("hub.order.buy")), h("option", { value: "sell" }, t("hub.order.sell")));
  const size = h("input", { id: "order-size", type: "text", inputmode: "decimal", placeholder: "0.1" });
  const limit = h("input", { id: "order-limit", type: "text", inputmode: "decimal" });
  const limitLabel = h("span", {}, t("hub.order.limitBuy"));
  const out = h("p", { class: "quote small", id: "order-sentence" });
  const status = h("span", { class: "small muted", role: "status" });
  const copy = h("button", { class: "secondary", id: "order-copy", disabled: true }, t("hub.order.copy"));
  let current: string | null = null;
  const update = () => {
    const sd = side.value === "sell" ? "sell" : "buy";
    limitLabel.textContent = t(sd === "buy" ? "hub.order.limitBuy" : "hub.order.limitSell");
    current = orderSentence({ venue: venue.value as OrderVenue, market: market.value, side: sd, size: size.value, limit: limit.value });
    out.textContent = current ?? t("hub.order.incomplete");
    out.classList.toggle("muted", current === null);
    copy.disabled = current === null;
    status.textContent = "";
  };
  for (const el of [venue, side]) el.addEventListener("change", update);
  for (const el of [market, size, limit]) el.addEventListener("input", update);
  copy.addEventListener("click", async () => {
    if (!current) return;
    try {
      await navigator.clipboard.writeText(current);
      status.textContent = t("common.copied");
    } catch {
      status.textContent = t("common.copyFailed");
    }
  });
  const field = (label: Node | string, el: HTMLElement) => h("label", { class: "order-field" }, typeof label === "string" ? h("span", {}, label) : label, el);
  const box = h(
    "details",
    { class: "other order-builder", id: "order-builder" },
    h("summary", {}, t("hub.order.title")),
    h("p", { class: "small muted" }, t("hub.order.intro")),
    h(
      "div",
      { class: "order-fields" },
      field(t("hub.order.venue"), venue),
      field(t("hub.order.market"), market),
      field(t("hub.order.side"), side),
      field(t("hub.order.size"), size),
      field(limitLabel, limit),
    ),
    out,
    h("span", { class: "copy" }, copy, status),
  );
  update();
  return box;
}

export function askClaudeCard(enabled: number, venues: OrderVenue[] = []): HTMLElement {
  const start = t("hub.ask.start");
  const refuseNote = t("hub.ask.refuseNote");
  return h(
    "section",
    { class: "card", id: "ask-claude" },
    h("h2", {}, t("hub.ask.title")),
    h("p", { class: "small" }, h("strong", {}, t("hub.ask.examples"))),
    h(
      "ul",
      { class: "ask-examples", id: "ask-examples" },
      ...exampleKeys(enabled).map((k) => h("li", { "data-key": k }, h("span", { class: "quote" }, `“${t(k)}”`), " ", copyButton(t(k), t("hub.ask.copy"), "secondary small-btn"))),
    ),
    h("div", { class: "start-sentence", id: "start-sentence" },
      h("p", { class: "small" }, h("strong", {}, t("hub.ask.startTitle"))),
      h("p", { class: "quote small", id: "start-text" }, start),
      h("p", { class: "muted small" }, t("hub.ask.startWhy")),
      h("span", { id: "copy-start" }, copyButton(start, t("hub.ask.copyStart")))),
    h("details", { class: "other", id: "ask-project" }, h("summary", {}, t("hub.ask.projectSummary")), h("p", { class: "small" }, t("hub.ask.projectBody"))),
    h("p", { class: "small", id: "ask-go-line" }, t("hub.ask.goLine")),
    h("details", { class: "other", id: "ask-no-orders" }, h("summary", {}, t("hub.ask.noOrderSummary")), h("p", { class: "small" }, t("hub.ask.noOrderBody"))),
    venues.length > 0 &&
      h(
        "details",
        { class: "other refusal-help", id: "ask-refused" },
        h("summary", {}, t("hub.ask.refuseSummary")),
        h("p", { class: "small" }, t("hub.ask.refuseBody")),
        h("p", { class: "quote small" }, refuseNote),
        copyButton(refuseNote, t("hub.ask.refuseNoteCopy")),
      ),
    orderBuilder(venues),
  );
}

// ---- 통합 승인함 ----

/**
 * 홈 위쪽의 승인 목록. 많으면 max건만 보이고 나머지는 "All requests >"(#/requests)에서 본다.
 * 목록을 못 받으면 빈 목록처럼 보이지 않게 이유를 보인다(일부만 실패해도, 리뷰 1회차).
 */
export function inboxCard(c: CollectedPending, go: (r: string) => void, max = 5): HTMLElement {
  // 다른 곳에서 로그인해 끊겼으면 목록 대신 이유와 다시 연결 버튼(4-1, 예전 pendingCard와 같다)
  const replaced = pendingReplaced(c);
  if (replaced) return replacedCard(replaced.message, () => go("#/link"));
  const box = h(
    "section",
    { class: "card", id: "inbox" },
    h("div", { class: "card-head" }, h("h2", {}, t("hub.inbox.title")), h("button", { class: "link", id: "inbox-all", onclick: () => go("#/requests") }, t("hub.inbox.all"))),
  );
  box.append(...pendingProblem(c, go));
  if (c.failed) return box;
  const items = c.items;
  if (items.length === 0) box.append(h("p", { class: "muted", id: "inbox-empty" }, t("hub.inbox.empty")));
  for (const it of items.slice(0, max)) box.append(pendingButton(it, go));
  if (items.length > max) box.append(h("p", { class: "muted small", id: "inbox-more" }, t("hub.inbox.more", { n: items.length - max })));
  box.append(h("button", { class: "secondary", id: "inbox-refresh", onclick: () => go("#/") }, t("hub.inbox.refresh")));
  return box;
}

// ---- 거래소 목록 ----

export function balanceText(b: BalanceState): string {
  switch (b.kind) {
    case "loading":
      return t("hub.venues.balanceLoading");
    case "none":
      return t("hub.venues.balanceNone");
    case "failed":
      return t("hub.venues.balanceFailed");
    case "ok":
      return t("hub.venues.balance", { amount: b.usdc });
  }
}

const PHOENIX_STATUS: Record<PhoenixVenue["kind"], MsgKey> = {
  closed: "hub.venues.closed",
  unknown: "hub.venues.unknown",
  off: "hub.venues.off",
  wallet: "hub.venues.walletOnly",
  enabled: "hub.venues.enabled",
};

const PACIFICA_STATUS: Record<PacificaVenue["kind"], MsgKey> = {
  closed: "hub.venues.pacClosed",
  unknown: "hub.venues.unknown",
  off: "hub.venues.off",
  registered: "hub.venues.pacRegistered",
  enabled: "hub.venues.pacEnabled",
};

/**
 * Pacifica 줄(#152): 닫혀 있으면 "준비 중" 배지와 닫힌 이유(서버 문구, 번역하지 않음).
 * 닫혀 있어도 이 기기에 agent 키가 있으면 "키 해지" 버튼으로 Pacifica 화면에 보낸다(화면 안에서는 해지만 켜짐, #160 결정 "스위치가 꺼져도 해지 가능").
 * 키가 없으면 버튼을 막는다. 열려 있으면 Pacifica 화면(#/pacifica)으로 간다. 켜짐 = 등록 확인까지 끝남
 */
function pacificaItem(p: PacificaVenue, go: (r: string) => void): HTMLElement {
  const closed = p.kind === "closed";
  const revokeOnly = p.kind === "closed" && p.hasKey;
  return h(
    "li",
    { id: "venue-pacifica-item", "data-state": p.kind },
    h("div", { class: "body" },
      h("div", { class: "name" }, "Pacifica ", h("span", { class: "muted small" }, t("hub.venues.pacificaSub"))),
      closed
        ? h("div", { class: "small" }, h("span", { class: "badge", id: "venue-pacifica-soon" }, t("hub.venues.soon")))
        : h("div", { class: "small", id: "venue-pacifica-status" }, t(PACIFICA_STATUS[p.kind])),
      closed && p.reasons.length > 0 && h("ul", { class: "muted small", id: "venue-pacifica-reasons" }, ...p.reasons.map((r) => h("li", {}, r)))),
    h("button", {
      class: p.kind === "enabled" ? "secondary small-btn" : "small-btn",
      id: "venue-pacifica",
      disabled: closed && !revokeOnly,
      onclick: () => go("#/pacifica"),
    }, revokeOnly ? t("hub.venues.pacRevoke") : p.kind === "enabled" || p.kind === "unknown" ? t("hub.venues.open") : t("hub.venues.enable")),
  );
}

/** 거래소 목록. Phoenix 화면으로 가는 입구는 여기다(설정이 아니라). balance는 켜졌을 때만 보인다 */
export function venuesCard(v: VenueState, go: (r: string) => void, balance: BalanceState = { kind: "loading" }): HTMLElement {
  const p = v.phoenix;
  const phoenixBtn =
    p.kind === "closed"
      ? false
      : h("button", { class: p.kind === "enabled" ? "secondary small-btn" : "small-btn", id: "venue-phoenix-go", onclick: () => go("#/phoenix") }, p.kind === "enabled" || p.kind === "unknown" ? t("hub.venues.open") : t("hub.venues.enable"));
  return h(
    "section",
    { class: "card", id: "venues" },
    h("h2", {}, t("hub.venues.title")),
    h(
      "ul",
      { class: "venue-list" },
      h(
        "li",
        { id: "venue-phoenix", "data-state": p.kind },
        h("div", { class: "body" },
          h("div", { class: "name" }, "Phoenix ", h("span", { class: "muted small" }, t("hub.venues.phoenixSub"))),
          // 위임 키가 이 폰과 다르면 "이 금고에 위임됨"이라고 하지 않는다(리뷰 1회차)
          h("div", { class: "small", id: "venue-phoenix-status" }, t(p.kind === "enabled" && p.keyMismatch ? "hub.venues.enabledOther" : PHOENIX_STATUS[p.kind])),
          p.kind === "enabled" && h("div", { class: "small", id: "phoenix-balance" }, balanceText(balance)),
          p.kind === "enabled" && p.keyMismatch && h("div", { class: "warn small", id: "venue-phoenix-mismatch" }, t("hub.venues.keyMismatch"))),
        phoenixBtn,
      ),
      pacificaItem(v.pacifica, go),
    ),
    h("p", { class: "muted small" }, t("hub.venues.laterNote")),
  );
}

/** 켜진 Phoenix의 잔고를 받아 #phoenix-balance 줄에 채운다(홈을 막지 않게 그린 뒤에 부른다) */
export async function fillPhoenixBalance(card: HTMLElement, api: PhoenixApi): Promise<BalanceState> {
  const line = card.querySelector("#phoenix-balance");
  if (!line) return { kind: "none" };
  let b: BalanceState;
  try {
    const r = api.balance ? await api.balance() : null;
    b = r && r.balance_usdc !== null ? { kind: "ok", usdc: r.balance_usdc } : { kind: "none" };
  } catch {
    b = { kind: "failed" };
  }
  line.textContent = balanceText(b);
  return b;
}

// ---- Gap Arbitrage (I-2) ----

export type GapQuote = { pacifica: string; phoenix: string };
/** 가격 출처(후속 이슈). 지금 배포에는 없다(null) */
export type GapSource = () => Promise<GapQuote>;
export type GapState = { kind: "soon" } | { kind: "loading" } | { kind: "failed" } | { kind: "none"; quote: GapQuote } | { kind: "ok"; quote: GapQuote; pct: string };

/** 갭 = |두 가격 차이| ÷ 낮은 가격(퍼센트, 소수 셋째 자리). 가격이 이상하면 null(실패로 보인다) */
export function gapPercent(q: GapQuote): number | null {
  const a = Number(q.pacifica);
  const b = Number(q.phoenix);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return null;
  return (Math.abs(a - b) / Math.min(a, b)) * 100;
}

export function gapStateOf(q: GapQuote): GapState {
  const p = gapPercent(q);
  if (p === null) return { kind: "failed" };
  const pct = p.toFixed(3);
  return Number(pct) === 0 ? { kind: "none", quote: q } : { kind: "ok", quote: q, pct };
}

/** 카드 본문(상태 줄 + 가격). 상태는 인자로 받는다 */
function gapBody(s: GapState): HTMLElement {
  const box = h("div", { id: "gap-state", "data-state": s.kind });
  const prices = (q: GapQuote) =>
    h("dl", { class: "kv", id: "gap-prices" }, h("dt", {}, "Pacifica"), h("dd", { class: "mono" }, q.pacifica), h("dt", {}, "Phoenix"), h("dd", { class: "mono" }, q.phoenix));
  switch (s.kind) {
    case "soon":
      box.append(h("p", { class: "muted small" }, h("span", { class: "badge" }, t("hub.venues.soon")), " ", t("hub.gap.soon")));
      break;
    case "loading":
      box.append(h("p", { class: "muted small" }, t("hub.gap.loading")));
      break;
    case "failed":
      box.append(h("p", { class: "bad small" }, t("hub.gap.failed")));
      break;
    case "none":
      box.append(h("p", { class: "small" }, t("hub.gap.none")), prices(s.quote));
      break;
    case "ok":
      box.append(h("p", { class: "gap-big", id: "gap-pct" }, t("hub.gap.gap", { pct: s.pct })), prices(s.quote), h("p", { class: "muted small" }, t("hub.gap.formula")));
      break;
  }
  return box;
}

/**
 * 켠 거래소 수에 따른 버튼: 0곳 "Enable both venues"(Phoenix부터), 1곳 켜지 않은 쪽 켜기(그 서버에서 닫혀 있으면 비활성), 2곳 "Try it in Claude".
 * 1곳일 때 Phoenix만 켜졌으면 Pacifica 화면으로, Pacifica만 켜졌으면 Phoenix 화면으로 간다(#152)
 */
/**
 * "Try it in Claude" 예시 문장. 갭이 보이면 카드의 값과 잇는다: 낮은 가격 쪽 롱, 높은 쪽 숏, 본 갭(참고).
 * 금액은 소액 상한 안의 예시(50 USDC)이고, 실제 값은 AI가 요청을 만들고 금고 승인 화면에서 확인한다.
 */
export function gapExample(s: GapState): string {
  if (s.kind !== "ok") return t("hub.ask.ex.arb");
  const pacLow = Number(s.quote.pacifica) < Number(s.quote.phoenix);
  return t("hub.ask.ex.arbGap", { long: pacLow ? "Pacifica" : "Phoenix", short: pacLow ? "Phoenix" : "Pacifica", pct: s.pct });
}

function gapAction(v: VenueState, go: (r: string) => void, s: GapState = { kind: "soon" }): HTMLElement {
  const enabled = enabledVenues(v);
  const phoenixOpen = v.phoenix.kind !== "closed";
  const pacOpen = pacificaOpen(v);
  if (enabled >= 2) return h("div", { id: "gap-action", "data-venues": "2", "data-example": s.kind === "ok" ? "gap" : "plain" }, copyButton(gapExample(s), t("hub.gap.try"), ""));
  if (enabled === 1) {
    const needPacifica = v.pacifica.kind !== "enabled";
    const open = needPacifica ? pacOpen : phoenixOpen;
    return h("div", { id: "gap-action", "data-venues": "1" },
      h("button", { class: "secondary", disabled: !open, "data-ready": String(open), onclick: () => go(needPacifica ? "#/pacifica" : "#/phoenix") }, needPacifica ? t("hub.gap.enablePacifica") : t("hub.gap.enablePhoenix")));
  }
  return h(
    "div",
    { id: "gap-action", "data-venues": "0" },
    // 이 서버에서 Phoenix가 닫혀 있으면 켤 수 없는 곳으로 보내지 않는다(리뷰 2회차). Phoenix가 닫혀 있고 Pacifica가 열려 있으면 Pacifica부터
    h("button", { class: "secondary", disabled: !phoenixOpen && !pacOpen, onclick: () => go(phoenixOpen ? "#/phoenix" : "#/pacifica") }, t("hub.gap.enableBoth")),
    !pacOpen && h("p", { class: "muted small" }, t("hub.gap.enableBothNote")),
  );
}

export function gapCardView(s: GapState, v: VenueState, go: (r: string) => void): HTMLElement {
  return h(
    "section",
    { class: "card", id: "gap-card" },
    h("h2", {}, t("hub.gap.title"), " ", h("span", { class: "muted small" }, "SOL-PERP")),
    gapBody(s),
    gapAction(v, go, s),
    h("p", { class: "muted small", id: "gap-info" }, t("hub.gap.info")),
  );
}

/**
 * 갭 카드. Pacifica가 이 서버에서 닫혀 있거나 가격 출처가 없으면 "준비 중"(실패 문구로 보이지 않게, 사용자 결정 2026-12-08 1번).
 * 출처가 있으면 불러오는 중으로 그린 뒤 결과로 바꾼다. 돌려주는 promise는 다 그렸을 때 끝난다(시험용).
 */
export function gapCard(source: GapSource | null, v: VenueState, go: (r: string) => void): { el: HTMLElement; done: Promise<GapState> } {
  if (!pacificaOpen(v) || !source) {
    const s: GapState = { kind: "soon" };
    return { el: gapCardView(s, v, go), done: Promise.resolve(s) };
  }
  const el = gapCardView({ kind: "loading" }, v, go);
  const done = source()
    .then((q) => gapStateOf(q))
    .catch((): GapState => ({ kind: "failed" }))
    .then((s) => {
      el.querySelector("#gap-state")!.replaceWith(gapBody(s));
      // 예시 문장을 본 갭과 잇는다(두 곳을 켰을 때만 복사 버튼이 있다)
      el.querySelector("#gap-action")!.replaceWith(gapAction(v, go, s));
      return s;
    });
  return { el, done };
}

// ---- 연결 정보 ----

/** "Connected to Claude" 접는 행. 경고 줄은 접혀 있어도 늘 보인다. lines는 계정 줄·연결된 AI 줄(다른 묶음의 조각) */
export function connectionRow(aiCount: number | null, ...lines: (HTMLElement | false)[]): HTMLElement {
  return h(
    "section",
    { class: "card", id: "conn-row" },
    // 준비 상태를 못 받았으면(null) 접는 행은 두지 않는다. 경고 줄은 어느 경우든 보인다(리뷰 3회차)
    aiCount !== null && h("details", { class: "other", id: "conn-details" }, h("summary", {}, aiCount > 0 ? t("hub.conn.summary") : t("hub.conn.none")), ...lines),
    h("p", { class: "warn small", id: "conn-warn" }, t("hub.conn.warn")),
  );
}
