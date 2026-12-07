import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAndCompare } from "../src/compare.js";
import { buildQuery, exchangeParams } from "../src/query.js";
import { spotRequest, withdrawRequest } from "./fixtures.js";
import type { ApprovalRequest } from "../src/approval.js";

const NOW = 1762941600000;
const W = withdrawRequest();
const good = (ts = NOW, rw = 30000) => buildQuery(exchangeParams(W), { timestamp: ts, recvWindow: rw });
const reason = (q: string, approval: Pick<ApprovalRequest, "kind" | "params"> = W, now = NOW) => {
  const r = parseAndCompare(q, approval, { now });
  return r.ok ? "ok" : `${r.reason}${r.key ? `:${r.key}` : ""}`;
};

test("compare: query built by the vault from approved params passes", () => {
  assert.deepEqual(parseAndCompare(good(), W, { now: NOW + 5000 }), { ok: true, timestamp: NOW, recvWindow: 30000 });
  const s = spotRequest();
  const q = buildQuery(exchangeParams(s), { timestamp: NOW });
  assert.equal(reason(q, s), "ok");
});

test("compare: tampered value is rejected (amount, address, coin)", () => {
  assert.equal(reason(good().replace("amount=500", "amount=5000")), "value_mismatch:amount");
  assert.equal(reason(good().replace("dEaD", "dEaE")), "value_mismatch:address");
  assert.equal(reason(good().replace("coin=EL", "coin=USDT")), "value_mismatch:coin");
});

test("compare: approval changed after signing is rejected", () => {
  assert.equal(reason(good(), withdrawRequest({ amount: "499" })), "value_mismatch:amount");
});

test("compare: missing, extra, duplicate and signature keys are rejected", () => {
  assert.equal(reason(good().replace("&withdrawOrderId=aidapv01TEST", "")), "missing_key:withdrawOrderId");
  assert.equal(reason(good().replace(/&timestamp=\d+/, "")), "missing_key:timestamp");
  assert.equal(reason(`${good()}&memo=x`), "unexpected_key:memo");
  assert.equal(reason(`${good()}&to_label=x`), "unexpected_key:to_label");
  assert.equal(reason(`${good()}&amount=500`), "duplicate_key:amount");
  assert.equal(reason(`${good()}&signature=${"a".repeat(64)}`), "signature_in_query");
  assert.equal(reason(""), "empty_query");
});

test("compare: recvWindow must be an integer in 1..60000", () => {
  for (const rw of ["0", "60001", "-1", "1.5", "abc", "030000"]) {
    assert.equal(reason(good().replace("recvWindow=30000", `recvWindow=${rw}`)), "invalid_recv_window", rw);
  }
});

test("compare: timestamp must be a positive integer inside the window", () => {
  assert.equal(reason(good().replace(`timestamp=${NOW}`, "timestamp=1e12")), "invalid_timestamp");
  assert.equal(reason(good(), W, NOW + 30000), "ok");
  assert.equal(reason(good(), W, NOW + 30001), "expired");
  assert.equal(reason(good(NOW + 1000)), "ok");
  assert.equal(reason(good(NOW + 1001)), "timestamp_in_future");
});

test("compare: same values in a different order or encoding are rejected", () => {
  const p = exchangeParams(W);
  const reordered = new URLSearchParams({ amount: p.amount!, coin: p.coin!, netWork: p.netWork!, address: p.address!, withdrawOrderId: p.withdrawOrderId!, recvWindow: "30000", timestamp: String(NOW) }).toString();
  assert.equal(reason(reordered), "non_canonical");
  assert.equal(reason(good().replace("coin=EL", "coin=%45L")), "non_canonical");
  assert.equal(reason(good().replace("recvWindow=30000&", "recvWindow=30000&&")), "non_canonical");
});
