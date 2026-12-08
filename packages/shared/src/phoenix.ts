import { z } from "zod";
import { sha256 } from "@noble/hashes/sha256";
import { ApprovalId } from "./approval.js";
import { CanonicalDecimal, decimalToUnits, microToUsdc, usdcToMicro } from "./arb-decimal.js";
import { ArbCleanupInfo } from "./arb-cleanup.js";
import { base58Encode, pacificaClientOrderId, parsePacificaClientOrderId, type PacificaCidFields } from "./pacifica.js";
import {
  base64ToBytes,
  bytesEqual,
  bytesToBase64,
  compileLegacyMessage,
  computeBudgetInstructions,
  findProgramAddress,
  isSolanaPubkey,
  parseTransaction,
  pubkeyBytes,
  serializeTransaction,
  systemTransferInstruction,
  verifySolanaSignature,
  type SolanaInstruction,
} from "./solana-tx.js";
import { checkWalletAdditions } from "./solana-wallet-additions.js";

/**
 * Phoenix(Solana perp DEX) 수동 주문 — 주문마다 금고 승인(이슈 #100, docs/arb-solana-phoenix-delegate.md P6, 사용자 결정 2026-12-07).
 *
 * 금고와 서버가 같은 코드로 같은 트랜잭션 바이트를 만든다(규칙 2·3).
 * - 금고는 승인 `params`와 금고가 아는 값(메인 지갑, 위임 키, 트레이더 계정 번호)으로 트랜잭션 전체를 스스로 만든다.
 *   밖에서 받는 값은 recent blockhash와 현재 슬롯뿐이다(서버가 주고, 금고는 모양을 검사하고 슬롯을 화면에 보인다).
 * - 서버는 같은 함수로 다시 만들어 받은 메시지와 바이트가 같은지 보고, 서명을 검증한 뒤에만 보낸다(Solana판 parseAndCompare).
 *   메인 지갑이 서명하는 트랜잭션만 예외로, 지갑이 덧붙인 Lighthouse 보호 명령은 checkWalletAdditions 규칙 안에서 허용한다(#117, solana-wallet-additions.ts).
 * - **만드는 명령은 둘뿐이다**: 위임 키가 서명하는 IOC 주문(PlaceMarketOrder, 지정가 한도 필수)과
 *   메인 지갑이 서명하는 위임 설정·해지(DelegateTrader). 담보 이동·스왑·에스크로·Permission·빌더 수수료(Flight) 경유 주문은 만들지 않는다
 *   (사용자 결정 2026-12-07 3번). 지금 수동 진입은 IOC뿐이라 호가에 남는 주문이 없으므로 취소 명령도 만들지 않는다.
 *
 * 명령 형식 근거: 공개 npm 패키지 `@ellipsis-labs/rise@0.13.0`(2026-12-04 배포)의 소스를 읽기만 했다(런타임 의존성 아님, 사용자 결정 4번).
 * - 판별자: sha256("global:<이름>") 앞 8바이트 (src/core/discriminants.ts)
 * - PlaceMarketOrder: 판별자 + [2](IOC) + ImmediateOrCancelOrderPacket (src/core/ixBuilders/PlaceMarketOrder/codec.ts, src/primitives/OrderPacket/codec.ts)
 * - 계정 순서: program, log authority, global configuration(쓰기), 서명자, 트레이더 계정, perp asset map, global trader index…,
 *   active trader buffer…, orderbook, spline collection (src/core/ixBuilders/PlaceMarketOrder/ix.ts)
 * - DelegateTrader: 판별자만, 계정 program, log authority, global configuration(읽기), 지갑(서명), 트레이더 계정, 새 위임 키(읽기)
 * - 트레이더 계정 PDA: ["trader", 지갑, [pda 번호], [서브계정 번호]], spline: ["spline", orderbook] (src/pdas.ts)
 * - 트레이더 계정 구조: 판별자 8, sequence 16, key 32, authority 32(56~88), state 16, padding 8, maxPositions 4,
 *   preference bits 4(116~120), position authority 32(120~152), splines 2, pda 번호 1(154), 서브계정 번호 1(155) (src/accounts/Trader/codec.ts)
 * Phoenix 프로그램 소스·IDL은 공개돼 있지 않아 실제 프로그램이 이 바이트를 받는지는 메인넷 첫 주문(사람)으로만 확인된다.
 */

export const PHOENIX_PROGRAM_ID = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
/** PDA ["log"] (테스트에서 유도 결과와 같은지 확인한다) */
export const PHOENIX_LOG_AUTHORITY = "GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS";
/** PDA ["global"] */
export const PHOENIX_GLOBAL_CONFIGURATION = "2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ";

/**
 * Phoenix 프로그램 배치: 프로그램 ID와 그 PDA(log authority·global configuration). 메인넷은 아래 값이다.
 * 가상 Phoenix(mock-phoenix, phoenix-mock.ts)는 메인넷에 없는 가짜 프로그램 ID를 써서, 개발·테스트 모드에서 서명한 메시지가
 * 메인넷 Phoenix에서 실행될 수 없게 한다(규칙 11). 명령 바이트를 만드는 코드는 두 배치가 같은 한 벌이다(이슈 #157)
 */
export interface PhoenixDeployment {
  programId: string;
  logAuthority: string;
  globalConfiguration: string;
}
export const PHOENIX_MAINNET_DEPLOYMENT: PhoenixDeployment = Object.freeze({
  programId: PHOENIX_PROGRAM_ID,
  logAuthority: PHOENIX_LOG_AUTHORITY,
  globalConfiguration: PHOENIX_GLOBAL_CONFIGURATION,
});

const utf8 = (s: string) => new TextEncoder().encode(s);
const disc = (s: string) => sha256(utf8(s)).slice(0, 8);
export const PHOENIX_DISCRIMINATORS = Object.freeze({
  placeMarketOrder: disc("global:place_market_order"),
  delegateTrader: disc("global:delegate_trader"),
  traderAccount: disc("account:trader"),
});

// ── 소액 상한(서버와 금고가 같은 값을 쓴다, 사용자 결정 2026-12-07 6번) ──
/** 주문당 명목가 상한(USDC). 명목가 = 수량 × 지정가 */
export const PHOENIX_MAX_ORDER_NOTIONAL_USDC = "100";
/** 하루(UTC) 누적 명목가 상한(USDC) */
export const PHOENIX_MAX_DAILY_NOTIONAL_USDC = "300";
/** 주문 만료: 받은 슬롯 + 이 값(약 60초). 진입은 IOC만 */
export const PHOENIX_LAST_VALID_SLOT_WINDOW = 150;
/** 거래 계정은 크로스(서브계정 0)만 쓴다. 이 상품 전용 트레이더 계정 번호(pda index)를 사용자가 고른다(P3) */
export const PHOENIX_SUBACCOUNT_INDEX = 0;

