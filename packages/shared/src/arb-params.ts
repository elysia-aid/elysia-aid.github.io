import { z } from "zod";
import { PositiveUsdc, usdcToMicro, mulBpsFloor } from "./arb-decimal.js";
import { isOracleFeedRef } from "./oracle-feed.js";
import {
  ARB_POLICY,
  ARB_VENUES,
  ARB_VENUE_CAPABILITIES,
  PHOENIX_FEE_SOL_MAX_LAMPORTS,
  isPhoenixVenue,
  looserPolicyKeys,
  resolveStopMode,
  type ArbMode,
  type ArbPolicy,
  type StopMode,
} from "./arb-policy.js";

/**
 * 조건부 실행 params(design-arb-cex D-ARB-10, 2차 개정 "enclave 검사", design-arb-solana S17·S21).
 * 금고는 이 값을 직접 보여 주고 위임장을 만든다(규칙 3). enclave는 이 값과 내장 정책 값으로 서명마다 검사한다.
 *
 * 스키마(parse)는 모양을 보고, checkArbParams는 정책 값·기능표와 대조한다. 둘 다 통과해야 승인·봉인·서명한다.
 * 빈칸은 막는 쪽으로 채운다: 손절·만료가 없으면 parse가 실패하고, 재진입은 기본 0이다.
 */

const Bps = z.number().int().min(1).max(10_000);
/** 유닉스 시각(초) */
const UnixSec = z.number().int().min(1).max(4_102_444_800); // 2100-01-01 이전
/**
 * Solana 공개키 모양(base58 32~44자). 32바이트로 풀리는지는 enclave가 봉인을 열 때 본다
 * (solana-tx.ts를 여기서 가져오면 pacifica → arb-mandate → arb-params 순환 import가 생긴다)
 */
const SolanaPubkeyShape = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "solana public key");

/**
 * Phoenix 계열 다리의 계정 값(이슈 #157). 금고가 승인 화면에 보여 주고 위임장에 고정한다.
 * - authority: 트레이더 계정 주인(메인 지갑). 위임 키가 주문을 내는 계정이 이 지갑의 계정이다
 * - trader_pda_index: Phoenix는 지금 지갑당 계정 하나(0번)만 쓴다(phoenix.ts PHOENIX_TRADER_PDA_INDEX)
 * - fee_payer: 수수료 지불자 고정 주소. 메인 지갑과는 달라야 한다. 지금 결정은 실행 키(위임 키) 자신이 낸다(사용자 결정 2026-12-08 운영 답변 2).
 *   대납 키로 나누는 방법(추후 보완)은 이 칸에 그 주소를 넣으면 된다
 * - fee_sol_sent_lamports: 계획 승인 때 메인 지갑이 실행 키로 보낸 수수료 SOL(lamports). enclave의 반환 이체 상한이다(반환 누적 ≤ 이 값).
 *   없으면 반환 이체를 서명하지 않는다. PHOENIX_FEE_SOL_MAX_LAMPORTS 이하
 */
export const ArbPhoenixAccount = z.strictObject({
  authority: SolanaPubkeyShape,
  trader_pda_index: z.literal(0),
  fee_payer: SolanaPubkeyShape,
  fee_sol_sent_lamports: z.string().regex(/^[1-9]\d{0,19}$/, "lamports").optional(),
});
export type ArbPhoenixAccount = z.infer<typeof ArbPhoenixAccount>;

