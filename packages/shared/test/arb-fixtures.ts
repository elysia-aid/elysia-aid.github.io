import type { ArbRunParamsInput } from "../src/arb-params.js";
import type { ArbMandateInput } from "../src/arb-mandate.js";
import { PYTH_FEEDS } from "../src/cex-markets.js";

/** 2026-12-06T00:00:00Z */
export const T0 = 1796515200;
export const DAY = 86_400;

/** 일반 한도 상한에 딱 맞는 params(두 다리 모두 붙인 손절 가상 거래소) */
export function normalParams(over: Partial<ArbRunParamsInput> = {}): ArbRunParamsInput {
  return {
    legs: [
      {
        venue: "mock-cex-a",
        market: "BTCUSDT",
        instrument: "perp",
        side: "long",
        oracle_feed_id: "test:BTC-USD",
        margin_budget_usdc: "1000",
        notional_budget_usdc: "3000",
        max_order_notional_usdc: "750",
        stop_mode: "attached",
        account_scope: "dedicated",
        personal_reduction_accepted: false,
      },
      {
        venue: "mock-cex-b",
        market: "BTCUSDT",
        instrument: "perp",
        side: "short",
        oracle_feed_id: "test:BTC-USD",
        margin_budget_usdc: "1000",
        notional_budget_usdc: "3000",
        max_order_notional_usdc: "750",
        stop_mode: "attached",
        account_scope: "dedicated",
        personal_reduction_accepted: false,
      },
    ],
    leverage: 3,
    price_tolerance_bps: { entry: 30, exit: 100 },
    stop: { price_bps: 300, limit_tolerance_bps: 100, run_loss_limit_usdc: "200" },
    window: { entry_start_s: T0, entry_expires_s: T0 + 7 * DAY, exit_expires_s: T0 + 8 * DAY },
    one_leg_wait_s: 30,
    limit_class: "normal",
    ...over,
  };
}

/** 한쪽 다리가 따로 보내는 손절(mock-dex)이라 두 다리 모두 작은 한도인 params */
export function smallParams(): ArbRunParamsInput {
  return {
    legs: [
      {
        venue: "mock-dex",
        market: "ETH-PERP",
        instrument: "perp",
        side: "short",
        oracle_feed_id: "test:ETH-USD",
        margin_budget_usdc: "199.5",
        notional_budget_usdc: "598.5",
        max_order_notional_usdc: "149.625",
        stop_mode: "separate",
        account_scope: "shared",
        personal_reduction_accepted: true,
      },
      {
        venue: "mock-cex-a",
        market: "ETHUSDT",
        instrument: "perp",
        side: "long",
        oracle_feed_id: "test:ETH-USD",
        margin_budget_usdc: "200",
        notional_budget_usdc: "600",
        max_order_notional_usdc: "150",
        stop_mode: "attached",
        account_scope: "dedicated",
        personal_reduction_accepted: false,
      },
    ],
    leverage: 3,
    price_tolerance_bps: { entry: 30, exit: 100 },
    stop: { price_bps: 300, limit_tolerance_bps: 100, run_loss_limit_usdc: "39.95" },
    window: { entry_start_s: T0, entry_expires_s: T0 + 7 * DAY, exit_expires_s: T0 + 8 * DAY },
    one_leg_wait_s: 30,
    limit_class: "small",
  };
}

/**
 * 위임장 정규 직렬화 테스트 벡터. canonical은 손으로 쓴 기대 바이트(UTF-8)이고,
 * sha256은 구현과 독립적으로 `shasum -a 256`으로 계산한 값이다. 금고(브라우저)와 enclave 구현은 이 벡터를 그대로 맞춰야 한다.
 */
