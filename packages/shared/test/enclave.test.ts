import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AttestationFormatError,
  CborError,
  ENCLAVE_MAX_REQUEST_BYTES,
  EnclaveAttestRequest,
  EnclaveRevokeAck,
  EnclaveRevokeRequest,
  REVOKE_ACK_FORMAT,
  revokeMacMessage,
  EnclaveBootInfo,
  EnclaveMeasurement,
  EnclaveRequest,
  EnclaveResponse,
  FrameDecoder,
  FrameError,
  attestationProblems,
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64,
  bytesToHex,
  decodeCbor,
  encodeCbor,
  encodeFrame,
  hexToBytes,
  isDebugAttestation,
  parseNitroAttestation,
  pcrHex,
  sealKeySec1,
  type CborInput,
} from "../src/enclave/index.js";
import * as shared from "../src/index.js";

const hex = (n: number, byte: number) => bytesToHex(new Uint8Array(n).fill(byte));

/** 시험용 증명 문서(서명은 가짜 바이트). 형식만 NSM 문서와 같다 */
function fakeDoc(o: { pcrs?: Map<number, Uint8Array>; publicKey?: Uint8Array | null; nonce?: Uint8Array | null; userData?: Uint8Array | null; alg?: number; extra?: [string, CborInput] } = {}): Uint8Array {
  const pcrs = o.pcrs ?? new Map([0, 1, 2, 3, 4, 8].map((i) => [i, new Uint8Array(48).fill(i + 1)] as [number, Uint8Array]));
  const fields: [string, CborInput][] = [
    ["module_id", "i-0123456789abcdef0-enc0123456789abcd"],
    ["digest", "SHA384"],
    ["timestamp", 1_765_000_000_000],
    ["pcrs", pcrs],
    ["certificate", new Uint8Array(300).fill(7)],
    ["cabundle", [new Uint8Array(400).fill(8), new Uint8Array(500).fill(9)]],
    ["public_key", o.publicKey === undefined ? new Uint8Array(65).fill(4) : o.publicKey],
    ["user_data", o.userData === undefined ? null : o.userData],
    ["nonce", o.nonce === undefined ? new Uint8Array(32).fill(5) : o.nonce],
  ];
  if (o.extra) fields.push(o.extra);
  const payload = encodeCbor(new Map(fields));
  return encodeCbor([encodeCbor(new Map([[1, o.alg ?? -35]])), new Map(), payload, new Uint8Array(96).fill(6)]);
}

test("enclave exports stay out of the main shared index (subpath @elysia-aid/shared/enclave only)", () => {
  assert.equal("parseNitroAttestation" in shared, false);
  assert.equal("EnclaveRequest" in shared, false);
});

test("cbor: round trip of the shapes NSM uses", () => {
  const v = new Map<string | number, CborInput>([
    ["Attestation", new Map<string | number, CborInput>([["user_data", null], ["nonce", new Uint8Array([1, 2, 3])], ["public_key", new Uint8Array(65).fill(4)]])],
    [1, -35],
    ["big", 2 ** 40 + 5],
    ["list", [0, 23, 24, 255, 256, 65535, 65536, 2 ** 32, -1, -24, -25, true, false, "한글"]],
  ]);
  const back = decodeCbor(encodeCbor(v));
  assert.deepEqual(back, v);
});

test("cbor: known encodings (RFC 8949 appendix A)", () => {
  assert.equal(bytesToHex(encodeCbor(0)), "00");
  assert.equal(bytesToHex(encodeCbor(24)), "1818");
  assert.equal(bytesToHex(encodeCbor(1000)), "1903e8");
  assert.equal(bytesToHex(encodeCbor(1000000)), "1a000f4240");
  assert.equal(bytesToHex(encodeCbor(1000000000000)), "1b000000e8d4a51000");
  assert.equal(bytesToHex(encodeCbor(-1000)), "3903e7");
  assert.equal(bytesToHex(encodeCbor("IETF")), "6449455446");
  assert.equal(bytesToHex(encodeCbor(new Uint8Array([1, 2, 3, 4]))), "4401020304");
  assert.equal(bytesToHex(encodeCbor([1, [2, 3]])), "8201820203");
  assert.equal(bytesToHex(encodeCbor({ a: 1 })), "a1616101");
  assert.equal(bytesToHex(encodeCbor(null)), "f6");
  // 태그 18(COSE_Sign1)은 값과 함께 읽는다
  assert.deepEqual(decodeCbor(hexToBytes("d28100")), { tag: 18, value: [0] });
});

