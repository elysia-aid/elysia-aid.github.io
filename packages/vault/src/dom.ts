/**
 * 아주 작은 DOM 도우미. 문자열은 항상 textContent로 넣는다(innerHTML 금지).
 * 서버가 보낸 값(라벨, intent_text 등)이 마크업으로 해석되지 않게 한다.
 */
import { t } from "./i18n/index.js";

type Child = Node | string | number | false | null | undefined;
type Attrs = Record<string, string | boolean | ((e: Event) => void) | undefined>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (typeof v === "function") el.addEventListener(k.replace(/^on/, "").toLowerCase(), v);
    else if (v === true) el.setAttribute(k, "");
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v);
  }
  append(el, children);
  return el;
}

export function append(el: Node, children: Child[]): void {
  for (const c of children) {
    if (c === false || c === null || c === undefined) continue;
    el.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
}

export function mount(root: HTMLElement, ...children: Child[]): void {
  root.replaceChildren();
  append(root, children);
  window.scrollTo(0, 0);
}

export function errorText(e: unknown): string {
  if (e instanceof DOMException && e.name === "NotAllowedError") return t("common.authCancelled");
  return e instanceof Error ? e.message : String(e);
}

/** 복사 버튼 + 결과 한 줄. 클립보드가 막혀 있으면 직접 적으라고 알린다. */
export function copyButton(text: string, label: string, cls = "secondary"): HTMLElement {
  const out = h("span", { class: "small muted", role: "status" });
  const btn = h("button", { class: cls }, label);
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      out.textContent = t("common.copied");
    } catch {
      out.textContent = t("common.copyFailed");
    }
  });
  return h("span", { class: "copy" }, btn, out);
}