/**
 * 수수료 지불자 방식(사용자 결정 2026-12-07 2번, 같은 날 추가 결정: (나)·(다)를 고려해 개발).
 * - main_wallet (가): 사용자 메인 지갑이 내고 주문마다 함께 서명한다. 지갑 확장이 있는 브라우저에서만 된다.
 * - delegate (나): 금고의 위임 키가 내고 혼자 서명한다. 메인 지갑 서명이 필요 없어 폰(iOS 포함) 금고만으로 주문한다.
 *   위임 키에 수수료용 SOL을 조금 둔다. 금고는 위임 키로 SOL 이체를 만들지 않는다(키가 새면 그 SOL은 잃을 수 있다).
 * - sponsor (다): 표의 sponsor_fee_payers에 있는 대납 키가 내고, 서버가 재검증 뒤 그 칸에 서명한다.
 *   서버가 지갑 개인키를 갖게 되므로(규칙 5) 사람이 규칙과의 관계를 정하기 전에는 목록을 비워 둔다(지금 비어 있음 → 꺼짐).
 * 승인 요청의 fee_payer가 어느 방식인지는 금고·서버가 같은 함수(phoenixFeePayerMode)로 판단한다.
 */
export type PhoenixFeePayerMode = "main_wallet" | "delegate" | "sponsor";
export const PHOENIX_FEE_PAYER_MODES: readonly PhoenixFeePayerMode[] = Object.freeze(["main_wallet", "delegate", "sponsor"]);

// ── 메인넷 표(사람이 채운다) ─────────────────────────────────────────

export interface PhoenixMarket {
  /** 기초자산 이름(예: "SOL"). 승인 요청의 market 값 */
  symbol: string;
  /** 마켓(orderbook) 계정 주소 */
  orderbook: string;
  /** 가격 1틱의 크기(기초자산 1개당 USDC, 정규 10진수) */
  tick_size_usdc: string;
  /** 수량 1 lot의 크기(기초자산 개수, 정규 10진수) */
  base_lot_size: string;
  /**
   * 주문당 수량 절대 상한(기초자산 개수). 명목가 상한(수량×지정가)은 매수에만 실제 금액 상한이 된다:
   * IOC 매도의 지정가는 최저가라 지정가를 아주 낮게 두면 명목가가 작아 보여도 큰 수량이 시장가로 팔린다.
   * 그래서 수량을 따로 묶는다. 사람이 "상한 × 현재가 ≈ 주문당 명목가 상한" 정도로 정한다.
   */
  max_base_size: string;
  /**
   * 기준가 상한(기초자산 1개당 USDC). 소액 상한(주문당·하루)에 넣는 금액을 정한다(리뷰 2회차):
   * 매수는 수량×지정가, 매도는 수량×이 값(매도 지정가는 최저가라 실제 체결가를 묶지 못하므로). 매수 지정가가 이 값을 넘으면 거부한다.
   * 사람이 현재가보다 넉넉히 높게 정하고, 시세가 이 값에 다가가면 표를 갱신한다(그때까지 매수는 막히는 쪽).
   */
  max_price_usdc: string;
}

export interface PhoenixMainnetTable {
  perp_asset_map: string;
  /** global trader index 계정들(머리, 그 뒤 arena들. 순서 그대로) */
  global_trader_index: readonly string[];
  /** active trader buffer 계정들(머리, 그 뒤 arena들. 순서 그대로) */
  active_trader_buffer: readonly string[];
  markets: readonly PhoenixMarket[];
  /**
   * 대납(sponsor, 수수료 방식 (다)) 수수료 지불자 공개키. 금고는 이 목록에 있는 키만 대납 지불자로 받는다(서버가 아무 키나 넣지 못하게).
   * 비어 있으면 (다)는 꺼진다. 넣으려면 사람이 규칙 1·5와의 관계를 정한다.
   */
  sponsor_fee_payers: readonly string[];
  /** 어디서 언제 확인했는지(사람이 적는다) */
  source: string;
}

/**
 * Phoenix 메인넷 계정·마켓 표(2026-12-07, SOL 한 마켓, 이슈 #107). 개발 에이전트는 메인넷을 부르지 않으므로 사람·운영 세션이 채웠다.
 * 표가 비어 있으면(null) 서버는 주문 요청을 만들지 않고 금고도 서명하지 않는다(막는 쪽 기본값). 실제 모드 스위치(PHOENIX_LIVE 등) 없이는 이 표만으로 열리지 않는다.
 * 값은 공식 문서·SDK 소스에 고정돼 있지 않고 체인 계정에서만 읽힌다(이슈 #107). 사람이 `scripts/phoenix-table-check.mjs`로 후보를 만들고,
 * 다른 사람이 같은 스크립트로 대조한 뒤 채운다(docs/phoenix-live-checklist.md 2단계 "두 사람 확인", 해석·대조는 phoenix-table.ts).
 * 마켓 주소와 틱·lot 크기는 금고가 서버를 믿지 않고 이 표로 수량·가격을 바꾸므로, 틀리면 다른 크기의 주문이 나간다. 사람이 리뷰한다.
 */
export const PHOENIX_MAINNET_TABLE: PhoenixMainnetTable | null = {
  perp_asset_map: "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC",
  global_trader_index: ["HCrPXLByGqRh2szQi3gj7oRdRVBNi1gccAyn4CQCT3HK"],
  active_trader_buffer: ["2U32rSzzrQS3eVmGHsnbw5kcqKF3wQXpHGd3hMq5YJok"],
  markets: [
    {
      symbol: "SOL",
      orderbook: "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2",
      tick_size_usdc: "0.01",
      base_lot_size: "0.01",
      // 사용자 결정 2026-12-07(SOL ≈ 62 USDC): 주문당 1.5 SOL(≈93 USDC), 기준가 상한 100 USDC(매도는 주문당 1.0 SOL까지). 시세가 100에 다가가면 갱신한다
      max_base_size: "1.5",
      max_price_usdc: "100",
    },
  ],
  sponsor_fee_payers: [],
  source:
    "1) Solana mainnet getAccountInfo (confirmed, slots 478561502-478561504) at 2026-12-07T10:58:32Z via scripts/phoenix-table-check.mjs (운영 세션, Alchemy RPC). " +
    "2) 독립 대조: Phoenix 공개 REST perp-api.phoenix.trade /v1/view/exchange/keys(perpAssetMap·globalTraderIndex·activeTraderBuffer), /v1/view/exchange markets[17].marketPubkey(SOL), /v1/view/markets SOL units(tickSizeInQuoteLotsPerBaseLot 100, baseLotsDecimals 2) — 모두 일치(2026-12-07). " +
    "상한 값은 사용자 결정 2026-12-07. 이슈 #107",
};