export const ArbLeg = z.strictObject({
  venue: z.enum(ARB_VENUES),
  /** 거래소 마켓 기호(예: BTCUSDT, BTC-PERP) */
  market: z.string().regex(/^[A-Z0-9][A-Z0-9_\-/]{0,39}$/, "market"),
  instrument: z.enum(["perp", "spot"]),
  side: z.enum(["long", "short"]),
  /** 서명 오라클 피드 ID. 오라클 없는 종목은 열지 않는다 */
  oracle_feed_id: z
    .string()
    .regex(/^[A-Za-z0-9:._-]{1,128}$/, "oracle feed id")
    .refine(isOracleFeedRef, "oracle feed id must be pyth:<64 lowercase hex> or test:<name>"),
  /** 증거금 예산(그 다리 계정에 넣는 담보 상한), USDC */
  margin_budget_usdc: PositiveUsdc,
  /** 명목 예산(보낸 진입 주문 명목의 누적 상한, enclave가 환원 없이 차감), USDC */
  notional_budget_usdc: PositiveUsdc,
  /** 1회 진입 주문 명목 상한, USDC */
  max_order_notional_usdc: PositiveUsdc,
  /** 손절 방식. 고르는 값이 아니라 기능표와 대조하는 확인용 값(S17) */
  stop_mode: z.enum(["attached", "separate"]),
  /**
   * 이 상품 전용 계정이면 dedicated. 아니면 실행 밖(개인) 포지션 감소 고지 대상(사용자 결정 13-1, S22).
   * dedicated는 금고가 자기 근거로만 정한다. 서버가 보낸 값이나 서버 경유 공개 조회(잔고·포지션 0)는 근거로 쓰지 않는다(design-arb-solana S16).
   * 서버는 이 값을 만들거나 바꾸지 않는다(금고 승인 화면 이슈의 필수 조건).
   * - 실제 CEX 다리(기능표 kind "cex"): 사용자가 금고 키 입력 단계에서 "이 실행만 쓰는 전용 서브계정의 키"라고 직접 표시한 다리만 dedicated
   *   (사용자 결정 2026-12-14). 주문 ID 없는 손절 거래소(기능표 stopsWithoutClientId, MEXC)는 dedicated가 필수이고(dedicated_account_required),
   *   금고가 필수 체크로 받는다. Bybit은 선택(기본 shared).
   * - 그 밖의 종류: 금고가 이 상품용으로 새로 만든 하위 계정(또는 새 지갑 주소)만 dedicated이고, 그 밖은 모두 shared.
   * 전용 다리는 실행이 그 계정의 위임장 마켓 포지션 전체를 닫을 수 있고(탈출 허용 = 거래소에 보이는 포지션 전체), 주문 ID 없는 손절 거래소면
   * 그 마켓의 트리거 주문을 모두 취소할 수 있다(금고 승인 화면·최악 손실이 보여 준다, computeArbWorstCase)
   */
  account_scope: z.enum(["dedicated", "shared"]),
  /**
   * 전용이 아닌 계정(shared)에서 실행 밖 포지션·잔고가 줄 수 있다는 고지를 사용자가 금고에서 수락했는지.
   * shared인데 false이면 그 다리를 열지 않는다(규칙 12 예외, 사용자 결정 13-1·S22)
   */
  personal_reduction_accepted: z.boolean(),
  /** Phoenix 계열 다리에만 있다(checkArbParams venue_account_invalid) */
  phoenix_account: ArbPhoenixAccount.optional(),
});
export type ArbLeg = z.infer<typeof ArbLeg>;

export const ArbRunParams = z.strictObject({
  /** 첫 단계는 정확히 두 다리(롱 1, 숏 1) */
  legs: z.tuple([ArbLeg, ArbLeg]),
  /** 레버리지(배, 격리 마진) */
  leverage: z.number().int().min(1).max(125),
  /** 오라클 대비 가격 허용 폭(bp): 진입·탈출 따로 */
  price_tolerance_bps: z.strictObject({ entry: Bps, exit: Bps }),
  /** 손절(필수). 없으면 승인하지 않는다 */
  stop: z.strictObject({
    /** 손절 가격 폭: 서명 시점 오라클 대비 불리한 방향(bp) */
    price_bps: Bps,
    /** 손절 지정가 허용 폭: 트리거 대비(bp) */
    limit_tolerance_bps: Bps,
    /** 실행 손실 상한(USDC). BAS 판단이고 강제 아님 */
    run_loss_limit_usdc: PositiveUsdc,
  }),
  /**
   * 위임 기간: 진입 시작 < 진입 만료 < 탈출 최종 만료(유닉스 초).
   * 진입 시작을 늦추는 필드가 아니다: 진입 시작은 발급(승인) 시각과 같아야 한다(위임장 검사, 허용 오차 60초, 사용자 결정 2026-12-06)
   */
  window: z.strictObject({
    entry_start_s: UnixSec,
    entry_expires_s: UnixSec,
    exit_expires_s: UnixSec,
  }),
  /** 재진입 횟수. 기본 0(꺼짐) */
  reentry_max: z.number().int().min(0).max(100).default(0),
  /**
   * 진입 기간(초): 첫 진입 서명 시각부터 이 기간 안에서만 진입을 서명한다(예산을 여러 주문으로 나눠 쓰는 것도 이 안에서만).
   * 없으면 막는 쪽 기본값(정책 상한 maxEntryRoundWindowSec)을 쓴다. 금고가 위임장 범위로 보여 준다(사용자 결정 2026-12-08 2차)
   */
  entry_window_s: z.number().int().min(1).max(86400).default(ARB_POLICY.maxEntryRoundWindowSec),
  /** 한쪽 다리 대기 상한(초) */
  one_leg_wait_s: z.number().int().min(1).max(3600),
  /** 한도 구분. 확인용 값: 한쪽 다리라도 separate면 small(두 다리 모두) */
  limit_class: z.enum(["normal", "small"]),
});
export type ArbRunParams = z.infer<typeof ArbRunParams>;
/** parse 전 입력(재진입 기본값 생략 가능) */
export type ArbRunParamsInput = z.input<typeof ArbRunParams>;

