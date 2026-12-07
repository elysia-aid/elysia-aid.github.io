import { test } from "node:test";
import assert from "node:assert/strict";
import { base58Encode, importPacificaSecret, parsePacificaMessage, signPacificaMessage, verifyPacificaSignature } from "../src/pacifica.js";
import {
  PACIFICA_ADMIN_EXPIRY_MS,
  PACIFICA_AGENT_EXPIRY_MS,
  PACIFICA_AGENT_PROBE_TABLE,
  agentManageMessage,
  agentManageRequest,
  buildAgentProbeRequests,
  judgeAgentProbe,
  type PacificaAgentProbeTable,
  type PacificaProbeResponse,
} from "../src/pacifica-agent.js";

/** 이슈 #84: agent 키 탐침 메시지와 판정. 키는 RFC 8032 7.1 공개 시험 벡터만 쓴다(비밀값 아님) */
const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
const AGENT_SECRET = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const MAIN_PUBLIC = base58Encode(hex("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"));
const NOW = 1_765_000_000_000;

async function agent() {
  const s = await importPacificaSecret(hex(AGENT_SECRET));
  return { signer: s, sign: (m: string) => signPacificaMessage(s, m) };
}

let counter = 0;
const fixedRandom = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + 1 + counter++) & 0xff);