const PositiveDecimal = CanonicalDecimal.refine((s) => /[1-9]/.test(s), "must be > 0");
const Pubkey = z.string().refine(isSolanaPubkey, "solana public key");

/** 표가 형식에 맞는지(틀린 곳 목록). 서버 시작과 테스트에서 본다 */
export function phoenixTableProblems(t: PhoenixMainnetTable): string[] {
  const out: string[] = [];
  const pk = (v: unknown, where: string) => {
    if (!isSolanaPubkey(v)) out.push(`${where}: not a public key`);
  };
  pk(t.perp_asset_map, "perp_asset_map");
  if (!t.global_trader_index.length) out.push("global_trader_index: empty");
  if (!t.active_trader_buffer.length) out.push("active_trader_buffer: empty");
  t.global_trader_index.forEach((a, i) => pk(a, `global_trader_index[${i}]`));
  t.active_trader_buffer.forEach((a, i) => pk(a, `active_trader_buffer[${i}]`));
  if (!t.markets.length) out.push("markets: empty");
  const seen = new Set<string>();
  for (const m of t.markets) {
    if (!/^[A-Z0-9]{1,20}$/.test(m.symbol)) out.push(`market ${m.symbol}: bad symbol`);
    if (seen.has(m.symbol)) out.push(`market ${m.symbol}: duplicate`);
    seen.add(m.symbol);
    pk(m.orderbook, `market ${m.symbol} orderbook`);
    if (!PositiveDecimal.safeParse(m.tick_size_usdc).success) out.push(`market ${m.symbol}: bad tick_size_usdc`);
    if (!PositiveDecimal.safeParse(m.base_lot_size).success) out.push(`market ${m.symbol}: bad base_lot_size`);
    if (!PositiveDecimal.safeParse(m.max_base_size).success) out.push(`market ${m.symbol}: bad max_base_size`);
    if (!PositiveDecimal.safeParse(m.max_price_usdc).success) out.push(`market ${m.symbol}: bad max_price_usdc`);
  }
  t.sponsor_fee_payers.forEach((a, i) => pk(a, `sponsor_fee_payers[${i}]`));
  if (!t.source.trim()) out.push("source: empty");
  return out;
}

/**
 * 승인 요청의 수수료 지불자가 어느 방식인지. 허용하지 않는 지불자면 null(금고는 서명하지 않고 서버는 만들지 않는다).
 * 대납은 표의 sponsor_fee_payers에 있고 authority·delegate와 다른 키만.
 */
export function phoenixFeePayerMode(a: { fee_payer: string; authority: string; delegate: string }, table: PhoenixMainnetTable | null): PhoenixFeePayerMode | null {
  if (a.fee_payer === a.authority) return "main_wallet";
  if (a.fee_payer === a.delegate) return "delegate";
  if (table?.sponsor_fee_payers.includes(a.fee_payer)) return "sponsor";
  return null;
}

export function phoenixMarket(t: PhoenixMainnetTable | null, symbol: string): PhoenixMarket | null {
  return t?.markets.find((m) => m.symbol === symbol) ?? null;
}

// ── 승인 요청 ─────────────────────────────────────────────────────────

export const PhoenixOrderParams = z.strictObject({
  market: z.string().regex(/^[A-Z0-9]{1,20}$/),
  side: z.enum(["buy", "sell"]),
  /** 수량(기초자산 개수) */
  size: PositiveDecimal,
  /** 지정가(기초자산 1개당 USDC). IOC 한도: 매수는 이 값 이하, 매도는 이 값 이상에서만 체결 */
  limit_price: PositiveDecimal,
  time_in_force: z.literal("IOC"),
  reduce_only: z.boolean(),
  /** u128 10진수. 승인 ID에서 만든다(phoenixClientOrderId) */
  client_order_id: z.string().regex(/^[1-9]\d{0,37}$/),
});
export type PhoenixOrderParams = z.infer<typeof PhoenixOrderParams>;

/**
 * 이 상품이 쓰는 Phoenix 트레이더 계정 번호(pda index). Phoenix는 지금 지갑당 계정 하나(0번)만 쓸 수 있다(실거래 피드백 2026-12-08, #123).
 * 금고·서버 API는 이 값만 받는다. 아래 메시지 빌더(phoenixTraderAccount 등)는 계산 함수라 다른 번호도 계산한다.
 */
export const PHOENIX_TRADER_PDA_INDEX = 0 as const;

export const PhoenixOrderApproval = z
  .strictObject({
    approval_id: ApprovalId,
    exchange: z.literal("phoenix"),
    network: z.literal("mainnet"),
    kind: z.literal("order"),
    created_at: z.iso.datetime(),
    expires_at: z.iso.datetime(),
    intent_text: z.string().max(500).optional(),
    /** 메인 지갑(트레이더 계정 주인) */
    authority: Pubkey,
    /** 위임 키(금고가 만든 position authority) */
    delegate: Pubkey,
    trader_pda_index: z.number().int().min(0).max(255),
    /** 수수료 지불자: authority(가) · delegate(나) · 표의 대납 키(다). phoenixFeePayerMode */
    fee_payer: Pubkey,
    params: PhoenixOrderParams,
    /** 아비트리지 "남은 다리 정리" 주문이면 정리 정보(서명 값 아님, 금고 표시·대조용, 이슈 #170) */
    arb_cleanup: ArbCleanupInfo.optional(),
  })
  .refine((r) => Date.parse(r.expires_at) > Date.parse(r.created_at), { message: "expires_at must be after created_at", path: ["expires_at"] });
export type PhoenixOrderApproval = z.infer<typeof PhoenixOrderApproval>;

/** 승인 ID → client order id(u128 10진수). sha256 앞 15바이트(2^120 미만), 0이면 1 */
export function phoenixClientOrderId(approvalId: string): string {
  const h = sha256(utf8(approvalId)).slice(0, 15);
  let v = 0n;
  for (const b of h) v = (v << 8n) | BigInt(b);
  return (v === 0n ? 1n : v).toString();
}

const U64_MAX = (1n << 64n) - 1n;
const SCALE = 10n ** 18n;

// ── 실행 주문 ID(사람 없이 도는 실행, 이슈 #157) ────────────────────────

/**
 * 실행 주문 ID(u128 10진수). 128비트 배치는 Pacifica 실행 UUID(pacificaClientOrderId: 실행 해시·위임장 일련번호·종류·손절 세대·꼬리)와
 * 같은 한 벌이고, Phoenix client order id가 u128이라 그 16바이트를 10진수로 쓴다.
 * 수동 주문 ID(phoenixClientOrderId, 승인 ID의 해시, 2^120 미만)도 우연히 이 배치로 읽힐 수 있다. 그래서 enclave는 모양만으로
 * 실행 주문이라고 보지 않고, 취소·손절 재서명은 이 실행이 서명한 ID(서명 기록)에만 한다(공유 계정의 사람 주문을 건드리지 않게, 규칙 12).
 */
