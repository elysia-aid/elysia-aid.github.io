import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * AI 플러그인 연결 동의 화면(#/consent, #93). 서버 호출(account.js)만 대역으로 바꾸고 화면 흐름을 본다.
 * 서버가 준 돌아갈 주소 검사는 consent-redirect.test.ts(실제 account.js)에서 본다.
 */
const calls: string[] = [];
const OPTS = { flow_id: "f".repeat(43), options: { challenge: "c".repeat(43) }, client: { name: "테스트 AI", redirect_host: "claude.ai" } };
const VERIFIED = {
  confirm_id: "k".repeat(43),
  client: OPTS.client,
  account: { name: "테스터", code: "PDAS", vault_device: { name: "Android", created_at: "2026-12-06T00:00:00Z" } },
};
let loginFails = false;
let decideResult: string | Error = "https://claude.ai/api/mcp/auth_callback?code=x&state=s";

vi.mock("../src/account.js", () => ({
  consentOptions: async (_o: string, req: string) => {
    calls.push(`options:${req.slice(0, 3)}`);
    return OPTS;
  },
  consentLogin: async () => {
    calls.push("login");
    if (loginFails) throw new Error("패스키를 확인하지 못했습니다.");
    return VERIFIED;
  },
  consentDecide: async (_o: string, id: string, allow: boolean) => {
    calls.push(`decide:${allow}:${id.slice(0, 3)}`);
    if (decideResult instanceof Error) throw decideResult;
    return decideResult;
  },
}));

const { renderConsent } = await import("../src/ui/consent.js");
const REQ = "r".repeat(43);
const tick = () => new Promise((r) => setTimeout(r, 0));
const btn = (root: HTMLElement, id: string) => root.querySelector<HTMLButtonElement>(`#${id}`)!;

describe("consent screen (#93)", () => {
  beforeEach(() => {
    calls.length = 0;
    loginFails = false;
    decideResult = "https://claude.ai/api/mcp/auth_callback?code=x&state=s";
  });

  it("요청 정보 → 패스키 로그인 → 계정 코드·폰 금고 표시 → 허용하면 돌아갈 주소로 이동", async () => {
    const root = document.createElement("div");
    const went: string[] = [];
    await renderConsent(root, REQ, (u) => went.push(u));
    expect(root.querySelector("#consent-client")?.textContent).toBe("테스트 AI");
    expect(root.querySelector("#consent-host")?.textContent).toBe("claude.ai");
    expect(root.querySelector("#consent-allow"), "no allow button before the passkey login").toBeNull();
    btn(root, "consent-login").click();
    await tick();
    expect(root.querySelector("#consent-code")?.textContent).toBe("PDAS");
    expect(root.textContent).toContain("폰 금고: Android (2026-12-06 등록)");
    expect(root.querySelector("#consent-own")?.textContent).toContain("내가 방금 연결을 시작한 경우에만 허용");
    btn(root, "consent-allow").click();
    await tick();
    expect(went).toEqual(["https://claude.ai/api/mcp/auth_callback?code=x&state=s"]);
    expect(calls).toEqual(["options:rrr", "login", "decide:true:kkk"]);
  });

  it("거부도 같은 경로(허용=false), \"다른 계정으로 로그인\"은 같은 요청으로 처음부터", async () => {
    const root = document.createElement("div");
    const went: string[] = [];
    await renderConsent(root, REQ, (u) => went.push(u));
    btn(root, "consent-login").click();
    await tick();
    btn(root, "consent-other").click();
    await tick();
    expect(root.querySelector("#consent-allow")).toBeNull();
    expect(btn(root, "consent-login")).toBeTruthy();
    btn(root, "consent-login").click();
    await tick();
    btn(root, "consent-deny").click();
    await tick();
    expect(calls).toEqual(["options:rrr", "login", "options:rrr", "login", "decide:false:kkk"]);
    expect(went.length).toBe(1);
  });

  it("패스키 실패면 오류를 보이고 다시 누를 수 있다(새 flow), 이동 거부면 이동하지 않는다", async () => {
    const root = document.createElement("div");
    const went: string[] = [];
    await renderConsent(root, REQ, (u) => went.push(u));
    loginFails = true;
    btn(root, "consent-login").click();
    await tick();
    await tick();
    expect(root.textContent).toContain("패스키를 확인하지 못했습니다.");
    expect(btn(root, "consent-login").disabled).toBe(false);
    loginFails = false;
    decideResult = new Error("돌아갈 주소가 안전하지 않아 이동하지 않았습니다.");
    btn(root, "consent-login").click();
    await tick();
    btn(root, "consent-allow").click();
    await tick();
    expect(went).toEqual([]);
    expect(root.textContent).toContain("돌아갈 주소가 안전하지 않아");
  });
});
