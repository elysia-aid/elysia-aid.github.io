import { describe, expect, it, vi } from "vitest";
import { SealedBundle, canonicalJson, openSeal, type SealedBundleInput } from "@elysia-aid/shared";
import { REVOKE_ACK_FORMAT, bytesToBase64, bytesToHex, revokeMacMessage } from "@elysia-aid/shared/enclave";
import {
  type AttestChallenge,
  type RunLedger,
  type SealTarget,
  allowlistState,
  approveAllowlist,
  builtInAllowlist,
  createAttestChallenge,
  emptyLedger,
  handleRevokeResponse,
  isVerifiedSealTarget,
  MAX_SEALS_PER_RUN,
  readLedger,
  BUSY_RETRIES,
  NO_MANDATE_RETRIES,
  REVOKE_BUSY_RETRY_MS,
  resolveAllowlist,
  runBlocked,
  TEST_OVERRIDE_MODE,
  REHEARSAL_OVERRIDE_MODE,
  overrideModeAllowed,
  sealRunBundle,
  startRevoke,
  verifyEnclaveForSeal,
  VaultSealError,
} from "../src/enclave/index.js";
import { rehearsalVault } from "../src/plan/rehearsal.js";
import { MANDATE_VECTORS } from "../../shared/test/arb-fixtures.js";
import { TEST_PCRS, makeAttestationDoc, makeTestChain, makeTestEnclaveBoot, type TestChain, type TestEnclaveBoot } from "../../shared/test/nitro-test-ca.js";

/**
 * 금고 enclave 봉인(이슈 #156, E4). 가짜 루트 사슬로 만든 증명 문서(testTrustRoot는 시험에서만 넘긴다) →
 * 관문 → 봉인 → 시험 enclave 키로 봉인 열기 → 철회 확인 응답 검증까지.
 */

const NOW = Date.UTC(2026, 11, 8, 5, 0, 0);
const KEY_A = "a1".repeat(32);
const KEY_B = "b2".repeat(32);
const RUN = "run_0123456789abcdefTEST";

const entry = (pcrs: { pcr0: string; pcr1: string; pcr2: string }) => ({
  commit: "a".repeat(40),
  build: "real",
  ...pcrs,
  source_tar_sha256: "d".repeat(64),
  added_at: "2026-12-08T00:00:00Z",
  reason: "test entry",
});
const list = (version: number, entries: unknown[]) => ({
  format: "elysia-aid.enclave-allowlist",
  version,
  entries,
  changes: Array.from({ length: version }, (_, i) => ({ version: i + 1, date: "2026-12-08T00:00:00Z", summary: `v${i + 1}` })),
});
const LIST = list(1, [entry(TEST_PCRS)]);

interface Rig {
  chain: TestChain;
  e: TestEnclaveBoot;
  approval: ReturnType<typeof approveAllowlist>;
}

async function rig(): Promise<Rig> {
  return { chain: await makeTestChain(NOW), e: await makeTestEnclaveBoot(), approval: approveAllowlist(LIST, null, NOW) };
}

async function responses(r: Rig, c: AttestChallenge, o: { userData?: Uint8Array | null; pcrs?: typeof TEST_PCRS; nonce?: Uint8Array } = {}) {
  const document = await makeAttestationDoc({
    chain: r.chain,
    timestampMs: NOW - 1000,
    publicKey: r.e.sealSec1,
    userData: o.userData === undefined ? r.e.userData : o.userData,
    nonce: o.nonce ?? Uint8Array.from(c.nonce.match(/../g)!.map((x) => parseInt(x, 16))),
    ...(o.pcrs ? { pcrs: o.pcrs } : {}),
  });
  return {
    boot_info: { v: 1, id: "b", ok: true, type: "boot_info", boot: r.e.boot },
    attest: { v: 1, id: c.request.id, ok: true, type: "attest", boot_id: r.e.boot.boot_id, document: bytesToBase64(document) },
  };
}

async function target(r: Rig, ctx: { allowlist?: unknown; approval?: unknown; nowMs?: number } = {}): Promise<SealTarget> {
  const c = createAttestChallenge(NOW);
  const res = await verifyEnclaveForSeal(c, await responses(r, c), { allowlist: LIST, approval: r.approval, nowMs: NOW, testTrustRoot: r.chain.root, ...ctx });
  if (!res.ok) throw new Error(`${res.code}: ${res.detail}`);
  return res.target;
}