export function phoenixRunClientOrderId(f: PacificaCidFields): string {
  return BigInt(`0x${pacificaClientOrderId(f).replace(/-/g, "")}`).toString();
}

/** 실행 주문 ID 해석. 정규 10진수(앞자리 0 없음), u128 범위, 실행 UUID 배치가 아니면 null */
export function parsePhoenixRunClientOrderId(cid: unknown): PacificaCidFields | null {
  if (typeof cid !== "string" || !/^[1-9]\d{0,38}$/.test(cid)) return null;
  const v = BigInt(cid);
  if (v >= 1n << 128n) return null;
  const h = v.toString(16).padStart(32, "0");
  return parsePacificaClientOrderId(`${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`);
}

export interface PhoenixOrderAmounts {
  priceInTicks: bigint;
  numBaseLots: bigint;
  /** 명목가(마이크로 USDC, 올림) = 수량 × 지정가. 표시용 */
  notionalMicro: bigint;
  /**
   * 소액 상한에 넣는 금액(마이크로 USDC, 올림). 매수 = 수량 × 지정가, 매도 = 수량 × 표의 기준가 상한.
   * 서버(하루 사용량)·금고(자체 장부)가 모두 이 값을 쓴다
   */
  capMicro: bigint;
}

const toMicroCeil = (priceUnits: bigint, sizeUnits: bigint): bigint => {
  // price·size는 10^-18 단위 → 곱은 10^-36 USDC. 마이크로(10^-6)로 올림
  const div = (SCALE * SCALE) / 1_000_000n;
  return (priceUnits * sizeUnits + div - 1n) / div;
};

/** 가격(기초자산 1개당 USDC)을 틱 수로. 틱의 양의 배수가 아니면 예외(반올림해서 다른 값에 서명하지 않게). 손절 트리거·지정가에도 쓴다 */
export function phoenixPriceTicks(price: string, m: PhoenixMarket): bigint {
  const p = decimalToUnits(price);
  const tick = decimalToUnits(m.tick_size_usdc);
  if (tick <= 0n) throw new Error("phoenix: market table has a zero tick size");
  if (p <= 0n || p % tick !== 0n) throw new Error(`가격이 틱 크기(${m.tick_size_usdc} USDC)의 양의 배수가 아닙니다.`);
  const ticks = p / tick;
  if (ticks > U64_MAX) throw new Error("phoenix: price out of range");
  return ticks;
}

/** 수량(기초자산 개수)을 lot 수로. lot의 양의 배수가 아니거나 주문당 수량 상한을 넘으면 예외. 손절 수량에도 쓴다 */
export function phoenixBaseLots(size: string, m: PhoenixMarket): bigint {
  const s = decimalToUnits(size);
  const lot = decimalToUnits(m.base_lot_size);
  if (lot <= 0n) throw new Error("phoenix: market table has a zero lot size");
  if (s <= 0n || s % lot !== 0n) throw new Error(`수량이 lot 크기(${m.base_lot_size})의 양의 배수가 아닙니다.`);
  if (s > decimalToUnits(m.max_base_size)) throw new Error(`주문당 수량 상한 ${m.max_base_size} ${m.symbol}를 넘습니다.`);
  const lots = s / lot;
  if (lots > U64_MAX) throw new Error("phoenix: size out of range");
  return lots;
}

/** 수량·지정가를 틱·lot으로 바꾼다. 틱·lot 단위로 나누어떨어지지 않으면 거부한다(반올림해서 다른 값에 서명하지 않게) */
export function phoenixOrderAmounts(p: Pick<PhoenixOrderParams, "side" | "size" | "limit_price">, m: PhoenixMarket): PhoenixOrderAmounts {
  const price = decimalToUnits(p.limit_price);
  const size = decimalToUnits(p.size);
  const tick = decimalToUnits(m.tick_size_usdc);
  const lot = decimalToUnits(m.base_lot_size);
  if (tick <= 0n || lot <= 0n) throw new Error("phoenix: market table has a zero tick or lot size");
  if (price % tick !== 0n) throw new Error(`지정가가 틱 크기(${m.tick_size_usdc} USDC)의 배수가 아닙니다.`);
  if (size % lot !== 0n) throw new Error(`수량이 lot 크기(${m.base_lot_size})의 배수가 아닙니다.`);
  // 수량 절대 상한(매도는 지정가가 최저가라 명목가 상한만으로는 금액이 묶이지 않는다). 서버·금고·재검증 모두 이 함수를 거친다
  if (size > decimalToUnits(m.max_base_size)) throw new Error(`주문당 수량 상한 ${m.max_base_size} ${m.symbol}를 넘습니다.`);
  const maxPrice = decimalToUnits(m.max_price_usdc);
  if (p.side === "buy" && price > maxPrice) throw new Error(`매수 지정가가 표의 기준가 상한(${m.max_price_usdc} USDC)을 넘습니다. 표를 갱신해야 합니다.`);
  const priceInTicks = price / tick;
  const numBaseLots = size / lot;
  if (priceInTicks <= 0n || numBaseLots <= 0n || priceInTicks > U64_MAX || numBaseLots > U64_MAX) throw new Error("phoenix: price or size out of range");
  const notionalMicro = toMicroCeil(price, size);
  // 매도는 지정가가 최저가라 실제 체결 금액을 묶지 못한다 → 기준가 상한으로 센다(지정가를 1틱으로 둬 하루 상한을 피하지 못하게)
  const capMicro = p.side === "buy" ? notionalMicro : toMicroCeil(maxPrice, size);
  return { priceInTicks, numBaseLots, notionalMicro, capMicro };
}

/**
 * 상한 초과 사유. detail은 한국어 설명(서버·AI 안내용), 숫자 칸(USDC 10진 문자열)은 금고가 화면 언어로 다시 쓸 때 쓴다(#134).
 * used는 daily_cap에서만 있다.
 */
export type PhoenixLimitFailure = { reason: "order_cap" | "daily_cap"; detail: string; limit_usdc: string; notional_usdc: string; used_usdc?: string };

