import { h, mount, errorText, copyButton } from "../dom.js";
import type { VaultApi } from "../api.js";
import { serverExchange } from "../server-env.js";
import { accountLine } from "./space.js";
import { claudeStepper, connectedAiLine, firstPromptBox as promptBox } from "./guide.js";
import { t } from "../i18n/index.js";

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
  // Claude 앱은 한 화면에 한 단계씩 "다음"으로 넘긴다(#142 시안 E). 마지막 단계에서 계정 코드를 맞춰 본다
  const steps = h("div", { class: "claude-steps" }, claudeStepper(url, account?.code ?? null));
  return h(
    "section",
    { class: "card" },
    h("p", {}, t("set.cai.intro")),
    account ? accountLine(account) : h("div", { class: "acct" }),
    h("p", { class: "muted small" }, t("set.cai.urlLabel")),
    h("p", { class: "connector-url mono" }, url),
    copyButton(url, t("set.cai.copyUrl")),
    h("h3", {}, t("set.cai.claudeSteps")),
    steps,
    h(
      "details",
      { class: "other" },
      h("summary", {}, t("set.cai.chatgpt")),
      h(
        "ol",
        { class: "steps" },
        h("li", {}, t("set.cai.gpt1")),
        h("li", {}, t("set.cai.gpt2")),
        h("li", {}, t("set.cai.gpt3")),
      ),
    ),
    check,
    out,
  );
}

export function renderConnectAi(root: HTMLElement, api: VaultApi, go: (r: string) => void): void {
  const url = connectorUrl();
  const out = h("div", { role: "status" });
  const check = h("button", { id: "check-ai" }, t("set.cai.check"));
  const body = connectAiBody(url, null, check, out);
  // 이 금고의 계정(이름·코드). 동의 화면(PC)과 맞춰 보는 기준이다. 받으면 계정 줄과 코드 대조 상자를 채운다.
  void api
    .onboardingStatus()
    .then((st) => {
      if (!st) return;
      body.querySelector(".acct")?.replaceWith(accountLine(st.account));
      // 단계를 다시 만들지 않고 코드 글자만 채운다(사용자가 이미 넘긴 단계를 처음으로 되돌리지 않게)
      for (const el of body.querySelectorAll(".account-code-big")) el.textContent = st.account.code;
    })
    .catch(() => undefined);
  check.addEventListener("click", async () => {
    check.disabled = true;
    try {
      const st = await api.onboardingStatus();
      if (st && st.ai_clients > 0) {
        out.replaceChildren(
          h("p", { class: "ok" }, t("set.cai.connected", { code: st.account.code })),
          connectedAiLine(st.ai_client_names, st.ai_clients) || "",
          promptBox(st.exchange),
          h("button", { class: "link", id: "connect-ai-manage", onclick: () => go("#/ai-clients") }, t("set.ai.open")),
        );
      } else {
        const code = st?.account.code ?? "";
        out.replaceChildren(
          h("div", { class: "warn small" },
            h("p", {}, t("set.cai.none", { code })),
            h("p", {}, t("set.cai.wrongAcctBefore"), h("strong", {}, code), t("set.cai.wrongAcctAfter"))),
        );
      }
    } catch (e) {
      out.replaceChildren(h("p", { class: "bad small" }, errorText(e)));
    } finally {
      check.disabled = false;
    }
  });

  mount(root, h("header", { class: "top" }, h("h1", {}, t("set.cai.title")), h("button", { class: "link", onclick: () => go("#/") }, t("common.home"))), body);
}
