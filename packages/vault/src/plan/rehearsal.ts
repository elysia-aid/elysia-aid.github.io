import { ARB_VENUE_CAPABILITIES, ARB_VENUES, type ArbMode, type ArbVenue } from "@elysia-aid/shared";
import { base64ToBytes } from "@elysia-aid/shared/enclave";
import { REHEARSAL_OVERRIDE_MODE } from "../enclave/index.js";

/**
 * 로컬 리허설 금고(docs/cex-rehearsal.md). `pnpm rehearsal`이 이 금고를 `vite --mode rehearsal`(개발 서버)로 띄운다. 배포 빌드에는 없다
 * (vite.config.ts가 이 모드의 빌드를 거부하고, 다른 모드에서는 __REHEARSAL__이 null이라 아래 값이 쓰이지 않는다).
 *
 * vite.config.ts가 리허설 enclave가 쓴 파일(REHEARSAL_VAULT_TRUST: 이 컴퓨터에서 만든 로컬 시험 루트 + 리허설 허용 목록)을 넣는다.
 * 이 값은 시험 바꿔 끼우기 경로(봉인 대상의 testTrustRoot·testAllowlist, 허용 목록 관문의 list)로만 쓴다. 증명 문서 검증·허용 목록 대조·
 * 승인 화면은 실제와 같다. 다른 점은 믿는 루트가 AWS Nitro 루트가 아니라 로컬 시험 루트라는 것뿐이다(그래서 테스트넷·가상 거래소 위임장만 쓴다).
 */
export interface RehearsalVaultTrust {
  trustRoot: Uint8Array;
  allowlist: unknown;
}

export function rehearsalVault(): RehearsalVaultTrust | null {
  if (import.meta.env.MODE !== REHEARSAL_OVERRIDE_MODE || __REHEARSAL__ === null) return null;
  return { trustRoot: base64ToBytes(__REHEARSAL__.trust_root_b64), allowlist: __REHEARSAL__.allowlist };
}

/**
 * 리허설 금고가 받지 않는 위임장 값(PR #206 리뷰 7): real 위임장과, 테스트 모드에서 열리지 않는 거래소(실제 Bybit·MEXC 등 기능표 openIn에
 * test가 없는 곳) 다리. 리허설은 테스트넷·가상 거래소에서만 돈다. 걸린 값을 돌려준다(빈 목록 = 통과). 승인 화면·승인 흐름이 생체 인증 전에 막는다
 */
export function rehearsalRealLegs(mode: ArbMode, venues: readonly (string | null | undefined)[]): string[] {
  const isTestVenue = (v: string) => (ARB_VENUES as readonly string[]).includes(v) && ARB_VENUE_CAPABILITIES[v as ArbVenue].openIn.includes("test");
  const out = venues.filter((v): v is string => typeof v === "string" && !isTestVenue(v));
  if (mode !== "test") out.unshift(`mode:${mode}`);
  return out;
}
