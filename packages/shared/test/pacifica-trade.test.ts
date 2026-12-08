import { test } from "node:test";
import assert from "node:assert/strict";
import {
  importPacificaSecret,
  isArbRunClientOrderId,
  pacificaClientOrderId,
  pacificaMessage,
  pacificaRequestBody,
  parsePacificaClientOrderId,
  parsePacificaMessage,
  signPacificaMessage,
  type PacificaHeader,
} from "../src/pacifica.js";
import { agentManageMessage, buildAgentBoundCheckRequest } from "../src/pacifica-agent.js";
import {
  PACIFICA_MAINNET_TABLE,
  PACIFICA_MAX_CLOCK_SKEW_MS,
  PacificaApproval,
  buildPacificaTradeMessage,
  checkPacificaLimits,
  pacificaManualClientOrderId,
  pacificaOrderAmounts,
  pacificaTableProblems,
  signPacificaTrade,
  verifyPacificaAgentManage,
  verifyPacificaBoundCheck,
  verifyPacificaTradeSubmission,
  type PacificaMainnetTable,
} from "../src/pacifica-trade.js";
import { usdcToMicro } from "../src/arb-decimal.js";

/** 이슈 #152: Pacifica 메인넷 소액 수동 거래 메시지·재검증. 키는 RFC 8032 7.1 공개 시험 벡터만 쓴다(비밀값 아님) */
const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
const AGENT_SECRET = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const MAIN_SECRET = "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb";
const NOW = Date.parse("2026-12-08T03:00:00Z");

const TABLE: PacificaMainnetTable = {
  markets: [{ symbol: "BTC", tick_size: "1", lot_size: "0.00001", max_amount: "0.001", max_price_usdc: "150000" }],
  source: "test fixture",
};

async function keys() {
  const agent = await importPacificaSecret(hex(AGENT_SECRET));
  const main = await importPacificaSecret(hex(MAIN_SECRET));
  return { agent, main, sign: (m: string) => signPacificaMessage(agent, m) };
}

function order(account: string, agent: string, over: Record<string, unknown> = {}, id = "apv_test1") {
  return {
    approval_id: id,
    exchange: "pacifica",
    network: "mainnet",
    kind: "order",
    created_at: "2026-12-08T02:59:00.000Z",
    expires_at: "2026-12-08T03:04:00.000Z",
    account,
    agent_wallet: agent,
    params: { symbol: "BTC", side: "buy", amount: "0.0005", price: "90000", tif: "IOC", reduce_only: false, client_order_id: pacificaManualClientOrderId(id), ...over },
  };
}

