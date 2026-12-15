import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  buildCexProbeBundle,
  CEX_PROBE_ID,
  CEX_PROBE_PATH,
  checkCexProbeBundle,
  judgeCexProbe,
  newCexProbeId,
  PROBE_ID_PREFIX,
  type CexProbeBody,
  type CexProbeFailure,
} from "../src/key-probe.js";
import { CEX_PROBE_TABLE, CEX_PROBE_VENUES } from "../src/venues.js";
import { CexTradeKey } from "../src/enclave-bundle.js";

/** 실제 CEX 키 탐침(D39, docs/cex-live-contract.md §6). 가짜 키·가짜 응답만 쓴다. 거래소를 부르지 않는다 */

const T = Date.parse("2026-12-14T00:00:00Z");
const KEY = { api_key: "FAKEbybitKEY0001", secret: "fake-secret-not-real-0001" };
const MKEY = { api_key: "mx0FAKEmexcKEY0001", secret: "fake-mexc-secret-not-real" };
const EGRESS = ["203.0.113.10", "203.0.113.11"];
const hmac = (secret: string, msg: string) => createHmac("sha256", secret).update(msg).digest("hex");
const clone = <B>(b: B): B => JSON.parse(JSON.stringify(b)) as B;

test("CEX probe table: frozen, reads and one 'cancel a non-existent order' only, venues match the CexTradeKey venues", () => {
  assert.deepEqual([...CEX_PROBE_VENUES], ["bybit", "bybit-testnet", "mexc"]);
  assert.equal(CEX_PROBE_PATH, "/vault/arb-plans/probe");
  for (const v of CEX_PROBE_VENUES) {
    const t = CEX_PROBE_TABLE[v];
    assert.ok(Object.isFrozen(t) && Object.isFrozen(t.steps) && t.steps.every((s) => Object.isFrozen(s)), `${v}: frozen`);
    for (const s of t.steps) {
      if (s.method === "POST") assert.ok(s.checks === "trade" && s.target, `${v} ${s.id}: POST only for cancel of a named non-existent order`);
      assert.ok(!/withdraw|transfer|order\/(create|submit)|planorder|leverage/i.test(s.path), `${v} ${s.id}: no money-moving path`);
    }
  }
  assert.deepEqual(CEX_PROBE_TABLE.bybit.steps.map((s) => `${s.method} ${s.path}`), ["GET /v5/user/query-api", "GET /v5/account/info"]);
  assert.deepEqual(CEX_PROBE_TABLE.mexc.steps.map((s) => `${s.method} ${s.path}`), ["GET /api/v1/private/account/assets", "POST /api/v1/private/order/cancel_with_external"]);
});

test("probe ids keep the reserved prefix and fit MEXC externalOid (32 chars)", () => {
  for (let i = 0; i < 20; i++) {
    const id = newCexProbeId();
    assert.ok(id.startsWith(PROBE_ID_PREFIX) && CEX_PROBE_ID.test(id) && id.length === 32, id);
  }
});

test("Bybit probes are signed as hex(HMAC(secret, timestamp + apiKey + recvWindow + query)) with the X-BAPI headers", async () => {
  for (const venue of ["bybit", "bybit-testnet"] as const) {
    const b = await buildCexProbeBundle(venue, KEY, T);
    assert.equal(b.venue, venue);
    assert.equal(b.requests.length, 2);
    for (const r of b.requests) {
      assert.equal(r.method, "GET");
      assert.equal(r.query, "");
      assert.equal(r.body, "", "GET has an empty body string (EnclaveHttpRequest shape the server and BAS require)");
      assert.deepEqual(Object.keys(r.headers), ["X-BAPI-API-KEY", "X-BAPI-TIMESTAMP", "X-BAPI-RECV-WINDOW", "X-BAPI-SIGN"]);
      assert.equal(r.headers["X-BAPI-API-KEY"], KEY.api_key);
      assert.equal(r.headers["X-BAPI-TIMESTAMP"], String(T));
      assert.equal(r.headers["X-BAPI-RECV-WINDOW"], "5000");
      assert.equal(r.headers["X-BAPI-SIGN"], hmac(KEY.secret, `${T}${KEY.api_key}5000`));
      // 시크릿은 요청 어디에도 없다
      assert.ok(!JSON.stringify(r).includes(KEY.secret));
    }
    assert.deepEqual(checkCexProbeBundle(b, { nowMs: T }), { ok: true });
  }
});

