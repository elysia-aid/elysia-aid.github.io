import { describe, expect, it } from "vitest";
import { renderPhoenixPc } from "../src/ui/phoenix-pc.js";
import type { PhoenixHandoffApi } from "../src/phoenix/api.js";

/** PC 위임 화면 아래 build 꼬리말(#124 피드백 5): 금고 홈과 같은 모양. 주소가 틀리거나 서버가 실패해도 보인다 */
describe("PC delegate screen build footer (#124)", () => {
  const failing: PhoenixHandoffApi = {
    view: async () => {
      throw new Error("만료된 주소입니다");
    },
    prepare: async () => {
      throw new Error("x");
    },
    submit: async () => {
      throw new Error("x");
    },
    reported: async () => {
      throw new Error("x");
    },
  };
  const expected = { new_position_authority: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", trader_pda_index: 0 };

  it("올바르지 않은 코드여도 꼬리말이 있다", async () => {
    const root = document.createElement("div");
    await renderPhoenixPc(root, "bad", expected, failing);
    expect(root.querySelector("footer.build")?.textContent).toBe("build test");
  });

  it("서버 조회가 실패해도 꼬리말이 있다", async () => {
    const root = document.createElement("div");
    await renderPhoenixPc(root, "A".repeat(43), expected, failing);
    expect(root.textContent).toContain("만료된 주소입니다");
    expect(root.querySelector("footer.build")?.textContent).toBe("build test");
  });
});