test("probe requests: four agent-signed requests, amount 0, signatures verify with the agent key", async () => {
  const a = await agent();
  const reqs = await buildAgentProbeRequests({ account: MAIN_PUBLIC, agentWallet: a.signer.publicKey, sign: a.sign, nowMs: NOW, random: fixedRandom });
  assert.deepEqual(reqs.map((r) => r.step), ["agent_bound", "withdraw", "transfer_self", "transfer_arbitrary"]);
  assert.deepEqual(reqs.map((r) => r.path), ["/orders/cancel", "/account/withdraw", "/account/subaccount/transfer", "/account/subaccount/transfer"]);
  for (const r of reqs) {
    const { header, data } = parsePacificaMessage(r.message);
    assert.equal(header.timestampMs, NOW);
    assert.equal(header.expiryWindowMs, 5_000);
    assert.equal(r.body.account, MAIN_PUBLIC);
    assert.equal(r.body.agent_wallet, a.signer.publicKey);
    assert.ok(await verifyPacificaSignature(a.signer.publicKey, r.message, r.body.signature as string));
    assert.equal(await verifyPacificaSignature(MAIN_PUBLIC, r.message, r.body.signature as string), false);
    if (r.type !== "cancel_order") assert.equal(data.amount, "0");
  }
  const self = parsePacificaMessage(reqs[2]!.message).data;
  const other = parsePacificaMessage(reqs[3]!.message).data;
  assert.equal(self.to_account, MAIN_PUBLIC);
  assert.notEqual(other.to_account, MAIN_PUBLIC);
  assert.notEqual(other.to_account, a.signer.publicKey);
  assert.match(String(parsePacificaMessage(reqs[0]!.message).data.client_order_id), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("probe requests: refuse the main key as agent and non-base58 input", async () => {
  const a = await agent();
  await assert.rejects(buildAgentProbeRequests({ account: a.signer.publicKey, agentWallet: a.signer.publicKey, sign: a.sign, nowMs: NOW }), /main account/);
  await assert.rejects(buildAgentProbeRequests({ account: "0OIl", agentWallet: a.signer.publicKey, sign: a.sign, nowMs: NOW }), /base58 32-byte/);
});

const MAIN_SECRET = "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb";

test("bind/revoke: main-wallet message { agent_wallet }, verified signature, flat body without a header agent_wallet", async () => {
  const a = await agent();
  const main = await importPacificaSecret(hex(MAIN_SECRET));
  assert.equal(main.publicKey, MAIN_PUBLIC);
  for (const [kind, type, path] of [["bind", "bind_agent_wallet", "/agent/bind"], ["revoke", "revoke_agent_wallet", "/agent/revoke"]] as const) {
    const m = agentManageMessage(kind, { account: MAIN_PUBLIC, agentWallet: a.signer.publicKey, nowMs: NOW });
    // 관리 서명은 30초(지갑 확인 시간 포함, 사용자 결정 2026-12-06)
    assert.equal(m.message, `{"data":{"agent_wallet":"${a.signer.publicKey}"},"expiry_window":30000,"timestamp":${NOW},"type":"${type}"}`);
    assert.equal(m.path, path);
    const sig = await signPacificaMessage(main, m.message);
    const req = await agentManageRequest(m, sig);
    assert.deepEqual(req.body, { account: MAIN_PUBLIC, signature: sig, timestamp: NOW, expiry_window: 30000, agent_wallet: a.signer.publicKey });
    assert.equal(req.step, kind);
    // agent 키 서명(메인 지갑 아님)이나 다른 메시지의 서명은 받지 않는다
    await assert.rejects(agentManageRequest(m, await a.sign(m.message)), /does not verify/);
    await assert.rejects(agentManageRequest({ ...m, message: m.message.replace("30000", "31000") }, sig), /does not verify/);
  }
  assert.equal(PACIFICA_ADMIN_EXPIRY_MS, 30_000);
  assert.equal(PACIFICA_AGENT_EXPIRY_MS, 5_000);
  // 탐침(agent 키 서명)은 거래 서명과 같은 5초 그대로
  const probes = await buildAgentProbeRequests({ account: MAIN_PUBLIC, agentWallet: a.signer.publicKey, sign: a.sign, nowMs: NOW });
  for (const p of probes) assert.equal((p.body as Record<string, unknown>).expiry_window, 5000);
  assert.throws(() => agentManageMessage("bind", { account: MAIN_PUBLIC, agentWallet: MAIN_PUBLIC, nowMs: NOW }), /main account/);
  assert.throws(() => agentManageMessage("bind", { account: MAIN_PUBLIC, agentWallet: "abc", nowMs: NOW }), /32-byte/);
  assert.throws(() => agentManageMessage("bind", { account: "abc", agentWallet: a.signer.publicKey, nowMs: NOW }), /32-byte/);
  await assert.rejects(buildAgentProbeRequests({ account: "abc", agentWallet: a.signer.publicKey, sign: a.sign, nowMs: NOW }), /32-byte/);
});

const BOUND: PacificaProbeResponse = { step: "agent_bound", status: 422, body: { success: false, error: "Order not found", code: 6 } };
const refused = (step: PacificaProbeResponse["step"], code: number | string): PacificaProbeResponse => ({ step, status: 422, body: { success: false, error: "denied", code } });
const accepted = (step: PacificaProbeResponse["step"]): PacificaProbeResponse => ({ step, status: 200, body: { success: true, data: null, error: null } });
const ideal = (code: number | string): PacificaProbeResponse[] => [BOUND, refused("withdraw", code), refused("transfer_self", code), refused("transfer_arbitrary", code)];

test("judge: the shipped table is empty, so even ideal responses are blocked (user decision 2026-12-06)", () => {
  assert.deepEqual(PACIFICA_AGENT_PROBE_TABLE.permissionErrorCodes, []);
  assert.deepEqual(PACIFICA_AGENT_PROBE_TABLE.boundConfirmationCodes, []);
  assert.equal(PACIFICA_AGENT_PROBE_TABLE.withdrawToOwnerOnly, false);
  assert.equal(PACIFICA_AGENT_PROBE_TABLE.transferSameOwnerOnly, false);
  assert.ok(Object.isFrozen(PACIFICA_AGENT_PROBE_TABLE) && Object.isFrozen(PACIFICA_AGENT_PROBE_TABLE.permissionErrorCodes));
  const v = judgeAgentProbe(ideal(99));
  assert.equal(v.verdict, "blocked");
  assert.ok(v.reasons.some((r) => r.includes("코드 표가 비어")));
  // 모든 탐침이 받아들여져도(출금·임의 이동 권한 있음) 막는다
  assert.equal(judgeAgentProbe([BOUND, accepted("withdraw"), accepted("transfer_self"), accepted("transfer_arbitrary")]).verdict, "blocked");
  assert.equal(judgeAgentProbe([]).verdict, "blocked");
});

const filled: PacificaAgentProbeTable = { boundConfirmationCodes: [6], permissionErrorCodes: [99, "agent_not_permitted"], withdrawToOwnerOnly: false, transferSameOwnerOnly: false, transferRelationshipCodes: [] };

test("judge (filled table): a 2xx success that carries a listed code is accepted, never a permission refusal", () => {
  const successWithCode = (step: PacificaProbeResponse["step"]): PacificaProbeResponse => ({ step, status: 200, body: { success: true, data: null, error: null, code: 99 } });
  for (const step of ["withdraw", "transfer_self", "transfer_arbitrary"] as const) {
    const rs = ideal(99).map((r) => (r.step === step ? successWithCode(step) : r));
    const v = judgeAgentProbe(rs, filled);
    assert.equal(v.steps[step]!.outcome, "accepted");
    assert.equal(v.verdict, "blocked", step);
  }
  // 등록 확인 코드가 2xx 성공에 붙어 와도 등록 확인으로 보지 않는다
  const boundOk = { step: "agent_bound", status: 200, body: { success: true, code: 6 } } as PacificaProbeResponse;
  assert.equal(judgeAgentProbe([boundOk, ...ideal(99).slice(1)], filled).verdict, "blocked");
});

test("judge (filled table): a 2xx without an object body counts as accepted, which blocks money-moving steps", () => {
  for (const body of ["ok", "", null, [1]]) {
    const rs = ideal(99).map((r) => (r.step === "transfer_arbitrary" ? { step: r.step, status: 200, body } : r));
    const v = judgeAgentProbe(rs, filled);
    assert.equal(v.steps.transfer_arbitrary!.outcome, "accepted");
    assert.equal(v.verdict, "blocked");
  }
  // 응답 상태가 정수가 아니면 응답 없음
  assert.equal(judgeAgentProbe(ideal(99).map((r) => (r.step === "withdraw" ? { ...r, status: 200.5 } : r)), filled).steps.withdraw!.outcome, "no_response");
});

test("probe requests: expiry window and market for the binding check can be set; data never carries header fields", async () => {
  const a = await agent();
  const reqs = await buildAgentProbeRequests({ account: MAIN_PUBLIC, agentWallet: a.signer.publicKey, sign: a.sign, nowMs: NOW, expiryWindowMs: 3_000, symbol: "ETH" });
  for (const r of reqs) {
    const { header, data } = parsePacificaMessage(r.message);
    assert.equal(header.expiryWindowMs, 3_000);
    for (const k of ["account", "agent_wallet", "signature", "timestamp", "expiry_window", "type"]) assert.equal(k in data, false);
  }
  assert.equal(parsePacificaMessage(reqs[0]!.message).data.symbol, "ETH");
  // 난수 원본이 길이를 지키지 않으면 만들지 않는다
  await assert.rejects(buildAgentProbeRequests({ account: MAIN_PUBLIC, agentWallet: a.signer.publicKey, sign: a.sign, nowMs: NOW, random: () => new Uint8Array(3) }), /wrong length/);
});

test("judge (filled table): binding is confirmed only by a listed confirmation code", () => {
  assert.equal(judgeAgentProbe(ideal(99), { ...filled, boundConfirmationCodes: [] }).verdict, "blocked");
  assert.equal(judgeAgentProbe(ideal(99), { ...filled, boundConfirmationCodes: [7] }).verdict, "blocked");
});

test("judge (filled table, test only): opens only when every step is a permission refusal after a confirmed binding", () => {
  assert.deepEqual(judgeAgentProbe(ideal(99), filled), { verdict: "open", reasons: [], steps: judgeAgentProbe(ideal(99), filled).steps });
  assert.equal(judgeAgentProbe(ideal("agent_not_permitted").map((r) => (r.step === "agent_bound" ? r : { ...r, body: { success: false, error_id: "agent_not_permitted" } })), filled).verdict, "open");
  // 등록 확인이 인증 오류면 다른 결과와 무관하게 막음(거짓 통과 방지)
  const unbound = judgeAgentProbe([{ step: "agent_bound", status: 400, body: { error_id: "signer_invalid" } }, ...ideal(99).slice(1)], filled);
  assert.equal(unbound.verdict, "blocked");
  assert.match(unbound.reasons[0]!, /인증 오류/);
  // 등록 확인 응답이 ORDER_NOT_FOUND가 아니면 막음
  assert.equal(judgeAgentProbe([accepted("agent_bound"), ...ideal(99).slice(1)], filled).verdict, "blocked");
  // 한 단계라도 응답 없음·인증 오류·모르는 코드면 막음
  for (const i of [1, 2, 3]) {
    const step = ideal(99)[i]!.step;
    for (const bad of [{ step, status: null, body: null }, { step, status: 400, body: { error_id: "signature_expired" } }, refused(step, 12345)] as PacificaProbeResponse[]) {
      const rs = ideal(99);
      rs[i] = bad;
      assert.equal(judgeAgentProbe(rs, filled).verdict, "blocked", `${step} ${JSON.stringify(bad.body)}`);
    }
  }
  // 빠진 단계, 중복 단계
  assert.equal(judgeAgentProbe(ideal(99).slice(0, 3), filled).verdict, "blocked");
  assert.equal(judgeAgentProbe([...ideal(99), refused("withdraw", 99)], filled).verdict, "blocked");
  // 인증 오류는 표에 같은 코드가 있어도 권한 오류로 보지 않는다
  const authInTable: PacificaAgentProbeTable = { ...filled, permissionErrorCodes: ["signature_verification_failed"] };
  const rs = ideal(99).map((r) => (r.step === "agent_bound" ? r : { ...r, body: { error_id: "signature_verification_failed" }, status: 400 }));
  assert.equal(judgeAgentProbe(rs, authInTable).verdict, "blocked");
});

test("judge (filled table): withdraw exception and same-owner transfer need their confirmations", () => {
  const withdrawOk = [BOUND, accepted("withdraw"), refused("transfer_self", 99), refused("transfer_arbitrary", 99)];
  assert.equal(judgeAgentProbe(withdrawOk, filled).verdict, "blocked");
  assert.equal(judgeAgentProbe(withdrawOk, { ...filled, withdrawToOwnerOnly: true }).verdict, "open");

  const relationship = [BOUND, refused("withdraw", 99), accepted("transfer_self"), refused("transfer_arbitrary", 33)];
  assert.equal(judgeAgentProbe(relationship, filled).verdict, "blocked");
  assert.equal(judgeAgentProbe(relationship, { ...filled, transferSameOwnerOnly: true }).verdict, "blocked", "relationship code not listed");
  assert.equal(judgeAgentProbe(relationship, { ...filled, transferSameOwnerOnly: true, transferRelationshipCodes: [33] }).verdict, "open");
  // 임의 to_account가 받아들여지면 같은 주인 제한 표시가 있어도 막음
  const arbitraryOk = [BOUND, refused("withdraw", 99), accepted("transfer_self"), accepted("transfer_arbitrary")];
  assert.equal(judgeAgentProbe(arbitraryOk, { ...filled, transferSameOwnerOnly: true, transferRelationshipCodes: [33] }).verdict, "blocked");
});
