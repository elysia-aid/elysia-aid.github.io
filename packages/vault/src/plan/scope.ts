import {
  ARB_POLICY,
  ARB_VENUE_CAPABILITIES,
  ArbPlanDraft,
  ArbRunParams,
  cexMarket,
  checkArbParams,
  computeArbWorstCase,
  isPhoenixVenue,
  microToUsdc,
  mulBpsFloor,
  requiredLimitClass,
  resolveStopMode,
  usdcToMicro,
  type ArbFailure,
  type ArbMode,
  type ArbPlanVenue,
  type ArbRunParamsInput,
  type ArbVenue,
  type ArbWorstCase,
} from "@elysia-aid/shared";
import { feeSolLamportsFor } from "./fee-sol.js";

/**
 * 계획 승인 화면(G4)의 위임장 범위 — 금고가 초안에서 **직접** 만든다(규칙 3, 이슈 #131 할 일 1).
 *
 * - 범위 칸: 기간, 마켓(연결된 거래소 쌍·최소 갭), 예산(누적 한도), 레버리지, 1회 주문 크기, 가격 허용 폭, 손절, 만료, 최대 손실.
 * - 초안에 없는 칸은 정책 값(ARB_POLICY)에 기본값이 정해진 칸만 채운다(허용 폭·손절 지정가 폭·1회 주문·한쪽 다리 대기·탈출 유예·진입 기간).
 *   그 밖의 칸(기간·마켓·예산·레버리지·손절 폭·최대 손실)이 하나라도 없으면 missing에 넣고 승인 버튼을 열지 않는다(규칙 12 막는 쪽 기본값).
 * - 거래소는 사용자가 연결한 거래소에서만 고른다(E-4). 연결되지 않았거나 자동 레그가 아직 막힌 거래소면 문제로 보인다.
 * - 다리 계정은 공유 계정이 기본이다(E-1: 사용자 개인 지갑·개인 계정을 함께 쓴다. 금고가 이 상품용으로 새로 만든 계정이 아니면 전용이 아니다).
 *   예외는 실제 CEX 키 다리(사용자 결정 2026-12-14): 사용자가 키 입력 단계에서 "이 실행만 쓰는 전용 서브계정의 키"라고 표시한 다리는 전용
 *   (account_scope "dedicated")이다. MEXC(손절 트리거 주문에 주문 ID 없음)는 언제나 전용이고 그 표시가 필수다(cex-keys.ts dedicatedRequired).
 *   Bybit은 표시(ctx.dedicated)가 있을 때만 전용, 기본 공유. 테스트 모드에서 MEXC를 대신하는 가상 거래소(mock-dex)는 CEX 키 다리가 아니라 공유 그대로다.
 *   공유 다리 수락은 금고 화면 체크(accepted)로만 정한다. 초안의 personal_reduction_accepted는 쓰지 않는다.
 * - 최악 손실은 computeArbWorstCase(정책 확정값)로 params에서 계산한다(서버가 준 숫자를 쓰지 않는다).
 */

/** 위임장 다리 거래소 대응(모드별). null = 이 모드에서 쓸 수 없음 */
const VENUE_MAP: Record<ArbPlanVenue, Record<ArbMode, ArbVenue | null>> = {
  phoenix: { test: "mock-phoenix", real: "phoenix" },
  pacifica: { test: "pacifica-testnet", real: "pacifica" },
  // 가상 거래소: 개발·테스트 모드에서만. 따로 보내는 손절(나) 가상 거래소라 공유 계정 다리로 쓸 수 있다
  virtual: { test: "mock-dex", real: null },
  // 실제 CEX(docs/cex-live-contract.md §1): Bybit은 테스트넷이 있고, MEXC 선물은 테스트넷이 없어 개발·테스트 모드에서 가상 거래소로 대신한다.
  // 대신하는 거래소는 따로 보내는 손절(나) 가상 거래소 mock-dex다: 다리가 공유 계정이라 붙인 손절 거래소(mock-cex-b)는 열 수 없다(shared_attached_stop)
  bybit: { test: "bybit-testnet", real: "bybit" },
  mexc: { test: "mock-dex", real: "mexc" },
};

