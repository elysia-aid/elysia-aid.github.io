import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildProbeBundle,
  checkProbeBundle,
  classifyProbeResponse,
  judgeProbeResults,
  KeyProbeBody,
  newProbeId,
  PROBE_ID,
  PROBE_ID_PREFIX,
  PROBE_STEP_IDS,
  venueProbes,
  type KeyProbeResult,
  type MexcProbeRequest,
  type UpbitProbeRequest,
} from "../src/key-probe.js";
import { purposeFit, keyUsage, type KeyPermissions } from "../src/key-composition.js";
import { VENUE_CAPABILITIES } from "../src/venues.js";
import { ClientId } from "../src/approval.js";
import { buildQuery } from "../src/query.js";
import { MexcSigner, UpbitSigner } from "../src/signer.js";

/** 이슈 #44: 키 권한 탐침(설계 v2 D39). 더미 값만 쓴다. */

const T = Date.parse("2026-12-04T00:00:00Z");
const AK = "mock-probe-access-key-0001";
const mexcBundle = async () => buildProbeBundle({ venue: "mexc", signer: await MexcSigner.fromSecret("dummy-secret-not-real") }, AK, T);
const upbitBundle = async () => buildProbeBundle({ venue: "upbit", signer: await UpbitSigner.fromSecret("dummy-secret-not-real") }, AK, T);
const clone = <B>(b: B): B => JSON.parse(JSON.stringify(b)) as B;

test("probe list lives in the frozen capability table: only reads and 'cancel a non-existent target', no order/withdraw creation", () => {
  for (const venue of ["mexc", "upbit"] as const) {
    const t = VENUE_CAPABILITIES[venue].permissionProbes;
    assert.ok(Object.isFrozen(t) && Object.isFrozen(t.steps) && t.steps.every((s) => Object.isFrozen(s) && Object.isFrozen(s.fixed)), `${venue}: frozen`);
    assert.deepEqual(t.steps.map((s) => s.id), [...PROBE_STEP_IDS]);
    for (const s of t.steps) {
      assert.ok(s.method === "GET" || s.method === "DELETE", `${venue} ${s.id}: no POST (no creation)`);
      // 쓰기 권한은 "없는 대상 취소"로만 본다: 대상 인자가 있어야 한다(전체 취소 금지)
      if (s.permission !== "read") assert.ok(s.method === "DELETE" && s.target, `${venue} ${s.id}: cancel of a named non-existent target`);
      assert.ok(!/order\/test|openOrders/.test(s.path), `${venue} ${s.id}: no order/test, no cancel-all`);
    }
  }
});

test("reserved probe ids: prefix + 32 random hex, never accepted as an order/withdraw client id", () => {
  const a = newProbeId();
  const b = newProbeId();
  assert.ok(a.startsWith(PROBE_ID_PREFIX) && PROBE_ID.test(a));
  assert.notEqual(a, b);
  assert.equal(ClientId.safeParse(a).success, false, "order/withdraw paths never take an aid-probe- id");
});

