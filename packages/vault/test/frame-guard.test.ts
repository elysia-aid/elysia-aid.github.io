import { describe, expect, it } from "vitest";
import { framedMessage, isFramed, refuseIfFramed } from "../src/frame-guard.js";

const top = {} as Window;

describe("frame guard (rule 7: no frame-ancestors on GitHub Pages)", () => {
  it("top-level window is not framed", () => {
    const w = { self: top, top } as unknown as Window;
    expect(isFramed(w)).toBe(false);
  });

  it("different top means framed", () => {
    expect(isFramed({ self: {} as Window, top } as unknown as Window)).toBe(true);
  });

  it("cross-origin top that throws on access is treated as framed", () => {
    const w = {
      self: {} as Window,
      get top(): Window {
        throw new DOMException("Blocked a frame", "SecurityError");
      },
    } as unknown as Window;
    expect(isFramed(w)).toBe(true);
  });

  it("refuseIfFramed replaces the page with a notice and reports true", () => {
    const doc = document.implementation.createHTMLDocument("t");
    doc.body.innerHTML = `<main id="app"><input type="password"></main>`;
    expect(refuseIfFramed({ self: {} as Window, top } as unknown as Window, doc)).toBe(true);
    expect(doc.body.textContent).toBe(framedMessage());
    expect(framedMessage()).toContain("다른 페이지 안에서 열리지 않습니다");
    expect(doc.querySelector("input")).toBeNull();
  });

  it("refuseIfFramed leaves a top-level page alone", () => {
    const doc = document.implementation.createHTMLDocument("t");
    doc.body.innerHTML = `<main id="app"></main>`;
    expect(refuseIfFramed({ self: top, top } as unknown as Window, doc)).toBe(false);
    expect(doc.getElementById("app")).not.toBeNull();
  });
});
