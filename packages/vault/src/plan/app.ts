import type { VaultRecord } from "../envelope.js";
import { unb64u } from "../b64.js";
import { builtInAllowlist } from "../enclave/allowlist-approval.js";
import { evaluatePrf } from "../passkey.js";
import { serverAidMode } from "../server-env.js";
import { loadAllowlistApprovalRaw, loadPacificaMainnetKey, loadPhoenixDelegateKey, loadPlanBookRaw, saveAllowlistApprovalRaw, savePlanBookRaw } from "../store.js";
import type { ArbPlanApi } from "./api.js";
import { defaultFeeSolSender, type FeeSolWalletStart } from "./fee-sol.js";
import { makeAllowlistGate, type PlanAllowlistGate } from "./allowlist-gate.js";
import { completePlanFeeSol, planFeeSolCheck, type PlanDeps } from "./flow.js";
import { idbPhantomStore, startPhantomPlanFeeSol, type PlanFeeSolReturn } from "../phoenix/phantom-flow.js";
import { phoenixKeyBinding } from "../phoenix/sealed-key.js";
import type { PhantomRelayApi } from "../solana/phantom-relay-api.js";
import { PLAN_LIVE_SWITCH, selectPlanMode } from "./live-switch.js";
import { rehearsalVault } from "./rehearsal.js";
import { emptyBook, PlanBook, type PlanStore } from "./state.js";
import { attestedSealTarget } from "./target.js";

/**
 * 금고 앱에서 계획 화면이 쓰는 의존성(이슈 #131, #180). 시험은 이 파일을 쓰지 않고 PlanDeps를 직접 만든다(가짜 enclave·가짜 Phantom).
 *
 * - 위임장 모드는 selectPlanMode(plan/live-switch.ts)로 정한다: 빌드 고정 실행 스위치(PLAN_LIVE_SWITCH, 꺼짐) + 서버 실제 모드 +
 *   내장 허용 목록의 real 항목이 모두 맞을 때만 real, 아니면 test. 스위치가 꺼져 있는 지금 빌드에서는 서버가 무엇을 알리든 test다.
 *   test 위임장은 기능표상 가상 거래소·테스트넷 다리로만 대응되므로(scope.ts VENUE_MAP) "실제 자금 아님" 표시가 서버 값과 상관없이 사실이다.
 * - 수수료 SOL: 메인넷 보내기는 위임장 모드 real + 스위치일 때만 Phantom에 요청한다(fee-sol.ts mainnetFeeSolAllowed). 지금은 닫힘.
 * - 연결된 거래소(E-4): Phoenix는 이 금고에 저장한 위임 키의 메인 지갑, Pacifica는 메인넷 agent 키(수동 거래만 열림, 자동 레그는 E8 전까지 막힘),
 *   가상 거래소는 test 위임장이고 개발·테스트 모드 서버일 때만(real 위임장에는 실제 다리만). Bybit·MEXC는 승인 화면의 키 입력으로 연다.
 * - 거래소 포지션 조회 경로는 아직 없다(positions 없음 → 재봉인은 이유를 보이고 막힌다).
 */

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
export function idbAllowlistGate(list?: unknown): Promise<PlanAllowlistGate> {
  return makeAllowlistGate({ ...(list !== undefined ? { list } : {}), load: loadAllowlistApprovalRaw, save: saveAllowlistApprovalRaw });
}

/**
 * 메인넷 수수료 SOL을 Phantom으로 요청하는 함수(#180). 부르는 쪽(defaultFeeSolSender)이 스위치를 먼저 확인하므로
 * 스위치가 꺼진 지금 빌드에서는 불리지 않는다. 서버에 준비 경로가 없으면(#158 전) 실패로 끝난다.
 */
export function appFeeSolWallet(record: VaultRecord, api: ArbPlanApi, relay: PhantomRelayApi | null): FeeSolWalletStart {
  return (req) => {
    if (!api.feeSolPrepare) return Promise.reject(new Error("fee_sol_prepare_unavailable"));
    const prepare = api.feeSolPrepare.bind(api);
    return startPhantomPlanFeeSol(req, prepare, { store: idbPhantomStore(), binding: phoenixKeyBinding(record), base: `${location.origin}${location.pathname}`, relay, now: Date.now });
  };
}

/** Phantom 마무리 화면이 계획 수수료 SOL 요청을 마무리할 때 쓰는 계획 쪽 함수(#180) */
export function appPlanFeeSolReturn(deps: PlanDeps): PlanFeeSolReturn {
  return {
    check: (p) => planFeeSolCheck(p, deps),
    complete: (p, send) => completePlanFeeSol(p, send, deps),
    submit: (body) => {
      if (!deps.api.feeSolSubmit) return Promise.reject(new Error("fee_sol_submit_unavailable"));
      return deps.api.feeSolSubmit(body);
    },
  };
}

export async function appPlanDeps(record: VaultRecord, api: ArbPlanApi, now: () => number = Date.now, wallet: FeeSolWalletStart | null = null): Promise<PlanDeps> {
  const server = serverAidMode();
  // 로컬 리허설 금고(vite --mode rehearsal)만: 리허설 enclave의 로컬 시험 루트·리허설 허용 목록(plan/rehearsal.ts). 그 밖은 null
  const rehearsal = rehearsalVault();
  // 위임장 모드: 빌드 고정 스위치가 첫 관문이다(꺼져 있으면 서버 값과 상관없이 test).
  // 리허설 금고는 스위치·서버 값과 상관없이 언제나 test이고 실행 스위치도 끈다(실제 거래소 다리를 열지 않는다, PR #206 리뷰 7)
  const liveSwitch = rehearsal ? false : PLAN_LIVE_SWITCH;
  const mode = rehearsal ? "test" : selectPlanMode({ liveSwitch, serverMode: server, allowlist: builtInAllowlist() });
  const [phx, pac, gate] = await Promise.all([loadPhoenixDelegateKey(), loadPacificaMainnetKey(), idbAllowlistGate(rehearsal?.allowlist)]);
  return {
    api,
    target: attestedSealTarget({ relay: api, loadApproval: loadAllowlistApprovalRaw, ...(rehearsal ? { testAllowlist: rehearsal.allowlist, testTrustRoot: rehearsal.trustRoot } : {}) }),
    feeSol: defaultFeeSolSender({ mode, liveSwitch }, wallet),
    unlock: () => evaluatePrf(record.credential_id, unb64u(record.prf_salt), record.meta.rp_id),
    binding: { user_id: record.user_id, credential_id: record.credential_id, prf_salt: record.prf_salt },
    store: idbPlanStore(),
    mode,
    liveSwitch,
    rehearsal: rehearsal !== null,
    connected: {
      phoenix: phx ? { authority: phx.authority } : null,
      pacifica: pac !== null,
      // 가상 거래소 다리는 test 위임장이고 개발·테스트 모드 서버일 때만
      virtual: mode === "test" && server === "test",
      // Bybit·MEXC: 키를 미리 저장하지 않고 승인 화면에서 사용자가 넣고 탐침으로 확인한다(plan/cex-keys.ts). 모드별 대응은 scope.ts VENUE_MAP
      bybit: true,
      mexc: true,
    },
    now,
    allowlist: gate,
  };
}