/** 소액 상한 검사. 금액은 phoenixOrderAmounts의 capMicro. dailyUsedMicro는 같은 UTC 날짜에 이미 쓴(또는 대기 중인) capMicro 합 */
export function checkPhoenixLimits(notionalMicro: bigint, dailyUsedMicro: bigint): PhoenixLimitFailure | null {
  const perOrder = usdcToMicro(PHOENIX_MAX_ORDER_NOTIONAL_USDC);
  const perDay = usdcToMicro(PHOENIX_MAX_DAILY_NOTIONAL_USDC);
  const notional_usdc = microToUsdc(notionalMicro);
  if (notionalMicro > perOrder) {
    return { reason: "order_cap", detail: `주문당 명목가 상한 ${PHOENIX_MAX_ORDER_NOTIONAL_USDC} USDC를 넘습니다(${notional_usdc} USDC).`, limit_usdc: String(PHOENIX_MAX_ORDER_NOTIONAL_USDC), notional_usdc };
  }
  if (dailyUsedMicro + notionalMicro > perDay) {
    const used_usdc = microToUsdc(dailyUsedMicro);
    return { reason: "daily_cap", detail: `하루(UTC) 명목가 상한 ${PHOENIX_MAX_DAILY_NOTIONAL_USDC} USDC를 넘습니다(오늘 ${used_usdc} + 이번 ${notional_usdc} USDC).`, limit_usdc: String(PHOENIX_MAX_DAILY_NOTIONAL_USDC), notional_usdc, used_usdc };
  }
  return null;
}

/** UTC 날짜(YYYY-MM-DD). 하루 상한의 기준 */
export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// ── 주소 ─────────────────────────────────────────────────────────────

export function phoenixTraderAccount(authority: string, traderPdaIndex: number, subaccountIndex = PHOENIX_SUBACCOUNT_INDEX, programId = PHOENIX_PROGRAM_ID): string {
  if (!Number.isInteger(traderPdaIndex) || traderPdaIndex < 0 || traderPdaIndex > 255) throw new Error("phoenix: trader pda index out of range");
  if (!Number.isInteger(subaccountIndex) || subaccountIndex < 0 || subaccountIndex > 255) throw new Error("phoenix: subaccount index out of range");
  return findProgramAddress(["trader", pubkeyBytes(authority), Uint8Array.of(traderPdaIndex), Uint8Array.of(subaccountIndex)], programId).address;
}

export function phoenixSplineCollection(orderbook: string, programId = PHOENIX_PROGRAM_ID): string {
  return findProgramAddress(["spline", pubkeyBytes(orderbook)], programId).address;
}

// ── 명령 ─────────────────────────────────────────────────────────────

const ro = (pubkey: string) => ({ pubkey, isSigner: false, isWritable: false });
const rw = (pubkey: string) => ({ pubkey, isSigner: false, isWritable: true });
const roSigner = (pubkey: string) => ({ pubkey, isSigner: true, isWritable: false });

/** u64 little-endian(가상 Phoenix 명령 phoenix-mock.ts도 같은 함수를 쓴다) */
export function phoenixU64le(v: bigint): Uint8Array {
  if (v < 0n || v > U64_MAX) throw new Error("phoenix: u64 out of range");
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  return b;
}
const u64le = phoenixU64le;

/** u128 little-endian */
export function phoenixU128le(v: bigint): Uint8Array {
  return u128le(v);
}

function u128le(v: bigint): Uint8Array {
  if (v < 0n || v >= 1n << 128n) throw new Error("phoenix: u128 out of range");
  const b = new Uint8Array(16);
  new DataView(b.buffer).setBigUint64(0, v & U64_MAX, true);
  new DataView(b.buffer).setBigUint64(8, v >> 64n, true);
  return b;
}

const none = () => Uint8Array.of(0);
const some = (b: Uint8Array) => Uint8Array.of(1, ...b);

/** 주문 플래그: reduce-only = 1<<7 (src/primitives/OrderPacket/types.ts OrderFlags) */
const ORDER_FLAG_REDUCE_ONLY = 128;

export interface PhoenixIocPacket {
  side: "buy" | "sell";
  priceInTicks: bigint;
  numBaseLots: bigint;
  clientOrderId: bigint;
  lastValidSlot: bigint;
  reduceOnly: boolean;
}

/** PlaceMarketOrder 명령 데이터: 판별자 + [2](IOC) + ImmediateOrCancelOrderPacket */
export function encodePhoenixIocOrder(p: PhoenixIocPacket): Uint8Array {
  const parts: Uint8Array[] = [
    PHOENIX_DISCRIMINATORS.placeMarketOrder,
    Uint8Array.of(2),
    Uint8Array.of(p.side === "buy" ? 0 : 1), // Side: Bid=0, Ask=1
    some(u64le(p.priceInTicks)), // 지정가 한도(없으면 시장가가 되므로 반드시 넣는다)
    u64le(p.numBaseLots),
    none(), // numQuoteLots
    u64le(0n), // minBaseLotsToFill
    u64le(0n), // minQuoteLotsToFill
    Uint8Array.of(0), // selfTradeBehavior = Abort
    none(), // matchLimit
    u128le(p.clientOrderId),
    some(u64le(p.lastValidSlot)),
    Uint8Array.of(p.reduceOnly ? ORDER_FLAG_REDUCE_ONLY : 0),
    Uint8Array.of(0), // cancelExisting = false
  ];
  const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of parts) {
    out.set(x, o);
    o += x.length;
  }
  return out;
}

export function phoenixIocOrderInstruction(args: {
  delegate: string;
  traderAccount: string;
  market: PhoenixMarket;
  table: PhoenixMainnetTable;
  packet: PhoenixIocPacket;
  /** 기본은 메인넷. 가상 Phoenix는 PHOENIX_MOCK_DEPLOYMENT */
  deployment?: PhoenixDeployment;
}): SolanaInstruction {
  const { table, market } = args;
  const d = args.deployment ?? PHOENIX_MAINNET_DEPLOYMENT;
  return {
    programId: d.programId,
    accounts: [
      ro(d.programId),
      ro(d.logAuthority),
      rw(d.globalConfiguration),
      roSigner(args.delegate),
      rw(args.traderAccount),
      rw(table.perp_asset_map),
      ...table.global_trader_index.map(rw),
      ...table.active_trader_buffer.map(rw),
      rw(market.orderbook),
      rw(phoenixSplineCollection(market.orderbook, d.programId)),
    ],
    data: encodePhoenixIocOrder(args.packet),
  };
}

export interface PhoenixIocMessageArgs {
  /** 기본은 메인넷 */
  deployment?: PhoenixDeployment;
  table: PhoenixMainnetTable;
  market: PhoenixMarket;
  /** 메인 지갑(트레이더 계정 주인) */
  authority: string;
  traderPdaIndex: number;
  /** 위임 키(주문 서명자) */
  delegate: string;
  /** 수수료 지불자(메시지의 첫 계정) */
  feePayer: string;
  side: "buy" | "sell";
  size: string;
  limitPrice: string;
  clientOrderId: bigint;
  reduceOnly: boolean;
  lastValidSlot: bigint;
  recentBlockhash: string;
}

export interface BuiltPhoenixIocMessage {
  message: Uint8Array;
  /** 서명자(메시지 계정 순서 그대로). 앞이 수수료 지불자 */
  signers: string[];
  traderAccount: string;
  amounts: PhoenixOrderAmounts;
}

