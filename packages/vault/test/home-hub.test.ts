import { afterEach, describe, expect, it } from "vitest";
import type { OnboardingStatus, PhoenixInfoResponse, PhoenixOrderApproval } from "@elysia-aid/shared";
import { useLangForTest } from "../src/i18n/index.js";
import {
  askClaudeCard,
  orderBuilder,
  orderSentence,
  orderVenues,
  connectionRow,
  enabledVenues,
  exampleKeys,
  fillPhoenixBalance,
  gapCard,
  gapCardView,
  gapPercent,
  gapStateOf,
  inboxCard,
  loadVenueState,
  pacificaBoundOf,
  pacificaVenueOf,
  phoenixVenueOf,
  venuesCard,
  type GapQuote,
  type PacificaVenue,
  type VenueState,
} from "../src/ui/hub.js";
import type { PacificaInfoResponse, PacificaLink } from "@elysia-aid/shared";
import type { StoredPacificaMainnetKey } from "../src/store.js";
import { collectPending, pendingButton, phoenixPendingSource, renderPendingList } from "../src/ui/pending.js";
import { readinessView } from "../src/ui/home.js";
import { UnpairedError, type VaultApi } from "../src/api.js";
import type { PhoenixApi } from "../src/phoenix/api.js";
import type { PhantomStore } from "../src/phoenix/phantom-flow.js";
import type { StoredPhoenixDelegateKey } from "../src/store.js";

/**
 * 이슈 #143 홈 재설계(시안 F·I): Ask Claude·시작 문장, 통합 승인함, 거래소 목록, Gap Arbitrage 카드, 할 일, 연결 정보.
 * 서버·시세는 모두 가짜다(메인넷을 부르지 않는다).
 */

const HANGUL = /[가-힣]/;
const WALLET = "4Nd1mYwJ8sZ1mQzM6r5m6q8u9VbXyZ1a2b3c4d5e6f7g";
const DELEGATE = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

const info = (o: Partial<PhoenixInfoResponse> = {}): PhoenixInfoResponse => ({
  enabled: true,
  mode: "test",
  reasons: [],
  link: null,
  fee_payer_mode: "main_wallet",
  max_order_usdc: "100",
  max_daily_usdc: "300",
  used_today_usdc: "0",
  ...o,
});
const link = { authority: WALLET, delegate: DELEGATE, trader_pda_index: 0, delegated_at: "2026-12-08T00:00:00.000Z" };
const key = (o: Partial<StoredPhoenixDelegateKey> = {}) => ({ authority: WALLET, publicKey: DELEGATE, ...o }) as unknown as StoredPhoenixDelegateKey;

const pacVenue = (k: PacificaVenue["kind"]): PacificaVenue => (k === "closed" ? { kind: "closed", reasons: ["PACIFICA_LIVE is not set"], hasKey: false } : { kind: k });
const venues = (kind: "off" | "wallet" | "enabled" | "closed", pac: PacificaVenue["kind"] = "closed"): VenueState => ({
  phoenix: kind === "enabled" ? { kind, keyMismatch: false } : { kind },
  pacifica: pacVenue(pac),
});

const phoenixOrder = (id: string): PhoenixOrderApproval =>
  ({
    approval_id: id,
    exchange: "phoenix",
    network: "mainnet",
    kind: "order",
    created_at: "2026-12-08T03:00:00.000Z",
    expires_at: "2026-12-08T03:05:00.000Z",
    params: { market: "SOL", side: "buy", size: "0.5", limit_price: "150", time_in_force: "IOC", reduce_only: false, client_order_id: "1" },
  }) as unknown as PhoenixOrderApproval;

/** 클립보드에 쓴 글자를 잡는다 */
function captureClipboard(): { copied: string[]; restore: () => void } {
  const copied: string[] = [];
  const orig = navigator.clipboard.writeText.bind(navigator.clipboard);
  Object.defineProperty(navigator.clipboard, "writeText", { configurable: true, value: async (s: string) => void copied.push(s) });
  return { copied, restore: () => Object.defineProperty(navigator.clipboard, "writeText", { configurable: true, value: orig }) };
}

