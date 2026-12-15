import { test } from "node:test";
import assert from "node:assert/strict";
import { ArbRunParams, arbParamsPhase, checkArbParams, checkEntryRound, checkEntryWindow, cancelDeadlineS, maxEntryRounds, requiredLimitClass, marginCapMicro, notionalCapMicro, type ArbRunParamsInput } from "../src/arb-params.js";
import { ARB_POLICY, ARB_VENUE_CAPABILITIES, ARB_VENUES, looserPolicyKeys, resolveStopMode, type ArbMode } from "../src/arb-policy.js";
import { microToUsdc, mulBpsCeil, mulBpsFloor, usdcToMicro, CanonicalDecimal } from "../src/arb-decimal.js";
import { DAY, T0, cexRealParams, normalParams, smallParams } from "./arb-fixtures.js";

const codes = (input: ArbRunParamsInput, mode: ArbMode = "test") => {
  const r = checkArbParams(ArbRunParams.parse(input), { mode });
  return r.ok ? ["ok"] : [...new Set(r.reasons.map((x) => x.code))];
};
const leg0 = (over: Record<string, unknown>): ArbRunParamsInput => {
  const p = normalParams();
  return { ...p, legs: [{ ...p.legs[0], ...over }, p.legs[1]] as ArbRunParamsInput["legs"] };
};

test("policy values match the confirmed table (common decision B, 2026-12-05)", () => {
  assert.equal(ARB_POLICY.marginBudgetUsdcPerLeg, "1000");
  assert.equal(microToUsdc(marginCapMicro("small")), "200", "small limit = 20% of normal");
  assert.equal(ARB_POLICY.maxLeverage, 3);
  assert.equal(ARB_POLICY.maxOrderBpsOfNotional, 2500);
  assert.equal(ARB_POLICY.maxEntryWindowSec, 7 * DAY);
  assert.equal(ARB_POLICY.maxExitGraceSec, DAY);
  assert.equal(ARB_POLICY.cancelGraceSec, DAY);
  assert.equal(ARB_POLICY.maxEntryPriceToleranceBps, 30);
  assert.equal(ARB_POLICY.maxExitPriceToleranceBps, 100);
  assert.equal(ARB_POLICY.oracleMaxAgeSec, 30);
  assert.equal(ARB_POLICY.oracleMaxConfidenceBps, 50);
  assert.equal(ARB_POLICY.secondsMoveBps, 100);
  assert.equal(ARB_POLICY.orderSignatureValiditySec, 5);
  assert.equal(ARB_POLICY.maxStopPriceBps, 300);
  assert.equal(ARB_POLICY.maxStopLimitToleranceBps, 100);
  assert.equal(ARB_POLICY.stopTriggerMinDistanceBps, 100);
  assert.equal(ARB_POLICY.runLossLimitBpsOfMargins, 1000);
  assert.ok(!("receiptIntervalSec" in ARB_POLICY), "receipts come with each entry signature, no periodic interval (user decision 2026-12-06)");
  assert.equal(ARB_POLICY.maxOneLegWaitSec, 30);
  assert.equal(ARB_POLICY.maxReentries, 0);
  assert.equal(ARB_POLICY.maxActiveRuns, 1);
  assert.equal(ARB_POLICY.clockSkewSec, 60, "user decision 2026-12-06");
  assert.ok(ARB_POLICY.orderSignatureValiditySec < ARB_POLICY.maxOneLegWaitSec, "entry signature validity must be shorter than the one-leg wait cap");
});

test("policy and capability table are frozen at runtime", () => {
  assert.ok(Object.isFrozen(ARB_POLICY));
  assert.ok(Object.isFrozen(ARB_VENUE_CAPABILITIES["mock-cex-a"].openIn));
  assert.throws(() => {
    (ARB_POLICY as { maxLeverage: number }).maxLeverage = 125;
  });
});

