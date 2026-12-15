import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import crypto from "node:crypto";
import {
  AidBrokerPlanMessage,
  AidBrokerStopMessage,
  AidLinkMessage,
  BROKER_S2S_PATHS,
  BROKER_SIGNATURE_TTL_MS,
  BrokerLinkResult,
  BrokerLinkView,
  BrokerPlanApproval,
  BrokerPlanParams,
  BrokerPubkeyJwk,
  brokerCanonicalJson,
  brokerLinkRequestMac,
  brokerLinkResponseMac,
  brokerPctToBps,
  brokerPlanFromParams,
  brokerPlanMismatch,
  brokerPubkeyJwk,
  brokerWithdrawUnknown,
  brokerWorstLossUsdt,
  bpsToBrokerPct,
  generateBrokerApprovalKey,
  normalizeBrokerLinkCode,
  parseBrokerLinkSecret,
  parseBrokerMessage,
  sameBrokerLinkMac,
  signBrokerMessage,
  verifyBrokerSignature,
  type AidBrokerPlanMessage as PlanMsg,
} from "../src/index.js";

/**
 * AID ↔ broker-api 연결(docs/broker-link-contract.md §1·§2·§9). 벡터 파일은 Node crypto로 따로 만든 값이다
 * (정규 JSON 기대값·서명·MAC): 구현이 그 값을 그대로 재현하고, 시험 전용 키의 서명을 WebCrypto 검증이 받아야 한다.
 */
interface Vectors {
  canonical_json: { accept: { name: string; input_json: string; canonical: string }[]; reject: { name: string; input_json: string }[] };
  test_only_keypair: { private_jwk: JsonWebKey; public_jwk: Record<string, string> };
  signatures: { type: string; message: unknown; canonical: string; signature: string }[];
  s2s: {
    test_only_secret_hex: string;
    requests: { method: string; path: string; ts: number; nonce: string; body: string; mac: string }[];
    responses: { nonce: string; status: number; body: string; mac: string }[];
  };
}
const V = JSON.parse(readFileSync(new URL("../../test/fixtures/broker-link-vectors.json", import.meta.url), "utf8")) as Vectors;
const enc = new TextEncoder();

test("broker canonical json: every accept vector, every reject vector", () => {
  assert.ok(V.canonical_json.accept.length >= 8);
  for (const c of V.canonical_json.accept) assert.equal(brokerCanonicalJson(JSON.parse(c.input_json)), c.canonical, c.name);
  for (const c of V.canonical_json.reject) assert.throws(() => brokerCanonicalJson(JSON.parse(c.input_json)), /broker canonical json/, c.name);
  // JSON으로 쓸 수 없는 값도 거부한다
  for (const bad of [NaN, Infinity, undefined, () => 1, 1n, Symbol("s"), new Date(0), [, 1], { a: undefined }]) {
    assert.throws(() => brokerCanonicalJson(bad), /broker canonical json/, String(typeof bad));
  }
  assert.equal(brokerCanonicalJson(Object.assign(Object.create(null), { b: 1, a: 2 })), '{"a":2,"b":1}');
});

