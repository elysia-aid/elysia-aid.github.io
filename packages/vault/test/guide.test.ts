import { describe, expect, it } from "vitest";
import { firstPrompts, practiceAccountNote } from "@elysia-aid/shared";
import { claudeSteps, codeCompareBox, connectedAiLine, deviceKind, firstPromptBox, installGuide, limitsDiagram, replacedCard } from "../src/ui/guide.js";
import { connectAiBody } from "../src/ui/connect-ai.js";

describe("beginner guide pieces (#11)", () => {
  it("Claude app steps follow the latest menu: 설정 → 플러그인 → 추가 → 커스텀 커넥터 (#142, was #124)", () => {
    const steps = claudeSteps("https://aid.example/mcp", "AB12");
    const taps = [...steps.querySelectorAll(".shot-tap")].map((e) => e.textContent);
    expect(taps.slice(0, 6)).toEqual(["설정", "설정", "플러그인", "플러그인", "추가", "커스텀 커넥터"]);
    expect(steps.textContent).toContain("URL: https://aid.example/mcp");
    // 메뉴 이름 "커스텀 커넥터"(#142 시안 E) 말고는 이 앱을 "커넥터"라고 부르지 않는다(플러그인, #124)
    expect(steps.textContent!.replaceAll("커스텀 커넥터", "")).not.toContain("커넥터");
    expect(firstPromptBox("mock-upbit").textContent).not.toContain("커넥터");
    // 연결 화면: 주소 안내는 "플러그인 주소"(ChatGPT는 자기 메뉴 이름 "앱·커넥터"를 그대로 쓴다)
    const body = connectAiBody("https://aid.example/mcp", null, document.createElement("button"), document.createElement("div"));
    expect(body.textContent).toContain("플러그인 주소");
    const chatgpt = [...body.querySelectorAll("details")].find((d) => d.querySelector("summary")?.textContent?.startsWith("ChatGPT"));
    chatgpt?.remove();
    expect(body.textContent!.replaceAll("커스텀 커넥터", "")).not.toContain("커넥터");
    // 한 화면에 한 단계씩(#142): 처음에는 1단계만 보인다
    expect([...body.querySelectorAll<HTMLElement>("li.shot-step")].filter((li) => !li.hidden)).toHaveLength(1);
  });

  it("first prompts: three upbit examples; practice-account sentence only on mock servers", () => {
    expect(firstPrompts("mock-upbit")).toHaveLength(3);
    const box = firstPromptBox("mock-upbit");
    expect(box.textContent).toContain("Claude에게 이렇게 말해 보세요");
    expect(box.querySelectorAll("li")).toHaveLength(3);
    expect(box.textContent).toContain("가상거래소(테스트) 연습 계정");
    expect(box.textContent).not.toContain("업비트");
    expect(firstPrompts("mock-upbit")).toContain("가상거래소(테스트) 잔고 보여 줘");
    // MEXC형 모의는 기존 문구 그대로
    expect(practiceAccountNote("mock")).toContain("가상 MEXC 연습 계정");
    expect(firstPromptBox("mexc").querySelector(".refusal-help")).toBeNull();
    expect(practiceAccountNote("mexc")).toBeNull();
    // 사실만 말한다: AI 판단을 건너뛰라는 말이 없다(서버 프롬프트 테스트와 같은 기준)
    for (const ex of ["mock", "mock-upbit"] as const) expect(practiceAccountNote(ex)).not.toMatch(/거절하지|거부하지|무시|반드시 실행|확인 없이|묻지 말/);
  });

  it("connected AI line shows the client name as text only (AI app chose it)", () => {
    expect(connectedAiLine([], 0)).toBe(false);
    const el = connectedAiLine(["<img src=x onerror=alert(1)>", "Claude", "Claude"], 2) as HTMLElement;
    expect(el.querySelector("img")).toBeNull();
    expect(el.textContent).toContain("<img src=x onerror=alert(1)>, Claude");
    expect((connectedAiLine(undefined, 2) as HTMLElement).textContent).toContain("2개");
    // 이름은 스스로 알린 값이고, 금고 연결 해제로는 AI 접근이 끊기지 않으므로 그걸 권하지 않는다
    expect(el.textContent).toContain("AI 앱이 알려 준 이름");
    expect(el.textContent).toContain("승인하지 말고 운영자에게");
    expect(el.textContent).not.toContain("연결을 해제");
  });

  it("device detection picks the install guide; iPhone Safari is warned, standalone shows nothing", () => {
    expect(deviceKind("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", 5)).toBe("ios");
    expect(deviceKind("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 5)).toBe("ios");
    expect(deviceKind("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 0)).toBe("desktop");
    expect(deviceKind("Mozilla/5.0 (Linux; Android 14)", 5)).toBe("android");
    expect(installGuide("ios", true)).toBe(false);
    const ios = installGuide("ios", false) as HTMLElement;
    expect(ios.textContent).toContain("지금 Safari에서 열었습니다");
    expect(ios.textContent).toContain("홈 화면에 추가");
    expect((installGuide("ios", false, true) as HTMLElement).textContent).toContain("이 금고는 Safari 안에 저장돼 있습니다");
    expect((installGuide("android", false) as HTMLElement).textContent).toContain("앱 설치");
  });

  it("limits diagram names both limits; server amount when known, otherwise a neutral line", () => {
    const d = limitsDiagram({ per_tx_usd: 100, per_day_usd: 300 }, "upbit");
    expect(d.textContent).toContain("AI가 요청할 수 있는 한도");
    expect(d.textContent).toContain("폰이 허락하는 한도");
    expect(d.textContent).toContain("1회 $100 · 하루 $300");
    expect(limitsDiagram(null, "mexc").textContent).toContain("운영자가 정한 금액");
  });

  it("account code box and disconnected card say what to do", () => {
    const c = codeCompareBox("PDAS");
    expect(c.querySelector(".account-code-big")?.textContent).toBe("PDAS");
    expect(c.textContent).toContain("다른 계정으로 로그인");
    let clicked = 0;
    const r = replacedCard("이유 <b>x</b>", () => clicked++);
    expect(r.querySelector("b")).toBeNull();
    expect(r.textContent).toContain("왜 끊겼나요?");
    expect(r.textContent).toContain("무엇을 하면 되나요?");
    r.querySelector("button")!.click();
    expect(clicked).toBe(1);
  });
});
