import { allowlistDigest, type EnclaveAllowlist } from "@elysia-aid/shared/enclave";
import { allowlistState, approveAllowlist } from "../enclave/index.js";

/**
 * 계획 승인 화면의 허용 측정값 목록 재승인 관문(#131 운영 결정 1번, 사용자 2026-12-09).
 *
 * - 목록이 바뀌었거나 이 금고에서 승인한 적이 없으면, **같은 승인 화면에** 새 목록 항목(버전·빌드 커밋·측정값 요약)과 변경 이력을 보이고
 *   계획 승인과 **같은 생체 인증 1회**로 승인한다. 목록·이력을 보이지 못하면 승인 버튼을 열지 않는다(화면).
 * - 승인은 화면에 보인 목록(버전·요약값)과 지금 목록이 같을 때만 저장한다. 다르면 거부해 화면을 다시 그리게 한다.
 * - 이 관문과 별개로 봉인 대상(plan/target.ts)도 승인 기록을 다시 읽어, 승인 없는 새 측정값에는 봉인하지 않는다.
 * - 목록은 금고 내장 목록이다(시험 모드에서만 바꿔 끼운다, enclave/allowlist-approval.ts resolveAllowlist).
 */

export interface AllowlistReview {
  list: EnclaveAllowlist;
  digest: string;
  reason: "never_approved" | "list_changed";
  /** 이전에 승인한 목록 버전(처음이면 null) */
  approved_version: number | null;
}

export interface PlanAllowlistGate {
  /** 승인이 필요하면 화면에 보일 목록·이력, 아니면 null(승인됨, 또는 거부 상태 — 거부면 봉인 대상이 막는다) */
  pending(): AllowlistReview | null;
  /** 화면에 보인 목록(shown)을 승인 기록으로 저장한다. 생체 인증 뒤에만 부른다. 지금 목록과 다르면 예외 */
  approve(nowMs: number, shown: { version: number; digest: string }): Promise<void>;
}

export class AllowlistShownMismatchError extends Error {
  constructor() {
    super("allowlist_shown_mismatch");
    this.name = "AllowlistShownMismatchError";
  }
}

/** 승인 기록 저장소(금고: IndexedDB, 시험: 메모리)로 관문을 만든다. list를 넘기지 않으면 내장 목록 */
export async function makeAllowlistGate(o: { list?: unknown; load: () => Promise<unknown>; save: (rec: unknown) => Promise<void> }): Promise<PlanAllowlistGate> {
  let rec = await o.load();
  const pending = (): AllowlistReview | null => {
    const st = allowlistState(o.list, rec);
    if (st.state !== "approval_required") return null;
    return { list: st.list, digest: allowlistDigest(st.list), reason: st.reason, approved_version: st.approved_version };
  };
  return {
    pending,
    async approve(nowMs, shown) {
      // 저장소를 다시 읽고 계산한다(다른 탭·다른 빌드가 더 높은 버전을 승인했으면 그 기록을 기준으로: 최고 승인 버전을 낮추지 않는다, #131 리뷰)
      rec = await o.load();
      const p = pending();
      if (!p || p.list.version !== shown.version || p.digest !== shown.digest) throw new AllowlistShownMismatchError();
      const next = approveAllowlist(o.list, rec, nowMs);
      await o.save(next);
      rec = next;
    },
  };
}
