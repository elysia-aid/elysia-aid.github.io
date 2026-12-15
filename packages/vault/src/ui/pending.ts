import type { ArbPairApproval, BrokerPlanApproval, ExchangeApprovalRequest, LimitRequest, PacificaApproval, PhoenixOrderApproval } from "@elysia-aid/shared";
import { errorText, h, mount } from "../dom.js";
import { UnpairedError } from "../api.js";
import { replacedCard } from "./guide.js";
import { approvalSummary } from "../upbit-format.js";
import { venueName } from "../server-env.js";
import { fmtTime, t } from "../i18n/index.js";

/**
 * 알림을 누르면 여는 경로 #/pending(#123). 푸시는 페이로드가 없으므로(무엇이 왔는지 모른다) 금고가 서버의 대기 목록을 받아 갈 곳을 정한다.
 * - 일반 승인(#/approval/…), Phoenix 주문(#/phoenix/<승인 ID>), Pacifica 주문·취소(#/pacifica/<승인 ID>, #152), 한도 공유 요청(#/limits/…)을 모은다.
 * - 0건 → 홈, 1건 → 그 화면, 여러 건 → 홈(#143: 홈 위쪽의 통합 승인함으로 승격했다).
 * - 전체 목록은 "All requests >"(#/requests, renderPendingList)에서 본다.
 * 목록의 글자는 서버가 준 값이어도 textContent로만 넣는다(dom.ts). 경로는 금고가 ID 모양을 확인해 만든다.
 */

export interface PendingItem {
  kind: "approval" | "phoenix" | "pacifica" | "arb" | "limits" | "broker";
  /** 이동할 금고 경로 */
  route: string;
  label: string;
  expires_at: string;
}

export interface PendingSources {
  approvals: () => Promise<ExchangeApprovalRequest[]>;
  limits: () => Promise<LimitRequest[]>;
  /** Phoenix가 닫혀 있거나 서버에 없으면 빈 목록(또는 예외 — 무시한다) */
  phoenix: () => Promise<PhoenixOrderApproval[]>;
  /** Pacifica 주문·취소(#152). 닫혀 있으면 빈 목록(pacificaPendingSource). 없으면 모으지 않는다 */
  pacifica?: () => Promise<PacificaApproval[]>;
  /** Pacifica ↔ Phoenix 수동 아비트리지 쌍(#153). 두 거래소가 모두 열렸을 때만 목록이 있다(닫히면 빈 목록). 없으면 모으지 않는다 */
  arbPair?: () => Promise<ArbPairApproval[]>;
  /** 브로커 보관 계획 승인(docs/broker-link-contract.md §4). 서버에서 꺼져 있으면 빈 목록(broker/api.ts brokerPendingSource). 없으면 모으지 않는다 */
  broker?: () => Promise<BrokerPlanApproval[]>;
}

/** 아비트리지 쌍 대기 목록 출처(#153): 두 거래소가 모두 열렸을 때만 묻는다(닫힌 서버는 빈 목록, info 실패는 실패로 센다) */
export function arbPairPendingSource(infos: () => Promise<{ enabled: boolean }[]>, pending: () => Promise<ArbPairApproval[]>): () => Promise<ArbPairApproval[]> {
  return async () => ((await infos()).every((i) => i.enabled) ? pending() : []);
}

/** Pacifica 대기 목록 출처(#152): Phoenix와 같은 규칙(닫힌 서버는 빈 목록, info 실패는 실패로 센다) */
export function pacificaPendingSource(info: () => Promise<{ enabled: boolean }>, pending: () => Promise<PacificaApproval[]>): () => Promise<PacificaApproval[]> {
  return async () => ((await info()).enabled ? pending() : []);
}

/**
 * Phoenix 대기 목록 출처(리뷰 2회차). 서버에서 Phoenix가 닫혀 있으면(info.enabled=false) 빈 목록이다.
 * 닫힌 서버의 404를 실패로 세면 승인함의 "일부를 불러오지 못함" 경고가 늘 떠서 경고가 무뎌진다.
 * info 자체를 못 받으면 실패로 센다(기다리는 주문이 숨어 있을 수 있으므로).
 */
export function phoenixPendingSource(info: () => Promise<{ enabled: boolean }>, pending: () => Promise<PhoenixOrderApproval[]>): () => Promise<PhoenixOrderApproval[]> {
  return async () => ((await info()).enabled ? pending() : []);
}