test("signature vectors (Node crypto, P1363) verify with the WebCrypto helper; any change fails", async () => {
  const pub = BrokerPubkeyJwk.parse(V.test_only_keypair.public_jwk);
  assert.deepEqual(V.signatures.map((s) => s.type), ["aid-link", "aid-unlink", "aid-broker-plan", "aid-broker-stop"]);
  for (const s of V.signatures) {
    assert.ok(parseBrokerMessage(s.message), `${s.type} parses`);
    assert.equal(brokerCanonicalJson(s.message), s.canonical, `${s.type} canonical bytes`);
    assert.equal(await verifyBrokerSignature(pub, s.message, s.signature), true, s.type);
    // 한 글자만 바꿔도 거부
    const m = structuredClone(s.message) as Record<string, unknown>;
    m.issued_at = "2026-12-14T09:00:00.001Z";
    assert.equal(await verifyBrokerSignature(pub, m, s.signature), false, `${s.type} tampered`);
    const flipped = (s.signature[0] === "A" ? "B" : "A") + s.signature.slice(1);
    assert.equal(await verifyBrokerSignature(pub, s.message, flipped), false);
  }
  // 다른 type으로 돌려 쓰기: 같은 칸을 가진 다른 메시지는 type이 달라 서명이 맞지 않는다
  const plan = V.signatures.find((s) => s.type === "aid-broker-plan")!;
  assert.equal(await verifyBrokerSignature(pub, { ...(plan.message as object), type: "aid-link" }, plan.signature), false);
  // 청산 서명(aid-broker-stop): close_runs·plan_id 하나만 바꿔도 거부
  const stop = V.signatures.find((s) => s.type === "aid-broker-stop")!;
  assert.equal(await verifyBrokerSignature(pub, { ...(stop.message as object), close_runs: false }, stop.signature), false);
  assert.equal(await verifyBrokerSignature(pub, { ...(stop.message as object), plan_id: "43" }, stop.signature), false);
  // 모양이 틀린 공개키·서명은 예외 없이 false
  assert.equal(await verifyBrokerSignature({ ...pub, d: "x" }, plan.message, plan.signature), false);
  assert.equal(await verifyBrokerSignature(pub, plan.message, "abc"), false);
  assert.equal(await verifyBrokerSignature(null, plan.message, plan.signature), false);
});

