import { firstPrompts, practiceAccountNote, type ExchangeKind } from "@elysia-aid/shared";
import { h, copyButton } from "../dom.js";
import { chip } from "./space.js";
import { fmtNumber, t } from "../i18n/index.js";

/**
 * 처음 쓰는 사람을 위한 안내 조각(이슈 #11). 모두 화면 요소만 만든다: 서버 호출·저장·서명을 하지 않는다.
 * 실제 화면과 미리보기(#/preview)가 같은 조각을 쓴다. 값은 인자로만 받는다(서버 환경 상태를 읽지 않음).
 */

/**
 * 번역 문장의 `{0}`·`{1}` 자리에 굵은 글씨 등 조각을 끼워 넣는다(#134). 언어마다 어순이 달라 문장을 조각으로 나누지 않는다.
 * 문장은 textContent로만 들어간다(dom.ts h).
 */
export function rich(s: string, ...parts: (Node | string)[]): (Node | string)[] {
  return s
    .split(/\{(\d+)\}/)
    .map((seg, i) => (i % 2 === 1 ? (parts[Number(seg)] ?? "") : seg))
    .filter((x) => x !== "");
}

const strong = (s: string) => h("strong", {}, s);

/**
 * "Claude에게 이렇게 말해 보세요" 예시 3개 + (모의 서버) AI가 거절할 때 붙여 넣을 문장.
 * 예시 문장(firstPrompts)과 붙여 넣을 문장(practiceAccountNote)은 shared 패키지의 한국어 문구 그대로다(#134 범위 밖, AI에 보내는 문장).
 */
export function firstPromptBox(exchange: ExchangeKind): HTMLElement {
  const note = practiceAccountNote(exchange);
  return h(
    "div",
    { class: "first-prompts" },
    h("p", { class: "small" }, h("strong", {}, t("onb.guide.prompt.title"))),
    h("ul", {}, ...firstPrompts(exchange).map((p) => h("li", {}, `“${p}”`))),
    h("p", { class: "muted small" }, t("onb.guide.prompt.confirm")),
    note &&
      h(
        "details",
        { class: "other refusal-help" },
        h("summary", {}, t("onb.guide.refusal.summary")),
        h("p", { class: "small" }, t("onb.guide.refusal.copyHelp")),
        h("p", { class: "quote small" }, note),
        copyButton(note, t("onb.guide.refusal.copyBtn")),
      ),
  );
}

/**
 * 연결된 AI 이름 확인 줄(홈). 이름은 AI 앱이 등록 때 스스로 알려 준 값이라(위조 가능) 그렇게 밝히고, textContent로만 넣는다.
 * 금고 연결 해제는 AI의 접근을 끊지 않으므로 그걸 권하지 않는다(AI 클라이언트 폐기 기능은 아직 없음).
 */
export function connectedAiLine(names: string[] | undefined, count: number): HTMLElement | false {
  if (count <= 0) return false;
  const shown = names && names.length ? [...new Set(names)].join(", ") : t("onb.guide.ai.count", { n: count });
  return h(
    "div",
    { class: "connected-ai", id: "connected-ai" },
    h("p", {}, chip("cloud", t("onb.guide.ai.chip")), " ", h("strong", {}, shown), h("span", { class: "muted small" }, t("onb.guide.ai.selfName"))),
    h("p", { class: "muted small" }, t("onb.guide.ai.warn")),
  );
}

/** 화면 그림 한 칸: 무엇을 누르는지 그대로. tap은 눌러야 할 버튼·메뉴 이름 */
function shot(n: number, where: string, text: (Node | string)[], tap?: string[]): HTMLElement {
  return h(
    "li",
    { class: "shot-step" },
    h("div", { class: "shot-num", "aria-hidden": "true" }, String(n)),
    h(
      "div",
      { class: "shot-body" },
      h("div", { class: "shot-where muted small" }, where),
      h("p", {}, ...text),
      tap && tap.length > 0 && h("div", { class: "shot", "aria-label": t("onb.guide.shot.aria") }, ...tap.map((x, i) => [i > 0 ? h("span", { class: "shot-arrow", "aria-hidden": "true" }, "→") : "", h("span", { class: "shot-tap" }, x)]).flat()),
    ),
  );
}

/**
 * claude.ai 연결 단계(가장 어려운 단계). PC에서 하는 일을 화면 순서대로, 누를 것을 그대로 적는다.
 * code: 이 금고의 계정 코드(동의 화면과 맞춰 본다). 모르면 null.
 */