test("bundle: the wallet builds every step from the table and signs it; the server check accepts it", async () => {
  const m = await mexcBundle();
  assert.equal(m.venue, "mexc");
  assert.deepEqual(m.requests.map((r) => r.step), [...PROBE_STEP_IDS]);
  const trade = m.requests.find((r) => r.step === "tradeWrite") as MexcProbeRequest;
  assert.match(trade.query, /^symbol=BTCUSDT&origClientOrderId=aid-probe-[0-9a-f]{32}&recvWindow=5000&timestamp=\d+$/);
  const hmac = await MexcSigner.fromSecret("dummy-secret-not-real");
  assert.equal(trade.signature, await hmac.sign(trade.query));
  assert.deepEqual(checkProbeBundle("mexc", m), { ok: true });

  const u = await upbitBundle();
  assert.deepEqual(checkProbeBundle("upbit", u), { ok: true });
  const acct = u.requests.find((r) => r.step === "account") as UpbitProbeRequest;
  const payload = JSON.parse(Buffer.from(acct.authorization.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(payload), ["access_key", "nonce"], "no query_hash without params (upbit rule)");
  const wd = u.requests.find((r) => r.step === "withdrawWrite") as UpbitProbeRequest;
  assert.match(wd.params.uuid!, PROBE_ID);
});

test("real-looking keys are never used to sign probes (signature reuse not yet measured, D39 1절): the builder refuses before signing and the schema refuses them", async () => {
  let signed = 0;
  const signer = { sign: async () => (signed++, "0".repeat(64)) } as unknown as MexcSigner;
  await assert.rejects(buildProbeBundle({ venue: "mexc", signer }, "mx0vglREALKEY1234567", T), /mock-/);
  assert.equal(signed, 0, "nothing was signed");
  const m = await mexcBundle();
  assert.equal(KeyProbeBody.safeParse({ ...clone(m), access_key: "mx0vglREALKEY1234567" }).success, false);
});

test("server check (probe parseAndCompare): any deviation from the table refuses the whole bundle", async () => {
  const m = await mexcBundle();
  const tamper = (fn: (b: Extract<KeyProbeBody, { venue: "mexc" }>) => void) => {
    const b = clone(m) as Extract<KeyProbeBody, { venue: "mexc" }>;
    fn(b);
    return checkProbeBundle("mexc", b).ok;
  };
  const q = (b: Extract<KeyProbeBody, { venue: "mexc" }>, step: string) => b.requests.find((r) => r.step === step)!;
  assert.equal(checkProbeBundle("upbit", m).ok, false, "venue mismatch");
  assert.equal(tamper((b) => (q(b, "account").path = "/api/v3/order")), false, "path");
  assert.equal(tamper((b) => (q(b, "tradeWrite").method = "GET")), false, "method");
  // 전체 취소로 바꾸기(대상 ID 제거)
  assert.equal(tamper((b) => (q(b, "tradeWrite").query = buildQuery({ symbol: "BTCUSDT" }, { timestamp: T, recvWindow: 5000 }))), false, "missing target");
  assert.equal(tamper((b) => (q(b, "tradeWrite").query = q(b, "tradeWrite").query.replace("BTCUSDT", "ELUSDT"))), false, "fixed value");
  assert.equal(tamper((b) => (q(b, "withdrawWrite").query = buildQuery({ id: "12345" }, { timestamp: T, recvWindow: 5000 }))), false, "target must be a reserved probe id");
  assert.equal(tamper((b) => (q(b, "account").query = buildQuery({ coin: "USDT" }, { timestamp: T, recvWindow: 5000 }))), false, "extra param");
  assert.equal(tamper((b) => (q(b, "account").query = buildQuery({}, { timestamp: T, recvWindow: 60000 }))), false, "long recvWindow");
  assert.equal(tamper((b) => (q(b, "account").query = `timestamp=${T}&recvWindow=5000`)), false, "order");
  assert.equal(tamper((b) => (q(b, "withdrawHistory").query = q(b, "withdrawHistory").query.replace("limit=1", "limit=%31"))), false, "non-canonical encoding");
  assert.equal(tamper((b) => b.requests.push(clone(q(b, "account")))), false, "duplicate step");
  assert.equal(KeyProbeBody.safeParse({ ...clone(m), requests: [{ ...m.requests[0]!, step: "withdraw" }] }).success, false, "unknown step id");

  const u = await upbitBundle();
  const ut = (fn: (b: Extract<KeyProbeBody, { venue: "upbit" }>) => void) => {
    const b = clone(u) as Extract<KeyProbeBody, { venue: "upbit" }>;
    fn(b);
    return checkProbeBundle("upbit", b).ok;
  };
  const uq = (b: Extract<KeyProbeBody, { venue: "upbit" }>, step: string) => b.requests.find((r) => r.step === step)!;
  assert.equal(ut((b) => (b.access_key = "mock-someone-else-key-0002")), false, "jwt access_key must be the bundle key");
  assert.equal(ut((b) => (uq(b, "tradeWrite").params = { identifier: uq(b, "tradeWrite").params.identifier!, market: "KRW-BTC" })), false, "extra param");
  assert.equal(ut((b) => (uq(b, "withdrawWrite").params = { uuid: "4f1c0b8e-0000-4000-8000-000000000000" })), false, "target id");
  assert.equal(ut((b) => (uq(b, "account").path = "/v1/orders")), false, "path");
});

const res = (step: (typeof PROBE_STEP_IDS)[number], status: number, body: unknown): KeyProbeResult => ({ step, status, body });
const ALL = [...PROBE_STEP_IDS];
const MEXC_DENIED = { code: 700007, msg: "No permission to access the endpoint." };

test("judge (MEXC table): permission error is the only 'no'; record-not-found means the permission exists; anything else is unknown", () => {
  const t = venueProbes("mexc");
  assert.equal(classifyProbeResponse(t, 200, { balances: [] }), "success");
  assert.equal(classifyProbeResponse(t, 400, MEXC_DENIED), "noPermission");
  assert.equal(classifyProbeResponse(t, 400, { code: 22222, msg: "record does not exist" }), "recordNotFound");
  assert.equal(classifyProbeResponse(t, 400, { code: -2011, msg: "Unknown order sent." }), "recordNotFound");
  assert.equal(classifyProbeResponse(t, 200, { code: 700007 }), "noPermission");
  assert.equal(classifyProbeResponse(t, 200, { code: 12345 }), "other", "an error code on a 2xx is not success");
  assert.equal(classifyProbeResponse(t, 503, "<html>"), "other");

  // 조회 전용 키
  const ro = judgeProbeResults("mexc", ALL, [res("account", 200, {}), res("withdrawHistory", 200, []), res("tradeWrite", 400, MEXC_DENIED), res("withdrawWrite", 400, MEXC_DENIED)]);
  assert.deepEqual(ro.permissions, { read: "yes", trade: "no", withdraw: "no" });
  // 거래 전용 키(조회 권한 없음): 멈추지 않고 단계마다 판정한다
  const tr = judgeProbeResults("mexc", ALL, [res("account", 400, MEXC_DENIED), res("withdrawHistory", 400, MEXC_DENIED), res("tradeWrite", 400, { code: -2011 }), res("withdrawWrite", 400, MEXC_DENIED)]);
  assert.deepEqual(tr.permissions, { read: "no", trade: "yes", withdraw: "no" });
  // 결론 없음: 네트워크 오류·모르는 코드는 unknown(있는 것으로 봄)
  const inc = judgeProbeResults("mexc", ALL, [res("account", 200, {}), res("withdrawHistory", 502, null), res("tradeWrite", 400, { code: 99999 }), res("withdrawWrite", 400, { code: 700003 })]);
  assert.deepEqual(inc.permissions, { read: "yes", trade: "unknown", withdraw: "unknown" });
  assert.equal(keyUsage(inc.permissions).effective.withdraw, true, "unknown withdraw is treated as present (D38)");
  // 조회 단계가 하나는 권한 오류, 하나는 결론 없음이면 unknown
  assert.equal(judgeProbeResults("mexc", ALL, [res("account", 400, MEXC_DENIED), res("withdrawHistory", 500, null)]).permissions.read, "unknown");
});

test("judge: missing answers are unknown; answers for steps the wallet did not send, and second answers, are ignored", () => {
  const sentNoWithdraw = ALL.filter((s) => s !== "withdrawWrite");
  const j = judgeProbeResults("mexc", sentNoWithdraw, [
    res("account", 200, {}),
    res("withdrawWrite", 400, MEXC_DENIED), // 보내지 않은 단계: 무시
    res("tradeWrite", 400, { code: -2011 }),
    res("tradeWrite", 400, MEXC_DENIED), // 두 번째 응답: 무시
  ]);
  assert.deepEqual(j.permissions, { read: "yes", trade: "yes", withdraw: "unknown" });
  assert.deepEqual(judgeProbeResults("mexc", ALL, []).permissions, { read: "unknown", trade: "unknown", withdraw: "unknown" });
});

test("judge (upbit table): out_of_scope is the only 'no'", () => {
  const denied = { error: { name: "out_of_scope", message: "허용되지 않은 기능입니다." } };
  const j = judgeProbeResults("upbit", ALL, [
    res("account", 200, []),
    res("withdrawHistory", 200, []),
    res("tradeWrite", 404, { error: { name: "order_not_found", message: "" } }),
    res("withdrawWrite", 401, denied),
  ]);
  assert.deepEqual(j.permissions, { read: "yes", trade: "yes", withdraw: "no" });
  assert.equal(judgeProbeResults("upbit", ALL, [res("withdrawWrite", 401, { error: { name: "jwt_verification" } })]).permissions.withdraw, "unknown");
});

test("purposeFit: a withdraw-capable or unconfirmed key can never be labelled a trade key; mismatches warn or block", () => {
  const p = (read: string, trade: string, withdraw: string) => ({ read, trade, withdraw }) as KeyPermissions;
  assert.equal(purposeFit("trade", p("yes", "yes", "no")).level, "ok");
  assert.equal(purposeFit("trade", p("yes", "yes", "yes")).level, "block", "withdraw key as a trade key");
  assert.equal(purposeFit("trade", p("yes", "yes", "unknown")).level, "block", "unconfirmed withdraw counts as present");
  assert.equal(purposeFit("trade", p("unknown", "unknown", "unknown")).level, "block", "never-checked key");
  assert.equal(purposeFit("trade", p("yes", "no", "no")).level, "block", "read-only key as a trade key");
  assert.equal(purposeFit("withdraw", p("yes", "no", "yes")).level, "ok");
  assert.equal(purposeFit("withdraw", p("yes", "no", "no")).level, "block");
  assert.equal(purposeFit("withdraw", p("yes", "yes", "yes")).level, "warn", "also trades: handled like a combined key");
  assert.equal(purposeFit("withdraw", p("yes", "no", "unknown")).level, "warn");
  assert.equal(purposeFit("combined", p("yes", "yes", "yes")).level, "ok");
  assert.equal(purposeFit("combined", p("unknown", "unknown", "unknown")).level, "ok");
  assert.equal(purposeFit("combined", p("yes", "yes", "no")).level, "warn");
  assert.equal(purposeFit("combined", p("yes", "no", "no")).level, "block");
  for (const f of [purposeFit("trade", p("yes", "yes", "yes")), purposeFit("withdraw", p("yes", "yes", "yes"))]) assert.ok(f.messages.length > 0);
});
