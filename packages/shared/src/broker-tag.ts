import type { BrokerTagPlacement, Maybe } from "./venues.js";

/**
 * 브로커 태그 판단의 순수 함수(D27, 규칙 8). 공개 API는 venues.ts의 signedBrokerTag·checkBrokerTag이고,
 * 이 파일은 index.ts에서 내보내지 않는다(패키지 밖에서는 표 대신 임의 값을 넣을 수 없게).
 * 표 값을 바꿀 수 없으므로(Object.freeze) signed_param 경우는 테스트가 이 함수에 직접 값을 넣어 확인한다.
 */

export function signedTagOf(t: Maybe<BrokerTagPlacement>): { param: string; value: string } | null {
  return t !== "unknown" && t.placement === "signed_param" ? { param: t.param, value: t.value } : null;
}

/** 브로커 태그를 붙이지 못한 사유(journey에 남긴다) */
export type BrokerTagMissingReason =
  /** header 방식인데 서버 설정값(예: MEXC_BROKER_ID)이 없다 */
  | "broker_id_not_set"
  /** signed_param 방식인데 서명된 쿼리에 표의 값이 정확히 한 번 들어 있지 않다 */
  | "signed_tag_missing"
  /** 거래소에 브로커 태그가 없다 */
  | "venue_has_no_tag"
  /** 거래소의 태그 위치를 아직 확인하지 않았다 */
  | "placement_unknown";

/** 기록용 결과. 태그는 수수료(리베이트) 귀속용이므로 어느 결과도 주문을 막는 데 쓰지 않는다(규칙 8) */
export type BrokerTagCheck = { tagged: true } | { tagged: false; reason: BrokerTagMissingReason };

/**
 * - header: 서버 설정값이 있으면 tagged.
 * - signed_param: 서명된 쿼리에 표의 값이 정확히 한 번 들어 있으면 tagged.
 * - none·unknown: tagged=false와 그 사유.
 */
export function checkTagAgainst(t: Maybe<BrokerTagPlacement>, sent: { configuredId?: string | undefined; query?: string | undefined }): BrokerTagCheck {
  if (t === "unknown") return { tagged: false, reason: "placement_unknown" };
  if (t.placement === "none") return { tagged: false, reason: "venue_has_no_tag" };
  if (t.placement === "header") return sent.configuredId ? { tagged: true } : { tagged: false, reason: "broker_id_not_set" };
  const params = new URLSearchParams(sent.query ?? "");
  return params.getAll(t.param).length === 1 && params.get(t.param) === t.value ? { tagged: true } : { tagged: false, reason: "signed_tag_missing" };
}