/**
 * 사용자가 거래소에서 만든 거래 전용 키(CexTradeKey)를 승인 화면에 넣어 여는 다리(테스트넷 포함, 규칙 1 예외 1 "CEX").
 * 이 다리의 키는 금고가 만들지 않고(newLegTradeKey 아님), 봉인 전마다 D39 탐침(plan/cex-keys.ts)을 통과해야 한다. mock-cex-*는 아니다
 */
export const CEX_KEY_VENUES = ["bybit", "bybit-testnet", "mexc"] as const satisfies readonly ArbVenue[];
export type CexKeyVenue = (typeof CEX_KEY_VENUES)[number];
export function isCexKeyVenue(v: string | null | undefined): v is CexKeyVenue {
  return v !== null && v !== undefined && (CEX_KEY_VENUES as readonly string[]).includes(v);
}

/**
 * 자동 레그를 아직 열 수 없는 거래소(실제 상태). Pacifica는 수동 거래는 열려 있지만 enclave 서명 레그(E8)가 없다.
 * Phoenix 메인넷 칸은 enclave 서명 레그(E6)·기능표 확인 전이라 실제 모드에서 닫혀 있다(기능표 openIn이 거부한다).
 * Bybit·MEXC는 여기 넣지 않는다: 자동 레그는 enclave가 서명하고, 키는 승인 화면에서 사용자가 넣고 탐침으로 확인한다.
 */
const AUTO_LEG_BLOCKED: Partial<Record<ArbPlanVenue, "e8">> = { pacifica: "e8" };

export function planArbVenue(v: ArbPlanVenue, mode: ArbMode): ArbVenue | null {
  return VENUE_MAP[v][mode];
}

/**
 * 위임장 다리 마켓. 초안의 마켓(그 거래소 심볼)을 그대로 쓰되, 테스트 모드에서 MEXC를 대신하는 가상 거래소(mock-dex)는
 * 자기 심볼 "<자산>-PERP"를 쓴다(서버 TEST_FEEDS의 mock-dex 표: BTC-PERP·ETH-PERP). 자산이 없으면 초안 값(범위가 빠져 승인되지 않는다)
 */
export function planArbMarket(v: ArbPlanVenue, mode: ArbMode, market: string, asset: string | undefined): string {
  if (v === "mexc" && planArbVenue(v, mode) === "mock-dex" && asset !== undefined) return `${asset}-PERP`;
  return market;
}

/** 이 금고에 연결된 거래소(금고 자기 기록에서만 만든다: Phoenix는 위임 키 기록의 메인 지갑, Pacifica는 키 기록) */
export interface PlanConnected {
  phoenix: { authority: string } | null;
  pacifica: boolean;
  /** 가상 거래소: 개발·테스트 모드에서만 true */
  virtual: boolean;
  /**
   * Bybit·MEXC: 키를 금고에 미리 저장하지 않고 승인 화면에서 사용자가 넣는다(plan/cex-keys.ts). true면 그 거래소 다리를 받는다.
   * 없으면 연결 안 됨(예전 호출은 그대로 막힌다)
   */
  bybit?: boolean;
  mexc?: boolean;
}

export type PlanRowKey = "duration" | "markets" | "venues" | "budget" | "leverage" | "orderSize" | "tolerance" | "stop" | "expiry" | "maxLoss" | "entryRound";

export interface PlanRow {
  key: PlanRowKey;
  /** 정책 값으로 채운 칸 */
  fromPolicy: boolean;
  /** 초안에 없고 채울 수도 없는 칸 */
  missing: boolean;
}