/**
 * IOC 주문 트랜잭션 메시지(우선 수수료 + PlaceMarketOrder). 수동 주문(buildPhoenixOrderMessage, 금고·서버)과
 * enclave의 Phoenix 다리(enclave-rules endpoints.ts)가 같이 쓰는 한 벌이다(이슈 #157). 수량·지정가 검사(phoenixOrderAmounts)도 여기서 한다.
 */
export function buildPhoenixIocMessage(a: PhoenixIocMessageArgs): BuiltPhoenixIocMessage {
  const d = a.deployment ?? PHOENIX_MAINNET_DEPLOYMENT;
  if (a.delegate === a.authority) throw new Error("위임 키가 메인 지갑과 같습니다.");
  const amounts = phoenixOrderAmounts({ side: a.side, size: a.size, limit_price: a.limitPrice }, a.market);
  const traderAccount = phoenixTraderAccount(a.authority, a.traderPdaIndex, PHOENIX_SUBACCOUNT_INDEX, d.programId);
  const ix = phoenixIocOrderInstruction({
    delegate: a.delegate,
    traderAccount,
    market: a.market,
    table: a.table,
    deployment: d,
    packet: { side: a.side, priceInTicks: amounts.priceInTicks, numBaseLots: amounts.numBaseLots, clientOrderId: a.clientOrderId, lastValidSlot: a.lastValidSlot, reduceOnly: a.reduceOnly },
  });
  const message = compileLegacyMessage(a.feePayer, [...computeBudgetInstructions(PHOENIX_ORDER_CU_LIMIT, PHOENIX_CU_PRICE_MICRO_LAMPORTS), ix], a.recentBlockhash);
  const signers = a.feePayer === a.delegate ? [a.feePayer] : [a.feePayer, a.delegate];
  return { message, signers, traderAccount, amounts };
}

export function phoenixDelegateInstruction(authority: string, traderAccount: string, newPositionAuthority: string): SolanaInstruction {
  return {
    programId: PHOENIX_PROGRAM_ID,
    accounts: [ro(PHOENIX_PROGRAM_ID), ro(PHOENIX_LOG_AUTHORITY), ro(PHOENIX_GLOBAL_CONFIGURATION), roSigner(authority), rw(traderAccount), ro(newPositionAuthority)],
    data: PHOENIX_DISCRIMINATORS.delegateTrader.slice(),
  };
}

// ── 밖에서 받는 값(blockhash, 슬롯) ──────────────────────────────────

export const PhoenixChainContext = z.strictObject({
  recent_blockhash: z.string().refine(isSolanaPubkey, "32-byte base58 blockhash"),
  /** 현재 슬롯(u64 10진수) */
  slot: z.string().regex(/^(0|[1-9]\d{0,18})$/),
});
export type PhoenixChainContext = z.infer<typeof PhoenixChainContext>;

function lastValidSlotFrom(slot: string): bigint {
  const s = BigInt(slot);
  const v = s + BigInt(PHOENIX_LAST_VALID_SLOT_WINDOW);
  if (v > U64_MAX) throw new Error("phoenix: slot out of range");
  return v;
}

export interface BuiltPhoenixOrder {
  /** 서명할 메시지 바이트 */
  message: Uint8Array;
  /** 서명자(메시지 계정 순서 그대로). 앞이 수수료 지불자 */
  signers: string[];
  feePayerMode: PhoenixFeePayerMode;
  traderAccount: string;
  market: PhoenixMarket;
  amounts: PhoenixOrderAmounts;
  lastValidSlot: string;
}

/**
 * 승인 요청으로 주문 트랜잭션 메시지를 만든다(금고·서버 공통). 표에 없는 마켓, 틱·lot 배수가 아닌 값,
 * 다른 client order id, 허용하지 않는 수수료 지불자는 예외를 던진다.
 */
export function buildPhoenixOrderMessage(approval: PhoenixOrderApproval, ctx: PhoenixChainContext, table: PhoenixMainnetTable | null): BuiltPhoenixOrder {
  const a = PhoenixOrderApproval.parse(approval);
  const c = PhoenixChainContext.parse(ctx);
  if (!table) throw new Error("Phoenix 메인넷 표가 비어 있어 주문을 만들지 않습니다.");
  const market = phoenixMarket(table, a.params.market);
  if (!market) throw new Error(`Phoenix 표에 없는 마켓입니다: ${a.params.market}`);
  if (a.params.client_order_id !== phoenixClientOrderId(a.approval_id)) throw new Error("client order id가 이 승인 ID에서 나온 값이 아닙니다.");
  if (a.delegate === a.authority) throw new Error("위임 키가 메인 지갑과 같습니다.");
  const feePayerMode = phoenixFeePayerMode(a, table);
  if (!feePayerMode) throw new Error("허용하지 않는 수수료 지불자입니다(메인 지갑·위임 키·표의 대납 키만).");
  const lastValidSlot = lastValidSlotFrom(c.slot);
  const built = buildPhoenixIocMessage({
    table,
    market,
    authority: a.authority,
    traderPdaIndex: a.trader_pda_index,
    delegate: a.delegate,
    feePayer: a.fee_payer,
    side: a.params.side,
    size: a.params.size,
    limitPrice: a.params.limit_price,
    clientOrderId: BigInt(a.params.client_order_id),
    reduceOnly: a.params.reduce_only,
    lastValidSlot,
    recentBlockhash: c.recent_blockhash,
  });
  return { message: built.message, signers: built.signers, feePayerMode, traderAccount: built.traderAccount, market, amounts: built.amounts, lastValidSlot: lastValidSlot.toString() };
}

/**
 * 우선 수수료(Compute Budget). 지갑이 스스로 덧붙이지 않게 금고가 넣는다(solana-tx.ts computeBudgetInstructions).
 * 값은 고정(금고와 서버가 같은 바이트를 만들어야 한다): 주문 1,000,000 CU, 위임 200,000 CU, CU당 10,000 micro-lamports.
 * 최대 우선 수수료 = 주문 0.00001 SOL, 위임 0.000002 SOL(기본 서명 수수료 별도). 상품 팀 빌더는 시뮬레이션으로 한도를 정하지만 우리는 시뮬레이션 없이 넉넉히 둔다.
 */
export const PHOENIX_ORDER_CU_LIMIT = 1_000_000;
export const PHOENIX_DELEGATE_CU_LIMIT = 200_000;
export const PHOENIX_CU_PRICE_MICRO_LAMPORTS = 10_000n;

