import { createHash } from "node:crypto";
import { base58Encode } from "../src/pacifica.js";
import { phoenixClientOrderId, type PhoenixMainnetTable, type PhoenixOrderApproval } from "../src/phoenix.js";

/** 시험용 가짜 32바이트 주소(문자열의 sha256). 실제 Phoenix 계정이 아니다 */
export const fakeKey = (s: string): string => base58Encode(createHash("sha256").update(s).digest());

/** 시험용 Phoenix 표(가짜 주소). 실제 메인넷 표는 사람이 채운다 */
export const FAKE_PHOENIX_TABLE: PhoenixMainnetTable = {
  perp_asset_map: fakeKey("perp-asset-map"),
  global_trader_index: [fakeKey("gti-0"), fakeKey("gti-1")],
  active_trader_buffer: [fakeKey("atb-0"), fakeKey("atb-1")],
  markets: [{ symbol: "SOL", orderbook: fakeKey("orderbook-sol"), tick_size_usdc: "0.001", base_lot_size: "0.01", max_base_size: "1", max_price_usdc: "200" }],
  sponsor_fee_payers: [fakeKey("sponsor")],
  source: "test fixture",
};

export function fakeApproval(over: Partial<PhoenixOrderApproval> & { authority: string; delegate: string }, params: Partial<PhoenixOrderApproval["params"]> = {}): PhoenixOrderApproval {
  const approval_id = over.approval_id ?? "apv_phx_test1";
  return {
    approval_id,
    exchange: "phoenix",
    network: "mainnet",
    kind: "order",
    created_at: "2026-12-07T00:00:00.000Z",
    expires_at: "2026-12-07T00:10:00.000Z",
    trader_pda_index: 1,
    fee_payer: over.authority,
    ...over,
    params: {
      market: "SOL",
      side: "buy",
      size: "0.5",
      limit_price: "150.123",
      time_in_force: "IOC",
      reduce_only: false,
      client_order_id: phoenixClientOrderId(approval_id),
      ...params,
    },
  };
}