export type ArbFailure =
  | "policy_looser_than_confirmed"
  | "personal_reduction_not_accepted"
  | "isolated_margin_unsupported"
  | "venue_closed"
  | "no_stop_mechanism"
  | "stop_mode_mismatch"
  | "shared_attached_stop"
  | "replay_protection_unconfirmed"
  | "instrument_not_supported"
  | "signature_validity_unsupported"
  | "legs_not_hedged"
  | "duplicate_leg"
  | "spot_short"
  | "limit_class_mismatch"
  | "over_margin_budget"
  | "over_notional_budget"
  | "over_order_size"
  | "over_leverage"
  | "over_price_tolerance"
  | "stop_out_of_range"
  | "stop_limit_out_of_range"
  | "over_run_loss_limit"
  | "window_invalid"
  | "over_entry_window"
  | "over_exit_grace"
  | "reentry_not_allowed"
  | "over_entry_round_window"
  | "one_leg_wait_out_of_range"
  | "venue_account_invalid"
  | "dedicated_account_required";

/** 거절 사유의 사람 말. 금고 화면과 서버 안내가 같은 문구를 쓴다 */
export const ARB_FAILURE_TEXT: Record<ArbFailure, string> = {
  policy_looser_than_confirmed: "확정 정책 값보다 느슨한 정책으로는 검사하지 않습니다",
  personal_reduction_not_accepted: "전용이 아닌 계정의 개인 포지션 감소 고지를 수락하지 않았습니다",
  isolated_margin_unsupported: "격리 마진을 강제할 수 있는지 확인되지 않은 선물 다리입니다",
  venue_closed: "이 모드에서 열 수 없는 거래소입니다",
  no_stop_mechanism: "거래소 손절 주문 방식이 확인되지 않은 거래소입니다",
  stop_mode_mismatch: "손절 방식이 거래소 기능표와 다릅니다",
  shared_attached_stop: "전용이 아닌 계정 다리는 진입에 붙인 손절을 쓸 수 없습니다(손절이 개인 포지션까지 덮습니다). 따로 보내는 손절 거래소만 씁니다",
  replay_protection_unconfirmed: "거래소가 같은 서명 요청의 재전송을 거부하고 주문 ID를 유일하게 강제하는지 확인되지 않았습니다",
  instrument_not_supported: "이 거래소에서 확인되지 않은 상품 종류입니다",
  signature_validity_unsupported: "거래소가 정책의 주문 서명 유효 시간을 지원하는지 확인되지 않았습니다",
  legs_not_hedged: "두 다리는 같은 자산의 롱 하나와 숏 하나여야 합니다",
  duplicate_leg: "두 다리가 같은 거래소·마켓입니다",
  spot_short: "현물 다리는 숏으로 열 수 없습니다",
  limit_class_mismatch: "한도 구분이 손절 방식과 맞지 않습니다",
  over_margin_budget: "다리별 증거금 예산 상한을 넘습니다",
  over_notional_budget: "명목 예산이 증거금 예산 × 레버리지를 넘습니다",
  over_order_size: "1회 주문 크기가 명목 예산의 25%를 넘습니다",
  over_leverage: "레버리지 상한을 넘습니다",
  over_price_tolerance: "가격 허용 폭 상한을 넘습니다",
  stop_out_of_range: "손절 가격 폭이 허용 범위 밖입니다",
  stop_limit_out_of_range: "손절 지정가 허용 폭이 상한을 넘습니다",
  over_run_loss_limit: "실행 손실 상한이 두 다리 증거금 합의 10%를 넘습니다",
  window_invalid: "위임 기간의 순서가 맞지 않습니다",
  over_entry_window: "위임 기간이 최대 7일을 넘습니다",
  over_exit_grace: "탈출 최종 만료가 진입 만료 + 24시간을 넘습니다",
  reentry_not_allowed: "재진입은 허용되지 않습니다",
  over_entry_round_window: "진입 기간(첫 진입부터 진입을 받는 시간)이 정책 상한을 넘습니다",
  one_leg_wait_out_of_range: "한쪽 다리 대기 상한이 허용 범위 밖입니다",
  venue_account_invalid: "Phoenix 다리의 계정 값(메인 지갑·수수료 지불자·수수료 SOL)이 없거나 맞지 않습니다. 수수료 지불자는 메인 지갑과 다른 키여야 하고, 수수료 SOL은 상한 이하여야 합니다",
  dedicated_account_required:
    "이 거래소(MEXC) 다리는 이 실행만 쓰는 전용 서브계정에서만 엽니다. 손절(트리거) 주문에 주문 ID가 없어 공유 계정에서는 실행의 손절을 가려낼 수 없습니다",
};