export const MANDATE_VECTORS: { name: string; input: ArbMandateInput; canonical: string; sha256: string }[] = [
  {
    name: "new budget mandate (issued at entry start), normal limit, reentry default omitted",
    input: {
      format: "elysia-aid.arb-mandate",
      version: 1,
      mode: "test",
      serial: 1,
      previous_serial: null,
      run_id: "run_0123456789abcdefTEST",
      issued_at_s: T0,
      entry: "enabled",
      exit_qty_allowance: null,
      params: normalParams(),
    },
    canonical:
      '{"entry":"enabled","exit_qty_allowance":null,"format":"elysia-aid.arb-mandate","issued_at_s":1796515200,"mode":"test","params":{"entry_window_s":300,"legs":[{"account_scope":"dedicated","instrument":"perp","margin_budget_usdc":"1000","market":"BTCUSDT","max_order_notional_usdc":"750","notional_budget_usdc":"3000","oracle_feed_id":"test:BTC-USD","personal_reduction_accepted":false,"side":"long","stop_mode":"attached","venue":"mock-cex-a"},{"account_scope":"dedicated","instrument":"perp","margin_budget_usdc":"1000","market":"BTCUSDT","max_order_notional_usdc":"750","notional_budget_usdc":"3000","oracle_feed_id":"test:BTC-USD","personal_reduction_accepted":false,"side":"short","stop_mode":"attached","venue":"mock-cex-b"}],"leverage":3,"limit_class":"normal","one_leg_wait_s":30,"price_tolerance_bps":{"entry":30,"exit":100},"reentry_max":0,"stop":{"limit_tolerance_bps":100,"price_bps":300,"run_loss_limit_usdc":"200"},"window":{"entry_expires_s":1797120000,"entry_start_s":1796515200,"exit_expires_s":1797206400}},"previous_serial":null,"run_id":"run_0123456789abcdefTEST","serial":1,"version":1}',
    sha256: "ca8b6b50400d17e75a30825414d387dce1487abdd883b6a8ab337443aa8a2f9f",
  },
  {
    name: "reseal of the same run (exit only, allowance inherited from the last receipt), small limit, fractional amounts",
    input: {
      format: "elysia-aid.arb-mandate",
      version: 1,
      mode: "test",
      serial: 2,
      previous_serial: 1,
      run_id: "run_0123456789abcdefTEST",
      issued_at_s: T0 + DAY,
      entry: "exit_only",
      exit_qty_allowance: ["0.0125", "0.0125"],
      params: { ...smallParams(), reentry_max: 0 },
    },
    canonical:
      '{"entry":"exit_only","exit_qty_allowance":["0.0125","0.0125"],"format":"elysia-aid.arb-mandate","issued_at_s":1796601600,"mode":"test","params":{"entry_window_s":300,"legs":[{"account_scope":"shared","instrument":"perp","margin_budget_usdc":"199.5","market":"ETH-PERP","max_order_notional_usdc":"149.625","notional_budget_usdc":"598.5","oracle_feed_id":"test:ETH-USD","personal_reduction_accepted":true,"side":"short","stop_mode":"separate","venue":"mock-dex"},{"account_scope":"dedicated","instrument":"perp","margin_budget_usdc":"200","market":"ETHUSDT","max_order_notional_usdc":"150","notional_budget_usdc":"600","oracle_feed_id":"test:ETH-USD","personal_reduction_accepted":false,"side":"long","stop_mode":"attached","venue":"mock-cex-a"}],"leverage":3,"limit_class":"small","one_leg_wait_s":30,"price_tolerance_bps":{"entry":30,"exit":100},"reentry_max":0,"stop":{"limit_tolerance_bps":100,"price_bps":300,"run_loss_limit_usdc":"39.95"},"window":{"entry_expires_s":1797120000,"entry_start_s":1796515200,"exit_expires_s":1797206400}},"previous_serial":1,"run_id":"run_0123456789abcdefTEST","serial":2,"version":1}',
    sha256: "d2e1e519e7c4f38cf2a34d1ec6ffa9af7e86a2aff1a2908c83045eff3c4f600d",
  },
];

/**
 * 실제 CEX 두 다리(real 모드): Bybit 롱 + MEXC 숏, 작은 한도(따로 보내는 손절). MEXC 다리는 전용 계정만 열린다(사용자 결정 2026-12-14)
 */
export function cexRealParams(scopes: { bybit: "shared" | "dedicated"; mexc: "shared" | "dedicated" } = { bybit: "shared", mexc: "dedicated" }): ArbRunParamsInput {
  const feed = PYTH_FEEDS.BTC;
  const leg = (venue: "bybit" | "mexc", market: string, side: "long" | "short", scope: "shared" | "dedicated") => ({
    venue,
    market,
    instrument: "perp" as const,
    side,
    oracle_feed_id: feed,
    margin_budget_usdc: "200",
    notional_budget_usdc: "600",
    max_order_notional_usdc: "150",
    stop_mode: "separate" as const,
    account_scope: scope,
    personal_reduction_accepted: scope === "shared",
  });
  return {
    legs: [leg("bybit", "BTCUSDT", "long", scopes.bybit), leg("mexc", "BTC_USDT", "short", scopes.mexc)],
    leverage: 3,
    price_tolerance_bps: { entry: 30, exit: 100 },
    stop: { price_bps: 300, limit_tolerance_bps: 100, run_loss_limit_usdc: "40" },
    window: { entry_start_s: T0, entry_expires_s: T0 + DAY, exit_expires_s: T0 + 2 * DAY },
    one_leg_wait_s: 30,
    limit_class: "small",
  };
}
