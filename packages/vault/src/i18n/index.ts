/**
 * 금고 화면 문구의 두 언어(#134, 사용자 결정 2026-12-08): 기본은 영어, 한국어는 설정에서 고를 때만.
 * 외부 라이브러리 없이 금고 코드 안에 둔다(규칙 7). 폰 언어로 자동 고르지 않는다.
 *
 * - 사전은 화면·용도별 파일(`dict/*.ts`)에 ko·en 한 쌍으로 두고 여기서 합친다. 두 언어의 키 집합은 같아야 한다(test/i18n.test.ts).
 * - `{name}` 자리표시는 `t(key, { name })`로 채운다. 값(금액·수량·주소·심볼)은 번역하지 않고 그대로 넣는다.
 * - 고른 언어는 이 기기의 localStorage에만 둔다(서버로 보내지 않는다). 서비스 워커 알림 문구용으로 Cache 저장소에도 한 줄 적는다.
 */
import { DICTS } from "./dict/all.js";

export type Lang = "en" | "ko";
export const LANGS: readonly Lang[] = ["en", "ko"];
export const DEFAULT_LANG: Lang = "en";
const STORAGE_KEY = "aid.lang";
/** 서비스 워커(sw.js)가 읽는 자리. sw.js의 같은 이름과 맞춘다 */
export const SW_LANG_CACHE = "aid-pref";
export const SW_LANG_URL = "/__aid_lang";

type Merge<T> = T extends readonly (infer D)[] ? (D extends { ko: infer K } ? keyof K : never) : never;
export type MsgKey = Merge<typeof DICTS> & string;

const TABLE: Record<Lang, Record<string, string>> = { ko: {}, en: {} };
for (const d of DICTS) {
  for (const lang of LANGS) {
    for (const [k, v] of Object.entries((d as { ko: Record<string, string>; en: Record<string, string> })[lang])) {
      if (k in TABLE[lang]) throw new Error(`i18n: duplicate key ${k}`);
      TABLE[lang][k] = v;
    }
  }
}

/** 테스트용: 두 언어의 사전 전체 */
export function dictionaries(): Record<Lang, Readonly<Record<string, string>>> {
  return TABLE;
}

let current: Lang | null = null;

function isLang(v: unknown): v is Lang {
  return v === "en" || v === "ko";
}

/** 지금 언어. 고른 적이 없으면 영어(폰 언어는 보지 않는다) */
export function getLang(): Lang {
  if (current) return current;
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(STORAGE_KEY);
  } catch {
    /* 저장소 없음: 기본값 */
  }
  current = isLang(stored) ? stored : DEFAULT_LANG;
  return current;
}

/** 언어를 고르고 이 기기에 저장한다. 서비스 워커 알림 문구도 맞춘다(실패해도 화면 언어는 바뀐다) */
export function setLang(lang: Lang): void {
  current = lang;
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    /* 저장소 없음: 이번 실행에만 */
  }
  applyDocumentLang();
  void syncServiceWorkerLang();
}

/** 테스트용: 저장하지 않고 이번 실행의 언어만 바꾼다 */
export function useLangForTest(lang: Lang | null): void {
  current = lang;
}

/** 문구 하나. `{name}` 자리는 vars로 채운다. 사전에 없는 키는 키 그대로(테스트가 잡는다) */
export function t(key: MsgKey, vars?: Record<string, string | number>): string {
  const lang = getLang();
  let s = TABLE[lang][key] ?? TABLE.en[key] ?? key;
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m));
  return s;
}

/** 언어에 맞춘 지역 형식(날짜·시간·숫자). 값 자체는 바꾸지 않는다 */
export function locale(): string {
  return getLang() === "ko" ? "ko-KR" : "en-US";
}

export function fmtDateTime(d: Date | number | string): string {
  return new Date(d).toLocaleString(locale());
}

export function fmtTime(d: Date | number | string): string {
  return new Date(d).toLocaleTimeString(locale());
}

export function fmtNumber(n: number, opts?: Intl.NumberFormatOptions): string {
  return n.toLocaleString(locale(), opts);
}

/** <html lang>와 index.html의 고정 문구(data-i18n)를 지금 언어로 맞춘다 */
export function applyDocumentLang(doc: Document = document): void {
  doc.documentElement.lang = getLang();
  for (const el of doc.querySelectorAll<HTMLElement>("[data-i18n]")) el.textContent = t(el.dataset.i18n as MsgKey);
  for (const el of doc.querySelectorAll<HTMLElement>("[data-i18n-aria]")) el.setAttribute("aria-label", t(el.dataset.i18nAria as MsgKey));
  doc.title = t("app.title");
}

/**
 * 서비스 워커가 알림 문구 언어를 알 수 있게 Cache 저장소에 언어 한 줄을 적는다.
 * 서비스 워커는 localStorage를 읽지 못한다. 값은 "en" 또는 "ko"뿐이고 다른 것은 적지 않는다.
 */
export async function syncServiceWorkerLang(): Promise<void> {
  try {
    if (typeof caches === "undefined") return;
    const c = await caches.open(SW_LANG_CACHE);
    await c.put(SW_LANG_URL, new Response(getLang(), { headers: { "content-type": "text/plain" } }));
  } catch {
    /* 저장소 없음: 알림은 영어(기본) */
  }
}
