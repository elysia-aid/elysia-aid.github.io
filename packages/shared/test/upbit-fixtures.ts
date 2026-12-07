import type { UpbitApprovalRequest } from "../src/approval.js";

/** 더미 값만 쓴다. 실제 키·주소가 아니다. 주소는 업비트 문서 예시 값이다. */
export const BTC_ADDR = "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa";
export const ACCESS = "dummy-upbit-access-key-not-real";
export const SECRET = "dummy-upbit-secret-not-a-real-key";
export const NONCE = "b2f1e3f8-2dc1-4d6f-a838-c74c49b0e39a";

type W = Extract<UpbitApprovalRequest, { kind: "withdraw" }>;
type O = Extract<UpbitApprovalRequest, { kind: "spot_order" }>;

export function upbitWithdraw(over: Partial<W["params"]> = {}) {
  return {
    approval_id: "apv_01UPW",
    kind: "withdraw",
    exchange: "upbit",
    created_at: "2026-11-12T10:00:00Z",
    expires_at: "2026-11-12T10:03:00Z",
    params: {
      currency: "BTC",
      net_type: "BTC",
      to_label: "내 콜드월렛",
      amount: "0.01",
      address: BTC_ADDR,
      transaction_type: "default",
      ...over,
    },
  } satisfies W;
}

export function upbitBuy(over: Partial<O["params"]> = {}) {
  return {
    approval_id: "apv_01UPO",
    kind: "spot_order",
    exchange: "upbit",
    created_at: "2026-11-12T10:00:00Z",
    expires_at: "2026-11-12T10:03:00Z",
    params: { market: "KRW-BTC", side: "bid", ord_type: "price", price: "10000", identifier: "aidapv01UPO", ...over },
  } satisfies O;
}

export function upbitSell(over: Partial<O["params"]> = {}) {
  return {
    ...upbitBuy(),
    params: { market: "KRW-BTC", side: "ask", ord_type: "market", volume: "0.001", identifier: "aidapv01UPO", ...over },
  } satisfies O;
}
