import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import {
  ENCLAVE_ALLOWLIST_FORMAT,
  EnclaveAllowlist,
  EnclaveMeasurement,
  allowlistChangedSince,
  allowlistDigest,
  canSealTo,
  findAllowedMeasurement,
  isAllowedMeasurement,
  parseEnclaveAllowlist,
} from "../src/enclave/index.js";

// 이슈 #155(E3): 금고 허용 측정값 목록 형식과 대조 함수

const pcr = (n: number) => n.toString(16).padStart(2, "0").repeat(48);
const ZERO = "0".repeat(96);

const entry = (n: number) => ({
  commit: n.toString(16).padStart(2, "0").repeat(20),
  build: "real",
  pcr0: pcr(n),
  pcr1: pcr(n + 1),
  pcr2: pcr(n + 2),
  source_tar_sha256: n.toString(16).padStart(2, "0").repeat(32),
  added_at: "2026-12-08T00:00:00Z",
  reason: "real-mode build for test",
});

const changes = (n: number) => Array.from({ length: n }, (_, i) => ({ version: i + 1, date: "2026-12-08T00:00:00Z", summary: `change ${i + 1}` }));

const list = (entries: unknown[], version = 1) => ({ format: ENCLAVE_ALLOWLIST_FORMAT, version, entries, changes: changes(version) });

const pcrsOf = (e: ReturnType<typeof entry>) => ({ pcr0: e.pcr0, pcr1: e.pcr1, pcr2: e.pcr2 });

test("allowlist: the shipped list parses and lists no build yet", () => {
  const raw = JSON.parse(readFileSync(new URL("../../enclave-allowlist.json", import.meta.url), "utf8"));
  const shipped = parseEnclaveAllowlist(raw);
  assert.equal(shipped.format, ENCLAVE_ALLOWLIST_FORMAT);
  assert.equal(shipped.version, 1);
  // real 빌드가 아직 없다. test 빌드(공개 라벨 오라클)는 넣지 않는다
  assert.deepEqual(shipped.entries, []);
  assert.equal(shipped.changes.at(-1)?.version, shipped.version);
});

test("allowlist: every shipped entry has a build record (enclave-measurements/<commit>-<pcr0 16>.json) in the measurement format, and no record is left over", () => {
  // 공개 기록(#155 할 일 4)의 원본. 내보내기(scripts/export-enclave.mjs)도 짝을 검사하지만, 여기서는 shared 형식(zod)으로 본다
  const shipped = parseEnclaveAllowlist(JSON.parse(readFileSync(new URL("../../enclave-allowlist.json", import.meta.url), "utf8")));
  const dir = new URL("../../enclave-measurements/", import.meta.url);
  const names = existsSync(dir) ? readdirSync(dir).sort() : [];
  const records = new Map(names.map((n) => [n, EnclaveMeasurement.parse(JSON.parse(readFileSync(new URL(n, dir), "utf8")))]));
  for (const [name, r] of records) assert.equal(name, `${r.commit}-${r.pcr0.slice(0, 16)}.json`, name);
  for (const e of shipped.entries) {
    const r = records.get(`${e.commit}-${e.pcr0.slice(0, 16)}.json`);
    assert.ok(r, `build record for ${e.commit}`);
    assert.deepEqual([r.commit, r.pcr0, r.pcr1, r.pcr2], [e.commit, e.pcr0, e.pcr1, e.pcr2]);
  }
  assert.equal(records.size, shipped.entries.length, "no build record without an entry");
});

