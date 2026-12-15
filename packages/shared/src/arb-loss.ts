import { microToUsdc, mulBpsCeil, usdcToMicro } from "./arb-decimal.js";
import { checkArbParams, type ArbRunParams } from "./arb-params.js";
import { ARB_POLICY, ARB_VENUE_CAPABILITIES, resolveStopMode, type ArbMode, type StopMode } from "./arb-policy.js";

/**
 * 승인 화면의 최악 손실(design-arb-cex "가격 범위 검사"의 승인 화면 최악 손실, design-arb-solana S18).
 * 금고 승인 화면과 서버 안내가 이 함수 하나로 같은 숫자를 쓴다. 금고는 서버가 보낸 숫자를 쓰지 않고 params로 직접 계산한다.
 *
 * 강제되는 값(예산·허용 폭·손절 폭·손절 지정가 폭·격리 증거금)으로 계산한 것과,
 * BAS 판단에 기대는 것(한쪽 다리 정리, 실행 손실 상한)을 나눠 돌려준다(뒤쪽은 "예상, 강제 아님").
 * 모든 금액은 마이크로 USDC에서 올림으로 계산한다(작게 보이지 않게).
 *
 * 다리별 항목(N = 명목 예산, M = 증거금 예산, f = 왕복 테이커 수수료 = N × 수수료율 × 2)
 * - bad_fill: N × (진입 허용 폭 + 몇 초 가격 변동) + f
 * - stop_fill: N × (손절 폭 + 손절 지정가 허용 폭) + f
 * - one_leg_expected(강제 아님): BAS가 대기 상한 뒤 정리할 때 N × (몇 초 가격 변동 + 탈출 허용 폭) + f.
 *   대기 상한(30초) 동안의 변동은 정책 값 "몇 초 가격 변동"으로 계산한다.
 * - abandoned: 한쪽 다리만 방치되고 손절도 체결되지 않은 경우. N + f(명목 전액의 가격 변동).
 *   이 상한은 선물 다리가 격리 마진일 때만 성립한다(checkArbParams가 격리 마진 미확인 선물 다리를 거부한다).
 *   격리여도 증거금 예산 M은 enclave가 주문마다 강제하는 값이 아니고(실제 주문 레버리지가 낮으면 묶이는 담보가
 *   N까지 커진다), 계정 담보가 M 이하라는 보장도 없으므로 M으로 줄여 보이지 않는다.
 * - personal_reduction_notional: 전용 계정이 아니면 실행 밖(개인) 포지션·잔고가 줄 수 있는 명목 최대치 = N(고지 대상).
 *   BAS가 정상일 때의 값이다(공유 다리 탈출 쌍의 축소 손절을 체결 확인 뒤 낸다. 같은 ID 교체 수량은 처음 수량 − 청산 쌍 누적이라
 *   탈출 뒤 트리거를 조여 교체해도 늘지 않는다, 사용자 결정 2026-12-06).
 * - personal_reduction_worst_notional: 공유 계정 다리에서 체결된 탈출 뒤 손절이 줄지 않은 채 남으면, 탈출(최대 N)과
 *   그 손절(최대 N)이 함께 개인 포지션을 줄여 최대 2N이 된다(이슈 #81, design-arb-cex 사용자 결정 2026-12-06 (5), 강제 아님).
 *   BAS가 털려 축소 손절을 내지 않을 때다(CLAUDE.md 규칙 1 예외 1 문구 그대로). 금고 최악 감소량은 이 값이다. 전용 계정이면 null.
 * - closes_whole_position·cancels_all_trigger_orders: 전용 계정 다리의 고지(사용자 결정 2026-12-14). 개인 포지션 감소는 없지만 실행이 그 계정의
 *   이 마켓 포지션 전체를 닫을 수 있고, 주문 ID 없는 손절 거래소(MEXC)면 그 마켓의 트리거 주문을 모두 취소할 수 있다. 금액이 아니라 표시 항목이다.
 * - worst: max(bad_fill + stop_fill − f, abandoned) — 나쁜 진입 뒤 손절이 체결되는 합산 경우를 포함한다
 *   (수수료는 왕복 한 번만 센다). bad_fill, stop_fill 각각은 이 값 이하다.
 *
 * 정책 값은 인자로 받지 않는다(호출자가 값을 낮춰 화면 숫자를 줄이지 못하게). 항상 확정값(ARB_POLICY)을 쓴다.
 */