test("capability table: unconfirmed real venues are closed defaults (unknown, open nowhere); mock venues open only in test mode", () => {
  for (const v of ["pacifica", "phoenix"] as const) {
    const c = ARB_VENUE_CAPABILITIES[v];
    assert.deepEqual(c.openIn, [], v);
    assert.equal(c.attachedStop, "unknown", v);
    assert.equal(c.separateStop, "unknown", v);
    assert.equal(c.signatureValiditySec, "unknown", v);
    assert.equal(c.takerFeeBps, "unknown", v);
    assert.equal(resolveStopMode(v), null, v);
  }
  for (const v of ARB_VENUES) {
    if (ARB_VENUE_CAPABILITIES[v].kind === "mock") assert.deepEqual(ARB_VENUE_CAPABILITIES[v].openIn, ["test"], v);
  }
  assert.equal(resolveStopMode("mock-cex-a"), "attached");
  assert.equal(resolveStopMode("mock-dex"), "separate");
  // 실제 CEX(docs/cex-live-contract.md): 실제 모드에서만, 테스트넷 칸은 테스트 모드에서만. 공유 계정이라 따로 보내는 손절
  for (const v of ["mexc", "bybit"] as const) {
    assert.deepEqual(ARB_VENUE_CAPABILITIES[v].openIn, ["real"], v);
    assert.equal(resolveStopMode(v), "separate", v);
  }
  assert.deepEqual(ARB_VENUE_CAPABILITIES["bybit-testnet"].openIn, ["test"]);
});

test("valid params at every policy cap pass", () => {
  assert.deepEqual(codes(normalParams()), ["ok"]);
  assert.deepEqual(codes(smallParams()), ["ok"]);
});

test("stop is required: params without stop (or without any stop field) do not parse", () => {
  const { stop: _omit, ...noStop } = normalParams();
  assert.equal(ArbRunParams.safeParse(noStop).success, false);
  const p = normalParams();
  assert.equal(ArbRunParams.safeParse({ ...p, stop: { price_bps: 300, limit_tolerance_bps: 100 } }).success, false);
  const { window: _w, ...noWindow } = normalParams();
  assert.equal(ArbRunParams.safeParse(noWindow).success, false, "expiry is required");
});

test("entry rounds: several entries before any exit are one round; an entry after an exit is a new round, refused at reentry_max 0", () => {
  const p = { reentry_max: 0 };
  assert.equal(maxEntryRounds(p), 1);
  assert.deepEqual(checkEntryRound(p, 0, false), { ok: true, round: 1 });
  assert.deepEqual(checkEntryRound(p, 1, false), { ok: true, round: 1 }); // 같은 국면의 다음 진입 주문
  const r = checkEntryRound(p, 1, true);
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.code, "reentry_not_allowed");
  // 정책 상한(maxReentries 0)보다 큰 reentry_max도 정책 상한으로 자른다(위임장 검사가 먼저 막지만 enclave 쪽도 넘지 않게)
  assert.equal(maxEntryRounds({ reentry_max: 3 }), 1);
  assert.equal(checkEntryRound({ reentry_max: 3 }, 1, true).ok, false);
});

test("entry window: defaults to the policy cap (300s), larger values are rejected, entries only within the window from the first entry", () => {
  const p = ArbRunParams.parse(normalParams());
  assert.equal(p.entry_window_s, ARB_POLICY.maxEntryRoundWindowSec);
  assert.equal(ARB_POLICY.maxEntryRoundWindowSec, 300);
  assert.deepEqual(codes({ ...normalParams(), entry_window_s: 301 }), ["over_entry_round_window"]);
  assert.deepEqual(codes({ ...normalParams(), entry_window_s: 300 }), ["ok"]);
  assert.deepEqual(checkEntryWindow(p, null, T0), { ok: true }); // 첫 진입
  assert.deepEqual(checkEntryWindow(p, T0, T0 + 299), { ok: true });
  const closed = checkEntryWindow(p, T0, T0 + 300);
  assert.equal(!closed.ok && closed.code, "entry_window_closed");
  // 더 짧은 기간은 그대로 쓴다
  assert.equal(checkEntryWindow({ entry_window_s: 60 }, T0, T0 + 60).ok, false);
});

