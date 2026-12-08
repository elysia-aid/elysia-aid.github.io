import type { ExchangeApprovalRequest, UpbitApprovalRequest } from "@elysia-aid/shared";
import { t } from "./i18n/index.js";

/**
 * 승인 화면 표시 문구. 값은 모두 승인 params에서 직접 가져온다(규칙 3: 서버 표시값·문자열을 쓰지 않는다).
 * 숫자는 10진수 문자열 그대로 두고 자리 구분 쉼표만 넣는다(부동소수점 변환 없음: 반올림으로 다른 금액이 보이지 않게).
 */

/** "10000" → "10,000", "1234567.5" → "1,234,567.5". 10진수 문자열이 아니면 그대로 돌려준다 */
export function groupDigits(dec: string): string {
  const m = /^(\d+)(\.\d+)?$/.exec(dec);
  if (!m) return dec;
  return m[1]!.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (m[2] ?? "");
}

/** 업비트 마켓 "KRW-BTC" → { quote: "KRW", base: "BTC" } */
export function splitMarket(market: string): { quote: string; base: string } {
  const [quote = "", base = ""] = market.split("-");
  return { quote, base };
}

/** 결제 자산 금액: 원화는 "10,000원"(영어 "10,000 KRW"), 그 밖은 "10 USDT" */
export function fmtQuote(amount: string, quote: string): string {
  return quote === "KRW" ? t("onb.fmt.krw", { amount: groupDigits(amount) }) : `${groupDigits(amount)} ${quote}`;
}

/** 코인 수량: "0.01" + "ETH" → "ETH 0.01개"(영어 "0.01 ETH") */
export function fmtCoin(amount: string, coin: string): string {
  return t("onb.fmt.coin", { coin, amount: groupDigits(amount) });
}

/** 한 줄 요약(목록·승인 화면 제목). 예: "KRW-BTC 매수 10,000원", "ETH 0.01개 → '내 지갑'(ETH 네트워크)". 값은 모두 params에서 */
export function upbitSummary(a: UpbitApprovalRequest): string {
  if (a.kind === "withdraw") {
    const p = a.params;
    return t("onb.fmt.upbitWithdraw", { coin: fmtCoin(p.amount, p.currency), label: p.to_label, net: p.net_type });
  }
  const p = a.params;
  const { quote, base } = splitMarket(p.market);
  return p.side === "bid"
    ? t("onb.fmt.upbitBid", { market: p.market, amount: fmtQuote(p.price ?? "", quote) })
    : t("onb.fmt.upbitAsk", { market: p.market, amount: fmtCoin(p.volume ?? "", base) });
}

/** MEXC 요약(기존 문구). 값은 모두 params에서 */
export function mexcSummary(a: Extract<ExchangeApprovalRequest, { exchange: "mexc" }>): string {
  if (a.kind === "withdraw") return t("onb.fmt.mexcWithdraw", { amount: a.params.amount, coin: a.params.coin, label: a.params.to_label });
  const p = a.params;
  const side = p.side === "BUY" ? t("onb.fmt.buy") : t("onb.fmt.sell");
  return `${p.symbol} ${side} ${p.quoteOrderQty ? t("onb.fmt.byQuote", { v: p.quoteOrderQty }) : t("onb.fmt.byQty", { v: String(p.quantity) })}`;
}

export function approvalSummary(a: ExchangeApprovalRequest): string {
  return a.exchange === "upbit" ? upbitSummary(a) : mexcSummary(a);
}

/** 한도 안내(이슈 #9 병합 조건): 금고 한도는 자산 수량 기준이다. 그릴 때 지금 언어(#134) */
export const upbitLimitNote = (): string => t("onb.fmt.upbitLimitNote");