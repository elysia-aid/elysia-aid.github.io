import { test } from "node:test";
import assert from "node:assert/strict";
import { sha256 } from "@noble/hashes/sha256";
import {
  ATTESTATION_MAX_SKEW_MS,
  AWS_NITRO_ROOT_G1_SHA256,
  DerError,
  KNOWN_NON_REAL_PCR0,
  awsNitroRootG1,
  bytesToHex,
  derOne,
  enclaveAttestUserData,
  hexToBytes,
  parseEnclaveAllowlist,
  parseX509,
  verifyCertChain,
  verifyEnclaveAttestation,
  verifyNitroDocument,
  X509Error,
} from "../src/enclave/index.js";
import { makeAttestationDoc, makeTestChain, makeTestEnclaveBoot, type TestChain, type TestEnclaveBoot } from "./nitro-test-ca.js";

/**
 * 금고 증명 검증(이슈 #156, 자동 실행 E4). 가짜 루트로 만든 사슬로 관문 전체를 시험한다(trustRoot는 시험에서만 넘긴다).
 * 실제 AWS 루트·실제 NSM 문서 시험은 packages/enclave/test/real-attestation.test.ts(사설 패키지, 실제 고정본)에 있다.
 */

const NOW = Date.UTC(2026, 11, 8, 5, 0, 0);
const NONCE = hexToBytes("5a".repeat(32));

interface Rig {
  chain: TestChain;
  e: TestEnclaveBoot;
}

async function rig(o: Parameters<typeof makeTestChain>[1] = {}): Promise<Rig> {
  return { chain: await makeTestChain(NOW, o), e: await makeTestEnclaveBoot() };
}

async function doc(r: Rig, o: Partial<Parameters<typeof makeAttestationDoc>[0]> = {}): Promise<Uint8Array> {
  return makeAttestationDoc({ chain: r.chain, timestampMs: NOW - 2000, publicKey: r.e.sealSec1, userData: r.e.userData, nonce: NONCE, ...o });
}

async function verify(r: Rig, document: Uint8Array, o: { nowMs?: number; nonce?: Uint8Array; boot?: unknown; attestBootId?: string; trustRoot?: Uint8Array | null } = {}) {
  return verifyEnclaveAttestation(
    { document, boot: o.boot ?? r.e.boot, attestBootId: o.attestBootId ?? r.e.boot.boot_id, nonce: o.nonce ?? NONCE },
    { nowMs: o.nowMs ?? NOW, ...(o.trustRoot === null ? {} : { trustRoot: o.trustRoot ?? r.chain.root }) },
  );
}

const code = (res: { ok: true } | { ok: false; code: string }) => (res.ok ? "ok" : res.code);

test("AWS Nitro root G1 is pinned: SHA-256 fingerprint matches the AWS-published value and the certificate parses as a P-384 CA", () => {
  const root = awsNitroRootG1();
  assert.equal(bytesToHex(sha256(root)), AWS_NITRO_ROOT_G1_SHA256);
  assert.equal(AWS_NITRO_ROOT_G1_SHA256, "641a0321a3e244efe456463195d606317ed7cdcc3c1756e09893f3c68f79bb5b");
  const c = parseX509(root);
  assert.equal(c.isCa, true);
  assert.equal(new Date(c.notBeforeMs).toISOString(), "2019-10-28T13:28:05.000Z");
  assert.equal(new Date(c.notAfterMs).toISOString(), "2049-10-28T14:28:05.000Z");
  assert.ok(new TextDecoder().decode(c.subject).includes("aws.nitro-enclaves"));
  // 호출마다 새 사본(바꿔도 고정값에 영향 없음)
  awsNitroRootG1().fill(0);
  assert.equal(bytesToHex(sha256(awsNitroRootG1())), AWS_NITRO_ROOT_G1_SHA256);
});

test("DER reader is strict: indefinite or non-minimal lengths, trailing bytes and high tags are refused", () => {
  assert.throws(() => derOne(hexToBytes("3080")), DerError); // 무한 길이
  assert.throws(() => derOne(hexToBytes("30810100")), DerError); // 1바이트로 쓸 수 있는 길이를 2바이트로
  assert.throws(() => derOne(hexToBytes("3000" + "00")), DerError); // 뒤에 남는 바이트
  assert.throws(() => derOne(hexToBytes("1f0100")), DerError); // 여러 바이트 태그
  assert.throws(() => derOne(hexToBytes("3005")), DerError); // 잘림
  assert.throws(() => parseX509(hexToBytes("3000")), X509Error);
});

test("verifyEnclaveAttestation: a correctly signed document bound to the boot keys passes and returns the bound boot info", async () => {
  const r = await rig();
  const res = await verify(r, await doc(r));
  assert.ok(res.ok, JSON.stringify(res));
  assert.deepEqual(res.value.boot, r.e.boot);
  assert.deepEqual(res.value.pcrs, { pcr0: "a1".repeat(48), pcr1: "b2".repeat(48), pcr2: "c3".repeat(48) });
  assert.equal(res.value.timestampMs, NOW - 2000);
});

