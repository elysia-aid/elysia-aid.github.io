import { firstPrompts, practiceAccountNote, type ExchangeKind } from "@elysia-aid/shared";
import { h, copyButton } from "../dom.js";
import { chip } from "./space.js";

/**
 * 처음 쓰는 사람을 위한 안내 조각(이슈 #11). 모두 화면 요소만 만든다: 서버 호출·저장·서명을 하지 않는다.
 * 실제 화면과 미리보기(#/preview)가 같은 조각을 쓴다. 값은 인자로만 받는다(서버 환경 상태를 읽지 않음).
 */

/** "Claude에게 이렇게 말해 보세요" 예시 3개 + (모의 서버) AI가 거절할 때 붙여 넣을 문장 */
export function firstPromptBox(exchange: ExchangeKind): HTMLElement {
  const note = practiceAccountNote(exchange);
  return h(
    "div",
    { class: "first-prompts" },
    h("p", { class: "small" }, h("strong", {}, "Claude에게 이렇게 말해 보세요")),
    h("ul", {}, ...firstPrompts(exchange).map((t) => h("li", {}, `“${t}”`))),
    h("p", { class: "muted small" }, "AI가 확인 질문을 하면 \"진행\"이라고 답하세요. 그다음 이 폰에 승인 요청이 옵니다."),
    note &&
      h(
        "details",
        { class: "other refusal-help" },
        h("summary", {}, "AI가 \"모의 커넥터라 주문할 수 없다\"고 하면"),
        h("p", { class: "small" }, "아래 문장을 복사해 Claude에게 그대로 보내세요."),
        h("p", { class: "quote small" }, note),
        copyButton(note, "문장 복사"),
      ),
  );
}

/**
 * 연결된 AI 이름 확인 줄(홈). 이름은 AI 앱이 등록 때 스스로 알려 준 값이라(위조 가능) 그렇게 밝히고, textContent로만 넣는다.
 * 금고 연결 해제는 AI의 접근을 끊지 않으므로 그걸 권하지 않는다(AI 클라이언트 폐기 기능은 아직 없음).
 */
export function connectedAiLine(names: string[] | undefined, count: number): HTMLElement | false {
  if (count <= 0) return false;
  const shown = names && names.length ? [...new Set(names)].join(", ") : `${count}개`;
  return h(
    "div",
    { class: "connected-ai", id: "connected-ai" },
    h("p", {}, chip("cloud", "연결된 AI"), " ", h("strong", {}, shown), h("span", { class: "muted small" }, " (AI 앱이 알려 준 이름)")),
    h("p", { class: "muted small" }, "내가 연결한 AI가 아니면 요청을 승인하지 말고 운영자에게 알려 주세요."),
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
      tap && tap.length > 0 && h("div", { class: "shot", "aria-label": "누를 곳" }, ...tap.map((t, i) => [i > 0 ? h("span", { class: "shot-arrow", "aria-hidden": "true" }, "→") : "", h("span", { class: "shot-tap" }, t)]).flat()),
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
    { class: "shot-steps", "aria-label": "Claude 연결 순서" },
    shot(1, "PC · claude.ai", ["PC에서 claude.ai에 로그인합니다. 왼쪽 아래 내 이름을 누릅니다."], ["내 이름", "설정", "커넥터"]),
    shot(2, "PC · 설정 → 커넥터", ["맨 아래 ", h("strong", {}, "커스텀 커넥터 추가"), "를 누르고, 이름과 주소를 넣은 뒤 ", h("strong", {}, "추가"), "를 누릅니다."], ["커스텀 커넥터 추가", "이름: elysia AID", `URL: ${url}`, "추가"]),
    shot(3, "PC · 커넥터 목록", ["목록에 생긴 elysia AID의 ", h("strong", {}, "연결"), "을 누르면 로그인 창이 열립니다. ", h("strong", {}, "패스키로 로그인"), "을 누릅니다."], ["연결", "패스키로 로그인"]),
    shot(
      4,
      "PC 패스키 창 → 폰",
      ["PC에 패스키가 없으면 ", h("strong", {}, "다른 기기 사용"), "(또는 \"휴대전화 또는 태블릿\")을 고릅니다. PC 화면에 QR이 뜨면 이 폰 카메라로 찍고 지문을 댑니다. 계정이 여러 개 보이면 아래 계정 이름을 고르세요."],
      ["다른 기기 사용", "QR을 폰 카메라로", "지문"],
    ),
    shot(5, "PC · 동의 화면", ["동의 화면의 ", h("strong", {}, "계정 코드"), "가 아래 코드와 같은지 확인하고 ", h("strong", {}, "허용"), "을 누릅니다."], ["계정 코드 확인", "허용"]),
    h("li", { class: "shot-step code-step" }, codeBox),
    shot(6, "이 폰 · 금고", ["claude.ai로 돌아가면 끝입니다. 이 화면의 ", h("strong", {}, "연결 확인"), "을 누르면 홈에 \"연결된 AI\"가 보입니다. 대화창 아래 도구 메뉴에서 elysia AID가 켜져 있는지도 확인하세요."], ["연결 확인"]),
  );
}