let restoreClipboard: (() => void) | null = null;
afterEach(() => {
  restoreClipboard?.();
  restoreClipboard = null;
});

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("venue state: Phoenix enabled = server delegation record (link) (#143, user decision 3)", () => {
  it("link → enabled; wallet only → wallet; nothing → off; server closed → closed; unreadable → unknown", () => {
    expect(phoenixVenueOf(info({ link }), key(), false)).toEqual({ kind: "enabled", keyMismatch: false });
    // 지갑 세션이 만료돼도 위임 기록이 있으면 켜짐이다
    expect(phoenixVenueOf(info({ link }), key(), false).kind).toBe("enabled");
    expect(phoenixVenueOf(info(), null, true)).toEqual({ kind: "wallet" });
    expect(phoenixVenueOf(info(), null, false)).toEqual({ kind: "off" });
    expect(phoenixVenueOf(info({ enabled: false, link }), key(), true)).toEqual({ kind: "closed" });
    expect(phoenixVenueOf(null, key(), true)).toEqual({ kind: "unknown" });
  });

  it("a delegate key on this phone that differs from the record stays enabled but is flagged", () => {
    expect(phoenixVenueOf(info({ link }), null, true)).toEqual({ kind: "enabled", keyMismatch: true });
    expect(phoenixVenueOf(info({ link }), key({ publicKey: WALLET }), true)).toEqual({ kind: "enabled", keyMismatch: true });
    expect(phoenixVenueOf(info({ link }), key({ authority: DELEGATE }), true)).toEqual({ kind: "enabled", keyMismatch: true });
  });

  it("loadVenueState reads the server, the Phantom session and the key; failures do not block the home", async () => {
    const store = (address: string | null) => ({ loadSession: async () => (address ? { state: "connected", address, expires_at: "2999-01-01T00:00:00.000Z" } : null) }) as unknown as PhantomStore;
    const api = (i: PhoenixInfoResponse | Error) => ({ info: async () => (i instanceof Error ? Promise.reject(i) : i) }) as unknown as PhoenixApi;
    expect((await loadVenueState(api(info()), store(WALLET), async () => null)).phoenix).toEqual({ kind: "wallet" });
    expect((await loadVenueState(api(info()), store(null), async () => null)).phoenix).toEqual({ kind: "off" });
    expect((await loadVenueState(api(info({ link })), store(null), async () => key())).phoenix).toEqual({ kind: "enabled", keyMismatch: false });
    expect((await loadVenueState(api(new Error("down")), store(WALLET), async () => key())).phoenix).toEqual({ kind: "unknown" });
    const throwing = { loadSession: async () => Promise.reject(new Error("idb")) } as unknown as PhantomStore;
    expect((await loadVenueState(api(info()), throwing, async () => Promise.reject(new Error("idb")))).phoenix).toEqual({ kind: "off" });
    // Pacifica 출처가 없으면 unknown
    expect((await loadVenueState(api(info()), store(null), async () => null)).pacifica).toEqual({ kind: "unknown" });
  });

  it("enabled venue count: Phoenix enabled + Pacifica enabled (registration check passed)", () => {
    expect(enabledVenues(venues("off"))).toBe(0);
    expect(enabledVenues(venues("wallet"))).toBe(0);
    expect(enabledVenues(venues("enabled"))).toBe(1);
    expect(enabledVenues(venues("enabled", "registered"))).toBe(1);
    expect(enabledVenues(venues("off", "enabled"))).toBe(1);
    expect(enabledVenues(venues("enabled", "enabled"))).toBe(2);
  });
});

describe("venue state: Pacifica from GET /vault/pacifica/info (#152)", () => {
  const ACC = WALLET;
  const AGENT = DELEGATE;
  const pkey = (o: Partial<StoredPacificaMainnetKey> = {}) => ({ account: ACC, publicKey: AGENT, ...o }) as unknown as StoredPacificaMainnetKey;
  const plink = (probe: PacificaLink["probe"]): PacificaLink => ({ account: ACC, agent_wallet: AGENT, bound_at: "2026-12-08T00:00:00.000Z", probe });
  const probe = (agent_bound: NonNullable<PacificaLink["probe"]>["agent_bound"]) => ({ checked_at: "2026-12-08T00:01:00.000Z", agent_bound, verdict: "blocked" as const, reasons: [] });
  const pinfo = (o: Partial<PacificaInfoResponse> = {}): PacificaInfoResponse => ({ enabled: true, mode: "test", reasons: [], link: null, max_order_usdc: "100", max_daily_usdc: "300", used_today_usdc: "0", ...o });

  it("closed shows the reasons; unreadable → unknown; open without record → off", () => {
    expect(pacificaVenueOf(pinfo({ enabled: false, reasons: ["PACIFICA_LIVE is not set"] }), pkey())).toEqual({ kind: "closed", reasons: ["PACIFICA_LIVE is not set"], hasKey: true });
    expect(pacificaVenueOf(pinfo({ enabled: false, reasons: [] }), null)).toEqual({ kind: "closed", reasons: [], hasKey: false });
    expect(pacificaVenueOf(null, pkey())).toEqual({ kind: "unknown" });
    expect(pacificaVenueOf(pinfo(), pkey())).toEqual({ kind: "off" });
  });

  it("enabled only when this vault's key is registered AND the registration check confirmed it", () => {
    expect(pacificaVenueOf(pinfo({ link: plink(null) }), pkey())).toEqual({ kind: "registered" });
    expect(pacificaVenueOf(pinfo({ link: plink(probe("other_refused")) }), pkey())).toEqual({ kind: "enabled" });
    expect(pacificaVenueOf(pinfo({ link: plink(probe("permission_refused")) }), pkey())).toEqual({ kind: "enabled" });
    // 허용 목록: 서명 오류가 아닌 거부만 등록으로 본다. 인증 오류·응답 없음·받아들여짐(예상 밖)은 아니다(리뷰 1회차)
    expect(pacificaBoundOf(plink(probe("auth_refused")), pkey())).toBe("refused");
    expect(pacificaBoundOf(plink(probe("no_response")), pkey())).toBe("refused");
    expect(pacificaBoundOf(plink(probe("accepted")), pkey())).toBe("refused");
    expect(pacificaVenueOf(pinfo({ link: plink(probe("accepted")) }), pkey()).kind).toBe("registered");
    expect(pacificaVenueOf(pinfo({ link: plink(probe("auth_refused")) }), pkey()).kind).toBe("registered");
    // 다른 키·다른 계정·키 없음은 켜짐이 아니다
    expect(pacificaBoundOf(plink(probe("accepted")), pkey({ publicKey: ACC }))).toBe("other");
    expect(pacificaBoundOf(plink(probe("accepted")), pkey({ account: AGENT }))).toBe("other");
    expect(pacificaBoundOf(plink(probe("accepted")), null)).toBe("other");
    expect(pacificaBoundOf(null, pkey())).toBe("none");
  });

  it("loadVenueState reads Pacifica info and the key; failures give unknown", async () => {
    const store = { loadSession: async () => null } as unknown as PhantomStore;
    const papi = { info: async () => info() } as unknown as PhoenixApi;
    const src = (i: PacificaInfoResponse | Error) => ({ info: async () => (i instanceof Error ? Promise.reject(i) : i), loadKey: async () => pkey() });
    expect((await loadVenueState(papi, store, async () => null, Date.now, src(pinfo({ link: plink(probe("other_refused")) })))).pacifica).toEqual({ kind: "enabled" });
    expect((await loadVenueState(papi, store, async () => null, Date.now, src(new Error("down")))).pacifica).toEqual({ kind: "unknown" });
  });
});