/**
 * 수수료 SOL 반환 메시지(이슈 #157, 규칙 1 "Phoenix 위임 키의 예외"): 실행 키(위임 키) → 메인 지갑, System Program 이체 한 건.
 * 실행 키가 수수료 지불자이자 유일한 서명자다. 다른 명령(우선 수수료 포함)은 넣지 않는다(받는 쪽이 이체 한 건만 보게).
 * 수령처·금액 검사는 부르는 쪽(enclave)이 한다. 여기서는 위임 키와 메인 지갑이 같으면 거부한다.
 */
export function buildPhoenixFeeReturnMessage(a: { delegate: string; authority: string; lamports: bigint; recentBlockhash: string }): Uint8Array {
  if (a.delegate === a.authority) throw new Error("위임 키가 메인 지갑과 같습니다.");
  return compileLegacyMessage(a.delegate, [systemTransferInstruction(a.delegate, a.authority, a.lamports)], a.recentBlockhash);
}

/**
 * 수수료 SOL 보내기 메시지(#180, 사용자 결정 E-2): 메인 지갑 → 이번 계획의 실행 키, System Program 이체 한 건.
 * 메인 지갑이 수수료 지불자이자 유일한 서명자다. 다른 명령(우선 수수료 포함)은 넣지 않는다(지갑 화면에 이체 한 건만 보이게).
 * 받는 쪽·금액 검사(상한 PHOENIX_FEE_SOL_MAX_LAMPORTS)는 부르는 쪽(금고)이 한다. 여기서는 실행 키와 메인 지갑이 같으면 거부한다.
 */
export function buildPlanFeeSolMessage(a: { authority: string; executionKey: string; lamports: bigint; recentBlockhash: string }): Uint8Array {
  if (a.executionKey === a.authority) throw new Error("실행 키가 메인 지갑과 같습니다.");
  return compileLegacyMessage(a.authority, [systemTransferInstruction(a.authority, a.executionKey, a.lamports)], a.recentBlockhash);
}

export interface PhoenixDelegateArgs {
  authority: string;
  trader_pda_index: number;
  /** 새 위임 키. 해지는 지갑 자신(Phoenix: 지갑을 새 위임 키로 넣으면 위임이 풀린다) */
  new_position_authority: string;
  recent_blockhash: string;
}

/** 위임 설정·해지 메시지(메인 지갑이 수수료 지불자이자 유일한 서명자) */
export function buildPhoenixDelegateMessage(d: PhoenixDelegateArgs): { message: Uint8Array; traderAccount: string } {
  const traderAccount = phoenixTraderAccount(d.authority, d.trader_pda_index);
  const ix = phoenixDelegateInstruction(d.authority, traderAccount, d.new_position_authority);
  return { message: compileLegacyMessage(d.authority, [...computeBudgetInstructions(PHOENIX_DELEGATE_CU_LIMIT, PHOENIX_CU_PRICE_MICRO_LAMPORTS), ix], d.recent_blockhash), traderAccount };
}

// ── 서버 재검증(Solana판 parseAndCompare) ────────────────────────────

export type PhoenixVerifyFailure = "malformed" | "message_mismatch" | "signature_count" | "bad_signature" | "cannot_rebuild";
export type PhoenixVerifyResult =
  | { ok: true; txSignature: string; bytes: Uint8Array; /** 지갑이 덧붙인 Lighthouse 명령 수(#117) */ walletAdded: number }
  | { ok: false; reason: PhoenixVerifyFailure; /** message_mismatch에서 무엇이 다른지(checkWalletAdditions) */ detail?: string };

export interface VerifySignedOptions {
  /**
   * 메인 지갑이 서명하는 트랜잭션: 바이트 완전 일치 대신 checkWalletAdditions(지갑의 Lighthouse 추가만 허용, #117)로 본다.
   * 서명은 받은 메시지(M')에 대해 검증한다. 메인 지갑이 서명하지 않는 방식(위임 키 수수료·대납)에는 켜지 않는다.
   */
  allowWalletAdditions?: boolean;
}

/**
 * 받은 트랜잭션(base64)이 expected 메시지와 바이트까지 같고(또는 allowWalletAdditions면 검증된 추가만 있고), 서명자 모두의 서명이 맞는지 본다.
 * 메시지가 같으면 프로그램·명령·계정·인자·blockhash·수수료 지불자가 모두 같다(명령 하나, nonce 없음, 다른 프로그램 없음).
 */
export async function verifySignedTransaction(
  txBase64: string,
  expected: { message: Uint8Array; signers: readonly string[] },
  /** 이 서명자의 칸은 비어 있어야 한다(0 64바이트). 대납(다)에서 서버가 나중에 채우는 칸 */
  emptySlots: readonly string[] = [],
  opts: VerifySignedOptions = {},
): Promise<PhoenixVerifyResult> {
  let tx: ReturnType<typeof parseTransaction>;
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(txBase64);
    if (bytes.length > 1232) return { ok: false, reason: "malformed" };
    tx = parseTransaction(bytes);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  let walletAdded = 0;
  if (!bytesEqual(tx.message, expected.message)) {
    if (!opts.allowWalletAdditions) return { ok: false, reason: "message_mismatch" };
    const c = checkWalletAdditions(expected.message, tx.message);
    if (!c.ok) return { ok: false, reason: "message_mismatch", detail: c.problems.join(", ") };
    walletAdded = c.added;
  }
  if (tx.signatures.length !== expected.signers.length) return { ok: false, reason: "signature_count" };
  for (let i = 0; i < expected.signers.length; i++) {
    if (tx.parsed.accountKeys[i] !== expected.signers[i]) return { ok: false, reason: "message_mismatch" };
    if (emptySlots.includes(expected.signers[i]!)) {
      if (tx.signatures[i]!.some((b) => b !== 0)) return { ok: false, reason: "bad_signature" };
      continue;
    }
    if (!(await verifySolanaSignature(expected.signers[i]!, tx.message, tx.signatures[i]!))) return { ok: false, reason: "bad_signature" };
  }
  return { ok: true, txSignature: base58Encode(tx.signatures[0]!), bytes, walletAdded };
}

/**
 * 주문 제출 재검증: 서버가 기록한 blockhash·슬롯으로 다시 만들어(M) 비교한다.
 * 메인 지갑이 수수료를 내는 방식(가)이면 지갑이 덧붙인 Lighthouse 명령만 허용하고(checkWalletAdditions, #117), 두 서명(메인 지갑·위임 키)을 받은 메시지(M')로 검증한다.
 * 위임 키(나)·대납(다)은 바이트 완전 일치다(메인 지갑이 서명하지 않으므로 덧붙일 이유가 없다).
 * 대납(다)이면 수수료 지불자 칸은 비어 있어야 하고(금고는 그 키가 없다), 성공하면 built를 돌려줘 서버가 그 칸에 서명하게 한다.
 */
