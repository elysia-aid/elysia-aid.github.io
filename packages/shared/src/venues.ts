import type { ExchangeVenue } from "./exchange-name.js";
import { checkTagAgainst, signedTagOf, type BrokerTagCheck, type BrokerTagMissingReason } from "./broker-tag.js";
import type { ProbeStep, VenueProbes } from "./key-probe.js";

/** 탐침 목록의 타입을 ProbeStep으로 고정한다(객체 리터럴 추론이 fixed를 넓히지 않게) */
const probeSteps = (s: readonly ProbeStep[]): readonly ProbeStep[] => s;

/**
 * 거래소별 기능표(설계 v2 D35). 거래소를 붙일 때 이 표를 먼저 채운다.
 * 서버·금고·(이후) enclave·로컬 서명기가 같은 표를 쓴다. 확인하지 않은 값은 "unknown"으로 두고 추측하지 않는다.
 * 브라우저에서도 돌아야 하므로 Node 전용 API를 쓰지 않는다.
 */

export type Unknown = "unknown";
export type Maybe<T> = T | Unknown;

/** 거래소가 검증하는 서명 방식 */
export type SigningScheme = "hmac-sha256-hex" | "jwt-hs512" | "ed25519" | "rsa";

/**
 * 브로커 태그 위치(D27, 규칙 8 개정안).
 * - header: 서명 밖. 서버가 설정값(예: MEXC_BROKER_ID)으로 붙인다.
 * - signed_param: 서명 대상 안. 서명하는 쪽(금고·enclave·로컬 서명기)이 이 표에 내장된 value를 넣는다. 서버가 보낸 값은 쓰지 않는다.
 * - none: 거래소에 브로커 태그가 없다.
 */
export type BrokerTagPlacement =
  | { placement: "header"; header: string }
  | { placement: "signed_param"; param: string; value: string }
  | { placement: "none" };

export interface VenueCapabilities {
  venue: ExchangeVenue;
  /** 지원하는 서명 방식. 첫 값이 지금 쓰는 방식 */
  signing: readonly Maybe<SigningScheme>[];
  /** 키 등록 방식(D30): 공개키만 등록할 수 있으면 public_key */
  registration: Maybe<"paste_secret" | "public_key">;
  brokerTag: Maybe<BrokerTagPlacement>;
  /** 키 권한 조회(D7, D31, D38): full = 모든 권한을 API로 확인 가능, partial = 일부만 */
  permissionQuery: Maybe<"full" | "partial" | "none">;
  /**
   * 키 권한 탐침 목록과 응답 판정표(D39 1절, #44). 금고·서버·(이후) enclave·로컬 서명기가 이 표만 쓴다(key-probe.ts).
   * 잔고·기록 조회와 "존재하지 않는 대상" 취소만 둔다. 주문·출금 생성, 부작용이 있는 요청은 넣지 않는다.
   * 서명 재사용 실측(D39 1절) 전에는 서버가 이 탐침을 가상거래소에서만 전달한다.
   */
  permissionProbes: VenueProbes;
  /** 서브 계정 전용 API 키(D28 운용 계정) */
  subAccountKeys: Maybe<boolean>;
  /** 거래소 자체 일일 한도 설정(D26) */
  nativeDailyLimit: Maybe<boolean>;
  /** 키당 IP 화이트리스트 최대 개수와, IP를 묶지 않은 키의 만료(일)(D36) */
  ipWhitelist: { maxPerKey: Maybe<number>; unboundKeyExpiresDays: Maybe<number | null> };
  /** 요청 한도가 걸리는 단위(D36) */
  rateLimitScope: Maybe<readonly ("ip" | "account" | "key")[]>;
  /** 같은 클라이언트 주문 ID를 다시 보내면 거부하는지(enclave 재전송 방지) */
  rejectsDuplicateClientOrderId: Maybe<boolean>;
  testnet: Maybe<boolean>;
  /** 값의 출처. 확인한 근거를 적는다 */
  sources: readonly string[];
}

