import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { checkArbEndpoints } from "../src/arb-endpoints.js";
import { ArbRunParams, checkArbParams, type ArbRunParamsInput } from "../src/arb-params.js";
import { normalParams } from "./arb-fixtures.js";
import { ARB_VENUE_CAPABILITIES, resolveStopMode } from "../src/arb-policy.js";
import {
  PACIFICA_MAIN_WALLET_OPERATIONS,
  PACIFICA_OPERATIONS,
  PACIFICA_TESTNET_REST,
  PACIFICA_TESTNET_WS,
  arbRunHash,
  base58Decode,
  base58Encode,
  importPacificaSecret,
  isArbRunClientOrderId,
  pacificaClientOrderId,
  pacificaMessage,
  pacificaRequestBody,
  parsePacificaClientOrderId,
  parsePacificaMessage,
  signPacificaMessage,
  verifyPacificaSignature,
} from "../src/pacifica.js";

const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

// RFC 8032 7.1 TEST 1·2 (공개 시험 벡터, 비밀값 아님)
const RFC1 = {
  secret: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
  public: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
  sig: "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
};
const RFC2 = {
  secret: "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
  public: "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
  sig: "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
};

test("base58: known vectors and round trip (leading zeros kept)", () => {
  assert.equal(base58Encode(hex("61")), "2g");
  assert.equal(base58Encode(hex("626262")), "a3gV");
  assert.equal(base58Encode(hex("636363")), "aPEr");
  assert.equal(base58Encode(hex("00000000000000000000")), "1111111111");
  assert.equal(base58Encode(new Uint8Array()), "");
  for (const h of ["00", "0001ff", "ff00", "000000ab12cd"]) assert.equal(toHex(base58Decode(base58Encode(hex(h)))), h);
  const r = crypto.getRandomValues(new Uint8Array(64));
  assert.deepEqual(base58Decode(base58Encode(r)), r);
  assert.throws(() => base58Decode("0OIl"), /base58/);
});

test("Ed25519 signing matches RFC 8032 vectors (seed and seed‖public forms)", async () => {
  const s1 = await importPacificaSecret(hex(RFC1.secret));
  assert.equal(toHex(base58Decode(s1.publicKey)), RFC1.public);
  assert.equal(toHex(base58Decode(await signPacificaMessage(s1, ""))), RFC1.sig);
  const s2 = await importPacificaSecret(hex(RFC2.secret + RFC2.public));
  assert.equal(toHex(base58Decode(s2.publicKey)), RFC2.public);
  const sig2 = await signPacificaMessage(s2, "r"); // 메시지 0x72
  assert.equal(toHex(base58Decode(sig2)), RFC2.sig);
  assert.equal(await verifyPacificaSignature(s2.publicKey, "r", sig2), true);
  assert.equal(await verifyPacificaSignature(s2.publicKey, "s", sig2), false);
  assert.equal(await verifyPacificaSignature(s1.publicKey, "r", sig2), false);
  assert.equal(await verifyPacificaSignature("not base58 0", "r", sig2), false);
});

test("Ed25519 key import: wrong length or mismatching public half is refused; the signing key is not extractable", async () => {
  await assert.rejects(importPacificaSecret(new Uint8Array(31)), /32 or 64/);
  await assert.rejects(importPacificaSecret(hex(RFC1.secret + RFC2.public)), /public half/);
  const s = await importPacificaSecret(hex(RFC1.secret));
  assert.equal(s.privateKey.extractable, false);
  await assert.rejects(crypto.subtle.exportKey("pkcs8", s.privateKey));
});

test("message: recursive key sort, compact JSON, header fields beside data (documented layout)", () => {
  const h = { type: "create_stop_order" as const, timestampMs: 1716200000000, expiryWindowMs: 5000 };
  const msg = pacificaMessage(h, { symbol: "BTC", side: "ask", reduce_only: true, stop_order: { stop_price: "48000", limit_price: "47900", client_order_id: "c", amount: "0.1" } });
  assert.equal(
    msg,
    '{"data":{"reduce_only":true,"side":"ask","stop_order":{"amount":"0.1","client_order_id":"c","limit_price":"47900","stop_price":"48000"},"symbol":"BTC"},"expiry_window":5000,"timestamp":1716200000000,"type":"create_stop_order"}',
  );
  assert.deepEqual(parsePacificaMessage(msg), { header: h, data: JSON.parse(msg).data });
  // 정렬·공백이 다른 문자열은 다시 읽지 않는다
  assert.throws(() => parsePacificaMessage(msg.replace('"data":{', '"data": {')), /canonical/);
});

