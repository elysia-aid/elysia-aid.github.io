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
