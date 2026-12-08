import { accountLine } from "./space.js";
import { h, mount, errorText, copyButton } from "../dom.js";
import { deviceName, pairDevice, type VaultApi } from "../api.js";
import { saveDevice, type DeviceLink } from "../store.js";
import type { VaultRecord } from "../envelope.js";
import { viewWithPasskey } from "../session.js";
import { serverHasExchange } from "../server-env.js";
import { loginInVault, signupInVault, storedTokenActive, LoginCancelledError, type AccountResult, type ConfirmReplace } from "../account.js";
import { PrfUnsupportedError } from "../passkey.js";
import { autoFormat, clearPendingInvite, formatInvite, formatPairCode, loadPendingInvite, savePendingInvite } from "../format.js";
import { fmtDateTime, t } from "../i18n/index.js";

/**
 * 서버 계정 연결. 계정 패스키(rpId = 서버 RP_ID)를 이 금고 앱 안에서 만들거나 쓴다. 사이트를 오가지 않는다.
 * - 새 계정: 초대 코드 → 패스키 만들기
 * - 기존 계정: 패스키로 로그인
 * - 다른 방법: PC에서 만든 계정의 8자리 연결 코드(이때는 계정 패스키가 이 폰에 없을 수 있다)
 */
export interface AccountCardOpts {
  /** 금고를 같이 만들 때 새 PRF salt를 만든다. null이면 계정 연결만 한다. */
  newPrfSalt: (() => Uint8Array<ArrayBuffer>) | null;
  onDone: (r: AccountResult, prfSalt: Uint8Array<ArrayBuffer> | null) => void;
  onCodePaired: (l: DeviceLink) => void;
  onPrfUnsupported?: () => void;
}

/**
 * 기기 교체 확인(4-1). 이미 다른 금고 앱이 이 계정에 연결돼 있으면, 바꾸기 전에 무엇이 끊기는지 보여 주고 고르게 한다.
 * box 안에 그리고, 고르면 비운다.
 */
export function replacePrompt(box: HTMLElement): ConfirmReplace {
  return (existing) =>
    new Promise<boolean>((resolve) => {
      const pick = (v: boolean) => {
        box.replaceChildren();
        resolve(v);
      };
      const when = fmtDateTime(existing.created_at);
      box.replaceChildren(
        h(
          "div",
          { class: "warn", role: "alert", id: "replace-ask" },
          h("p", {}, h("strong", {}, t("home.link.replaceTitle"))),
          h("p", { class: "small" }, t("home.link.replaceWho", { name: existing.name ?? t("home.link.unnamedDevice"), when })),
          h("p", { class: "small" }, t("home.link.replaceEffect")),
          h("p", { class: "small" }, t("home.link.replaceIos")),
          h("button", { id: "replace-yes", onclick: () => pick(true) }, t("home.link.replaceYes")),
          h("button", { id: "replace-no", class: "secondary", onclick: () => pick(false) }, t("home.link.replaceNo")),
        ),
      );
      box.querySelector<HTMLButtonElement>("#replace-no")?.focus();
    });
}

/**
 * 로그인 409 처리: 이 저장소의 토큰이 지금 활성 기기면(같은 저장소, 예: Android Chrome 탭 ↔ 홈 화면 앱) 묻지 않고 바꾼다.
 * 아니면 box에 확인 상자를 그린다. beforeAsk는 상자를 띄우기 직전에 부른다(진행 문구 지우기 등).
 */
export function confirmUnlessSameStorage(box: HTMLElement, beforeAsk: () => void = () => {}): ConfirmReplace {
  const ask = replacePrompt(box);
  return async (existing) => {
    if (await storedTokenActive(__SERVER_ORIGIN__)) return true;
    beforeAsk();
    return ask(existing);
  };
}

/** 금고가 GitHub Pages(`<금고조직>.github.io`)에서 열렸는가(#93). 이때 aid 웹은 패스키 rpId 밖이라 계정 화면·연결 코드가 없다 */
export function isPagesHost(host: string = location.hostname): boolean {
  return host.endsWith(".github.io");
}

/**
 * 별개 금고 안내(#93, 사용자 결정 2026-12-07: 이전이 아니라 독립 배포). GitHub Pages(`<금고조직>.github.io`)에서 열렸을 때만 보인다.
 * Pages 금고는 자체 서버에 붙고, 패스키가 주소(rpId)에 묶여 있어 vault.elysia.land 금고와 계정·키를 나누지 않는다.
 * 옮기라고 하지 않는다(기존 금고는 그대로 쓸 수 있다).
 */
export function separateVaultNotice(host: string = location.hostname): HTMLElement | null {
  if (!isPagesHost(host)) return null;
  return h(
    "div",
    { class: "muted", id: "separate-notice" },
    h("p", { class: "small" }, h("strong", {}, t("home.link.separateTitle"))),
    h("p", { class: "small" }, t("home.link.separateBody")),
  );
}