test("message: values outside the shared rules are refused (non-ASCII, floats, undefined, header collisions, unknown type)", () => {
  const h = { type: "create_order" as const, timestampMs: 1, expiryWindowMs: 5000 };
  assert.throws(() => pacificaMessage(h, { symbol: "비트" }), /ASCII/);
  assert.throws(() => pacificaMessage(h, { amount: 0.1 }), /safe integers/);
  assert.throws(() => pacificaMessage(h, { amount: undefined }), /undefined/);
  assert.throws(() => pacificaMessage(h, { account: "x" }), /collides/);
  assert.throws(() => pacificaMessage(h, { signature: "x" }), /collides/);
  assert.throws(() => pacificaMessage({ ...h, type: "update_leverage" as never }, {}), /unknown type/);
  assert.throws(() => pacificaMessage({ ...h, type: "revoke_all_agent_wallets" as never }, {}), /unknown type/);
  assert.throws(() => pacificaMessage({ ...h, expiryWindowMs: 0 }, {}), /expiry_window/);
  assert.throws(() => pacificaMessage({ ...h, timestampMs: 1.5 }, {}), /timestamp/);
});

test("request body is flat; agent_wallet only when an agent key signed", async () => {
  const s = await importPacificaSecret(hex(RFC1.secret));
  const h = { type: "cancel_order" as const, timestampMs: 1716200000000, expiryWindowMs: 5000 };
  const data = { symbol: "BTC", client_order_id: "c" };
  const sig = await signPacificaMessage(s, pacificaMessage(h, data));
  const body = pacificaRequestBody(h, data, s.publicKey, s.publicKey, sig);
  assert.deepEqual(Object.keys(body).sort(), ["account", "agent_wallet", "client_order_id", "expiry_window", "signature", "symbol", "timestamp"]);
  assert.equal("type" in body, false);
  assert.equal("agent_wallet" in pacificaRequestBody(h, data, s.publicKey, null, sig), false);
  assert.throws(() => pacificaRequestBody(h, data, "0x00", null, sig), /base58/);
});