test("reentry defaults to 0 (off); any reentry is rejected by policy", () => {
  assert.equal(ArbRunParams.parse(normalParams()).reentry_max, 0);
  assert.deepEqual(codes({ ...normalParams(), reentry_max: 1 }), ["reentry_not_allowed"]);
});

test("schema: unknown keys, non-canonical decimals, fractional leverage, two legs only", () => {
  assert.equal(ArbRunParams.safeParse({ ...normalParams(), extra: 1 }).success, false);
  assert.equal(ArbRunParams.safeParse(leg0({ margin_budget_usdc: "1000.0" })).success, false, "trailing zero");
  assert.equal(ArbRunParams.safeParse(leg0({ margin_budget_usdc: "01000" })).success, false, "leading zero");
  assert.equal(ArbRunParams.safeParse(leg0({ margin_budget_usdc: "1e3" })).success, false);
  assert.equal(ArbRunParams.safeParse(leg0({ margin_budget_usdc: "0" })).success, false, "must be > 0");
  assert.equal(ArbRunParams.safeParse(leg0({ margin_budget_usdc: "0.0000001" })).success, false, "USDC has 6 decimals");
  assert.equal(ArbRunParams.safeParse({ ...normalParams(), leverage: 2.5 }).success, false);
  const p = normalParams();
  assert.equal(ArbRunParams.safeParse({ ...p, legs: [p.legs[0]] }).success, false);
  assert.equal(ArbRunParams.safeParse({ ...p, legs: [p.legs[0], p.legs[1], p.legs[1]] }).success, false);
  assert.equal(ArbRunParams.safeParse(leg0({ oracle_feed_id: "" })).success, false, "oracle feed is required");
});

test("mode: mock venues are refused in real mode; unconfirmed real venues are refused everywhere", () => {
  assert.ok(codes(normalParams(), "real").includes("venue_closed"));
  // 실제 CEX 칸은 테스트 모드에서 닫혀 있다
  assert.ok(codes(leg0({ venue: "mexc" })).includes("venue_closed"));
  const r = codes(leg0({ venue: "pacifica" }));
  assert.ok(r.includes("venue_closed"));
  assert.ok(r.includes("no_stop_mechanism"));
  assert.ok(r.includes("instrument_not_supported"));
  assert.ok(r.includes("signature_validity_unsupported"));
  assert.ok(r.includes("isolated_margin_unsupported"), "perp legs need confirmed isolated margin");
});

test("signing phase: entry → exit only → cancel only → closed", () => {
  const p = ArbRunParams.parse(normalParams());
  assert.equal(arbParamsPhase(p, T0 - 1), "not_started");
  assert.equal(arbParamsPhase(p, T0), "entry");
  assert.equal(arbParamsPhase(p, T0 + 7 * DAY), "exit_only");
  assert.equal(arbParamsPhase(p, T0 + 8 * DAY), "cancel_only");
  assert.equal(arbParamsPhase(p, T0 + 9 * DAY - 1), "cancel_only");
  assert.equal(arbParamsPhase(p, T0 + 9 * DAY), "closed");
  assert.equal(arbParamsPhase(p, Number.NaN), "closed");
});

test("stop mode is a confirmation value: it must match the capability table", () => {
  assert.deepEqual(codes(leg0({ stop_mode: "separate" })), ["stop_mode_mismatch"]);
});

test("small limit: one separate-stop leg puts both legs under 20% of the normal cap", () => {
  assert.equal(requiredLimitClass([{ venue: "mock-dex" }, { venue: "mock-cex-a" }]), "small");
  assert.equal(requiredLimitClass([{ venue: "mock-cex-a" }, { venue: "mock-cex-b" }]), "normal");
  assert.equal(requiredLimitClass([{ venue: "pacifica" }, { venue: "mock-cex-b" }]), null);
  // 작은 한도인데 normal이라고 적으면 거부
  assert.deepEqual(codes({ ...smallParams(), limit_class: "normal" }), ["limit_class_mismatch"]);
  // 작은 한도에서 일반 한도 금액(다른 다리)은 거부
  const s = smallParams();
  const over = { ...s, legs: [s.legs[0], { ...s.legs[1], margin_budget_usdc: "200.000001" }] } as ArbRunParamsInput;
  assert.deepEqual(codes(over), ["over_margin_budget"]);
});