describe("Ask Claude card (F) and start sentence (feedback 13)", () => {
  it("examples follow the venue state: 0 → info, 1 → balance·positions, 2 → arbitrage too", () => {
    expect(exampleKeys(0)).toEqual(["hub.ask.ex.capabilities", "hub.ask.ex.gap"]);
    expect(exampleKeys(1)).toEqual(["hub.ask.ex.balance", "hub.ask.ex.positions"]);
    expect(exampleKeys(2)).toEqual(["hub.ask.ex.balance", "hub.ask.ex.positions", "hub.ask.ex.arb"]);
    useLangForTest("en");
    const one = askClaudeCard(1);
    expect([...one.querySelectorAll("#ask-examples .quote")].map((x) => x.textContent)).toEqual(["“What's my balance?”", "“Show my open positions”"]);
    const two = askClaudeCard(2);
    expect(two.querySelector("#ask-examples")!.textContent).toContain("gap arbitrage");
  });

  it("copies the start sentence (en and ko) and each example as plain text", async () => {
    const cb = captureClipboard();
    restoreClipboard = cb.restore;
    useLangForTest("en");
    const en = askClaudeCard(0);
    en.querySelector<HTMLButtonElement>("#copy-start button")!.click();
    await flush();
    expect(cb.copied.at(-1)).toBe("Use the elysia AID connector to create approval requests for my account. I approve execution myself in my phone vault.");
    en.querySelector<HTMLButtonElement>("#ask-examples li button")!.click();
    await flush();
    expect(cb.copied.at(-1)).toBe("What can you do with elysia AID?");
    useLangForTest("ko");
    const ko = askClaudeCard(0);
    ko.querySelector<HTMLButtonElement>("#copy-start button")!.click();
    await flush();
    expect(cb.copied.at(-1)).toBe("elysia AID 커넥터로 내 계정의 승인 요청을 만들고, 실행은 내가 폰 금고에서 직접 승인한다.");
  });

  it("has the project-instructions row, the 'go' line and the 'AI won't place orders?' row; no Korean in English", () => {
    useLangForTest("en");
    const c = askClaudeCard(2);
    expect(c.querySelector("#ask-project summary")!.textContent).toBe("Put it in your Claude project instructions");
    expect(c.querySelector("#ask-go-line")!.textContent).toBe("Reply \"go\" to the AI, then approve here.");
    expect(c.querySelector("#ask-no-orders summary")!.textContent).toBe("AI won't place orders?");
    expect(c.querySelector("#ask-no-orders p")!.textContent).toContain("start sentence");
    expect(c.textContent).not.toMatch(HANGUL);
  });
});

