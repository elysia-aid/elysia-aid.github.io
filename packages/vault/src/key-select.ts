import { keyUsage, type ExchangeApprovalRequest, type KeyPermissions } from "@elysia-aid/shared";
import type { KeyPurpose } from "./envelope.js";

/**
 * 요청 종류별 서명 키 고르기(#43, 설계 v2 D18·D38).
 * - 주문 → 거래 키, 출금 → 출금 키. 그 용도의 키가 없으면 합친 키. 그것도 없으면 null(서명하지 않는다).
 * - 금고가 봉인한 키 목록과 금고가 다시 검증한 요청 종류(kind)만 본다. 서버가 보낸 access key·키 id 같은 값으로
 *   키를 고르지 않는다(규칙 3: 서버는 키를 모른다).
 * - 거래 키로 출금하거나 출금 키로 주문하는 대체는 하지 않는다. 대체는 "합친 키" 하나뿐이다.
 */
export type ApprovalKind = ExchangeApprovalRequest["kind"];

export function purposeFor(kind: ApprovalKind): Exclude<KeyPurpose, "combined"> | null {
  switch (kind) {
    case "spot_order":
      return "trade";
    case "withdraw":
      return "withdraw";
    default:
      // 모르는 종류는 어떤 키로도 서명하지 않는다(실패 시 닫힘)
      return null;
  }
}

export function selectKey<K extends { purpose: KeyPurpose }>(kind: ApprovalKind, keys: readonly K[]): K | null {
  const want = purposeFor(kind);
  if (!want) return null;
  return keys.find((k) => k.purpose === want) ?? keys.find((k) => k.purpose === "combined") ?? null;
}

/**
 * D38: 출금 권한이 있거나 확인할 수 없는 키로 하는 실행은 건별 승인(매번 생체 인증)만 허용한다.
 * 승인 세션(D13) 같은 묶음 승인에 쓸 수 있으면 true. permissions는 vaultKeyPermissions(저장된 "no"를 믿지 않음)의 결과여야 한다.
 */
export function batchApprovalAllowed(k: { permissions: KeyPermissions }): boolean {
  return !keyUsage(k.permissions).approvalEveryUse;
}
