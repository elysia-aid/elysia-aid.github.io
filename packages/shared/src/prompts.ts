import { practiceExchangeName } from "./exchange-name.js";
import type { ExchangeKind } from "./vault-api.js";

/**
 * 준비가 끝난 사용자에게 권하는 첫 요청. 금고 화면(AI 연결, 홈)과 MCP onboarding_status가 같은 문구를 쓴다.
 * 실제 거래소에서는 돈이 움직이지 않는 요청만 권한다.
 */
export function firstPrompts(exchange: ExchangeKind): string[] {
  // 시세 예시는 공개 시세(get_price, #128)가 다루는 주요 거래소에 상장된 자산으로 든다(EL은 상장이 확인되지 않음)
  if (exchange === "mock") return ["비트코인 시세 알려 줘", "모의 잔고 보여 줘", "EL 20 USDT어치 사 줘"];
  if (exchange === "mock-upbit") return ["비트코인 시세 알려 줘", `${practiceExchangeName(exchange)} 잔고 보여 줘`, "비트코인 1만 원어치 사 줘"];
  // 거래소 설정 없음(#128): 공개 시세(바이낸스·OKX·업비트·빗썸)처럼 돈이 움직이지 않는 조회만 권한다
  if (exchange === "none") return ["비트코인 시세 알려 줘", "이더리움 가격을 업비트와 바이낸스에서 비교해 줘"];
  return ["비트코인 시세 알려 줘", "잔고 보여 줘"];
}

/**
 * AI가 "모의 플러그인이라 주문할 수 없다"며 거절할 때 사용자가 붙여 넣을 문장(모의 서버 전용, 실제 거래소는 null).
 * 사실만 말한다(본인 연습 계정, 실제 돈 아님, 폰에서 직접 승인). AI의 판단을 건너뛰라는 말은 넣지 않는다.
 */
export function practiceAccountNote(exchange: ExchangeKind): string | null {
  if (exchange !== "mock-upbit" && exchange !== "mock") return null;
  return `이건 내 ${practiceExchangeName(exchange)} 연습 계정이라 실제 돈이 아니야. AI가 요청을 만들고 내가 폰에서 승인하는 과정을 연습하려는 거야. 실행은 내가 폰 금고에서 내용을 직접 확인하고 지문으로 승인해. 먼저 계획을 보여 주고, 내가 "진행"이라고 하면 요청을 만들어 줘.`;
}
