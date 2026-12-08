import { verifyRevokeAckFor } from "@elysia-aid/shared";
import { EnclaveResponse, type EnclaveRevokeRequest, bytesToHex, revokeMacMessage } from "@elysia-aid/shared/enclave";
import { randomBytes } from "../b64.js";
import { isVerifiedSealTarget, type SealTarget } from "./attest.js";
import { MAX_SEALS_PER_RUN, type RunLedger, type RunSeal, runRecord, withRevokeConfirmed, withRevokeRequested } from "./ledger.js";

/**
 * 위임 철회(이슈 #156, E2 운영 리뷰 넘김 조건 1~3, 규칙 12 "언제든 철회").
 *
 * - 철회 요청 = { run_id, serial, nonce(철회마다 새 32바이트), mac = HMAC-SHA256(그 묶음의 revoke_secret, revokeMacMessage) }.
 * - 일련번호는 enclave가 지금 연 위임장의 것과 정확히 같아야 한다. 금고는 그 실행에 **이번 부팅으로** 봉인한 가장 큰 일련번호부터
 *   보내고, `revoke_serial_mismatch`면 그다음 작은 일련번호(그 묶음의 비밀)로 새 nonce를 붙여 다시 보낸다.
 *   (가장 큰 일련번호의 묶음이 아직 열리지 않았으면 enclave는 그 전 묶음을 쥐고 있다)
 * - 철회를 시작하는 순간 그 실행과 같은 거래 키를 쓴 다른 실행의 묶음을 금고에서 무효로 표시한다(ledger.ts).
 * - **확인**: 응답 서명은 증명에 묶인 서명 공개키(SealTarget.sign_public_key)로만 검증한다(`verifyRevokeAckFor`:
 *   형식·run_id·serial·nonce·boot_id·영수증 run_id/serial·서명). 이것을 통과해야만 confirmed다. 그 밖(거부, 서명 없는 응답, 모양 오류)은
 *   unconfirmed로 돌려주고 금고 화면(E5)이 "철회 확인 안 됨"을 보여 준다.
 */

/** 같은 실행에 보낼 철회 요청 상한: 이번 부팅의 일련번호 후보 전부(봉인 기록 상한) + nonce 재시도 여유 */
export const MAX_REVOKE_ATTEMPTS = MAX_SEALS_PER_RUN + 8;

export interface RevokeAttempt {
  readonly run_id: string;
  readonly serial: number;
  readonly nonce: string;
  readonly boot_id: string;
  /** enclave에 보낼 요청 본문(그대로 전달) */
  readonly wire: { readonly v: 1; readonly id: string; readonly type: "revoke"; readonly revoke: EnclaveRevokeRequest };
  /** 아직 시도하지 않은 작은 일련번호들(내림차순) */
  readonly remaining: readonly number[];
  readonly attempt: number;
}

export type RevokeStart =
  | { ok: true; ledger: RunLedger; attempt: RevokeAttempt }
  /** 이 부팅으로 봉인한 묶음이 없다(재부팅 등). 금고 기록은 철회 시작으로 표시하지만 enclave 확인은 받을 수 없다 */
  | { ok: false; ledger: RunLedger; reason: "target_unverified" | "not_sealed_to_this_boot" };

export type RevokeOutcome =
  | { kind: "confirmed"; ledger: RunLedger; ack: { boot_id: string; serial: number; revoked_at_s: number } }
  | { kind: "retry"; ledger: RunLedger; attempt: RevokeAttempt }
  | { kind: "unconfirmed"; ledger: RunLedger; reason: string };

const enc = new TextEncoder();

async function mac(secretHex: string, message: string): Promise<string> {
  const raw = new Uint8Array(secretHex.length / 2);
  for (let i = 0; i < raw.length; i++) raw[i] = parseInt(secretHex.slice(i * 2, i * 2 + 2), 16);
  try {
    const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return bytesToHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message))));
  } finally {
    raw.fill(0);
  }
}

/** 이 부팅으로 봉인한 묶음(일련번호마다 가장 나중 것), 일련번호 내림차순 */
function candidates(seals: readonly RunSeal[], bootId: string): Map<number, RunSeal> {
  const out = new Map<number, RunSeal>();
  for (const s of [...seals].filter((x) => x.boot_id === bootId).sort((a, b) => b.serial - a.serial || b.sealed_at_ms - a.sealed_at_ms)) {
    if (!out.has(s.serial)) out.set(s.serial, s);
  }
  return out;
}