test("MEXC probes: GET signs apiKey + Request-Time + '', POST signs the exact JSON body; Recv-Window in seconds", async () => {
  const b = await buildCexProbeBundle("mexc", MKEY, T);
  const [assets, cancel] = b.requests;
  assert.equal(assets!.headers.Signature, hmac(MKEY.secret, `${MKEY.api_key}${T}`));
  assert.equal(assets!.body, "");
  const body = JSON.parse(cancel!.body!) as { symbol: string; externalOid: string };
  assert.deepEqual(Object.keys(body), ["symbol", "externalOid"]);
  assert.equal(body.symbol, "BTC_USDT");
  assert.ok(CEX_PROBE_ID.test(body.externalOid));
  assert.equal(cancel!.headers.Signature, hmac(MKEY.secret, `${MKEY.api_key}${T}${cancel!.body}`));
  for (const r of b.requests) {
    assert.deepEqual(Object.keys(r.headers), ["ApiKey", "Request-Time", "Recv-Window", "Signature", "Content-Type"]);
    assert.equal(r.headers["Recv-Window"], "5");
    assert.equal(r.headers["Content-Type"], "application/json");
    assert.ok(!JSON.stringify(r).includes(MKEY.secret));
  }
  assert.deepEqual(checkCexProbeBundle(b, { nowMs: T + 30_000 }), { ok: true });
});

test("the key format matches CexTradeKey and bad keys are refused before signing (no key text in the error)", async () => {
  assert.ok(CexTradeKey.safeParse({ kind: "cex", ...KEY }).success);
  for (const k of [{ api_key: "short", secret: KEY.secret }, { api_key: "bad key with spaces", secret: KEY.secret }, { api_key: KEY.api_key, secret: "has space secret" }, { api_key: KEY.api_key, secret: "" }]) {
    await assert.rejects(buildCexProbeBundle("bybit", k, T), (e: Error) => !e.message.includes(k.secret || "§") && !e.message.includes("bad key"));
  }
});

test("server-side forward check: only the exact table shape passes", async () => {
  const b = await buildCexProbeBundle("mexc", MKEY, T);
  const bad = (f: (x: CexProbeBody) => void, why: RegExp) => {
    const x = clone(b);
    f(x);
    const c = checkCexProbeBundle(x, { nowMs: T });
    assert.equal(c.ok, false, why.source);
    if (!c.ok) assert.match(c.reason, why);
  };
  bad((x) => x.requests.push(clone(x.requests[0]!)), /count|shape/);
  bad((x) => x.requests.reverse(), /method\/path/);
  bad((x) => (x.requests[0]!.path = "/api/v1/private/position/open_positions"), /method\/path/);
  bad((x) => (x.requests[0]!.query = "symbol=BTC_USDT"), /query/);
  bad((x) => (x.requests[1]!.body = JSON.stringify({ symbol: "ETH_USDT", externalOid: newCexProbeId() })), /fixed value/);
  bad((x) => (x.requests[1]!.body = JSON.stringify({ symbol: "BTC_USDT", externalOid: "my-real-order" })), /target id/);
  bad((x) => (x.requests[1]!.body = x.requests[1]!.body!.replace(",", ", ")), /canonical/);
  bad((x) => (x.requests[1]!.body = JSON.stringify({ symbol: "BTC_USDT", externalOid: newCexProbeId(), vol: "1" })), /body keys/);
  bad((x) => (x.requests[0]!.headers["X-Extra"] = "1"), /headers/);
  bad((x) => (x.requests[0]!.headers["Recv-Window"] = "60"), /recv window/);
  bad((x) => (x.requests[1]!.headers.ApiKey = "mx0OTHERkey0002"), /differs/);
  bad((x) => (x.requests[0]!.headers["Request-Time"] = String(T - 120_000)), /fresh/);
  bad((x) => (x.requests[0]!.headers.Signature = "zz"), /signature/);
  // 예전 형식(GET 본문 null)은 받지 않는다: 서버·BAS의 EnclaveHttpRequest는 body가 언제나 문자열이다
  bad((x) => ((x.requests[0] as { body: unknown }).body = null), /shape/);
  const by = await buildCexProbeBundle("bybit", KEY, T);
  const x = clone(by);
  x.requests[0]!.body = "{}";
  assert.equal(checkCexProbeBundle(x).ok, false);
});

