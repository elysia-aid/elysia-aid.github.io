import type { VaultRecord } from "../envelope.js";
import { unb64u } from "../b64.js";
import { evaluatePrf } from "../passkey.js";
import { serverAidMode } from "../server-env.js";
import { loadAllowlistApprovalRaw, loadPacificaMainnetKey, loadPhoenixDelegateKey, loadPlanBookRaw, saveAllowlistApprovalRaw, savePlanBookRaw } from "../store.js";
import type { ArbPlanApi } from "./api.js";
import { defaultFeeSolSender } from "./fee-sol.js";
import { makeAllowlistGate, type PlanAllowlistGate } from "./allowlist-gate.js";
import type { PlanDeps } from "./flow.js";
import { emptyBook, PlanBook, type PlanStore } from "./state.js";
import { attestedSealTarget } from "./target.js";

/**
 * 금고 앱에서 계획 화면이 쓰는 의존성(이슈 #131). 시험은 이 파일을 쓰지 않고 PlanDeps를 직접 만든다(가짜 enclave·가짜 Phantom).
 *
 * - 위임장 모드는 이 금고 빌드에 고정한 test다(PLAN_MODE). 서버가 알리는 모드는 인증 없는 표시값이라 위임장 mode의 근거로 쓰지 않는다.
 *   test 위임장은 기능표상 가상 거래소·테스트넷 다리로만 대응되므로(scope.ts VENUE_MAP) "실제 자금 아님" 표시가 서버 값과 상관없이 사실이다.
 *   실제 모드를 열려면 이 상수를 바꾸는 빌드 변경(E6, 사람 리뷰)이 필요하다.
 * - 연결된 거래소(E-4): Phoenix는 이 금고에 저장한 위임 키의 메인 지갑, Pacifica는 메인넷 agent 키(수동 거래만 열림, 자동 레그는 E8 전까지 막힘),
 *   가상 거래소는 개발·테스트 모드 서버일 때.
 * - 거래소 포지션 조회 경로는 아직 없다(positions 없음 → 재봉인은 이유를 보이고 막힌다).
 */

/** 이 금고 빌드의 위임장 모드(빌드 고정, 규칙 11). 실제 모드는 E6에서 사람이 바꾼다 */
export const PLAN_MODE = "test" as const;

/** IndexedDB 계획 기록. 읽을 수 없는 기록은 빈 기록으로 다루지 않고 예외(철회 비밀을 덮어쓰지 않게) */
export function idbPlanStore(): PlanStore {
  return {
    async load() {
      const raw = await loadPlanBookRaw();
      if (raw === undefined || raw === null) return emptyBook();
      return PlanBook.parse(raw);
    },
    async save(b) {
      await savePlanBookRaw(PlanBook.parse(b));
    },
  };
}

/** 허용 측정값 목록 승인(금고 내장 목록, plan/allowlist-gate.ts). 승인 기록을 미리 읽어 두고 화면은 동기적으로 묻는다 */
export function idbAllowlistGate(): Promise<PlanAllowlistGate> {
  return makeAllowlistGate({ load: loadAllowlistApprovalRaw, save: saveAllowlistApprovalRaw });
}

export async function appPlanDeps(record: VaultRecord, api: ArbPlanApi, now: () => number = Date.now): Promise<PlanDeps> {
  // 가상 거래소 다리를 보일지만 서버 모드(인증 없는 표시값)로 정한다. 위임장 mode는 아래 PLAN_MODE(빌드 고정)다
  const test = serverAidMode() === "test";
  const [phx, pac, gate] = await Promise.all([loadPhoenixDelegateKey(), loadPacificaMainnetKey(), idbAllowlistGate()]);
  return {
    api,
    target: attestedSealTarget({ relay: api, loadApproval: loadAllowlistApprovalRaw }),
    // 실행 스위치는 금고 빌드에 없다(메인넷 SOL 전송 코드는 E6). 그래서 언제나 닫힘
    feeSol: defaultFeeSolSender({ aidMode: test ? "test" : "production", liveSwitch: false }),
    unlock: () => evaluatePrf(record.credential_id, unb64u(record.prf_salt), record.meta.rp_id),
    binding: { user_id: record.user_id, credential_id: record.credential_id, prf_salt: record.prf_salt },
    store: idbPlanStore(),
    mode: PLAN_MODE,
    connected: {
      phoenix: phx ? { authority: phx.authority } : null,
      pacifica: pac !== null,
      // 가상 거래소 다리는 개발·테스트 모드 서버에서만
      virtual: test,
    },
    now,
    allowlist: gate,
  };
}