const mandate = (serial = 1, run = RUN) => ({ ...MANDATE_VECTORS[0]!.input, serial, previous_serial: serial === 1 ? null : serial - 1, run_id: run });
const check = (): SealedBundleInput["check"] => ({ runs: { active: [], used: [] }, exchange_positions: null, previous_run_id: null, previous_exit_expires_s: null, last_receipt: null, previous_exit_allowance: null });

describe("attestation gate (#156)", () => {
  it("a verified enclave becomes a frozen seal target with the attestation-bound sign key", async () => {
    const r = await rig();
    const t = await target(r);
    expect(isVerifiedSealTarget(t)).toBe(true);
    expect(Object.isFrozen(t)).toBe(true);
    expect(t.boot_id).toBe(r.e.boot.boot_id);
    expect(t.sign_public_key).toEqual(r.e.boot.sign_public_key);
    expect(t.pcrs).toEqual(TEST_PCRS);
    // 같은 모양을 손으로 만든 객체는 대상이 아니다
    expect(isVerifiedSealTarget({ ...t })).toBe(false);
  });

  it("a challenge is single-use, must come from this vault and expires after 5 minutes", async () => {
    const r = await rig();
    const ctx = { allowlist: LIST, approval: r.approval, nowMs: NOW, testTrustRoot: r.chain.root };
    const c = createAttestChallenge(NOW);
    const resp = await responses(r, c);
    expect((await verifyEnclaveForSeal(c, resp, ctx)).ok).toBe(true);
    const again = await verifyEnclaveForSeal(c, resp, ctx);
    expect(again.ok ? "ok" : again.code).toBe("nonce_reused");
    const forged = { ...c } as AttestChallenge;
    const f = await verifyEnclaveForSeal(forged, resp, ctx);
    expect(f.ok ? "ok" : f.code).toBe("challenge_unknown");
    const old = createAttestChallenge(NOW - 5 * 60_000 - 1);
    const o = await verifyEnclaveForSeal(old, await responses(r, old), ctx);
    expect(o.ok ? "ok" : o.code).toBe("challenge_expired");
    // 실패한 검증도 challenge를 쓴 것으로 본다
    const c2 = createAttestChallenge(NOW);
    const bad = await verifyEnclaveForSeal(c2, await responses(r, c2, { userData: Uint8Array.of(0xca, 0xfe) }), ctx);
    expect(bad.ok ? "ok" : bad.code).toBe("user_data_mismatch");
    const retry = await verifyEnclaveForSeal(c2, await responses(r, c2), ctx);
    expect(retry.ok ? "ok" : retry.code).toBe("nonce_reused");
  });

  it("refuses a document for another nonce, a host-chosen user_data, and anything not rooted in the pinned AWS root", async () => {
    const r = await rig();
    const ctx = { allowlist: LIST, approval: r.approval, nowMs: NOW, testTrustRoot: r.chain.root };
    const c1 = createAttestChallenge(NOW);
    const a = await verifyEnclaveForSeal(c1, await responses(r, c1, { nonce: new Uint8Array(32).fill(1) }), ctx);
    expect(a.ok ? "ok" : a.code).toBe("nonce_mismatch");
    const c2 = createAttestChallenge(NOW);
    const b = await verifyEnclaveForSeal(c2, await responses(r, c2), { allowlist: LIST, approval: r.approval, nowMs: NOW });
    expect(b.ok ? "ok" : b.code).toBe("root_mismatch");
    const c3 = createAttestChallenge(NOW);
    const resp = await responses(r, c3);
    const d = await verifyEnclaveForSeal(c3, { ...resp, attest: { ...resp.attest, document: "!!" } }, ctx);
    expect(d.ok ? "ok" : d.code).toBe("response_invalid");
  });

  it("accepts PCRs only by exact allowlist match; zero (debug) PCRs and unlisted PCRs are refused", async () => {
    const r = await rig();
    const ctx = { allowlist: LIST, approval: r.approval, nowMs: NOW, testTrustRoot: r.chain.root };
    const c1 = createAttestChallenge(NOW);
    const x = await verifyEnclaveForSeal(c1, await responses(r, c1, { pcrs: { ...TEST_PCRS, pcr2: "c4".repeat(48) } }), ctx);
    expect(x.ok ? "ok" : x.code).toBe("pcr_not_allowed");
    const zero = { pcr0: "00".repeat(48), pcr1: "00".repeat(48), pcr2: "00".repeat(48) };
    const c2 = createAttestChallenge(NOW);
    const z = await verifyEnclaveForSeal(c2, await responses(r, c2, { pcrs: zero }), ctx);
    expect(z.ok ? "ok" : z.code).toBe("pcr_not_allowed");
    // 0 PCR은 목록에 넣을 수도 없다
    expect(allowlistState(list(1, [entry(zero)]), null).state).toBe("refused");
  });

  it("the built-in allowlist is empty: even after approval the vault seals to no enclave", async () => {
    const r = await rig();
    const approval = approveAllowlist(builtInAllowlist(), null, NOW);
    const c = createAttestChallenge(NOW);
    const res = await verifyEnclaveForSeal(c, await responses(r, c), { allowlist: builtInAllowlist(), approval, nowMs: NOW, testTrustRoot: r.chain.root });
    expect(res.ok ? "ok" : res.code).toBe("pcr_not_allowed");
  });
});