test("verifyEnclaveAttestation: one flipped byte in the COSE signature or payload is refused", async () => {
  const r = await rig();
  const good = await doc(r);
  const flip = (b: Uint8Array, i: number) => {
    const out = b.slice();
    out[i] = out[i]! ^ 0x01;
    return out;
  };
  const sigFlip = flip(good, good.length - 1);
  assert.equal(code(await verify(r, sigFlip)), "signature_invalid");
  // payload 안(module_id 글자)의 한 바이트: 사슬은 그대로라 서명에서 걸린다
  const at = bytesToHex(good).indexOf(bytesToHex(new TextEncoder().encode("i-0123456789"))) / 2;
  assert.ok(at > 0);
  assert.equal(code(await verify(r, flip(good, at + 3))), "signature_invalid");
  // 다른 키(사슬에 없는 키)로 서명한 문서
  const other = await makeTestChain(NOW);
  assert.equal(code(await verify(r, await doc(r, { signer: other.leaf.privateKey }))), "signature_invalid");
});

test("verifyEnclaveAttestation: a broken chain, another root and the default AWS root (for a test chain) are refused", async () => {
  const r = await rig();
  // 중간 인증서를 뺀 사슬: 리프 발급자가 루트 주체가 아니다
  assert.equal(code(await verify(r, await doc(r, { cabundle: [r.chain.root] }))), "chain_broken");
  // 다른 루트 아래의 사슬을 섞음(이름은 같고 키가 다르다)
  const other = await makeTestChain(NOW);
  assert.equal(code(await verify(r, await doc(r, { cabundle: [r.chain.root, other.cabundle[1]!] }))), "chain_broken");
  // 다른 루트로 시작하는 사슬
  assert.equal(code(await verify(r, await doc(r, { cabundle: other.cabundle }))), "root_mismatch");
  // 금고 기본값(고정 AWS 루트)으로는 시험 사슬이 통과하지 않는다
  assert.equal(code(await verify(r, await doc(r), { trustRoot: null })), "root_mismatch");
});

test("verifyEnclaveAttestation: expired or not-yet-valid certificates are refused", async () => {
  const expired = await rig({ leafNotAfterMs: NOW - 1000 });
  assert.equal(code(await verify(expired, await doc(expired))), "cert_expired");
  const r = await rig();
  // 검사 시각이 사슬보다 앞(리프 notBefore 전)이면 시각 범위보다 인증서에서 먼저 걸린다
  assert.equal(code(await verify(r, await doc(r), { nowMs: NOW - 4 * 3_600_000 })), "cert_expired");
});

test("verifyEnclaveAttestation: CA constraints (intermediate not a CA, no keyCertSign, path length, CA leaf, unknown critical extension)", async () => {
  assert.equal(code(await (async () => { const r = await rig({ interCa: false }); return verify(r, await doc(r)); })()), "chain_constraint");
  assert.equal(code(await (async () => { const r = await rig({ interKeyUsage: { byte: 0x80, unused: 7 } }); return verify(r, await doc(r)); })()), "chain_constraint");
  assert.equal(code(await (async () => { const r = await rig({ rootPathLen: 0 }); return verify(r, await doc(r)); })()), "chain_constraint");
  assert.equal(code(await (async () => { const r = await rig({ leafCa: true }); return verify(r, await doc(r)); })()), "chain_constraint");
  assert.equal(code(await (async () => { const r = await rig({ leafUnknownCritical: true }); return verify(r, await doc(r)); })()), "cert_invalid");
});

test("verifyEnclaveAttestation: nonce, timestamp window, public key and user_data must match", async () => {
  const r = await rig();
  // 금고가 이번에 만든 nonce가 아님
  assert.equal(code(await verify(r, await doc(r), { nonce: hexToBytes("5b".repeat(32)) })), "nonce_mismatch");
  assert.equal(code(await verify(r, await doc(r, { nonce: null }))), "nonce_mismatch");
  assert.equal(code(await verify(r, await doc(r), { nonce: hexToBytes("5a".repeat(8)) })), "nonce_mismatch");
  // 타임스탬프: 금고 시각 ±5분 경계
  assert.equal(code(await verify(r, await doc(r, { timestampMs: NOW - ATTESTATION_MAX_SKEW_MS }))), "ok");
  assert.equal(code(await verify(r, await doc(r, { timestampMs: NOW - ATTESTATION_MAX_SKEW_MS - 1 }))), "timestamp_out_of_range");
  assert.equal(code(await verify(r, await doc(r, { timestampMs: NOW + ATTESTATION_MAX_SKEW_MS + 1 }))), "timestamp_out_of_range");
  // public_key: 다른 부팅 키
  const other = await makeTestEnclaveBoot();
  assert.equal(code(await verify(r, await doc(r, { publicKey: other.sealSec1 }))), "public_key_mismatch");
  assert.equal(code(await verify(r, await doc(r, { publicKey: null }))), "public_key_mismatch");
  // user_data: 호스트가 고른 값, 비어 있음, 다른 부팅의 묶음
  assert.equal(code(await verify(r, await doc(r, { userData: hexToBytes("cafe") }))), "user_data_mismatch");
  assert.equal(code(await verify(r, await doc(r, { userData: null }))), "user_data_mismatch");
  assert.equal(code(await verify(r, await doc(r, { userData: other.userData }))), "user_data_mismatch");
});

