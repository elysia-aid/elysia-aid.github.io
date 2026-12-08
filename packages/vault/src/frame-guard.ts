/**
 * 다른 페이지의 iframe 안에서 금고가 열리면 실행하지 않는다(절대 규칙 7, 설계 v2 D17).
 * GitHub Pages는 HTTP 헤더를 바꿀 수 없어 CSP를 meta로 넣는데, meta CSP에서는 frame-ancestors가 무시된다.
 * 그래서 코드로 확인한다. 교차 출처 iframe에서는 WebAuthn(패스키)도 기본 차단되므로 승인 서명은 어차피 못 하지만,
 * 키 입력 화면을 남의 페이지에 숨겨 보여 주는 클릭재킹을 막기 위해 화면 자체를 그리지 않는다.
 */
import { t } from "./i18n/index.js";

/** top에 접근할 수 없으면(교차 출처) 틀 안에 있는 것으로 본다 */
export function isFramed(win: Pick<Window, "self" | "top">): boolean {
  try {
    return win.top !== win.self;
  } catch {
    return true;
  }
}

/** 틀 안에서 열렸을 때의 안내 문구(지금 언어) */
export function framedMessage(): string {
  return t("home.framed");
}

/** 틀 안이면 문서 본문을 안내 문구 하나로 바꾸고 true. 호출자는 true면 이후 실행을 멈춘다 */
export function refuseIfFramed(win: Pick<Window, "self" | "top">, doc: Document): boolean {
  if (!isFramed(win)) return false;
  const p = doc.createElement("p");
  p.textContent = framedMessage();
  p.setAttribute("role", "alert");
  doc.body.replaceChildren(p);
  return true;
}
