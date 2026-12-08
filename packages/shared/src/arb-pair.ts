import { z } from "zod";
import { CanonicalDecimal, decimalToUnits, microToUsdc, mulBpsCeil, unitsToDecimal, usdcToMicro } from "./arb-decimal.js";
import { ArbLeg, ArbRunParams } from "./arb-params.js";
import { ARB_POLICY } from "./arb-policy.js";
import {
  PacificaOrderApproval,
  pacificaManualClientOrderId,
  pacificaMarket,
  pacificaOrderAmounts,
  type PacificaMainnetTable,
} from "./pacifica-trade.js";
import {
  PHOENIX_MAX_ORDER_NOTIONAL_USDC,
  PhoenixOrderApproval,
  phoenixClientOrderId,
  phoenixFeePayerMode,
  phoenixMarket,
  phoenixOrderAmounts,
  type PhoenixMainnetTable,
} from "./phoenix.js";

/**
 * Pacifica ↔ Phoenix 수동 아비트리지(이슈 #153): 금고에서 한 번 승인(생체 인증 1회)하면 두 다리를 함께 서명해 보낸다.
 * 주문마다 금고가 서명하므로 규칙 2 본문 경로이고 enclave가 필요 없다.
 *
 * 구조(운영 세션 지시 2026-12-08 "자동 아비트리지로 그대로 자랄 구조"):
 * - `run`은 조건부 실행 params(ArbRunParams, arb-params.ts)의 **부분집합**이다(다리 쌍·다리별 예산·기간·레버리지·가격 허용 폭).
 *   수동 1회 실행은 "시작 = 지금, 기간 = 짧게(승인 유효 시간), 진입 1회(재진입 0)"인 특수한 경우다.
 * - `legs`는 이번 한 번의 진입(또는 닫기) 주문 두 개다. 새 모양을 만들지 않고 **기존 승인 요청을 그대로** 넣는다:
 *   Pacifica 주문 승인(#152, pacifica-trade.ts)과 Phoenix 주문 승인(#100, phoenix.ts). 그래서 두 다리의 서명·재검증은
 *   기존 함수(signPacificaTrade·verifyPacificaTradeSubmission, buildPhoenixOrderMessage·verifyPhoenixOrderSubmission)를 그대로 쓴다.
 *   자동 실행에서는 실행 서버(BAS)가 이 자리에 들어갈 구조화된 값(가격·수량)을 보내고 enclave가 `run` 범위와 대조해 서명한다.
 * - checkArbPair는 `run`과 `legs`가 서로 맞는지(같은 자산의 롱·숏, 같은 수량, 기간, 예산·상한)를 본다. 금고와 서버가 같은 함수를 쓴다.
 *
 * 수동에서 하지 않는 것(자동으로 넘어갈 때 더한다): 손절(stop), 오라클 피드, 손절 방식, 계정 범위(dedicated/shared)·개인 포지션 감소 수락,
 * 한도 구분. 수동에서는 주문마다 사람이 값을 보고 승인하므로 이 값이 없어도 규칙 12(사람 없이 도는 실행)의 대상이 아니다.
 */

export const ARB_PAIR_VENUES = ["pacifica", "phoenix"] as const;
export type ArbPairVenue = (typeof ARB_PAIR_VENUES)[number];

/**
 * 아비트리지 1회 다리별 상한(USDC, 정책 값). 상한 금액은 각 거래소의 capMicro(매수 = 수량×지정가, 매도 = 수량×표의 기준가 상한)다.
 * 거래소별 주문당 상한(100 USDC, 사용자 결정 2026-12-07)과 같은 값으로 시작한다. 낮추거나 올리는 것은 사람이 정한다.
 * 하루 상한은 거래소마다 따로 센다(아비트리지 다리도 그 거래소의 하루 사용량에 들어간다).
 */
