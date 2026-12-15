import { z } from "zod";
import { type EnclaveAllowlist, EnclaveAllowlist as EnclaveAllowlistSchema, allowlistChangedSince, allowlistDigest } from "@elysia-aid/shared/enclave";
import builtIn from "@elysia-aid/shared/enclave-allowlist.json";

/**
 * enclave 허용 측정값 목록의 사용자 승인 기록(이슈 #156 할 일 5, E3 운영 리뷰 조건 2·4, 규칙 1 예외 1).
 *
 * - 목록은 금고 빌드에 내장한다(`@elysia-aid/shared/enclave-allowlist.json`). 목록이 바뀌면 새 금고 버전이 나가고,
 *   사용자가 금고에서 다시 승인해야 그 목록의 측정값에 봉인한다.
 * - 승인 기록 = 승인한 목록의 버전·내용 요약값 + **지금까지 승인한 가장 높은 버전**. 가장 높은 버전보다 낮은 목록은
 *   재승인 화면에서도 받지 않는다(E4 결정: 예전 금고 빌드가 다시 배포돼도 철회한 측정값이 봉인 대상으로 돌아오지 않게).
 * - 이 파일은 상태만 계산한다. 화면(E5, #131)은 `allowlistState`가 approval_required이면 목록·변경 이력을 보여 주고
 *   생체 인증 뒤 `approveAllowlist`로 새 기록을 만들어 금고 봉투에 저장한다.
 */

export const AllowlistApprovalRecord = z.strictObject({
  version: z.number().int().min(1),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  /** 지금까지 승인한 가장 높은 목록 버전(되돌리기 거부 기준) */
  highest_version: z.number().int().min(1),
  approved_at_ms: z.number().int().nonnegative(),
});
export type AllowlistApprovalRecord = z.infer<typeof AllowlistApprovalRecord>;

function deepFreeze<T>(v: T): T {
  if (typeof v === "object" && v !== null && !Object.isFrozen(v)) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}
// 내장 목록은 참조로 알아보므로 페이지 안 코드가 내용을 바꾸지 못하게 깊게 얼린다
deepFreeze(builtIn);

/** 금고 빌드에 내장한 목록(형식 검사 전 원본, 얼려 있음) */
export function builtInAllowlist(): unknown {
  return builtIn;
}

/**
 * 시험용 바꿔 끼우기(허용 목록·믿는 루트)를 받는 실행 모드. 금고 빌드(production·development)는 해당하지 않는다.
 * 모드는 호출자가 정하지 않고 빌드가 정한다(`import.meta.env.MODE`, vitest는 "test").
 */
export const TEST_OVERRIDE_MODE = "test";

/**
 * 로컬 리허설 금고의 실행 모드(docs/cex-rehearsal.md). `vite --mode rehearsal`(개발 서버)에서만 나온다: vite.config.ts가 이 모드의 빌드를 거부하므로
 * 배포 빌드(production)에는 없다. 이 모드에서도 시험 바꿔 끼우기(허용 목록·믿는 루트)를 받는다: 리허설 enclave(이 컴퓨터의 프로세스)가 로컬 시험 루트로
 * 만든 증명 문서와 리허설 허용 목록. 증명·허용 목록 검사 자체는 그대로 한다
 */
export const REHEARSAL_OVERRIDE_MODE = "rehearsal";

/** 시험 바꿔 끼우기를 받는 실행 모드인지(vitest "test", 로컬 리허설 개발 서버 "rehearsal"). 금고 빌드(production·development)는 false */
export function overrideModeAllowed(mode: string): boolean {
  return mode === TEST_OVERRIDE_MODE || mode === REHEARSAL_OVERRIDE_MODE;
}

/**
 * 쓸 허용 목록을 정한다(운영 리뷰 반영: E3 운영 조건 4 "금고에 내장"을 코드로 강제).
 * - 넘기지 않았거나 내장 목록 그 자체면 내장 목록.
 * - 그 밖의 목록은 시험 모드에서만 받는다. 금고 빌드에서는 서버·화면이 준 목록을 봉인·승인 근거로 쓰지 않는다.
 * mode는 시험에서 금고 빌드 동작을 확인하려고 받는다. 금고 코드는 이 함수를 `import.meta.env.MODE`로만 부른다.
 */