// ── 판정 ──

const bybitInfo = (over: Record<string, unknown> = {}, perms: Record<string, string[]> = {}) => ({
  status: 200,
  body: {
    retCode: 0,
    retMsg: "",
    result: {
      apiKey: KEY.api_key,
      readOnly: 0,
      secret: "",
      permissions: { ContractTrade: ["Order", "Position"], Spot: [], Wallet: [], Options: [], Derivatives: [], CopyTrading: [], BlockTrade: [], Exchange: [], NFT: [], Affiliate: [], Earn: [], ...perms },
      ips: ["203.0.113.10"],
      type: 1,
      unified: 0,
      uta: 1,
      isMaster: false,
      ...over,
    },
  },
});
const bybitAcct = (over: Record<string, unknown> = {}) => ({ status: 200, body: { retCode: 0, retMsg: "OK", result: { marginMode: "ISOLATED_MARGIN", unifiedMarginStatus: 5, ...over } } });
const codes = (j: { reasons: { code: CexProbeFailure }[] }) => j.reasons.map((r) => r.code);

test("Bybit verdict: a trade-only, BAS-bound, unified, isolated key passes; facts are shown", () => {
  const j = judgeCexProbe("bybit", [bybitInfo(), bybitAcct()], { egressIps: EGRESS });
  assert.equal(j.ok, true, JSON.stringify(j.reasons));
  assert.deepEqual(j.facts, { read: "yes", trade: "yes", withdraw: "no", basis: "probe", ips: ["203.0.113.10"], permissions: ["ContractTrade:Order", "ContractTrade:Position"], unified: true, marginMode: "ISOLATED_MARGIN", master: false });
  // Derivatives 거래 권한은 선물 거래라 받는다
  assert.equal(judgeCexProbe("bybit-testnet", [bybitInfo({}, { Derivatives: ["DerivativesTrade"] }), bybitAcct()], { egressIps: EGRESS }).ok, true);
});

test("Bybit verdict blocks withdraw/transfer, extra permissions, read-only, third-party, IP and account mode problems", () => {
  const cases: [Parameters<typeof judgeCexProbe>[1], readonly string[], CexProbeFailure][] = [
    [[bybitInfo({}, { Wallet: ["Withdraw"] }), bybitAcct()], EGRESS, "withdraw_transfer"],
    [[bybitInfo({}, { Wallet: ["AccountTransfer"] }), bybitAcct()], EGRESS, "withdraw_transfer"],
    [[bybitInfo({}, { Wallet: ["SubMemberTransferList"] }), bybitAcct()], EGRESS, "withdraw_transfer"],
    [[bybitInfo({}, { Spot: ["SpotTrade"] }), bybitAcct()], EGRESS, "extra_permission"],
    [[bybitInfo({}, { FiatP2P: ["FiatP2POrder"] }), bybitAcct()], EGRESS, "extra_permission"],
    [[bybitInfo({}, { ContractTrade: ["Order", "Position", "NewThing"] }), bybitAcct()], EGRESS, "extra_permission"],
    [[bybitInfo({}, { ContractTrade: ["Position"] }), bybitAcct()], EGRESS, "trade_missing"],
    [[bybitInfo({ readOnly: 1 }), bybitAcct()], EGRESS, "read_only"],
    [[bybitInfo({ type: 2 }), bybitAcct()], EGRESS, "third_party_key"],
    [[bybitInfo({ ips: ["*"] }), bybitAcct()], EGRESS, "ip_not_bound"],
    [[bybitInfo({ ips: [] }), bybitAcct()], EGRESS, "ip_not_bound"],
    [[bybitInfo({ ips: ["203.0.113.10", "198.51.100.7"] }), bybitAcct()], EGRESS, "ip_not_bas"],
    [[bybitInfo(), bybitAcct()], [], "egress_unknown"],
    [[bybitInfo({ uta: 0 }), bybitAcct()], EGRESS, "not_unified"],
    [[bybitInfo(), bybitAcct({ unifiedMarginStatus: 1 })], EGRESS, "not_unified"],
    [[bybitInfo(), bybitAcct({ marginMode: "REGULAR_MARGIN" })], EGRESS, "not_isolated"],
    [[bybitInfo(), bybitAcct({ marginMode: "PORTFOLIO_MARGIN" })], EGRESS, "not_isolated"],
    [[{ status: 200, body: { retCode: 10010, retMsg: "Unmatched IP" } }, bybitAcct()], EGRESS, "ip_mismatch"],
    [[{ status: 200, body: { retCode: 10003, retMsg: "invalid" } }, bybitAcct()], EGRESS, "auth_failed"],
    [[{ status: 401, body: "" }, bybitAcct()], EGRESS, "auth_failed"],
    [[{ status: 200, body: { retCode: 10005 } }, bybitAcct()], EGRESS, "inconclusive"],
    [[{ status: 502, body: null }, bybitAcct()], EGRESS, "inconclusive"],
    [[bybitInfo({ permissions: "all" }), bybitAcct()], EGRESS, "inconclusive"],
    [[bybitInfo({ readOnly: "0" }), bybitAcct()], EGRESS, "inconclusive"],
    [[bybitInfo(), bybitAcct({ marginMode: undefined })], EGRESS, "inconclusive"],
    [[bybitInfo()], EGRESS, "no_response"],
  ];
  for (const [res, egress, want] of cases) {
    const j = judgeCexProbe("bybit", res, { egressIps: egress });
    assert.equal(j.ok, false, want);
    assert.ok(codes(j).includes(want), `${want}: ${JSON.stringify(j.reasons)}`);
  }
  // 서버가 응답을 더 끼워 넣어도 받지 않는다
  assert.equal(judgeCexProbe("bybit", [bybitInfo(), bybitAcct(), bybitAcct()], { egressIps: EGRESS }).ok, false);
});

