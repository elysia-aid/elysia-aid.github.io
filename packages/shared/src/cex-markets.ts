/**
 * 실제 CEX 다리의 마켓 표(docs/cex-live-contract.md §3). enclave 빌드·BAS·서버·금고가 같은 값을 쓴다.
 * enclave가 수량을 거래소 단위로 바꾸고(MEXC는 계약 수) 가격·수량 단위를 맞추는 데 쓴다. 표에 없는 마켓은 열지 않는다.
 *
 * 값은 공개 문서·공개 API 기준이다(2026-12-14). 바꾸는 PR은 사람이 리뷰한다: 계약 크기가 틀리면 주문 수량이 틀린다.
 * pythFeed는 Pyth 가격 피드 ID(BTC/USD, ETH/USD). USDT 표시 마켓과 USD 피드의 차이는 진입 허용 폭(0.3%) 안에서 감당한다.
 */
import type { ArbVenue } from "./arb-policy.js";

export interface CexMarket {
  venue: Extract<ArbVenue, "bybit" | "bybit-testnet" | "mexc">;
  /** 거래소 심볼 */
  market: string;
  /** 기초자산 */
  base: string;
  /** 계약 하나의 기초자산 수량(Bybit 선형은 1: 수량이 곧 기초자산 수량) */
  contractSize: string;
  /** 주문 수량 단위(기초자산 수량 기준) */
  qtyStep: string;
  /** 가격 단위 */
  priceTick: string;
  /** Pyth 피드("pyth:<64 hex>", oracle_feed_id 형식) */
  pythFeed: string;
}

export const PYTH_FEEDS = Object.freeze({
  BTC: "pyth:e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
  ETH: "pyth:ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
} as const);

const bybit = (venue: "bybit" | "bybit-testnet"): CexMarket[] => [
  { venue, market: "BTCUSDT", base: "BTC", contractSize: "1", qtyStep: "0.001", priceTick: "0.1", pythFeed: PYTH_FEEDS.BTC },
  { venue, market: "ETHUSDT", base: "ETH", contractSize: "1", qtyStep: "0.01", priceTick: "0.01", pythFeed: PYTH_FEEDS.ETH },
];

export const CEX_MARKETS: readonly CexMarket[] = Object.freeze([
  ...bybit("bybit"),
  ...bybit("bybit-testnet"),
  { venue: "mexc", market: "BTC_USDT", base: "BTC", contractSize: "0.0001", qtyStep: "0.0001", priceTick: "0.1", pythFeed: PYTH_FEEDS.BTC },
  { venue: "mexc", market: "ETH_USDT", base: "ETH", contractSize: "0.01", qtyStep: "0.01", priceTick: "0.01", pythFeed: PYTH_FEEDS.ETH },
] as CexMarket[]);

export function cexMarket(venue: string, market: string): CexMarket | undefined {
  return CEX_MARKETS.find((m) => m.venue === venue && m.market === market);
}

/** 계획 이름(bybit·mexc) + 기초자산 → 그 모드의 거래소 마켓 */
export function cexMarketFor(venue: CexMarket["venue"], base: string): CexMarket | undefined {
  return CEX_MARKETS.find((m) => m.venue === venue && m.base === base.toUpperCase());
}
