import { test } from "node:test";
import assert from "node:assert/strict";
import { computeArbWorstCase } from "../src/arb-loss.js";
import { ArbRunParams } from "../src/arb-params.js";
import { usdcToMicro } from "../src/arb-decimal.js";
import { cexRealParams, normalParams, smallParams } from "./arb-fixtures.js";

const worst = (input: Parameters<typeof ArbRunParams.parse>[0]) => {
  const r = computeArbWorstCase(ArbRunParams.parse(input), "test");
  if (!r.ok) throw new Error(`${r.reason}: ${r.detail}`);
  return r.value;
};

test("worst case at the normal caps (N=3000, M=1000, fee 10bp each way)", () => {
  const w = worst(normalParams());
  for (const leg of w.legs) {
    // 왕복 수수료 = 3000 × 0.2% = 6
    assert.equal(leg.bad_fill_usdc, "45", "3000 × (0.3% + 1.0%) + 6");
    assert.equal(leg.stop_fill_usdc, "126", "3000 × (3% + 1%) + 6");
    assert.equal(leg.one_leg_expected_usdc, "66", "3000 × (1.0% + 1.0%) + 6, not enforced");
    assert.equal(leg.abandoned_usdc, "3006", "full notional 3000 + 6 (margin is not an enforced cap)");
    assert.equal(leg.worst_usdc, "3006");
    assert.equal(leg.personal_reduction_notional_usdc, null, "dedicated account");
    assert.equal(leg.stop_may_be_missing, false);
    assert.equal(leg.stop_mode, "attached");
  }
  assert.equal(w.worst_total_usdc, "6012");
  assert.equal(w.personal_reduction_total_notional_usdc, null);
  assert.equal(w.personal_reduction_worst_total_notional_usdc, null);
  for (const leg of w.legs) assert.equal(leg.personal_reduction_worst_notional_usdc, null);
  assert.equal(w.run_loss_limit_usdc, "200");
  assert.deepEqual(w.not_enforced, ["one_leg_cleanup", "run_loss_limit"]);
});

test("worst case with a separate-stop leg on a shared account (small limit, fractional amounts, rounded up)", () => {
  const w = worst(smallParams());
  const [a, b] = w.legs;
  // N=598.5: 수수료 1.197
  assert.equal(a.bad_fill_usdc, "8.9775");
  assert.equal(a.stop_fill_usdc, "25.137");
  assert.equal(a.one_leg_expected_usdc, "13.167");
  assert.equal(a.abandoned_usdc, "599.697", "shared leg: full notional 598.5 + 1.197");
  assert.equal(a.personal_reduction_notional_usdc, "598.5");
  assert.equal(a.stop_may_be_missing, true);
  assert.equal(a.stop_mode, "separate");
  assert.equal(b.abandoned_usdc, "601.2");
  assert.equal(b.personal_reduction_notional_usdc, null);
  assert.equal(w.worst_total_usdc, "1200.897");
  assert.equal(w.personal_reduction_total_notional_usdc, "598.5", "shown next to the worst case, not added to it");
  // 이슈 #81: BAS가 탈출 뒤 축소 손절을 내지 않으면 탈출과 줄지 않은 손절이 함께 줄여 최대 2배(금고 최악 감소량, 강제 아님)
  assert.equal(a.personal_reduction_worst_notional_usdc, "1197");
  assert.equal(b.personal_reduction_worst_notional_usdc, null);
  assert.equal(w.personal_reduction_worst_total_notional_usdc, "1197");
  assert.deepEqual(w.not_enforced, ["one_leg_cleanup", "run_loss_limit", "shared_exit_stop_shrink"]);
});

test("worst covers a bad entry followed by a filled stop (fees counted once)", () => {
  // 일반 한도 다리: 수수료 6. 합산 45 + 126 − 6 = 165 < 방치 3006 → worst는 방치 손실
  const n = worst(normalParams()).legs[0];
  assert.ok(usdcToMicro(n.worst_usdc) >= usdcToMicro(n.bad_fill_usdc) + usdcToMicro(n.stop_fill_usdc) - usdcToMicro("6"));
  assert.equal(n.worst_usdc, n.abandoned_usdc);
  for (const leg of worst(smallParams()).legs) {
    assert.ok(usdcToMicro(leg.worst_usdc) >= usdcToMicro(leg.abandoned_usdc));
  }
});