export interface ArbLegLoss {
  venue: string;
  market: string;
  stop_mode: StopMode;
  bad_fill_usdc: string;
  stop_fill_usdc: string;
  abandoned_usdc: string;
  /** BAS 정상 시 예상, 강제 아님 */
  one_leg_expected_usdc: string;
  worst_usdc: string;
  /** 전용 계정이 아니면 개인 포지션(현물이면 원래 잔고)이 줄 수 있는 명목 최대치. 전용이면 null */
  personal_reduction_notional_usdc: string | null;
  /**
   * 금고 최악 감소량: 공유 계정 다리에서 탈출 뒤 손절이 줄지 않은 채 남을 때(털린 BAS가 축소 손절을 내지 않을 때)
   * 개인 포지션이 줄 수 있는 명목 최대치(2N, 강제 아님).
   * 전용이면 null
   */
  personal_reduction_worst_notional_usdc: string | null;
  /** 따로 보내는 손절(나): 손절이 제출되지 않았거나 취소됐을 수 있고(감시 알림만), enclave 재부팅 동안 손절 서명이 멈춘다 */
  stop_may_be_missing: boolean;
  /**
   * 전용 계정 다리(사용자 결정 2026-12-14): 개인 포지션 감소 위험은 없지만(그 계정에는 이 실행만 있다), 실행이 그 계정의 이 마켓 포지션
   * 전체를 닫을 수 있다(전용 다리 탈출 허용 = 거래소에 보이는 포지션 전체, 규칙 1 예외 1). 공유 계정이면 false
   */
  closes_whole_position: boolean;
  /**
   * 전용 계정 다리이고 손절(트리거) 주문에 주문 ID가 없는 거래소(기능표 stopsWithoutClientId, MEXC)면 true: 실행이 탈출 뒤 그 계정의
   * 이 마켓 트리거 주문을 모두 취소할 수 있다(enclave order.cancel_stops)
   */
  cancels_all_trigger_orders: boolean;
}

export interface ArbWorstCase {
  legs: [ArbLegLoss, ArbLegLoss];
  /** 두 다리 worst의 합. 승인 화면의 "최악의 경우" */
  worst_total_usdc: string;
  /**
   * 전용이 아닌 계정 다리의 개인 포지션 감소 명목 최대치 합(없으면 null). 손실과 단위가 달라 worst_total에 더하지 않고,
   * 승인 화면이 worst_total과 함께 반드시 보여 준다(사용자 결정 13-1)
   */
  personal_reduction_total_notional_usdc: string | null;
  /**
   * 금고 최악 감소량 합(공유 계정 다리의 2N 합, 없으면 null). 승인 화면이 "개인 포지션 최대 2배 감소"로 보여 준다(#75).
   * personal_reduction_total(BAS 정상)과 함께 보여 준다
   */
  personal_reduction_worst_total_notional_usdc: string | null;
  /** 실행 손실 상한(params). BAS 판단이고 강제 아님 */
  run_loss_limit_usdc: string;
  /**
   * 승인 화면에 "강제 아님"으로 표시할 항목. shared_exit_stop_shrink는 공유 계정 다리가 있을 때만:
   * 탈출 뒤 축소 손절을 내는 것은 BAS 판단이다(안 내면 최대 2배 감소, 탈출 없이 축소 손절만 내면 실행 몫이 손절 없이 남음)
   */
  not_enforced: readonly ("one_leg_cleanup" | "run_loss_limit" | "shared_exit_stop_shrink")[];
}

export type ArbWorstCaseResult =
  | { ok: true; value: ArbWorstCase }
  | { ok: false; reason: "params_rejected" | "fee_unknown" | "venue_closed"; detail: string };