describe("unified inbox (#123 #/pending promoted to the home)", () => {
  const sources = (n: number) => ({
    approvals: async () => [],
    limits: async () => [{ id: "lim_abcdefgh", created_at: "2026-12-08T03:00:00.000Z", expires_at: "2026-12-08T03:05:00.000Z" }],
    phoenix: async () => Array.from({ length: n }, (_, i) => phoenixOrder(`apv_p${i}`)),
  });

  it("lists Phoenix orders and limit shares in one list; pressing an item opens it; 'All requests >' goes to #/requests", async () => {
    useLangForTest("en");
    const went: string[] = [];
    const box = inboxCard(await collectPending(sources(1)), (r) => went.push(r));
    const rows = [...box.querySelectorAll<HTMLButtonElement>("button.list-item")];
    expect(rows.map((b) => b.dataset.route)).toEqual(["#/phoenix/apv_p0", "#/limits/lim_abcdefgh"]);
    expect(rows[0]!.textContent).toContain("Phoenix SOL-PERP Buy 0.5 (mainnet)");
    rows[0]!.click();
    box.querySelector<HTMLButtonElement>("#inbox-all")!.click();
    expect(went).toEqual(["#/phoenix/apv_p0", "#/requests"]);
    expect(box.querySelector("#inbox-all")!.textContent).toBe("All requests >");
    expect(box.textContent).not.toMatch(HANGUL);
  });

  it("shows at most 5 and says how many more; empty says nothing to approve", async () => {
    useLangForTest("en");
    const box = inboxCard(await collectPending(sources(6)), () => {});
    expect(box.querySelectorAll("button.list-item")).toHaveLength(5);
    expect(box.querySelector("#inbox-more")!.textContent).toBe("2 more");
    const empty = inboxCard({ items: [], failed: false, failedSources: [] }, () => {});
    expect(empty.querySelector("#inbox-empty")!.textContent).toBe("Nothing to approve right now.");
    expect(empty.querySelector("#inbox-partial")).toBeNull();
  });

  it("all lists failing: the reason is shown, not 'nothing to approve'; a device replaced elsewhere shows the reconnect card instead", async () => {
    useLangForTest("en");
    const failing = { approvals: async () => Promise.reject(new Error("server error 500")), limits: async () => Promise.reject(new Error("x")), phoenix: async () => Promise.reject(new Error("y")) };
    const r = await collectPending(failing);
    expect(r.failed).toBe(true);
    const box = inboxCard(r, () => {});
    expect(box.querySelector("#inbox-failed")!.textContent).toContain("server error 500");
    expect(box.querySelector("#inbox-empty")).toBeNull();
    const replaced = new UnpairedError("signed in elsewhere", true);
    const went: string[] = [];
    const card = inboxCard({ items: [], failed: true, error: replaced, failedSources: ["approvals", "limits", "phoenix"] }, (x) => went.push(x));
    expect(card.id).toBe("replaced");
    card.querySelector<HTMLButtonElement>("button")!.click();
    expect(went).toEqual(["#/link"]);
  });

  it("only the approvals list failing (review): not shown as empty — says some requests couldn't be loaded", async () => {
    useLangForTest("en");
    const r = await collectPending({ approvals: async () => Promise.reject(new Error("server error 500")), limits: async () => [], phoenix: async () => [] });
    expect(r.failed).toBe(false);
    expect(r.failedSources).toEqual(["approvals"]);
    const box = inboxCard(r, () => {});
    expect(box.querySelector("#inbox-partial")!.textContent).toBe("Some requests couldn't be loaded. More may be waiting. Tap Refresh.");
    expect(box.querySelector("#inbox-empty")!.textContent).toBe("Nothing to approve right now.");
    // 받은 항목은 그대로 보인다
    const some = await collectPending({ approvals: async () => Promise.reject(new Error("down")), limits: async () => [], phoenix: async () => [phoenixOrder("apv_p0")] });
    const box2 = inboxCard(some, () => {});
    expect(box2.querySelectorAll("button.list-item")).toHaveLength(1);
    expect(box2.querySelector("#inbox-partial")).not.toBeNull();
  });

  it("a server with Phoenix closed: no 'some requests couldn't be loaded' warning (review round 2); info failing still warns", async () => {
    useLangForTest("en");
    let pendingCalled = false;
    const closed = await collectPending({
      approvals: async () => [],
      limits: async () => [],
      phoenix: phoenixPendingSource(async () => ({ enabled: false }), async () => {
        pendingCalled = true;
        throw new Error("404 phoenix is not enabled");
      }),
    });
    expect(pendingCalled).toBe(false);
    expect(closed.failedSources).toEqual([]);
    expect(inboxCard(closed, () => {}).querySelector("#inbox-partial")).toBeNull();
    const open = await collectPending({ approvals: async () => [], limits: async () => [], phoenix: phoenixPendingSource(async () => ({ enabled: true }), async () => [phoenixOrder("apv_p0")]) });
    expect(open.items.map((i) => i.route)).toEqual(["#/phoenix/apv_p0"]);
    const unknown = await collectPending({ approvals: async () => [], limits: async () => [], phoenix: phoenixPendingSource(async () => Promise.reject(new Error("down")), async () => []) });
    expect(unknown.failedSources).toEqual(["phoenix"]);
  });

  it("expired items are marked in red (review: kept from the old home list)", () => {
    useLangForTest("en");
    const now = Date.parse("2026-12-08T03:10:00.000Z");
    const past = pendingButton({ kind: "limits", route: "#/limits/lim_abcdefgh", label: "x", expires_at: "2026-12-08T03:05:00.000Z" }, () => {}, now);
    expect(past.querySelector(".time-left")!.className).toContain("bad");
    expect(past.querySelector(".time-left")!.textContent).toBe("Expired");
    const live = pendingButton({ kind: "limits", route: "#/limits/lim_abcdefgh", label: "x", expires_at: "2026-12-08T03:15:00.000Z" }, () => {}, now);
    expect(live.querySelector(".time-left")!.className).not.toContain("bad");
  });

  it("#/requests full list: failure shows the reason (not empty); replaced shows the reconnect card", () => {
    useLangForTest("en");
    const root = document.createElement("div");
    renderPendingList(root, { items: [], failed: true, error: new Error("server error 500"), failedSources: ["approvals", "limits", "phoenix"] }, () => {});
    expect(root.querySelector("h1")!.textContent).toBe("All requests");
    expect(root.querySelector("#inbox-failed")!.textContent).toContain("server error 500");
    expect(root.querySelector("#pending-empty")).toBeNull();
    renderPendingList(root, { items: [], failed: true, error: new UnpairedError("signed in elsewhere", true), failedSources: ["approvals", "limits", "phoenix"] }, () => {});
    expect(root.querySelector("#replaced")).not.toBeNull();
    renderPendingList(root, { items: [], failed: false, failedSources: ["phoenix"] }, () => {});
    expect(root.querySelector("#inbox-partial")).not.toBeNull();
  });
});