test("cbor: indefinite-length arrays and maps (real NSM payloads use them)", () => {
  // RFC 8949 부록 A: [_ 1, [2, 3], [_ 4, 5]], {_ "a": 1, "b": [_ 2, 3]}
  assert.deepEqual(decodeCbor(hexToBytes("9f018202039f0405ffff")), [1, [2, 3], [4, 5]]);
  assert.deepEqual(decodeCbor(hexToBytes("bf61610161629f0203ffff")), new Map<string, unknown>([["a", 1], ["b", [2, 3]]]));
  assert.deepEqual(decodeCbor(hexToBytes("9fff")), []);
  const bad = [
    "9f01", // break 없음
    "bf6161ff", // 값 없는 키
    "bf616101616102ff", // 중복 키
    "ff", // 홀로 있는 break
    "81ff", // 정한 길이 배열 안의 break
    "9f".repeat(20) + "ff".repeat(20), // 너무 깊은 중첩
  ];
  for (const h of bad) assert.throws(() => decodeCbor(hexToBytes(h)), CborError, h);
});

test("cbor: refuses indefinite strings, floats, truncation, trailing bytes, duplicate keys and deep nesting", () => {
  const bad = [
    "5f42010243030405ff", // 무한 길이 바이트 문자열
    "7f6161ff", // 무한 길이 텍스트 문자열
    "fb3ff199999999999a", // float64
    "1903", // 잘림
    "0000", // 뒤에 남는 바이트
    "a2616101616102", // 중복 키
    "9a00010000", // 배열 길이가 남은 바이트보다 큼
    "62c328", // 잘못된 UTF-8
    "a1f600", // null 맵 키
    "1bffffffffffffffff", // 2^53 이상 정수
    "81".repeat(20) + "00", // 너무 깊은 중첩
  ];
  for (const h of bad) assert.throws(() => decodeCbor(hexToBytes(h)), CborError, h);
  assert.throws(() => encodeCbor(1.5), CborError);
  assert.throws(() => encodeCbor(2 ** 53), CborError);
});

test("bytes: hex and base64 are strict and canonical", () => {
  const b = Uint8Array.from([0, 1, 2, 250, 251, 252, 253, 254, 255]);
  assert.equal(bytesToBase64(b), "AAEC+vv8/f7/");
  assert.deepEqual(base64ToBytes(bytesToBase64(b)), b);
  for (const n of [0, 1, 2, 3, 4, 5]) assert.deepEqual(base64ToBytes(bytesToBase64(b.slice(0, n))), b.slice(0, n));
  assert.throws(() => base64ToBytes("AB"), Error); // 패딩 없음
  assert.throws(() => base64ToBytes("AB=="), Error); // 남는 비트가 0이 아님
  assert.deepEqual(base64UrlToBytes("-_8"), Uint8Array.from([0xfb, 0xff]));
  assert.throws(() => hexToBytes("ABCD"), Error);
  assert.throws(() => hexToBytes("abc"), Error);
});

test("frame: length-prefixed frames across chunk boundaries, limits enforced", () => {
  const a = encodeFrame(new TextEncoder().encode('{"a":1}'), 100);
  const b = encodeFrame(new TextEncoder().encode('{"b":2}'), 100);
  const all = new Uint8Array([...a, ...b]);
  const d = new FrameDecoder(100);
  const got: string[] = [];
  for (const byte of all) for (const f of d.push(Uint8Array.of(byte))) got.push(new TextDecoder().decode(f));
  assert.deepEqual(got, ['{"a":1}', '{"b":2}']);
  assert.equal(d.pending, 0);
  assert.throws(() => new FrameDecoder(10).push(Uint8Array.of(0, 0, 0, 11)), FrameError);
  assert.throws(() => new FrameDecoder(10).push(Uint8Array.of(0, 0, 0, 0)), FrameError);
  assert.throws(() => encodeFrame(new Uint8Array(11), 10), FrameError);
  assert.throws(() => encodeFrame(new Uint8Array(0), 10), FrameError);
});

