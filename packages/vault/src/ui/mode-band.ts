import { chip } from "./space.js";
import { t } from "../i18n/index.js";

/**
 * 맨 위 공간 띠의 모드 배지(#124). 서버 모드가 기준이다:
 * - 실제 모드(AID_MODE=production): "실제 모드". 거래소(CEX)가 가상이어도 Phoenix(솔라나)는 실제 자금이므로 "모의"로 보이지 않게 한다.
 *   거래소 쪽 카드·버튼에는 따로 "연습" 표시를 붙인다(practiceTag).
 * - 개발·테스트 모드: 거래소가 모의면 지금처럼 "모의 거래소", 아니면 "개발·테스트 모드".
 * - 서버 모드를 모르면(이전 서버, 조회 실패): 지금 동작 그대로(모의 거래소일 때만 "모의 거래소").
 * 표시용이다. 서명·검사 판단은 이 값을 보지 않는다.
 */
export interface BandBadge {
  text: string;
  kind: "real" | "mock" | "test";
  title: string;
}

export function bandBadgeFor(mode: "real" | "test" | null, mockExchange: boolean): BandBadge | null {
  if (mode === "real")
    return {
      text: t("home.band.real"),
      kind: "real",
      title: mockExchange ? t("home.band.realMockTitle") : t("home.band.realTitle"),
    };
  if (mockExchange)
    return {
      text: t("home.band.mock"),
      kind: "mock",
      // 모드를 모르면(이전 서버·조회 실패) 실제 모드일 수도 있으므로 Phoenix는 단정하지 않는다(리뷰 2회차)
      title: mode === "test" ? t("home.band.mockTestTitle") : t("home.band.mockUnknownTitle"),
    };
  if (mode === "test") return { text: t("home.band.test"), kind: "test", title: t("home.band.testTitle") };
  return null;
}

/** 띠에 배지를 단다. 이미 있으면 바꾼다(모드가 바뀌어도 하나만 남게) */
export function markModeBand(band: Element | null, badge: BandBadge | null): void {
  if (!band) return;
  const old = band.querySelector(".chip.mode-badge");
  if (!badge) {
    old?.remove();
    return;
  }
  if (old?.textContent === badge.text && old.classList.contains(badge.kind)) return;
  const c = chip("phone", badge.text);
  c.className = `chip mode-badge ${badge.kind}`;
  c.title = badge.title;
  if (old) old.replaceWith(c);
  else band.querySelector(".space-name")?.after(c);
}

/** 가상거래소(CEX) 관련 카드·버튼에 붙이는 "연습" 표시(실제 모드에서만 쓴다) */
export function practiceTag(): HTMLSpanElement {
  const el = document.createElement("span");
  el.className = "tag practice";
  el.textContent = t("home.band.practice");
  el.title = t("home.band.practiceTitle");
  return el;
}