export const ARB_PAIR_MAX_LEG_CAP_USDC = PHOENIX_MAX_ORDER_NOTIONAL_USDC;
/** 승인 요청 유효 시간 상한(초). 수동 1회 실행의 "짧은 기간" = 진입 만료 */
export const ARB_PAIR_MAX_TTL_S = 600;
/** 진입 시작과 발급(승인 요청 생성) 시각의 허용 오차(초). 위임장 검사와 같은 값(arb-params.ts 주석) */
export const ARB_PAIR_START_SKEW_S = 60;
/** "한쪽만 체결" 최악 손실 예시에 쓰는 불리한 가격 변동(bp). 상한이 아니라 예시다(수동은 손절이 없다) */
export const ARB_PAIR_EXAMPLE_MOVE_BPS = 1_000;

const ArbId = z.string().regex(/^arb_[A-Za-z0-9]{16}$/, "arb id");

/** 다리 범위: ArbLeg의 부분집합(거래소·마켓·상품·방향·예산). 수동은 무기한 선물만 */
export const ArbPairRunLeg = ArbLeg.pick({
  market: true,
  side: true,
  margin_budget_usdc: true,
  notional_budget_usdc: true,
  max_order_notional_usdc: true,
}).extend({
  venue: z.enum(ARB_PAIR_VENUES),
  instrument: z.literal("perp"),
});
export type ArbPairRunLeg = z.infer<typeof ArbPairRunLeg>;

/** 실행 범위: ArbRunParams의 부분집합. 재진입은 0으로 고정(진입 1회) */
export const ArbPairRun = ArbRunParams.pick({ leverage: true, price_tolerance_bps: true, window: true, one_leg_wait_s: true }).extend({
  legs: z.tuple([ArbPairRunLeg, ArbPairRunLeg]),
  reentry_max: z.literal(0),
});
export type ArbPairRun = z.infer<typeof ArbPairRun>;

export const ArbPairApproval = z
  .strictObject({
    arb_id: ArbId,
    exchange: z.literal("arb"),
    network: z.literal("mainnet"),
    /** open = 두 다리 진입, close = 두 다리 reduce-only 닫기 */
    kind: z.enum(["open", "close"]),
    /** close일 때 닫는 진입의 arb_id */
    closes: ArbId.optional(),
    created_at: z.iso.datetime(),
    expires_at: z.iso.datetime(),
    intent_text: z.string().max(500).optional(),
    run: ArbPairRun,
    /** 이번 진입(또는 닫기)의 두 주문. 기존 승인 요청 그대로 */
    legs: z.strictObject({ pacifica: PacificaOrderApproval, phoenix: PhoenixOrderApproval }),
  })
  .refine((r) => Date.parse(r.expires_at) > Date.parse(r.created_at), { message: "expires_at must be after created_at", path: ["expires_at"] })
  .refine((r) => (r.kind === "close") === (r.closes !== undefined), { message: "closes is required exactly for close", path: ["closes"] });
export type ArbPairApproval = z.infer<typeof ArbPairApproval>;

export type ArbPairProblemCode =
  | "venues"
  | "market"
  | "side"
  | "not_hedged"
  | "size_mismatch"
  | "reduce_only"
  | "times"
  | "window"
  | "leverage"
  | "budget"
  | "order_size"
  | "leg_cap"
  | "fee_payer"
  | "client_order_id"
  | "leg_ids"
  | "table";

export interface ArbPairProblem {
  code: ArbPairProblemCode;
  detail: string;
}

/** 다리 하나의 계산 결과(금고·서버 표시·검사용) */
export interface ArbPairLegFigures {
  venue: ArbPairVenue;
  side: "buy" | "sell";
  /** 수량(기초자산) */
  size: string;
  /** 지정가(USDC) */
  limit_price: string;
  /** 명목가(마이크로 USDC) = 수량 × 지정가 */
  notionalMicro: bigint;
  /** 상한에 넣는 금액(마이크로 USDC). 매도는 수량 × 표의 기준가 상한 */
  capMicro: bigint;
}

