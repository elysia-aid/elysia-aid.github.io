import { beforeAll, describe, expect, it, vi } from "vitest";
import { loadServerEnv, serverExchange, serverHasExchange, serverTestMode } from "../src/server-env.js";
import { renderWelcome } from "../src/ui/home.js";

/**
 * 서버 모드인데 서버 정보(/info)를 받지 못한 시작 화면을 renderWelcome 그대로 그린다(이슈 #22, #128).
 * 실패하는 fetch를 loadServerEnv에 주입해 실제 판단 경로(server-env)를 거친다.
 * server-env는 받은 값을 모듈에 한 번만 담으므로(브라우저 모드에서는 모듈을 다시 불러올 수 없다) 이 파일은 이 경우 하나만 본다.
 */
vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  SERVER_MODE: () => true,
}));

describe("welcome screen in server mode without server info (#22, #128)", () => {
  beforeAll(async () => {
    await loadServerEnv((async () => {
      throw new TypeError("network down");
    }) as unknown as typeof fetch);
  });

  it("서버 정보를 못 받으면 표시는 실제 거래소(mexc)로 다루지만, 거래소 키를 받는 화면과 테스트 모드 기능은 열지 않는다(막는 쪽)", () => {
    expect(serverExchange()).toBe("mexc");
    expect(serverHasExchange()).toBe(false);
    expect(serverTestMode()).toBe(false);
  });

  it("시작 화면은 \"가입하기\" 하나이고 가상거래소·거래소 선택 버튼이 없다", () => {
    const routes: string[] = [];
    const root = document.createElement("div");
    renderWelcome(root, (r) => routes.push(r));
    expect(root.querySelector("#start-upbit")).toBeNull();
    expect(root.querySelector("#start-mexc")).toBeNull();
    expect(root.textContent).not.toContain("가상거래소");
    const start = root.querySelector<HTMLButtonElement>("#start")!;
    expect(start.textContent).toBe("가입하기");
    start.click();
    expect(routes).toEqual(["#/onboarding"]);
    // #142: 가입 안내 문구가 5단계 순서를 말하도록 바뀌었다. 거래소 키가 필요 없다는 뜻은 그대로다
    expect(root.textContent).toContain("거래소 키는 필요하지 않고");
    expect(root.textContent).toContain("계정 → 지갑과 거래소 → 한도 → 알림");
  });
});