test("verifyEnclaveAttestation: the sign key is bound — a boot_info with a swapped sign key or another boot id is refused", async () => {
  const r = await rig();
  const d = await doc(r);
  const other = await makeTestEnclaveBoot();
  // 탈취된 호스트가 서명 공개키만 자기 것으로 바꾼 boot_info
  assert.equal(code(await verify(r, d, { boot: { ...r.e.boot, sign_public_key: other.boot.sign_public_key } })), "user_data_mismatch");
  // 부팅 ID를 바꾸면 attest 응답의 boot_id와 다르거나, 맞춰도 묶음 해시가 다르다
  assert.equal(code(await verify(r, d, { attestBootId: other.boot.boot_id })), "boot_mismatch");
  assert.equal(code(await verify(r, d, { boot: { ...r.e.boot, boot_id: other.boot.boot_id }, attestBootId: other.boot.boot_id })), "user_data_mismatch");
  // boot_info 모양 오류(개인키 필드)
  assert.equal(code(await verify(r, d, { boot: { ...r.e.boot, seal_public_key: { ...r.e.boot.seal_public_key, d: "A".repeat(43) } } })), "boot_mismatch");
});

test("verifyNitroDocument: malformed bytes are refused as malformed (not thrown)", async () => {
  const res = await verifyNitroDocument(hexToBytes("8301020304"), { nowMs: NOW });
  assert.equal(code(res), "malformed");
  const res2 = await verifyNitroDocument(new Uint8Array(0), { nowMs: NOW });
  assert.equal(code(res2), "malformed");
});

test("verifyCertChain: chain length bounds", async () => {
  const r = await rig();
  assert.equal(code(await verifyCertChain([r.chain.root], r.chain.root, NOW)), "cert_invalid");
  assert.equal(code(await verifyCertChain(Array(9).fill(r.chain.root), r.chain.root, NOW)), "cert_invalid");
});

test("enclaveAttestUserData: 32 bytes, fixed-length fields, changes with each key and the boot id", async () => {
  const { boot } = await makeTestEnclaveBoot();
  const base = bytesToHex(enclaveAttestUserData(boot));
  assert.equal(base.length, 64);
  assert.equal(bytesToHex(enclaveAttestUserData({ ...boot })), base);
  assert.notEqual(bytesToHex(enclaveAttestUserData({ ...boot, boot_id: "0".repeat(32) })), base);
  assert.notEqual(bytesToHex(enclaveAttestUserData({ ...boot, seal_public_key: boot.sign_public_key, sign_public_key: boot.seal_public_key })), base);
  assert.throws(() => enclaveAttestUserData({ ...boot, boot_id: "00" }));
});

test("allowlist (E3 review 1): measured non-real build PCR0 values are refused by the list format even when marked real", () => {
  const entry = (pcr0: string) => ({
    commit: "a".repeat(40),
    build: "real",
    pcr0,
    pcr1: "b".repeat(96),
    pcr2: "c".repeat(96),
    source_tar_sha256: "d".repeat(64),
    added_at: "2026-12-08T00:00:00Z",
    reason: "test",
  });
  const list = (pcr0: string) => ({ format: "elysia-aid.enclave-allowlist", version: 1, entries: [entry(pcr0)], changes: [{ version: 1, date: "2026-12-08T00:00:00Z", summary: "x" }] });
  assert.ok(KNOWN_NON_REAL_PCR0.length >= 3);
  // #172 실측: E4 test 빌드(커밋 4487dea, 공개 라벨 테스트 오라클)의 PCR0
  assert.ok(KNOWN_NON_REAL_PCR0.some((k) => k.pcr0 === "d2854fd2893c3f1ed06cbc889ed056338837055160796e67f9211e48c4633b1845ee3591d4e2e0ff431e2bd78506f487"));
  // #164 실측: test 빌드(커밋 91729c1, 공개 라벨 테스트 오라클, 가상 거래소만)의 PCR0
  assert.ok(KNOWN_NON_REAL_PCR0.some((k) => k.pcr0 === "30f176963559e325756af945eb4321407a708fc7530441355807358104426723e15d046f4f0a8f420b5542bf55391d02"));
  for (const k of KNOWN_NON_REAL_PCR0) assert.throws(() => parseEnclaveAllowlist(list(k.pcr0)), k.note);
  assert.equal(parseEnclaveAllowlist(list("e".repeat(96))).entries.length, 1);
});