test("manual client order id: UUID v8 from the approval id, never parsed as an arb-run id", () => {
  const cid = pacificaManualClientOrderId("apv_test1");
  assert.match(cid, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{2}0-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(cid, pacificaManualClientOrderId("apv_test1"));
  assert.notEqual(cid, pacificaManualClientOrderId("apv_test2"));
  assert.equal(parsePacificaClientOrderId(cid), null);
  const arb = pacificaClientOrderId({ runHash: "0123456789abcd", serial: 1, kind: "order", generation: 0, tail: "abcdef" });
  assert.equal(isArbRunClientOrderId(cid, "r0123456789abcd"), false);
  // 조건부 실행 형식의 ID로는 수동 주문 메시지를 만들지 않는다
  assert.throws(() => buildPacificaTradeMessage({ ...order("x", "y"), params: { ...order("x", "y").params, client_order_id: arb } }, NOW, TABLE));
});

test("table: mainnet table (people fill it) and fixture have no problems", () => {
  assert.ok(PACIFICA_MAINNET_TABLE);
  assert.deepEqual(pacificaTableProblems(PACIFICA_MAINNET_TABLE), []);
  assert.deepEqual(pacificaTableProblems(TABLE), []);
  assert.ok(pacificaTableProblems({ markets: [{ symbol: "B-T", tick_size: "0", lot_size: "1.0", max_amount: "1", max_price_usdc: "1" }], source: "" }).length >= 3);
});

test("amounts: tick/lot multiples, size cap, buy price cap; sell counts at the table price cap", () => {
  const m = TABLE.markets[0]!;
  assert.deepEqual(pacificaOrderAmounts({ side: "buy", amount: "0.0005", price: "90000" }, m), { notionalMicro: 45_000_000n, capMicro: 45_000_000n });
  // 매도 지정가 1이어도 상한은 기준가 상한으로 센다(하루 상한 회피 방지)
  assert.deepEqual(pacificaOrderAmounts({ side: "sell", amount: "0.0005", price: "1" }, m), { notionalMicro: 500n, capMicro: 75_000_000n });
  assert.throws(() => pacificaOrderAmounts({ side: "buy", amount: "0.0005", price: "90000.5" }, m), /가격 단위/);
  assert.throws(() => pacificaOrderAmounts({ side: "buy", amount: "0.000005", price: "90000" }, m), /수량 단위/);
  assert.throws(() => pacificaOrderAmounts({ side: "buy", amount: "0.002", price: "90000" }, m), /수량 상한/);
  assert.throws(() => pacificaOrderAmounts({ side: "buy", amount: "0.0005", price: "150001" }, m), /기준가 상한/);
  // 매도도 지정가가 기준가 상한을 넘으면 거부(표가 오래돼 시세가 상한을 넘었을 때 상한보다 크게 체결되지 않게, 리뷰 1회차)
  assert.throws(() => pacificaOrderAmounts({ side: "sell", amount: "0.0005", price: "150001" }, m), /기준가 상한/);
  // 상한 값은 Phoenix와 같다(주문당 100, 하루 300)
  assert.equal(checkPacificaLimits(usdcToMicro("100"), 0n), null);
  assert.equal(checkPacificaLimits(usdcToMicro("100.000001"), 0n)?.reason, "order_cap");
  assert.equal(checkPacificaLimits(usdcToMicro("50"), usdcToMicro("260"))?.reason, "daily_cap");
});

test("order message: fields from params only (bid/ask, IOC, 5 s expiry), agent signature, flattened body", async () => {
  const k = await keys();
  const a = order(k.main.publicKey, k.agent.publicKey);
  const s = await signPacificaTrade(a, NOW, TABLE, k.sign);
  assert.equal(s.built.path, "/orders/create");
  const { header, data } = parsePacificaMessage(s.built.message);
  assert.deepEqual(header, { type: "create_order", timestampMs: NOW, expiryWindowMs: 5_000 });
  assert.deepEqual(data, { symbol: "BTC", price: "90000", amount: "0.0005", side: "bid", tif: "IOC", reduce_only: false, client_order_id: a.params.client_order_id });
  assert.equal(s.body.account, k.main.publicKey);
  assert.equal(s.body.agent_wallet, k.agent.publicKey);
  assert.equal(s.body.side, "bid");
  assert.equal("type" in s.body, false);
  // 매도는 ask, reduce-only는 그대로
  const sell = await signPacificaTrade(order(k.main.publicKey, k.agent.publicKey, { side: "sell", reduce_only: true }), NOW, TABLE, k.sign);
  assert.equal(sell.body.side, "ask");
  assert.equal(sell.body.reduce_only, true);
  // 표 없음·표에 없는 마켓·agent = 메인 계정·다른 승인 ID의 cid는 만들지 않는다
  assert.throws(() => buildPacificaTradeMessage(a, NOW, null), /표가 비어/);
  assert.throws(() => buildPacificaTradeMessage(order(k.main.publicKey, k.agent.publicKey, { symbol: "ETH" }), NOW, TABLE), /표에 없는/);
  assert.throws(() => buildPacificaTradeMessage(order(k.main.publicKey, k.main.publicKey), NOW, TABLE), /같습니다/);
  assert.throws(() => buildPacificaTradeMessage(order(k.main.publicKey, k.agent.publicKey, { client_order_id: pacificaManualClientOrderId("apv_other") }), NOW, TABLE), /승인 ID/);
  // GTC 등 IOC가 아닌 주문은 승인 요청 모양에서 막힌다
  assert.equal(PacificaApproval.safeParse(order(k.main.publicKey, k.agent.publicKey, { tif: "GTC" })).success, false);
});

test("cancel message: only symbol + client order id of the target approval", async () => {
  const k = await keys();
  const c = {
    ...order(k.main.publicKey, k.agent.publicKey, {}, "apv_cancel1"),
    kind: "cancel",
    params: { symbol: "BTC", target_approval_id: "apv_test1", client_order_id: pacificaManualClientOrderId("apv_test1") },
  };
  const s = await signPacificaTrade(c, NOW, TABLE, k.sign);
  assert.equal(s.built.path, "/orders/cancel");
  assert.deepEqual(parsePacificaMessage(s.built.message).data, { symbol: "BTC", client_order_id: pacificaManualClientOrderId("apv_test1") });
  assert.throws(() => buildPacificaTradeMessage({ ...c, params: { ...c.params, client_order_id: pacificaManualClientOrderId("apv_x") } }, NOW, TABLE), /대상 승인/);
});

test("server re-verification: same body passes; any changed field, wrong signer, stale or future timestamp fails", async () => {
  const k = await keys();
  const a = order(k.main.publicKey, k.agent.publicKey);
  const s = await signPacificaTrade(a, NOW, TABLE, k.sign);
  const ok = await verifyPacificaTradeSubmission(s.body, a, TABLE, NOW + 1_000);
  assert.equal(ok.ok, true);
  // 본문 필드를 바꾸면(수량·방향·reduce-only·필드 추가) 거부
  for (const change of [{ amount: "0.0009" }, { side: "ask" }, { reduce_only: true }, { builder_code: "x" }, { tif: "GTC" }]) {
    const r = await verifyPacificaTradeSubmission({ ...s.body, ...change }, a, TABLE, NOW + 1_000);
    assert.equal(r.ok, false, JSON.stringify(change));
  }
  // 승인과 다른 params로 서명한 본문(금고가 아닌 쪽이 수량을 바꿔 서명)
  const other = await signPacificaTrade(order(k.main.publicKey, k.agent.publicKey, { amount: "0.0009" }), NOW, TABLE, k.sign);
  assert.equal((await verifyPacificaTradeSubmission(other.body, a, TABLE, NOW + 1_000)).ok, false);
  // 메인 지갑 키로 서명(agent 키가 아님)
  const wrong = await signPacificaTrade(a, NOW, TABLE, (m) => signPacificaMessage(k.main, m));
  const w = await verifyPacificaTradeSubmission(wrong.body, a, TABLE, NOW + 1_000);
  assert.equal(w.ok === false && w.reason, "bad_signature");
  // 유효 시간 5초가 지났거나, 서버 시계보다 너무 앞선 서명
  const late = await verifyPacificaTradeSubmission(s.body, a, TABLE, NOW + 5_000);
  assert.equal(late.ok === false && late.reason, "stale");
  const future = await verifyPacificaTradeSubmission(s.body, a, TABLE, NOW - PACIFICA_MAX_CLOCK_SKEW_MS - 1);
  assert.equal(future.ok === false && future.reason, "stale");
  // 유효 시간을 늘린 본문
  assert.equal((await verifyPacificaTradeSubmission({ ...s.body, expiry_window: 30_000 }, a, TABLE, NOW)).ok, false);
  assert.equal((await verifyPacificaTradeSubmission("x", a, TABLE, NOW)).ok, false);
});

test("server re-verification: a body the agent key signed under another type (withdraw, transfer_funds, stop order, cancel) is refused", async () => {
  const k = await keys();
  const a = order(k.main.publicKey, k.agent.publicKey);
  const legit = await signPacificaTrade(a, NOW, TABLE, k.sign);
  const at = NOW + 1_000;
  const types: PacificaHeader["type"][] = ["withdraw", "transfer_funds", "create_stop_order", "cancel_order"];
  for (const type of types) {
    const header: PacificaHeader = { type, timestampMs: NOW, expiryWindowMs: 5_000 };
    // (1) 승인된 주문 data를 다른 type으로 서명: 본문에는 type이 없어 필드는 같지만 서명이 create_order 메시지와 맞지 않는다
    const sameData = { ...legit.built.data };
    const sig1 = await k.sign(pacificaMessage(header, sameData));
    const body1 = pacificaRequestBody(header, sameData, k.main.publicKey, k.agent.publicKey, sig1);
    const r1 = await verifyPacificaTradeSubmission(body1, a, TABLE, at);
    assert.equal(r1.ok === false && r1.reason, "bad_signature", type);
    // (2) 그 type의 필드로 서명한 본문(출금 금액·받는 계정 등): 승인 params로 다시 만든 본문과 달라 거부
    const own = { amount: "10", to_account: k.main.publicKey };
    const sig2 = await k.sign(pacificaMessage(header, own));
    const body2 = pacificaRequestBody(header, own, k.main.publicKey, k.agent.publicKey, sig2);
    const r2 = await verifyPacificaTradeSubmission(body2, a, TABLE, at);
    assert.equal(r2.ok, false, type);
    assert.notEqual(r2.ok === false && r2.reason, undefined);
  }
});

test("agent bind: server re-verifies the main wallet signature, 30 s window", async () => {
  const k = await keys();
  const m = agentManageMessage("bind", { account: k.main.publicKey, agentWallet: k.agent.publicKey, nowMs: NOW });
  const signature = await signPacificaMessage(k.main, m.message);
  const req = { kind: "bind", account: k.main.publicKey, agent_wallet: k.agent.publicKey, timestamp: NOW, signature };
  const ok = await verifyPacificaAgentManage(req, NOW + 10_000);
  assert.ok(ok.ok);
  assert.equal(ok.ok && ok.path, "/agent/bind");
  assert.equal(ok.ok && ok.body.agent_wallet, k.agent.publicKey);
  assert.equal(ok.ok && "account" in ok.body, true);
  // agent 키 서명, 다른 agent, 만료, 해지 종류로 바꿔치기
  assert.equal((await verifyPacificaAgentManage({ ...req, signature: await signPacificaMessage(k.agent, m.message) }, NOW)).ok, false);
  assert.equal((await verifyPacificaAgentManage({ ...req, agent_wallet: k.main.publicKey }, NOW)).ok, false);
  assert.equal((await verifyPacificaAgentManage(req, NOW + 30_000)).ok, false);
  assert.equal((await verifyPacificaAgentManage({ ...req, kind: "revoke" }, NOW)).ok, false);
});

test("bound check: only a cancel of a random v4 id, signed by the recorded agent key", async () => {
  const k = await keys();
  const req = await buildAgentBoundCheckRequest({ account: k.main.publicKey, agentWallet: k.agent.publicKey, sign: k.sign, nowMs: NOW });
  assert.equal(req.path, "/orders/cancel");
  const expect = { account: k.main.publicKey, agentWallet: k.agent.publicKey };
  assert.equal((await verifyPacificaBoundCheck(req.body, expect, NOW + 1_000)).ok, true);
  // 다른 계정, 필드 추가, 이 상품 주문 ID(실제 주문 취소 통로), 만료
  assert.equal((await verifyPacificaBoundCheck(req.body, { ...expect, account: k.agent.publicKey }, NOW)).ok, false);
  assert.equal((await verifyPacificaBoundCheck({ ...req.body, amount: "0" }, expect, NOW)).ok, false);
  const manual = { ...req.body, client_order_id: pacificaManualClientOrderId("apv_test1") };
  assert.equal((await verifyPacificaBoundCheck(manual, expect, NOW)).ok, false);
  assert.equal((await verifyPacificaBoundCheck(req.body, expect, NOW + 6_000)).ok, false);
});