const max = (...xs: bigint[]) => xs.reduce((a, b) => (a > b ? a : b));

/**
 * 최악 손실을 계산한다. 먼저 checkArbParams(확정 정책)로 검사하고, 승인할 수 없는 params에는 숫자를 만들지 않는다.
 * 수수료나 손절 방식을 기능표로 정할 수 없어도 계산하지 않는다(그 실행은 승인하지 않는다).
 */
export function computeArbWorstCase(p: ArbRunParams, mode: ArbMode): ArbWorstCaseResult {
  const policy = ARB_POLICY;
  const checked = checkArbParams(p, { mode });
  if (!checked.ok) return { ok: false, reason: "params_rejected", detail: checked.reasons.map((r) => r.code).join(", ") };
  const legs: ArbLegLoss[] = [];
  for (const leg of p.legs) {
    const cap = ARB_VENUE_CAPABILITIES[leg.venue];
    if (cap.takerFeeBps === "unknown") return { ok: false, reason: "fee_unknown", detail: leg.venue };
    // 지금 기능표에서는 수수료가 확인된 거래소가 모두 손절 방식도 확인돼 있어 이 분기에 닿지 않는다.
    // 표가 바뀌어도 손절 방식이 없는 다리의 숫자를 만들지 않게 남겨 둔다.
    const stopMode = resolveStopMode(leg.venue);
    if (stopMode === null) return { ok: false, reason: "venue_closed", detail: leg.venue };

    const n = usdcToMicro(leg.notional_budget_usdc);
    const fees = mulBpsCeil(n, cap.takerFeeBps * 2);
    const badFill = mulBpsCeil(n, p.price_tolerance_bps.entry + policy.secondsMoveBps) + fees;
    const stopFill = mulBpsCeil(n, p.stop.price_bps + p.stop.limit_tolerance_bps) + fees;
    const oneLeg = mulBpsCeil(n, policy.secondsMoveBps + p.price_tolerance_bps.exit) + fees;
    const abandoned = n + fees;
    const worst = max(badFill + stopFill - fees, abandoned);
    legs.push({
      venue: leg.venue,
      market: leg.market,
      stop_mode: stopMode,
      bad_fill_usdc: microToUsdc(badFill),
      stop_fill_usdc: microToUsdc(stopFill),
      abandoned_usdc: microToUsdc(abandoned),
      one_leg_expected_usdc: microToUsdc(oneLeg),
      worst_usdc: microToUsdc(worst),
      personal_reduction_notional_usdc: leg.account_scope === "shared" ? microToUsdc(n) : null,
      personal_reduction_worst_notional_usdc: leg.account_scope === "shared" ? microToUsdc(n * 2n) : null,
      stop_may_be_missing: stopMode === "separate",
      closes_whole_position: leg.account_scope === "dedicated",
      cancels_all_trigger_orders: leg.account_scope === "dedicated" && cap.stopsWithoutClientId === true,
    });
  }
  const [a, b] = legs as [ArbLegLoss, ArbLegLoss];
  const sum = (xs: (string | null)[]) => {
    const vals = xs.filter((x): x is string => x !== null);
    return vals.length ? microToUsdc(vals.reduce((s, x) => s + usdcToMicro(x), 0n)) : null;
  };
  const personal = sum(legs.map((l) => l.personal_reduction_notional_usdc));
  return {
    ok: true,
    value: {
      legs: [a, b],
      worst_total_usdc: microToUsdc(usdcToMicro(a.worst_usdc) + usdcToMicro(b.worst_usdc)),
      personal_reduction_total_notional_usdc: personal,
      personal_reduction_worst_total_notional_usdc: sum(legs.map((l) => l.personal_reduction_worst_notional_usdc)),
      run_loss_limit_usdc: p.stop.run_loss_limit_usdc,
      not_enforced: personal === null ? ["one_leg_cleanup", "run_loss_limit"] : ["one_leg_cleanup", "run_loss_limit", "shared_exit_stop_shrink"],
    },
  };
}