export interface ArbPairFigures {
  symbol: string;
  /** 매수 다리, 매도 다리(open은 롱·숏, close는 숏 닫기·롱 닫기) */
  buy: ArbPairLegFigures;
  sell: ArbPairLegFigures;
  /**
   * 두 다리가 모두 지정가에 체결될 때의 가격 차이(마이크로 USDC, 부호 있음) = (매도 지정가 − 매수 지정가) × 수량.
   * 실제 체결은 지정가보다 유리하거나 같으므로 이 값이 최소다. 음수면 비용(최대). 수수료는 넣지 않았다
   */
  gapAtLimitsMicro: bigint;
  /** 한쪽만 체결될 때 헤지 없이 남는 최대 명목가(두 다리 명목가 중 큰 값, 마이크로 USDC). 자동 정리는 없다(강제 아님) */
  oneLegExposureMicro: bigint;
  /** 그 상태에서 가격이 ARB_PAIR_EXAMPLE_MOVE_BPS만큼 불리하게 움직일 때의 손실 예시(마이크로 USDC). 상한이 아니다 */
  oneLegExampleLossMicro: bigint;
}

export interface ArbPairTables {
  pacifica: PacificaMainnetTable | null;
  phoenix: PhoenixMainnetTable | null;
}

export interface ArbPairCheck {
  problems: ArbPairProblem[];
  /** 계산할 수 없으면(표 없음·단위 오류) null */
  figures: ArbPairFigures | null;
}

const secOf = (iso: string) => Math.floor(Date.parse(iso) / 1000);

/**
 * 아비트리지 쌍 승인 요청 검사(금고·서버 공통). 모양(ArbPairApproval.parse)을 통과한 값만 넣는다.
 * 다리 하나하나의 검사(키·만료·하루 상한)는 각 거래소의 기존 검토(reviewPacifica·reviewOrder, 서버 저장소)가 따로 한다.
 */