test("amount caps: margin, notional ≤ margin × leverage, order ≤ 25% of notional", () => {
  assert.deepEqual(codes(leg0({ margin_budget_usdc: "1000.000001" })), ["over_margin_budget"]);
  assert.deepEqual(codes(leg0({ notional_budget_usdc: "3000.000001" })), ["over_notional_budget"]);
  // 증거금을 줄이면 실행 손실 상한(증거금 합의 10%)도 줄어든다: (999 + 1000) × 10% = 199.9
  const lowerLoss = (p: ArbRunParamsInput): ArbRunParamsInput => ({ ...p, stop: { ...p.stop, run_loss_limit_usdc: "199.9" } });
  assert.deepEqual(codes(lowerLoss(leg0({ margin_budget_usdc: "999", notional_budget_usdc: "2997", max_order_notional_usdc: "749.25" }))), ["ok"]);
  assert.deepEqual(codes(lowerLoss(leg0({ margin_budget_usdc: "999" }))), ["over_notional_budget"]);
  assert.deepEqual(codes(leg0({ margin_budget_usdc: "999", notional_budget_usdc: "2997", max_order_notional_usdc: "749.25" })), ["over_run_loss_limit"]);
  assert.deepEqual(codes(leg0({ max_order_notional_usdc: "750.000001" })), ["over_order_size"]);
  assert.deepEqual(codes({ ...normalParams(), leverage: 4 }), ["over_leverage"]);
});

test("price tolerance and stop bounds", () => {
  assert.deepEqual(codes({ ...normalParams(), price_tolerance_bps: { entry: 31, exit: 100 } }), ["over_price_tolerance"]);
  assert.deepEqual(codes({ ...normalParams(), price_tolerance_bps: { entry: 30, exit: 101 } }), ["over_price_tolerance"]);
  const stop = (o: object) => ({ ...normalParams(), stop: { price_bps: 300, limit_tolerance_bps: 100, run_loss_limit_usdc: "200", ...o } });
  assert.deepEqual(codes(stop({ price_bps: 301 })), ["stop_out_of_range"]);
  assert.deepEqual(codes(stop({ price_bps: 99 })), ["stop_out_of_range"], "trigger closer than the minimum distance");
  assert.deepEqual(codes(stop({ price_bps: 100 })), ["ok"]);
  assert.deepEqual(codes(stop({ limit_tolerance_bps: 101 })), ["stop_limit_out_of_range"]);
  assert.deepEqual(codes(stop({ run_loss_limit_usdc: "200.000001" })), ["over_run_loss_limit"]);
});

test("window: order, 7-day entry window, exit ≤ entry + 24h; cancel deadline is exit + 24h", () => {
  const w = (o: object) => ({ ...normalParams(), window: { entry_start_s: T0, entry_expires_s: T0 + 7 * DAY, exit_expires_s: T0 + 8 * DAY, ...o } });
  assert.deepEqual(codes(w({ entry_expires_s: T0 + 7 * DAY + 1, exit_expires_s: T0 + 8 * DAY })), ["over_entry_window"]);
  assert.deepEqual(codes(w({ exit_expires_s: T0 + 8 * DAY + 1 })), ["over_exit_grace"]);
  assert.deepEqual(codes(w({ exit_expires_s: T0 + 7 * DAY })), ["window_invalid"], "exit must be after entry expiry");
  assert.deepEqual(codes(w({ entry_start_s: T0 + 7 * DAY })), ["window_invalid"]);
  assert.equal(cancelDeadlineS(ArbRunParams.parse(normalParams())), T0 + 9 * DAY);
});

