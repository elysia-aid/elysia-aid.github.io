import { describe, expect, it } from "vitest";
import type { ExchangeApprovalRequest, LimitRequest, PhoenixOrderApproval } from "@elysia-aid/shared";
import { collectPending, pendingTarget, renderPendingList, type PendingSources } from "../src/ui/pending.js";
// 서비스 워커 원문(public/ 파일. Vite가 경고를 내지만 시험에서는 원문 문자열로 읽는다)
import swSource from "../public/sw.js?raw";

/**
 * 이슈 #123: 알림을 누르면 기다리는 승인으로 바로. 서비스 워커는 #/pending으로 보내고, 금고가 서버 대기 목록(가짜)으로 갈 곳을 정한다.
 */

const withdraw = (id: string): ExchangeApprovalRequest =>
  ({
    approval_id: id,
    exchange: "mexc",
    kind: "withdraw",
    created_at: "2026-12-08T03:00:00.000Z",
    expires_at: "2026-12-08T03:05:00.000Z",
    params: { coin: "EL", amount: "500", to_label: "내 메타마스크", netWork: "ETH", address: "0x000000000000000000000000000000000000dEaD" },
  }) as unknown as ExchangeApprovalRequest;

const phoenix = (id: string): PhoenixOrderApproval =>
  ({
    approval_id: id,
    exchange: "phoenix",
    network: "mainnet",
    kind: "order",
    created_at: "2026-12-08T03:00:00.000Z",
    expires_at: "2026-12-08T03:05:00.000Z",
    params: { market: "SOL", side: "buy", size: "0.5", limit_price: "150", time_in_force: "IOC", reduce_only: false, client_order_id: "1" },
  }) as unknown as PhoenixOrderApproval;

const limit = (id: string): LimitRequest => ({ id, created_at: "2026-12-08T03:00:00.000Z", expires_at: "2026-12-08T03:05:00.000Z" });

const sources = (o: Partial<{ a: ExchangeApprovalRequest[]; l: LimitRequest[]; p: PhoenixOrderApproval[] }>, fail: Partial<Record<"a" | "l" | "p", boolean>> = {}): PendingSources => ({
  approvals: async () => (fail.a ? Promise.reject(new Error("a")) : (o.a ?? [])),
  limits: async () => (fail.l ? Promise.reject(new Error("l")) : (o.l ?? [])),
  phoenix: async () => (fail.p ? Promise.reject(new Error("404 phoenix is not enabled")) : (o.p ?? [])),
});

