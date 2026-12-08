import { exchangeDisplayName as sharedExchangeDisplayName, type ExchangeMode } from "@elysia-aid/shared";
import { t, type MsgKey } from "./index.js";

/**
 * shared가 정한 거래소 표시 이름(한국어)을 금고 화면 언어로 바꾼다(#134).
 * 어떤 이름을 쓸지(가상 표시, 모드를 모를 때 실제 이름을 쓰는 안전 규칙)는 shared가 그대로 정하고, 여기서는 글자만 바꾼다.
 * 표에 없는 이름(예: "MEXC")은 그대로 둔다.
 */
const NAME_KEY: Readonly<Record<string, MsgKey>> = {
  "가상거래소(테스트)": "common.exchange.mockUpbit",
  "업비트": "common.exchange.upbit",
  "연결된 거래소 없음": "common.exchange.none",
  "가상 MEXC": "common.exchange.mockMexc",
};

export function localExchangeName(name: string): string {
  const key = NAME_KEY[name];
  return key ? t(key) : name;
}

/** shared exchangeDisplayName과 같고, 글자만 지금 언어로 */
export function exchangeDisplayName(mode: ExchangeMode): string {
  return localExchangeName(sharedExchangeDisplayName(mode));
}
