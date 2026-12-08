import { beforeAll, describe, expect, it, vi } from "vitest";
import { VAULT_API } from "@elysia-aid/shared";
import { isMockExchange, loadServerEnv, practiceInRealMode, serverAidMode } from "../src/server-env.js";
import { renderWelcome } from "../src/ui/home.js";
import { bandBadgeFor } from "../src/ui/mode-band.js";

/**
 * 실제 모드 서버(임시 운영: AID_MODE=production + 가상거래소)에서 받은 값으로 판단 경로(server-env)를 그대로 거친다(#124).
 * server-env는 값을 모듈에 한 번만 담으므로 이 파일은 이 경우 하나만 본다.
 */
vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  SERVER_MODE: () => true,
}));

describe("real-mode server with a practice exchange (#124)", () => {
  const asked: string[] = [];
  beforeAll(async () => {
    await loadServerEnv((async (url: string) => {
      asked.push(url);
      if (url.endsWith(VAULT_API.infoMode)) return new Response(JSON.stringify({ mode: "real" }), { status: 200 });
      if (url.endsWith(VAULT_API.info)) return new Response(JSON.stringify({ exchange: "mock-upbit" }), { status: 200 });
      return new Response("", { status: 404 });
    }) as unknown as typeof fetch);
  });

  it("서버 정보와 모드를 함께 받는다", () => {
    expect(asked.map((u) => new URL(u, "https://x.example").pathname).sort()).toEqual([VAULT_API.info, VAULT_API.infoMode].sort());
    expect(isMockExchange()).toBe(true);
    expect(serverAidMode()).toBe("real");
    expect(practiceInRealMode()).toBe(true);
  });

  it("맨 위 배지는 \"실제 모드\"(\"모의 거래소\" 아님)", () => {
    expect(bandBadgeFor(serverAidMode(), isMockExchange())!.text).toBe("실제 모드");
  });

  it("시작 화면(#128): 가상거래소 버튼 없이 \"가입하기\" 하나이고, 실제 모드 안내가 보인다", () => {
    const root = document.createElement("div");
    renderWelcome(root, () => {});
    // 예전 서버가 가상거래소를 알려도 가상거래소로 가입하는 버튼은 없다(사용자 결정 2026-12-08)
    expect(root.querySelector("#start-upbit")).toBeNull();
    expect(root.querySelector("#start")?.textContent).toBe("가입하기");
    expect(root.querySelector("#real-mode-note")?.textContent).toContain("실제 모드 서버입니다");
  });
});
