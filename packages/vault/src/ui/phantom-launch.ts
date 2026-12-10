import { h } from "../dom.js";
import { PHANTOM_UL_BASE, phantomLaunchUrl } from "../solana/phantom-deeplink.js";
import { t } from "../i18n/index.js";
import type { DeviceKind } from "./guide.js";

/**
 * Phantom 딥링크 주소로 이동한다.
 *
 * iPhone(iOS)에서는 유니버설 링크(https://phantom.com/ul/…)가 **사용자가 직접 누른 이동**일 때만 Phantom 앱에 그대로 넘어간다.
 * 금고는 연결·서명 요청을 만들 때 서버 중계 등록·IndexedDB 같은 비동기 작업을 먼저 하므로, 그 뒤 location.assign으로 옮기면
 * iOS가 사용자 동작으로 보지 않아 Safari가 phantom.com 웹 페이지를 연다. 그 페이지의 "Open in Phantom"은 요청 쿼리를 버리고
 * (AppsFlyer 주소, deep_link_value=v1/connect만) 앱만 열어서 Phantom에서 아무 일도 일어나지 않는다(2026-12-10 사용자 보고).
 * 그래서 iOS에서는 준비가 끝난 주소를 링크(<a href>)로 보여 주고 사용자가 한 번 더 누르게 한다.
 * Android는 intent 주소(#119), PC는 그대로 이동한다.
 */
export function launchPhantom(url: string, kind: DeviceKind, win: Window = window): void {
  if (kind !== "ios") {
    win.location.assign(phantomLaunchUrl(url, kind));
    return;
  }
  showPhantomOpenSheet(url, win.document);
}

const SHEET_ID = "phantom-open-sheet";

/** iOS: 준비된 Phantom 주소를 사용자가 직접 누를 링크로 띄운다. 주소는 Phantom 딥링크 주소만 받는다 */
export function showPhantomOpenSheet(url: string, doc: Document = document): HTMLElement {
  if (!url.startsWith(PHANTOM_UL_BASE)) throw new Error("not a Phantom deeplink");
  doc.getElementById(SHEET_ID)?.remove();
  const close = () => sheet.remove();
  const sheet = h(
    "div",
    { id: SHEET_ID, class: "phantom-open-sheet", role: "dialog", "aria-modal": "true", "aria-labelledby": `${SHEET_ID}-title` },
    h(
      "div",
      { class: "card" },
      h("h2", { id: `${SHEET_ID}-title` }, t("phx.open.title")),
      h("p", { class: "small" }, t("phx.open.body")),
      // 이동 자체는 막지 않는다(사용자가 누른 링크라야 iOS가 앱에 넘긴다). 돌아왔을 때 화면이 남지 않게 다음 틱에 닫는다
      h("a", { class: "button", id: "phantom-open-link", href: url, rel: "noreferrer", onclick: () => setTimeout(close, 0) }, t("phx.open.go")),
      h("p", { class: "muted small" }, t("phx.open.web")),
      h("button", { class: "secondary", id: "phantom-open-cancel", onclick: close }, t("phx.open.cancel")),
    ),
  );
  doc.body.append(sheet);
  return sheet;
}
