import { z } from "zod";

/**
 * 금고의 실행 기록(이슈 #156, E2 운영 리뷰 넘김 조건 2·3). 실행(run_id)마다 봉인한 묶음(일련번호·부팅·철회 비밀)과 철회 상태를 둔다.
 *
 * - **철회 비밀(revoke_secret)이 들어 있으므로 금고 봉투(패스키 암호화) 안에만 저장한다.** 화면·로그·서버로 내보내지 않는다
 *   (저장은 화면 쪽 E5가 한다. 이 파일은 바꿀 수 없는 값으로 새 기록을 돌려주는 순수 함수뿐이다).
 * - 철회는 실행 단위다. 철회를 시작하면(확인 전이라도) 그 실행의 봉인 묶음은 모두 무효로 다루고 새로 봉인하지 않는다.
 *   같은 거래 전용 키로 봉인해 두고 아직 쓰지 않은 **다른 실행**의 묶음도 함께 무효로 다룬다(enclave는 키당 활성 위임장 하나라
 *   그 묶음을 열면 철회한 키로 다시 거래가 시작되기 때문이다). 거래 키 자체는 저장하지 않고 SHA-256 요약값만 둔다.
 */

const Hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const RunId = z.string().regex(/^[\x21-\x7e]{1,80}$/);

export const RunSeal = z.strictObject({
  serial: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  boot_id: z.string().regex(/^[0-9a-f]{32}$/),
  /** 이 묶음에 넣은 철회 비밀(32바이트 hex). 봉투 밖으로 내보내지 않는다 */
  revoke_secret: Hex32,
  /** 다리별 거래 전용 키의 SHA-256(hex). 키 자체는 두지 않는다 */
  trade_key_ids: z.tuple([Hex32, Hex32]),
  sealed_at_ms: z.number().int().nonnegative(),
});
export type RunSeal = z.infer<typeof RunSeal>;

export const RunRevoke = z.strictObject({
  /** requested: 철회 요청을 시작함(enclave 서명 확인 전). confirmed: 증명에 묶인 키로 서명한 확인 응답을 받음 */
  state: z.enum(["requested", "confirmed"]),
  requested_at_ms: z.number().int().nonnegative(),
  confirmed: z.strictObject({ boot_id: z.string().regex(/^[0-9a-f]{32}$/), serial: z.number().int().min(1), revoked_at_s: z.number().int().nonnegative() }).nullable(),
});

export const RunRecord = z.strictObject({
  run_id: RunId,
  seals: z.array(RunSeal).max(256), // MAX_SEALS_PER_RUN
  revoke: RunRevoke.nullable(),
  /** 같은 거래 키를 쓰던 다른 실행이 철회되어 함께 무효가 됨(그 실행 run_id) */
  invalidated_by: RunId.nullable(),
});
export type RunRecord = z.infer<typeof RunRecord>;

export const RunLedger = z.strictObject({ v: z.literal(1), runs: z.record(RunId, RunRecord) });
export type RunLedger = z.infer<typeof RunLedger>;

export function emptyLedger(): RunLedger {
  return { v: 1, runs: {} };
}

/** 저장된 기록을 읽는다. 모양이 틀리면 예외(금고는 이때 봉인·철회를 진행하지 않는다) */
export function readLedger(raw: unknown): RunLedger {
  return RunLedger.parse(raw);
}

export function runRecord(ledger: RunLedger, runId: string): RunRecord | null {
  return Object.prototype.hasOwnProperty.call(ledger.runs, runId) ? ledger.runs[runId]! : null;
}

/** 이 실행으로는 더 봉인·전달하지 않는다(철회 시작·확인, 또는 같은 키 실행의 철회로 무효) */
export function runBlocked(ledger: RunLedger, runId: string): boolean {
  const r = runRecord(ledger, runId);
  return r !== null && (r.revoke !== null || r.invalidated_by !== null);
}

/** 한 실행에 남기는 봉인 기록 상한(넘으면 봉인을 거부한다. 기록 형식이 깨지지 않게) */
export const MAX_SEALS_PER_RUN = 256;

/**
 * 같은 거래 키(요약값)를 쓰는, 아직 살아 있는(철회·무효가 아닌) 다른 실행. 있으면 봉인하지 않는다(리뷰 반영):
 * enclave는 철회를 run_id로만 기억하므로, 같은 키를 두 실행에 봉인해 두면 한쪽을 철회해도 다른 쪽 묶음이 열려
 * 철회한 키로 거래가 다시 시작될 수 있다. 금고가 같은 키를 동시에 두 실행에 봉인하지 않으면 그런 묶음이 생기지 않는다.
 */
export function runsSharingKeys(ledger: RunLedger, runId: string, keyIds: readonly string[]): string[] {
  const keys = new Set(keyIds);
  return Object.entries(ledger.runs)
    .filter(([id, r]) => id !== runId && r.revoke === null && r.invalidated_by === null && r.seals.some((s) => s.trade_key_ids.some((k) => keys.has(k))))
    .map(([id]) => id);
}

/** 봉인 기록을 더한 새 기록 */
export function withSeal(ledger: RunLedger, runId: string, seal: RunSeal): RunLedger {
  const prev = runRecord(ledger, runId) ?? { run_id: runId, seals: [], revoke: null, invalidated_by: null };
  if (prev.seals.length >= MAX_SEALS_PER_RUN) throw new Error("run seal record is full");
  return { v: 1, runs: { ...ledger.runs, [runId]: { ...prev, seals: [...prev.seals, seal] } } };
}

/**
 * 철회를 시작한 새 기록: 그 실행을 requested로, 같은 거래 키를 쓴 다른 실행(아직 철회되지 않은)을 invalidated_by로 표시한다.
 * invalidated_by는 **금고 쪽 표시일 뿐 enclave가 강제하지 않는다**(그 실행에는 철회가 전달되지 않는다). 그런 묶음이 생기지 않게
 * 막는 것은 봉인 때의 `runsSharingKeys` 검사다.
 * 이미 철회가 시작됐으면 상태를 그대로 둔다(확인됨을 되돌리지 않는다).
 */
export function withRevokeRequested(ledger: RunLedger, runId: string, nowMs: number): RunLedger {
  const rec = runRecord(ledger, runId) ?? { run_id: runId, seals: [], revoke: null, invalidated_by: null };
  const runs: Record<string, RunRecord> = { ...ledger.runs, [runId]: rec.revoke ? rec : { ...rec, revoke: { state: "requested", requested_at_ms: Math.floor(nowMs), confirmed: null } } };
  const keys = new Set(rec.seals.flatMap((s) => s.trade_key_ids));
  for (const [id, other] of Object.entries(ledger.runs)) {
    if (id === runId || other.revoke !== null || other.invalidated_by !== null) continue;
    if (other.seals.some((s) => s.trade_key_ids.some((k) => keys.has(k)))) runs[id] = { ...other, invalidated_by: runId };
  }
  return { v: 1, runs };
}

/** 확인 응답을 받은 새 기록 */
export function withRevokeConfirmed(ledger: RunLedger, runId: string, ack: { boot_id: string; serial: number; revoked_at_s: number }, nowMs: number): RunLedger {
  const base = withRevokeRequested(ledger, runId, nowMs);
  const rec = base.runs[runId]!;
  return { v: 1, runs: { ...base.runs, [runId]: { ...rec, revoke: { state: "confirmed", requested_at_ms: rec.revoke!.requested_at_ms, confirmed: { ...ack } } } } };
}