export function checkArbPair(a: ArbPairApproval, tables: ArbPairTables): ArbPairCheck {
  const problems: ArbPairProblem[] = [];
  const fail = (code: ArbPairProblemCode, detail: string) => problems.push({ code, detail });
  const pac = a.legs.pacifica;
  const phx = a.legs.phoenix;
  const run = a.run;

  // 다리 짝: Pacifica 하나, Phoenix 하나
  const runPac = run.legs.find((l) => l.venue === "pacifica");
  const runPhx = run.legs.find((l) => l.venue === "phoenix");
  if (!runPac || !runPhx) fail("venues", run.legs.map((l) => l.venue).join("/"));

  // 같은 자산
  if (pac.params.symbol !== phx.params.market) fail("market", `${pac.params.symbol} ≠ ${phx.params.market}`);
  if (runPac && runPac.market !== pac.params.symbol) fail("market", `pacifica ${runPac.market} ≠ ${pac.params.symbol}`);
  if (runPhx && runPhx.market !== phx.params.market) fail("market", `phoenix ${runPhx.market} ≠ ${phx.params.market}`);

  // 롱 하나·숏 하나
  if (run.legs[0].side === run.legs[1].side) fail("not_hedged", `${run.legs[0].side}/${run.legs[1].side}`);
  // 방향: 진입은 롱 = 매수·숏 = 매도(reduce-only 아님), 닫기는 롱 닫기 = 매도·숏 닫기 = 매수(reduce-only)
  const close = a.kind === "close";
  const want = (l: ArbPairRunLeg): "buy" | "sell" => ((l.side === "long") !== close ? "buy" : "sell");
  if (runPac && pac.params.side !== want(runPac)) fail("side", `pacifica ${runPac.side} → ${pac.params.side}`);
  if (runPhx && phx.params.side !== want(runPhx)) fail("side", `phoenix ${runPhx.side} → ${phx.params.side}`);
  if (pac.params.reduce_only !== close || phx.params.reduce_only !== close) fail("reduce_only", `${pac.params.reduce_only}/${phx.params.reduce_only}`);
  if (pac.params.side === phx.params.side) fail("not_hedged", `${pac.params.side}/${phx.params.side}`);

  // 같은 수량(헤지)
  try {
    if (decimalToUnits(pac.params.amount) !== decimalToUnits(phx.params.size)) fail("size_mismatch", `${pac.params.amount} ≠ ${phx.params.size}`);
  } catch {
    fail("size_mismatch", "unreadable");
  }

  // 시각: 다리는 쌍과 같은 생성·만료. 쌍의 유효 시간은 짧게
  for (const leg of [pac, phx]) {
    if (leg.created_at !== a.created_at || leg.expires_at !== a.expires_at) fail("times", `${leg.exchange} ${leg.created_at}/${leg.expires_at}`);
  }
  const ttl = secOf(a.expires_at) - secOf(a.created_at);
  if (!(ttl > 0 && ttl <= ARB_PAIR_MAX_TTL_S)) fail("times", `${ttl}s > ${ARB_PAIR_MAX_TTL_S}s`);
  // 기간(수동 1회: 시작 = 지금, 진입 만료 = 승인 만료, 탈출 최종 만료는 그 뒤 정책 상한 안)
  const w = run.window;
  if (Math.abs(w.entry_start_s - secOf(a.created_at)) > ARB_PAIR_START_SKEW_S) fail("window", `entry_start ${w.entry_start_s} vs ${secOf(a.created_at)}`);
  if (w.entry_expires_s !== secOf(a.expires_at)) fail("window", `entry_expires ${w.entry_expires_s} ≠ ${secOf(a.expires_at)}`);
  if (!(w.entry_start_s < w.entry_expires_s && w.entry_expires_s < w.exit_expires_s)) fail("window", "order");
  if (w.exit_expires_s - w.entry_expires_s > ARB_POLICY.maxExitGraceSec) fail("window", "exit grace");

  // 레버리지·예산(표시하는 범위가 서로 맞는지)
  if (run.leverage > ARB_POLICY.maxLeverage) fail("leverage", `${run.leverage} > ${ARB_POLICY.maxLeverage}`);
  for (const l of run.legs) {
    const margin = usdcToMicro(l.margin_budget_usdc);
    const notional = usdcToMicro(l.notional_budget_usdc);
    const order = usdcToMicro(l.max_order_notional_usdc);
    if (notional > margin * BigInt(Math.min(run.leverage, ARB_POLICY.maxLeverage))) fail("budget", `${l.venue}: ${l.notional_budget_usdc} > ${l.margin_budget_usdc} × ${run.leverage}`);
    if (order > notional) fail("budget", `${l.venue}: order ${l.max_order_notional_usdc} > ${l.notional_budget_usdc}`);
  }

  // 수수료 지불자: 위임 키(나)만. 메인 지갑(가)은 Phantom 왕복이 Pacifica 서명 유효 5초 안에 들어가지 않고, 대납(다)은 꺼져 있다
  if (phoenixFeePayerMode(phx, tables.phoenix) !== "delegate") fail("fee_payer", phx.fee_payer);

  // 주문 ID는 다리 승인 ID에서 만든다
  if (pac.params.client_order_id !== pacificaManualClientOrderId(pac.approval_id)) fail("client_order_id", "pacifica");
  if (phx.params.client_order_id !== phoenixClientOrderId(phx.approval_id)) fail("client_order_id", "phoenix");
  if (pac.approval_id === phx.approval_id) fail("leg_ids", pac.approval_id);

  // 금액(표로 계산). 계산이 안 되면 서명하지 않는다
  let figures: ArbPairFigures | null = null;
  const pm = pacificaMarket(tables.pacifica, pac.params.symbol);
  const xm = phoenixMarket(tables.phoenix, phx.params.market);
  if (!pm || !xm) fail("table", `${pm ? "" : "pacifica "}${xm ? "" : "phoenix"}`.trim());
  else {
    try {
      const pa = pacificaOrderAmounts(pac.params, pm);
      const xa = phoenixOrderAmounts(phx.params, xm);
      const pacLeg: ArbPairLegFigures = { venue: "pacifica", side: pac.params.side, size: pac.params.amount, limit_price: pac.params.price, ...pa };
      const phxLeg: ArbPairLegFigures = { venue: "phoenix", side: phx.params.side, size: phx.params.size, limit_price: phx.params.limit_price, ...xa };
      const cap = usdcToMicro(ARB_PAIR_MAX_LEG_CAP_USDC);
      for (const [leg, r] of [
        [pacLeg, runPac],
        [phxLeg, runPhx],
      ] as const) {
        if (leg.capMicro > cap) fail("leg_cap", `${leg.venue}: ${microToUsdc(leg.capMicro)} > ${ARB_PAIR_MAX_LEG_CAP_USDC}`);
        if (r && leg.notionalMicro > usdcToMicro(r.max_order_notional_usdc)) fail("order_size", `${leg.venue}: ${microToUsdc(leg.notionalMicro)} > ${r.max_order_notional_usdc}`);
      }
      if (pacLeg.side !== phxLeg.side) {
        const buy = pacLeg.side === "buy" ? pacLeg : phxLeg;
        const sell = pacLeg.side === "buy" ? phxLeg : pacLeg;
        const gap = sell.notionalMicro - buy.notionalMicro;
        const exposure = buy.notionalMicro > sell.notionalMicro ? buy.notionalMicro : sell.notionalMicro;
        figures = { symbol: pac.params.symbol, buy, sell, gapAtLimitsMicro: gap, oneLegExposureMicro: exposure, oneLegExampleLossMicro: mulBpsCeil(exposure, ARB_PAIR_EXAMPLE_MOVE_BPS) };
      }
    } catch (e) {
      // pacificaOrderAmounts·phoenixOrderAmounts가 만든 문구(단위·상한). 번역하지 않는다
      fail("table", e instanceof Error ? e.message : String(e));
    }
  }
  return { problems, figures };
}