export type ArbCheckResult = { ok: true } | { ok: false; reasons: { code: ArbFailure; detail: string }[] };

export interface ArbCheckContext {
  /** 배포 모드. 호출자가 반드시 밝힌다(추측하지 않는다) */
  mode: ArbMode;
  /** 정책 값. 기본은 확정값(ARB_POLICY). enclave는 빌드 내장 값을 넣는다. 확정값보다 느슨한 항목이 하나라도 있으면 거부한다 */
  policy?: Readonly<ArbPolicy>;
}

/** 한쪽 다리라도 따로 보내는 손절이면 두 다리 모두 작은 한도(S17·S21). 열 수 없는 다리가 있으면 null */
export function requiredLimitClass(legs: readonly Pick<ArbLeg, "venue">[]): "normal" | "small" | null {
  const modes = legs.map((l) => resolveStopMode(l.venue));
  if (modes.some((m) => m === null)) return null;
  return modes.includes("separate") ? "small" : "normal";
}

/** 한도 구분에 따른 다리별 증거금 예산 상한(마이크로 USDC) */
export function marginCapMicro(limitClass: "normal" | "small", policy: Readonly<ArbPolicy> = ARB_POLICY): bigint {
  const normal = usdcToMicro(policy.marginBudgetUsdcPerLeg);
  return limitClass === "small" ? mulBpsFloor(normal, policy.smallLimitBps) : normal;
}

/**
 * 다리 명목 예산 상한(마이크로 USDC). 선물은 증거금 × 레버리지, 현물은 레버리지가 없으므로 증거금 그대로.
 * leverage는 정책 상한으로 잘라 쓴다(레버리지 초과는 따로 거부한다).
 */
export function notionalCapMicro(leg: Pick<ArbLeg, "instrument" | "margin_budget_usdc">, leverage: number, policy: Readonly<ArbPolicy> = ARB_POLICY): bigint {
  const margin = usdcToMicro(leg.margin_budget_usdc);
  return leg.instrument === "spot" ? margin : margin * BigInt(Math.min(leverage, policy.maxLeverage));
}

/** 취소 최종 기한(탈출 최종 만료 + 정책 값). 위임장에 넣지 않고 여기서 계산한다 */
export function cancelDeadlineS(p: Pick<ArbRunParams, "window">, policy: Readonly<ArbPolicy> = ARB_POLICY): number {
  return p.window.exit_expires_s + policy.cancelGraceSec;
}

export type ArbSigningPhase = "not_started" | "entry" | "exit_only" | "cancel_only" | "closed";

/**
 * params의 기간만 본 서명 구간(design-arb-solana S17, design-arb-cex 2차 개정 "기간").
 * 진입 시작 전: 없음 / 진입 기간: 진입·탈출·취소 / 진입 만료 ~ 탈출 최종 만료: 탈출·취소 /
 * 탈출 최종 만료 ~ 취소 최종 기한: 실행 주문의 개별 취소만 / 그 뒤: 아무것도 서명하지 않음.
 * 위임장 종류(exit_only)를 보지 않으므로 enclave는 arb-mandate.ts의 arbSigningPhase(위임장 단위)를 쓴다.
 */