export function claudeSteps(url: string, code: string | null): HTMLElement {
  const codeBox = codeCompareBox(code);
  return h(
    "ol",
    { class: "shot-steps", "aria-label": t("onb.guide.claude.aria") },
    shot(1, t("onb.guide.claude.s1.where"), [t("onb.guide.claude.s1.text")], [t("onb.guide.tap.myName"), t("onb.guide.tap.settings"), t("onb.guide.tap.plugins")]),
    shot(
      2,
      t("onb.guide.claude.s2.where"),
      rich(t("onb.guide.claude.s2.text"), strong(t("onb.guide.tap.addCustom")), strong(t("onb.guide.tap.add"))),
      [t("onb.guide.tap.addCustom"), t("onb.guide.tap.name"), `URL: ${url}`, t("onb.guide.tap.add")],
    ),
    shot(
      3,
      t("onb.guide.claude.s3.where"),
      rich(t("onb.guide.claude.s3.text"), strong(t("onb.guide.tap.connect")), strong(t("onb.guide.tap.passkeyLogin"))),
      [t("onb.guide.tap.connect"), t("onb.guide.tap.passkeyLogin")],
    ),
    shot(
      4,
      t("onb.guide.claude.s4.where"),
      rich(t("onb.guide.claude.s4.text"), strong(t("onb.guide.tap.otherDevice"))),
      [t("onb.guide.tap.otherDevice"), t("onb.guide.tap.scanQr"), t("onb.guide.tap.fingerprint")],
    ),
    shot(
      5,
      t("onb.guide.claude.s5.where"),
      rich(t("onb.guide.claude.s5.text"), strong(t("onb.guide.claude.s5.code")), strong(t("onb.guide.tap.allow"))),
      [t("onb.guide.tap.checkCode"), t("onb.guide.tap.allow")],
    ),
    h("li", { class: "shot-step code-step" }, codeBox),
    shot(6, t("onb.guide.claude.s6.where"), rich(t("onb.guide.claude.s6.text"), strong(t("onb.guide.tap.checkConnection"))), [t("onb.guide.tap.checkConnection")]),
  );
}

/** 계정 코드 대조 상자: 크게 보여 주고, 다르면 무엇을 할지 한 줄 */
export function codeCompareBox(code: string | null): HTMLElement {
  return h(
    "div",
    { class: "code-compare", id: "code-compare" },
    h("div", { class: "small" }, t("onb.guide.code.title")),
    h("div", { class: "code-big account-code-big" }, code ?? "····"),
    h("p", { class: "small" }, h("strong", {}, t("onb.guide.code.diffStrong")), t("onb.guide.code.diff")),
  );
}

/**
 * 한도 그림: AI 요청은 서버 한도(AI가 요청할 수 있는 한도)와 폰 금고 한도(폰이 허락하는 한도)를 둘 다 지나야 실행된다.
 * serverLimits가 없으면(이전 서버·데모) 금액 대신 "운영자가 정한 금액"이라고 쓴다.
 */
export function limitsDiagram(serverLimits: { per_tx_usd: number; per_day_usd: number } | null | undefined, venue: "mexc" | "upbit"): HTMLElement {
  const usd = (n: number) => `$${fmtNumber(n)}`;
  const serverText = serverLimits ? t("onb.guide.limits.server", { tx: usd(serverLimits.per_tx_usd), day: usd(serverLimits.per_day_usd) }) : t("onb.guide.limits.operator");
  return h(
    "div",
    { class: "limits-diagram", id: "limits-diagram", role: "group", "aria-label": t("onb.guide.limits.aria") },
    h("div", { class: "ld-node" }, t("onb.guide.limits.aiRequest")),
    h("div", { class: "ld-arrow", "aria-hidden": "true" }, "↓"),
    h(
      "div",
      { class: "ld-gate cloud" },
      h("div", {}, chip("cloud", t("onb.stored.server"))),
      h("div", { class: "ld-title" }, t("onb.guide.limits.serverTitle")),
      h("div", { class: "ld-value" }, serverText),
      h("div", { class: "muted small" }, venue === "upbit" ? t("onb.guide.limits.serverNoteUpbit") : t("onb.guide.limits.serverNote")),
    ),
    h("div", { class: "ld-arrow", "aria-hidden": "true" }, "↓"),
    h(
      "div",
      { class: "ld-gate phone" },
      h("div", {}, chip("phone", t("onb.guide.limits.thisPhone"))),
      h("div", { class: "ld-title" }, t("onb.guide.limits.phoneTitle")),
      h("div", { class: "ld-value" }, t("onb.guide.limits.phoneValue")),
      h("div", { class: "muted small" }, t("onb.guide.limits.phoneNote")),
    ),
    h("div", { class: "ld-arrow", "aria-hidden": "true" }, "↓"),
    h("div", { class: "ld-node" }, t("onb.guide.limits.exec")),
  );
}