describe("venue list: Phoenix entrance and Pacifica (#152)", () => {
  it("Pacifica closed on the server: coming soon and the server's reasons; with a key on this phone the button goes to the revoke screen, without one it is disabled (#160 decision)", () => {
    useLangForTest("en");
    const went: string[] = [];
    const card = venuesCard(venues("wallet"), (r) => went.push(r));
    const pac = card.querySelector("#venue-pacifica-item")!;
    expect(pac.getAttribute("data-state")).toBe("closed");
    expect(pac.querySelector("#venue-pacifica-soon")!.textContent).toBe("Coming soon");
    expect(pac.querySelector("#venue-pacifica-reasons")!.textContent).toBe("PACIFICA_LIVE is not set");
    // 키 없음 → 막힘
    expect(card.querySelector<HTMLButtonElement>("#venue-pacifica")!.disabled).toBe(true);
    // 키 있음 → 해지하러 #/pacifica로 간다
    const withKey = venuesCard({ ...venues("wallet"), pacifica: { kind: "closed", reasons: ["PACIFICA_LIVE is not set"], hasKey: true } }, (r) => went.push(r));
    const revoke = withKey.querySelector<HTMLButtonElement>("#venue-pacifica")!;
    expect(revoke.disabled).toBe(false);
    expect(revoke.textContent).toBe("Revoke key");
    expect(withKey.querySelector("#venue-pacifica-soon")).not.toBeNull();
    revoke.click();
    expect(went).toEqual(["#/pacifica"]);
    went.length = 0;
    expect(card.querySelector("#venue-phoenix-status")!.textContent).toBe("Wallet connected · not enabled yet");
    const go = card.querySelector<HTMLButtonElement>("#venue-phoenix-go")!;
    expect(go.textContent).toBe("Enable");
    go.click();
    expect(went).toEqual(["#/phoenix"]);
    expect(card.querySelector("#phoenix-balance")).toBeNull();
    expect(card.textContent).not.toMatch(HANGUL);
  });

  it("Pacifica open: off / registered / enabled, and the button goes to #/pacifica", () => {
    useLangForTest("en");
    const went: string[] = [];
    for (const [k, status, label] of [
      ["off", "Off", "Enable"],
      ["registered", "Agent key registered · registration check needed", "Enable"],
      ["enabled", "Enabled (this vault's agent key, check passed)", "Open"],
    ] as const) {
      const card = venuesCard(venues("off", k), (r) => went.push(r));
      expect(card.querySelector("#venue-pacifica-item")!.getAttribute("data-state")).toBe(k);
      expect(card.querySelector("#venue-pacifica-soon")).toBeNull();
      expect(card.querySelector("#venue-pacifica-status")!.textContent).toBe(status);
      const b = card.querySelector<HTMLButtonElement>("#venue-pacifica")!;
      expect(b.disabled).toBe(false);
      expect(b.textContent).toBe(label);
      b.click();
    }
    expect(went).toEqual(["#/pacifica", "#/pacifica", "#/pacifica"]);
  });

  it("enabled Phoenix shows status, then fills the balance from the server (fake); failure and no account are shown as such", async () => {
    useLangForTest("en");
    const card = venuesCard(venues("enabled"), () => {});
    expect(card.querySelector("#venue-phoenix-status")!.textContent).toBe("Enabled (delegated to this vault)");
    expect(card.querySelector("#phoenix-balance")!.textContent).toBe("Loading balance…");
    expect(card.querySelector("#venue-phoenix-go")!.textContent).toBe("Open");
    const ok = { balance: async () => ({ balance_usdc: "12.34", fetched_at: "2026-12-08T00:00:00.000Z" }) } as unknown as PhoenixApi;
    expect(await fillPhoenixBalance(card, ok)).toEqual({ kind: "ok", usdc: "12.34" });
    expect(card.querySelector("#phoenix-balance")!.textContent).toBe("Balance 12.34 USDC");
    const none = { balance: async () => ({ balance_usdc: null, fetched_at: "2026-12-08T00:00:00.000Z" }) } as unknown as PhoenixApi;
    await fillPhoenixBalance(card, none);
    expect(card.querySelector("#phoenix-balance")!.textContent).toBe("No balance yet");
    const bad = { balance: async () => Promise.reject(new Error("502")) } as unknown as PhoenixApi;
    await fillPhoenixBalance(card, bad);
    expect(card.querySelector("#phoenix-balance")!.textContent).toBe("Couldn't load balance");
  });

  it("closed server: no Phoenix button; key mismatch is flagged", () => {
    useLangForTest("en");
    const closed = venuesCard(venues("closed"), () => {});
    expect(closed.querySelector("#venue-phoenix-go")).toBeNull();
    expect(closed.querySelector("#venue-phoenix-status")!.textContent).toBe("Not available on this server");
    const mm = venuesCard({ phoenix: { kind: "enabled", keyMismatch: true }, pacifica: pacVenue("closed") }, () => {});
    expect(mm.querySelector("#venue-phoenix-mismatch")).not.toBeNull();
    // 이 폰의 키와 다르면 "이 금고에 위임됨"이라고 하지 않는다(리뷰 1회차)
    expect(mm.querySelector("#venue-phoenix-status")!.textContent).toBe("Enabled (delegated to another device or key)");
  });
});