describe("allowlist approval (#156 item 5, E3 review 2)", () => {
  it("no approval or a changed list needs re-approval before sealing", async () => {
    const r = await rig();
    expect(allowlistState(LIST, null)).toMatchObject({ state: "approval_required", reason: "never_approved" });
    const v2 = list(2, [entry(TEST_PCRS), entry({ pcr0: "e5".repeat(48), pcr1: "b2".repeat(48), pcr2: "c3".repeat(48) })]);
    expect(allowlistState(v2, r.approval)).toMatchObject({ state: "approval_required", reason: "list_changed", approved_version: 1 });
    const c = createAttestChallenge(NOW);
    const res = await verifyEnclaveForSeal(c, await responses(r, c), { allowlist: v2, approval: r.approval, nowMs: NOW, testTrustRoot: r.chain.root });
    expect(res.ok ? "ok" : res.code).toBe("allowlist_approval_required");
    const c2 = createAttestChallenge(NOW);
    const none = await verifyEnclaveForSeal(c2, await responses(r, c2), { allowlist: LIST, approval: null, nowMs: NOW, testTrustRoot: r.chain.root });
    expect(none.ok ? "ok" : none.code).toBe("allowlist_approval_required");
    // 승인하면 바로 ready
    const a2 = approveAllowlist(v2, r.approval, NOW);
    expect(a2).toMatchObject({ version: 2, highest_version: 2 });
    expect(allowlistState(v2, a2).state).toBe("ready");
  });

  it("outside test mode only the allowlist built into the vault is accepted (a server- or screen-supplied list is refused)", async () => {
    // 금고 빌드(production·development)의 판정: 내장 목록이 아니면 거부, 넘기지 않거나 내장 목록 그 자체면 내장 목록
    for (const mode of ["production", "development"]) {
      expect(resolveAllowlist(LIST, mode)).toMatchObject({ ok: false });
      expect(resolveAllowlist(structuredClone(builtInAllowlist()), mode)).toMatchObject({ ok: false });
      expect(resolveAllowlist(undefined, mode)).toEqual({ ok: true, list: builtInAllowlist() });
      expect(resolveAllowlist(builtInAllowlist(), mode)).toEqual({ ok: true, list: builtInAllowlist() });
    }
    // 시험 실행(vitest MODE=test)에서만 다른 목록을 받는다
    expect(import.meta.env.MODE).toBe(TEST_OVERRIDE_MODE);
    expect(resolveAllowlist(LIST, TEST_OVERRIDE_MODE)).toEqual({ ok: true, list: LIST });
    // 로컬 리허설 개발 서버(vite --mode rehearsal, 빌드 거부)도 받는다(docs/cex-rehearsal.md). 금고 빌드 모드는 아니다
    expect(resolveAllowlist(LIST, REHEARSAL_OVERRIDE_MODE)).toEqual({ ok: true, list: LIST });
    expect(["production", "development"].map(overrideModeAllowed)).toEqual([false, false]);
    expect([TEST_OVERRIDE_MODE, REHEARSAL_OVERRIDE_MODE].map(overrideModeAllowed)).toEqual([true, true]);
    // 시험 실행에서는 리허설 값이 없다(vitest define __REHEARSAL__ null)
    expect(rehearsalVault()).toBeNull();
    // 목록을 넘기지 않으면 내장 목록(지금은 비어 있음)으로 판단한다: 승인해도 봉인 대상이 없다
    const r = await rig();
    const approval = approveAllowlist(undefined, null, NOW);
    expect(allowlistState(undefined, approval).state).toBe("ready");
    const c = createAttestChallenge(NOW);
    const res = await verifyEnclaveForSeal(c, await responses(r, c), { approval, nowMs: NOW, testTrustRoot: r.chain.root });
    expect(res.ok ? "ok" : res.code).toBe("pcr_not_allowed");
    // 내장 목록은 얼려 있어 페이지 안에서 내용을 바꿀 수 없다
    const b = builtInAllowlist() as { entries: unknown[] };
    expect(() => b.entries.push(entry(TEST_PCRS))).toThrow();
    expect(b.entries.length).toBe(0);
  });

  it("the real paths refuse a supplied allowlist and a test trust root when MODE is not test", async () => {
    const r = await rig();
    const c = createAttestChallenge(NOW);
    const resp = await responses(r, c);
    vi.stubEnv("MODE", "production");
    try {
      expect(import.meta.env.MODE).toBe("production");
      expect(allowlistState(LIST, null)).toMatchObject({ state: "refused", reason: "not_built_in" });
      expect(() => approveAllowlist(LIST, null, NOW)).toThrow(/built into this vault/);
      const a = await verifyEnclaveForSeal(c, resp, { allowlist: LIST, approval: r.approval, nowMs: NOW });
      expect(a.ok ? "ok" : a.code).toBe("allowlist_not_built_in");
      const c2 = createAttestChallenge(NOW);
      const b = await verifyEnclaveForSeal(c2, await responses(r, c2), { approval: r.approval, nowMs: NOW, testTrustRoot: r.chain.root });
      expect(b.ok ? "ok" : b.detail).toMatch(/only accepted in tests/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a list below the highest approved version is refused, even for re-approval", async () => {
    const v2 = list(2, [entry(TEST_PCRS)]);
    const a2 = approveAllowlist(v2, null, NOW);
    expect(allowlistState(LIST, a2)).toMatchObject({ state: "refused", reason: "downgrade" });
    expect(() => approveAllowlist(LIST, a2, NOW)).toThrow(/below the highest/);
    const r = await rig();
    const c = createAttestChallenge(NOW);
    const res = await verifyEnclaveForSeal(c, await responses(r, c), { allowlist: LIST, approval: a2, nowMs: NOW, testTrustRoot: r.chain.root });
    expect(res.ok ? "ok" : res.code).toBe("allowlist_downgrade");
    // 읽을 수 없는 기록(손으로 낮춘 기록 포함)은 "승인 없음"이 아니라 거부: 되돌리기 거부가 풀리지 않게
    expect(allowlistState(LIST, { ...a2, version: 1, highest_version: 0 })).toMatchObject({ state: "refused", reason: "record_invalid" });
    expect(allowlistState(LIST, { garbage: true })).toMatchObject({ state: "refused", reason: "record_invalid" });
    expect(() => approveAllowlist(LIST, { garbage: true }, NOW)).toThrow(/unreadable/);
    const c2 = createAttestChallenge(NOW);
    const bad = await verifyEnclaveForSeal(c2, await responses(r, c2), { allowlist: LIST, approval: "x", nowMs: NOW, testTrustRoot: r.chain.root });
    expect(bad.ok ? "ok" : bad.code).toBe("allowlist_record_invalid");
  });
});

describe("sealing (#156 item 4)", () => {
  it("seals trade keys + mandate + a fresh revoke secret as one bundle that the enclave key opens", async () => {
    const r = await rig();
    const t = await target(r);
    const out = await sealRunBundle(t, { mandate: mandate(), trade_keys: [KEY_A, KEY_B], check: check() }, emptyLedger(), NOW + 1000);
    expect(out.sealed.boot_id).toBe(r.e.boot.boot_id);
    const plain = await openSeal(out.sealed, r.e.boot.boot_id, r.e.sealPrivate);
    expect(plain).not.toBeNull();
    const bundle = SealedBundle.parse(JSON.parse(new TextDecoder().decode(plain!)));
    expect(bundle.trade_keys).toEqual([KEY_A, KEY_B]);
    expect(bundle.mandate.run_id).toBe(RUN);
    expect(bundle.revoke_secret).toMatch(/^[0-9a-f]{64}$/);
    expect(bundle.fee_return_secret).toBeUndefined();
    const seal = out.ledger.runs[RUN]!.seals[0]!;
    expect(seal.revoke_secret).toBe(bundle.revoke_secret);
    expect(seal.serial).toBe(1);
    // 거래 키는 기록에 두지 않는다(요약값만)
    expect(JSON.stringify(out.ledger)).not.toContain(KEY_A);
    // 봉인 결과(서버로 가는 값)에 비밀·키가 평문으로 없다
    expect(JSON.stringify(out.sealed)).not.toContain(bundle.revoke_secret!);
    expect(JSON.stringify(out.sealed)).not.toContain(KEY_A);
    // 다른 부팅 키로는 열리지 않는다
    const other = await makeTestEnclaveBoot();
    expect(await openSeal(out.sealed, r.e.boot.boot_id, other.sealPrivate)).toBeNull();
    // 묶음마다 새 비밀, 수수료 반환 비밀은 요청할 때만, 철회 비밀과 다르다
    const out2 = await sealRunBundle(t, { mandate: mandate(2), trade_keys: [KEY_A, KEY_B], check: check(), fee_return: true }, out.ledger, NOW + 2000);
    const b2 = SealedBundle.parse(JSON.parse(new TextDecoder().decode((await openSeal(out2.sealed, r.e.boot.boot_id, r.e.sealPrivate))!)));
    expect(b2.revoke_secret).not.toBe(bundle.revoke_secret);
    expect(b2.fee_return_secret).toBe(out2.fee_return_secret);
    expect(b2.fee_return_secret).not.toBe(b2.revoke_secret);
  });

  it("refuses an unverified or stale target, equal leg keys, a non-increasing serial and a blocked run", async () => {
    const r = await rig();
    const t = await target(r);
    const input = { mandate: mandate(), trade_keys: [KEY_A, KEY_B] as [string, string], check: check() };
    const codeOf = async (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => (e instanceof VaultSealError ? e.code : String(e)));
    expect(await codeOf(sealRunBundle({ ...t }, input, emptyLedger(), NOW))).toBe("target_unverified");
    expect(await codeOf(sealRunBundle(t, input, emptyLedger(), NOW + 5 * 60_000 + 1))).toBe("target_stale");
    expect(await codeOf(sealRunBundle(t, { ...input, trade_keys: [KEY_A, KEY_A] }, emptyLedger(), NOW))).toBe("bundle_invalid");
    expect(await codeOf(sealRunBundle(t, { ...input, trade_keys: [KEY_A, "zz"] }, emptyLedger(), NOW))).toBe("bundle_invalid");
    expect(await codeOf(sealRunBundle(t, { ...input, mandate: { ...input.mandate, params: {} } as never }, emptyLedger(), NOW))).toBe("bundle_invalid");
    // 키 권한 탐침·생체 인증 증표 연결(E6·E8) 전에는 real 모드 위임장을 봉인하지 않는다
    expect(await codeOf(sealRunBundle(t, { ...input, mandate: { ...input.mandate, mode: "real" } }, emptyLedger(), NOW))).toBe("mode_not_allowed");
    const first = await sealRunBundle(t, input, emptyLedger(), NOW);
    expect(await codeOf(sealRunBundle(t, input, first.ledger, NOW))).toBe("serial_not_increasing");
    const started = await startRevoke(first.ledger, RUN, t, NOW);
    expect(runBlocked(started.ledger, RUN)).toBe(true);
    expect(await codeOf(sealRunBundle(t, { ...input, mandate: mandate(2) }, started.ledger, NOW))).toBe("run_blocked");
  });

  it("refuses a 257th seal record for one run instead of writing a ledger that no longer parses", async () => {
    const r = await rig();
    const t = await target(r);
    const seal = { serial: 1, boot_id: r.e.boot.boot_id, revoke_secret: "e5".repeat(32), trade_key_ids: ["f6".repeat(32), "f7".repeat(32)] as [string, string], sealed_at_ms: NOW };
    const full: RunLedger = { v: 1, runs: { [RUN]: { run_id: RUN, seals: Array.from({ length: MAX_SEALS_PER_RUN }, (_, i) => ({ ...seal, serial: i + 1 })), revoke: null, invalidated_by: null } } };
    expect(readLedger(full).runs[RUN]!.seals.length).toBe(256);
    await expect(sealRunBundle(t, { mandate: mandate(300), trade_keys: [KEY_A, KEY_B], check: check() }, full, NOW)).rejects.toMatchObject({ code: "ledger_full" });
    const almost: RunLedger = { v: 1, runs: { [RUN]: { ...full.runs[RUN]!, seals: full.runs[RUN]!.seals.slice(1) } } };
    const ok = await sealRunBundle(t, { mandate: mandate(300), trade_keys: [KEY_A, KEY_B], check: check() }, almost, NOW);
    expect(readLedger(ok.ledger).runs[RUN]!.seals.length).toBe(256);
  });

  it("checks the open request size against the 1 MiB enclave limit before sealing", async () => {
    const r = await rig();
    const t = await target(r);
    const used = Array.from({ length: 12_000 }, (_, i) => `run_${String(i).padStart(40, "0")}`);
    const big = { ...check(), runs: { active: [], used } };
    await expect(sealRunBundle(t, { mandate: mandate(), trade_keys: [KEY_A, KEY_B], check: big }, emptyLedger(), NOW)).rejects.toMatchObject({ code: "bundle_too_large" });
    const ok = await sealRunBundle(t, { mandate: mandate(), trade_keys: [KEY_A, KEY_B], check: { ...check(), runs: { active: [], used: used.slice(0, 2000) } } }, emptyLedger(), NOW);
    expect(ok.open_request_bytes).toBeGreaterThan(150_000);
    expect(JSON.stringify({ v: 1, id: "x".repeat(64), type: "open", sealed: ok.sealed, oracle: null }).length).toBeLessThanOrEqual(ok.open_request_bytes);
  });
});

describe("revoke (#156, E2 review conditions)", () => {
  async function sealed(r: Rig, t: SealTarget, ledger: RunLedger = emptyLedger(), serial = 1, run = RUN, keys: [string, string] = [KEY_A, KEY_B]) {
    return sealRunBundle(t, { mandate: mandate(serial, run), trade_keys: keys, check: check() }, ledger, NOW);
  }
  async function hmac(secret: string, msg: string) {
    const key = await crypto.subtle.importKey("raw", Uint8Array.from(secret.match(/../g)!.map((x) => parseInt(x, 16))), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return bytesToHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg))));
  }
  async function ack(r: Rig, signer: CryptoKey, run: string, serial: number, nonce: string) {
    const body = { format: REVOKE_ACK_FORMAT, version: 1, boot_id: r.e.boot.boot_id, run_id: run, serial, nonce, revoked_at_s: 1796515300, receipt: { format: "elysia-aid.arb-usage-receipt", run_id: run, serial, legs: [] } };
    const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer, new TextEncoder().encode(canonicalJson(body)));
    return { v: 1, id: "r", ok: true, type: "revoke", result: { ack: body, signature: bytesToHex(new Uint8Array(sig)) } };
  }

  it("the request is authenticated with the bundle's revoke secret; only an ack signed by the attestation-bound key confirms", async () => {
    const r = await rig();
    const t = await target(r);
    const s = await sealed(r, t);
    const start = await startRevoke(s.ledger, RUN, t, NOW);
    expect(start.ok).toBe(true);
    if (!start.ok) return;
    const a = start.attempt;
    expect(a.wire).toMatchObject({ v: 1, type: "revoke", revoke: { run_id: RUN, serial: 1 } });
    const secret = s.ledger.runs[RUN]!.seals[0]!.revoke_secret;
    expect(a.wire.revoke.mac).toBe(await hmac(secret, revokeMacMessage(RUN, 1, a.nonce)));
    expect(JSON.stringify(a.wire)).not.toContain(secret);

    // 호스트가 자기 키로 꾸민 확인 응답: 받지 않는다
    const forger = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign"])) as CryptoKeyPair;
    const fake = await handleRevokeResponse(start.ledger, a, await ack(r, forger.privateKey, RUN, 1, a.nonce), t, NOW);
    expect(fake).toMatchObject({ kind: "unconfirmed", reason: "ack_invalid" });
    // 다른 nonce의 응답(예전 응답 재사용)도 받지 않는다
    const stale = await handleRevokeResponse(start.ledger, a, await ack(r, r.e.signPrivate, RUN, 1, "00".repeat(32)), t, NOW);
    expect(stale.kind).toBe("unconfirmed");
    // 서명 없는 거부·모양 오류는 확인이 아니다
    expect((await handleRevokeResponse(start.ledger, a, { v: 1, id: "r", ok: false, code: "refused", rule: "revoke_unauthenticated", detail: "x" }, t, NOW)).kind).toBe("unconfirmed");
    // no_mandate는 확인이 아니고, 봉인 열기보다 철회가 먼저 처리됐을 수 있어 다시 보낸다(#164)
    expect((await handleRevokeResponse(start.ledger, a, { v: 1, id: "r", ok: false, code: "refused", rule: "no_mandate", detail: "x" }, t, NOW)).kind).toBe("retry");
    expect((await handleRevokeResponse(start.ledger, a, { nope: 1 }, t, NOW)).kind).toBe("unconfirmed");
    // 진짜 키로 서명한 이 요청의 응답
    const good = await handleRevokeResponse(start.ledger, a, await ack(r, r.e.signPrivate, RUN, 1, a.nonce), t, NOW);
    expect(good.kind).toBe("confirmed");
    if (good.kind === "confirmed") {
      expect(good.ack).toEqual({ boot_id: r.e.boot.boot_id, serial: 1, revoked_at_s: 1796515300 });
      expect(good.ledger.runs[RUN]!.revoke).toMatchObject({ state: "confirmed" });
    }
  });

  it("serial mismatch: retries with the next lower serial sealed to this boot, using that bundle's secret and a new nonce", async () => {
    const r = await rig();
    const t = await target(r);
    const s1 = await sealed(r, t);
    const s2 = await sealed(r, t, s1.ledger, 2);
    const start = await startRevoke(s2.ledger, RUN, t, NOW);
    if (!start.ok) throw new Error("start");
    expect(start.attempt.serial).toBe(2);
    const mismatch = { v: 1, id: "r", ok: false, code: "refused", rule: "revoke_serial_mismatch", detail: "2 ≠ 1" };
    const retry = await handleRevokeResponse(start.ledger, start.attempt, mismatch, t, NOW);
    expect(retry.kind).toBe("retry");
    if (retry.kind !== "retry") return;
    expect(retry.attempt.serial).toBe(1);
    expect(retry.attempt.nonce).not.toBe(start.attempt.nonce);
    const secret1 = s2.ledger.runs[RUN]!.seals.find((x) => x.serial === 1)!.revoke_secret;
    expect(retry.attempt.wire.revoke.mac).toBe(await hmac(secret1, revokeMacMessage(RUN, 1, retry.attempt.nonce)));
    // 더 내려갈 일련번호가 없으면 확인 안 됨
    const end = await handleRevokeResponse(retry.ledger, retry.attempt, mismatch, t, NOW);
    expect(end).toMatchObject({ kind: "unconfirmed", reason: "revoke_serial_mismatch" });
    // nonce가 이미 쓰였다는 거부에는 같은 일련번호로 새 nonce
    const reused = await handleRevokeResponse(start.ledger, start.attempt, { ...mismatch, rule: "revoke_nonce_reused" }, t, NOW);
    expect(reused.kind === "retry" && reused.attempt.serial === 2 && reused.attempt.nonce !== start.attempt.nonce).toBe(true);
    // enclave 줄이 가득 찼거나(busy) 시간 상한에 걸린(timeout) 철회도 같은 일련번호·새 nonce로 다시 보낸다(#164)
    for (const rule of ["busy", "timeout", "no_mandate"]) {
      const again = await handleRevokeResponse(start.ledger, start.attempt, { ...mismatch, rule }, t, NOW);
      expect(again.kind === "retry" && again.attempt.serial === 2 && again.attempt.nonce !== start.attempt.nonce && again.delay_ms === REVOKE_BUSY_RETRY_MS, rule).toBe(true);
    }
    // no_mandate(봉인 열기보다 철회가 먼저 처리됨)는 두 번까지만 다시 보낸다
    let a = start.attempt;
    for (let i = 0; i < NO_MANDATE_RETRIES; i++) {
      const o = await handleRevokeResponse(start.ledger, a, { ...mismatch, rule: "no_mandate" }, t, NOW);
      if (o.kind !== "retry") throw new Error("retry expected");
      a = o.attempt;
    }
    expect(await handleRevokeResponse(start.ledger, a, { ...mismatch, rule: "no_mandate" }, t, NOW)).toMatchObject({ kind: "unconfirmed", reason: "no_mandate" });
    // busy·timeout(서명 없는 거부라 중계가 꾸밀 수 있다)은 BUSY_RETRIES번까지만: 그 뒤 바로 확인 안 됨(리뷰 3회차)
    let b = start.attempt;
    for (let i = 0; i < BUSY_RETRIES; i++) {
      const o = await handleRevokeResponse(start.ledger, b, { ...mismatch, rule: i % 2 ? "busy" : "timeout" }, t, NOW);
      if (o.kind !== "retry") throw new Error(`retry expected at ${i}`);
      b = o.attempt;
    }
    expect(await handleRevokeResponse(start.ledger, b, { ...mismatch, rule: "busy" }, t, NOW)).toMatchObject({ kind: "unconfirmed", reason: "busy" });
  });

  it("a trade key is never sealed to two live runs; revoking a run invalidates any older record sharing its key; a rebooted enclave cannot confirm", async () => {
    const r = await rig();
    const t = await target(r);
    const a = await sealed(r, t);
    // 같은 키(KEY_A)를 살아 있는 다른 실행에 봉인하지 않는다: 한쪽을 철회해도 다른 묶음이 열리는 일을 막는다
    await expect(sealed(r, t, a.ledger, 1, "run_otherrunsharingkeyA", [KEY_A, "c3".repeat(32)])).rejects.toMatchObject({ code: "trade_key_in_other_run" });
    const c = await sealed(r, t, a.ledger, 1, "run_unrelatedkeys000000", ["c3".repeat(32), "d4".repeat(32)]);
    // 이 규칙 전에 저장된 기록처럼 같은 키 실행이 이미 있으면, 철회할 때 함께 무효로 표시한다(방어선 둘째)
    const legacy: RunLedger = { v: 1, runs: { ...c.ledger.runs, run_otherrunsharingkeyA: { ...c.ledger.runs[RUN]!, run_id: "run_otherrunsharingkeyA" } } };
    const start = await startRevoke(legacy, RUN, t, NOW);
    expect(runBlocked(start.ledger, RUN)).toBe(true);
    expect(start.ledger.runs["run_otherrunsharingkeyA"]!.invalidated_by).toBe(RUN);
    // KEY_A를 쓰지 않는 실행은 그대로다
    expect(runBlocked(start.ledger, "run_unrelatedkeys000000")).toBe(false);

    // 재부팅한 enclave(새 부팅): 이 부팅으로 봉인한 묶음이 없으니 확인 응답을 받을 수 없다
    const r2 = { ...r, e: await makeTestEnclaveBoot() };
    const t2 = await target(r2);
    const res = await startRevoke(c.ledger, RUN, t2, NOW);
    expect(res).toMatchObject({ ok: false, reason: "not_sealed_to_this_boot" });
    expect(runBlocked(res.ledger, RUN)).toBe(true);
    // 확인 응답이 다른 부팅 대상으로 오면 받지 않는다
    if (start.ok) {
      const wrongBoot = await handleRevokeResponse(start.ledger, start.attempt, await ack(r, r.e.signPrivate, RUN, 1, start.attempt.nonce), t2, NOW);
      expect(wrongBoot.kind).toBe("unconfirmed");
    }
  });
});
