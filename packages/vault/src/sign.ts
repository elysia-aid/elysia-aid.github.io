import {
  ApprovalRequest,
  buildQuery,
  buildUpbitQuery,
  checkApproval,
  DEFAULT_RECV_WINDOW,
  exchangeParams,
  POLICY_FAILURE_TEXT,
  SignedSubmission,
  UpbitApprovalRequest,
  upbitBody,
  UpbitSignedSubmission,
  type ExchangeApprovalRequest,
  type ExchangeSubmission,
  type PolicyFailure,
} from "@elysia-aid/shared";
import type { Opened, OpenedKey } from "./session.js";
import { batchApprovalAllowed, selectKey } from "./key-select.js";

/**
 * 승인 요청 → 서명 (design-v1 "서명 (금고)", CLAUDE.md 규칙 3).
 * 서버가 보낸 문자열을 서명하지 않는다. params를 다시 검증하고, 금고 정책을 검사한 뒤, 서명 대상을 params에서 스스로 만든다.
 * - MEXC: 쿼리(params + recvWindow + timestamp) → HMAC-SHA256 hex
 * - 업비트: 바디(upbitBody) → 정규 쿼리 → SHA-512 query_hash → JWT(HS512, 새 nonce)
 * 금고의 거래소와 요청의 거래소가 다르면 서명하지 않는다.
 *
 * 서명 키(#43, 설계 v2 D18·D38): 다시 검증한 요청 종류로 금고 키 목록에서 고른다(주문 → 거래 키, 출금 → 출금 키,
 * 없으면 합친 키). 고를 키가 없으면 서명하지 않는다(no_key_for_kind). 서버가 보낸 값으로 키를 고르지 않는다.
 * 고른 키에 출금 권한이 있거나 확인할 수 없으면 승인 세션(auth = "session")으로는 서명하지 않는다(session_not_allowed).
 */
/** 금고 키 선택에서 나오는 거절 사유(서버 정책 문구와 별개, 금고 화면 전용) */
export type KeyFailure = "no_key_for_kind" | "session_not_allowed";
export type SignFailure = { ok: false; reasons: { code: PolicyFailure | KeyFailure; detail: string }[] };
export type SignOutcome =
  | { ok: true; submission: ExchangeSubmission; /** 서명한 정규 쿼리(데모 화면 표시용, 서명 아님) */ query: string }
  | { ok: false; policy: SignFailure };

/** usedLast24h: 최근 24시간 이 금고가 서명한 자산별 합계(D26 부가 하루 한도). 없으면 0으로 본다 */
export async function signApproval(
  approval: ExchangeApprovalRequest,
  opened: Opened,
  now = Date.now(),
  auth: "passkey" | "session" = "passkey",
  usedLast24h?: Readonly<Record<string, string>>,
): Promise<SignOutcome> {
  // 먼저 요청의 거래소에 맞는 스키마로 다시 검증한다(모르는 키·잘못된 값은 여기서 예외)
  const exchange = (approval as { exchange?: unknown }).exchange;
  const a: ExchangeApprovalRequest = exchange === "upbit" ? UpbitApprovalRequest.parse(approval) : ApprovalRequest.parse(approval);
  if (a.exchange !== opened.exchange) {
    return { ok: false, policy: { ok: false, reasons: [{ code: "exchange_mismatch", detail: `${a.exchange} ≠ ${opened.exchange}` }] } };
  }
  // 키 선택은 정책 검사보다 먼저: 쓸 키가 없거나 세션으로 쓸 수 없는 키면 다른 검사 결과와 상관없이 서명하지 않는다
  const keyFailure = checkKey(a.kind, opened, auth);
  if (keyFailure) return { ok: false, policy: { ok: false, reasons: [keyFailure] } };
  const policy = checkApproval(a, { addressBook: opened.addressBook, policy: opened.policy, now, usedLast24h });
  if (!policy.ok) return { ok: false, policy };

  if (a.exchange === "upbit" && opened.exchange === "upbit") {
    const key = selectKey(a.kind, opened.keys)!;
    const query = buildUpbitQuery(upbitBody(a));
    const authorization = await key.signer.token(key.accessKey, query);
    return {
      ok: true,
      query,
      submission: UpbitSignedSubmission.parse({ exchange: "upbit", approval_id: a.approval_id, access_key: key.accessKey, authorization, auth }),
    };
  }
  if (a.exchange === "mexc" && opened.exchange === "mexc") {
    const key = selectKey(a.kind, opened.keys)!;
    const query = buildQuery(exchangeParams(a), { timestamp: now, recvWindow: DEFAULT_RECV_WINDOW });
    const signature = await key.signer.sign(query);
    return { ok: true, query, submission: SignedSubmission.parse({ approval_id: a.approval_id, access_key: key.accessKey, query, signature, auth }) };
  }
  throw new Error("unreachable: exchange checked above");
}

const KIND_TEXT = { spot_order: "주문(거래 키)", withdraw: "출금(출금 키)" } as const;

function checkKey(kind: ExchangeApprovalRequest["kind"], opened: Opened, auth: "passkey" | "session"): SignFailure["reasons"][number] | null {
  const keys: readonly OpenedKey[] = opened.keys;
  const key = selectKey(kind, keys);
  if (!key) return { code: "no_key_for_kind", detail: `${KIND_TEXT[kind] ?? kind}: 해당 용도의 키도 합친 키도 없습니다` };
  if (auth === "session" && !batchApprovalAllowed(key)) {
    return { code: "session_not_allowed", detail: `${KIND_TEXT[kind] ?? kind}: 출금 권한이 있거나 확인되지 않은 키(D38)` };
  }
  return null;
}

export const POLICY_TEXT: Record<string, string> = {
  ...POLICY_FAILURE_TEXT,
  no_key_for_kind: "이 요청에 쓸 키가 금고에 없어 서명하지 않았습니다(주문은 거래 키, 출금은 출금 키, 없으면 합친 키)",
  session_not_allowed: "출금 권한이 있거나 확인되지 않은 키라 승인 세션으로는 서명하지 않습니다. 생체 인증으로 승인하세요",
};