describe("Gap Arbitrage card (I-2)", () => {
  const quote: GapQuote = { pacifica: "150.30", phoenix: "150.00" };

  it("gap = price difference ÷ lower price", () => {
    expect(gapPercent(quote)).toBeCloseTo(0.2, 10);
    expect(gapPercent({ pacifica: "100", phoenix: "101" })).toBeCloseTo(1, 10);
    expect(gapStateOf(quote)).toEqual({ kind: "ok", quote, pct: "0.200" });
    expect(gapStateOf({ pacifica: "150", phoenix: "150.000" }).kind).toBe("none");
    expect(gapStateOf({ pacifica: "0", phoenix: "150" }).kind).toBe("failed");
    expect(gapStateOf({ pacifica: "abc", phoenix: "150" }).kind).toBe("failed");
  });

  it("buttons by enabled venue count: 0 → enable both, 1 → enable the other venue (disabled if closed there), 2 → try it in Claude (copies the example)", async () => {
    useLangForTest("en");
    const went: string[] = [];
    const zero = gapCardView({ kind: "soon" }, venues("off"), (r) => went.push(r));
    const a0 = zero.querySelector("#gap-action")!;
    expect(a0.getAttribute("data-venues")).toBe("0");
    expect(a0.querySelector("button")!.textContent).toBe("Enable both venues");
    expect(a0.textContent).toContain("enable Phoenix only");
    a0.querySelector<HTMLButtonElement>("button")!.click();
    expect(went).toEqual(["#/phoenix"]);
    // 두 곳 모두 닫힌 서버에서는 켤 수 없는 곳으로 보내지 않는다(리뷰 2회차)
    const closedGap = gapCard(null, venues("closed"), () => {}).el;
    expect(closedGap.querySelector<HTMLButtonElement>("#gap-action button")!.disabled).toBe(true);
    // Phoenix만 닫혀 있고 Pacifica가 열려 있으면 Pacifica부터
    const pacFirst = gapCardView({ kind: "soon" }, venues("closed", "off"), (r) => went.push(r));
    pacFirst.querySelector<HTMLButtonElement>("#gap-action button")!.click();
    expect(went.at(-1)).toBe("#/pacifica");

    const one = gapCardView({ kind: "soon" }, venues("enabled"), () => {});
    const b1 = one.querySelector<HTMLButtonElement>("#gap-action button")!;
    expect(b1.textContent).toBe("Enable Pacifica to try it");
    expect(b1.disabled).toBe(true);
    // Pacifica가 열려 있으면 Pacifica 화면으로
    const oneOpen = gapCardView({ kind: "soon" }, venues("enabled", "off"), (r) => went.push(r));
    const b1o = oneOpen.querySelector<HTMLButtonElement>("#gap-action button")!;
    expect(b1o.disabled).toBe(false);
    b1o.click();
    expect(went.at(-1)).toBe("#/pacifica");
    // Pacifica만 켜졌으면 Phoenix 켜기
    const onePac = gapCardView({ kind: "soon" }, venues("off", "enabled"), (r) => went.push(r));
    const b1p = onePac.querySelector<HTMLButtonElement>("#gap-action button")!;
    expect(b1p.textContent).toBe("Enable Phoenix to try it");
    b1p.click();
    expect(went.at(-1)).toBe("#/phoenix");

    const cb = captureClipboard();
    restoreClipboard = cb.restore;
    const two = gapCardView({ kind: "ok", quote, pct: "0.200" }, venues("enabled", "enabled"), () => {});
    const b2 = two.querySelector<HTMLButtonElement>("#gap-action button")!;
    expect(b2.textContent).toBe("Try it in Claude (copy example)");
    b2.click();
    await flush();
    // 갭이 보이면 예시는 카드 값과 이어진다(#153 할 일 6): 낮은 가격(Phoenix 150.00) 롱, 높은 쪽 숏, 본 갭
    expect(cb.copied).toEqual(["Start a 50 USDC SOL-PERP gap arbitrage: long Phoenix / short Pacifica (the vault home showed a 0.200% gap; check it again at current prices)"]);
    // 갭이 없으면 일반 예시
    const plain = gapCardView({ kind: "loading" }, venues("enabled", "enabled"), () => {});
    plain.querySelector<HTMLButtonElement>("#gap-action button")!.click();
    await flush();
    expect(cb.copied.at(-1)).toBe("Start a SOL-PERP gap arbitrage between Pacifica and Phoenix with 50 USDC");
    for (const c of [zero, one, two]) {
      expect(c.querySelector("#gap-info")!.textContent).toBe("For information only. Not investment advice.");
      expect(c.textContent).not.toMatch(HANGUL);
    }
  });

  it("while Pacifica is closed on the server (or there is no price source) it shows 'coming soon', not a failure", async () => {
    useLangForTest("en");
    let called = false;
    const src = async () => {
      called = true;
      return quote;
    };
    for (const g of [gapCard(null, venues("enabled", "enabled"), () => {}), gapCard(src, venues("enabled", "closed"), () => {})]) {
      expect(await g.done).toEqual({ kind: "soon" });
      const s = g.el.querySelector("#gap-state")!;
      expect(s.getAttribute("data-state")).toBe("soon");
      expect(s.textContent).toContain("Coming soon");
      expect(s.querySelector(".bad")).toBeNull();
      expect(s.textContent).not.toContain("Couldn't load");
    }
    expect(called).toBe(false);
  });

  it("with a (fake) price source: loading, then the gap and both prices; none; failure", async () => {
    useLangForTest("en");
    let resolve!: (q: GapQuote) => void;
    const pending = gapCard(() => new Promise<GapQuote>((r) => (resolve = r)), venues("enabled", "enabled"), () => {});
    expect(pending.el.querySelector("#gap-state")!.getAttribute("data-state")).toBe("loading");
    expect(pending.el.querySelector("#gap-state")!.textContent).toBe("Loading prices…");
    resolve(quote);
    expect((await pending.done).kind).toBe("ok");
    expect(pending.el.querySelector("#gap-pct")!.textContent).toBe("Gap 0.200%");
    expect(pending.el.querySelector("#gap-prices")!.textContent).toBe("Pacifica150.30Phoenix150.00");
    // 시세가 오면 예시 문장도 그 갭으로 바뀐다
    expect(pending.el.querySelector("#gap-action")!.getAttribute("data-example")).toBe("gap");

    const none = gapCard(async () => ({ pacifica: "150", phoenix: "150" }), venues("enabled", "enabled"), () => {});
    await none.done;
    expect(none.el.querySelector("#gap-state")!.textContent).toContain("No price gap right now.");
    expect(none.el.querySelector("#gap-action")!.getAttribute("data-example")).toBe("plain");

    const fail = gapCard(async () => Promise.reject(new Error("timeout")), venues("enabled", "enabled"), () => {});
    expect(await fail.done).toEqual({ kind: "failed" });
    expect(fail.el.querySelector("#gap-state .bad")!.textContent).toBe("Couldn't load prices. Try again later.");
    expect(fail.el.querySelector("#gap-action")!.getAttribute("data-example")).toBe("plain");
  });

  it("Korean text stays Korean", () => {
    useLangForTest("ko");
    const c = gapCardView({ kind: "soon" }, venues("off"), () => {});
    expect(c.querySelector("#gap-info")!.textContent).toBe("정보 제공용입니다. 투자 권유가 아닙니다.");
    expect(c.querySelector("#gap-action button")!.textContent).toBe("두 곳 모두 켜기");
  });
});

