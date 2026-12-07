import { h, copyButton } from "../dom.js";
import { qrSvg } from "../qr.js";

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
    h("details", { class: "other" }, h("summary", {}, "전체 주소 보기"), h("p", { class: "mono small", id: "phoenix-handoff-url-full" }, url)),
    copyButton(url, "전체 주소 복사"),
    h("p", { class: "muted small" }, "복사한 주소를 PC로 옮기거나, PC 웹캠·다른 기기 카메라로 아래 QR을 찍어 여세요. 복사와 QR에는 전체 주소가 들어 있습니다."),
    qrSvg(url, "PC 위임 1회용 주소 QR"),
  );
}
