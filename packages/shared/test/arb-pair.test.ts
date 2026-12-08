import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ARB_PAIR_MAX_LEG_CAP_USDC,
  ArbPairApproval,
  ArbPairRun,
  arbPairCleanupOrder,
  arbPairCleanupSizeProblem,
  arbPairLegSize,
  checkArbPair,
  type ArbPairApproval as ArbPairApprovalT,
} from "../src/arb-pair.js";
import { ArbCleanupInfo, arbCleanupMismatch } from "../src/arb-cleanup.js";
import { ArbRunParams } from "../src/arb-params.js";
import { base58Encode } from "../src/pacifica.js";
import { pacificaManualClientOrderId, type PacificaMainnetTable } from "../src/pacifica-trade.js";
import { PHOENIX_MAINNET_TABLE, phoenixClientOrderId, phoenixMarket } from "../src/phoenix.js";

/** 이슈 #153: Pacifica ↔ Phoenix 수동 아비트리지 쌍 검사(금고·서버 공통) */
const key = (n: number) => base58Encode(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + n) % 251 || 1));
const ACCOUNT = key(1);
const AGENT = key(2);
const AUTHORITY = key(3);
const DELEGATE = key(4);
const CREATED = "2026-12-08T03:00:00.000Z";
const EXPIRES = "2026-12-08T03:05:00.000Z";
const S = (iso: string) => Math.floor(Date.parse(iso) / 1000);

const PAC_TABLE: PacificaMainnetTable = {
  markets: [{ symbol: "SOL", tick_size: "0.01", lot_size: "0.01", max_amount: "1.5", max_price_usdc: "100" }],
  source: "test fixture",
};
const TABLES = { pacifica: PAC_TABLE, phoenix: PHOENIX_MAINNET_TABLE };

function pair(o: { kind?: "open" | "close"; pacSide?: "buy" | "sell"; phxSide?: "buy" | "sell"; reduce?: boolean; pacSize?: string; phxSize?: string; pacPrice?: string; phxPrice?: string; feePayer?: string } = {}): Record<string, unknown> {
  const kind = o.kind ?? "open";
  const reduce = o.reduce ?? kind === "close";
  const pacId = "apv_pacleg00000001";
  const phxId = "apv_phxleg00000001";
  return {
    arb_id: "arb_0000000000000001",
    exchange: "arb",
    network: "mainnet",
    kind,
    ...(kind === "close" ? { closes: "arb_0000000000000000" } : {}),
    created_at: CREATED,
    expires_at: EXPIRES,
    run: {
      legs: [
        { venue: "pacifica", market: "SOL", instrument: "perp", side: "long", margin_budget_usdc: "61", notional_budget_usdc: "61", max_order_notional_usdc: "61" },
        { venue: "phoenix", market: "SOL", instrument: "perp", side: "short", margin_budget_usdc: "61", notional_budget_usdc: "61", max_order_notional_usdc: "61" },
      ],
      leverage: 1,
      price_tolerance_bps: { entry: 50, exit: 50 },
      window: { entry_start_s: S(CREATED), entry_expires_s: S(EXPIRES), exit_expires_s: S(EXPIRES) + 86_400 },
      one_leg_wait_s: 30,
      reentry_max: 0,
    },
    legs: {
      pacifica: {
        approval_id: pacId,
        exchange: "pacifica",
        network: "mainnet",
        kind: "order",
        created_at: CREATED,
        expires_at: EXPIRES,
        account: ACCOUNT,
        agent_wallet: AGENT,
        params: { symbol: "SOL", side: o.pacSide ?? (kind === "open" ? "buy" : "sell"), amount: o.pacSize ?? "1", price: o.pacPrice ?? "60", tif: "IOC", reduce_only: reduce, client_order_id: pacificaManualClientOrderId(pacId) },
      },
      phoenix: {
        approval_id: phxId,
        exchange: "phoenix",
        network: "mainnet",
        kind: "order",
        created_at: CREATED,
        expires_at: EXPIRES,
        authority: AUTHORITY,
        delegate: DELEGATE,
        trader_pda_index: 0,
        fee_payer: o.feePayer ?? DELEGATE,
        params: { market: "SOL", side: o.phxSide ?? (kind === "open" ? "sell" : "buy"), size: o.phxSize ?? "1", limit_price: o.phxPrice ?? "60.5", time_in_force: "IOC", reduce_only: reduce, client_order_id: phoenixClientOrderId(phxId) },
      },
    },
  };
}

const codes = (raw: Record<string, unknown>) => checkArbPair(ArbPairApproval.parse(raw), TABLES).problems.map((p) => p.code);

