import type { OAuthConsentOptionsResponse, OAuthConsentVerifyResponse } from "@elysia-aid/shared";
import { h, mount, errorText } from "../dom.js";
import { consentDecide, consentLogin, consentOptions } from "../account.js";
import { chip } from "./space.js";
import { t } from "../i18n/index.js";
import { rich } from "./guide.js";

/**
 * #/consent/<연결 요청 id>: AI 플러그인 연결(OAuth) 동의(#93).
 * 금고가 GitHub Pages(`<금고조직>.github.io`)로 옮겨 패스키 rpId가 금고 호스트가 되면 aid 웹은 패스키를 쓸 수 없다.
 * 그래서 aid 서버의 동의 화면이 이 화면으로 보낸다. aid 웹 동의 화면과 같은 규칙:
 * - 이 연결을 위해 방금 패스키로 로그인한 사람만(남아 있던 기기 연결로 넘어가지 않는다)
 * - 로그인한 계정의 이름·계정 코드·폰 금고 여부를 보여 주고, 다르면 다른 계정으로 다시 로그인
 * - 허용·거부 뒤 서버가 준 돌아갈 주소는 https·루프백 http일 때만 따라간다
 * 금고 레코드·기기 토큰을 읽지도 바꾸지도 않는다.
 * 서버가 준 글자(AI 이름, 돌아갈 곳, 계정 이름·코드, 폰 금고 이름·등록일)는 번역하지 않고 그대로 보여 준다.
 */
export async function renderConsent(root: HTMLElement, reqId: string, navigate: (url: string) => void = (u) => location.assign(u)): Promise<void> {
  const top = h("header", { class: "top" }, h("h1", {}, t("set.con.title")));
  mount(root, top, h("section", { class: "card" }, h("p", { class: "muted" }, t("set.con.checking"))));
  let opts: OAuthConsentOptionsResponse;
  try {
    opts = await consentOptions(__SERVER_ORIGIN__, reqId);
  } catch (e) {
    return mount(root, top, failCard(e));
  }
  loginStep(root, top, reqId, opts, navigate);
}

function failCard(e: unknown): HTMLElement {
  return h("section", { class: "card" }, h("p", { class: "bad", role: "alert" }, errorText(e)), h("p", { class: "muted small" }, t("set.con.restart")));
}

function clientLines(c: OAuthConsentOptionsResponse["client"]): HTMLElement[] {
  return [
    h("p", {}, h("strong", { id: "consent-client" }, c.name), t("set.con.wants")),
    h("p", { class: "muted small" }, t("set.con.redirect"), h("span", { id: "consent-host" }, c.redirect_host)),
  ];
}

function loginStep(root: HTMLElement, top: HTMLElement, reqId: string, opts: OAuthConsentOptionsResponse, navigate: (url: string) => void): void {
  const out = h("p", { class: "small", role: "status" });
  const go = h("button", { id: "consent-login" }, t("set.con.login"));
  go.addEventListener("click", async () => {
    go.disabled = true;
    out.className = "muted small";
    out.textContent = t("set.con.follow");
    try {
      const v = await consentLogin(__SERVER_ORIGIN__, opts);
      decideStep(root, top, reqId, v, navigate);
    } catch (e) {
      go.disabled = false;
      out.className = "bad small";
      out.textContent = errorText(e);
      // flow는 1회용이다: 다시 누를 수 있게 새 옵션을 받아 둔다
      opts = await consentOptions(__SERVER_ORIGIN__, reqId).catch(() => opts);
    }
  });
  mount(
    root,
    top,
    h(
      "section",
      { class: "card" },
      h("h2", {}, t("set.con.loginTitle")),
      ...clientLines(opts.client),
      h("p", { class: "small" }, t("set.con.reLogin")),
      go,
      out,
    ),
  );
}

function decideStep(root: HTMLElement, top: HTMLElement, reqId: string, v: OAuthConsentVerifyResponse, navigate: (url: string) => void): void {
  const out = h("p", { class: "small", role: "status" });
  const allow = h("button", { id: "consent-allow" }, t("set.con.allow"));
  const deny = h("button", { id: "consent-deny", class: "secondary" }, t("set.con.deny"));
  const other = h("button", { id: "consent-other", class: "secondary" }, t("set.con.other"));
  const decide = async (yes: boolean) => {
    for (const b of [allow, deny, other]) b.disabled = true;
    out.className = "muted small";
    out.textContent = t("set.con.processing");
    try {
      navigate(await consentDecide(__SERVER_ORIGIN__, v.confirm_id, yes));
      out.textContent = yes ? t("set.con.allowed") : t("set.con.denied");
    } catch (e) {
      out.className = "bad small";
      out.textContent = errorText(e);
    }
  };
  allow.addEventListener("click", () => void decide(true));
  deny.addEventListener("click", () => void decide(false));
  // 확인만 버리고 같은 연결 요청으로 다시 로그인한다. 서버의 confirm_id는 이 페이지 메모리에만 있고 3분 뒤 만료된다.
  // 거부(decide allow=false)를 보내지 않는 것은 의도다: 보내면 연결 요청 자체가 지워져 맞는 계정으로 다시 할 수 없다.
  other.addEventListener("click", () => void renderConsent(root, reqId, navigate));
  const a = v.account;
  mount(
    root,
    top,
    h(
      "section",
      { class: "card" },
      h("h2", {}, t("set.con.consentTitle")),
      h(
        "div",
        { class: "account-box" },
        h("p", { class: "muted small" }, t("set.con.acct"), chip("cloud", t("set.con.chipServer"))),
        h("p", { class: "account-name" }, a.name ?? t("set.con.noName")),
        h("p", {}, t("set.con.code"), h("span", { class: "account-code", id: "consent-code" }, a.code)),
        a.vault_device
          ? h("p", { class: "ok" }, t("set.con.vault", { name: a.vault_device.name ?? t("set.con.vaultDefault"), date: a.vault_device.created_at.slice(0, 10) }))
          : h("p", { class: "warn" }, t("set.con.noVault")),
        h("p", { class: "muted small" }, t("set.con.matchCode")),
        other,
      ),
      ...clientLines(v.client),
      // 남이 보낸 연결 링크로 허용하게 만드는 경우를 막는다(#93 리뷰): 직접 시작한 연결만 허용
      h("p", { class: "warn", id: "consent-own" }, t("set.con.own")),
      h(
        "ul",
        {},
        h("li", {}, ...rich(t("set.con.can"), h("strong", {}, t("set.con.canStrong")))),
        h("li", {}, t("set.con.cannot")),
      ),
      allow,
      deny,
      out,
    ),
  );
}