export function accountCard(o: AccountCardOpts): HTMLElement {
  const invite = autoFormat(
    h("input", { id: "invite", placeholder: t("home.link.invitePh"), autocomplete: "off", autocapitalize: "characters", spellcheck: "false", maxlength: "11", value: loadPendingInvite() ?? undefined }),
    formatInvite,
  );
  const name = h("input", { id: "acct-name", placeholder: t("home.link.namePh"), required: true, maxlength: "40", autocomplete: "nickname" });
  const out = h("p", { class: "small", role: "status" });
  const ask = h("div", {});
  const confirmReplace = confirmUnlessSameStorage(ask, () => (out.textContent = ""));
  const signup = h("button", { id: "signup" }, t("home.link.signup"));
  const login = h("button", { id: "login", class: "secondary" }, t("home.link.login"));
  const code = autoFormat(h("input", { id: "pair-code", placeholder: t("home.link.codePh"), autocomplete: "off", autocapitalize: "characters", spellcheck: "false", maxlength: "9" }), formatPairCode);
  const codeBtn = h("button", { class: "secondary" }, t("home.link.codeBtn"));
  const busy = (on: boolean) => {
    for (const b of [signup, login, codeBtn]) b.disabled = on;
  };
  const fail = (e: unknown) => {
    busy(false);
    if (e instanceof PrfUnsupportedError && o.onPrfUnsupported) return o.onPrfUnsupported();
    out.className = e instanceof LoginCancelledError ? "muted small" : "bad small";
    out.textContent = errorText(e);
  };
  const run = async (kind: "signup" | "login") => {
    if (kind === "signup" && invite.value.replace(/[\s-]/g, "").length < 10) {
      out.className = "bad small";
      out.textContent = t("home.link.needInvite");
      return;
    }
    if (kind === "signup" && !name.value.trim()) {
      out.className = "bad small";
      out.textContent = t("home.link.needName");
      name.focus();
      return;
    }
    busy(true);
    out.className = "muted small";
    out.textContent = t("home.link.followDevice");
    try {
      const salt = o.newPrfSalt ? o.newPrfSalt() : null;
      const r = kind === "signup" ? await signupInVault(__SERVER_ORIGIN__, { invite: invite.value, name: name.value }, salt) : await loginInVault(__SERVER_ORIGIN__, salt, confirmReplace);
      await saveDevice(r.link);
      if (kind === "signup") clearPendingInvite();
      o.onDone(r, salt);
    } catch (e) {
      fail(e);
    }
  };
  signup.addEventListener("click", () => void run("signup"));
  login.addEventListener("click", () => void run("login"));
  codeBtn.addEventListener("click", async () => {
    busy(true);
    out.className = "muted small";
    out.textContent = t("home.link.connecting");
    try {
      const link = await pairDevice(__SERVER_ORIGIN__, code.value, deviceName());
      await saveDevice(link);
      o.onCodePaired(link);
    } catch (e) {
      fail(e);
    }
  });
  return h(
    "div",
    { class: "account" },
    separateVaultNotice(),
    h("label", { for: "invite" }, t("home.link.inviteLabel")),
    invite,
    h("label", { for: "acct-name" }, t("home.link.nameLabel")),
    name,
    signup,
    h("p", { class: "muted small center" }, t("home.link.haveAccount")),
    login,
    ask,
    out,
    // 연결 코드는 aid 웹 계정 화면에서만 만든다. Pages 금고(aid 웹 패스키 꺼짐)에서는 코드를 받을 곳이 없어 숨긴다(#93).
    // 다른 기기로 옮길 때는 "기존 계정으로 로그인"(기기 교체 확인)을 쓴다.
    !isPagesHost() && h(
      "details",
      { class: "other" },
      h("summary", {}, t("home.link.otherWay")),
      h("p", { class: "muted small" }, t("home.link.otherWayHelp")),
      h("label", { for: "pair-code" }, t("home.link.codeLabel")),
      code,
      codeBtn,
    ),
    h("p", { class: "muted small" }, t("home.link.replacesOthers")),
  );
}