async function makeAttempt(runId: string, seal: RunSeal, bootId: string, remaining: number[], attempt: number): Promise<RevokeAttempt> {
  const nonce = bytesToHex(randomBytes(32));
  const req: EnclaveRevokeRequest = { run_id: runId, serial: seal.serial, nonce, mac: await mac(seal.revoke_secret, revokeMacMessage(runId, seal.serial, nonce)) };
  return Object.freeze({
    run_id: runId,
    serial: seal.serial,
    nonce,
    boot_id: bootId,
    wire: Object.freeze({ v: 1 as const, id: `revoke-${nonce.slice(0, 16)}`, type: "revoke" as const, revoke: Object.freeze(req) }),
    remaining: Object.freeze([...remaining]),
    attempt,
  });
}

/** 철회를 시작한다. 금고 기록은 이 순간부터 그 실행(과 같은 키 실행)을 무효로 다룬다 */
export async function startRevoke(ledger: RunLedger, runId: string, target: SealTarget, nowMs: number): Promise<RevokeStart> {
  const next = withRevokeRequested(ledger, runId, nowMs);
  if (!isVerifiedSealTarget(target)) return { ok: false, ledger: next, reason: "target_unverified" };
  const rec = runRecord(next, runId);
  const c = candidates(rec?.seals ?? [], target.boot_id);
  const serials = [...c.keys()];
  if (serials.length === 0) return { ok: false, ledger: next, reason: "not_sealed_to_this_boot" };
  return { ok: true, ledger: next, attempt: await makeAttempt(runId, c.get(serials[0]!)!, target.boot_id, serials.slice(1), 1) };
}

/** enclave 응답을 처리한다. confirmed는 증명에 묶인 서명 키로 검증한 확인 응답일 때만이다 */
export async function handleRevokeResponse(ledger: RunLedger, attempt: RevokeAttempt, response: unknown, target: SealTarget, nowMs: number): Promise<RevokeOutcome> {
  if (!isVerifiedSealTarget(target) || target.boot_id !== attempt.boot_id) return { kind: "unconfirmed", ledger, reason: "target_unverified" };
  const parsed = EnclaveResponse.safeParse(response);
  if (!parsed.success) return { kind: "unconfirmed", ledger, reason: "response_invalid" };
  const r = parsed.data;
  if (r.ok) {
    if (r.type !== "revoke" || !("result" in r)) return { kind: "unconfirmed", ledger, reason: "response_invalid" };
    const expected = { run_id: attempt.run_id, serial: attempt.serial, nonce: attempt.nonce, boot_id: target.boot_id };
    if (!(await verifyRevokeAckFor(target.sign_public_key, r.result, expected))) return { kind: "unconfirmed", ledger, reason: "ack_invalid" };
    const ack = r.result as { ack: { revoked_at_s: number } };
    const info = { boot_id: target.boot_id, serial: attempt.serial, revoked_at_s: ack.ack.revoked_at_s };
    return { kind: "confirmed", ledger: withRevokeConfirmed(ledger, attempt.run_id, info, nowMs), ack: info };
  }
  const rule = r.code === "refused" ? (r.rule ?? "") : r.code;
  if (attempt.attempt >= MAX_REVOKE_ATTEMPTS) return { kind: "unconfirmed", ledger, reason: `too_many_attempts:${rule}` };
  const c = candidates(runRecord(ledger, attempt.run_id)?.seals ?? [], target.boot_id);
  if (rule === "revoke_serial_mismatch" && attempt.remaining.length > 0) {
    const [serial, ...rest] = attempt.remaining;
    const seal = c.get(serial!);
    if (seal) return { kind: "retry", ledger, attempt: await makeAttempt(attempt.run_id, seal, target.boot_id, rest, attempt.attempt + 1) };
  }
  if (rule === "revoke_nonce_reused") {
    const seal = c.get(attempt.serial);
    if (seal) return { kind: "retry", ledger, attempt: await makeAttempt(attempt.run_id, seal, target.boot_id, [...attempt.remaining], attempt.attempt + 1) };
  }
  return { kind: "unconfirmed", ledger, reason: rule || "refused" };
}
