import { describe, expect, it } from "vitest";
import {
  PHOENIX_DISCRIMINATORS,
  PHOENIX_MAINNET_TABLE,
  base58Encode,
  bytesToBase64,
  importPacificaSecret,
  pacificaManualClientOrderId,
  phoenixClientOrderId,
  pubkeyBytes,
  verifyPacificaTradeSubmission,
  verifyPhoenixOrderSubmission,
  type ArbPairApproval,
  type ArbPairSendResponse,
  type ArbPairStatusResponse,
  type ArbPairVenue,
  type PacificaMainnetTable,
} from "@elysia-aid/shared";
import { b64u } from "../src/b64.js";
import type { VaultRecord } from "../src/envelope.js";
import { useLangForTest } from "../src/i18n/index.js";
import type { ArbPairApi } from "../src/arb-pair/api.js";
import { memoryCleanupRecords } from "../src/arb-pair/cleanup-record.js";
import { reviewArbPair } from "../src/arb-pair/flow.js";
import { newPacificaMainnetKey } from "../src/pacifica/trade-flow.js";
import { newPhoenixDelegateKey } from "../src/phoenix/flow.js";
import type { PhoenixKeyBinding } from "../src/phoenix/sealed-key.js";
import type { PhoenixLedgerEntry, StoredPacificaMainnetKey, StoredPhoenixDelegateKey } from "../src/store.js";
import { renderArbPair } from "../src/ui/arb-pair.js";
import { arbPlanView } from "../src/ui/arb-plan.js";
import { arbPairPendingSource, collectPending } from "../src/ui/pending.js";

/**
 * #153: Pacifica ↔ Phoenix 수동 아비트리지 금고 화면 — 계획 카드(G4 구성 요소, 최악 손실 "강제 아님"), 생체 인증 1회로 두 다리 서명,
 * 한쪽만 보냄의 정리 버튼, 승인함. 서버는 가짜이고, 받은 두 다리를 서버와 같은 shared 검증 함수로 확인한다(메인넷을 부르지 않는다).
 * 메인 지갑은 RFC 8032 7.1 공개 시험 벡터 키(비밀값 아님).
 */
