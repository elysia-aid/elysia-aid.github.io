import { describe, expect, it } from "vitest";
import { welcomeView, type WelcomeEnv } from "../src/ui/home.js";

/**
 * 시작 화면의 업비트 계열 시작 버튼(#start-upbit) 문구(이슈 #22).
 * 이 버튼은 언제나 가상 등록(연습용 키·테스트 지갑)으로 이어지므로, 서버 정보가 없거나 실제 MEXC 서버여서
 * 비활성일 때도 "업비트"가 아니라 가상 표시 이름을 보여야 한다.
 * 환경 값은 renderWelcome이 각 상황에서 만드는 값과 같게 둔다.
 */
const base = { device: "ios", standalone: false } as const;
const ENVS: Record<string, WelcomeEnv> = {
  // 서버 모드인데 /info를 못 받음: serverExchange()·prompts가 mexc, 업비트 계열 비활성.
  // 아래 "MEXC 서버"와 같은 입력이 된다. /info 실패 경로 자체는 welcome-server.test.ts가 renderWelcome으로 확인한다
  "서버 정보 없음": { ...base, upbitOk: false, mexcOk: true, mock: false, server: "mexc", prompts: "mexc" },
  // 실제 MEXC 서버
  "MEXC 서버": { ...base, upbitOk: false, mexcOk: true, mock: false, server: "mexc", prompts: "mexc" },
  // 모의 MEXC 서버
  "모의 MEXC 서버": { ...base, upbitOk: false, mexcOk: true, mock: true, server: "mock", prompts: "mock" },
  // 모의 업비트 서버
  "모의 업비트 서버": { ...base, upbitOk: true, mexcOk: false, mock: true, server: "mock-upbit", prompts: "mock-upbit" },
  // 데모(서버 없음): 둘 다 고를 수 있고 예시는 가상 업비트
  데모: { ...base, upbitOk: true, mexcOk: true, mock: false, server: "mexc", prompts: "mock-upbit" },
};

function render(env: WelcomeEnv) {
  const root = document.createElement("div");
  root.append(...welcomeView(() => {}, env));
  const upbit = root.querySelector<HTMLButtonElement>("#start-upbit")!;
  const mexc = root.querySelector<HTMLButtonElement>("#start-mexc")!;
  return { upbit, mexc };
}

describe("welcome screen start button name (#22)", () => {
  for (const [name, env] of Object.entries(ENVS)) {
    it(`${name}: 업비트 계열 시작 버튼은 가상 표시 이름이고 "업비트"가 아니다`, () => {
      const { upbit } = render(env);
      expect(upbit.textContent).toBe("가상거래소(테스트)로 시작하기");
      expect(upbit.textContent).not.toContain("업비트");
      // 등록 가능 여부(canRegister 결과)는 그대로 버튼 활성 상태로 반영된다
      expect(upbit.disabled).toBe(!env.upbitOk);
    });
  }

  it("서버 정보 없음·MEXC 서버에서는 버튼이 비활성이고, 눌러도 등록으로 가지 않는다", () => {
    for (const name of ["서버 정보 없음", "MEXC 서버"]) {
      const routes: string[] = [];
      const root = document.createElement("div");
      root.append(...welcomeView((r) => routes.push(r), ENVS[name]));
      const upbit = root.querySelector<HTMLButtonElement>("#start-upbit")!;
      expect(upbit.disabled, name).toBe(true);
      upbit.click();
      expect(routes, name).toEqual([]);
    }
  });

  it("MEXC 시작 버튼 문구는 바뀌지 않는다", () => {
    expect(render(ENVS["서버 정보 없음"]).mexc.textContent).toBe("MEXC로 시작하기");
    expect(render(ENVS["MEXC 서버"]).mexc.textContent).toBe("MEXC로 시작하기");
    expect(render(ENVS["모의 MEXC 서버"]).mexc.textContent).toBe("가상 MEXC로 시작하기");
    expect(render(ENVS["데모"]).mexc.textContent).toBe("MEXC로 시작하기");
  });
});