test("agent wallet bind/revoke (#84): documented/SDK paths, main wallet signs, data is exactly { agent_wallet }", async () => {
  assert.equal(PACIFICA_OPERATIONS.bind_agent_wallet, "/agent/bind");
  assert.equal(PACIFICA_OPERATIONS.revoke_agent_wallet, "/agent/revoke");
  assert.deepEqual([...PACIFICA_MAIN_WALLET_OPERATIONS].sort(), ["bind_agent_wallet", "revoke_agent_wallet"]);
  const main = await importPacificaSecret(hex(RFC1.secret));
  const agent = await importPacificaSecret(hex(RFC2.secret));
  for (const type of ["bind_agent_wallet", "revoke_agent_wallet"] as const) {
    const h = { type, timestampMs: 1716200000000, expiryWindowMs: 5000 };
    const msg = pacificaMessage(h, { agent_wallet: agent.publicKey });
    // SDK prepare_message와 같은 모양: 정렬된 머리 + data 안의 agent_wallet
    assert.equal(msg, `{"data":{"agent_wallet":"${agent.publicKey}"},"expiry_window":5000,"timestamp":1716200000000,"type":"${type}"}`);
    const sig = await signPacificaMessage(main, msg);
    assert.equal(await verifyPacificaSignature(main.publicKey, msg, sig), true);
    // 본문: account = 메인 지갑, agent_wallet은 펼친 data(등록·해지 대상)뿐
    assert.deepEqual(pacificaRequestBody(h, { agent_wallet: agent.publicKey }, main.publicKey, null, sig), {
      account: main.publicKey,
      agent_wallet: agent.publicKey,
      signature: sig,
      timestamp: 1716200000000,
      expiry_window: 5000,
    });
    // agent 키 서명(agentWallet 지정)으로는 본문을 만들지 않는다
    assert.throws(() => pacificaRequestBody(h, { agent_wallet: agent.publicKey }, main.publicKey, agent.publicKey, sig), /main wallet only/);
    // data는 정확히 { agent_wallet: 32바이트 base58 }
    assert.throws(() => pacificaMessage(h, {}), /exactly \{ agent_wallet/);
    assert.throws(() => pacificaMessage(h, { agent_wallet: agent.publicKey, account: main.publicKey }), /exactly \{ agent_wallet/);
    assert.throws(() => pacificaMessage(h, { agent_wallet: "0xabc" }), /exactly \{ agent_wallet/);
    assert.throws(() => pacificaMessage(h, { agent_wallet: base58Encode(new Uint8Array(31).fill(1)) }), /exactly \{ agent_wallet/);
    assert.deepEqual(parsePacificaMessage(msg).data, { agent_wallet: agent.publicKey });
  }
  // 다른 종류에서는 agent_wallet이 여전히 머리 필드와 겹치는 값이다
  assert.throws(() => pacificaMessage({ type: "cancel_order", timestampMs: 1, expiryWindowMs: 5000 }, { agent_wallet: agent.publicKey }), /collides/);
});

test("client_order_id UUID carries the run hash (= arbOrderPrefix), serial, kind and stop generation", async () => {
  const runId = "run_0123456789abcdefTEST";
  const hash = await arbRunHash(runId);
  const serverPrefix = `r${createHash("sha256").update(runId).digest("hex").slice(0, 14)}`;
  assert.equal(`r${hash}`, serverPrefix, "same hash as the server's arbOrderPrefix");
  const stop = pacificaClientOrderId({ runHash: hash, serial: 3, kind: "stop", generation: 2, tail: "00ab12" });
  assert.match(stop, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/, "RFC 9562 v8 UUID");
  assert.deepEqual(parsePacificaClientOrderId(stop), { runHash: hash, serial: 3, kind: "stop", generation: 2, tail: "00ab12" });
  assert.deepEqual(parsePacificaClientOrderId(stop.toUpperCase())?.runHash, hash);
  const order = pacificaClientOrderId({ runHash: hash, serial: 3, kind: "order", generation: 0, tail: "000001" });
  assert.equal(parsePacificaClientOrderId(order)?.kind, "order");
  // 감시: 접두어 ID와 UUID 모두 같은 실행으로 고른다. 다른 실행·형식 밖 UUID·잘못된 접두어는 아니다
  assert.equal(isArbRunClientOrderId(order, serverPrefix), true);
  assert.equal(isArbRunClientOrderId(stop, serverPrefix), true);
  assert.equal(isArbRunClientOrderId(`${serverPrefix}abc`, serverPrefix), true);
  const other = await arbRunHash("run_other");
  assert.equal(isArbRunClientOrderId(pacificaClientOrderId({ runHash: other, serial: 3, kind: "order", generation: 0, tail: "000001" }), serverPrefix), false);
  assert.equal(isArbRunClientOrderId("123e4567-e89b-42d3-a456-426614174000", serverPrefix), false, "a random v4 UUID is not a run order");
  assert.equal(isArbRunClientOrderId(order, "r"), false);
  // 모양이 틀린 값은 만들지 않는다
  assert.throws(() => pacificaClientOrderId({ runHash: hash, serial: 3, kind: "order", generation: 1, tail: "000001" }), /generation 0/);
  assert.throws(() => pacificaClientOrderId({ runHash: hash, serial: 0x1000000, kind: "order", generation: 0, tail: "000001" }), /serial/);
  assert.throws(() => pacificaClientOrderId({ runHash: "ABC", serial: 1, kind: "order", generation: 0, tail: "000001" }), /runHash/);
  assert.throws(() => pacificaClientOrderId({ runHash: hash, serial: 1, kind: "stop", generation: 0x1000, tail: "000001" }), /generation/);
  // 주문 종류인데 세대가 0이 아닌 UUID는 형식 밖
  // 대시를 넣은 문자열에서 세대(16진 23–25)는 27–29번째
  const bad = order.replace(/^(.{27})000/, "$1001");
  assert.notEqual(bad, order);
  assert.equal(parsePacificaClientOrderId(bad), null);
});

test("testnet hosts are allowed in test mode; the mainnet host stays refused", () => {
  assert.deepEqual(checkArbEndpoints("test", { endpoints: { rest: PACIFICA_TESTNET_REST, ws: PACIFICA_TESTNET_WS } }), { ok: true });
  const r = checkArbEndpoints("test", { endpoints: { rest: "https://api.pacifica.fi/api/v1" } });
  assert.deepEqual(r, { ok: false, problems: ["rest: mainnet endpoint is refused in test mode"] });
});

test("pacifica-testnet venue: test mode only, every capability unknown, so params are refused until measured", () => {
  const c = ARB_VENUE_CAPABILITIES["pacifica-testnet"];
  assert.deepEqual(c.openIn, ["test"]);
  for (const k of ["instruments", "attachedStop", "separateStop", "signatureValiditySec", "isolatedMargin", "replayProtection", "takerFeeBps"] as const) assert.equal(c[k], "unknown", k);
  assert.equal(resolveStopMode("pacifica-testnet"), null);
  // 실제 pacifica 칸은 그대로 닫혀 있다
  assert.deepEqual(ARB_VENUE_CAPABILITIES.pacifica.openIn, []);
  const p = normalParams();
  const input = { ...p, legs: [{ ...p.legs[0], venue: "pacifica-testnet" }, p.legs[1]] as ArbRunParamsInput["legs"] };
  for (const mode of ["test", "real"] as const) {
    const res = checkArbParams(ArbRunParams.parse(input), { mode });
    assert.equal(res.ok, false);
    const codes = res.ok ? [] : res.reasons.filter((r) => r.detail.includes("pacifica-testnet")).map((r) => r.code as string);
    for (const code of ["no_stop_mechanism", "replay_protection_unconfirmed", "instrument_not_supported", "signature_validity_unsupported", "isolated_margin_unsupported"]) {
      assert.ok(codes.includes(code), `${mode}: ${code}`);
    }
    assert.equal(codes.includes("venue_closed"), mode === "real", `${mode}: venue_closed only in real mode`);
  }
});
