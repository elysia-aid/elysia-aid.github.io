import { describe, expect, it } from "vitest";
import { applyDocumentLang, useLangForTest } from "../src/i18n/index.js";
import { bandBadgeFor, markModeBand, practiceTag } from "../src/ui/mode-band.js";
import { installRehearsalBanner, REHEARSAL_BANNER_ID } from "../src/ui/rehearsal-banner.js";
import styleCss from "../src/style.css?raw";
import { welcomeView, vaultCheckCard, type WelcomeEnv } from "../src/ui/home.js";
import type { VaultRecord } from "../src/envelope.js";

/**
 * 맨 위 배지와 "연습" 표시(#124 피드백 2). 실제 모드(AID_MODE=production)는 거래소가 가상이어도 "모의 거래소"가 아니라 "실제 모드"다.
 */
function band(): HTMLElement {
  const el = document.createElement("header");
  el.className = "space";
  const name = document.createElement("span");
  name.className = "space-name";
  name.textContent = "내 폰 금고";
  el.append(name);
  return el;
}

describe("mode badge (#124)", () => {
  it("실제 모드: 거래소가 가상이어도 배지는 \"실제 모드\"이고 \"모의\"가 보이지 않는다", () => {
    const b = band();
    markModeBand(b, bandBadgeFor("real", true));
    const chip = b.querySelector(".chip.mode-badge")!;
    expect(chip.textContent).toBe("실제 모드");
    expect(chip.classList.contains("real")).toBe(true);
    expect(chip.getAttribute("title")).toContain("Phoenix");
    expect(b.textContent).not.toContain("모의");
    // 실제 모드 + 실제 거래소
    expect(bandBadgeFor("real", false)!.title).toBe("실제 자금이 움직입니다.");
  });

  it("개발·테스트 모드: 모의 거래소면 지금처럼 \"모의 거래소\", 아니면 \"개발·테스트 모드\"", () => {
    const b = band();
    markModeBand(b, bandBadgeFor("test", true));
    expect(b.querySelector(".chip.mode-badge")!.textContent).toBe("모의 거래소");
    expect(b.querySelector(".chip.mock")).not.toBeNull();
    expect(bandBadgeFor("test", false)).toMatchObject({ text: "개발·테스트 모드", kind: "test" });
  });

  it("서버 모드를 모르면(이전 서버·조회 실패) 지금 동작 그대로: 모의 거래소일 때만 배지", () => {
    expect(bandBadgeFor(null, true)).toMatchObject({ text: "모의 거래소", kind: "mock" });
    // 모를 때는 "실제 자산은 이동하지 않습니다"라고 단정하지 않는다
    expect(bandBadgeFor(null, true)!.title).toContain("실제 자금일 수 있습니다");
    expect(bandBadgeFor("test", true)!.title).toBe("실제 자산은 이동하지 않습니다");
    expect(bandBadgeFor(null, false)).toBeNull();
  });

  it("배지는 하나만 남고, 모드가 바뀌면 바뀐다", () => {
    const b = band();
    markModeBand(b, bandBadgeFor("test", true));
    markModeBand(b, bandBadgeFor("test", true));
    markModeBand(b, bandBadgeFor("real", true));
    expect(b.querySelectorAll(".chip.mode-badge")).toHaveLength(1);
    expect(b.querySelector(".chip.mode-badge")!.textContent).toBe("실제 모드");
    // 배지는 공간 이름 바로 뒤
    expect(b.querySelector(".space-name")!.nextElementSibling?.textContent).toBe("실제 모드");
    markModeBand(b, null);
    expect(b.querySelector(".chip.mode-badge")).toBeNull();
    markModeBand(null, bandBadgeFor("real", true));
  });

  it("연습 표시는 글자만 넣는다", () => {
    const t = practiceTag();
    expect(t.textContent).toBe("연습");
    expect(t.className).toBe("tag practice");
  });
});