test("allowlist: only an exact PCR0/1/2 match is allowed", () => {
  // 대문자 시험이 의미 있도록 a~f가 들어간 값을 쓴다
  const a = entry(0xa1);
  const b = entry(0xb1);
  const l = list([a, b]);
  assert.equal(isAllowedMeasurement(l, pcrsOf(a)), true);
  assert.equal(findAllowedMeasurement(l, pcrsOf(b))?.commit, b.commit);
  // 셋 중 하나라도 다르면 거부
  assert.equal(isAllowedMeasurement(l, { ...pcrsOf(a), pcr0: pcr(0x99) }), false);
  assert.equal(isAllowedMeasurement(l, { ...pcrsOf(a), pcr1: pcr(0x99) }), false);
  assert.equal(isAllowedMeasurement(l, { ...pcrsOf(a), pcr2: pcr(0x99) }), false);
  // 서로 다른 항목의 값을 섞어도 거부
  assert.equal(isAllowedMeasurement(l, { pcr0: a.pcr0, pcr1: a.pcr1, pcr2: b.pcr2 }), false);
  // 정규화하지 않는다: 대문자·공백·접두사·잘린 값은 거부
  assert.equal(isAllowedMeasurement(l, { ...pcrsOf(a), pcr0: a.pcr0.toUpperCase() }), false);
  assert.equal(isAllowedMeasurement(l, { ...pcrsOf(a), pcr0: ` ${a.pcr0}` }), false);
  assert.equal(isAllowedMeasurement(l, { ...pcrsOf(a), pcr0: `0x${a.pcr0}` }), false);
  assert.equal(isAllowedMeasurement(l, { ...pcrsOf(a), pcr0: a.pcr0.slice(0, 64) }), false);
  // 문자열이 아니면 거부
  assert.equal(isAllowedMeasurement(l, { ...pcrsOf(a), pcr0: undefined as unknown as string }), false);
  // 빈 목록은 아무것도 허용하지 않는다
  assert.equal(isAllowedMeasurement(list([]), pcrsOf(a)), false);
});

test("allowlist: debug-mode (all zero) PCRs are rejected by the format and never match", () => {
  for (const k of ["pcr0", "pcr1", "pcr2"] as const) {
    const r = EnclaveAllowlist.safeParse(list([{ ...entry(0x11), [k]: ZERO }]));
    assert.equal(r.success, false, k);
  }
  const zeros = { pcr0: ZERO, pcr1: ZERO, pcr2: ZERO };
  // 형식이 틀린 목록(0 PCR 항목)은 통째로 거부되어 어떤 값도 허용하지 않는다
  const bad = list([{ ...entry(0x11), ...zeros }, entry(0x21)]);
  assert.equal(isAllowedMeasurement(bad, zeros), false);
  assert.equal(isAllowedMeasurement(bad, pcrsOf(entry(0x21))), false);
});

test("allowlist: test-mode builds cannot be listed", () => {
  const r = EnclaveAllowlist.safeParse(list([{ ...entry(0x11), build: "test" }]));
  assert.equal(r.success, false);
  assert.equal(EnclaveAllowlist.safeParse(list([{ ...entry(0x11), build: undefined }])).success, false);
  assert.equal(isAllowedMeasurement(list([{ ...entry(0x11), build: "test" }]), pcrsOf(entry(0x11))), false);
});

test("allowlist: format rejects malformed lists", () => {
  const ok = list([entry(0x11)]);
  assert.ok(EnclaveAllowlist.safeParse(ok).success);
  // 모르는 필드, 형식 이름, 버전
  assert.equal(EnclaveAllowlist.safeParse({ ...ok, extra: 1 }).success, false);
  assert.equal(EnclaveAllowlist.safeParse(list([{ ...entry(0x11), extra: 1 }])).success, false);
  assert.equal(EnclaveAllowlist.safeParse({ ...ok, format: "elysia-aid.enclave-measurement" }).success, false);
  assert.equal(EnclaveAllowlist.safeParse({ ...ok, version: 0, changes: [] }).success, false);
  // 같은 PCR 세트 두 번
  assert.equal(EnclaveAllowlist.safeParse(list([entry(0x11), { ...entry(0x11), commit: "f".repeat(40) }])).success, false);
  // 항목 필드
  assert.ok(EnclaveAllowlist.safeParse(list([entry(0xa1)])).success);
  assert.equal(EnclaveAllowlist.safeParse(list([{ ...entry(0xa1), pcr0: pcr(0xa1).toUpperCase() }])).success, false);
  assert.equal(EnclaveAllowlist.safeParse(list([{ ...entry(0x11), commit: "abc" }])).success, false);
  assert.equal(EnclaveAllowlist.safeParse(list([{ ...entry(0x11), source_tar_sha256: "0".repeat(63) }])).success, false);
  assert.equal(EnclaveAllowlist.safeParse(list([{ ...entry(0x11), added_at: "yesterday" }])).success, false);
  assert.equal(EnclaveAllowlist.safeParse(list([{ ...entry(0x11), reason: " " }])).success, false);
  // 변경 이력은 1..version 순서로 빠짐없이
  assert.equal(EnclaveAllowlist.safeParse({ ...ok, version: 2 }).success, false);
  assert.equal(EnclaveAllowlist.safeParse({ ...list([], 2), changes: [changes(2)[1], changes(2)[0]] }).success, false);
  assert.ok(EnclaveAllowlist.safeParse(list([], 3)).success);
  assert.throws(() => parseEnclaveAllowlist({ ...ok, version: 2 }));
});