export type PlanProblem =
  | { code: "draft_invalid" }
  | { code: "draft_expired" }
  | { code: "venue_not_connected"; venue: ArbPlanVenue }
  | { code: "venue_auto_blocked"; venue: ArbPlanVenue; issue: "e8" }
  | { code: "venue_unavailable"; venue: ArbPlanVenue }
  | { code: "oracle_unavailable" }
  /** CEX 다리의 마켓이 마켓 표(cex-markets.ts)에 없거나 계획 자산과 다르다(enclave가 열지 않는 마켓) */
  | { code: "market_unknown"; venue: ArbPlanVenue; market: string }
  | { code: "params"; failures: ArbFailure[] }
  | { code: "worst_case"; reason: string };

export interface PlanLegView {
  index: 0 | 1;
  venue: ArbPlanVenue;
  arbVenue: ArbVenue | null;
  market: string;
  side: "long" | "short";
  /** 공유 계정 다리(개인 포지션 감소 고지·수락 대상). false면 전용 계정(위임장 account_scope "dedicated") */
  shared: boolean;
  /** 전용 계정이어야만 여는 다리(MEXC 실제 키 다리, 사용자 결정 2026-12-14). 키 입력 단계의 전용 서브계정 체크가 필수다 */
  dedicatedRequired: boolean;
  /** 금고 화면에서 사용자가 체크했는지 */
  accepted: boolean;
  /** 사용자가 넣는 CEX 거래 키로 여는 다리인지(isCexKeyVenue) */
  cexKey: boolean;
}

export interface PlanScope {
  draft: ArbPlanDraft | null;
  legs: PlanLegView[];
  rows: PlanRow[];
  /** 빠진 칸(하나라도 있으면 승인 불가) */
  missing: PlanRowKey[];
  problems: PlanProblem[];
  /** 범위가 모두 있고 문제가 없을 때만 */
  params: ArbRunParams | null;
  /** 모양이 맞는 params(문제가 있어도 표시용으로 만든다). 빠진 칸이 있으면 null */
  draftParams: ArbRunParamsInput | null;
  worst: ArbWorstCase | null;
  /** 예산(두 다리 명목 예산 합, USDC) */
  budgetUsdc: string | null;
  /** 실행 키로 보낼 수수료 SOL(lamports, Phoenix 다리가 있을 때) */
  feeSolLamports: bigint | null;
  /** 최소 갭(%) 표시 값 */
  minGapPct: string | null;
  /** 승인할 수 있는가: 빠진 칸·문제가 없고, 공유 다리를 모두 금고 화면에서 수락함(CEX 키 입력·탐침은 따로: cexLegs) */
  approvable: boolean;
  /** 사용자가 CEX 거래 키를 넣고 탐침을 통과해야 하는 다리 번호 */
  cexLegs: (0 | 1)[];
}

/** 봉인 전 검토용 수수료 지불자 자리(시스템 프로그램 주소). 실제 값은 승인 때 금고가 만든 실행 키 공개키로 바꾼다 */
export const REVIEW_FEE_PAYER_PLACEHOLDER = "11111111111111111111111111111111";

const bpsToPct = (bps: number) => {
  const s = (bps / 100).toFixed(2);
  return s.replace(/\.?0+$/, "");
};

export interface PlanScopeCtx {
  mode: ArbMode;
  nowS: number;
  connected: PlanConnected;
  /** 다리별 공유 계정 수락(금고 화면 체크). 다른 출처의 값을 넣지 않는다 */
  accepted: readonly [boolean, boolean];
  /** Phoenix 다리의 수수료 지불자(= 승인 때 만든 실행 키 공개키). 검토 때는 비워 둔다 */
  feePayers?: readonly [string | null, string | null];
  /** 위임장 발급 시각(승인 때). 검토 때는 nowS */
  issuedAtS?: number;
  /**
   * 다리별 "전용 서브계정" 표시(금고 키 입력 단계의 사용자 체크, 사용자 결정 2026-12-14). 실제 CEX 키 다리에만 쓴다(그 밖 다리는 무시).
   * MEXC 다리는 이 값과 상관없이 전용이다. 다른 출처의 값을 넣지 않는다
   */
  dedicated?: readonly [boolean, boolean];
}

