import { t } from "../i18n/index.js";

/**
 * 로컬 리허설 금고(vite --mode rehearsal, docs/cex-rehearsal.md)의 고정 띠(PR #206 리뷰 7).
 * 모든 화면 맨 위에 "로컬 리허설 · 시험용 · 실제 키·자금 금지"를 붙인다. 화면(#app)을 다시 그려도 남도록 body 첫 자식으로 한 번만 넣는다.
 * 문구는 data-i18n으로 넣어 언어를 바꾸면 applyDocumentLang이 함께 바꾼다. 리허설 모드가 아니면 아무것도 하지 않는다(배포 빌드는 언제나 아님).
 */
export const REHEARSAL_BANNER_ID = "rehearsal-banner";

export function installRehearsalBanner(doc: Document, rehearsal: boolean): HTMLElement | null {
  if (!rehearsal) return null;
  let el = doc.getElementById(REHEARSAL_BANNER_ID);
  if (!el) {
    el = doc.createElement("div");
    el.id = REHEARSAL_BANNER_ID;
    el.className = "rehearsal-banner";
    el.setAttribute("role", "note");
    el.dataset.i18n = "app.rehearsalBanner";
    doc.body.prepend(el);
  }
  el.textContent = t("app.rehearsalBanner");
  return el;
}