test("wire: request schemas accept only E1 requests with bounded fields", () => {
  assert.equal(EnclaveRequest.parse({ v: 1, id: "a", type: "ping" }).type, "ping");
  assert.equal(EnclaveRequest.parse({ v: 1, id: "a", type: "boot_info" }).type, "boot_info");
  assert.ok(EnclaveAttestRequest.safeParse({ v: 1, id: "a", type: "attest", nonce: hex(16, 1) }).success);
  assert.ok(EnclaveAttestRequest.safeParse({ v: 1, id: "a", type: "attest", nonce: hex(64, 1) }).success);
  const bad = [
    { v: 1, id: "a", type: "attest", nonce: hex(15, 1) }, // nonce 너무 짧음
    { v: 1, id: "a", type: "attest", nonce: hex(65, 1) }, // nonce 너무 김
    { v: 1, id: "a", type: "attest", nonce: hex(16, 1), user_data: hex(16, 1) }, // user_data는 enclave가 채운다(#156)
    { v: 1, id: "a", type: "attest", nonce: hex(16, 1), user_data: "" },
    { v: 1, id: "a", type: "attest", nonce: hex(16, 0xab).toUpperCase() },
    { v: 1, id: "a", type: "attest", nonce: hex(16, 1), public_key: hex(65, 4) }, // 공개키는 enclave가 정한다
    { v: 2, id: "a", type: "ping" },
    { v: 1, id: "a b", type: "ping" },
    { v: 1, id: "a", type: "sign_entry" },
    { v: 1, id: "a", type: "ping", extra: 1 },
  ];
  for (const b of bad) assert.equal(EnclaveRequest.safeParse(b).success, false, JSON.stringify(b).slice(0, 80));
});

test("wire: boot info refuses private key material and response union covers errors", () => {
  const jwk = { kty: "EC", crv: "P-256", x: "A".repeat(43), y: "B".repeat(43) };
  const boot = { format: "elysia-aid.enclave-boot", version: 1, boot_id: "0".repeat(32), signing: "disabled", seal_public_key: jwk, sign_public_key: jwk };
  assert.ok(EnclaveBootInfo.safeParse(boot).success);
  assert.equal(EnclaveBootInfo.safeParse({ ...boot, seal_public_key: { ...jwk, d: "C".repeat(43) } }).success, false);
  // E2(이슈 #154): signing은 disabled(E1 기록)·enabled. mode는 test, 그리고 real 빌드(docs/cex-live-contract.md)의 real
  assert.ok(EnclaveBootInfo.safeParse({ ...boot, signing: "enabled", mode: "test" }).success);
  // real 빌드(실제 CEX 다리, docs/cex-live-contract.md)도 모드를 알린다. 그 밖의 값은 받지 않는다
  assert.ok(EnclaveBootInfo.safeParse({ ...boot, signing: "enabled", mode: "real" }).success);
  assert.equal(EnclaveBootInfo.safeParse({ ...boot, signing: "enabled", mode: "production" }).success, false);
  assert.equal(EnclaveBootInfo.safeParse({ ...boot, signing: "on" }).success, false);
  assert.ok(EnclaveResponse.safeParse({ v: 1, id: null, ok: false, code: "bad_json", detail: "x" }).success);
  assert.equal(EnclaveResponse.safeParse({ v: 1, id: "a", ok: false, code: "whatever", detail: "x" }).success, false);
  // 규칙 거부: rule·reasons, 규칙 결과: result
  assert.ok(EnclaveResponse.safeParse({ v: 1, id: "a", ok: false, code: "refused", rule: "no_mandate", detail: "x" }).success);
  assert.ok(EnclaveResponse.safeParse({ v: 1, id: "a", ok: false, code: "refused", rule: "mandate_rejected", detail: "x", reasons: [{ code: "over_leverage", detail: "5 > 3" }] }).success);
  assert.equal(EnclaveResponse.safeParse({ v: 1, id: "a", ok: false, code: "refused", rule: "Bad Code", detail: "x" }).success, false);
  assert.ok(EnclaveResponse.safeParse({ v: 1, id: "a", ok: true, type: "sign", result: { messages: [], receipt: null } }).success);
  assert.equal(EnclaveResponse.safeParse({ v: 1, id: "a", ok: true, type: "withdraw", result: {} }).success, false);
});