test("run is a subset of ArbRunParams (no new shape): every run field exists in ArbRunParams; manual = one entry (reentry 0)", () => {
  const runKeys = Object.keys(ArbPairRun.shape);
  const full = Object.keys(ArbRunParams.shape);
  for (const k of runKeys) assert.ok(full.includes(k), k);
  assert.equal(ArbPairRun.safeParse({ ...(pair().run as object), reentry_max: 1 }).success, false);
});

test("valid open pair: no problems; gap, one-leg exposure and the example loss come from the limits", () => {
  const r = checkArbPair(ArbPairApproval.parse(pair()), TABLES);
  assert.deepEqual(r.problems, []);
  assert.ok(r.figures);
  assert.equal(r.figures.buy.venue, "pacifica");
  assert.equal(r.figures.sell.venue, "phoenix");
  // (60.5 − 60) × 1 = 0.5 USDC
  assert.equal(r.figures.gapAtLimitsMicro, 500_000n);
  assert.equal(r.figures.oneLegExposureMicro, 60_500_000n);
  // 10% 예시 = 6.05 USDC
  assert.equal(r.figures.oneLegExampleLossMicro, 6_050_000n);
});

test("cleanup order (issue #153 4): reduce-only; opposite side for an entry, same side for a close; limit moved by the exit tolerance against us, rounded to the tick against us, buys capped by the table", () => {
  const phxTick = Number(phoenixMarket(PHOENIX_MAINNET_TABLE, "SOL")!.tick_size_usdc);
  const open = ArbPairApproval.parse(pair());
  // Pacifica 진입 매수 60 → 정리 매도, 60 × (1 − 0.5%) = 59.7(틱 0.01 내림)
  const pacOpen = arbPairCleanupOrder(open, "pacifica", TABLES)!;
  assert.deepEqual({ ...pacOpen, price: Number(pacOpen.price) }, { side: "sell", size: "1", price: 59.7, reduce_only: true });
  // Phoenix 진입 매도 60.5 → 정리 매수, 60.5 × 1.005 = 60.8025를 틱 단위로 올림
  const phxOpen = arbPairCleanupOrder(open, "phoenix", TABLES)!;
  assert.equal(phxOpen.side, "buy");
  assert.equal(phxOpen.reduce_only, true);
  assert.ok(Number(phxOpen.price) >= 60.8025 && Number(phxOpen.price) < 60.8025 + phxTick, phxOpen.price);
  // 닫기 쌍: 보내지 못한 닫기 주문을 같은 방향으로 다시 낸다
  const close = ArbPairApproval.parse(pair({ kind: "close" }));
  assert.equal(arbPairCleanupOrder(close, "pacifica", TABLES)!.side, "sell");
  assert.equal(arbPairCleanupOrder(close, "phoenix", TABLES)!.side, "buy");
  // 매수 지정가는 표의 기준가 상한(Pacifica SOL 100)을 넘지 않는다
  const nearCap = ArbPairApproval.parse(pair({ pacSide: "sell", pacPrice: "99.9" }));
  assert.equal(Number(arbPairCleanupOrder(nearCap, "pacifica", TABLES)!.price), 100);
  // 표가 없으면 만들지 않는다
  assert.equal(arbPairCleanupOrder(open, "pacifica", { pacifica: null, phoenix: PHOENIX_MAINNET_TABLE }), null);
});

test("cleanup size (#170 ops review): the human-confirmed filled size must be > 0, at most the leg size and a lot multiple; the vault-side check matches order size, reduce-only and leg size", () => {
  const open = ArbPairApproval.parse(pair());
  assert.equal(arbPairLegSize(open, "pacifica"), "1");
  assert.equal(arbPairLegSize(open, "phoenix"), "1");
  for (const venue of ["pacifica", "phoenix"] as const) {
    assert.equal(arbPairCleanupSizeProblem(open, venue, TABLES, "0.4"), null, venue);
    assert.equal(arbPairCleanupSizeProblem(open, venue, TABLES, "1"), null, venue);
    assert.equal(arbPairCleanupSizeProblem(open, venue, TABLES, "0"), "zero", venue);
    assert.equal(arbPairCleanupSizeProblem(open, venue, TABLES, "1.01"), "over_leg", venue);
    assert.equal(arbPairCleanupSizeProblem(open, venue, TABLES, "0.405"), "lot", venue);
    assert.equal(arbPairCleanupSizeProblem(open, venue, TABLES, "not a number"), "table", venue);
  }
  assert.equal(arbPairCleanupSizeProblem(open, "pacifica", { pacifica: null, phoenix: PHOENIX_MAINNET_TABLE }, "0.4"), "table");

  const info = ArbCleanupInfo.parse({ arb_id: "arb_0000000000000001", pair_kind: "open", leg_size: "1", filled_size: "0.4" });
  assert.equal(arbCleanupMismatch(info, { size: "0.4", reduce_only: true }), null);
  assert.equal(arbCleanupMismatch(info, { size: "1", reduce_only: true }), "size_differs");
  assert.equal(arbCleanupMismatch(info, { size: "0.4", reduce_only: false }), "not_reduce_only");
  assert.equal(arbCleanupMismatch({ ...info, filled_size: "0" }, { size: "0", reduce_only: true }), "zero");
  assert.equal(arbCleanupMismatch({ ...info, filled_size: "1.5" }, { size: "1.5", reduce_only: true }), "over_leg");
  assert.equal(ArbCleanupInfo.safeParse({ ...info, extra: 1 }).success, false);
});

