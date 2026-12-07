import { test } from "node:test";
import assert from "node:assert/strict";
import { checkApproval, compareDecimal, VaultPolicy, type PolicyContext } from "../src/vault-policy.js";
import type { ApprovalRequest } from "../src/approval.js";
import { DEAD, spotRequest, withdrawRequest } from "./fixtures.js";

const NOW = Date.parse("2026-11-12T10:01:00Z");
const ctx: PolicyContext = {
  addressBook: [{ label: "내 메타마스크", netWork: "ETH", address: DEAD.toLowerCase() }],
  policy: { limits: { EL: "5000", USDT: "100" }, symbols: [{ symbol: "ELUSDT", base: "EL", quote: "USDT" }] },
  now: NOW,
};
const codes = (a: ApprovalRequest, c: PolicyContext = ctx) => {
  const r = checkApproval(a, c);
  return r.ok ? ["ok"] : r.reasons.map((x) => x.code);
};

test("compareDecimal: exact, scale-independent", () => {
  assert.equal(compareDecimal("1.10", "1.1"), 0);
  assert.equal(compareDecimal("0.30000000000000001", "0.3"), 1);
  assert.equal(compareDecimal("100", "99.999999999"), 1);
  assert.equal(compareDecimal("0", "0.00000001"), -1);
});

test("policy: withdraw to address book entry within limit passes (EVM address case-insensitive)", () => {
  assert.deepEqual(codes(withdrawRequest()), ["ok"]);
  assert.deepEqual(codes(withdrawRequest({ amount: "5000" })), ["ok"]);
});

test("policy: withdraw rejects unknown label, network mismatch, other address", () => {
  assert.deepEqual(codes(withdrawRequest({ to_label: "남의 지갑" })), ["address_not_in_book"]);
  assert.deepEqual(codes(withdrawRequest({ netWork: "BSC" })), ["address_not_in_book"]);
  assert.deepEqual(codes(withdrawRequest({ address: "0x000000000000000000000000000000000000bEEF" })), ["address_not_in_book"]);
});

test("policy: non-EVM addresses compare exactly", () => {
  const c = { ...ctx, addressBook: [{ label: "trx", netWork: "TRX", address: "TAbcDEF" }] };
  assert.deepEqual(codes(withdrawRequest({ to_label: "trx", netWork: "TRX", address: "TAbcDEF" }), c), ["ok"]);
  assert.deepEqual(codes(withdrawRequest({ to_label: "trx", netWork: "TRX", address: "tabcdef" }), c), ["address_not_in_book"]);
});

test("policy: per-asset limits — over limit and missing limit", () => {
  assert.deepEqual(codes(withdrawRequest({ amount: "5000.00000001" })), ["over_limit"]);
  assert.deepEqual(codes(withdrawRequest({ coin: "BTC" })), ["no_limit_for_asset"]);
});

test("policy: expired request is rejected", () => {
  assert.deepEqual(codes(withdrawRequest(), { ...ctx, now: Date.parse("2026-11-12T10:05:00Z") }), ["expired"]);
});

test("policy: spot order — symbol allowlist, quote limit for quoteOrderQty, base limit for quantity", () => {
  assert.deepEqual(codes(spotRequest()), ["ok"]);
  assert.deepEqual(codes(spotRequest({ symbol: "BTCUSDT" })), ["symbol_not_allowed"]);
  assert.deepEqual(codes(spotRequest({ quoteOrderQty: "100.01" })), ["over_limit"]);
  assert.deepEqual(codes(spotRequest({ quoteOrderQty: undefined, quantity: "6000", side: "SELL" })), ["over_limit"]);
  assert.deepEqual(codes(spotRequest({ quoteOrderQty: undefined, quantity: "4000", side: "SELL" })), ["ok"]);
});

test("policy: multiple failures are all reported", () => {
  const r = codes(withdrawRequest({ to_label: "x", amount: "9999" }), { ...ctx, now: NOW + 3600_000 });
  assert.deepEqual(r.sort(), ["address_not_in_book", "expired", "over_limit"]);
});

test("policy schema: limits must be decimals, unknown keys rejected", () => {
  assert.equal(VaultPolicy.safeParse(ctx.policy).success, true);
  assert.equal(VaultPolicy.safeParse({ ...ctx.policy, limits: { EL: "1e3" } }).success, false);
  assert.equal(VaultPolicy.safeParse({ ...ctx.policy, max_usd_per_tx: 100 }).success, false);
});

test("addDecimal: exact, keeps scale minimal", async () => {
  const { addDecimal } = await import("../src/vault-policy.js");
  assert.equal(addDecimal("0.1", "0.2"), "0.3");
  assert.equal(addDecimal("100", "0.5"), "100.5");
  assert.equal(addDecimal("0", "0"), "0");
  assert.equal(addDecimal("0.05", "0.05"), "0.1");
  assert.equal(addDecimal("999.999", "0.001"), "1000");
});

test("daily limit (D26): last-24h total plus this request must not exceed it; old policies without it are unaffected", () => {
  const daily: PolicyContext = { ...ctx, policy: { ...ctx.policy, daily_limits: { EL: "6000" } } };
  assert.deepEqual(codes(withdrawRequest({ amount: "5000" }), daily), ["ok"]);
  assert.deepEqual(codes(withdrawRequest({ amount: "1000" }), { ...daily, usedLast24h: { EL: "5000" } }), ["ok"]);
  assert.deepEqual(codes(withdrawRequest({ amount: "1000.1" }), { ...daily, usedLast24h: { EL: "5000" } }), ["over_daily_limit"]);
  // 1회 한도와 하루 한도를 모두 넘으면 둘 다 알린다
  assert.deepEqual(codes(withdrawRequest({ amount: "5001" }), { ...daily, usedLast24h: { EL: "1000" } }), ["over_limit", "over_daily_limit"]);
  // 하루 한도가 없는 자산은 1회 한도만 본다
  assert.deepEqual(codes(withdrawRequest({ amount: "5000" }), { ...ctx, usedLast24h: { EL: "999999" } }), ["ok"]);
  assert.ok(VaultPolicy.safeParse({ limits: { EL: "1" }, symbols: [] }).success, "daily_limits is optional");
  assert.ok(!VaultPolicy.safeParse({ limits: { EL: "1" }, symbols: [], daily_limits: { EL: "abc" } }).success);
});

test("chargedAmount matches the asset and amount the single-request limit uses", async () => {
  const { chargedAmount } = await import("../src/vault-policy.js");
  assert.deepEqual(chargedAmount(withdrawRequest({ amount: "12" }), ctx.policy), { asset: "EL", amount: "12" });
  const s = spotRequest();
  const got = chargedAmount(s, ctx.policy);
  assert.ok(got && (got.asset === "EL" || got.asset === "USDT"));
  assert.equal(chargedAmount({ ...s, params: { ...s.params, symbol: "BTCUSDT" } } as typeof s, ctx.policy), null);
});