describe("to-do list and connection row", () => {
  const status = {
    exchange: "none",
    push_enabled: true,
    address_book: 0,
    read_key: false,
    read_key_required: false,
    ai_clients: 1,
    ai_client_names: ["Claude"],
    whitelist_wait_hours: null,
    account: { name: "Kim", code: "PDAS", vault_device: null },
  } as unknown as OnboardingStatus;

  it("wallet only → 'Enable a venue' is the next step and goes to #/phoenix; enabled → done; compact drops the account/AI lines", () => {
    useLangForTest("en");
    const went: string[] = [];
    const w = readinessView(status, {} as VaultApi, (r) => went.push(r), () => {}, { compact: true, venue: "wallet" });
    expect(w.querySelector(".next-hint")!.textContent).toBe("Next: Enable a venue");
    w.querySelector<HTMLButtonElement>("li.next button")!.click();
    expect(went).toEqual(["#/phoenix"]);
    expect(w.querySelector("#connected-ai")).toBeNull();
    expect(w.querySelector(".account-line")).toBeNull();
    const off = readinessView(status, {} as VaultApi, () => {}, () => {}, { compact: true, venue: "off" });
    expect(off.querySelector(".next-hint")!.textContent).toBe("Next: Connect a wallet · enable a venue");
    const done = readinessView(status, {} as VaultApi, () => {}, () => {}, { compact: true, venue: "enabled" });
    expect(done.querySelector(".next-hint")!.textContent).toBe("All set");
    expect(done.querySelector(".first-prompts")).toBeNull();
    expect(done.textContent).toContain("Phoenix is enabled.");
    // 위임 키가 이 폰과 다르면 끝남으로 세지 않고 확인을 권한다(리뷰 1회차)
    const went2: string[] = [];
    const check = readinessView(status, {} as VaultApi, (r) => went2.push(r), () => {}, { compact: true, venue: "check" });
    expect(check.querySelector(".next-hint")!.textContent).toBe("Next: Enable a venue");
    expect(check.textContent).toContain("doesn't match this phone's delegate key");
    check.querySelector<HTMLButtonElement>("li.next button")!.click();
    expect(went2).toEqual(["#/phoenix"]);
    // 옵션 없이 부르면 예전과 같다(가입 중 홈·미리보기)
    expect(readinessView(status, {} as VaultApi, () => {}, () => {}).querySelector("#connected-ai")).not.toBeNull();
  });

  it("'Connected to Claude' is a collapsed row; the warning is always visible outside it", () => {
    useLangForTest("en");
    const line = document.createElement("p");
    line.id = "inner";
    const row = connectionRow(1, line);
    const details = row.querySelector<HTMLDetailsElement>("#conn-details")!;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")!.textContent).toBe("Connected to Claude");
    expect(details.querySelector("#inner")).not.toBeNull();
    const warn = row.querySelector("#conn-warn")!;
    expect(details.contains(warn)).toBe(false);
    expect(warn.textContent).toBe("Not your AI? Don't approve. Tell the operator.");
    expect(connectionRow(0).querySelector("summary")!.textContent).toBe("No AI connected yet");
    // 준비 상태를 못 받아도 경고 줄은 보인다(리뷰 3회차)
    const unknown = connectionRow(null);
    expect(unknown.querySelector("#conn-details")).toBeNull();
    expect(unknown.querySelector("#conn-warn")!.textContent).toBe("Not your AI? Don't approve. Tell the operator.");
  });
});