/** 문제 코드의 사람 말(서버 오류 문구). 금고는 i18n 사전의 같은 코드 문구를 쓴다 */
export const ARB_PAIR_PROBLEM_TEXT: Record<ArbPairProblemCode, string> = {
  venues: "두 다리는 Pacifica 하나와 Phoenix 하나여야 합니다",
  market: "두 다리의 마켓이 같은 자산이 아닙니다",
  side: "다리 방향이 실행 범위(롱·숏)와 맞지 않습니다",
  not_hedged: "두 다리는 같은 자산의 롱 하나와 숏 하나여야 합니다",
  size_mismatch: "두 다리의 수량이 같지 않습니다",
  reduce_only: "진입은 reduce-only가 아니고, 닫기는 두 다리 모두 reduce-only여야 합니다",
  times: "다리의 생성·만료 시각이 쌍과 다르거나 유효 시간이 너무 깁니다",
  window: "실행 기간(시작 = 지금, 진입 만료 = 승인 만료)이 맞지 않습니다",
  leverage: "레버리지 상한을 넘습니다",
  budget: "다리 예산(증거금 × 레버리지 ≥ 명목 예산 ≥ 1회 주문)이 맞지 않습니다",
  order_size: "주문 명목가가 다리의 1회 주문 상한을 넘습니다",
  leg_cap: `다리 상한(${ARB_PAIR_MAX_LEG_CAP_USDC} USDC)을 넘습니다`,
  fee_payer: "Phoenix 다리의 수수료 지불자가 위임 키가 아닙니다(아비트리지는 위임 키 지불만 지원)",
  client_order_id: "주문 ID가 다리 승인 ID에서 만든 값이 아닙니다",
  leg_ids: "두 다리의 승인 ID가 같습니다",
  table: "마켓 표가 없거나 수량·가격 단위가 맞지 않습니다",
};