/** 계정 코드 대조 상자: 크게 보여 주고, 다르면 무엇을 할지 한 줄 */
export function codeCompareBox(code: string | null): HTMLElement {
  return h(
    "div",
    { class: "code-compare", id: "code-compare" },
    h("div", { class: "small" }, "이 폰 금고의 계정 코드"),
    h("div", { class: "code-big account-code-big" }, code ?? "····"),
    h("p", { class: "small" }, h("strong", {}, "코드가 다르면: "), "허용하지 말고 동의 화면의 \"다른 계정으로 로그인\"을 누른 뒤, 4번처럼 이 폰으로 다시 로그인하세요."),
  );
}

/**
 * 한도 그림: AI 요청은 서버 한도(AI가 요청할 수 있는 한도)와 폰 금고 한도(폰이 허락하는 한도)를 둘 다 지나야 실행된다.
 * serverLimits가 없으면(이전 서버·데모) 금액 대신 "운영자가 정한 금액"이라고 쓴다.
 */
export function limitsDiagram(serverLimits: { per_tx_usd: number; per_day_usd: number } | null | undefined, venue: "mexc" | "upbit"): HTMLElement {
  const usd = (n: number) => `$${n.toLocaleString("en-US")}`;
  const serverText = serverLimits ? `1회 ${usd(serverLimits.per_tx_usd)} · 하루 ${usd(serverLimits.per_day_usd)}` : "운영자가 정한 금액(달러 기준)";
  return h(
    "div",
    { class: "limits-diagram", id: "limits-diagram", role: "group", "aria-label": "두 가지 한도" },
    h("div", { class: "ld-node" }, "AI 요청"),
    h("div", { class: "ld-arrow", "aria-hidden": "true" }, "↓"),
    h(
      "div",
      { class: "ld-gate cloud" },
      h("div", {}, chip("cloud", "AID 서버")),
      h("div", { class: "ld-title" }, "① AI가 요청할 수 있는 한도"),
      h("div", { class: "ld-value" }, serverText),
      h("div", { class: "muted small" }, venue === "upbit" ? "원화 금액은 고정 환율로 달러로 바꿔 비교합니다. 넘으면 요청이 폰까지 오지 않습니다." : "넘으면 요청이 폰까지 오지 않습니다."),
    ),
    h("div", { class: "ld-arrow", "aria-hidden": "true" }, "↓"),
    h(
      "div",
      { class: "ld-gate phone" },
      h("div", {}, chip("phone", "이 폰")),
      h("div", { class: "ld-title" }, "② 폰이 허락하는 한도"),
      h("div", { class: "ld-value" }, "내가 정한 자산별 1회 수량"),
      h("div", { class: "muted small" }, "넘으면 폰이 서명하지 않습니다. 서버나 AI는 이 한도를 바꿀 수 없습니다."),
    ),
    h("div", { class: "ld-arrow", "aria-hidden": "true" }, "↓"),
    h("div", { class: "ld-node" }, "거래소 실행 (둘 다 통과할 때만)"),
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
    return h("section", { class: "card install", id: "install-guide" }, h("h2", {}, "이 금고는 폰에서 씁니다"), h("p", { class: "small" }, "폰에서 이 주소를 열고 홈 화면에 추가하세요. PC에서는 claude.ai 연결만 합니다."));
  const steps =
    kind === "ios"
      ? [
          ["Safari 아래쪽 ", h("strong", {}, "공유 버튼"), "(네모에 위쪽 화살표)을 누릅니다."],
          ["목록을 내려 ", h("strong", {}, "홈 화면에 추가"), " → 오른쪽 위 ", h("strong", {}, "추가"), "를 누릅니다."],
          ["Safari를 닫고, 홈 화면에 생긴 ", h("strong", {}, "AID 금고"), " 아이콘으로 엽니다. 앞으로도 이 아이콘으로만 엽니다."],
        ]
      : [
          ["Chrome 오른쪽 위 ", h("strong", {}, "메뉴(⋮)"), "를 누릅니다."],
          [h("strong", {}, "홈 화면에 추가"), " 또는 ", h("strong", {}, "앱 설치"), "를 누릅니다."],
          ["홈 화면에 생긴 ", h("strong", {}, "AID 금고"), " 아이콘으로 엽니다."],
        ];
  return h(
    "section",
    { class: `card install ${kind === "ios" ? "warn-card" : ""}`, id: "install-guide" },
    h("h2", {}, kind === "ios" ? "지금 Safari에서 열었습니다" : "홈 화면에 추가하세요"),
    kind === "ios"
      ? h("p", { class: "warn" }, hasRecord
          ? "이 금고는 Safari 안에 저장돼 있습니다. iPhone에서는 Safari와 홈 화면 아이콘의 저장 공간이 따로라, 홈 화면 아이콘에서는 이 금고가 보이지 않습니다. 홈 화면 아이콘에서 쓰려면 그 앱에서 다시 등록하세요."
          : "iPhone에서는 Safari와 홈 화면 아이콘의 저장 공간이 따로입니다. 여기서 금고를 만들면 홈 화면 아이콘에서는 보이지 않고 알림도 오지 않습니다. 먼저 홈 화면에 추가하세요.")
      : h("p", { class: "small" }, "Android는 Chrome과 홈 화면 앱이 같은 금고를 씁니다. 홈 화면에 두면 찾기 쉽고 알림을 놓치지 않습니다."),
    h("ol", { class: "steps" }, ...steps.map((s) => h("li", {}, ...s))),
  );
}

/** 연결 끊김 카드(다른 곳에서 같은 계정으로 로그인함): 왜 끊겼고 무엇을 누르면 되는지 */
export function replacedCard(reason: string, onRelink: () => void): HTMLElement {
  return h(
    "section",
    { class: "card warn-card", id: "replaced" },
    h("h2", {}, "이 폰의 금고 연결이 끊겼습니다"),
    h("p", { class: "small" }, h("strong", {}, "왜 끊겼나요? "), reason),
    h("p", { class: "small" }, h("strong", {}, "무엇을 하면 되나요?")),
    h(
      "ul",
      { class: "small" },
      h("li", {}, "이 폰으로 계속 쓰려면: 아래 ", h("strong", {}, "이 폰으로 다시 연결"), " → 패스키로 로그인. 그러면 다른 곳의 연결이 끊깁니다."),
      h("li", {}, "다른 기기(또는 홈 화면 앱)를 쓰기로 했다면: 이 화면은 닫고 그 앱을 여세요."),
      h("li", {}, "내가 로그인한 적이 없다면: 다시 연결한 뒤 운영자에게 알려 주세요."),
    ),
    h("p", { class: "muted small" }, "이 폰의 주소록·한도·키는 그대로 있습니다. 다시 연결하면 알림과 승인 요청을 다시 받습니다."),
    h("button", { onclick: onRelink }, "이 폰으로 다시 연결"),
  );
}