test("the vault key: non-extractable, JWK has exactly four fields, signatures verify in Node crypto as the contract says", async () => {
  const kp = await generateBrokerApprovalKey();
  assert.equal(kp.privateKey.extractable, false);
  await assert.rejects(crypto.webcrypto.subtle.exportKey("jwk", kp.privateKey as never));
  const jwk = await brokerPubkeyJwk(kp.publicKey);
  assert.deepEqual(Object.keys(jwk).sort(), ["crv", "kty", "x", "y"]);
  const msg = AidLinkMessage.parse({ type: "aid-link", v: 1, code: "ABCD-EFGH", aid_account: "usr_x1", pubkey: jwk, issued_at: "2026-12-14T09:00:00.000Z" });
  const sig = await signBrokerMessage(kp.privateKey, msg);
  assert.match(sig, /^[A-Za-z0-9_-]{86}$/);
  assert.equal(await verifyBrokerSignature(jwk, msg, sig), true);
  const nodeOk = crypto.verify("sha256", enc.encode(brokerCanonicalJson(msg)), { key: jwk, format: "jwk", dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url"));
  assert.equal(nodeOk, true, "Node crypto.verify with dsaEncoding ieee-p1363");
  // 모양이 틀린 메시지에는 서명하지 않는다
  await assert.rejects(signBrokerMessage(kp.privateKey, { ...msg, v: 2 } as never), /shape/);
  await assert.rejects(signBrokerMessage(kp.privateKey, { ...msg, extra: 1 } as never), /shape/);
});

test("message schemas: strict shapes, codes, ids, times, nonces", () => {
  const plan = V.signatures.find((s) => s.type === "aid-broker-plan")!.message as PlanMsg;
  assert.equal(AidBrokerPlanMessage.safeParse(plan).success, true);
  const bad: [string, unknown][] = [
    ["extra field", { ...plan, extra: 1 }],
    ["v 2", { ...plan, v: 2 }],
    ["short nonce", { ...plan, nonce: "ab" }],
    ["uppercase nonce", { ...plan, nonce: plan.nonce.toUpperCase() }],
    ["time without ms", { ...plan, issued_at: "2026-12-14T09:10:00Z" }],
    ["impossible date", { ...plan, issued_at: "2026-02-30T09:10:00.000Z" }],
    ["unsorted exchanges", { ...plan, plan: { ...plan.plan, exchanges: ["mexc", "bybit"] } }],
    ["one exchange", { ...plan, plan: { ...plan.plan, exchanges: ["bybit"] } }],
    ["unknown exchange", { ...plan, plan: { ...plan.plan, exchanges: ["binance", "bybit"] } }],
    ["trailing zero pct", { ...plan, plan: { ...plan.plan, entry_gap_pct: "0.30" } }],
    ["number pct", { ...plan, plan: { ...plan.plan, entry_gap_pct: 0.3 } }],
    ["non-canonical budget", { ...plan, plan: { ...plan.plan, budget: "400.0" } }],
    ["bad approval id", { ...plan, approval_id: "apv_x" }],
    ["bad link id", { ...plan, link_id: "link_1" }],
  ];
  for (const [name, v] of bad) assert.equal(AidBrokerPlanMessage.safeParse(v).success, false, name);
  const stop = V.signatures.find((s) => s.type === "aid-broker-stop")!.message as Record<string, unknown>;
  assert.equal(AidBrokerStopMessage.safeParse(stop).success, true);
  for (const [name, v] of [
    ["extra field", { ...stop, extra: 1 }],
    ["string close_runs", { ...stop, close_runs: "true" }],
    ["no close_runs", { ...stop, close_runs: undefined }],
    ["bad plan id", { ...stop, plan_id: "4 2" }],
    ["bad nonce", { ...stop, nonce: "ab" }],
    ["plan type", { ...stop, type: "aid-broker-plan" }],
  ] as const) assert.equal(AidBrokerStopMessage.safeParse(v).success, false, name);
  assert.equal(normalizeBrokerLinkCode(" abcd efgh "), "ABCD-EFGH");
  assert.equal(normalizeBrokerLinkCode("abcd-efgh"), "ABCD-EFGH");
  assert.equal(normalizeBrokerLinkCode("o1il-0000"), "0111-0000", "Crockford reads O as 0 and I, L as 1");
  assert.equal(normalizeBrokerLinkCode("ABCD-EFGU"), null, "U is not in the alphabet");
  assert.equal(normalizeBrokerLinkCode("ABCDEFG"), null);
});

test("plan params → signed plan → mismatch check; worst-loss guide; percent conversions", () => {
  const params = BrokerPlanParams.parse({ exchanges: ["bybit", "mexc"], budget: "400", leverage: 3, entry_gap_pct: "0.3", close_at_gap_pct: "0.05", stop_loss_gap_pct: "2", duration_s: 36_000 });
  const at = Date.parse("2026-12-14T09:10:00.000Z");
  const plan = brokerPlanFromParams(params, at);
  assert.deepEqual(plan, { exchanges: ["bybit", "mexc"], budget: "400", leverage: 3, entry_gap_pct: "0.3", close_at_gap_pct: "0.05", stop_loss_gap_pct: "2", starts_at: "2026-12-14T09:10:00.000Z", ends_at: "2026-12-14T19:10:00.000Z" });
  const msg: PlanMsg = { type: "aid-broker-plan", v: 1, link_id: "lnk_a", approval_id: "bap_AAAAAAAAAAAAAAAA", nonce: "ab".repeat(32), issued_at: plan.starts_at, expires_at: new Date(at + BROKER_SIGNATURE_TTL_MS).toISOString(), plan };
  const expected = { approval_id: "bap_AAAAAAAAAAAAAAAA", link_id: "lnk_a", params };
  assert.equal(brokerPlanMismatch(msg, expected), null);
  assert.equal(brokerPlanMismatch({ ...msg, plan: { ...plan, budget: "399" } }, expected), "plan");
  assert.equal(brokerPlanMismatch({ ...msg, plan: { ...plan, leverage: 2 } }, expected), "plan");
  assert.equal(brokerPlanMismatch({ ...msg, plan: { ...plan, ends_at: "2026-12-14T19:10:00.001Z" } }, expected), "duration");
  assert.equal(brokerPlanMismatch({ ...msg, plan: { ...plan, starts_at: "2026-12-14T09:10:01.000Z" } }, expected), "starts_at");
  assert.equal(brokerPlanMismatch({ ...msg, expires_at: "2026-12-14T09:30:00.000Z" }, expected), "expires_at");
  assert.equal(brokerPlanMismatch({ ...msg, link_id: "lnk_b" }, expected), "link_id");
  assert.equal(brokerPlanMismatch({ ...msg, approval_id: "bap_BBBBBBBBBBBBBBBB" }, expected), "approval_id");
  // 범위 칸 하나하나(거래소·예산·레버리지·진입·청산·손절)가 다르면 "plan"
  for (const [field, value] of [
    ["exchanges", ["bybit", "mexc", "mexc"]],
    ["exchanges", ["bybit"]],
    ["budget", "400.5"],
    ["leverage", 1],
    ["entry_gap_pct", "0.31"],
    ["close_at_gap_pct", "0.06"],
    ["stop_loss_gap_pct", "1.99"],
  ] as const) {
    assert.equal(brokerPlanMismatch({ ...msg, plan: { ...plan, [field]: value } as never }, expected), "plan", `${field}=${JSON.stringify(value)}`);
  }
  assert.equal(brokerPlanMismatch({ ...msg, issued_at: "2026-12-14T09:10:00.001Z" }, expected), "starts_at", "issued_at must equal starts_at");

  // AID 상한(400·3배·168시간), 진입 > 청산, 손절 > 0
  for (const bad of [{ budget: "400.01" }, { leverage: 4 }, { duration_s: 168 * 3600 + 1 }, { duration_s: 59 }, { close_at_gap_pct: "0.3" }, { stop_loss_gap_pct: "0" }, { exchanges: ["bybit"] }]) {
    assert.equal(BrokerPlanParams.safeParse({ ...params, ...bad }).success, false, JSON.stringify(bad));
  }
  assert.equal(brokerWorstLossUsdt(params), "24", "400 × 2% × 3");
  assert.equal(brokerWorstLossUsdt({ budget: "100.5", leverage: 1, stop_loss_gap_pct: "0.33" }), "0.33165");
  assert.deepEqual([brokerPctToBps("0.3"), brokerPctToBps("2"), brokerPctToBps("0.05"), brokerPctToBps("12.34")], [30, 200, 5, 1234]);
  assert.deepEqual([bpsToBrokerPct(30), bpsToBrokerPct(200), bpsToBrokerPct(5), bpsToBrokerPct(0)], ["0.3", "2", "0.05", "0"]);
});

test("s2s MAC vectors (Node HMAC) reproduce; paths carry the prefix and query", async () => {
  const secret = parseBrokerLinkSecret(V.s2s.test_only_secret_hex)!;
  assert.ok(secret);
  for (const r of V.s2s.requests) {
    const mac = await brokerLinkRequestMac(secret, { method: r.method, path: r.path, ts: r.ts, nonce: r.nonce, body: enc.encode(r.body) });
    assert.equal(mac, r.mac, `${r.method} ${r.path}`);
    assert.equal(sameBrokerLinkMac(mac, r.mac), true);
    // 경로·시각·본문 하나만 달라도 다른 MAC
    assert.notEqual(await brokerLinkRequestMac(secret, { method: r.method, path: r.path + "x", ts: r.ts, nonce: r.nonce, body: enc.encode(r.body) }), r.mac);
    assert.notEqual(await brokerLinkRequestMac(secret, { method: r.method, path: r.path, ts: r.ts + 1, nonce: r.nonce, body: enc.encode(r.body) }), r.mac);
  }
  for (const r of V.s2s.responses) assert.equal(await brokerLinkResponseMac(secret, { nonce: r.nonce, status: r.status, body: enc.encode(r.body) }), r.mac);
  // bas-link 도메인과 섞이지 않는다
  const { basLinkRequestMac } = await import("../src/bas-link.js");
  const r0 = V.s2s.requests[0]!;
  assert.notEqual(await basLinkRequestMac(secret, { method: r0.method, path: r0.path, ts: r0.ts, nonce: r0.nonce, body: enc.encode(r0.body) }), r0.mac);
  await assert.rejects(brokerLinkRequestMac(secret, { method: "GET", path: "/a\n/b", ts: 1, nonce: r0.nonce, body: new Uint8Array() }), /line breaks/);
  assert.equal(BROKER_S2S_PATHS.plan("42", "lnk_a b"), "/aid/s2s/plans/42?link_id=lnk_a%20b");
  assert.equal(BROKER_S2S_PATHS.linkRevoke("lnk_x"), "/aid/s2s/links/lnk_x/revoke");
});

test("withdraw_blocked: only an explicit \"verified\" counts; missing or unknown values read as unknown", () => {
  const r = BrokerLinkResult.parse({
    link_id: "lnk_a",
    exchanges: [
      { exchange: "bybit", status: "active", can_trade_futures: true, withdraw_blocked: "verified" },
      { exchange: "mexc", status: "active", can_trade_futures: true },
      { exchange: "gate", status: "active", can_trade_futures: true, withdraw_blocked: "yes" },
    ],
  });
  assert.deepEqual(r.exchanges.map((x) => x.withdraw_blocked), ["verified", "unknown", "unknown"]);
  // 이전에 저장된 링크 사본(칸 없음)도 읽힌다
  const old = BrokerLinkView.parse({ link_id: "lnk_a", linked_at: "x", exchanges: [{ exchange: "bybit", status: "active", can_trade_futures: true }] });
  assert.equal(old.exchanges[0]!.withdraw_blocked, "unknown");
  assert.deepEqual(brokerWithdrawUnknown(["bybit", "mexc"], r.exchanges), ["mexc"]);
  assert.deepEqual(brokerWithdrawUnknown(["bybit", "mexc"], undefined), ["bybit", "mexc"], "no copy: nothing verified");
  assert.deepEqual(brokerWithdrawUnknown(["bybit"], [{ exchange: "bybit", withdraw_blocked: "verified" }]), []);
  const approval = { approval_id: "bap_AAAAAAAAAAAAAAAA", link_id: "lnk_a", mode: "test", params: { exchanges: ["bybit", "mexc"], budget: "400", leverage: 3, entry_gap_pct: "0.3", close_at_gap_pct: "0.05", stop_loss_gap_pct: "2", duration_s: 3600 }, created_at: "x", expires_at: "y" };
  assert.equal(BrokerPlanApproval.safeParse(approval).success, true, "link_exchanges is optional");
  assert.equal(BrokerPlanApproval.safeParse({ ...approval, link_exchanges: r.exchanges }).success, true);
});

test("custody wording (2026-12-15): plain names and one-line explanations in ko and en; internal values stay vault | broker", async () => {
  const { CUSTODY_WORDING, custodyLine } = await import("../src/broker-link.js");
  assert.deepEqual(Object.keys(CUSTODY_WORDING).sort(), ["ask", "broker", "vault"]);
  assert.equal(CUSTODY_WORDING.vault.ko, "폰에만 두기");
  assert.equal(CUSTODY_WORDING.broker.ko, "키 맡기기");
  assert.equal(CUSTODY_WORDING.ask.ko, "매번 묻기");
  assert.equal(CUSTODY_WORDING.vault.en, "Keep keys on phone");
  assert.equal(CUSTODY_WORDING.broker.en, "Entrust keys to broker");
  assert.equal(custodyLine("vault"), "폰에만 두기: 키는 폰 금고와 enclave에만 있습니다");
  assert.equal(custodyLine("broker"), "키 맡기기: 키는 Elysia 브로커 서버에 저장돼 있고, 승인한 범위 안에서 브로커가 실행합니다");
  assert.match(custodyLine("vault", "en"), /^Keep keys on phone: /);
  assert.match(custodyLine("broker", "en"), /^Entrust keys to broker: /);
  for (const w of Object.values(CUSTODY_WORDING)) assert.doesNotMatch(w.en + w.explainEn, /[가-힯]/);
});