export async function verifyPhoenixOrderSubmission(
  txBase64: string,
  approval: PhoenixOrderApproval,
  ctx: PhoenixChainContext,
  table: PhoenixMainnetTable | null,
): Promise<(PhoenixVerifyResult & { lastValidSlot?: string; built?: BuiltPhoenixOrder })> {
  let built: BuiltPhoenixOrder;
  try {
    built = buildPhoenixOrderMessage(approval, ctx, table);
  } catch {
    return { ok: false, reason: "cannot_rebuild" };
  }
  const r = await verifySignedTransaction(txBase64, built, built.feePayerMode === "sponsor" ? [built.signers[0]!] : [], { allowWalletAdditions: built.feePayerMode === "main_wallet" });
  return r.ok ? { ...r, lastValidSlot: built.lastValidSlot, built } : r;
}

/** 대납(다): 재검증을 통과한 트랜잭션의 수수료 지불자 칸에 대납 서명을 넣는다(넣은 뒤 전체 서명을 다시 검증) */
export async function fillSponsorSignature(bytes: Uint8Array, built: BuiltPhoenixOrder, sponsorSignature: Uint8Array): Promise<PhoenixVerifyResult> {
  if (built.feePayerMode !== "sponsor") return { ok: false, reason: "malformed" };
  let tx: ReturnType<typeof parseTransaction>;
  try {
    tx = parseTransaction(bytes);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (sponsorSignature.length !== 64) return { ok: false, reason: "bad_signature" };
  const sigs = tx.signatures.map((s, i) => (i === 0 ? sponsorSignature : s));
  return verifySignedTransaction(bytesToBase64(serializeTransaction(sigs, tx.message)), built);
}

// ── 읽기 탐침 R1·R2 (docs/arb-solana-phoenix-delegate.md 4.1) ──────────

export interface PhoenixTraderAccountView {
  authority: string;
  positionAuthority: string;
  preferenceBits: number;
  swapDisabled: boolean;
  traderPdaIndex: number;
  subaccountIndex: number;
}

/** 트레이더 계정 데이터에서 탐침에 필요한 칸만 읽는다. 판별자가 다르거나 짧으면 예외 */
export function decodePhoenixTraderAccount(data: Uint8Array): PhoenixTraderAccountView {
  if (data.length < 156) throw new Error("phoenix: trader account data too short");
  if (!bytesEqual(data.subarray(0, 8), PHOENIX_DISCRIMINATORS.traderAccount)) throw new Error("phoenix: not a trader account");
  const bits = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(116, true);
  return {
    authority: base58Encode(data.subarray(56, 88)),
    positionAuthority: base58Encode(data.subarray(120, 152)),
    preferenceBits: bits,
    swapDisabled: (bits & (1 << 1)) !== 0,
    traderPdaIndex: data[154]!,
    subaccountIndex: data[155]!,
  };
}

/**
 * 탐침 결과 코드(#134): 금고가 화면 언어로 문구를 고를 때 쓴다. detail은 한국어 설명 그대로(서버·AI 안내용).
 * R1: ok | no_account | unreadable | wrong_authority | wrong_index | no_delegate | other_delegate
 * R2: swap_disabled(ok) | swap_enabled | no_account | unreadable
 */
export type PhoenixProbeCode = "ok" | "no_account" | "unreadable" | "wrong_authority" | "wrong_index" | "no_delegate" | "other_delegate" | "swap_disabled" | "swap_enabled";
export interface PhoenixProbeCheck {
  ok: boolean;
  code: PhoenixProbeCode;
  detail: string;
}
export interface PhoenixReadProbe {
  /** R1: 트레이더 계정의 주인이 메인 지갑이고 위임 키가 금고의 키인지 */
  r1: PhoenixProbeCheck;
  /** R2: 위임 키 스왑 차단 비트가 켜져 있는지 */
  r2: PhoenixProbeCheck;
}

/**
 * 읽기 탐침. 데이터는 서버가 RPC에서 받아 준 값이라 꾸밀 수 있다(design-v2 D39와 같은 남는 위험, 사용자가 받아들임 2026-12-05).
 * R1이 통과하지 않으면 금고는 주문에 서명하지 않는다(어차피 체인에서 실패한다). R2는 보여 주기만 한다(사용자 결정 2026-12-07 3번).
 */
export function phoenixReadProbe(data: Uint8Array | null, expect: { authority: string; delegate: string; traderPdaIndex: number }): PhoenixReadProbe {
  if (!data) return { r1: { ok: false, code: "no_account", detail: "트레이더 계정이 없습니다(Phoenix에서 이 번호의 계정을 먼저 만들고 입금하세요)." }, r2: { ok: false, code: "no_account", detail: "트레이더 계정이 없어 확인하지 못했습니다." } };
  let v: PhoenixTraderAccountView;
  try {
    v = decodePhoenixTraderAccount(data);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { r1: { ok: false, code: "unreadable", detail: `트레이더 계정을 읽지 못했습니다: ${msg}` }, r2: { ok: false, code: "unreadable", detail: "트레이더 계정을 읽지 못했습니다." } };
  }
  let r1: PhoenixProbeCheck;
  if (v.authority !== expect.authority) r1 = { ok: false, code: "wrong_authority", detail: "트레이더 계정의 주인이 연결한 메인 지갑이 아닙니다." };
  else if (v.traderPdaIndex !== expect.traderPdaIndex || v.subaccountIndex !== PHOENIX_SUBACCOUNT_INDEX) r1 = { ok: false, code: "wrong_index", detail: "트레이더 계정 번호가 다릅니다." };
  else if (v.positionAuthority === expect.authority) r1 = { ok: false, code: "no_delegate", detail: "위임 키가 걸려 있지 않습니다(지갑 자신). 위임을 먼저 하세요." };
  else if (v.positionAuthority !== expect.delegate) r1 = { ok: false, code: "other_delegate", detail: "이 금고의 위임 키가 아닌 다른 키가 위임돼 있습니다." };
  else r1 = { ok: true, code: "ok", detail: "트레이더 계정 주인과 위임 키가 맞습니다." };
  const r2: PhoenixProbeCheck = v.swapDisabled
    ? { ok: true, code: "swap_disabled", detail: "위임 키 스왑 차단이 켜져 있습니다." }
    : { ok: false, code: "swap_enabled", detail: "위임 키 스왑 차단이 꺼져 있습니다. 키가 새면 위임 키로 담보를 스왑할 수 있습니다(금고는 스왑을 만들지 않습니다)." };
  return { r1, r2 };
}

export const PHOENIX_NETWORK_FEE_NOTE = "Solana 기본 수수료(서명당 5,000 lamports) 추정치. 거래 수수료는 체결 결과를 조회하기 전이라 기록하지 않았습니다.";
/** 서명 수로 계산한 기본 수수료(lamports) */
export const phoenixBaseFeeLamports = (signers: number): number => signers * 5_000;
