import type { ApprovalRequest } from "../src/approval.js";

/** 더미 값만 쓴다. 실제 키·주소가 아니다. */
export const DEAD = "0x000000000000000000000000000000000000dEaD";

export function withdrawRequest(over: Partial<Extract<ApprovalRequest, { kind: "withdraw" }>["params"]> = {}) {
  return {
    approval_id: "apv_01TEST",
    kind: "withdraw",
    exchange: "mexc",
    created_at: "2026-11-12T10:00:00Z",
    expires_at: "2026-11-12T10:05:00Z",
    params: {
      coin: "EL",
      netWork: "ETH",
      to_label: "내 메타마스크",
      address: DEAD,
      amount: "500",
      withdrawOrderId: "aidapv01TEST",
      ...over,
    },
    display: { fee: "224 EL", net_amount: "276 EL", first_time_address: false },
    intent_text: "EL 500개 내 메타마스크로 보내줘",
  } satisfies ApprovalRequest;
}

export function spotRequest(over: Partial<Extract<ApprovalRequest, { kind: "spot_order" }>["params"]> = {}) {
  return {
    approval_id: "apv_01SPOT",
    kind: "spot_order",
    exchange: "mexc",
    created_at: "2026-11-12T10:00:00Z",
    expires_at: "2026-11-12T10:05:00Z",
    params: {
      symbol: "ELUSDT",
      side: "BUY",
      type: "MARKET",
      quoteOrderQty: "25.5",
      newClientOrderId: "aidapv01SPOT",
      ...over,
    },
  } satisfies ApprovalRequest;
}
