import type { KeyPurpose } from "./envelope.js";
import type { VaultExchange } from "./signing-key.js";
import { t, type MsgKey } from "./i18n/index.js";

/**
 * 단계형 키 등록(설계 v2 D31·D33·D38, #45)의 안내 문구. 화면(온보딩·키 관리·미리보기)이 같은 문장을 쓴다.
 * 허용 판단을 하지 않는다. 표시만 한다.
 * 문구는 그릴 때 지금 언어로 읽는다(#134). 함수(combinedKeyNotice 등)를 쓴다.
 */

/**
 * 표시 이름 표(키 → 사전 키)를 읽을 때마다 지금 언어로 바꿔 주는 객체로 만든다(#134).
 * 예전 이름(STAGE_TITLE[1], PURPOSE_LABEL.trade 등)을 그대로 쓰는 호출자도 지금 언어를 받는다.
 */
export function lazyText<K extends PropertyKey>(keys: Record<K, MsgKey>): Readonly<Record<K, string>> {
  const o = {} as Record<K, string>;
  for (const k of Reflect.ownKeys(keys) as K[]) Object.defineProperty(o, k, { get: () => t(keys[k]), enumerable: true });
  return o;
}

/** 구성 C·D(출금 권한이 있는 키로 거래)를 고르면 먼저 보여 줄 안내(D38) */
export const combinedKeyNotice = (): string => t("onb.keyGuide.combinedNotice");

/**
 * 2단계 키를 "합친 키"로 두는 이유(관리자 결정 2026-12-04). 출금 권한이 없다는 확실한 근거를 지금은 확인할 수 없어서,
 * 거래에 쓰는 키는 모두 매번 폰 승인을 받는 합친 키로 다룬다. 출금 권한이 있어도 막지 않는다(권장은 거래 권한만, 책임은 사용자).
 */
export const tradeKeyAsCombined = (): string => t("onb.keyGuide.tradeAsCombined");

/** 등록 단계 이름(D31). 서버 onboarding_status의 신뢰 단계(trust_stages)와 같은 순서다. 읽을 때 지금 언어 */
export const STAGE_TITLE = lazyText({ 1: "onb.keyGuide.stage1", 2: "onb.keyGuide.stage2", 3: "onb.keyGuide.stage3" });

/**
 * 키 폐기 방법(D33): 거래소에서 키를 지우는 것이 가장 확실한 차단이다.
 * 가상거래소(연습용) 키는 사용자가 따로 지울 것이 없다(금고에서 지우거나 교체하면 가상 계정에서도 함께 지운다). 화면 이름은 호출자가 넘긴다(가상거래소 표시 이름, #19).
 */
export function revokeSteps(venue: VaultExchange, mock: boolean): string[] {
  if (mock) return [t("onb.keyGuide.revoke.mock1"), t("onb.keyGuide.revoke.mock2")];
  if (venue === "mexc") return [t("onb.keyGuide.revoke.mexc1"), t("onb.keyGuide.revoke.mexc2"), t("onb.keyGuide.revoke.mexc3")];
  return [t("onb.keyGuide.revoke.other1"), t("onb.keyGuide.revoke.other2")];
}

/** 키 목록을 보고 다음 단계를 한 줄로 안내한다(없으면 null) */
export function nextStageHint(purposes: readonly KeyPurpose[]): string | null {
  if (!purposes.includes("withdraw")) return t("onb.keyGuide.nextStage");
  return null;
}