describe("#/pending: go straight to the waiting approval (#123)", () => {
  it("0 → home, 1 → that screen (general approval, Phoenix order with its ID, limit share), many → home inbox (#143)", async () => {
    expect(pendingTarget((await collectPending(sources({}))).items)).toBe("#/");
    expect(pendingTarget((await collectPending(sources({ a: [withdraw("apv_w1")] }))).items)).toBe("#/approval/apv_w1");
    expect(pendingTarget((await collectPending(sources({ p: [phoenix("apv_p1")] }))).items)).toBe("#/phoenix/apv_p1");
    expect(pendingTarget((await collectPending(sources({ l: [limit("lim_abcdefgh")] }))).items)).toBe("#/limits/lim_abcdefgh");
    const many = await collectPending(sources({ a: [withdraw("apv_w1")], p: [phoenix("apv_p1")], l: [limit("lim_abcdefgh")] }));
    // 여러 건이면 홈 위쪽의 통합 승인함으로 간다(#143에서 #/pending 임시 목록을 홈으로 승격)
    expect(pendingTarget(many.items)).toBe("#/");
    expect(many.items.map((i) => i.route)).toEqual(["#/approval/apv_w1", "#/phoenix/apv_p1", "#/limits/lim_abcdefgh"]);
  });

  it("a closed Phoenix (404) or one failing list does not hide the others; all failing goes home; malformed IDs are not routed", async () => {
    const r = await collectPending(sources({ a: [withdraw("apv_w1")] }, { p: true, l: true }));
    expect(r.failed).toBe(false);
    expect(pendingTarget(r.items)).toBe("#/approval/apv_w1");
    expect((await collectPending(sources({}, { a: true, l: true, p: true }))).failed).toBe(true);
    const bad = await collectPending(sources({ a: [withdraw("apv_../../x")], p: [phoenix("not-an-id")], l: [limit("lim_<b>")] }));
    expect(bad.items).toEqual([]);
    // 실패한 목록을 알려 준다(홈 승인함이 "일부를 불러오지 못함"을 보인다)
    expect(r.failedSources).toEqual(["limits", "phoenix"]);
    expect(bad.failedSources).toEqual([]);
  });

  it("Upbit approvals carry the exchange name in front (as the old home list did)", async () => {
    const up = { ...withdraw("apv_u1"), exchange: "upbit" } as unknown as ExchangeApprovalRequest;
    const { items } = await collectPending(sources({ a: [up, withdraw("apv_m1")] }));
    expect(items[0]!.label.split(" · ")[0]).not.toBe(items[1]!.label.split(" · ")[0]);
    expect(items[0]!.label).toContain(" · ");
    expect(items[1]!.label.startsWith(items[0]!.label.split(" · ")[0]!)).toBe(false);
  });

  it("the full list (#/requests) shows each item as text and opens its screen when pressed", async () => {
    const root = document.createElement("div");
    const went: string[] = [];
    const c = await collectPending(sources({ a: [withdraw("apv_w1")], p: [{ ...phoenix("apv_p1"), params: { ...phoenix("apv_p1").params, market: "<img src=x>" } } as PhoenixOrderApproval] }));
    renderPendingList(root, c, (r) => went.push(r));
    const buttons = [...root.querySelectorAll<HTMLButtonElement>("#pending-list button.list-item")];
    expect(buttons).toHaveLength(2);
    // 서버가 준 글자는 마크업이 아니라 글자로만 들어간다
    expect(root.querySelector("img")).toBeNull();
    expect(buttons[1]!.textContent).toContain("<img src=x>");
    buttons[1]!.click();
    expect(went).toEqual(["#/phoenix/apv_p1"]);
  });
});

/** 가짜 서비스 워커 환경에서 sw.js를 돌린다(브라우저 API를 흉내) */
function runServiceWorker(scope: string, wins: { url: string; navigate?: (u: string) => Promise<unknown> }[]) {
  const handlers: Record<string, (e: unknown) => void> = {};
  const opened: string[] = [];
  const focused: string[] = [];
  const self = {
    location: new URL(scope),
    registration: { scope, showNotification: async () => {} },
    clients: {
      claim: async () => {},
      matchAll: async () => wins.map((w) => ({ ...w, focus: async () => void focused.push(w.url) })),
      openWindow: async (u: string) => void opened.push(u),
    },
    skipWaiting: () => {},
    addEventListener: (name: string, fn: (e: unknown) => void) => void (handlers[name] = fn),
  };
  new Function("self", swSource)(self);
  const click = async () => {
    let p: Promise<unknown> = Promise.resolve();
    handlers.notificationclick!({ notification: { close: () => {} }, waitUntil: (x: Promise<unknown>) => void (p = x) });
    await p;
  };
  return { click, opened, focused };
}

describe("service worker notificationclick (#123)", () => {
  it("opens #/pending at the site root when no window is open", async () => {
    const sw = runServiceWorker("https://elysia-aid.github.io/", []);
    await sw.click();
    expect(sw.opened).toEqual(["/#/pending"]);
  });

  it("an app already open (same origin) is focused and sent to #/pending too; another origin's window is not used", async () => {
    const navigated: string[] = [];
    const sw = runServiceWorker("https://vault.example/", [
      { url: "https://other.example/#/", navigate: async () => expect.fail("not another origin") },
      { url: "https://vault.example/#/settings", navigate: async (u) => void navigated.push(u) },
    ]);
    await sw.click();
    expect(sw.focused).toEqual(["https://vault.example/#/settings"]);
    expect(navigated).toEqual(["https://vault.example/#/pending"]);
    expect(sw.opened).toEqual([]);
  });
});
