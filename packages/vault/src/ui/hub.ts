import type { PhoenixInfoResponse } from "@elysia-aid/shared";
import { h, copyButton } from "../dom.js";
import type { PhoenixApi } from "../phoenix/api.js";
import { phantomStatus, type PhantomStore } from "../phoenix/phantom-flow.js";
import type { StoredPhoenixDelegateKey } from "../store.js";
import { replacedCard } from "./guide.js";
import { pendingButton, pendingProblem, pendingReplaced, type CollectedPending } from "./pending.js";
import { t, type MsgKey } from "../i18n/index.js";

/**
 * 홈 재설계(#143, 디자이너 시안 F·I, 실거래 피드백 12·13). 서버 모드에서 기기가 연결된 금고의 홈을 이 조각들로 그린다.
 * 모든 조각은 상태를 인자로만 받는다(시험·미리보기가 예시 상태로 그린다). 서버·지갑이 준 글자는 textContent로만 넣는다(dom.ts).
 *
 * - Ask Claude(F): 거래소 상태에 따른 예시 문장, 시작 문장(피드백 13)과 복사, 프로젝트 지침 안내, "go" 안내.
 * - 통합 승인함: 일반 승인·Phoenix 주문·한도 공유를 한 목록으로(ui/pending.ts collectPending). "All requests >"는 #/requests.
 * - 거래소 목록: Phoenix(상태·잔고, 입구는 여기), Pacifica(준비 중). 켜짐 = 서버의 위임 기록(link)이 있음(사용자 결정 2026-12-08 3번).
 * - Gap Arbitrage(I-2): 실제 가격 출처는 후속 이슈다(사용자 결정 2026-12-08 1번). Pacifica가 준비 중인 동안은 "준비 중"으로 보인다.
 *   버튼은 켠 거래소 수(0·1·2)로 정한다. 표시만 하고 주문·서명을 하지 않는다. "정보 제공용"을 늘 표시한다.
 */

/** Pacifica 준비 여부. 준비되면 거래소 목록·갭 카드가 함께 바뀐다(지금은 준비 중, 사용자 결정 2026-12-08) */
export const PACIFICA_READY = false;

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
  /** Pacifica 준비 여부(PACIFICA_READY). 준비 중이면 켤 수 없다 */
  pacificaReady: boolean;
}

/**
 * 켠 거래소 수(예시 문장·갭 버튼이 쓴다). Pacifica는 준비 중이라 지금은 Phoenix만 센다.
 * 위임 기록(link)이 있으면 켜짐으로 센다(사용자 결정 2026-12-08 3번). 이 폰의 위임 키가 달라도(keyMismatch) 센다:
 * 표시용이고, 주문 승인·서명 경로는 이 값을 쓰지 않는다. 어긋남은 거래소 목록의 상태 문구와 할 일("확인 필요")이 알린다.
 */
