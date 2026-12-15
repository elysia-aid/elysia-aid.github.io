import { z } from "zod";

/**
 * enclave가 만든 거래소 HTTP 요청(실제 CEX 다리, docs/cex-live-contract.md).
 *
 * enclave는 구조화된 값으로 요청 전체(메서드·경로·쿼리·본문·서명 헤더)를 스스로 만든다. 실행 서버(BAS)는 이 값을 바꾸지 않고
 * 그 거래소의 허용 호스트(모드별 고정 표)로 그대로 보낸다. 서명 밖 헤더(브로커 태그: Bybit Referer, MEXC source)만 BAS가 더한다.
 * body는 서명된 문자열 그대로 보내야 한다(JSON을 다시 만들면 서명이 깨진다).
 */
export const EnclaveHttpRequest = z.strictObject({
  method: z.enum(["GET", "POST"]),
  /** 경로("/v5/order/create"). 호스트는 BAS의 모드별 표가 정한다 */
  path: z.string().regex(/^\/[A-Za-z0-9/_.-]{1,120}$/, "path"),
  /** "?" 없이 서명된 쿼리 문자열 그대로. 없으면 빈 문자열 */
  query: z.string().max(4096),
  /** 서명된 본문 문자열 그대로(GET이면 빈 문자열) */
  body: z.string().max(8192),
  /** 서명 헤더(키 ID·시각·유효 시간·서명). 값에 비밀(시크릿)은 없다 */
  headers: z.record(z.string().regex(/^[A-Za-z0-9-]{1,40}$/), z.string().max(512)),
});
export type EnclaveHttpRequest = z.infer<typeof EnclaveHttpRequest>;

/**
 * CEX 다리에서 enclave가 서명하는 엔드포인트(enclave-rules ENCLAVE_ENDPOINTS에 더한다).
 * - account.leverage: 진입 전 그 마켓 레버리지를 위임장 값(≤ 정책 상한)으로 맞추는 요청(Bybit set-leverage). MEXC는 주문 필드라 쓰지 않는다
 * - query.order: 실행 주문 ID(client_order_id) 하나의 상태 조회. 실행 접두사가 붙은 ID만
 * - query.position: 위임장 마켓 하나의 포지션 조회
 * 조회는 돈이 움직이지 않지만 서명이 필요한 비공개 읽기라서 enclave가 서명한다(BAS는 키가 없다). 예산·영수증을 바꾸지 않는다.
 * - order.cancel_stops: 위임장 마켓 하나의 트리거(손절) 주문 전체 취소. 손절에 주문 ID가 없는 거래소(MEXC planorder/cancel_all {symbol})의
 *   전용 계정 다리만, 그 다리의 탈출을 서명한 뒤에만(사용자 결정 2026-12-14). 예산·영수증을 바꾸지 않는다
 */
export const CEX_ENCLAVE_ENDPOINTS = ["account.leverage", "query.order", "query.position", "order.cancel_stops"] as const;
export type CexEnclaveEndpoint = (typeof CEX_ENCLAVE_ENDPOINTS)[number];

/** BAS가 실제 CEX로 보내는 호스트(모드별 고정 표). 서버·BAS·enclave 빌드가 같은 표를 쓴다 */
export const CEX_VENUE_HOSTS = Object.freeze({
  bybit: "api.bybit.com",
  "bybit-testnet": "api-testnet.bybit.com",
  mexc: "contract.mexc.com",
} as const);
export type CexVenueId = keyof typeof CEX_VENUE_HOSTS;
export function isCexVenueId(v: string): v is CexVenueId {
  return Object.prototype.hasOwnProperty.call(CEX_VENUE_HOSTS, v);
}