const APPROVAL_ID = /^apv_[A-Za-z0-9_-]{1,64}$/;
const LIMIT_ID = /^lim_[A-Za-z0-9_-]{1,64}$/;
const ARB_ID = /^arb_[A-Za-z0-9]{16}$/;
const BROKER_ID = /^bap_[A-Za-z0-9]{16}$/;

export type PendingSourceName = "approvals" | "limits" | "phoenix" | "pacifica" | "arbPair" | "broker";

export interface CollectedPending {
  items: PendingItem[];
  /** 세 목록이 모두 실패했다 */
  failed: boolean;
  /** 모두 실패했을 때의 이유(끊김 안내용) */
  error?: unknown;
  /** 실패한 목록(일부만 실패해도 승인함이 "일부를 불러오지 못함"을 보여 준다, 리뷰 1회차) */
  failedSources: PendingSourceName[];
}

/**
 * 세 목록을 모은다. 하나가 실패해도 나머지로 정한다. 모두 실패하면 failed=true(홈으로 보내 홈 화면이 이유를 보여 준다).
 * 모양이 맞지 않는 ID는 넣지 않는다(경로에 그대로 들어가므로).
 */
export async function collectPending(src: PendingSources): Promise<CollectedPending> {
  const [a, l, p, c, r, b] = await Promise.allSettled([
    src.approvals(),
    src.limits(),
    src.phoenix(),
    src.pacifica ? src.pacifica() : Promise.resolve([] as PacificaApproval[]),
    src.arbPair ? src.arbPair() : Promise.resolve([] as ArbPairApproval[]),
    src.broker ? src.broker() : Promise.resolve([] as BrokerPlanApproval[]),
  ]);
  const items: PendingItem[] = [];
  if (b.status === "fulfilled") {
    for (const x of b.value) {
      if (!BROKER_ID.test(x.approval_id)) continue;
      items.push({ kind: "broker", route: `#/broker/plan/${x.approval_id}`, label: t("brk.pending.label", { budget: x.params.budget, hours: Math.round(x.params.duration_s / 360) / 10 }), expires_at: x.expires_at });
    }
  }
  if (r.status === "fulfilled") {
    for (const x of r.value) {
      if (!ARB_ID.test(x.arb_id)) continue;
      const label = x.kind === "open" ? t("home.pending.arbOpen", { market: x.legs.pacifica.params.symbol, size: x.legs.pacifica.params.amount }) : t("home.pending.arbClose", { market: x.legs.pacifica.params.symbol, size: x.legs.pacifica.params.amount });
      items.push({ kind: "arb", route: `#/arb/${x.arb_id}`, label, expires_at: x.expires_at });
    }
  }
  if (a.status === "fulfilled") {
    for (const x of a.value) {
      if (!APPROVAL_ID.test(x.approval_id)) continue;
      // 업비트 승인은 거래소 이름을 앞에 붙인다(예전 홈 pendingCard와 같다)
      const label = x.exchange === "upbit" ? `${venueName("upbit")} · ${approvalSummary(x)}` : approvalSummary(x);
      items.push({ kind: "approval", route: `#/approval/${encodeURIComponent(x.approval_id)}`, label, expires_at: x.expires_at });
    }
  }
  if (p.status === "fulfilled") {
    for (const x of p.value) {
      if (!APPROVAL_ID.test(x.approval_id)) continue;
      items.push({ kind: "phoenix", route: `#/phoenix/${x.approval_id}`, label: t("home.pending.phoenixLabel", { market: x.params.market, side: x.params.side === "buy" ? t("home.pending.buy") : t("home.pending.sell"), size: x.params.size }), expires_at: x.expires_at });
    }
  }
  if (c.status === "fulfilled") {
    for (const x of c.value) {
      if (!APPROVAL_ID.test(x.approval_id)) continue;
      const label = x.kind === "order"
        ? t("home.pending.pacificaLabel", { market: x.params.symbol, side: x.params.side === "buy" ? t("home.pending.buy") : t("home.pending.sell"), size: x.params.amount })
        : t("home.pending.pacificaCancel", { market: x.params.symbol });
      items.push({ kind: "pacifica", route: `#/pacifica/${x.approval_id}`, label, expires_at: x.expires_at });
    }
  }
  if (l.status === "fulfilled") {
    for (const x of l.value) {
      if (!LIMIT_ID.test(x.id)) continue;
      items.push({ kind: "limits", route: `#/limits/${x.id}`, label: t("home.pending.limitsLabel"), expires_at: x.expires_at });
    }
  }
  const failedSources: PendingSourceName[] = ([["approvals", a], ["limits", l], ["phoenix", p], ["pacifica", c], ["arbPair", r], ["broker", b]] as const).filter(([, x]) => x.status === "rejected").map(([n]) => n);
  // 모두 실패: 모은 목록이 모두 실패(Pacifica·아비트리지·브로커 출처가 없으면 세 목록)
  const failed = failedSources.length === 3 + (src.pacifica ? 1 : 0) + (src.arbPair ? 1 : 0) + (src.broker ? 1 : 0);
  // 모두 실패했을 때의 이유(끊김 안내용): 일반 승인 목록의 오류를 쓴다(기기 토큰이 끊기면 세 목록이 같은 이유로 실패한다)
  return failed ? { items, failed, error: a.status === "rejected" ? a.reason : undefined, failedSources } : { items, failed, failedSources };
}

