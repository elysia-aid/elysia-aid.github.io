import { afterEach, describe, expect, it } from "vitest";
import { launchPhantom, showPhantomOpenSheet } from "../src/ui/phantom-launch.js";

const url = "https://phantom.com/ul/v1/connect?app_url=https%3A%2F%2Fvault.example&dapp_encryption_public_key=abc&redirect_link=https%3A%2F%2Fvault.example%2F%3Fphantom_req%3Dxyz&cluster=mainnet-beta";

/** location.assign만 기록하는 가짜 창 */
function fakeWin(): { win: Window; assigned: string[] } {
  const assigned: string[] = [];
  const win = { location: { assign: (u: string) => assigned.push(u) }, document } as unknown as Window;
  return { win, assigned };
}

describe("Phantom 열기(iOS는 사용자가 직접 누르는 링크)", () => {
  afterEach(() => document.getElementById("phantom-open-sheet")?.remove());

  it("iOS: 바로 이동하지 않고, 같은 주소의 링크를 띄운다", () => {
    const { win, assigned } = fakeWin();
    launchPhantom(url, "ios", win);
    expect(assigned).toEqual([]);
    const a = document.getElementById("phantom-open-link") as HTMLAnchorElement;
    expect(a).not.toBeNull();
    expect(a.getAttribute("href")).toBe(url);
  });

  it("iOS: 다시 부르면 창은 하나만 남고 새 주소로 바뀐다. 취소하면 닫힌다", () => {
    showPhantomOpenSheet(url);
    const second = url.replace("abc", "def");
    showPhantomOpenSheet(second);
    expect(document.querySelectorAll("#phantom-open-sheet").length).toBe(1);
    expect(document.getElementById("phantom-open-link")!.getAttribute("href")).toBe(second);
    (document.getElementById("phantom-open-cancel") as HTMLButtonElement).click();
    expect(document.getElementById("phantom-open-sheet")).toBeNull();
  });

  it("Phantom 딥링크 주소가 아니면 링크를 만들지 않는다", () => {
    for (const bad of ["https://phantom.com.evil.example/ul/v1/connect?x=1", "javascript:alert(1)", "https://evil.example/"]) {
      expect(() => showPhantomOpenSheet(bad)).toThrow();
    }
    expect(document.getElementById("phantom-open-sheet")).toBeNull();
  });

  it("Android는 intent 주소로, PC는 그대로 이동한다", () => {
    const a = fakeWin();
    launchPhantom(url, "android", a.win);
    expect(a.assigned[0]).toMatch(/^intent:\/\/phantom\.com\/ul\/v1\/connect\?.*#Intent;scheme=https;package=app\.phantom;end$/);
    const d = fakeWin();
    launchPhantom(url, "desktop", d.win);
    expect(d.assigned).toEqual([url]);
    expect(document.getElementById("phantom-open-sheet")).toBeNull();
  });
});

describe("금고 앱이 다시 보일 때 Phantom 응답 화면으로 옮기기", async () => {
  const { phantomResumeRoute } = await import("../src/ui/phantom-return.js");
  const now = Date.parse("2026-12-10T06:00:00Z");
  const pending = (o: { relayed?: boolean; expires_at?: string }) => ({
    loadPending: async () => ({ id: "x", relayed: o.relayed ?? true, expires_at: o.expires_at ?? "2026-12-10T06:05:00Z" }) as never,
  });
  const none = { loadPending: async () => null };

  it("Phoenix·Pacifica·계획 화면에서 중계로 기다리는 요청이 유효하면 응답 화면으로", async () => {
    for (const hash of ["#/phoenix", "#/phoenix/apv_abc", "#/pacifica", "#/plan", "#/plan/plan_0123456789abcdef"]) {
      expect(await phantomResumeRoute(hash, pending({}), now)).toBe("#/phantom-return");
    }
  });

  it("기다리는 요청이 없거나, 중계가 아니거나, 만료됐으면 옮기지 않는다", async () => {
    expect(await phantomResumeRoute("#/phoenix", none, now)).toBeNull();
    expect(await phantomResumeRoute("#/phoenix", pending({ relayed: false }), now)).toBeNull();
    expect(await phantomResumeRoute("#/phoenix", pending({ expires_at: "2026-12-10T05:59:59Z" }), now)).toBeNull();
    expect(await phantomResumeRoute("#/phoenix", { loadPending: async () => { throw new Error("idb"); } }, now)).toBeNull();
  });

  it("다른 화면(홈·가입·설정·응답 화면 자신)에서는 옮기지 않는다", async () => {
    for (const hash of ["#/", "#/signup", "#/settings", "#/phantom-return", "#/phoenixx", "#/planner"]) {
      expect(await phantomResumeRoute(hash, pending({}), now)).toBeNull();
    }
  });
});
