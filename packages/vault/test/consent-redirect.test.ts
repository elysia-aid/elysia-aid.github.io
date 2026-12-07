import { describe, expect, it } from "vitest";
import { VAULT_API } from "@elysia-aid/shared";
import { consentDecide } from "../src/account.js";
import { accountCard, isPagesHost, separateVaultNotice } from "../src/ui/link.js";

/** 서버 응답을 흉내 내는 fetch. 요청 경로·본문을 기록한다 */
function fakeFetch(redirect: string, seen: { url: string; body: unknown }[]): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    seen.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ redirect }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
}

describe("consent decide (#93): the vault checks where the server sends it", () => {
  it("https 콜백은 따라간다(요청 본문은 confirm_id·allow만)", async () => {
    const seen: { url: string; body: unknown }[] = [];
    const url = await consentDecide("https://aid.example", "k".repeat(43), true, fakeFetch("https://claude.ai/cb?code=1", seen));
    expect(url).toBe("https://claude.ai/cb?code=1");
    expect(seen).toEqual([{ url: `https://aid.example${VAULT_API.oauthConsentDecide}`, body: { confirm_id: "k".repeat(43), allow: true } }]);
  });

  it("javascript:·비루프백 http 주소면 이동하지 않고 오류", async () => {
    for (const bad of ["javascript:alert(1)", "http://evil.example/cb", "data:text/html,x"]) {
      await expect(consentDecide("https://aid.example", "k".repeat(43), true, fakeFetch(bad, []))).rejects.toThrow("돌아갈 주소가 안전하지 않아");
    }
  });
});

describe("separate vault notice (#93)", () => {
  it("GitHub Pages 주소에서만 보이고, 이전(옮기라는) 안내가 아니라 별개 금고 안내다", () => {
    const n = separateVaultNotice("elysia-aid.github.io")!;
    expect(n.textContent).toContain("vault.elysia.land 금고와 별개");
    expect(n.textContent).toContain("기존 금고는 그대로 쓸 수 있습니다");
    expect(n.textContent).not.toMatch(/바뀌었습니다|이전|지워도/);
    expect(n.classList.contains("warn")).toBe(false);
    expect(separateVaultNotice("vault.dev.elysia.land")).toBeNull();
    expect(separateVaultNotice("vault.elysia.land")).toBeNull();
    expect(separateVaultNotice("localhost")).toBeNull();
  });

  it("연결 코드 입력(aid 웹 계정 화면에서 받는 코드)은 Pages 금고에서 숨긴다", () => {
    expect(isPagesHost("elysia-aid.github.io")).toBe(true);
    expect(isPagesHost("vault.dev.elysia.land")).toBe(false);
    // 테스트 브라우저는 localhost라 지금은 보인다(test 환경·로컬과 같음)
    const card = accountCard({ newPrfSalt: null, onDone: () => {}, onCodePaired: () => {} });
    expect(card.querySelector("#pair-code")).not.toBeNull();
  });
});
