import { ServerInfo, ServerModeInfo, VAULT_API, venueDisplayName, type ExchangeKind, type ExchangeVenue } from "@elysia-aid/shared";
import { localExchangeName } from "./i18n/exchange-name.js";
import { SERVER_MODE } from "./api.js";

/**
 * 서버 환경(모의 거래소 여부). 앱을 열 때 한 번 받아 둔다(인증 없음).
 * 받지 못하면 null → 실제 거래소처럼 다룬다(모의 편의 기능을 열지 않는 쪽이 안전하다).
 */
let exchange: ExchangeKind | null = null;
/** 서버 모드(#124, 표시용). real = 실제 모드. 받지 못하면(이전 서버 포함) null */
let aidMode: ServerModeInfo["mode"] | null = null;
let loading: Promise<void> | null = null;

export function loadServerEnv(fetchFn: typeof fetch = fetch): Promise<void> {
  if (!SERVER_MODE()) return Promise.resolve();
  const get = (path: string) => fetchFn(__SERVER_ORIGIN__ + path, { credentials: "omit", cache: "no-store", redirect: "error" });
  loading ??= (async () => {
    await Promise.all([
      (async () => {
        try {
          const res = await get(VAULT_API.info);
          if (res.ok) exchange = ServerInfo.parse(await res.json()).exchange;
        } catch {
          exchange = null;
        }
      })(),
      (async () => {
        try {
          const res = await get(VAULT_API.infoMode);
          if (res.ok) aidMode = ServerModeInfo.parse(await res.json()).mode;
        } catch {
          aidMode = null;
        }
      })(),
    ]);
  })();
  return loading;
}

/** 서버 모드(서버 모드에서만 값이 있다). 표시용: 서명·검사 판단에 쓰지 않는다 */
export function serverAidMode(): ServerModeInfo["mode"] | null {
  return SERVER_MODE() ? aidMode : null;
}

/**
 * 개발·테스트 모드 서버인지(#128). 서버가 모드를 알렸고 그 값이 test일 때만 true(모르면 실제 모드로 본다, 막는 쪽).
 * 예전에는 "모의 거래소 서버"를 개발·테스트 모드의 표시로 썼다(Pacifica 테스트넷 화면). 가상거래소가 없어져 모드로 본다.
 * 이 값은 인증 없는 서버 응답이라 단독으로 관문이 되지 않는다. 빌드 상수(__PACIFICA_TESTNET__, 기본 꺼짐)와 함께일 때만 화면을 여는 데 쓰고,
 * 그 화면은 테스트넷만 부른다(pacificaAgentAvailable). 서명·한도·주소 검사에는 쓰지 않는다.
 */
export function serverTestMode(): boolean {
  return SERVER_MODE() && aidMode === "test";
}

/**
 * 서버가 실제 거래소(MEXC)에 연결돼 있는지(#128). 서버가 mexc라고 알렸을 때만 true다.
 * 서버 정보를 못 받았거나 거래소 없음(none)이면 false: 거래소 키 입력 화면을 열지 않는다(실제 키를 쓸 곳이 없는 서버에 넣게 하지 않는다).
 * serverExchange()가 모를 때 mexc로 다루는 것과 다르게, 키를 받는 쪽은 막는 쪽으로 본다.
 */
export function serverHasExchange(): boolean {
  return SERVER_MODE() && exchange === "mexc";
}

/**
 * 실제 모드인데 거래소(CEX)는 가상(모의)인 경우(#124): 거래소 관련 화면에 "연습" 표시를 붙인다.
 * Phoenix(솔라나)는 이 값과 상관없이 늘 메인넷·실제 자금으로 표시한다.
 */
export function practiceInRealMode(): boolean {
  return serverAidMode() === "real" && isMockExchange();
}

/**
 * 서버가 모의 거래소인지(서버 모드에서만 true가 될 수 있다).
 * 모의 업비트도 모의로 본다: 실제 거래소처럼 다루면 사용자가 실제 키를 모의 환경에 넣게 된다.
 */
export function isMockExchange(): boolean {
  return SERVER_MODE() && (exchange === "mock" || exchange === "mock-upbit");
}

/** 서버 거래소 종류. 받지 못했거나 서버 모드가 아니면 mexc(실제 거래소로 다룬다) */
export function serverExchange(): ExchangeKind {
  return SERVER_MODE() && exchange ? exchange : "mexc";
}

/**
 * 이 금고로 등록할 수 있는 거래소. 서버는 거래소를 하나만 쓰므로(EXCHANGE) 서버 모드에서는 그 거래소 계열만 고를 수 있다:
 * mock-upbit → 업비트, mock·mexc → MEXC. 서버 정보를 못 받으면 serverExchange()가 mexc라 업비트를 열지 않는다(실제 업비트 어댑터 없음).
 * 데모 모드(서버 없음)는 둘 다 고를 수 있다.
 */
export function canRegister(venue: "mexc" | "upbit"): boolean {
  if (!SERVER_MODE()) return true;
  return venue === "upbit" ? serverExchange() === "mock-upbit" : serverExchange() !== "mock-upbit";
}

/**
 * 화면에 보이는 거래소 이름(이슈 #19). 서버 모드에서는 서버 거래소 모드를 따른다(mock-upbit → "가상거래소(테스트)").
 * 데모 모드(서버 없음)는 언제나 가상이므로 업비트 계열을 mock-upbit로 표시한다.
 * 서버 모드인데 서버 정보를 못 받았으면 모드를 모르므로 실제 이름을 쓴다(실제 돈을 "가상"으로 보이게 하지 않는다).
 */
export function venueName(venue: ExchangeVenue): string {
  return venueNameFor(venue, SERVER_MODE(), exchange);
}

/** venueName의 판단(테스트용으로 분리). serverMode=false는 데모, serverExchange=null은 서버 정보를 못 받은 경우 */
export function venueNameFor(venue: ExchangeVenue, serverMode: boolean, serverExchange: ExchangeKind | null): string {
  // 어떤 이름인지는 shared가 정하고, 글자만 화면 언어로 바꾼다(#134)
  if (!serverMode) return localExchangeName(venueDisplayName(venue, venue === "upbit" ? "mock-upbit" : "mexc"));
  return localExchangeName(venueDisplayName(venue, serverExchange ?? undefined));
}

/** 거래소를 고르지 않고 들어온 등록(이전 링크 #/onboarding, 재등록): 업비트를 쓸 수 있으면 업비트 */
export function defaultVenue(): "mexc" | "upbit" {
  return canRegister("upbit") ? "upbit" : "mexc";
}
