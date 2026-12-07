import { test } from "node:test";
import assert from "node:assert/strict";
import { buildQuery, DEFAULT_RECV_WINDOW, exchangeParams } from "../src/query.js";
import { DEAD, spotRequest, withdrawRequest } from "./fixtures.js";

test("exchangeParams: withdraw drops to_label and uses fixed key order", () => {
  const r = withdrawRequest();
  // 입력 순서를 섞어도 출력 순서는 같다
  const shuffled = { ...r, params: { withdrawOrderId: r.params.withdrawOrderId, amount: "500", to_label: "x", address: DEAD, netWork: "ETH", coin: "EL" } };
  for (const req of [r, shuffled]) {
    assert.deepEqual(Object.keys(exchangeParams(req)), ["coin", "netWork", "address", "amount", "withdrawOrderId"]);
  }
  assert.equal("to_label" in exchangeParams(r), false);
});

test("exchangeParams: spot order omits absent optional keys", () => {
  assert.deepEqual(exchangeParams(spotRequest()), {
    symbol: "ELUSDT",
    side: "BUY",
    type: "MARKET",
    quoteOrderQty: "25.5",
    newClientOrderId: "aidapv01SPOT",
  });
});

test("buildQuery: params, then recvWindow, then timestamp; default recvWindow", () => {
  const q = buildQuery(exchangeParams(withdrawRequest()), { timestamp: 1762941600000 });
  assert.equal(
    q,
    `coin=EL&netWork=ETH&address=${DEAD}&amount=500&withdrawOrderId=aidapv01TEST&recvWindow=${DEFAULT_RECV_WINDOW}&timestamp=1762941600000`,
  );
});

test("buildQuery: rejects reserved keys in params and bad window/timestamp", () => {
  for (const k of ["recvWindow", "timestamp", "signature"]) {
    assert.throws(() => buildQuery({ [k]: "1" }, { timestamp: 1 }), /reserved/);
  }
  assert.throws(() => buildQuery({}, { timestamp: 1, recvWindow: 60001 }), /recvWindow/);
  assert.throws(() => buildQuery({}, { timestamp: 1, recvWindow: 0 }), /recvWindow/);
  assert.throws(() => buildQuery({}, { timestamp: 1.5 }), /timestamp/);
});