export function arbParamsPhase(p: Pick<ArbRunParams, "window">, nowS: number, policy: Readonly<ArbPolicy> = ARB_POLICY): ArbSigningPhase {
  const w = p.window;
  if (!Number.isSafeInteger(nowS)) return "closed";
  if (nowS < w.entry_start_s) return "not_started";
  if (nowS < w.entry_expires_s) return "entry";
  if (nowS < w.exit_expires_s) return "exit_only";
  if (nowS < cancelDeadlineS(p, policy)) return "cancel_only";
  return "closed";
}

/**
 * params를 정책 값·거래소 기능표와 대조한다. 문제를 모두 모아 돌려준다(하나라도 있으면 승인·봉인·서명하지 않는다).
 * 입력은 ArbRunParams.parse를 통과한 값이어야 한다.
 */
export function checkArbParams(p: ArbRunParams, ctx: ArbCheckContext): ArbCheckResult {
  const reasons: { code: ArbFailure; detail: string }[] = [];
  const fail = (code: ArbFailure, detail: string) => reasons.push({ code, detail });
  // 느슨한 정책이 들어오면 그 값으로 검사하지 않는다(완화는 enclave 이미지 갱신·금고 재승인으로만, 규칙 12)
  const looser = ctx.policy ? looserPolicyKeys(ctx.policy) : [];
  if (looser.length) return { ok: false, reasons: [{ code: "policy_looser_than_confirmed", detail: looser.join(", ") }] };
  const policy = ctx.policy ?? ARB_POLICY;

  // 다리: 거래소 기능표
  p.legs.forEach((leg, i) => {
    const c = ARB_VENUE_CAPABILITIES[leg.venue];
    const tag = `leg${i} ${leg.venue}`;
    if (!c.openIn.includes(ctx.mode)) fail("venue_closed", `${tag} (${ctx.mode})`);
    const stop: StopMode | null = resolveStopMode(leg.venue);
    if (stop === null) fail("no_stop_mechanism", tag);
    else if (stop !== leg.stop_mode) fail("stop_mode_mismatch", `${tag}: ${leg.stop_mode} ≠ ${stop}`);
    // 공유 계정 + 붙인 손절: 붙인 손절은 순포지션 전체를 덮어(S21 ③) 개인 포지션까지 닫을 수 있다.
    // 공유 계정은 따로 보내는 손절만 쓰고, 손절과 탈출이 한 감소 예산을 함께 쓴다(사용자 결정 A·C 2026-12-06)
    if (leg.account_scope === "shared" && (stop === "attached" || leg.stop_mode === "attached")) fail("shared_attached_stop", tag);
    // 재전송 방어가 확인되지 않은 거래소는 열지 않는다(사용자 결정 D4 2026-12-06)
    if (c.replayProtection !== true) fail("replay_protection_unconfirmed", tag);
    if (c.instruments === "unknown" || !c.instruments.includes(leg.instrument)) fail("instrument_not_supported", `${tag}: ${leg.instrument}`);
    const v = c.signatureValiditySec;
    if (v === "unknown" || policy.orderSignatureValiditySec < v.min || policy.orderSignatureValiditySec > v.max) {
      fail("signature_validity_unsupported", `${tag}: ${policy.orderSignatureValiditySec}s`);
    }
    if (leg.instrument === "spot" && leg.side === "short") fail("spot_short", tag);
    if (leg.instrument === "perp" && c.isolatedMargin !== true) fail("isolated_margin_unsupported", tag);
    if (leg.account_scope === "shared" && !leg.personal_reduction_accepted) fail("personal_reduction_not_accepted", tag);
    // 주문 ID 없는 손절 거래소(MEXC)는 전용 계정 다리만(사용자 결정 2026-12-14): 공유 계정이면 실행의 손절을 가려내지 못해
    // 탈출 쌍을 서명할 수 없고 그 다리는 거래소 손절로만 줄어든다
    if (c.stopsWithoutClientId === true && leg.account_scope !== "dedicated") fail("dedicated_account_required", `${tag}: ${leg.account_scope}`);
    // Phoenix 계열 다리만 계정 값을 갖는다. 수수료 지불자는 메인 지갑과 달라야 한다(위임 키와 다른지는 enclave가 봉인을 열 때 본다)
    const pa = leg.phoenix_account;
    if (isPhoenixVenue(leg.venue) !== (pa !== undefined)) fail("venue_account_invalid", `${tag}: phoenix_account ${pa ? "on a non-Phoenix leg" : "missing"}`);
    else if (pa && pa.fee_payer === pa.authority) fail("venue_account_invalid", `${tag}: fee payer is the main wallet`);
    else if (pa?.fee_sol_sent_lamports !== undefined && BigInt(pa.fee_sol_sent_lamports) > PHOENIX_FEE_SOL_MAX_LAMPORTS) {
      fail("venue_account_invalid", `${tag}: fee SOL ${pa.fee_sol_sent_lamports} lamports > ${PHOENIX_FEE_SOL_MAX_LAMPORTS}`);
    }
  });

  // 다리: 헤지 모양
  const [a, b] = p.legs;
  if (a.side === b.side) fail("legs_not_hedged", `${a.side}/${b.side}`);
  // 같은 자산끼리만 헤지가 된다: 두 다리는 같은 오라클 피드(기준 자산)를 쓴다
  if (a.oracle_feed_id !== b.oracle_feed_id) fail("legs_not_hedged", `${a.oracle_feed_id} ≠ ${b.oracle_feed_id}`);
  if (a.venue === b.venue && a.market === b.market) fail("duplicate_leg", `${a.venue} ${a.market}`);

  // 한도 구분(확인용 값)
  const required = requiredLimitClass(p.legs);
  if (required !== null && required !== p.limit_class) fail("limit_class_mismatch", `${p.limit_class} ≠ ${required}`);
  // 기능표로 정하지 못하면(열 수 없는 다리) 작은 한도로 금액을 검사한다(막는 쪽)
  const limitClass = required ?? "small";

  // 레버리지
  if (p.leverage > policy.maxLeverage) fail("over_leverage", `${p.leverage} > ${policy.maxLeverage}`);

  // 금액
  const marginCap = marginCapMicro(limitClass, policy);
  let marginSum = 0n;
  p.legs.forEach((leg, i) => {
    const margin = usdcToMicro(leg.margin_budget_usdc);
    const notional = usdcToMicro(leg.notional_budget_usdc);
    const order = usdcToMicro(leg.max_order_notional_usdc);
    marginSum += margin;
    if (margin > marginCap) fail("over_margin_budget", `leg${i}: ${leg.margin_budget_usdc} (${limitClass})`);
    if (notional > notionalCapMicro(leg, p.leverage, policy)) fail("over_notional_budget", `leg${i} ${leg.instrument}: ${leg.notional_budget_usdc} (margin ${leg.margin_budget_usdc})`);
    if (order > mulBpsFloor(notional, policy.maxOrderBpsOfNotional)) fail("over_order_size", `leg${i}: ${leg.max_order_notional_usdc}`);
  });

  // 가격 허용 폭
  if (p.price_tolerance_bps.entry > policy.maxEntryPriceToleranceBps) fail("over_price_tolerance", `entry ${p.price_tolerance_bps.entry}bp`);
  if (p.price_tolerance_bps.exit > policy.maxExitPriceToleranceBps) fail("over_price_tolerance", `exit ${p.price_tolerance_bps.exit}bp`);

  // 손절
  if (p.stop.price_bps > policy.maxStopPriceBps || p.stop.price_bps < policy.stopTriggerMinDistanceBps) {
    fail("stop_out_of_range", `${p.stop.price_bps}bp (${policy.stopTriggerMinDistanceBps}~${policy.maxStopPriceBps})`);
  }
  if (p.stop.limit_tolerance_bps > policy.maxStopLimitToleranceBps) fail("stop_limit_out_of_range", `${p.stop.limit_tolerance_bps}bp`);
  if (usdcToMicro(p.stop.run_loss_limit_usdc) > mulBpsFloor(marginSum, policy.runLossLimitBpsOfMargins)) {
    fail("over_run_loss_limit", p.stop.run_loss_limit_usdc);
  }

  // 기간
  const w = p.window;
  if (!(w.entry_start_s < w.entry_expires_s && w.entry_expires_s < w.exit_expires_s)) fail("window_invalid", `${w.entry_start_s} / ${w.entry_expires_s} / ${w.exit_expires_s}`);
  if (w.entry_expires_s - w.entry_start_s > policy.maxEntryWindowSec) fail("over_entry_window", `${w.entry_expires_s - w.entry_start_s}s`);
  if (w.exit_expires_s - w.entry_expires_s > policy.maxExitGraceSec) fail("over_exit_grace", `${w.exit_expires_s - w.entry_expires_s}s`);

  // 재진입
  if (p.reentry_max > policy.maxReentries) fail("reentry_not_allowed", `${p.reentry_max}`);
  // 진입 기간(첫 진입부터)
  if (p.entry_window_s > policy.maxEntryRoundWindowSec) fail("over_entry_round_window", `${p.entry_window_s}s > ${policy.maxEntryRoundWindowSec}s`);

  // 한쪽 다리 대기 상한: 정책 상한 이하, 진입 서명 유효 시간보다 길어야 한다(정리 뒤 늦은 진입이 체결되지 않게)
  if (p.one_leg_wait_s > policy.maxOneLegWaitSec || p.one_leg_wait_s <= policy.orderSignatureValiditySec) {
    fail("one_leg_wait_out_of_range", `${p.one_leg_wait_s}s (${policy.orderSignatureValiditySec + 1}~${policy.maxOneLegWaitSec})`);
  }

  return reasons.length ? { ok: false, reasons } : { ok: true };
}

