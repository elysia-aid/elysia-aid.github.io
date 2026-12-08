import { h, copyButton } from "../dom.js";
import { qrSvg } from "../qr.js";
import { t } from "../i18n/index.js";

/**
 * PC 위임용 1회용 주소 옮기기(#124 피드백 6). 화면에는 짧게 줄여 보여 주고, 복사 버튼과 QR에는 전체 주소를 그대로 넣는다.
 * 주소 끝(새 위임 키·계정 번호)이 PC 화면 대조에 쓰이므로 줄일 때도 끝부분은 남긴다.
 * 표시만 한다: 서버 호출·서명·저장을 하지 않는다.
 */
export function shortHandoffUrl(url: string, head = 34, tail = 10): string {
  return url.length <= head + tail + 1 ? url : `${url.slice(0, head)}…${url.slice(-tail)}`;
}

export function handoffShare(url: string): HTMLElement {
  return h(
    "div",
    { class: "handoff-share", id: "phoenix-handoff-share" },
    h("p", { class: "mono short-url", id: "phoenix-handoff-url", title: url }, shortHandoffUrl(url)),
    // PC 주소창과 끝까지 맞춰 볼 수 있게 전체 주소도 펼쳐 볼 수 있다(리뷰 1회차)
    h("details", { class: "other" }, h("summary", {}, t("phx.share.showFull")), h("p", { class: "mono small", id: "phoenix-handoff-url-full" }, url)),
    copyButton(url, t("phx.share.copy")),
    h("p", { class: "muted small" }, t("phx.share.note")),
    qrSvg(url, t("phx.share.qr")),
  );
}