/** 표와 그 안의 객체·배열을 모두 고정한다. 서명 대상 태그 값(D27)이 실행 중에 바뀌지 않게 한다 */
function deepFreeze<T>(o: T): T {
  if (o !== null && typeof o === "object") {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

/** 실행 중에 바꿀 수 없다(값과 중첩 객체까지 Object.freeze) */
export const VENUE_CAPABILITIES: Readonly<Record<ExchangeVenue, VenueCapabilities>> = deepFreeze({
  mexc: {
    venue: "mexc",
    signing: ["hmac-sha256-hex", "unknown"],
    registration: "paste_secret",
    brokerTag: { placement: "header", header: "source" },
    permissionQuery: "partial",
    permissionProbes: {
      // 서버 조회 키 탐침(probeMexcReadKey)과 같은 4단계. 지갑 탐침은 멈추지 않고 단계마다 따로 판정한다(D39 1절)
      steps: probeSteps([
        { id: "account", permission: "read", method: "GET", path: "/api/v3/account", fixed: {}, target: null },
        { id: "withdrawHistory", permission: "read", method: "GET", path: "/api/v3/capital/withdraw/history", fixed: { limit: "1" }, target: null },
        { id: "tradeWrite", permission: "trade", method: "DELETE", path: "/api/v3/order", fixed: { symbol: "BTCUSDT" }, target: "origClientOrderId" },
        { id: "withdrawWrite", permission: "withdraw", method: "DELETE", path: "/api/v3/capital/withdraw", fixed: {}, target: "id" },
      ]),
      errorShape: "mexc",
      noPermission: [700007, 401, 26],
      recordNotFound: [22222, -2011],
      notes: [
        "권한 오류 700007은 실측(2026-11-13). 22222(없는 출금)·-2011(없는 주문)은 문서·가상거래소 기준이고 실측 전",
        "서명이 쿼리만 덮어 다른 엔드포인트 재사용 가능성 실측 전(D39 1절): 실제 MEXC에는 전달 경로를 열지 않는다",
      ],
    },
    subAccountKeys: "unknown",
    nativeDailyLimit: "unknown",
    ipWhitelist: { maxPerKey: 10, unboundKeyExpiresDays: 90 },
    rateLimitScope: "unknown",
    rejectsDuplicateClientOrderId: "unknown",
    testnet: "unknown",
    sources: [
      "서명: MexcSigner(HMAC-SHA256 hex), 비대칭 키 지원 여부는 MEXC 확인 필요",
      "브로커 태그: source 헤더(MexcAdapter.sendSigned)",
      "IP: 키당 최대 10개, IP 미지정 키 90일 만료(elysia-perp-broker-api README)",
      "권한 조회: Spot 'View Account Details' 없는 키는 권한 목록이 안 나옴(elysia-perp-broker-api README)",
    ],
  },
  upbit: {
    venue: "upbit",
    signing: ["jwt-hs512"],
    registration: "paste_secret",
    brokerTag: "unknown",
    permissionQuery: "unknown",
    permissionProbes: {
      // 실측 전 추정(업비트 문서 기준, 가상 업비트와 같다): 자산 조회, 출금 목록, 주문 취소(identifier), 출금 취소(uuid)
      steps: probeSteps([
        { id: "account", permission: "read", method: "GET", path: "/v1/accounts", fixed: {}, target: null },
        { id: "withdrawHistory", permission: "read", method: "GET", path: "/v1/withdraws", fixed: { limit: "1" }, target: null },
        { id: "tradeWrite", permission: "trade", method: "DELETE", path: "/v1/order", fixed: {}, target: "identifier" },
        { id: "withdrawWrite", permission: "withdraw", method: "DELETE", path: "/v1/withdraws/coin", fixed: {}, target: "uuid" },
      ]),
      errorShape: "upbit",
      noPermission: ["out_of_scope"],
      recordNotFound: ["order_not_found", "withdraw_not_found"],
      notes: ["경로·오류 이름은 업비트 문서 기준 추정, 실측 전(design-v2 미결 사항)"],
    },
    subAccountKeys: "unknown",
    nativeDailyLimit: "unknown",
    ipWhitelist: { maxPerKey: "unknown", unboundKeyExpiresDays: "unknown" },
    rateLimitScope: "unknown",
    rejectsDuplicateClientOrderId: "unknown",
    testnet: "unknown",
    sources: ["서명: UpbitSigner(JWT HS512)"],
  },
} satisfies Record<ExchangeVenue, VenueCapabilities>);

export function venueCapabilities(venue: ExchangeVenue): VenueCapabilities {
  return VENUE_CAPABILITIES[venue];
}

/**
 * 서명하는 쪽(금고·enclave·로컬 서명기)이 서명 대상에 넣을 브로커 태그.
 * 값은 이 표에서만 가져온다. 서버가 보낸 값을 받는 인자는 일부러 두지 않는다(규칙 3, D27).
 * 서명 대상 안에 태그를 넣지 않는 거래소는 null.
 */
export function signedBrokerTag(venue: ExchangeVenue): { param: string; value: string } | null {
  return signedTagOf(VENUE_CAPABILITIES[venue].brokerTag);
}

export type { BrokerTagCheck, BrokerTagMissingReason };

/**
 * 서버가 주문 전송 직전에 하는 브로커 태그 확인(규칙 8, D27). 출금에는 쓰지 않는다.
 * 태그는 수수료(리베이트) 귀속용이므로 **결과와 관계없이 주문을 막지 않는다**. 결과는 journey에 남긴다(규칙 10).
 * 판단 규칙은 broker-tag.ts의 checkTagAgainst에 있다({tagged:true} 또는 {tagged:false, reason}).
 */
export function checkBrokerTag(venue: ExchangeVenue, sent: { configuredId?: string | undefined; query?: string | undefined }): BrokerTagCheck {
  return checkTagAgainst(VENUE_CAPABILITIES[venue].brokerTag, sent);
}

// ── 실제 CEX 선물 다리의 키 권한 탐침 표(D39, docs/cex-live-contract.md §6) ─────────────────────

/** 사용자가 거래소에서 만든 거래 전용 키(CexTradeKey)를 금고가 탐침하는 거래소(위임장 다리 이름, 테스트넷 포함) */
export const CEX_PROBE_VENUES = ["bybit", "bybit-testnet", "mexc"] as const;
export type CexProbeVenue = (typeof CEX_PROBE_VENUES)[number];

/** CEX 탐침 한 단계. 돈이 움직이지 않는 요청만(조회, "없는 대상" 취소) */
export interface CexProbeStep {
  id: "apiKeyInfo" | "accountInfo" | "assets" | "cancelMissing";
  /** key_info = 키 권한·IP·통합계정 조회, account_mode = 마진 방식 조회, read = 잔고 조회, trade = 없는 주문 취소 */
  checks: "key_info" | "account_mode" | "read" | "trade";
  method: "GET" | "POST";
  path: string;
  /** GET 쿼리 고정 인자(지금 표에는 없다: 쿼리는 "") */
  query: Readonly<Record<string, string>>;
  /** POST 본문 고정 인자(이 순서 다음에 target). GET은 null */
  body: Readonly<Record<string, string>> | null;
  /** 본문의 "없는 대상" 주문 ID 인자. 값은 newCexProbeId()(aid-probe- + 무작위) */
  target: string | null;
}

export interface CexProbeTable {
  family: "bybit" | "mexc";
  steps: readonly CexProbeStep[];
  /** 서명 헤더 이름(이 집합과 정확히 같아야 한다) */
  headers: readonly string[];
  /** 유효 시간 헤더 값: Bybit X-BAPI-RECV-WINDOW(밀리초), MEXC Recv-Window(초). 정책 서명 유효 시간 5초 */
  recvWindow: string;
  /** 권한 오류 코드(이 코드일 때만 "권한 없음") */
  noPermission: readonly number[];
  /** 대상 없음 코드(권한이 있어 거래소가 대상을 찾아봄) */
  recordNotFound: readonly number[];
  /** 거래소가 요청 IP를 키의 IP 목록에 없다고 거부한 코드 */
  ipMismatch: readonly number[];
  /** 키·서명 오류(키나 시크릿이 틀렸거나 만료) */
  authFailed: readonly number[];
  notes: readonly string[];
}

const bybitProbe = (): CexProbeTable => ({
  family: "bybit",
  steps: [
    { id: "apiKeyInfo", checks: "key_info", method: "GET", path: "/v5/user/query-api", query: {}, body: null, target: null },
    { id: "accountInfo", checks: "account_mode", method: "GET", path: "/v5/account/info", query: {}, body: null, target: null },
  ],
  headers: ["X-BAPI-API-KEY", "X-BAPI-TIMESTAMP", "X-BAPI-RECV-WINDOW", "X-BAPI-SIGN"],
  recvWindow: "5000",
  noPermission: [10005],
  recordNotFound: [],
  ipMismatch: [10010],
  authFailed: [10003, 10004, 10007, 33004],
  notes: [
    "문서(2026-12-14, bybit-exchange.github.io/docs/v5/guide·user/apikey-info·account/account-info·error): 서명 = 소문자 hex HMAC-SHA256(timestamp + apiKey + recv_window + queryString), recv_window 밀리초",
    "query-api: readOnly(0 읽기·쓰기, 1 읽기 전용), permissions(Wallet: AccountTransfer·SubMemberTransfer·SubMemberTransferList·Withdraw), ips, type(1 개인, 2 외부 앱), uta(1 통합계정), isMaster",
    "account/info: marginMode(ISOLATED_MARGIN·REGULAR_MARGIN·PORTFOLIO_MARGIN), unifiedMarginStatus(1 클래식, 3·4 UTA1.0, 5·6 UTA2.0)",
    "IP를 묶지 않은 키의 ips 값(\"*\" 또는 빈 목록)은 문서에 없다: 둘 다 묶지 않은 것으로 보고 막는다. 첫 실거래 전 테스트넷 실측으로 확인한다",
    "서명 재사용(D39 1절, 실측 전): 서명이 경로를 덮지 않고 두 탐침 모두 빈 payload라, 같은 서명이 recv_window(5초) 안에 인자 없는 다른 요청(빈 본문 POST 포함, 예: 키 삭제)에도 맞을 수 있다. 실측 전에는 실제 Bybit에 이 탐침을 보내지 않는다",
  ],
});

/**
 * 거래소별 CEX 탐침 표(D39 1절: 지갑이 이 표대로 쿼리를 만들어 서명하고, 서버·BAS는 이 표와 같은 모양만 전달한다).
 * MEXC 선물에는 출금 API가 없어 출금·이체 권한은 탐침하지 않는다(계약 §6: 문서 + 사용자의 거래소 화면 확인). IP 묶음도 조회할 수 없다.
 */
export const CEX_PROBE_TABLE: Readonly<Record<CexProbeVenue, CexProbeTable>> = deepFreeze({
  bybit: bybitProbe(),
  "bybit-testnet": bybitProbe(),
  mexc: {
    family: "mexc",
    steps: [
      { id: "assets", checks: "read", method: "GET", path: "/api/v1/private/account/assets", query: {}, body: null, target: null },
      { id: "cancelMissing", checks: "trade", method: "POST", path: "/api/v1/private/order/cancel_with_external", query: {}, body: { symbol: "BTC_USDT" }, target: "externalOid" },
    ],
    headers: ["ApiKey", "Request-Time", "Recv-Window", "Signature", "Content-Type"],
    recvWindow: "5",
    noPermission: [701, 702, 703, 704],
    recordNotFound: [2040],
    ipMismatch: [406],
    authFailed: [401, 402, 602],
    notes: [
      "문서(2026-12-14, mexcdevelop.github.io/apidocs/contract_v1_en): 서명 = HMAC-SHA256(accessKey + Request-Time + 파라미터 문자열), GET은 사전순 key=value&, POST는 보내는 JSON 문자열 그대로",
      "Recv-Window는 초 단위(기본 10, 최대 60). externalOid는 최대 32자(오류 2030) → 탐침 ID는 aid-probe- + 22 hex(32자)",
      "701~704는 권한 오류(조회·수정). 2040(order not exist)은 order/cancel 응답 예시에만 있고 cancel_with_external의 없는 ID 응답은 문서에 없다(실측 전)",
      "cancel_with_external은 문서에 '(Under maintenance)'로 표시돼 있다: 결론이 나지 않으면 막는다(실측 전)",
      "서명 재사용(D39 1절, 실측 전): 서명이 메서드·경로를 덮지 않는다. 없는 주문 취소 본문 서명이 Recv-Window(5초) 안에 같은 심볼 전체 취소(order/cancel_all {symbol})에, 잔고 조회의 빈 payload 서명이 인자 없는 전체 취소에 다시 쓰일 수 있는지 실측 전이다. 실측 전에는 실제 MEXC에 이 탐침을 보내지 않는다",
    ],
  },
} satisfies Record<CexProbeVenue, CexProbeTable>);

export function isCexProbeVenue(v: unknown): v is CexProbeVenue {
  return typeof v === "string" && (CEX_PROBE_VENUES as readonly string[]).includes(v);
}