/**
 * 진입 국면 수 상한(사용자 결정 2026-12-08, #132). 진입 국면은 "진입을 시작해 탈출하기 전까지"다.
 * 한 국면 안에서는 진입 주문을 여러 번 서명할 수 있고(예산을 1회 주문 크기로 나눠 쓴다), 탈출(청산 쌍·한쪽 다리 정리 포함)을
 * 하나라도 서명한 뒤의 진입은 새 국면(재진입)이다. 상한 = 처음 1 + reentry_max(정책 상한 maxReentries로 자른다).
 * 강제는 실행하는 쪽(BAS)이 아닌 enclave가 한다(규칙 12). BAS의 자기 검사는 보조다.
 */
export function maxEntryRounds(p: Pick<ArbRunParams, "reentry_max">, policy: Readonly<ArbPolicy> = ARB_POLICY): number {
  return 1 + Math.min(p.reentry_max, policy.maxReentries);
}

/**
 * 진입 기간 검사(사용자 결정 2026-12-08 2차, #132): 첫 진입 서명 시각(firstEntryAtS, 없으면 이번이 첫 진입)부터
 * entry_window_s(정책 상한으로 자른다) 안에서만 진입을 서명한다. 거래소 손절로 닫힌 뒤의 재진입을 막는다. checkEntryRound와 함께 쓴다
 */
