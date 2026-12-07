import { beforeAll, describe, expect, it, vi } from "vitest";
import { loadServerEnv, serverExchange, canRegister } from "../src/server-env.js";
import { renderWelcome } from "../src/ui/home.js";

/**
 * 서버 모드인데 서버 정보(/info)를 받지 못한 시작 화면을 renderWelcome 그대로 그린다(이슈 #22).
 * welcome.test.ts는 welcomeView에 환경 값을 직접 넣으므로 "서버 정보 없음"과 "MEXC 서버"가 같은 입력이 된다.
 * 여기서는 실패하는 fetch를 loadServerEnv에 주입해 실제 판단 경로(server-env)를 거친다.
 * server-env는 받은 값을 모듈에 한 번만 담으므로(브라우저 모드에서는 모듈을 다시 불러올 수 없다) 이 파일은 이 경우 하나만 본다.
 */
vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  SERVER_MODE: () => true,
}));

describe("welcome screen in server mode without server info (#22)", () => {
  beforeAll(async () => {
    await loadServerEnv((async () => {
      throw new TypeError("network down");
    }) as unknown as typeof fetch);
  });

  it("서버 정보를 못 받으면 실제 거래소로 다루고(mexc) 업비트 계열 등록은 막는다", () => {
    expect(serverExchange()).toBe("mexc");
    expect(canRegister("upbit")).toBe(false);
  });

  it("업비트 계열 시작 버튼은 비활성이고 \"가상거래소(테스트)로 시작하기\"로 보이며, 눌러도 등록으로 가지 않는다", () => {
    const routes: string[] = [];
    const root = document.createElement("div");
    renderWelcome(root, (r) => routes.push(r));
    const upbit = root.querySelector<HTMLButtonElement>("#start-upbit")!;
    expect(upbit.textContent).toBe("가상거래소(테스트)로 시작하기");
    expect(upbit.textContent).not.toContain("업비트");
    expect(upbit.disabled).toBe(true);
    upbit.click();
    expect(routes).toEqual([]);
  });
});