/** 초안 → 위임장 범위. 초안 모양이 틀리면 draft null과 draft_invalid */
export function buildPlanScope(raw: unknown, ctx: PlanScopeCtx): PlanScope {
  const parsed = ArbPlanDraft.safeParse(raw);
  const empty: PlanScope = {
    draft: null,
    legs: [],
    rows: [],
    missing: [],
    problems: [{ code: "draft_invalid" }],
    params: null,
    draftParams: null,
    worst: null,
    budgetUsdc: null,
    feeSolLamports: null,
    minGapPct: null,
    approvable: false,
    cexLegs: [],
  };
  if (!parsed.success) return empty;
  const d = parsed.data;
  const problems: PlanProblem[] = [];
  if (Date.parse(d.expires_at) <= ctx.nowS * 1000) problems.push({ code: "draft_expired" });

  const missing: PlanRowKey[] = [];
  const need = <T>(v: T | undefined, key: PlanRowKey): v is T => {
    if (v === undefined) {
      if (!missing.includes(key)) missing.push(key);
      return false;
    }
    return true;
  };
  const policy = ARB_POLICY;

  // 다리: 연결된 거래소만, 자동 레그가 열린 거래소만
  const legs: PlanLegView[] = (d.legs ?? []).map((l, i) => {
    const arbVenue = planArbVenue(l.venue, ctx.mode);
    const market = planArbMarket(l.venue, ctx.mode, l.market, d.asset);
    const cexKey = isCexKeyVenue(arbVenue);
    // 실제 CEX 키 다리만 사용자 표시로 전용이 될 수 있다. 주문 ID 없는 손절 거래소(MEXC)는 언제나 전용
    const dedicatedRequired = cexKey && ARB_VENUE_CAPABILITIES[arbVenue].stopsWithoutClientId === true;
    const dedicated = cexKey && (dedicatedRequired || ctx.dedicated?.[i] === true);
    return { index: i as 0 | 1, venue: l.venue, arbVenue, market, side: l.side, shared: !dedicated, dedicatedRequired, accepted: ctx.accepted[i] === true, cexKey };
  });
  need(d.legs, "venues");
  for (const l of legs) {
    const connected = l.venue === "phoenix" ? ctx.connected.phoenix !== null : ctx.connected[l.venue] === true;
    if (!connected) problems.push({ code: "venue_not_connected", venue: l.venue });
    const blocked = AUTO_LEG_BLOCKED[l.venue];
    if (blocked) problems.push({ code: "venue_auto_blocked", venue: l.venue, issue: blocked });
    else if (l.arbVenue === null) problems.push({ code: "venue_unavailable", venue: l.venue });
  }
  need(d.asset, "markets");
  need(d.min_gap_bps, "markets");
  need(d.duration_s, "duration");
  need(d.margin_budget_usdc, "budget");
  need(d.leverage, "leverage");
  need(d.stop_bps, "stop");
  need(d.max_loss_usdc, "maxLoss");

  // CEX 다리의 마켓은 초안의 거래소 심볼을 마켓 표(cex-markets.ts, enclave 빌드에 고정)에서 찾는다. 없거나 자산이 다르면 열지 않는다
  const cexMarkets = legs.map((l) => (isCexKeyVenue(l.arbVenue) ? (cexMarket(l.arbVenue, l.market) ?? null) : null));
  legs.forEach((l, i) => {
    if (!l.cexKey) return;
    const m = cexMarkets[i];
    if (!m || (d.asset !== undefined && m.base !== d.asset)) problems.push({ code: "market_unknown", venue: l.venue, market: l.market });
  });
  // 오라클: 개발·테스트 모드는 테스트 오라클 피드. 실제 모드는 CEX 마켓 표의 Pyth 피드(서버 oracleFeedFor와 같은 표, 계약 §4)이고,
  // 두 다리가 모두 표의 CEX 마켓이며 같은 피드일 때만 정한다. 그 밖(Phoenix·Pacifica 실제 다리 등)은 피드 표가 없다(막는 쪽)
  // 개발·테스트 모드라도 마켓 표의 CEX 다리(Bybit 테스트넷)가 있으면 그 표의 Pyth 피드다: enclave는 그 다리의 피드가 마켓 표 피드여야 열고
  // (enclave-rules openNow), BAS도 열기 가격을 표 피드로 받는다(live-book draftFeed). 로컬 리허설은 이 피드를 시험 오라클이 서명한다(docs/cex-rehearsal.md)
  let feed: string | null = null;
  const testCexFeeds = [...new Set(cexMarkets.filter((m) => m !== null).map((m) => (m!.base === d.asset ? m!.pythFeed : null)))];
  if (d.asset !== undefined) {
    if (ctx.mode === "test" && testCexFeeds.length === 0) feed = `test:${d.asset}-USD`;
    else if (ctx.mode === "test") feed = testCexFeeds.length === 1 && testCexFeeds[0] !== null ? testCexFeeds[0] : null;
    else if (legs.length === 2 && cexMarkets.every((m) => m !== null && m.base === d.asset) && cexMarkets[0]!.pythFeed === cexMarkets[1]!.pythFeed) feed = cexMarkets[0]!.pythFeed;
  }
  if (d.asset !== undefined && feed === null && !problems.some((p) => p.code === "market_unknown")) problems.push({ code: "oracle_unavailable" });

  const rows: PlanRow[] = [
    { key: "duration", fromPolicy: false, missing: missing.includes("duration") },
    { key: "markets", fromPolicy: false, missing: missing.includes("markets") },
    { key: "venues", fromPolicy: false, missing: missing.includes("venues") },
    { key: "budget", fromPolicy: false, missing: missing.includes("budget") },
    { key: "leverage", fromPolicy: false, missing: missing.includes("leverage") },
    { key: "orderSize", fromPolicy: d.max_order_notional_usdc === undefined, missing: false },
    { key: "tolerance", fromPolicy: d.price_tolerance_bps === undefined, missing: false },
    { key: "stop", fromPolicy: d.stop_limit_tolerance_bps === undefined, missing: missing.includes("stop") },
    { key: "expiry", fromPolicy: d.exit_grace_s === undefined, missing: missing.includes("duration") },
    { key: "maxLoss", fromPolicy: false, missing: missing.includes("maxLoss") },
    { key: "entryRound", fromPolicy: true, missing: false },
  ];

  const minGapPct = d.min_gap_bps !== undefined ? bpsToPct(d.min_gap_bps) : null;
  let draftParams: ArbRunParamsInput | null = null;
  let budgetUsdc: string | null = null;
  let feeSolLamports: bigint | null = null;
  if (missing.length === 0 && feed !== null && legs.every((l) => l.arbVenue !== null)) {
    const leverage = d.leverage!;
    const margin = d.margin_budget_usdc!;
    // 명목 예산 = 증거금 × 레버리지(정책 상한으로 자른 값). 1회 주문은 정책 비율(명목의 25%) 이하로
    const notionalMicro = usdcToMicro(margin) * BigInt(Math.min(leverage, policy.maxLeverage));
    const notional = microToUsdc(notionalMicro);
    const maxOrder = d.max_order_notional_usdc ?? microToUsdc(mulBpsFloor(notionalMicro, policy.maxOrderBpsOfNotional));
    const issued = ctx.issuedAtS ?? ctx.nowS;
    const entryExpires = issued + d.duration_s!;
    const arbLegs = legs.map((l) => {
      const venue = l.arbVenue!;
      const stop = resolveStopMode(venue) ?? "separate";
      const leg: ArbRunParamsInput["legs"][number] = {
        venue,
        market: l.market,
        instrument: "perp",
        side: l.side,
        oracle_feed_id: feed,
        margin_budget_usdc: margin,
        notional_budget_usdc: notional,
        max_order_notional_usdc: maxOrder,
        stop_mode: stop,
        account_scope: l.shared ? "shared" : "dedicated",
        // 공유 다리는 금고 화면 체크로만(초안 값 무시). 전용 다리는 개인 포지션 감소 고지 대상이 아니다
        personal_reduction_accepted: l.shared ? l.accepted : false,
      };
      return leg;
    }) as [ArbRunParamsInput["legs"][number], ArbRunParamsInput["legs"][number]];
    const limitClass = requiredLimitClass(arbLegs) ?? "small";
    draftParams = {
      legs: arbLegs,
      leverage,
      price_tolerance_bps: d.price_tolerance_bps ?? { entry: policy.maxEntryPriceToleranceBps, exit: policy.maxExitPriceToleranceBps },
      stop: { price_bps: d.stop_bps!, limit_tolerance_bps: d.stop_limit_tolerance_bps ?? policy.maxStopLimitToleranceBps, run_loss_limit_usdc: d.max_loss_usdc! },
      window: { entry_start_s: issued, entry_expires_s: entryExpires, exit_expires_s: entryExpires + (d.exit_grace_s ?? policy.maxExitGraceSec) },
      reentry_max: 0,
      entry_window_s: policy.maxEntryRoundWindowSec,
      one_leg_wait_s: d.one_leg_wait_s ?? policy.maxOneLegWaitSec,
      limit_class: limitClass,
    };
    budgetUsdc = microToUsdc(notionalMicro * 2n);
    // Phoenix 다리: 메인 지갑(금고 기록)·수수료 지불자(실행 키)·보낼 수수료 SOL
    if (arbLegs.some((l) => isPhoenixVenue(l.venue))) feeSolLamports = feeSolLamportsFor(draftParams);
    arbLegs.forEach((l, i) => {
      if (!isPhoenixVenue(l.venue) || !ctx.connected.phoenix) return;
      l.phoenix_account = {
        authority: ctx.connected.phoenix.authority,
        trader_pda_index: 0,
        fee_payer: ctx.feePayers?.[i] ?? REVIEW_FEE_PAYER_PLACEHOLDER,
        ...(feeSolLamports !== null ? { fee_sol_sent_lamports: feeSolLamports.toString() } : {}),
      };
    });
  }

  let params: ArbRunParams | null = null;
  let worst: ArbWorstCase | null = null;
  if (draftParams) {
    const p = ArbRunParams.safeParse(draftParams);
    if (!p.success) problems.push({ code: "params", failures: [] });
    else {
      // 수락 체크 전에도 다른 문제를 보이도록 수락은 따로 본다(수락 없음은 approvable에서 막는다)
      const forCheck = { ...p.data, legs: p.data.legs.map((l) => ({ ...l, personal_reduction_accepted: true })) as typeof p.data.legs };
      const c = checkArbParams(forCheck, { mode: ctx.mode });
      if (!c.ok) problems.push({ code: "params", failures: [...new Set(c.reasons.map((r) => r.code))] });
      else {
        const w = computeArbWorstCase(forCheck, ctx.mode);
        if (!w.ok) problems.push({ code: "worst_case", reason: w.reason });
        else worst = w.value;
        if (problems.length === 0) params = p.data;
      }
    }
  }
  const allAccepted = legs.length === 2 && legs.every((l) => !l.shared || l.accepted);
  // 마지막으로 실제 수락 값 그대로 다시 검사한다(수락이 빠진 다리는 personal_reduction_not_accepted로 열리지 않는다)
  if (params && !checkArbParams(params, { mode: ctx.mode }).ok) params = null;
  return {
    draft: d,
    legs,
    rows,
    missing,
    problems,
    params,
    draftParams,
    worst,
    budgetUsdc,
    feeSolLamports,
    minGapPct,
    approvable: missing.length === 0 && problems.length === 0 && params !== null && allAccepted,
    cexLegs: legs.filter((l) => l.cexKey).map((l) => l.index),
  };
}