const mexcOk = { status: 200, body: { success: true, code: 0, data: [{ currency: "USDT", availableBalance: 10 }] } };
const mexcMissing = { status: 200, body: { success: false, code: 2040, message: "order not exist" } };

test("MEXC verdict: read + trade by probe, withdraw/transfer and IP binding by the user's exchange-screen confirmation (contract §6)", () => {
  const ok = judgeCexProbe("mexc", [mexcOk, mexcMissing], { egressIps: EGRESS, screenConfirmed: true });
  assert.equal(ok.ok, true, JSON.stringify(ok.reasons));
  assert.equal(ok.facts.basis, "user_confirmed");
  assert.deepEqual([ok.facts.read, ok.facts.trade, ok.facts.withdraw], ["yes", "yes", "no"]);
  const cases: [Parameters<typeof judgeCexProbe>[1], boolean, readonly string[], CexProbeFailure][] = [
    [[mexcOk, mexcMissing], false, EGRESS, "withdraw_unverified"],
    [[mexcOk, mexcMissing], true, [], "egress_unknown"],
    [[mexcOk, { status: 200, body: { success: false, code: 704 } }], true, EGRESS, "trade_missing"],
    [[{ status: 200, body: { success: false, code: 701 } }, mexcMissing], true, EGRESS, "read_missing"],
    [[{ status: 200, body: { success: false, code: 406 } }, mexcMissing], true, EGRESS, "ip_mismatch"],
    [[{ status: 200, body: { success: false, code: 602 } }, mexcMissing], true, EGRESS, "auth_failed"],
    [[mexcOk, { status: 200, body: { success: false, code: 600 } }], true, EGRESS, "inconclusive"],
    [[mexcOk, { status: 200, body: { success: false, code: 2030 } }], true, EGRESS, "inconclusive"],
    [[mexcOk, { status: 200, body: { success: false, code: 0 } }], true, EGRESS, "inconclusive"],
    [[mexcOk], true, EGRESS, "no_response"],
  ];
  for (const [res, confirmed, egress, want] of cases) {
    const j = judgeCexProbe("mexc", res, { egressIps: egress, screenConfirmed: confirmed });
    assert.equal(j.ok, false, want);
    assert.ok(codes(j).includes(want), `${want}: ${JSON.stringify(j.reasons)}`);
  }
});