/**
 * "남은 다리 정리"(이슈 #153 할 일 4): 한 거래소 다리의 아비트리지 포지션을 닫는 reduce-only IOC 단일 주문 값.
 * 서버가 이 값으로 그 거래소의 **보통 단일 주문 승인 요청**을 미리 채워 만든다. 사람이 금고에서 승인해야 나간다(자동 정리 없음).
 * - 닫는 방향: open 쌍이면 그 다리의 반대 방향, close 쌍이면 그 다리와 같은 방향(닫기 주문을 다시 낸다)
 * - 수량: 여기서는 그 다리 수량(정리 몫의 상한 계산용 최악값). 실제 정리 주문은 사람이 확인한 체결 수량으로 바꿔 낸다
 *   (arbPairCleanupSizeProblem으로 검사, 이슈 #170 운영 리뷰 중간: 일부 체결에 다리 수량 전체를 내면 개인 포지션이 더 줄 수 있다)
 * - 지정가: 그 다리 지정가에서 탈출 허용 폭(run.price_tolerance_bps.exit)만큼 불리한 쪽, 틱에 맞춰 불리한 쪽으로 반올림.
 *   매수는 표의 기준가 상한을 넘지 않게 자른다. 표가 없거나 계산할 수 없으면 null
 */
export function arbPairCleanupOrder(
  a: ArbPairApproval,
  venue: ArbPairVenue,
  tables: ArbPairTables,
): { side: "buy" | "sell"; size: string; price: string; reduce_only: true } | null {
  try {
    const leg =
      venue === "pacifica"
        ? { side: a.legs.pacifica.params.side, size: a.legs.pacifica.params.amount, price: a.legs.pacifica.params.price }
        : { side: a.legs.phoenix.params.side, size: a.legs.phoenix.params.size, price: a.legs.phoenix.params.limit_price };
    const m =
      venue === "pacifica"
        ? (() => {
            const x = tables.pacifica ? pacificaMarket(tables.pacifica, a.legs.pacifica.params.symbol) : undefined;
            return x ? { tick: x.tick_size, max: x.max_price_usdc } : null;
          })()
        : (() => {
            const x = tables.phoenix ? phoenixMarket(tables.phoenix, a.legs.phoenix.params.market) : undefined;
            return x ? { tick: x.tick_size_usdc, max: x.max_price_usdc } : null;
          })();
    if (!m) return null;
    const side: "buy" | "sell" = a.kind === "open" ? (leg.side === "buy" ? "sell" : "buy") : leg.side;
    const tick = decimalToUnits(m.tick);
    const max = decimalToUnits(m.max);
    const p = decimalToUnits(leg.price);
    const delta = (p * BigInt(a.run.price_tolerance_bps.exit)) / 10_000n;
    let out: bigint;
    if (side === "sell") {
      out = ((p - delta) / tick) * tick;
    } else {
      const raw = p + delta;
      out = ((raw + tick - 1n) / tick) * tick;
      if (out > max) out = (max / tick) * tick;
    }
    if (out <= 0n) return null;
    return { side, size: leg.size, price: unitsToDecimal(out), reduce_only: true };
  } catch {
    return null;
  }
}

export type ArbPairCleanupSizeProblem = "table" | "zero" | "over_leg" | "lot";

/** 그 거래소 다리의 원래 수량(기준 자산) */
export function arbPairLegSize(a: ArbPairApproval, venue: ArbPairVenue): string {
  return venue === "pacifica" ? a.legs.pacifica.params.amount : a.legs.phoenix.params.size;
}

/**
 * 정리 수량(사람이 거래소에서 확인한 체결 수량, 이슈 #170 운영 리뷰 중간) 검사: 0보다 크고, 다리 수량 이하이고,
 * 그 마켓의 수량 단위(Pacifica lot_size, Phoenix base_lot_size)의 배수여야 한다. 맞으면 null
 */
