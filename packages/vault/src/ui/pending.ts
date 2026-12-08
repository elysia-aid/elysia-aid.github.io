import type { ExchangeApprovalRequest, LimitRequest, PhoenixOrderApproval } from "@elysia-aid/shared";
import { h, mount } from "../dom.js";
import { approvalSummary } from "../upbit-format.js";
import { fmtTime, t } from "../i18n/index.js";

/**
 * 알림을 누르면 여는 경로 #/pending(#123). 푸시는 페이로드가 없으므로(무엇이 왔는지 모른다) 금고가 서버의 대기 목록을 받아 갈 곳을 정한다.
 * - 일반 승인(#/approval/…), Phoenix 주문(#/phoenix/<승인 ID>), 한도 공유 요청(#/limits/…)을 모은다.
 * - 0건 → 홈, 1건 → 그 화면, 여러 건 → 간단한 목록(디자인 재설계 전 임시).
 * 목록의 글자는 서버가 준 값이어도 textContent로만 넣는다(dom.ts). 경로는 금고가 ID 모양을 확인해 만든다.
 */

export interface PendingItem {
  kind: "approval" | "phoenix" | "limits";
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
}

const APPROVAL_ID = /^apv_[A-Za-z0-9_-]{1,64}$/;
const LIMIT_ID = /^lim_[A-Za-z0-9_-]{1,64}$/;

/**
 * 세 목록을 모은다. 하나가 실패해도 나머지로 정한다. 모두 실패하면 failed=true(홈으로 보내 홈 화면이 이유를 보여 준다).
 * 모양이 맞지 않는 ID는 넣지 않는다(경로에 그대로 들어가므로).
 */
export async function collectPending(src: PendingSources): Promise<{ items: PendingItem[]; failed: boolean }> {
  const [a, l, p] = await Promise.allSettled([src.approvals(), src.limits(), src.phoenix()]);
  const items: PendingItem[] = [];
  if (a.status === "fulfilled") {
    for (const x of a.value) {
      if (!APPROVAL_ID.test(x.approval_id)) continue;
      items.push({ kind: "approval", route: `#/approval/${encodeURIComponent(x.approval_id)}`, label: approvalSummary(x), expires_at: x.expires_at });
    }
  }
  if (p.status === "fulfilled") {
    for (const x of p.value) {
      if (!APPROVAL_ID.test(x.approval_id)) continue;
      items.push({ kind: "phoenix", route: `#/phoenix/${x.approval_id}`, label: t("home.pending.phoenixLabel", { market: x.params.market, side: x.params.side === "buy" ? t("home.pending.buy") : t("home.pending.sell"), size: x.params.size }), expires_at: x.expires_at });
    }
  }
  if (l.status === "fulfilled") {
    for (const x of l.value) {
      if (!LIMIT_ID.test(x.id)) continue;
      items.push({ kind: "limits", route: `#/limits/${x.id}`, label: t("home.pending.limitsLabel"), expires_at: x.expires_at });
    }
  }
  return { items, failed: a.status === "rejected" && l.status === "rejected" && p.status === "rejected" };
}

/** 갈 곳: 0건 → 홈, 1건 → 그 화면, 여러 건 → null(목록을 보여 준다) */
export function pendingTarget(items: readonly PendingItem[]): string | null {
  if (items.length === 0) return "#/";
  if (items.length === 1) return items[0]!.route;
  return null;
}

/** 여러 건일 때의 임시 목록. 항목을 누르면 그 화면으로 간다 */
export function renderPendingList(root: HTMLElement, items: readonly PendingItem[], go: (r: string) => void): void {
  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, t("home.pending.title")), h("button", { class: "link", onclick: () => go("#/") }, t("common.home"))),
    h("section", { class: "card", id: "pending-list" },
      h("p", { class: "muted small" }, t("home.pending.count", { n: items.length })),
      ...items.map((it) =>
        h("button", { class: "list-item", "data-route": it.route, onclick: () => go(it.route) },
          h("div", {}, it.label),
          h("div", { class: "muted small" }, t("home.pending.until", { time: fmtTime(it.expires_at) }))))),
  );
}
