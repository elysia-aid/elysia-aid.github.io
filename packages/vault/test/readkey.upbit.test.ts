import { describe, expect, it, vi } from "vitest";
import type { VaultApi } from "../src/api.js";
import { renderUpbitReadKey } from "../src/ui/readkey.js";

describe("simulated Upbit balance view-only key screen (#11)", () => {
  it("has no key input and never registers a key; it only shows the status", async () => {
    const putReadKey = vi.fn();
    const deleteReadKey = vi.fn();
    const readKeyStatus = vi.fn().mockResolvedValue({ registered: true, hint: "mock…abcd", verified_at: "2026-11-28T00:00:00.000Z" });
    const api = { readKeyStatus, putReadKey, deleteReadKey } as unknown as VaultApi;
    const root = document.createElement("div");
    await renderUpbitReadKey(root, api, () => {});
    // 실제 업비트 키를 가상 서버에 넣지 못하게 입력 칸이 없다
    expect(root.querySelectorAll("input").length).toBe(0);
    expect(root.textContent).toContain("발급할 필요 없음");
    expect(root.textContent).toContain("등록됨");
    for (const b of root.querySelectorAll("button")) b.click();
    expect(putReadKey).not.toHaveBeenCalled();
    expect(deleteReadKey).not.toHaveBeenCalled();
    // 이슈 #19: 가상 안내는 "가상거래소(테스트)". "업비트"는 접힌 "참고: 실제 업비트라면" 블록(실제 거래소 안내)에만 있다
    const details = root.querySelector("details")!;
    expect(details.querySelector("summary")?.textContent).toBe("참고: 실제 업비트라면");
    details.remove();
    expect(root.textContent).toContain("가상거래소(테스트): 발급할 필요 없음");
    expect(root.textContent).not.toContain("업비트");
  });

  it("when no key is registered, it points to the start button by its actual name (#22)", async () => {
    const readKeyStatus = vi.fn().mockResolvedValue({ registered: false });
    const api = { readKeyStatus } as unknown as VaultApi;
    const root = document.createElement("div");
    await renderUpbitReadKey(root, api, () => {});
    expect(root.querySelector(".warn")?.textContent).toContain("\"가상거래소(테스트)로 시작하기\"로 다시 등록");
  });
});
