import { afterEach, describe, expect, it, vi } from "vitest";
import { previewApi, previewIndex, renderPreview, SCREENS } from "../src/ui/preview.js";

describe("preview mode (#/preview)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("covers the screens testers see, in order", () => {
    const slugs = SCREENS.map((s) => s.slug);
    for (const s of ["welcome-browser", "welcome", "signup-account", "signup-wallet", "signup-wallet-connected", "signup-wallet-enabled", "signup-limits", "signup-done", "no-vault-home", "address-book", "limits", "connect-ai", "approve-order", "approve-withdraw", "approved", "replaced", "settings", "key-manage"]) expect(slugs).toContain(s);
    // 가입(#142): 계정 → 지갑과 거래소 → 한도 → 완료(알림) 순서. 조회 키·거래 키·"금고 만들기" 단계 화면은 없다
    expect(slugs.indexOf("signup-account")).toBeLessThan(slugs.indexOf("signup-wallet"));
    expect(slugs.indexOf("signup-wallet")).toBeLessThan(slugs.indexOf("signup-limits"));
    expect(slugs.indexOf("signup-limits")).toBeLessThan(slugs.indexOf("signup-done"));
    for (const gone of ["read-key", "read-key-done", "trade-key", "start-upbit", "signup-vault", "signup-push", "stored"]) expect(slugs).not.toContain(gone);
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
    // 시작 화면(#128)은 가상거래소를 쓰지 않는다. 그 화면의 예시 문장은 실제 업비트 공개 시세 비교라 업비트 이름이 맞다(아래에서 따로 본다)
    for (const s of SCREENS.filter((x) => !x.slug.startsWith("welcome"))) {
      const root = document.createElement("div");
      renderPreview(root, `#/preview/${s.slug}`, () => {});
      // 화면 문구 + 버튼·입력값·aria-label·title·placeholder 등 속성까지 본다
      const attrs = [...root.querySelectorAll("*")].flatMap((el) => [...el.attributes].map((a) => a.value));
      const inputs = [...root.querySelectorAll<HTMLInputElement>("input, option")].map((i) => i.value);
      const all = [root.textContent ?? "", ...attrs, ...inputs].join("\n");
      expect(all, s.slug).not.toContain("업비트");
    }
    const root = document.createElement("div");
    // 시작 화면은 금고 만들기 하나(#128, #142 홈 화면 앱): 가상거래소 버튼이 없다
    renderPreview(root, "#/preview/welcome", () => {});
    expect(root.querySelector(".preview-screen #start")!.textContent).toBe("금고 만들기");
    expect(root.querySelector(".preview-screen")!.textContent).not.toContain("가상거래소");
    // 업비트는 공개 시세 예시 문장에만 나온다(가상거래소를 업비트라고 부르지 않는다)
    const firstPrompts = root.querySelector(".preview-screen .first-prompts")!.textContent!;
    expect(root.querySelector(".preview-screen")!.textContent!.replace(firstPrompts, "")).not.toContain("업비트");
    renderPreview(root, "#/preview/approve-order", () => {});
    expect(root.textContent).toContain("거래소: 가상거래소(테스트)");
    // 마켓 표기와 원화 표시는 그대로
    expect(root.textContent).toContain("KRW-BTC");
    expect(root.textContent).toContain("10,000원");
  });

  it("sign-up screens (#142): Safari shows only the install guide, 03 shows the wallet and venues, limits show the recommended values", () => {
    const root = document.createElement("div");
    renderPreview(root, "#/preview/welcome-browser", () => {});
    expect(root.querySelector(".preview-screen #start")).toBeNull();
    expect(root.querySelector(".preview-screen #welcome-install-only")).not.toBeNull();
    renderPreview(root, "#/preview/signup-wallet", () => {});
    expect(root.querySelector(".preview-screen #wallet-connect")).not.toBeNull();
    expect(root.querySelector(".preview-screen #wallet-skip")).not.toBeNull();
    expect(root.querySelector(".preview-screen #venue-pacifica-soon")!.textContent).toBe("준비 중");
    renderPreview(root, "#/preview/signup-wallet-connected", () => {});
    expect(root.querySelector(".preview-screen #wallet-address")!.textContent).toHaveLength(44);
    expect(root.querySelector(".preview-screen #book-save-btn")).not.toBeNull();
    renderPreview(root, "#/preview/signup-wallet-enabled", () => {});
    expect(root.querySelector(".preview-screen #book-saved")!.textContent).toContain("My Phantom");
    expect(root.querySelector(".preview-screen #wallet-next")).not.toBeNull();
    renderPreview(root, "#/preview/signup-limits", () => {});
    expect(root.textContent).toContain("추천값으로 시작");
    expect(root.textContent).toContain("100 USDT");
    renderPreview(root, "#/preview/key-manage", () => {});
    expect(root.textContent).toContain("할 수 없는 일");
    expect(root.textContent).toContain("거래소에서 이 키 폐기하는 방법");
    expect(root.textContent).toContain("서버를 거쳐 확인한 결과입니다");
    renderPreview(root, "#/preview/no-vault-home", () => {});
    // 화면 영역만 본다(위쪽 화면 고르기 목록에는 다른 화면 제목이 있다)
    const ready = root.querySelector(".preview-screen .ready")!;
    expect(root.querySelector(".preview-screen")!.textContent).toContain("금고 만들기");
    // 거래소 연결 없는 서버의 준비 상태에는 주소록·조회 키·화이트리스트 항목이 없다
    expect(ready.textContent).not.toContain("출금 주소록");
    expect(ready.textContent).not.toContain("잔고 보기 전용 키");
    expect(ready.textContent).not.toContain("화이트리스트");
  });

  it("the API stand-in refuses every call", async () => {
    expect(previewApi.mode).toBe("demo");
    await expect(previewApi.pending()).rejects.toThrow("미리보기");
    await expect(previewApi.syncAddressBook([])).rejects.toThrow("미리보기");
  });
});
