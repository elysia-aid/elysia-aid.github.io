import type { ExchangeKind } from "./vault-api.js";

/**
 * 사용자에게 보이는 거래소 이름(이슈 #19). 화면·MCP 문구는 문자열을 직접 쓰지 않고 여기서 받는다.
 * 코드 식별자(`upbit`, `mock-upbit`)와 API·DB 값은 바꾸지 않는다. 표시 이름만 거래소 모드에 따라 정한다.
 *
 * - mock-upbit(업비트형 모의): "가상거래소(테스트)". 테스터가 실제 업비트 계정·돈과 연결된다고 오해하지 않게 한다(관리자 결정, 2026-11-29).
 * - upbit(실제 업비트, #12에서 연결 예정. 아직 ExchangeKind에 없다): "업비트".
 * - mock·mexc: "MEXC"(기존 표시 그대로).
 * - none(거래소 설정 없음, #128): "연결된 거래소 없음".
 */
export type ExchangeMode = ExchangeKind | "upbit";

/** 승인·서명 모델이 같은 거래소 계열(승인 요청의 exchange 값) */
export type ExchangeVenue = "mexc" | "upbit";

export const MOCK_UPBIT_DISPLAY_NAME = "가상거래소(테스트)";

export function exchangeDisplayName(mode: ExchangeMode): string {
  switch (mode) {
    case "mock-upbit":
      return MOCK_UPBIT_DISPLAY_NAME;
    case "upbit":
      return "업비트";
    case "mock":
    case "mexc":
      return "MEXC";
    case "none":
      return NO_EXCHANGE_DISPLAY_NAME;
  }
}

/** 거래소 설정이 없는 서버(#128) */
export const NO_EXCHANGE_DISPLAY_NAME = "연결된 거래소 없음";

/**
 * 연습 계정 문구용 이름: "가상 MEXC", "가상거래소(테스트)". 실제 거래소는 일반 이름.
 * ("가상 " + "가상거래소(테스트)"처럼 겹치지 않게 한 곳에서 정한다)
 */
export function practiceExchangeName(mode: ExchangeMode): string {
  return mode === "mock" ? `가상 ${exchangeDisplayName(mode)}` : exchangeDisplayName(mode);
}

/**
 * 거래소 계열의 표시 이름. 모드를 알면(서버 EXCHANGE) 그 모드를 따른다.
 * 모드를 모르거나 다른 계열 모드이면 실제 거래소 이름("업비트", "MEXC")을 쓴다: 잘못 표시될 때
 * 실제 돈을 "가상"으로 보이게 하지 않는 쪽이 안전하다. 가상 표시는 호출자가 가상 모드를 명시할 때만 나온다.
 */
export function venueDisplayName(venue: ExchangeVenue, mode?: ExchangeMode): string {
  // none(거래소 설정 없음)은 어느 계열도 아니다: 실제 거래소 이름을 쓴다
  if (mode && mode !== "none" && exchangeVenueOf(mode) === venue) return exchangeDisplayName(mode);
  return exchangeDisplayName(venue);
}

/** "MEXC" → "MEXC 거래소", "가상거래소(테스트)" → 그대로("가상거래소(테스트) 거래소"처럼 겹치지 않게) */
export function withExchangeWord(name: string): string {
  return name.includes("거래소") ? name : `${name} 거래소`;
}

export function exchangeVenueOf(mode: ExchangeMode): ExchangeVenue {
  return mode === "mock-upbit" || mode === "upbit" ? "upbit" : "mexc";
}
