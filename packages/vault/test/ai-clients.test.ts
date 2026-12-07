import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectedAiClient } from "@elysia-aid/shared";
import type { VaultApi } from "../src/api.js";

/**
 * 연결된 AI 목록·끊기 화면(#/ai-clients, #95). 서버(VaultApi)와 패스키는 대역으로 바꾸고 화면 흐름을 본다.
 * 서버 쪽 검사(같은 계정 패스키, 토큰 무효)는 server/test/vault-ai-clients.test.ts에서 본다.
 */
const calls: string[] = [];
let passkeyFails = false;
vi.mock("../src/passkey.js", () => ({
  loginAccountPasskey: async (o: { challenge: string }, prf: unknown) => {
    calls.push(`passkey:${o.challenge.slice(0, 3)}:${prf === null ? "noprf" : "prf"}`);
    if (passkeyFails) throw new Error("인증하지 못했습니다.");
    return { registration: null, response: { id: "cred" } };
  },
}));

const { renderAiClients } = await import("../src/ui/ai-clients.js");

const CLAUDE: ConnectedAiClient = {
  client_id: "client-1",
  name: "Claude <b>",
  redirect_hosts: ["claude.ai"],
  connected_at: "2026-12-07T01:00:00.000Z",
  last_used_at: "2026-12-07T02:00:00.000Z",
};

function fakeApi(initial: ConnectedAiClient[], verifyError?: Error) {
  let clients = [...initial];
  const api = {
    mode: "server",
    aiClients: async () => {
      calls.push("list");
      return clients;
    },
    aiClientRevokeOptions: async (id: string) => {
      calls.push(`options:${id}`);
      return { flow_id: "f".repeat(43), options: { challenge: "c".repeat(43) }, client: clients.find((c) => c.client_id === id)! };
    },
    aiClientRevokeVerify: async (b: { flow_id: string; response: unknown }) => {
      calls.push(`verify:${b.flow_id.slice(0, 3)}`);
      if (verifyError) throw verifyError;
      clients = clients.filter((c) => c.client_id !== "client-1");
      return { revoked_tokens: 2 };
    },
  };
  return api as unknown as VaultApi;
}

const tick = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
const btn = (root: HTMLElement, id: string) => root.querySelector<HTMLButtonElement>(`#${id}`)!;

describe("connected AI screen (#95)", () => {
  beforeEach(() => {
    calls.length = 0;
    passkeyFails = false;
  });

  it("목록(이름·돌아갈 곳·연결 시각·마지막 사용) → 끊기 → 한 번 더 확인 → 패스키 → 끊긴 뒤 목록 갱신", async () => {
    const root = document.createElement("div");
    await renderAiClients(root, fakeApi([CLAUDE]), () => undefined);
    expect(root.querySelector(".ai-client-name")?.textContent).toBe("Claude <b>");
    expect(root.querySelector(".ai-client-name b"), "AI-supplied name is text, not HTML").toBeNull();
    expect(root.querySelector(".ai-client-host")?.textContent).toBe("claude.ai");
    expect(root.textContent).toContain("연결한 때:");
    expect(root.textContent).toContain("마지막 사용:");

    btn(root, "ai-revoke-0").click();
    expect(calls).toEqual(["list"]);
    expect(root.textContent).toContain("연결을 끊을까요?");
    expect(root.querySelector("#ai-revoke-pending-note")?.textContent).toContain("이미 보낸 승인 요청은 금고에 남습니다");
    btn(root, "ai-revoke-confirm").click();
    await tick();
    expect(calls).toEqual(["list", "options:client-1", "passkey:ccc:noprf", "verify:fff", "list"]);
    expect(root.querySelector("#ai-clients-status")?.textContent).toContain("Claude <b> 연결을 끊었습니다");
    expect(root.querySelector("#ai-clients-empty")).toBeTruthy();
  });

  it("취소하면 아무것도 보내지 않는다", async () => {
    const root = document.createElement("div");
    await renderAiClients(root, fakeApi([CLAUDE]), () => undefined);
    btn(root, "ai-revoke-0").click();
    btn(root, "ai-revoke-cancel").click();
    await tick();
    expect(calls).toEqual(["list", "list"]);
    expect(root.querySelector("#ai-revoke-0")).toBeTruthy();
  });

  it("패스키 실패·서버 거부면 끊지 않고 오류를 보이며 다시 누를 수 있다", async () => {
    const root = document.createElement("div");
    await renderAiClients(root, fakeApi([CLAUDE], new Error("이 금고 계정의 패스키가 아닙니다.")), () => undefined);
    btn(root, "ai-revoke-0").click();
    passkeyFails = true;
    btn(root, "ai-revoke-confirm").click();
    await tick();
    expect(root.textContent).toContain("인증하지 못했습니다.");
    expect(calls).not.toContain("verify:fff");
    expect(btn(root, "ai-revoke-confirm").disabled).toBe(false);

    passkeyFails = false;
    btn(root, "ai-revoke-confirm").click();
    await tick();
    expect(root.textContent).toContain("이 금고 계정의 패스키가 아닙니다.");
    expect(root.querySelector(".ai-client-name")?.textContent).toBe("Claude <b>");
    expect(root.querySelector("#ai-clients-status")?.textContent).toBe("");
  });

  it("연결된 AI가 없으면 연결 방법으로 안내한다", async () => {
    const root = document.createElement("div");
    const went: string[] = [];
    await renderAiClients(root, fakeApi([]), (r) => went.push(r));
    expect(root.querySelector("#ai-clients-empty")?.textContent).toContain("연결된 AI가 없습니다");
    root.querySelector<HTMLButtonElement>("button.secondary")!.click();
    expect(went).toEqual(["#/connect-ai"]);
  });
});
