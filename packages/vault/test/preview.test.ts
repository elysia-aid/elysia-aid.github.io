import { afterEach, describe, expect, it, vi } from "vitest";
import { previewApi, previewIndex, renderPreview, SCREENS } from "../src/ui/preview.js";

describe("preview mode (#/preview)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("covers the screens testers see, in order", () => {
    const slugs = SCREENS.map((s) => s.slug);
    for (const s of ["welcome", "start-upbit", "read-key", "read-key-done", "read-only-home", "address-book", "trade-key", "limits", "connect-ai", "approve-order", "approve-withdraw", "approved", "replaced", "settings", "key-manage"]) expect(slugs).toContain(s);
    // 단계형 등록(#45): 조회 키 → 주소록 → 거래 키 순서
    expect(slugs.indexOf("read-key")).toBeLessThan(slugs.indexOf("address-book"));
    expect(slugs.indexOf("address-book")).toBeLessThan(slugs.indexOf("trade-key"));
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(previewIndex("#/preview")).toBe(0);
    expect(previewIndex("#/preview/limits")).toBe(slugs.indexOf("limits"));
    expect(previewIndex("#/preview/nope")).toBe(0);
  });

  it("every screen renders with the band, inert and with all controls disabled; no server, storage or passkey calls", async () => {
    const fetchSpy = vi.spyOn(window, "fetch");
    const idbSpy = vi.spyOn(indexedDB, "open");
    const getSpy = vi.spyOn(navigator.credentials, "get");
    const createSpy = vi.spyOn(navigator.credentials, "create");
    const before = JSON.stringify({ ...localStorage });
    for (const s of SCREENS) {
      const root = document.createElement("div");
      renderPreview(root, `#/preview/${s.slug}`, () => {});
      expect(root.querySelector("#preview-band")?.textContent).toContain("미리보기");
      const screen = root.querySelector<HTMLElement>(".preview-screen")!;
      expect(screen.hasAttribute("inert")).toBe(true);
      const controls = [...screen.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input, select, textarea")];
      expect(controls.every((c) => c.disabled), s.slug).toBe(true);
      // 비활성 버튼을 눌러도 아무 일도 없다
      for (const c of controls) c.click();
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(idbSpy).not.toHaveBeenCalled();
    expect(getSpy).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
    expect(JSON.stringify({ ...localStorage })).toBe(before);
  });

  it("approval screens show the sample params; home shows the connected AI", () => {
    const root = document.createElement("div");
    renderPreview(root, "#/preview/approve-withdraw", () => {});
    expect(root.textContent).toContain("테스트 지갑");
    expect(root.textContent).toContain("처음 보내는 주소입니다");
    renderPreview(root, "#/preview/approved", () => {});
    expect(root.querySelector("h1")?.textContent).toBe("승인 요청 (예시)");
    expect(root.textContent).toContain("실제 요청이 아니며");
    renderPreview(root, "#/preview/home", () => {});
    expect(root.querySelector("#connected-ai")?.textContent).toContain("Claude");
  });

  it("mock-upbit screens say 가상거래소(테스트), never 업비트 (issue #19)", () => {
    for (const s of SCREENS) {
      const root = document.createElement("div");
      renderPreview(root, `#/preview/${s.slug}`, () => {});
      // 화면 문구 + 버튼·입력값·aria-label·title·placeholder 등 속성까지 본다
      const attrs = [...root.querySelectorAll("*")].flatMap((el) => [...el.attributes].map((a) => a.value));
      const inputs = [...root.querySelectorAll<HTMLInputElement>("input, option")].map((i) => i.value);
      const all = [root.textContent ?? "", ...attrs, ...inputs].join("\n");
      expect(all, s.slug).not.toContain("업비트");
    }
    const root = document.createElement("div");
    renderPreview(root, "#/preview/welcome", () => {});
    expect(root.textContent).toContain("가상거래소(테스트)로 시작하기");
    renderPreview(root, "#/preview/approve-order", () => {});
    expect(root.textContent).toContain("거래소: 가상거래소(테스트)");
    // 마켓 표기와 원화 표시는 그대로
    expect(root.textContent).toContain("KRW-BTC");
    expect(root.textContent).toContain("10,000원");
  });

  it("staged registration screens (#45): C·D notice on the trade key, per-key can/cannot and revoke guidance in key management", () => {
    const root = document.createElement("div");
    renderPreview(root, "#/preview/trade-key", () => {});
    expect(root.textContent).toContain("거래도 매번 폰 승인이 필요하고, 자동 주문은 쓸 수 없습니다");
    expect(root.textContent).toContain("2단계");
    renderPreview(root, "#/preview/key-manage", () => {});
    expect(root.textContent).toContain("할 수 없는 일");
    expect(root.textContent).toContain("거래소에서 이 키 폐기하는 방법");
    expect(root.textContent).toContain("서버를 거쳐 확인한 결과입니다");
    renderPreview(root, "#/preview/read-only-home", () => {});
    expect(root.textContent).toContain("2단계: 거래 키 추가하고 금고 만들기");
  });

  it("the API stand-in refuses every call", async () => {
    expect(previewApi.mode).toBe("demo");
    await expect(previewApi.pending()).rejects.toThrow("미리보기");
    await expect(previewApi.syncAddressBook([])).rejects.toThrow("미리보기");
  });
});
