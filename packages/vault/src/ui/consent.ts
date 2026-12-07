import type { OAuthConsentOptionsResponse, OAuthConsentVerifyResponse } from "@elysia-aid/shared";
import { h, mount, errorText } from "../dom.js";
import { consentDecide, consentLogin, consentOptions } from "../account.js";
import { chip } from "./space.js";

/**
 * #/consent/<연결 요청 id>: AI 플러그인 연결(OAuth) 동의(#93).
 * 금고가 GitHub Pages(`<금고조직>.github.io`)로 옮겨 패스키 rpId가 금고 호스트가 되면 aid 웹은 패스키를 쓸 수 없다.
 * 그래서 aid 서버의 동의 화면이 이 화면으로 보낸다. aid 웹 동의 화면과 같은 규칙:
 * - 이 연결을 위해 방금 패스키로 로그인한 사람만(남아 있던 기기 연결로 넘어가지 않는다)
 * - 로그인한 계정의 이름·계정 코드·폰 금고 여부를 보여 주고, 다르면 다른 계정으로 다시 로그인
 * - 허용·거부 뒤 서버가 준 돌아갈 주소는 https·루프백 http일 때만 따라간다
 * 금고 레코드·기기 토큰을 읽지도 바꾸지도 않는다.
 */
export async function renderConsent(root: HTMLElement, reqId: string, navigate: (url: string) => void = (u) => location.assign(u)): Promise<void> {
  const top = h("header", { class: "top" }, h("h1", {}, "AI 연결"));
  mount(root, top, h("section", { class: "card" }, h("p", { class: "muted" }, "연결 요청을 확인하는 중…")));
  let opts: OAuthConsentOptionsResponse;
  try {
    opts = await consentOptions(__SERVER_ORIGIN__, reqId);
  } catch (e) {
    return mount(root, top, failCard(e));
  }
  loginStep(root, top, reqId, opts, navigate);
}

function failCard(e: unknown): HTMLElement {
  return h("section", { class: "card" }, h("p", { class: "bad", role: "alert" }, errorText(e)), h("p", { class: "muted small" }, "AI 앱(예: claude.ai 플러그인)에서 연결을 다시 시작하세요."));
}

function clientLines(c: OAuthConsentOptionsResponse["client"]): HTMLElement[] {
  return [
    h("p", {}, h("strong", { id: "consent-client" }, c.name), "이(가) elysia AID 계정에 연결하려고 합니다."),
    h("p", { class: "muted small" }, "연결 후 돌아갈 곳: ", h("span", { id: "consent-host" }, c.redirect_host)),
  ];
}

function loginStep(root: HTMLElement, top: HTMLElement, reqId: string, opts: OAuthConsentOptionsResponse, navigate: (url: string) => void): void {
  const out = h("p", { class: "small", role: "status" });
  const go = h("button", { id: "consent-login" }, "패스키로 로그인");
  go.addEventListener("click", async () => {
    go.disabled = true;
    out.className = "muted small";
    out.textContent = "기기의 지문·얼굴 인증 화면을 따라 주세요. 폰 금고를 만든 계정의 패스키를 고르세요.";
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
      h("h2", {}, "연결할 계정 확인"),
      ...clientLines(opts.client),
      h("p", { class: "small" }, "연결할 때마다 패스키로 다시 로그인합니다. PC에서는 선택 창의 \"다른 기기 사용\"(QR)로 폰의 패스키를 쓸 수 있습니다."),
      go,
      out,
    ),
  );
}

function decideStep(root: HTMLElement, top: HTMLElement, reqId: string, v: OAuthConsentVerifyResponse, navigate: (url: string) => void): void {
  const out = h("p", { class: "small", role: "status" });
  const allow = h("button", { id: "consent-allow" }, "허용");
  const deny = h("button", { id: "consent-deny", class: "secondary" }, "거부");
  const other = h("button", { id: "consent-other", class: "secondary" }, "다른 계정으로 로그인");
  const decide = async (yes: boolean) => {
    for (const b of [allow, deny, other]) b.disabled = true;
    out.className = "muted small";
    out.textContent = "처리하는 중…";
    try {
      navigate(await consentDecide(__SERVER_ORIGIN__, v.confirm_id, yes));
      out.textContent = yes ? "허용했습니다. AI 앱으로 돌아갑니다." : "거부했습니다. AI 앱으로 돌아갑니다.";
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
      h("h2", {}, "AI 연결 동의"),
      h(
        "div",
        { class: "account-box" },
        h("p", { class: "muted small" }, "연결할 계정 ", chip("cloud", "AID 서버")),
        h("p", { class: "account-name" }, a.name ?? "이름 없는 계정"),
        h("p", {}, "계정 코드 ", h("span", { class: "account-code", id: "consent-code" }, a.code)),
        a.vault_device
          ? h("p", { class: "ok" }, `폰 금고: ${a.vault_device.name ?? "금고"} (${a.vault_device.created_at.slice(0, 10)} 등록)`)
          : h("p", { class: "warn" }, "이 계정에는 연결된 폰 금고가 없습니다. 폰 금고를 만든 계정이 아니라면 \"다른 계정으로 로그인\"을 누르세요."),
        h("p", { class: "muted small" }, "폰 금고 앱 홈에 보이는 계정 코드와 같은지 확인하세요. 다르면 다른 계정입니다."),
        other,
      ),
      ...clientLines(v.client),
      // 남이 보낸 연결 링크로 허용하게 만드는 경우를 막는다(#93 리뷰): 직접 시작한 연결만 허용
      h("p", { class: "warn", id: "consent-own" }, "AI 앱에서 내가 방금 연결을 시작한 경우에만 허용하세요. 누군가 보낸 링크로 이 화면이 열렸다면 거부하세요."),
      h(
        "ul",
        {},
        h("li", {}, "할 수 있는 일: 잔고·주소록 조회, 출금·거래 ", h("strong", {}, "승인 요청 만들기")),
        h("li", {}, "할 수 없는 일: 폰 금고 승인 없이 출금·거래 실행, 거래소 키 읽기"),
      ),
      allow,
      deny,
      out,
    ),
  );
}