test("wire (E2): open/sign/receipt/revoke requests; values inside are checked by the enclave rules", () => {
  assert.ok(EnclaveRequest.safeParse({ v: 1, id: "a", type: "open", sealed: {}, oracle: {} }).success);
  assert.ok(EnclaveRequest.safeParse({ v: 1, id: "a", type: "sign", request: { endpoint: "order.entry" } }).success);
  assert.ok(EnclaveRequest.safeParse({ v: 1, id: "a", type: "receipt", run_id: "run_x" }).success);
  assert.ok(EnclaveRequest.safeParse({ v: 1, id: "a", type: "revoke", revoke: {} }).success);
  assert.equal(EnclaveRequest.safeParse({ v: 1, id: "a", type: "sign", request: {}, payload: "x" }).success, false);
  assert.equal(EnclaveRequest.safeParse({ v: 1, id: "a", type: "receipt", run_id: "" }).success, false);
  assert.equal(ENCLAVE_MAX_REQUEST_BYTES, 1024 * 1024);
});

test("revoke format (#154): MAC input is line-separated with a domain tag; run ids cannot carry a newline; ack body is strict", () => {
  assert.equal(revokeMacMessage("run_abc", 2, "00".repeat(32)), `elysia-aid.enclave-revoke v1\nrun_abc\n2\n${"00".repeat(32)}`);
  const req = { run_id: "run_0123456789abcdefTEST", serial: 1, nonce: "11".repeat(32), mac: "22".repeat(32) };
  assert.ok(EnclaveRevokeRequest.safeParse(req).success);
  // 위임장 serial과 같은 범위(안전한 정수까지)
  assert.ok(EnclaveRevokeRequest.safeParse({ ...req, serial: Number.MAX_SAFE_INTEGER }).success);
  assert.equal(EnclaveRevokeRequest.safeParse({ ...req, serial: Number.MAX_SAFE_INTEGER + 1 }).success, false);
  for (const bad of [{ ...req, run_id: "run_a\n2" }, { ...req, run_id: "run a" }, { ...req, serial: 0 }, { ...req, nonce: "11".repeat(16) }, { ...req, mac: "ZZ".repeat(32) }, { ...req, extra: 1 }]) {
    assert.equal(EnclaveRevokeRequest.safeParse(bad).success, false, JSON.stringify(bad).slice(0, 80));
  }
  const ack = {
    ack: { format: REVOKE_ACK_FORMAT, version: 1, boot_id: "0".repeat(32), run_id: req.run_id, serial: 1, nonce: req.nonce, revoked_at_s: 1796515200, receipt: { format: "elysia-aid.arb-usage-receipt", run_id: req.run_id, serial: 1, legs: [] } },
    signature: "33".repeat(64),
  };
  assert.ok(EnclaveRevokeAck.safeParse(ack).success);
  assert.equal(EnclaveRevokeAck.safeParse({ ...ack, ack: { ...ack.ack, revoke_secret: "44".repeat(32) } }).success, false);
  assert.equal(EnclaveRevokeAck.safeParse({ ...ack, ack: { ...ack.ack, receipt: { format: "other", run_id: req.run_id, serial: 1 } } }).success, false);
});

