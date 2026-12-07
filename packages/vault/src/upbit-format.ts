import type { ExchangeApprovalRequest, UpbitApprovalRequest } from "@elysia-aid/shared";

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

/** 결제 자산 금액: 원화는 "10,000원", 그 밖은 "10 USDT" */
export function fmtQuote(amount: string, quote: string): string {
  return quote === "KRW" ? `${groupDigits(amount)}원` : `${groupDigits(amount)} ${quote}`;
}

/** 코인 수량: "0.01" + "ETH" → "ETH 0.01개" */
export function fmtCoin(amount: string, coin: string): string {
  return `${coin} ${groupDigits(amount)}개`;
}

/** 한 줄 요약(목록·승인 화면 제목). 예: "KRW-BTC 매수 10,000원", "ETH 0.01개 → '내 지갑'(ETH 네트워크)" */
export function upbitSummary(a: UpbitApprovalRequest): string {
  if (a.kind === "withdraw") {
    const p = a.params;
    return `${fmtCoin(p.amount, p.currency)} → '${p.to_label}'(${p.net_type} 네트워크)`;
  }
  const p = a.params;
  const { quote, base } = splitMarket(p.market);
  return p.side === "bid" ? `${p.market} 매수 ${fmtQuote(p.price ?? "", quote)}` : `${p.market} 매도 ${fmtCoin(p.volume ?? "", base)}`;
}

/** MEXC 요약(기존 문구) */
export function mexcSummary(a: Extract<ExchangeApprovalRequest, { exchange: "mexc" }>): string {
  if (a.kind === "withdraw") return `출금 ${a.params.amount} ${a.params.coin} → ${a.params.to_label}`;
  const p = a.params;
  const side = p.side === "BUY" ? "매수" : "매도";
  return `${p.symbol} ${side} ${p.quoteOrderQty ? `${p.quoteOrderQty} (금액)` : `${p.quantity} (수량)`}`;
}

export function approvalSummary(a: ExchangeApprovalRequest): string {
  return a.exchange === "upbit" ? upbitSummary(a) : mexcSummary(a);
}

/** 한도 안내(이슈 #9 병합 조건): 금고 한도는 자산 수량 기준이다 */
export const UPBIT_LIMIT_NOTE = "한도는 자산 수량 기준입니다: 매수는 원화(KRW) 총액, 매도·출금은 코인 수량으로 봅니다.";