export function checkEntryWindow(
  p: Pick<ArbRunParams, "entry_window_s">,
  firstEntryAtS: number | null,
  nowS: number,
  policy: Readonly<ArbPolicy> = ARB_POLICY,
): { ok: true } | { ok: false; code: "entry_window_closed"; detail: string } {
  if (firstEntryAtS === null) return { ok: true };
  const w = Math.min(p.entry_window_s, policy.maxEntryRoundWindowSec);
  return nowS < firstEntryAtS + w ? { ok: true } : { ok: false, code: "entry_window_closed", detail: `entries only within ${w}s of the first entry (${firstEntryAtS})` };
}

/**
 * 진입을 하나 더 서명해도 되는지. rounds는 지금까지 시작한 진입 국면 수, exitedSinceEntry는 마지막 진입 뒤 탈출을 서명했는지.
 * 새 국면이 필요한데 상한에 닿았으면 reentry_not_allowed. 통과하면 이 진입이 속할 국면 번호를 돌려준다
 */
export function checkEntryRound(
  p: Pick<ArbRunParams, "reentry_max">,
  rounds: number,
  exitedSinceEntry: boolean,
  policy: Readonly<ArbPolicy> = ARB_POLICY,
): { ok: true; round: number } | { ok: false; code: "reentry_not_allowed"; detail: string } {
  const round = rounds === 0 || exitedSinceEntry ? rounds + 1 : rounds;
  const max = maxEntryRounds(p, policy);
  return round <= max ? { ok: true, round } : { ok: false, code: "reentry_not_allowed", detail: `entry after an exit would start entry round ${round} (max ${max})` };
}