describe("welcome and vault card in real mode with a practice exchange (#124)", () => {
  const base: WelcomeEnv = { upbitOk: true, mexcOk: false, mock: true, server: "mock-upbit", prompts: "mock-upbit", device: "ios", standalone: false };

  it("실제 모드: 가상거래소 시작 버튼에 \"연습\"이 붙고, 거래소는 연습·Phoenix는 실제 자금이라고 구분해 알린다", () => {
    const root = document.createElement("div");
    root.append(...welcomeView(() => {}, { ...base, practice: true }));
    const upbit = root.querySelector<HTMLButtonElement>("#start-upbit")!;
    expect(upbit.querySelector(".tag.practice")?.textContent).toBe("연습");
    expect(upbit.textContent).toBe("연습가상거래소(테스트)로 시작하기");
    const note = root.querySelector("#real-mode-note")!;
    expect(note.textContent).toContain("실제 모드");
    expect(note.textContent).toContain("연습용 가상거래소");
    expect(note.textContent).toContain("Phoenix(솔라나) 주문은 켜져 있으면 메인넷 실제 자금");
  });

  it("개발·테스트 모드(또는 모름): 지금 화면 그대로(연습 표시·안내 없음)", () => {
    for (const practice of [false, undefined]) {
      const root = document.createElement("div");
      root.append(...welcomeView(() => {}, { ...base, practice }));
      expect(root.querySelector(".tag.practice")).toBeNull();
      expect(root.querySelector("#real-mode-note")).toBeNull();
      expect(root.querySelector("#start-upbit")!.textContent).toBe("가상거래소(테스트)로 시작하기");
    }
  });

  it("금고 카드 제목: 실제 모드의 가상거래소 금고면 \"연습\"", () => {
    const record = { meta: { created_at: "2026-12-08T00:00:00.000Z" } } as unknown as VaultRecord;
    const practice = vaultCheckCard(record, true);
    expect(practice.querySelector("h2")!.textContent).toBe("연습금고");
    // 연습은 거래소 키뿐: Phoenix 주문 키(실제 자금)도 이 금고 패스키로 보호된다고 알린다
    expect(practice.querySelector("#vault-phoenix-note")!.textContent).toContain("Phoenix 주문 키(실제 자금)");
    const normal = vaultCheckCard(record, false);
    expect(normal.querySelector("h2")!.textContent).toBe("금고");
    expect(normal.querySelector("#vault-phoenix-note")).toBeNull();
  });
});

describe("local rehearsal banner (PR #206 review 7)", () => {
  it("rehearsal vault: one fixed banner at the very top of the page, outside the re-rendered #app, in the chosen language", () => {
    document.getElementById(REHEARSAL_BANNER_ID)?.remove();
    const app = document.createElement("main");
    app.id = "app-banner-test";
    document.body.append(app);
    const el = installRehearsalBanner(document, true)!;
    expect(el.textContent).toBe("로컬 리허설 · 시험용 · 실제 키·자금 금지");
    expect(document.body.firstElementChild).toBe(el);
    expect(el.classList.contains("rehearsal-banner")).toBe(true);
    // 고정 띠: 화면을 내려도 맨 위에 붙어 있다(style.css)
    expect(styleCss).toMatch(/\.rehearsal-banner \{ position: sticky; top: 0;/);
    // 화면(#app)을 다시 그려도 남고, 다시 불러도 하나뿐이다
    app.replaceChildren(document.createElement("section"));
    expect(installRehearsalBanner(document, true)).toBe(el);
    expect(document.querySelectorAll(`#${REHEARSAL_BANNER_ID}`)).toHaveLength(1);
    // 언어를 바꾸면 앱 틀 문구와 함께 바뀐다
    useLangForTest("en");
    applyDocumentLang(document);
    expect(el.textContent).toBe("Local rehearsal · for testing only · no real keys or funds");
    el.remove();
    app.remove();
  });

  it("not a rehearsal vault (every deployed build): no banner", () => {
    document.getElementById(REHEARSAL_BANNER_ID)?.remove();
    expect(installRehearsalBanner(document, false)).toBeNull();
    expect(document.getElementById(REHEARSAL_BANNER_ID)).toBeNull();
  });
});
