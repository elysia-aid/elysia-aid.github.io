import { afterEach, describe, expect, it } from "vitest";
import {
  applyDocumentLang,
  dictionaries,
  fmtNumber,
  getLang,
  setLang,
  SW_LANG_CACHE,
  SW_LANG_URL,
  t,
  useLangForTest,
} from "../src/i18n/index.js";
import { DICTS } from "../src/i18n/dict/all.js";

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

afterEach(() => {
  localStorage.removeItem("aid.lang");
});

describe("언어 사전(#134)", () => {
  it("ko·en 키 집합이 같다(빠진 키 없음)", () => {
    const { ko, en } = dictionaries();
    expect(Object.keys(en).sort()).toEqual(Object.keys(ko).sort());
    for (const d of DICTS) expect(Object.keys(d.en).sort()).toEqual(Object.keys(d.ko).sort());
  });

  it("빈 문구가 없고, 자리표시({name})가 두 언어에서 같다", () => {
    const { ko, en } = dictionaries();
    // 문장 조각을 빈 문구로 두지 않는다(어순이 다른 두 언어는 {0} 자리표시 한 문장으로 쓴다)
    const empty = Object.keys(ko).filter((k) => ko[k]!.trim() === "" || en[k]!.trim() === "");
    expect(empty).toEqual([]);
    const mismatch = Object.keys(ko).filter((k) => placeholders(en[k]!).join() !== placeholders(ko[k]!).join());
    expect(mismatch).toEqual([]);
  });

  it("영어 사전에는 한글이 없다(언어 이름 \"한국어\"만 예외)", () => {
    const { en } = dictionaries();
    const bad = Object.entries(en).filter(([k, v]) => k !== "lang.ko" && /[가-힣]/.test(v));
    expect(bad).toEqual([]);
  });

  it("고른 적이 없으면 영어다(폰 언어로 자동 선택하지 않는다)", () => {
    localStorage.removeItem("aid.lang");
    useLangForTest(null);
    expect(getLang()).toBe("en");
    expect(t("app.trust")).toBe("The AI never holds your keys");
  });

  it("저장된 값이 이상하면 영어로 둔다", () => {
    localStorage.setItem("aid.lang", "fr");
    useLangForTest(null);
    expect(getLang()).toBe("en");
  });

  it("한국어를 고르면 이 기기에 저장되고, 다시 열어도 한국어다", () => {
    useLangForTest(null);
    setLang("ko");
    expect(localStorage.getItem("aid.lang")).toBe("ko");
    useLangForTest(null); // 다시 연 것처럼 메모리 값을 비운다
    expect(getLang()).toBe("ko");
    expect(t("app.trust")).toBe("AI는 내 키를 갖지 않습니다");
  });

  it("자리표시를 값 그대로 채운다(값은 번역하지 않는다)", () => {
    const key = Object.keys(dictionaries().en).find((k) => placeholders(dictionaries().en[k]!).length > 0);
    if (!key) return;
    const vars = Object.fromEntries(placeholders(dictionaries().en[key]!).map((n) => [n!, "0xABC"]));
    useLangForTest("en");
    expect(t(key as never, vars)).toContain("0xABC");
    expect(t(key as never, vars)).not.toMatch(/\{\w+\}/);
  });

  it("숫자 형식은 언어에 맞추되 값은 같다", () => {
    useLangForTest("en");
    expect(fmtNumber(1234567.5)).toBe("1,234,567.5");
    useLangForTest("ko");
    expect(fmtNumber(1234567.5)).toBe("1,234,567.5");
  });

  it("앱 틀(index.html 고정 문구)과 <html lang>을 언어에 맞춘다", () => {
    const doc = document.implementation.createHTMLDocument("x");
    doc.body.innerHTML = '<header data-i18n-aria="app.spaceAria"><span data-i18n="app.spaceName">My phone vault</span></header><span data-i18n="app.trust"></span>';
    useLangForTest("ko");
    applyDocumentLang(doc);
    expect(doc.documentElement.lang).toBe("ko");
    expect(doc.title).toBe("AID 금고");
    expect(doc.querySelector('[data-i18n="app.trust"]')!.textContent).toBe("AI는 내 키를 갖지 않습니다");
    expect(doc.querySelector("header")!.getAttribute("aria-label")).toBe("지금 있는 곳: 내 폰 금고");
    useLangForTest("en");
    applyDocumentLang(doc);
    expect(doc.documentElement.lang).toBe("en");
    expect(doc.querySelector('[data-i18n="app.spaceName"]')!.textContent).toBe("My phone vault");
  });

  it("서비스 워커 알림용으로 Cache 저장소에 언어만 적는다", async () => {
    useLangForTest(null);
    setLang("ko");
    // setLang은 기다리지 않으므로 끝날 때까지 몇 번 본다
    let v = "";
    for (let i = 0; i < 20 && v !== "ko"; i++) {
      const r = await (await caches.open(SW_LANG_CACHE)).match(SW_LANG_URL);
      v = r ? await r.text() : "";
      if (v !== "ko") await new Promise((res) => setTimeout(res, 10));
    }
    expect(v).toBe("ko");
    setLang("en");
    for (let i = 0; i < 20 && v !== "en"; i++) {
      const r = await (await caches.open(SW_LANG_CACHE)).match(SW_LANG_URL);
      v = r ? await r.text() : "";
      if (v !== "en") await new Promise((res) => setTimeout(res, 10));
    }
    expect(v).toBe("en");
    await caches.delete(SW_LANG_CACHE);
  });
});