export function resolveAllowlist(given: unknown, mode: string): { ok: true; list: unknown } | { ok: false; detail: string } {
  if (given === undefined || given === builtIn) return { ok: true, list: builtIn };
  if (overrideModeAllowed(mode)) return { ok: true, list: given };
  return { ok: false, detail: "only the allowlist built into this vault is accepted" };
}

export type AllowlistState =
  /** 승인한 목록과 같다. 봉인 판단은 이 목록으로 canSealTo */
  | { state: "ready"; list: EnclaveAllowlist; record: AllowlistApprovalRecord }
  /** 승인 기록이 없거나 목록이 바뀌었다. 사용자가 새 목록을 승인하기 전에는 봉인하지 않는다 */
  | { state: "approval_required"; list: EnclaveAllowlist; reason: "never_approved" | "list_changed"; approved_version: number | null }
  /**
   * 받을 수 없다: 목록 형식 오류, 승인한 가장 높은 버전보다 낮은 목록(되돌리기), 또는 저장된 승인 기록을 읽을 수 없음
   * (record_invalid: "승인 없음"으로 다루면 가장 높은 버전이 0으로 돌아가 되돌리기 거부가 풀리므로 막는다. 해제는 사람이 기록을 명시적으로 지운 뒤 null로 다시 승인)
   */
  | { state: "refused"; reason: "list_invalid" | "downgrade" | "record_invalid" | "not_built_in"; detail: string };

/** 승인 기록을 읽는다. 모양이 틀리면 null */
export function readApprovalRecord(raw: unknown): AllowlistApprovalRecord | null {
  const p = AllowlistApprovalRecord.safeParse(raw);
  if (!p.success || p.data.highest_version < p.data.version) return null;
  return p.data;
}

/**
 * 목록과 승인 기록으로 지금 봉인할 수 있는 상태인지. rawList를 넘기지 않으면 내장 목록을 쓴다.
 * 금고 빌드에서 내장 목록이 아닌 목록을 넘기면 refused/not_built_in.
 */
export function allowlistState(rawList: unknown, rawRecord: unknown): AllowlistState {
  const resolved = resolveAllowlist(rawList, import.meta.env.MODE);
  if (!resolved.ok) return { state: "refused", reason: "not_built_in", detail: resolved.detail };
  const parsed = EnclaveAllowlistSchema.safeParse(resolved.list);
  if (!parsed.success) return { state: "refused", reason: "list_invalid", detail: parsed.error.issues[0]?.message ?? "invalid allowlist" };
  const list = parsed.data;
  const record = rawRecord === null || rawRecord === undefined ? null : readApprovalRecord(rawRecord);
  if (record === null && rawRecord !== null && rawRecord !== undefined) {
    return { state: "refused", reason: "record_invalid", detail: "the stored allowlist approval record is unreadable" };
  }
  if (record && list.version < record.highest_version) {
    return { state: "refused", reason: "downgrade", detail: `allowlist version ${list.version} is below the highest approved version ${record.highest_version}` };
  }
  if (!record) return { state: "approval_required", list, reason: "never_approved", approved_version: null };
  if (allowlistChangedSince(list, { version: record.version, digest: record.digest })) {
    return { state: "approval_required", list, reason: "list_changed", approved_version: record.version };
  }
  return { state: "ready", list, record };
}

export class AllowlistApprovalError extends Error {
  constructor(
    readonly code: "list_invalid" | "downgrade" | "record_invalid" | "not_built_in",
    message: string,
  ) {
    super(message);
    this.name = "AllowlistApprovalError";
  }
}

/**
 * 사용자가 금고에서(생체 인증 뒤) 목록을 승인했을 때의 새 기록. 형식 오류·되돌리기는 거부한다.
 * 가장 높은 버전은 줄어들지 않는다.
 */
export function approveAllowlist(rawList: unknown, rawRecord: unknown, nowMs: number): AllowlistApprovalRecord {
  const st = allowlistState(rawList, rawRecord);
  if (st.state === "refused") throw new AllowlistApprovalError(st.reason, st.detail);
  const prev = rawRecord === null || rawRecord === undefined ? null : readApprovalRecord(rawRecord);
  return {
    version: st.list.version,
    digest: allowlistDigest(st.list),
    highest_version: Math.max(st.list.version, prev?.highest_version ?? 0),
    approved_at_ms: Math.floor(nowMs),
  };
}
