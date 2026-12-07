/**
 * 두 공간(내 폰 금고 / AID 서버)을 눈으로 구분하는 작은 요소. 인라인 SVG는 DOM API로 만든다(innerHTML 금지, CSP 유지).
 * - phone(청록, 자물쇠): 이 폰에만 저장되는 것(실행 키, 금고 한도, 주소록 원본)
 * - cloud(파랑, 구름): AID 서버에 있는 것(계정, 조회 키, 주소록 사본, 승인 기록)
 */
const NS = "http://www.w3.org/2000/svg";

const SHAPES: Record<"lock" | "cloud", [string, Record<string, string>][]> = {
  lock: [
    ["rect", { x: "5", y: "11", width: "14", height: "10", rx: "2" }],
    ["path", { d: "M8 11V7a4 4 0 0 1 8 0v4" }],
  ],
  cloud: [["path", { d: "M7 18h10a4 4 0 0 0 .6-7.96A6 6 0 0 0 6.1 9.5 4.25 4.25 0 0 0 7 18z" }]],
};

export function icon(kind: "lock" | "cloud"): SVGSVGElement {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const [tag, attrs] of SHAPES[kind]) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    svg.appendChild(el);
  }
  return svg;
}

export type Place = "phone" | "cloud";
const DEFAULT_TEXT: Record<Place, string> = { phone: "이 폰에만", cloud: "AID 서버" };

/** 저장 위치 칩 */
export function chip(place: Place, text = DEFAULT_TEXT[place]): HTMLSpanElement {
  const el = document.createElement("span");
  el.className = `chip ${place}`;
  el.append(icon(place === "phone" ? "lock" : "cloud"), document.createTextNode(text));
  return el;
}

/**
 * "이 금고의 계정: 이름 · 계정 코드". PC의 연결 동의 화면과 AI 응답에도 같은 코드가 나온다.
 * 폰과 PC가 같은 계정인지 사용자가 눈으로 맞춰 보게 한다.
 */
export function accountLine(a: { name: string | null; code: string }): HTMLElement {
  const el = document.createElement("div");
  el.className = "account-line";
  const name = document.createElement("strong");
  name.textContent = a.name ?? "이름 없는 계정";
  const code = document.createElement("span");
  code.className = "account-code";
  code.textContent = a.code;
  el.append(chip("cloud", "이 금고의 계정"), " ", name, " · 계정 코드 ", code);
  return el;
}
