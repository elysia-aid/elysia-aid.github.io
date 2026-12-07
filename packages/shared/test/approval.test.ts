import { test } from "node:test";
import assert from "node:assert/strict";
import { ApprovalRequest, SignedSubmission, SpotOrderParams } from "../src/approval.js";
import { spotRequest, withdrawRequest } from "./fixtures.js";

test("schema: valid withdraw and spot order requests parse", () => {
  assert.equal(ApprovalRequest.parse(withdrawRequest()).kind, "withdraw");
  assert.equal(ApprovalRequest.parse(spotRequest()).kind, "spot_order");
});

test("schema: unknown keys in params are rejected (no smuggled exchange params)", () => {
  const r = withdrawRequest() as Record<string, unknown>;
  r.params = { ...(r.params as object), memo: "x" };
  assert.equal(ApprovalRequest.safeParse(r).success, false);
});

test("schema: amount must be a plain decimal string", () => {
  for (const amount of ["1e3", "-1", "01", "1.", ".5", " 1", "1,000", ""]) {
    assert.equal(ApprovalRequest.safeParse(withdrawRequest({ amount })).success, false, amount);
  }
  for (const amount of ["0", "500", "0.00000001", "1275.6"]) {
    assert.equal(ApprovalRequest.safeParse(withdrawRequest({ amount })).success, true, amount);
  }
});

test("schema: MARKET needs exactly one of quantity / quoteOrderQty and no price", () => {
  const base = spotRequest().params;
  const ok = (p: object) => SpotOrderParams.safeParse(p).success;
  assert.equal(ok({ ...base, quoteOrderQty: undefined, quantity: "10" }), true);
  assert.equal(ok({ ...base, quantity: "10" }), false); // 둘 다
  assert.equal(ok({ ...base, quoteOrderQty: undefined }), false); // 둘 다 없음
  assert.equal(ok({ ...base, price: "1" }), false);
});

test("schema: LIMIT needs quantity and price, no quoteOrderQty", () => {
  const base = { ...spotRequest().params, type: "LIMIT", quoteOrderQty: undefined };
  const ok = (p: object) => SpotOrderParams.safeParse(p).success;
  assert.equal(ok({ ...base, quantity: "10", price: "0.5" }), true);
  assert.equal(ok({ ...base, quantity: "10" }), false);
  assert.equal(ok({ ...base, quantity: "10", price: "0.5", quoteOrderQty: "5" }), false);
});

test("schema: expires_at must be after created_at", () => {
  const r = { ...withdrawRequest(), expires_at: "2026-11-12T09:59:59Z" };
  assert.equal(ApprovalRequest.safeParse(r).success, false);
});

test("schema: SignedSubmission requires lowercase 64-hex signature", () => {
  const s = { approval_id: "apv_01TEST", access_key: "mx0-dummy", query: "a=1", signature: "a".repeat(64) };
  assert.equal(SignedSubmission.safeParse(s).success, true);
  assert.equal(SignedSubmission.safeParse({ ...s, signature: "A".repeat(64) }).success, false);
  assert.equal(SignedSubmission.safeParse({ ...s, signature: "a".repeat(63) }).success, false);
  assert.equal(SignedSubmission.safeParse({ ...s, auth: "session" }).success, true);
  assert.equal(SignedSubmission.safeParse({ ...s, auth: "pin" }).success, false);
  assert.equal(SignedSubmission.safeParse({ ...s, secret_key: "x" }).success, false);
});