describe("order sentence builder (vague \"buy BTC\" requests)", () => {
  it("builds a sentence only when venue, market, side, size and price limit are all set", () => {
    useLangForTest("ko");
    const base = { venue: "phoenix", market: "sol", side: "buy", size: "0.5", limit: "150" } as const;
    expect(orderSentence(base)).toBe("Phoenix에서 SOL 0.5개를 매수(롱) 주문해 줘. 체결 가격은 최대 150 USDC까지. 먼저 계획을 보여 주고, 내가 \"진행\"이라고 하면 승인 요청을 만들어 줘.");
    expect(orderSentence({ ...base, venue: "pacifica", side: "sell" })).toContain("Pacifica에서 SOL 0.5개를 매도(숏) 주문해 줘. 체결 가격은 최소 150 USDC까지.");
    for (const bad of [{ size: "" }, { size: "0" }, { size: "-1" }, { limit: "1e3" }, { market: "" }, { market: "BTC PERP" }]) expect(orderSentence({ ...base, ...bad })).toBeNull();
    useLangForTest("en");
    expect(orderSentence(base)).toBe("On Phoenix, place a Buy (long) order for 0.5 SOL. Price limit: max 150 USDC. Show me the plan first, and create the approval request when I say \"go\".");
  });

  it("only shows for enabled venues and copies the current sentence", async () => {
    const cb = captureClipboard();
    restoreClipboard = cb.restore;
    useLangForTest("ko");
    expect(orderVenues({ phoenix: { kind: "enabled", keyMismatch: false }, pacifica: { kind: "closed", reasons: [], hasKey: false } })).toEqual(["phoenix"]);
    expect(orderVenues({ phoenix: { kind: "off" }, pacifica: { kind: "enabled" } } as never)).toEqual(["pacifica"]);
    expect(orderBuilder([])).toBe(false);
    expect(askClaudeCard(0).querySelector("#order-builder, #ask-refused")).toBeNull();
    const card = askClaudeCard(1, ["phoenix"]);
    expect(card.querySelector("#ask-refused")!.textContent).toContain("어디서(Phoenix·Pacifica), 몇 개, 얼마까지");
    const copy = card.querySelector<HTMLButtonElement>("#order-copy")!;
    expect(copy.disabled).toBe(true);
    const set = (id: string, v: string) => {
      const el = card.querySelector<HTMLInputElement | HTMLSelectElement>(id)!;
      el.value = v;
      el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input"));
    };
    set("#order-size", "0.2");
    set("#order-limit", "140");
    set("#order-side", "sell");
    expect(copy.disabled).toBe(false);
    expect(card.querySelector("#order-builder label:last-child span")!.textContent).toBe("최소 가격(USDC)");
    copy.click();
    await flush();
    expect(cb.copied.at(-1)).toBe("Phoenix에서 SOL 0.2개를 매도(숏) 주문해 줘. 체결 가격은 최소 140 USDC까지. 먼저 계획을 보여 주고, 내가 \"진행\"이라고 하면 승인 요청을 만들어 줘.");
    set("#order-size", "abc");
    expect(copy.disabled).toBe(true);
  });
});
