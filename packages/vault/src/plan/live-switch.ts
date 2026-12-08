import { EnclaveAllowlist } from "@elysia-aid/shared/enclave";
import type { ArbMode } from "@elysia-aid/shared";

/**
 * 자동 실행의 실제 모드 스위치(#180, E6 실전 준비. 사용자 결정 2026-12-09: 코드는 만들어 두고 스위치는 꺼 둔다).
 *
 * 위임장 모드(selectPlanMode)는 아래 셋이 **모두** 맞을 때만 real이다. 하나라도 아니면 test(막는 쪽, 규칙 11·12).
 *   1. 이 금고 빌드에 고정한 실행 스위치(PLAN_LIVE_SWITCH)가 켜져 있다. 빌드 상수라 서버·화면·저장소가 바꿀 수 없다.
 *   2. 서버가 실제 모드(real)라고 알린다. 인증 없는 표시값이라 **단독 근거가 아니다**(1이 꺼져 있으면 무엇을 알려도 test).
 *   3. 금고에 내장한 허용 측정값 목록에 real 빌드 항목이 하나 이상 있다(목록 형식이 틀리면 없는 것으로 본다).
 *
 * 메인넷 수수료 SOL 보내기도 같은 스위치를 본다(fee-sol.ts mainnetFeeSolAllowed: 위임장 모드 real + 스위치).
 * 스위치를 켜는 것은 규칙 1 예외 1의 조건(진짜 enclave 증명의 금고 검증 #172 후속, 독립 재현 #155, 서버 중계 #158, 사람 확인)을
 * 모두 갖춘 뒤 **사람이 리뷰하는 빌드 변경**으로만 한다. 개발 에이전트는 켜지 않는다.
 */

/** 이 금고 빌드의 자동 실행 실제 모드 스위치. 꺼짐(false)이 기본이고 이 값을 바꾸는 PR은 사람이 리뷰한다 */
export const PLAN_LIVE_SWITCH: boolean = false;

/** 내장 허용 목록에 real 빌드 항목이 있는지. 형식이 틀리거나 없으면 false(막는 쪽) */
export function allowlistHasRealEntry(list: unknown): boolean {
  const parsed = EnclaveAllowlist.safeParse(list);
  if (!parsed.success) return false;
  return parsed.data.entries.some((e) => e.build === "real");
}

export interface PlanModeEnv {
  /** 빌드 고정 스위치. 앱은 PLAN_LIVE_SWITCH만 넣는다(시험에서만 다른 값을 주입한다) */
  liveSwitch: boolean;
  /** 서버가 알린 모드(표시값, 인증 없음). 받지 못했으면 null */
  serverMode: "real" | "test" | null;
  /** 금고 내장 허용 측정값 목록(형식 검사 전 원본) */
  allowlist: unknown;
}

/** 위임장 모드: 세 조건이 모두 맞을 때만 real, 아니면 test */
export function selectPlanMode(env: PlanModeEnv): ArbMode {
  if (env.liveSwitch !== true) return "test";
  if (env.serverMode !== "real") return "test";
  if (!allowlistHasRealEntry(env.allowlist)) return "test";
  return "real";
}