test("legs must hedge (one long, one short), differ, and spot cannot be short", () => {
  assert.deepEqual(codes(leg0({ side: "short" })), ["legs_not_hedged"]);
  assert.deepEqual(codes(leg0({ oracle_feed_id: "test:ETH-USD" })), ["legs_not_hedged"], "different assets do not hedge");
  assert.deepEqual(codes(leg0({ venue: "mock-cex-b" })), ["duplicate_leg"]);
  assert.ok(codes(leg0({ instrument: "spot" })).includes("instrument_not_supported"), "mock venues list perp only");
  const p = normalParams();
  const spotShort = { ...p, legs: [{ ...p.legs[1], instrument: "spot" }, { ...p.legs[0], venue: "mock-cex-b" }] } as ArbRunParamsInput;
  assert.ok(codes(spotShort).includes("spot_short"));
});

test("one-leg wait: ≤ 30s and longer than the 5s entry signature validity", () => {
  assert.deepEqual(codes({ ...normalParams(), one_leg_wait_s: 31 }), ["one_leg_wait_out_of_range"]);
  assert.deepEqual(codes({ ...normalParams(), one_leg_wait_s: 5 }), ["one_leg_wait_out_of_range"]);
  assert.deepEqual(codes({ ...normalParams(), one_leg_wait_s: 6 }), ["ok"]);
});

test("a stricter built-in policy (enclave) is honored over the default", () => {
  const p = ArbRunParams.parse(normalParams());
  const r = checkArbParams(p, { mode: "test", policy: { ...ARB_POLICY, maxLeverage: 2 } });
  assert.ok(!r.ok && r.reasons.some((x) => x.code === "over_leverage"));
});

test("a looser policy (or a malformed one) is refused instead of being used", () => {
  const p = ArbRunParams.parse(normalParams());
  const looser: [string, object][] = [
    ["maxLeverage", { maxLeverage: 125 }],
    ["marginBudgetUsdcPerLeg", { marginBudgetUsdcPerLeg: "1000000" }],
    ["marginBudgetUsdcPerLeg", { marginBudgetUsdcPerLeg: "1000.5" }],
    ["smallLimitBps", { smallLimitBps: 20_000 }],
    ["secondsMoveBps", { secondsMoveBps: 0 }],
    ["stopTriggerMinDistanceBps", { stopTriggerMinDistanceBps: 1 }],
    ["orderSignatureValiditySec", { orderSignatureValiditySec: 60 }],
    ["maxReentries", { maxReentries: 1 }],
    ["maxLeverage", { maxLeverage: Number.NaN }],
  ];
  for (const [key, over] of looser) {
    assert.deepEqual(looserPolicyKeys({ ...ARB_POLICY, ...over }), [key], key);
    const r = checkArbParams(p, { mode: "test", policy: { ...ARB_POLICY, ...over } });
    assert.ok(!r.ok && r.reasons.length === 1 && r.reasons[0]!.code === "policy_looser_than_confirmed", key);
  }
  assert.deepEqual(looserPolicyKeys(ARB_POLICY), []);
});

test("shared account legs need the user's acceptance of personal position reduction", () => {
  // 따로 보내는 손절 다리(mock-dex)에서 본다. 붙인 손절 다리의 공유 계정은 아래 테스트에서 거부된다
  const s = smallParams();
  const dexLeg = (o: object) => ({ ...s, legs: [{ ...s.legs[0], ...o }, s.legs[1]] }) as ArbRunParamsInput;
  assert.deepEqual(codes(dexLeg({ account_scope: "shared", personal_reduction_accepted: false })), ["personal_reduction_not_accepted"]);
  assert.deepEqual(codes(dexLeg({ account_scope: "shared", personal_reduction_accepted: true })), ["ok"]);
  const { personal_reduction_accepted: _x, ...noField } = normalParams().legs[0];
  assert.equal(ArbRunParams.safeParse(leg0({ ...noField, personal_reduction_accepted: undefined })).success, false, "the field is required");
});