/** 갈 곳: 1건 → 그 화면, 0건·여러 건 → 홈(#143: 홈 위쪽 통합 승인함에서 고른다) */
export function pendingTarget(items: readonly PendingItem[]): string {
  if (items.length === 1) return items[0]!.route;
  return "#/";
}

/**
 * 목록을 못 받은 경우의 안내(홈 승인함과 #/requests가 같이 쓴다, 리뷰 1회차).
 * - 모두 실패: 이유와(끊긴 기기면) 다시 연결 버튼. 빈 목록처럼 "승인할 요청이 없습니다"로 보이지 않게 한다.
 * - 일부 실패: 받은 항목은 그대로 보이고 "일부를 불러오지 못함"을 함께 보인다(기다리는 출금이 숨어 있을 수 있다).
 * 다른 곳에서 로그인해 끊긴 경우(replaced)는 부르는 쪽이 replacedCard로 바꿔 보인다.
 */
export function pendingProblem(c: Pick<CollectedPending, "failed" | "error" | "failedSources">, go: (r: string) => void): HTMLElement[] {
  if (c.failed) {
    const out: HTMLElement[] = [h("p", { class: "bad", id: "inbox-failed" }, c.error instanceof UnpairedError ? c.error.message : t("hub.inbox.failed", { error: errorText(c.error) }))];
    if (c.error instanceof UnpairedError) out.push(h("button", { onclick: () => go("#/link") }, t("apv.pending.reconnect")));
    return out;
  }
  return c.failedSources.length ? [h("p", { class: "warn small", id: "inbox-partial" }, t("hub.inbox.partial"))] : [];
}

/** 끊긴 기기(다른 곳에서 같은 계정으로 로그인)인지 */
export function pendingReplaced(c: Pick<CollectedPending, "failed" | "error">): UnpairedError | null {
  return c.failed && c.error instanceof UnpairedError && c.error.replaced ? c.error : null;
}

/** 전체 요청 목록(#/requests, 홈 승인함의 "All requests >"). 항목을 누르면 그 화면으로 간다 */
export function renderPendingList(root: HTMLElement, c: CollectedPending, go: (r: string) => void): void {
  const header = h("header", { class: "top" }, h("h1", {}, t("hub.inbox.allTitle")), h("button", { class: "link", onclick: () => go("#/") }, t("common.home")));
  const replaced = pendingReplaced(c);
  if (replaced) return mount(root, header, replacedCard(replaced.message, () => go("#/link")));
  const { items } = c;
  mount(
    root,
    header,
    h("section", { class: "card", id: "pending-list" },
      ...pendingProblem(c, go),
      !c.failed && (items.length ? h("p", { class: "muted small" }, t("home.pending.count", { n: items.length })) : h("p", { class: "muted", id: "pending-empty" }, t("hub.inbox.empty"))),
      ...items.map((it) => pendingButton(it, go))),
  );
}

/** 목록 한 줄(홈 승인함과 #/requests가 같이 쓴다). 경로는 collectPending이 ID 모양을 확인해 만든 값이다. 만료된 항목은 빨간 글씨 */
export function pendingButton(it: PendingItem, go: (r: string) => void, now: number = Date.now()): HTMLElement {
  const expired = Date.parse(it.expires_at) <= now;
  return h("button", { class: "list-item", "data-route": it.route, onclick: () => go(it.route) },
    h("div", {}, it.label),
    h("div", { class: expired ? "bad small time-left" : "muted small time-left" }, expired ? t("apv.time.expired") : t("home.pending.until", { time: fmtTime(it.expires_at) })));
}