test("allowlist: canSealTo needs a valid, approved, unchanged list and an exact PCR match", () => {
  const a = entry(0xa1);
  const l = list([a], 2);
  const approved = { version: 2, digest: allowlistDigest(parseEnclaveAllowlist(l)) };
  assert.equal(canSealTo(l, approved, pcrsOf(a)), true);
  // PCR이 다르면 거부
  assert.equal(canSealTo(l, approved, { ...pcrsOf(a), pcr1: pcr(0x99) }), false);
  // 승인 기록이 없으면 PCR이 맞아도 거부
  assert.equal(canSealTo(l, null, pcrsOf(a)), false);
  // 목록이 바뀌었으면(항목 추가, 같은 버전) PCR이 맞아도 거부
  assert.equal(canSealTo(list([a, entry(0xb1)], 2), approved, pcrsOf(a)), false);
  // 버전이 바뀌었어도 거부
  assert.equal(canSealTo(list([a], 3), approved, pcrsOf(a)), false);
  // 형식이 틀린 목록은 거부
  assert.equal(canSealTo({ ...l, extra: 1 }, approved, pcrsOf(a)), false);
});

test("allowlist: a version or content change requires re-approval", () => {
  const v2 = parseEnclaveAllowlist(list([entry(0x11)], 2));
  const approved = { version: 2, digest: allowlistDigest(v2) };
  assert.match(approved.digest, /^[0-9a-f]{64}$/);
  assert.equal(allowlistChangedSince(v2, approved), false);
  // 같은 내용을 다시 읽어도 요약값이 같다(필드 순서와 무관)
  const reordered = parseEnclaveAllowlist({ changes: changes(2), entries: [{ ...entry(0x11) }].map((e) => Object.fromEntries(Object.entries(e).reverse())), version: 2, format: ENCLAVE_ALLOWLIST_FORMAT });
  assert.equal(allowlistChangedSince(reordered, approved), false);
  // 변경 이력 문구만 고친 것은 내용 변경이 아니다
  const reworded = parseEnclaveAllowlist({ ...list([entry(0x11)], 2), changes: changes(2).map((c) => ({ ...c, summary: `${c.summary}.` })) });
  assert.equal(allowlistChangedSince(reworded, approved), false);
  // 버전이 올라가거나 내려가면 다시 승인
  assert.equal(allowlistChangedSince(parseEnclaveAllowlist(list([entry(0x11)], 3)), approved), true);
  assert.equal(allowlistChangedSince(parseEnclaveAllowlist(list([entry(0x11)], 1)), approved), true);
  // 버전을 그대로 두고 항목만 더하거나 바꿔도 다시 승인
  assert.equal(allowlistChangedSince(parseEnclaveAllowlist(list([entry(0x11), entry(0xa1)], 2)), approved), true);
  assert.equal(allowlistChangedSince(parseEnclaveAllowlist(list([entry(0xa1)], 2)), approved), true);
  assert.equal(allowlistChangedSince(parseEnclaveAllowlist(list([{ ...entry(0x11), pcr2: pcr(0xc1) }], 2)), approved), true);
  assert.equal(allowlistChangedSince(parseEnclaveAllowlist(list([], 2)), approved), true);
  // 승인 기록이 없거나 값이 이상하면 다시 승인
  assert.equal(allowlistChangedSince(v2, null), true);
  assert.equal(allowlistChangedSince(v2, { version: 0, digest: approved.digest }), true);
  assert.equal(allowlistChangedSince(v2, { version: Number.NaN, digest: approved.digest }), true);
  assert.equal(allowlistChangedSince(v2, { version: 1.5, digest: approved.digest }), true);
  assert.equal(allowlistChangedSince(v2, { version: 2, digest: approved.digest.toUpperCase() }), true);
  assert.equal(allowlistChangedSince(v2, { version: 2 } as unknown as { version: number; digest: string }), true);
});