test("decision C: a shared-account leg cannot use a stop attached to the entry (only separate stops)", () => {
  assert.deepEqual(codes(leg0({ account_scope: "shared", personal_reduction_accepted: true })), ["shared_attached_stop"]);
  // 기능표가 붙인 손절이면 확인용 값을 separate로 적어도 거부(불일치 + 조합 거부)
  assert.deepEqual(codes(leg0({ account_scope: "shared", personal_reduction_accepted: true, stop_mode: "separate" })), ["stop_mode_mismatch", "shared_attached_stop"]);
  // 전용 계정의 붙인 손절은 그대로 된다
  assert.deepEqual(codes(normalParams()), ["ok"]);
});

test("decision D4: venues without confirmed replay protection are not opened", () => {
  for (const v of ARB_VENUES) {
    const c = ARB_VENUE_CAPABILITIES[v];
    if (c.kind === "mock" || c.kind === "cex") assert.equal(c.replayProtection, true, v);
    else assert.equal(c.replayProtection, "unknown", v);
  }
  assert.ok(codes(leg0({ venue: "pacifica" })).includes("replay_protection_unconfirmed"));
});

test("notional cap: perp = margin × leverage (capped by policy), spot = margin (no leverage)", () => {
  assert.equal(notionalCapMicro({ instrument: "perp", margin_budget_usdc: "1000" }, 3), 3_000_000_000n);
  assert.equal(notionalCapMicro({ instrument: "perp", margin_budget_usdc: "1000" }, 10), 3_000_000_000n);
  assert.equal(notionalCapMicro({ instrument: "spot", margin_budget_usdc: "1000" }, 3), 1_000_000_000n);
});

test("decimal helpers are exact and round in the safe direction", () => {
  assert.equal(usdcToMicro("12.5"), 12_500_000n);
  assert.equal(microToUsdc(12_500_000n), "12.5");
  assert.equal(microToUsdc(0n), "0");
  assert.equal(microToUsdc(1n), "0.000001");
  assert.equal(mulBpsCeil(1n, 1), 1n);
  assert.equal(mulBpsFloor(1n, 1), 0n);
  assert.equal(mulBpsCeil(3_000_000_000n, 130), 39_000_000n);
  assert.throws(() => usdcToMicro("1.10"));
  assert.ok(CanonicalDecimal.safeParse("0.0125").success);
  assert.ok(!CanonicalDecimal.safeParse("0.0").success);
  assert.ok(!CanonicalDecimal.safeParse("-1").success);
});

test("mexc legs must use a dedicated account (dedicated_account_required); bybit may be shared or dedicated (user decision 2026-12-14)", () => {
  // 주문 ID 없는 손절 거래소는 기능표에 표시한다: MEXC만
  assert.deepEqual(ARB_VENUES.filter((v) => ARB_VENUE_CAPABILITIES[v].stopsWithoutClientId === true), ["mexc"]);
  assert.deepEqual(codes(cexRealParams({ bybit: "shared", mexc: "dedicated" }), "real"), ["ok"]);
  assert.deepEqual(codes(cexRealParams({ bybit: "dedicated", mexc: "dedicated" }), "real"), ["ok"]);
  // 공유 MEXC 다리는 개인 포지션 감소를 수락해도 열지 않는다
  assert.deepEqual(codes(cexRealParams({ bybit: "shared", mexc: "shared" }), "real"), ["dedicated_account_required"]);
  assert.deepEqual(codes(cexRealParams({ bybit: "dedicated", mexc: "shared" }), "real"), ["dedicated_account_required"]);
  const r = checkArbParams(ArbRunParams.parse(cexRealParams({ bybit: "shared", mexc: "shared" })), { mode: "real" });
  assert.ok(!r.ok && r.reasons.length === 1 && r.reasons[0]!.detail === "leg1 mexc: shared");
  // 테스트 모드에서는 MEXC가 열리지 않는다(venue_closed가 먼저), 공유면 같은 거부가 함께 보인다
  assert.deepEqual(codes(cexRealParams({ bybit: "shared", mexc: "shared" }), "test"), ["venue_closed", "dedicated_account_required"]);
});