/** 다리 0을 명목 0.000004 USDC로 줄인 params(1회 주문 25% = 0.000001이 되도록 4 마이크로) */
function tinyParams() {
  const p = normalParams();
  return {
    ...p,
    stop: { ...p.stop, run_loss_limit_usdc: "100" },
    legs: [{ ...p.legs[0], margin_budget_usdc: "0.000002", notional_budget_usdc: "0.000004", max_order_notional_usdc: "0.000001" }, p.legs[1]],
  } as typeof p;
}

test("sub-micro results round up, never down", () => {
  const w = worst(tinyParams());
  // 0.000004 × 0.2% 수수료는 0이 아니라 0.000001로, 0.000004 × 1.3%도 0.000001로 올린다
  assert.equal(w.legs[0].bad_fill_usdc, "0.000002");
  assert.equal(w.legs[0].stop_fill_usdc, "0.000002");
  assert.equal(w.legs[0].abandoned_usdc, "0.000005");
  assert.equal(w.legs[0].worst_usdc, "0.000005");
});

test("params that cannot be approved produce no number (vault must not approve)", () => {
  const p = normalParams();
  const mexc = ArbRunParams.parse({ ...p, legs: [{ ...p.legs[0], venue: "mexc" }, p.legs[1]] });
  const r = computeArbWorstCase(mexc, "test");
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.reason, "params_rejected");
  // 개인 포지션 감소를 수락하지 않은 shared 다리
  const unaccepted = ArbRunParams.parse({ ...p, legs: [{ ...p.legs[0], account_scope: "shared", personal_reduction_accepted: false }, p.legs[1]] });
  const r2 = computeArbWorstCase(unaccepted, "test");
  assert.ok(!r2.ok && r2.reason === "params_rejected" && r2.detail.includes("personal_reduction_not_accepted"));
  // 가상 거래소는 real 모드에서 열리지 않는다
  assert.equal(computeArbWorstCase(ArbRunParams.parse(p), "real").ok, false);
});

test("dedicated legs: no personal reduction, but the run may close the whole position; a mexc dedicated leg may also cancel every trigger order of its market", () => {
  const real = (p: Parameters<typeof ArbRunParams.parse>[0]) => {
    const r = computeArbWorstCase(ArbRunParams.parse(p), "real");
    if (!r.ok) throw new Error(`${r.reason}: ${r.detail}`);
    return r.value;
  };
  const w = real(cexRealParams({ bybit: "shared", mexc: "dedicated" }));
  const [bybit, mexc] = w.legs;
  assert.equal(bybit.personal_reduction_notional_usdc, "600");
  assert.equal(bybit.personal_reduction_worst_notional_usdc, "1200");
  assert.equal(bybit.closes_whole_position, false);
  assert.equal(bybit.cancels_all_trigger_orders, false);
  assert.equal(mexc.personal_reduction_notional_usdc, null, "dedicated: no personal position to reduce");
  assert.equal(mexc.personal_reduction_worst_notional_usdc, null);
  assert.equal(mexc.closes_whole_position, true);
  assert.equal(mexc.cancels_all_trigger_orders, true, "mexc stops carry no client id: cancelled market-wide");
  assert.equal(w.personal_reduction_total_notional_usdc, "600");
  assert.deepEqual(w.not_enforced, ["one_leg_cleanup", "run_loss_limit", "shared_exit_stop_shrink"]);
  // Bybit도 전용이면 개인 포지션 감소가 없고, 손절은 ID로 취소하므로 트리거 주문 전체 취소는 없다
  const both = real(cexRealParams({ bybit: "dedicated", mexc: "dedicated" }));
  assert.deepEqual(both.legs.map((l) => [l.venue, l.closes_whole_position, l.cancels_all_trigger_orders]), [["bybit", true, false], ["mexc", true, true]]);
  assert.equal(both.personal_reduction_total_notional_usdc, null);
  assert.deepEqual(both.not_enforced, ["one_leg_cleanup", "run_loss_limit"]);
  // 공유 MEXC 다리는 숫자를 만들지 않는다(승인하지 않음)
  const shared = computeArbWorstCase(ArbRunParams.parse(cexRealParams({ bybit: "shared", mexc: "shared" })), "real");
  assert.ok(!shared.ok && shared.reason === "params_rejected" && shared.detail.includes("dedicated_account_required"));
  // 가상 거래소 전용 다리도 포지션 전체 고지는 같고, 트리거 주문 전체 취소는 없다
  assert.deepEqual(worst(normalParams()).legs.map((l) => [l.closes_whole_position, l.cancels_all_trigger_orders]), [[true, false], [true, false]]);
});