export function arbPairCleanupSizeProblem(a: ArbPairApproval, venue: ArbPairVenue, tables: ArbPairTables, filledSize: string): ArbPairCleanupSizeProblem | null {
  try {
    const lotText =
      venue === "pacifica"
        ? tables.pacifica
          ? pacificaMarket(tables.pacifica, a.legs.pacifica.params.symbol)?.lot_size
          : undefined
        : tables.phoenix
          ? phoenixMarket(tables.phoenix, a.legs.phoenix.params.market)?.base_lot_size
          : undefined;
    if (!lotText) return "table";
    const filled = decimalToUnits(filledSize);
    if (filled <= 0n) return "zero";
    if (filled > decimalToUnits(arbPairLegSize(a, venue))) return "over_leg";
    const lot = decimalToUnits(lotText);
    if (lot <= 0n || filled % lot !== 0n) return "lot";
    return null;
  } catch {
    return "table";
  }
}

export const ARB_PAIR_CLEANUP_SIZE_TEXT: Record<ArbPairCleanupSizeProblem, string> = {
  table: "마켓 표가 없어 정리 수량을 확인할 수 없습니다",
  zero: "정리 수량은 0보다 커야 합니다",
  over_leg: "정리 수량이 그 다리 수량보다 많습니다",
  lot: "정리 수량이 그 마켓의 수량 단위 배수가 아닙니다",
};

// ── 금고 API ─────────────────────────────────────────────────────────

export const ArbPairPendingResponse = z.strictObject({ pairs: z.array(ArbPairApproval).max(20) });
export type ArbPairPendingResponse = z.infer<typeof ArbPairPendingResponse>;

/** 두 다리를 함께 보낸다: Pacifica는 금고가 서명한 본문, Phoenix는 금고가 서명한 트랜잭션(base64) */
export const ArbPairSubmitRequest = z.strictObject({
  arb_id: ArbId,
  pacifica: z.record(z.string(), z.unknown()),
  phoenix: z.string().min(4).max(1700).regex(/^[A-Za-z0-9+/]+={0,2}$/),
});
export type ArbPairSubmitRequest = z.infer<typeof ArbPairSubmitRequest>;

const LegSend = z.strictObject({
  /** sent = 거래소가 받음, send_unknown = 보냈는지·받았는지 모름(거래소 내역으로 확인), not_sent = 다른 다리 때문에 보내지 않음 */
  status: z.enum(["sent", "rejected_by_server", "exchange_error", "send_unknown", "not_sent"]),
  /** Pacifica 주문 번호 */
  order_id: z.string().regex(/^\d{1,20}$/).optional(),
  /** Phoenix 트랜잭션 서명 */
  tx_signature: z.string().max(100).optional(),
  detail: z.string().max(500).optional(),
});
export type ArbPairLegSend = z.infer<typeof LegSend>;

/**
 * 쌍 전송 결과. both_sent = 두 다리 모두 거래소로 보냄(체결은 각 거래소에서 확인), one_leg = 한쪽만 보냄(남은 다리 정리 필요할 수 있음),
 * none_sent = 아무것도 보내지 않음(재검증 실패 등), unknown = 보냈는지 알 수 없는 다리가 있음.
 * IOC라 "보냄"이 "체결"은 아니다. 한쪽만 체결됐는지는 거래소 잔고·포지션으로 확인한다.
 */
export const ArbPairSendResponse = z.strictObject({
  outcome: z.enum(["both_sent", "one_leg", "none_sent", "unknown"]),
  pacifica: LegSend,
  phoenix: LegSend,
});
export type ArbPairSendResponse = z.infer<typeof ArbPairSendResponse>;