export type DeviceKind = "ios" | "android" | "desktop";

/** 기기 종류(안내 문구 고르기용, 보안 판단에 쓰지 않는다). iPadOS는 Mac처럼 보이므로 터치 지원으로 구분한다 */
export function deviceKind(ua = navigator.userAgent, touchPoints = navigator.maxTouchPoints ?? 0): DeviceKind {
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1)) return "ios";
  if (/Android/.test(ua)) return "android";
  return "desktop";
}

/**
 * 홈 화면에 추가 안내(기기별). standalone이면 그릴 필요 없다(false).
 * iPhone은 Safari와 홈 화면 앱의 저장소가 따로라 브라우저에서 연 경우를 크게 경고한다.
 * hasRecord: 이 브라우저 저장소에 이미 금고가 있는지(브라우저 탭에 금고를 만든 경우).
 */
export function installGuide(kind: DeviceKind, standalone: boolean, hasRecord = false): HTMLElement | false {
  if (standalone) return false;
  if (kind === "desktop")
    return h("section", { class: "card install", id: "install-guide" }, h("h2", {}, t("onb.guide.install.desktopTitle")), h("p", { class: "small" }, t("onb.guide.install.desktopBody")));
  // 홈 화면 아이콘 이름은 앱 이름(app.title)과 같다
  const appName = () => strong(t("app.title"));
  const steps =
    kind === "ios"
      ? [
          rich(t("onb.guide.install.ios1"), strong(t("onb.guide.install.iosShare"))),
          rich(t("onb.guide.install.ios2"), strong(t("onb.guide.install.addHome")), strong(t("onb.guide.install.add"))),
          rich(t("onb.guide.install.ios3"), appName()),
        ]
      : [
          rich(t("onb.guide.install.android1"), strong(t("onb.guide.install.androidMenu"))),
          rich(t("onb.guide.install.android2"), strong(t("onb.guide.install.addHome")), strong(t("onb.guide.install.installApp"))),
          rich(t("onb.guide.install.android3"), appName()),
        ];
  return h(
    "section",
    { class: `card install ${kind === "ios" ? "warn-card" : ""}`, id: "install-guide" },
    h("h2", {}, kind === "ios" ? t("onb.guide.install.iosTitle") : t("onb.guide.install.androidTitle")),
    kind === "ios"
      ? h("p", { class: "warn" }, hasRecord ? t("onb.guide.install.iosHasRecord") : t("onb.guide.install.iosWarn"))
      : h("p", { class: "small" }, t("onb.guide.install.androidNote")),
    h("ol", { class: "steps" }, ...steps.map((s) => h("li", {}, ...s))),
  );
}

/**
 * 연결 끊김 카드(다른 곳에서 같은 계정으로 로그인함): 왜 끊겼고 무엇을 누르면 되는지.
 * reason은 호출자가 넘기는 문장이다(서버가 준 문장이면 번역하지 않고 그대로 보인다).
 */
export function replacedCard(reason: string, onRelink: () => void): HTMLElement {
  return h(
    "section",
    { class: "card warn-card", id: "replaced" },
    h("h2", {}, t("onb.guide.replaced.title")),
    h("p", { class: "small" }, h("strong", {}, t("onb.guide.replaced.why")), reason),
    h("p", { class: "small" }, h("strong", {}, t("onb.guide.replaced.what"))),
    h(
      "ul",
      { class: "small" },
      h("li", {}, ...rich(t("onb.guide.replaced.li1"), strong(t("onb.guide.replaced.relink")))),
      h("li", {}, t("onb.guide.replaced.li2")),
      h("li", {}, t("onb.guide.replaced.li3")),
    ),
    h("p", { class: "muted small" }, t("onb.guide.replaced.note")),
    h("button", { onclick: onRelink }, t("onb.guide.replaced.relink")),
  );
}