/** 금고가 이미 있는 기기에서 계정만 연결(홈·#/link). PRF는 요청하지 않는다. */
/** #/join/<코드>: 초대 링크로 열었을 때. 코드를 보관하고 크게 보여 준다(iPhone은 홈 화면 앱과 저장소가 달라 다시 입력할 수 있게). */
export function renderJoin(root: HTMLElement, raw: string, hasRecord: boolean, go: (r: string) => void): void {
  const code = formatInvite(raw);
  savePendingInvite(code);
  history.replaceState(null, "", "#/");
  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, t("home.join.title"))),
    h(
      "section",
      { class: "card" },
      h("h2", {}, t("home.join.invited")),
      h("p", { class: "muted small" }, t("home.link.inviteLabel")),
      h("p", { class: "code-big" }, code),
      copyButton(code, t("home.join.copy")),
      hasRecord
        ? h("p", { class: "warn" }, t("home.join.hasVault"))
        : h(
            "div",
            {},
            h("ol", { class: "steps" },
              h("li", {}, t("home.join.step1")),
              h("li", {}, t("home.join.step2")),
            ),
            h("button", { onclick: () => go("#/onboarding") }, t("home.join.here")),
          ),
    ),
  );
}

export function linkCard(onPaired: (link: DeviceLink) => void): HTMLElement {
  return h(
    "section",
    { class: "card" },
    h("h2", {}, t("home.linkCard.title")),
    h("p", {}, t("home.linkCard.intro")),
    accountCard({ newPrfSalt: null, onDone: (r) => onPaired(r.link), onCodePaired: onPaired }),
  );
}

/** #/pair/<code>: 서버 가입·로그인 후 돌아온 자리. */
export async function renderPair(root: HTMLElement, code: string, hasRecord: boolean, go: (r: string) => void, onPaired: (l: DeviceLink) => void): Promise<void> {
  mount(root, h("section", { class: "card" }, h("p", { class: "muted" }, t("home.pair.connecting"))));
  try {
    const link = await pairDevice(__SERVER_ORIGIN__, code, deviceName());
    await saveDevice(link);
    onPaired(link);
    history.replaceState(null, "", "#/");
    mount(
      root,
      h("section", { class: "card" },
        h("p", { class: "ok" }, t("home.pair.connected", { who: link.userHint })),
        hasRecord
          ? h("p", {}, t("home.pair.hasVault"))
          : h("p", {}, t("home.pair.noVault")),
        h("button", { onclick: () => go(hasRecord ? "#/settings" : "#/onboarding") }, hasRecord ? t("home.pair.toSettings") : t("home.pair.continue"))),
    );
  } catch (e) {
    mount(root, h("section", { class: "card" }, h("p", { class: "bad" }, errorText(e)), h("button", { onclick: () => go("#/link") }, t("home.pair.retry"))));
  }
}

export function renderLink(root: HTMLElement, go: (r: string) => void, onPaired: (l: DeviceLink) => void): void {
  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, t("home.serverLink.title")), h("button", { class: "link", onclick: () => go("#/") }, t("home.back"))),
    linkCard((l) => {
      onPaired(l);
      go("#/");
    }),
  );
}

/** 설정: 연결 상태, 주소록 재동기화(생체 인증), 연결 해제 */
export function serverCard(
  link: DeviceLink | null,
  record: VaultRecord | null,
  api: VaultApi,
  go: (r: string) => void,
  unlink: () => Promise<void>,
  account: { name: string | null; code: string } | null = null,
): HTMLElement {
  if (!link) return h("section", { class: "card" }, h("h2", {}, t("home.server.title")), h("p", { class: "warn" }, t("home.server.notConnected")), h("button", { onclick: () => go("#/link") }, t("home.server.connect")));
  const out = h("p", { class: "small" });
  const sync = h("button", { class: "secondary" }, t("home.server.sync"));
  sync.disabled = !record;
  sync.addEventListener("click", async () => {
    sync.disabled = true;
    try {
      const v = await viewWithPasskey(record!);
      // 빈 주소록도 보낸다(서버 사본을 비운다, #128)
      await api.syncAddressBook(v.addressBook);
      out.className = "ok small";
      out.textContent = t("home.server.synced", { n: v.addressBook.length });
    } catch (e) {
      out.className = "bad small";
      out.textContent = errorText(e);
    } finally {
      sync.disabled = false;
    }
  });
  return h(
    "section",
    { class: "card" },
    h("h2", {}, t("home.server.title")),
    account && accountLine(account),
    // 서버 주소는 문제 해결(진단 정보)의 "모드" 줄에 있다
    h("dl", { class: "kv" },
      h("dt", {}, t("home.server.account")), h("dd", { class: "account-name-text" }, account?.name ?? link.userHint),
      h("dt", {}, t("home.server.pairedAt")), h("dd", {}, fmtDateTime(link.pairedAt))),
    // 주소록·조회 키는 거래소 출금·잔고용이다. 거래소 연결이 없는 서버(#128)에서는 보이지 않는다(조회 키 등록은 서버가 404로 거부)
    serverHasExchange() && sync,
    serverHasExchange() && out,
    serverHasExchange() && h("button", { class: "secondary", onclick: () => go("#/read-key") }, t("home.server.readKey")),
    h("button", { class: "danger", onclick: async () => { await unlink(); go("#/"); } }, t("home.server.unlink")),
  );
}