export function enabledVenues(v: VenueState): number {
  return v.phoenix.kind === "enabled" ? 1 : 0;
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

/** 서버·저장소에서 거래소 상태를 읽는다. 실패하면 unknown(홈을 막지 않는다) */
export async function loadVenueState(api: Pick<PhoenixApi, "info">, store: PhantomStore, loadKey: () => Promise<StoredPhoenixDelegateKey | null>, now: () => number = Date.now): Promise<VenueState> {
  let info: PhoenixInfoResponse | null = null;
  try {
    info = await api.info();
  } catch {
    info = null;
  }
  const session = await store.loadSession().catch(() => null);
  const key = await loadKey().catch(() => null);
  return { phoenix: phoenixVenueOf(info, key, phantomStatus(session, now()).state === "connected"), pacificaReady: PACIFICA_READY };
}

// ---- Ask Claude (F) ----

/** 켠 거래소 수에 따른 예시 문장 키: 0곳 정보 조회, 1곳 잔고·포지션, 2곳 아비트리지까지 */
export function exampleKeys(enabled: number): MsgKey[] {
  if (enabled <= 0) return ["hub.ask.ex.capabilities", "hub.ask.ex.gap"];
  if (enabled === 1) return ["hub.ask.ex.balance", "hub.ask.ex.positions"];
  return ["hub.ask.ex.balance", "hub.ask.ex.positions", "hub.ask.ex.arb"];
}

export function askClaudeCard(enabled: number): HTMLElement {
  const start = t("hub.ask.start");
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
      h(
        "li",
        { id: "venue-pacifica", "data-state": v.pacificaReady ? "off" : "soon" },
        h("div", { class: "body" }, h("div", { class: "name" }, "Pacifica"), h("div", { class: "small" }, h("span", { class: "badge", id: "venue-pacifica-soon" }, t("hub.venues.soon")))),
        h("button", { class: "small-btn", disabled: true }, t("hub.venues.enable")),
      ),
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

/** 켠 거래소 수에 따른 버튼: 0곳 "Enable both venues"(지금은 Phoenix만), 1곳 "Enable Pacifica to try it"(준비 중이면 비활성), 2곳 "Try it in Claude" */
function gapAction(enabled: number, pacificaReady: boolean, go: (r: string) => void, phoenixOpen: boolean): HTMLElement {
  if (enabled >= 2) return h("div", { id: "gap-action", "data-venues": "2" }, copyButton(t("hub.ask.ex.arb"), t("hub.gap.try"), ""));
  // Pacifica 켜기 화면은 아직 없다(준비 중). 준비되면 후속 이슈가 이 버튼의 갈 곳을 정한다(지금은 늘 비활성)
  if (enabled === 1)
    return h("div", { id: "gap-action", "data-venues": "1" }, h("button", { class: "secondary", disabled: true, "data-ready": String(pacificaReady) }, t("hub.gap.enablePacifica")));
  return h(
    "div",
    { id: "gap-action", "data-venues": "0" },
    // 이 서버에서 Phoenix가 닫혀 있으면 켤 수 없는 곳으로 보내지 않는다(리뷰 2회차)
    h("button", { class: "secondary", disabled: !phoenixOpen, onclick: () => go("#/phoenix") }, t("hub.gap.enableBoth")),
    !pacificaReady && h("p", { class: "muted small" }, t("hub.gap.enableBothNote")),
  );
}

export function gapCardView(s: GapState, enabled: number, pacificaReady: boolean, go: (r: string) => void, phoenixOpen = true): HTMLElement {
  return h(
    "section",
    { class: "card", id: "gap-card" },
    h("h2", {}, t("hub.gap.title"), " ", h("span", { class: "muted small" }, "SOL-PERP")),
    gapBody(s),
    gapAction(enabled, pacificaReady, go, phoenixOpen),
    h("p", { class: "muted small", id: "gap-info" }, t("hub.gap.info")),
  );
}

/**
 * 갭 카드. Pacifica가 준비 중이거나 가격 출처가 없으면 "준비 중"(실패 문구로 보이지 않게, 사용자 결정 2026-12-08 1번).
 * 출처가 있으면 불러오는 중으로 그린 뒤 결과로 바꾼다. 돌려주는 promise는 다 그렸을 때 끝난다(시험용).
 */
export function gapCard(source: GapSource | null, v: VenueState, go: (r: string) => void): { el: HTMLElement; done: Promise<GapState> } {
  const enabled = enabledVenues(v);
  const phoenixOpen = v.phoenix.kind !== "closed";
  if (!v.pacificaReady || !source) {
    const s: GapState = { kind: "soon" };
    return { el: gapCardView(s, enabled, v.pacificaReady, go, phoenixOpen), done: Promise.resolve(s) };
  }
  const el = gapCardView({ kind: "loading" }, enabled, v.pacificaReady, go, phoenixOpen);
  const done = source()
    .then((q) => gapStateOf(q))
    .catch((): GapState => ({ kind: "failed" }))
    .then((s) => {
      el.querySelector("#gap-state")!.replaceWith(gapBody(s));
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
