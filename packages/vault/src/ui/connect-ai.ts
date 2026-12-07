import { h, mount, errorText, copyButton } from "../dom.js";
import type { VaultApi } from "../api.js";
import { serverExchange } from "../server-env.js";
import { accountLine } from "./space.js";
import { claudeSteps, connectedAiLine, firstPromptBox as promptBox } from "./guide.js";

/**
 * #/connect-ai: AI 앱(Claude·ChatGPT)에 elysia AID를 추가하는 방법(claude.ai 메뉴 이름은 "플러그인", ChatGPT는 "앱·커넥터"). 이 일은 폰 금고 밖(PC)에서 하므로
 * 주소·누를 곳·어떤 패스키로 로그인하는지·계정 코드 대조를 한 화면에 화면 순서대로 모은다.
 */
export const connectorUrl = (): string => `${__SERVER_ORIGIN__}/mcp`;

/** 연결 후 AI에게 처음 해 볼 말(서버 거래소 기준) */
export function firstPromptBox(): HTMLElement {
  return promptBox(serverExchange());
}

/**
 * 화면 본문(서버 호출 없음). 실제 화면과 미리보기가 같이 쓴다.
 * account: 계정 이름·코드를 모르면 null(나중에 채운다). check: "연결 확인" 버튼과 결과 자리.
 */
export function connectAiBody(url: string, account: { name: string | null; code: string } | null, check: HTMLElement, out: HTMLElement): HTMLElement {
  const steps = h("div", { class: "claude-steps" }, claudeSteps(url, account?.code ?? null));
  return h(
    "section",
    { class: "card" },
    h("p", {}, "PC의 claude.ai에 elysia AID를 추가하면, AI가 만든 요청이 이 폰으로 옵니다. 약 3분 걸립니다."),
    account ? accountLine(account) : h("div", { class: "acct" }),
    h("p", { class: "muted small" }, "플러그인 주소 (2번에서 붙여 넣기)"),
    h("p", { class: "connector-url mono" }, url),
    copyButton(url, "주소 복사"),
    h("details", { class: "other", open: true }, h("summary", {}, "Claude (claude.ai 웹·데스크톱) 순서"), steps),
    h(
      "details",
      { class: "other" },
      h("summary", {}, "ChatGPT (실험적)"),
      h(
        "ol",
        { class: "steps" },
        h("li", {}, "PC 웹에서 설정 → 앱·커넥터 → 고급 → 개발자 모드를 켭니다(유료 플랜 필요)."),
        h("li", {}, "커넥터 만들기에서 URL에 위 주소를 넣고, 인증은 OAuth를 고릅니다."),
        h("li", {}, "로그인과 계정 코드 확인은 Claude와 같습니다(이 금고의 패스키)."),
      ),
    ),
    check,
    out,
  );
}

export function renderConnectAi(root: HTMLElement, api: VaultApi, go: (r: string) => void): void {
  const url = connectorUrl();
  const out = h("div", { role: "status" });
  const check = h("button", { id: "check-ai" }, "연결 확인");
  const body = connectAiBody(url, null, check, out);
  // 이 금고의 계정(이름·코드). 동의 화면(PC)과 맞춰 보는 기준이다. 받으면 계정 줄과 코드 대조 상자를 채운다.
  void api
    .onboardingStatus()
    .then((st) => {
      if (!st) return;
      body.querySelector(".acct")?.replaceWith(accountLine(st.account));
      body.querySelector(".claude-steps")?.replaceChildren(claudeSteps(url, st.account.code));
    })
    .catch(() => undefined);
  check.addEventListener("click", async () => {
    check.disabled = true;
    try {
      const st = await api.onboardingStatus();
      if (st && st.ai_clients > 0) {
        out.replaceChildren(
          h("p", { class: "ok" }, `연결됨 ✓ (계정 코드 ${st.account.code})`),
          connectedAiLine(st.ai_client_names, st.ai_clients) || "",
          promptBox(st.exchange),
          h("button", { class: "link", id: "connect-ai-manage", onclick: () => go("#/ai-clients") }, "연결된 AI 보기·끊기"),
        );
      } else {
        const code = st?.account.code ?? "";
        out.replaceChildren(
          h("div", { class: "warn small" },
            h("p", {}, `이 금고의 계정(계정 코드 ${code})에 연결된 AI가 아직 없습니다.`),
            h("p", {}, "claude.ai에서 연결을 끝냈는데도 이렇게 나오면 다른 계정으로 로그인한 것입니다. claude.ai 설정 → 플러그인에서 elysia AID 연결을 끊고 다시 연결한 뒤, 동의 화면의 계정 코드가 ", h("strong", {}, code), "인지 확인하세요.")),
        );
      }
    } catch (e) {
      out.replaceChildren(h("p", { class: "bad small" }, errorText(e)));
    } finally {
      check.disabled = false;
    }
  });

  mount(root, h("header", { class: "top" }, h("h1", {}, "AI 연결 (PC)"), h("button", { class: "link", onclick: () => go("#/") }, "홈")), body);
}