test("wire: sealKeySec1 builds the 65-byte uncompressed point from the JWK", () => {
  const x = new Uint8Array(32).fill(0xaa);
  const y = new Uint8Array(32).fill(0xbb);
  const b64u = (b: Uint8Array) => bytesToBase64(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const sec1 = sealKeySec1({ kty: "EC", crv: "P-256", x: b64u(x), y: b64u(y) });
  assert.equal(sec1.length, 65);
  assert.equal(sec1[0], 4);
  assert.deepEqual(sec1.slice(1, 33), x);
  assert.deepEqual(sec1.slice(33), y);
});

test("attestation: parses the COSE_Sign1 structure and fields (tagged or untagged)", () => {
  const doc = fakeDoc({ userData: Uint8Array.of(1, 2) });
  const att = parseNitroAttestation(doc);
  assert.equal(att.moduleId, "i-0123456789abcdef0-enc0123456789abcd");
  assert.equal(att.timestampMs, 1_765_000_000_000);
  assert.equal(pcrHex(att, 0), hex(48, 1));
  assert.equal(pcrHex(att, 8), hex(48, 9));
  assert.equal(pcrHex(att, 9), null);
  assert.deepEqual(att.userData, Uint8Array.of(1, 2));
  assert.equal(att.cabundle.length, 2);
  assert.equal(att.cose.signature.length, 96);
  assert.equal(isDebugAttestation(att), false);
  // 태그 18을 붙인 문서도 같다
  const tagged = new Uint8Array([0xd2, ...doc]);
  assert.equal(parseNitroAttestation(tagged).moduleId, att.moduleId);
});

test("attestation: malformed documents are refused", () => {
  assert.throws(() => parseNitroAttestation(fakeDoc({ alg: -7 })), AttestationFormatError);
  assert.throws(() => parseNitroAttestation(fakeDoc({ extra: ["surprise", 1] })), AttestationFormatError);
  assert.throws(() => parseNitroAttestation(fakeDoc({ pcrs: new Map([[0, new Uint8Array(47)]]) })), AttestationFormatError);
  assert.throws(() => parseNitroAttestation(fakeDoc({ pcrs: new Map([[32, new Uint8Array(48)]]) })), AttestationFormatError);
  assert.throws(() => parseNitroAttestation(fakeDoc({ userData: new Uint8Array(513) })), AttestationFormatError);
  assert.throws(() => parseNitroAttestation(encodeCbor([1, 2, 3])), AttestationFormatError);
  assert.throws(() => parseNitroAttestation(encodeCbor({ tag: 1 })), AttestationFormatError);
});

test("attestation: expectation check covers PCRs, debug mode, public key, nonce and user data", () => {
  const publicKey = new Uint8Array(65).fill(4);
  const nonce = new Uint8Array(32).fill(5);
  const pcrs = { pcr0: hex(48, 1), pcr1: hex(48, 2), pcr2: hex(48, 3) };
  const att = parseNitroAttestation(fakeDoc({ publicKey, nonce }));
  assert.deepEqual(attestationProblems(att, { pcrs, publicKey, nonce }), []);
  assert.equal(attestationProblems(att, { pcrs: { ...pcrs, pcr1: hex(48, 0xee) }, publicKey, nonce }).length, 1);
  assert.equal(attestationProblems(att, { pcrs, publicKey: new Uint8Array(65).fill(9), nonce }).length, 1);
  assert.equal(attestationProblems(att, { pcrs, publicKey, nonce: new Uint8Array(32) }).length, 1);
  assert.equal(attestationProblems(att, { pcrs, publicKey, nonce, userData: Uint8Array.of(1) }).length, 1);
  assert.equal(attestationProblems(att, { pcrs: "debug", publicKey, nonce }).length, 1);

  const zero = new Map([0, 1, 2].map((i) => [i, new Uint8Array(48)] as [number, Uint8Array]));
  const dbg = parseNitroAttestation(fakeDoc({ pcrs: zero, publicKey, nonce }));
  assert.equal(isDebugAttestation(dbg), true);
  assert.deepEqual(attestationProblems(dbg, { pcrs: "debug", publicKey, nonce }), []);
  // 디버그 문서는 PCR 값이 우연히 같아도 정상 모드로 받지 않는다
  const zeros = { pcr0: hex(48, 0), pcr1: hex(48, 0), pcr2: hex(48, 0) };
  assert.ok(attestationProblems(dbg, { pcrs: zeros, publicKey, nonce }).some((p) => p.includes("debug")));
});

test("measurement: record format", () => {
  const m = {
    format: "elysia-aid.enclave-measurement",
    version: 1,
    commit: "a".repeat(40),
    pcr0: hex(48, 1),
    pcr1: hex(48, 2),
    pcr2: hex(48, 3),
    eif_sha384: hex(48, 4),
    built_at: "2026-12-08T04:00:00Z",
    tools: {
      nitro_cli: "1.5.3",
      docker: "25.0.18",
      build_image: `node:22-bookworm@sha256:${"0".repeat(64)}`,
      runtime_image: `node:22-bookworm-slim@sha256:${"1".repeat(64)}`,
    },
  };
  assert.ok(EnclaveMeasurement.safeParse(m).success);
  assert.equal(EnclaveMeasurement.safeParse({ ...m, tools: { ...m.tools, runtime_image: "node:22-bookworm-slim" } }).success, false);
  assert.equal(EnclaveMeasurement.safeParse({ ...m, pcr0: hex(32, 1) }).success, false);
});
