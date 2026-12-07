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