test("valid close pair: both reduce-only, long closed by a sell and short by a buy", () => {
  assert.deepEqual(codes(pair({ kind: "close" })), []);
  // 닫기인데 reduce-only가 아니면 거부
  assert.ok(codes(pair({ kind: "close", reduce: false })).includes("reduce_only"));
  // 닫기는 closes가 있어야 한다
  const { closes: _c, ...noCloses } = pair({ kind: "close" });
  assert.equal(ArbPairApproval.safeParse(noCloses).success, false);
});

test("a pair that is not a hedge of the same size, or whose sides do not match the run, is refused", () => {
  assert.ok(codes(pair({ phxSide: "buy" })).includes("not_hedged"));
  assert.ok(codes(pair({ phxSide: "buy" })).includes("side"));
  assert.ok(codes(pair({ phxSize: "0.5" })).includes("size_mismatch"));
  assert.ok(codes(pair({ reduce: true })).includes("reduce_only"));
});

test("Phoenix leg must be paid by the delegate key (the main-wallet path cannot fit Pacifica's 5-second signature)", () => {
  assert.ok(codes(pair({ feePayer: AUTHORITY })).includes("fee_payer"));
});

test("legs share the pair's times; the window is start = now, entry expiry = approval expiry", () => {
  const raw = pair();
  (raw.legs as { phoenix: { expires_at: string } }).phoenix.expires_at = "2026-12-08T03:06:00.000Z";
  assert.ok(codes(raw).includes("times"));
  const late = pair();
  (late.run as { window: { entry_start_s: number } }).window.entry_start_s = S(CREATED) + 61;
  assert.ok(codes(late).includes("window"));
  const long = pair();
  long.expires_at = "2026-12-08T03:20:00.000Z";
  assert.ok(codes(long).includes("times"));
});

test("client order ids must come from the leg approval ids", () => {
  const raw = pair();
  const p = (raw.legs as { pacifica: { params: { client_order_id: string } } }).pacifica;
  p.params.client_order_id = pacificaManualClientOrderId("apv_other");
  assert.ok(codes(raw).includes("client_order_id"));
});

test("amounts: over the leg's one-order limit or the pair cap is refused; no table → refused", () => {
  // 명목가 60.5 > 1회 주문 상한 60
  const raw = pair();
  for (const l of (raw.run as { legs: Record<string, string>[] }).legs) l.max_order_notional_usdc = "60";
  assert.ok(codes(raw).includes("order_size"));
  // Phoenix 매도 1.2 SOL은 상한에 1.2 × 기준가 상한(100) = 120 USDC로 들어가 다리 상한(100)을 넘는다
  const big = pair({ pacSize: "1.2", phxSize: "1.2" });
  for (const l of (big.run as { legs: Record<string, string>[] }).legs) Object.assign(l, { margin_budget_usdc: "80", notional_budget_usdc: "80", max_order_notional_usdc: "80" });
  assert.equal(ARB_PAIR_MAX_LEG_CAP_USDC, "100");
  assert.ok(codes(big).includes("leg_cap"));
  const r = checkArbPair(ArbPairApproval.parse(pair()), { pacifica: null, phoenix: PHOENIX_MAINNET_TABLE });
  assert.ok(r.problems.some((p) => p.code === "table"));
  assert.equal(r.figures, null);
});

test("budget consistency: notional budget ≤ margin × leverage and one order ≤ notional budget", () => {
  const raw = pair();
  (raw.run as { legs: Record<string, string>[] }).legs[0]!.margin_budget_usdc = "30";
  assert.ok(codes(raw).includes("budget"));
});

// 타입만 확인(사용하지 않는 import 경고 방지)
export type _T = ArbPairApprovalT;