/** 쌍 상태(금고가 결과·정리 버튼을 다시 보일 때). 서버 응답의 나머지 칸은 쓰지 않는다 */
export const ArbPairStatusResponse = z.object({
  arb_id: ArbId,
  kind: z.enum(["open", "close"]),
  status: z.enum(["pending", "submitting", "both_sent", "one_leg", "none_sent", "unknown", "rejected", "expired"]),
  result: ArbPairSendResponse.optional(),
  /**
   * 지금 "남은 다리 정리"를 요청할 수 있는 거래소(서버가 다리 상태, 살아 있는 정리·닫기 요청, 전송 중 여부로 정한다). 금고는 이 목록에만 버튼을 보인다.
   * both_sent면 한쪽만 체결됐을 때 쓰는 목록이고, 금고는 체결 확인 표시를 받은 뒤에만 요청한다
   */
  cleanup_venues: z.array(z.enum(ARB_PAIR_VENUES)).max(2).optional(),
  /** 다리별 원래 수량(정리 수량 입력 안내용, 이슈 #170) */
  leg_sizes: z.strictObject({ pacifica: CanonicalDecimal, phoenix: CanonicalDecimal }).optional(),
});
export type ArbPairStatusResponse = z.infer<typeof ArbPairStatusResponse>;

export const ArbPairRejectRequest = z.strictObject({
  reason: z.enum(["user_rejected", "limit_exceeded", "invalid_request"]),
  detail: z.string().max(200).optional(),
});
export type ArbPairRejectRequest = z.infer<typeof ArbPairRejectRequest>;

/**
 * 남은 다리 정리: 그 다리의 reduce-only IOC 승인 요청을 서버가 미리 채워 만든다(사람이 그 요청을 다시 승인해야 나간다).
 * fill_checked: 두 다리를 모두 보낸 쌍(both_sent)에서는 사람이 거래소 화면에서 한쪽만 체결된 것을 확인했다는 표시가 있어야 한다(이슈 #170)
 */
/**
 * 정리 요청. filled_size는 사람이 거래소 화면에서 확인한 그 다리의 체결 수량(필수, 이슈 #170 운영 리뷰 중간):
 * 정리 주문 수량이 이 값이 된다(IOC 일부 체결이면 다리 수량 전체를 내면 같은 마켓의 개인 포지션이 더 줄 수 있다)
 */
export const ArbPairCleanupRequest = z.strictObject({ venue: z.enum(ARB_PAIR_VENUES), filled_size: CanonicalDecimal, fill_checked: z.literal(true).optional() });
export type ArbPairCleanupRequest = z.infer<typeof ArbPairCleanupRequest>;
export const ArbPairCleanupResponse = z.strictObject({ venue: z.enum(ARB_PAIR_VENUES), approval_id: z.string().max(80) });
export type ArbPairCleanupResponse = z.infer<typeof ArbPairCleanupResponse>;

/** 금고 경로(서버 vault-routes와 금고 api가 같은 값을 쓴다) */
export const ARB_PAIR_VAULT_API = {
  pending: "/vault/arb-pairs/pending",
  context: (id: string) => `/vault/arb-pairs/${encodeURIComponent(id)}/context`,
  submit: (id: string) => `/vault/arb-pairs/${encodeURIComponent(id)}/submit`,
  reject: (id: string) => `/vault/arb-pairs/${encodeURIComponent(id)}/reject`,
  status: (id: string) => `/vault/arb-pairs/${encodeURIComponent(id)}`,
  cleanup: (id: string) => `/vault/arb-pairs/${encodeURIComponent(id)}/cleanup`,
  /** 홈 갭 카드 시세(공개 조회, 참고용). 쌍 경로(:id)와 겹치지 않게 따로 둔다 */
  gap: "/vault/arb-gap",
} as const;

/** 홈 갭 카드 시세: 두 거래소 SOL-PERP 표시 가격(mark). 참고 표시용이며 서명 값에 쓰지 않는다 */
const PositiveDec = z.string().regex(/^\d{1,12}(\.\d{1,12})?$/, "decimal").refine((s) => Number(s) > 0, "positive");
export const ArbGapResponse = z.strictObject({
  market: z.literal("SOL"),
  pacifica: PositiveDec,
  phoenix: PositiveDec,
  fetched_at: z.string().max(40),
});
export type ArbGapResponse = z.infer<typeof ArbGapResponse>;
