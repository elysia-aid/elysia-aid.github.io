import { describe, expect, it } from "vitest";
import { stepDefs, stepper } from "../src/ui/onboarding.js";

describe("onboarding stepper progress bar (#125)", () => {
  const defs = stepDefs(true, true, "upbit", "가상거래소(테스트)");

  it("has one segment per step: done before the current step, now at it, empty after; hidden from screen readers", () => {
    const ol = stepper(defs, 3);
    expect(ol.tagName).toBe("OL");
    const bar = ol.querySelector<HTMLElement>(":scope > li.step-bar")!;
    expect(ol.firstElementChild).toBe(bar);
    expect(bar.getAttribute("aria-hidden")).toBe("true");
    const segs = [...bar.querySelectorAll("span")].map((s) => s.className);
    expect(segs).toEqual(defs.map((_, i) => (i + 1 < 3 ? "done" : i + 1 === 3 ? "now" : "")));
    // 단계 목록 항목은 그대로(막대를 빼면 단계 수와 같고, 지금 단계만 aria-current)
    const items = ol.querySelectorAll(":scope > li:not(.step-bar)");
    expect(items.length).toBe(defs.length);
    expect(ol.querySelectorAll("[aria-current='step']").length).toBe(1);
  });

  it("after saving (step past the end) every segment is done", () => {
    const bar = stepper(defs, defs.length + 1).querySelector("li.step-bar")!;
    expect([...bar.querySelectorAll("span")].every((s) => s.className === "done")).toBe(true);
  });
});