const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
const MAIN_SECRET = "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb";
const NOW = Date.parse("2026-12-08T03:00:00Z");
const PRF = new Uint8Array(32).fill(5);
const BINDING: PhoenixKeyBinding = { user_id: "usr_arb", credential_id: "cred_arb_DDDD", prf_salt: b64u(new Uint8Array(32).fill(3)) };
const RECORD = { ...BINDING, meta: { rp_id: "localhost" } } as unknown as VaultRecord;
const PAC_TABLE: PacificaMainnetTable = { markets: [{ symbol: "SOL", tick_size: "0.01", lot_size: "0.01", max_amount: "1.5", max_price_usdc: "100" }], source: "test fixture" };
const TABLES = { pacifica: PAC_TABLE, phoenix: PHOENIX_MAINNET_TABLE };
const S = (ms: number) => Math.floor(ms / 1000);
async function until(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function keys() {
  const main = await importPacificaSecret(hex(MAIN_SECRET));
  const pacifica = await newPacificaMainnetKey(main.publicKey, PRF, BINDING, new Date(NOW));
  const phoenix = await newPhoenixDelegateKey(main.publicKey, 0, PRF, BINDING, new Date(NOW));
  return { pacifica, phoenix };
}

function traderData(authority: string, positionAuthority: string): string {
  const b = new Uint8Array(256);
  b.set(PHOENIX_DISCRIMINATORS.traderAccount, 0);
  b.set(pubkeyBytes(authority), 56);
  new DataView(b.buffer).setUint32(116, 2, true);
  b.set(pubkeyBytes(positionAuthority), 120);
  b[154] = 0;
  return bytesToBase64(b);
}

function pairFor(k: { pacifica: StoredPacificaMainnetKey; phoenix: StoredPhoenixDelegateKey }, o: { feePayer?: string; arbId?: string } = {}): ArbPairApproval {
  const created = new Date(NOW).toISOString();
  const expires = new Date(NOW + 300_000).toISOString();
  const pacId = "apv_arbpac0000000001";
  const phxId = "apv_arbphx0000000001";
  return {
    arb_id: o.arbId ?? "arb_0000000000000001",
    exchange: "arb",
    network: "mainnet",
    kind: "open",
    created_at: created,
    expires_at: expires,
    run: {
      legs: [
        { venue: "pacifica", market: "SOL", instrument: "perp", side: "long", margin_budget_usdc: "60", notional_budget_usdc: "60", max_order_notional_usdc: "60" },
        { venue: "phoenix", market: "SOL", instrument: "perp", side: "short", margin_budget_usdc: "60.5", notional_budget_usdc: "60.5", max_order_notional_usdc: "60.5" },
      ],
      leverage: 1,
      price_tolerance_bps: { entry: 30, exit: 50 },
      window: { entry_start_s: S(NOW), entry_expires_s: S(NOW + 300_000), exit_expires_s: S(NOW + 300_000) + 86_400 },
      one_leg_wait_s: 30,
      reentry_max: 0,
    },
    legs: {
      pacifica: {
        approval_id: pacId,
        exchange: "pacifica",
        network: "mainnet",
        kind: "order",
        created_at: created,
        expires_at: expires,
        account: k.pacifica.account,
        agent_wallet: k.pacifica.publicKey,
        params: { symbol: "SOL", side: "buy", amount: "1", price: "60", tif: "IOC", reduce_only: false, client_order_id: pacificaManualClientOrderId(pacId) },
      },
      phoenix: {
        approval_id: phxId,
        exchange: "phoenix",
        network: "mainnet",
        kind: "order",
        created_at: created,
        expires_at: expires,
        authority: k.phoenix.authority,
        delegate: k.phoenix.publicKey,
        trader_pda_index: 0,
        fee_payer: o.feePayer ?? k.phoenix.publicKey,
        params: { market: "SOL", side: "sell", size: "1", limit_price: "60.5", time_in_force: "IOC", reduce_only: false, client_order_id: phoenixClientOrderId(phxId) },
      },
    },
  } as ArbPairApproval;
}

/** 가짜 서버: 두 다리를 서버와 같은 shared 함수로 재검증한다. outcome으로 거래소 결과를 흉내 낸다 */
function fakeApi(pair: ArbPairApproval, k: { phoenix: StoredPhoenixDelegateKey }, o: { outcome?: "both" | "pacifica_refused"; status?: ArbPairStatusResponse } = {}) {
  const ctx = { recent_blockhash: base58Encode(new Uint8Array(32).fill(9)), slot: "300000001" };
  const submitted: { pacificaOk: boolean; phoenixOk: boolean }[] = [];
  const cleanups: ArbPairVenue[] = [];
  const fillChecks: boolean[] = [];
  const filledSizes: string[] = [];
  const rejected: string[] = [];
  const api: ArbPairApi = {
    pending: async () => [pair],
    context: async () => ({ ...ctx, trader_account: traderData(k.phoenix.authority, k.phoenix.publicKey) }),
    submit: async (_id, body): Promise<ArbPairSendResponse> => {
      const p = await verifyPacificaTradeSubmission(body.pacifica, pair.legs.pacifica, PAC_TABLE, NOW);
      const x = await verifyPhoenixOrderSubmission(body.phoenix, pair.legs.phoenix, ctx, PHOENIX_MAINNET_TABLE);
      submitted.push({ pacificaOk: p.ok, phoenixOk: x.ok });
      if (!p.ok || !x.ok) return { outcome: "none_sent", pacifica: { status: p.ok ? "not_sent" : "rejected_by_server" }, phoenix: { status: x.ok ? "not_sent" : "rejected_by_server" } };
      if (o.outcome === "pacifica_refused") return { outcome: "one_leg", pacifica: { status: "exchange_error", detail: "HTTP 422 Insufficient balance" }, phoenix: { status: "sent", tx_signature: "5".repeat(88) } };
      return { outcome: "both_sent", pacifica: { status: "sent", order_id: "1000" }, phoenix: { status: "sent", tx_signature: "5".repeat(88) } };
    },
    reject: async (id) => void rejected.push(id),
    cleanup: async (_id, venue, opts) => {
      cleanups.push(venue);
      fillChecks.push(opts.fillChecked === true);
      filledSizes.push(opts.filledSize);
      return { venue, approval_id: "apv_cleanup000000001" };
    },
    status: async () => o.status ?? { arb_id: pair.arb_id, kind: "open", status: "pending" },
  };
  return { api, submitted, cleanups, fillChecks, filledSizes, rejected };
}

function memLedgers() {
  const pac: PhoenixLedgerEntry[] = [];
  const phx: PhoenixLedgerEntry[] = [];
  return {
    pac,
    phx,
    ledgers: {
      pacifica: async () => [...pac],
      addPacifica: async (e: PhoenixLedgerEntry) => void pac.push(e),
      phoenix: async () => [...phx],
      addPhoenix: async (e: PhoenixLedgerEntry) => void phx.push(e),
    },
  };
}

describe("arb pair vault screen (#153)", () => {
  it("plan card (G4 parts): budget in USDC with a KRW slot, start now, duration, leverage, both legs, and the worst case (one leg, not enforced)", async () => {
    useLangForTest("en");
    const k = await keys();
    const pair = pairFor(k);
    const f = fakeApi(pair, k);
    const m = memLedgers();
    const root = document.createElement("div");
    await renderArbPair(root, () => {}, RECORD, f.api, pair.arb_id, { unlock: async () => PRF.slice(), tables: TABLES, now: () => NOW, loadKeys: async () => k, ledgers: m.ledgers });
    expect(root.querySelector("#arb-budget")!.textContent).toContain("120.5 USDC");
    expect(root.querySelector("#arb-budget-krw")).not.toBeNull();
    expect(root.querySelector("#arb-start")!.textContent).toMatch(/Now/);
    expect(root.querySelector("#arb-duration")!.textContent).toContain("5 min");
    expect(root.querySelector("#arb-leverage")!.textContent).toMatch(/^1x/);
    expect(root.querySelectorAll("#arb-legs tbody tr")).toHaveLength(2);
    // 최악 손실: 한쪽만 체결(헤지 없는 최대 60.5 USDC, 10% 예시 6.05 USDC), 자동 정리 없음(강제 아님), 갭
    const worst = root.querySelector("#arb-worst")!.textContent!;
    expect(worst).toContain("60.5 USDC");
    expect(worst).toContain("6.05 USDC");
    expect(root.querySelector("#arb-worst-not-enforced")!.textContent).toMatch(/not enforced/);
    expect(root.querySelector("#arb-gap")!.textContent).toContain("0.5 USDC");
    expect(root.querySelector("#arb-max-loss")!.textContent).toContain("6.05 USDC");
    expect(root.querySelector<HTMLButtonElement>(`#arb-approve-${pair.arb_id}`)!.disabled).toBe(false);
  });

  it("one biometric check signs both legs from params; the server's shared checks accept both; usage is reserved in both ledgers; no second signature", async () => {
    useLangForTest("en");
    const k = await keys();
    const pair = pairFor(k);
    const f = fakeApi(pair, k);
    const m = memLedgers();
    let unlocks = 0;
    const root = document.createElement("div");
    await renderArbPair(root, () => {}, RECORD, f.api, pair.arb_id, {
      unlock: async () => {
        unlocks += 1;
        return PRF.slice();
      },
      tables: TABLES,
      now: () => NOW,
      loadKeys: async () => k,
      ledgers: m.ledgers,
    });
    const approve = root.querySelector<HTMLButtonElement>(`#arb-approve-${pair.arb_id}`)!;
    approve.click();
    await until(() => !!root.querySelector("#arb-done"));
    expect(root.querySelector("#arb-done")!.getAttribute("data-outcome")).toBe("both_sent");
    expect(f.submitted).toEqual([{ pacificaOk: true, phoenixOk: true }]);
    expect(unlocks).toBe(1);
    expect(m.pac.map((e) => [e.approval_id, e.notional_micro])).toEqual([["apv_arbpac0000000001", "60000000"]]);
    // Phoenix 매도는 수량 × 표의 기준가 상한(100)으로 센다
    expect(m.phx.map((e) => [e.approval_id, e.notional_micro])).toEqual([["apv_arbphx0000000001", "100000000"]]);
    expect(approve.disabled).toBe(true);
  });

  it("one leg sent: the result says so, and 'clean up remaining leg' (only for the sent leg of an entry) asks the server for a prefilled reduce-only approval and opens it", async () => {
    useLangForTest("en");
    const k = await keys();
    const pair = pairFor(k);
    const f = fakeApi(pair, k, { outcome: "pacifica_refused" });
    const m = memLedgers();
    const went: string[] = [];
    const root = document.createElement("div");
    const recs = memoryCleanupRecords();
    await renderArbPair(root, (r) => went.push(r), RECORD, f.api, pair.arb_id, { unlock: async () => PRF.slice(), tables: TABLES, now: () => NOW, loadKeys: async () => k, ledgers: m.ledgers, cleanupRecords: recs });
    root.querySelector<HTMLButtonElement>(`#arb-approve-${pair.arb_id}`)!.click();
    await until(() => !!root.querySelector("#arb-done"));
    expect(root.querySelector("#arb-done")!.getAttribute("data-outcome")).toBe("one_leg");
    expect(root.querySelector("#arb-cleanup-note")).not.toBeNull();
    expect(root.querySelector("#arb-cleanup-pacifica")).toBeNull();
    // 정리 수량(거래소에서 확인한 체결 수량)을 넣어야 요청한다(이슈 #170 운영 리뷰 중간). 다리 수량을 안내한다
    expect(root.querySelector("#arb-filled-help")!.textContent).toMatch(/Pacifica 1, Phoenix 1/);
    const input = root.querySelector<HTMLInputElement>("#arb-filled-size")!;
    const btn = root.querySelector<HTMLButtonElement>("#arb-cleanup-phoenix")!;
    for (const [bad, re] of [
      ["", /greater than 0/],
      ["0", /greater than 0/],
      ["abc", /greater than 0/],
      ["1.5", /cannot be more than .*\(1\)/],
    ] as const) {
      input.value = bad;
      btn.click();
      await until(() => /./.test(root.querySelector("#arb-cleanup-result")!.textContent ?? ""));
      expect(root.querySelector("#arb-cleanup-result")!.textContent).toMatch(re);
      root.querySelector("#arb-cleanup-result")!.textContent = "";
    }
    expect(f.cleanups).toEqual([]);
    expect(recs.all).toEqual([]);
    // "0.40" 같은 표기는 정규형으로 바꿔 보낸다(리뷰 낮음)
    input.value = " 0.40 ";
    btn.click();
    await until(() => went.length > 0);
    expect(f.cleanups).toEqual(["phoenix"]);
    expect(f.filledSizes).toEqual(["0.4"]);
    expect(f.fillChecks).toEqual([false]);
    expect(went).toEqual(["#/phoenix/apv_cleanup000000001"]);
    // 넣은 수량은 서버가 돌려준 승인 ID로 이 기기에 남는다(승인 검토에서 주문 수량과 대조, 리뷰 중간)
    expect(recs.all).toEqual([{ approval_id: "apv_cleanup000000001", venue: "phoenix", filled_size: "0.4", at_ms: NOW }]);
  });

  it("after reload, a one-leg pair shows its result and the cleanup button again (status lookup)", async () => {
    useLangForTest("en");
    const k = await keys();
    const pair = pairFor(k);
    const result: ArbPairSendResponse = { outcome: "one_leg", pacifica: { status: "sent", order_id: "1000" }, phoenix: { status: "exchange_error" } };
    const f = fakeApi(pair, k, { status: { arb_id: pair.arb_id, kind: "open", status: "one_leg", result, cleanup_venues: ["pacifica"] } });
    f.api.pending = async () => [];
    const root = document.createElement("div");
    await renderArbPair(root, () => {}, RECORD, f.api, pair.arb_id, { tables: TABLES, now: () => NOW, loadKeys: async () => k, ledgers: memLedgers().ledgers });
    expect(root.querySelector("#arb-done")!.getAttribute("data-outcome")).toBe("one_leg");
    expect(root.querySelector("#arb-cleanup-pacifica")).not.toBeNull();
    expect(root.querySelector("#arb-cleanup-phoenix")).toBeNull();
    // 이미 정리 요청이 살아 있으면 서버 목록이 비어 버튼을 보이지 않는다(같은 다리를 반복해서 정리하지 않게)
    const g = fakeApi(pair, k, { status: { arb_id: pair.arb_id, kind: "open", status: "one_leg", result, cleanup_venues: [] } });
    g.api.pending = async () => [];
    const again = document.createElement("div");
    await renderArbPair(again, () => {}, RECORD, g.api, pair.arb_id, { tables: TABLES, now: () => NOW, loadKeys: async () => k, ledgers: memLedgers().ledgers });
    expect(again.querySelector("#arb-done")).not.toBeNull();
    expect(again.querySelector("#arb-cleanup-pacifica")).toBeNull();
    // 전송 중 멈춘 쌍(결과 기록 없음)도 결과 불명으로 보이고, 버튼은 서버가 정한 거래소에만
    const s = fakeApi(pair, k, { status: { arb_id: pair.arb_id, kind: "open", status: "unknown", cleanup_venues: ["phoenix"] } });
    s.api.pending = async () => [];
    const stalled = document.createElement("div");
    await renderArbPair(stalled, () => {}, RECORD, s.api, pair.arb_id, { tables: TABLES, now: () => NOW, loadKeys: async () => k, ledgers: memLedgers().ledgers });
    expect(stalled.querySelector("#arb-done")!.getAttribute("data-outcome")).toBe("unknown");
    expect(stalled.querySelector("#arb-cleanup-phoenix")).not.toBeNull();
    expect(stalled.querySelector("#arb-cleanup-pacifica")).toBeNull();
  });

  it("both legs sent (#170): 'only one leg filled?' buttons stay off until the fill check is ticked, then ask for cleanup with fill_checked; the server list limits the buttons", async () => {
    useLangForTest("en");
    const k = await keys();
    const pair = pairFor(k);
    // 방금 보낸 결과(서버 목록 없음): 두 거래소 버튼, 체크 전에는 꺼짐. 한쪽만 체결 칸이 아닌 보통 정리 버튼은 없다
    const f = fakeApi(pair, k);
    const went: string[] = [];
    const root = document.createElement("div");
    await renderArbPair(root, (r) => went.push(r), RECORD, f.api, pair.arb_id, { unlock: async () => PRF.slice(), tables: TABLES, now: () => NOW, loadKeys: async () => k, ledgers: memLedgers().ledgers });
    root.querySelector<HTMLButtonElement>(`#arb-approve-${pair.arb_id}`)!.click();
    await until(() => !!root.querySelector("#arb-done"));
    expect(root.querySelector("#arb-done")!.getAttribute("data-outcome")).toBe("both_sent");
    expect(root.querySelector("#arb-cleanup-pacifica")).toBeNull();
    expect(root.querySelector("#arb-partial-note")!.textContent).toMatch(/own position/);
    const pac = root.querySelector<HTMLButtonElement>("#arb-partial-pacifica")!;
    const phx = root.querySelector<HTMLButtonElement>("#arb-partial-phoenix")!;
    expect(pac.disabled && phx.disabled).toBe(true);
    pac.click();
    expect(f.cleanups).toEqual([]);
    const check = root.querySelector<HTMLInputElement>("#arb-fill-check")!;
    check.checked = true;
    check.dispatchEvent(new Event("change"));
    expect(pac.disabled).toBe(false);
    // 두 다리 모두 일부 체결이면 한 다리만 정리할 수 있다는 한계를 보인다
    expect(root.querySelector("#arb-partial-both")!.textContent).toMatch(/one leg only/);
    // 체결 수량 없이는 요청하지 않는다
    pac.click();
    await until(() => /./.test(root.querySelector("#arb-cleanup-result")!.textContent ?? ""));
    expect(f.cleanups).toEqual([]);
    root.querySelector<HTMLInputElement>("#arb-filled-size")!.value = "0.3";
    pac.click();
    await until(() => went.length > 0);
    expect(f.cleanups).toEqual(["pacifica"]);
    expect(f.fillChecks).toEqual([true]);
    expect(f.filledSizes).toEqual(["0.3"]);
    expect(went).toEqual(["#/pacifica/apv_cleanup000000001"]);
    // 다시 열었을 때: 서버 목록에 있는 거래소만(다른 다리 정리 중이면 빈 목록 → 칸 없음)
    const result: ArbPairSendResponse = { outcome: "both_sent", pacifica: { status: "sent", order_id: "1000" }, phoenix: { status: "sent" } };
    const g = fakeApi(pair, k, { status: { arb_id: pair.arb_id, kind: "close", status: "both_sent", result, cleanup_venues: ["phoenix"] } });
    g.api.pending = async () => [];
    const again = document.createElement("div");
    await renderArbPair(again, () => {}, RECORD, g.api, pair.arb_id, { tables: TABLES, now: () => NOW, loadKeys: async () => k, ledgers: memLedgers().ledgers });
    expect(again.querySelector("#arb-partial-pacifica")).toBeNull();
    expect(again.querySelector("#arb-partial-phoenix")!.textContent).toMatch(/Resend/);
    const h = fakeApi(pair, k, { status: { arb_id: pair.arb_id, kind: "open", status: "both_sent", result, cleanup_venues: [] } });
    h.api.pending = async () => [];
    const none = document.createElement("div");
    await renderArbPair(none, () => {}, RECORD, h.api, pair.arb_id, { tables: TABLES, now: () => NOW, loadKeys: async () => k, ledgers: memLedgers().ledgers });
    expect(none.querySelector("#arb-partial")).toBeNull();
  });

  it("blocked: Phoenix fee payer is not the delegate key, or a key is missing in this vault (button off, reasons shown, setup button)", async () => {
    useLangForTest("en");
    const k = await keys();
    const bad = pairFor(k, { feePayer: k.phoenix.authority });
    const rev = reviewArbPair(bad, k, TABLES, { pacifica: [], phoenix: [] }, NOW)!;
    expect(rev.problems.some((p) => /delegate key/.test(p))).toBe(true);
    const pair = pairFor(k);
    const root = document.createElement("div");
    await renderArbPair(root, () => {}, RECORD, fakeApi(pair, k).api, pair.arb_id, { tables: TABLES, now: () => NOW, loadKeys: async () => ({ pacifica: k.pacifica, phoenix: null }), ledgers: memLedgers().ledgers });
    expect(root.querySelector<HTMLButtonElement>(`#arb-approve-${pair.arb_id}`)!.disabled).toBe(true);
    expect(root.querySelector(`#arb-why-${pair.arb_id}`)).not.toBeNull();
    expect(root.querySelector("#arb-setup-phoenix")).not.toBeNull();
  });

  it("a close plan warns that reduce-only can also shrink your own position in the same market; an entry plan does not", async () => {
    useLangForTest("en");
    const k = await keys();
    const rev = reviewArbPair(pairFor(k), k, TABLES, { pacifica: [], phoenix: [] }, NOW)!;
    const expiresAt = new Date(NOW + 300_000).toISOString();
    expect(arbPlanView(rev.plan!, { kind: "open", now: NOW, expiresAt }).querySelector("#arb-personal")).toBeNull();
    expect(arbPlanView(rev.plan!, { kind: "close", now: NOW, expiresAt }).querySelector("#arb-personal")!.textContent).toMatch(/your own position/);
  });

  it("reject sends a rejection for the pair (both legs on the server)", async () => {
    useLangForTest("en");
    const k = await keys();
    const pair = pairFor(k);
    const f = fakeApi(pair, k);
    const root = document.createElement("div");
    await renderArbPair(root, () => {}, RECORD, f.api, pair.arb_id, { tables: TABLES, now: () => NOW, loadKeys: async () => k, ledgers: memLedgers().ledgers });
    root.querySelector<HTMLButtonElement>(`#arb-reject-${pair.arb_id}`)!.click();
    await until(() => !!root.querySelector("#arb-rejected"));
    expect(f.rejected).toEqual([pair.arb_id]);
  });

  it("inbox: a pending pair routes to #/arb/<id>; the source is empty unless both venues are open", async () => {
    useLangForTest("en");
    const k = await keys();
    const pair = pairFor(k);
    const c = await collectPending({ approvals: async () => [], limits: async () => [], phoenix: async () => [], arbPair: async () => [pair] });
    expect(c.items.map((i) => i.route)).toEqual([`#/arb/${pair.arb_id}`]);
    expect(c.items[0]!.label).toMatch(/Start arbitrage SOL 1/);
    expect(await arbPairPendingSource(async () => [{ enabled: true }, { enabled: false }], async () => [pair])()).toEqual([]);
    expect(await arbPairPendingSource(async () => [{ enabled: true }, { enabled: true }], async () => [pair])()).toHaveLength(1);
  });
});
