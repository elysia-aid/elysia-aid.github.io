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
      const when = new Date(existing.created_at).toLocaleString();
      box.replaceChildren(
        h(
          "div",
          { class: "warn", role: "alert", id: "replace-ask" },
          h("p", {}, h("strong", {}, "이 계정은 이미 다른 금고 앱에 연결돼 있습니다.")),
          h("p", { class: "small" }, `연결된 앱: ${existing.name ?? "이름 없는 기기"} · ${when} 연결`),
          h("p", { class: "small" }, "이 기기로 바꾸면 그 앱은 연결이 끊겨 알림과 승인 요청을 더 받지 못합니다. 그 앱에 저장된 주소록과 거래·출금 키는 이 기기로 옮겨지지 않습니다."),
          h("p", { class: "small" }, "iPhone에서는 Safari와 홈 화면 앱이 서로 다른 금고입니다. 홈 화면 앱을 쓰고 있었다면 취소하고 그 앱을 여세요."),
          h("button", { id: "replace-yes", onclick: () => pick(true) }, "이 기기로 바꾸기"),
          h("button", { id: "replace-no", class: "secondary", onclick: () => pick(false) }, "취소 (기존 앱 계속 쓰기)"),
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
    h("p", { class: "small" }, h("strong", {}, "이 금고는 vault.elysia.land 금고와 별개입니다.")),
    h("p", { class: "small" }, "서버와 패스키가 따로라 계정·거래소 키·주소록이 공유되지 않습니다. 여기서 쓰려면 새로 가입하고 키를 다시 등록하세요. 기존 금고는 그대로 쓸 수 있습니다."),
  );
}

export function accountCard(o: AccountCardOpts): HTMLElement {
  const invite = autoFormat(
    h("input", { id: "invite", placeholder: "10자리 (하이픈은 자동)", autocomplete: "off", autocapitalize: "characters", spellcheck: "false", maxlength: "11", value: loadPendingInvite() ?? undefined }),
    formatInvite,
  );
  const name = h("input", { id: "acct-name", placeholder: "예: 홍길동", required: true, maxlength: "40", autocomplete: "nickname" });
  const out = h("p", { class: "small", role: "status" });
  const ask = h("div", {});
  const confirmReplace = confirmUnlessSameStorage(ask, () => (out.textContent = ""));
  const signup = h("button", { id: "signup" }, "초대 코드로 계정 만들기");
  const login = h("button", { id: "login", class: "secondary" }, "기존 계정으로 로그인");
  const code = autoFormat(h("input", { id: "pair-code", placeholder: "8자리 (하이픈은 자동)", autocomplete: "off", autocapitalize: "characters", spellcheck: "false", maxlength: "9" }), formatPairCode);
  const codeBtn = h("button", { class: "secondary" }, "코드로 연결");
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
      out.textContent = "초대 코드 10자리를 입력하세요.";
      return;
    }
    if (kind === "signup" && !name.value.trim()) {
      out.className = "bad small";
      out.textContent = "이름을 입력하세요. 패스키 선택 창과 AI 연결 화면에서 이 계정을 구분하는 데 쓰입니다.";
      name.focus();
      return;
    }
    busy(true);
    out.className = "muted small";
    out.textContent = "기기의 지문·얼굴 인증 화면을 따라 주세요.";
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
    out.textContent = "연결 중…";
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
    h("label", { for: "invite" }, "초대 코드"),
    invite,
    h("label", { for: "acct-name" }, "이름"),
    name,
    signup,
    h("p", { class: "muted small center" }, "이미 계정이 있나요?"),
    login,
    ask,
    out,
    // 연결 코드는 aid 웹 계정 화면에서만 만든다. Pages 금고(aid 웹 패스키 꺼짐)에서는 코드를 받을 곳이 없어 숨긴다(#93).
    // 다른 기기로 옮길 때는 "기존 계정으로 로그인"(기기 교체 확인)을 쓴다.
    !isPagesHost() && h(
      "details",
      { class: "other" },
      h("summary", {}, "다른 방법: 연결 코드 입력"),
      h("p", { class: "muted small" }, "PC에서 계정을 만들었다면 AID 서버 계정 화면의 8자리 연결 코드를 입력하세요."),
      h("label", { for: "pair-code" }, "연결 코드"),
      code,
      codeBtn,
    ),
    h("p", { class: "muted small" }, "새로 연결하면 같은 계정에 연결돼 있던 다른 금고 기기는 해제됩니다."),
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
    h("header", { class: "top" }, h("h1", {}, "초대")),
    h(
      "section",
      { class: "card" },
      h("h2", {}, "elysia AID 테스트에 초대되었습니다"),
      h("p", { class: "muted small" }, "초대 코드"),
      h("p", { class: "code-big" }, code),
      copyButton(code, "코드 복사"),
      hasRecord
        ? h("p", { class: "warn" }, "이 기기에는 이미 금고가 있습니다. 새 계정으로 하려면 설정에서 금고를 지운 뒤 다시 여세요.")
        : h(
            "div",
            {},
            h("ol", { class: "steps" },
              h("li", {}, "이 화면을 홈 화면에 추가합니다(Android: 메뉴 ⋮ → 홈 화면에 추가, iPhone: 공유 → 홈 화면에 추가)."),
              h("li", {}, "홈 화면 아이콘으로 열고 \"처음 등록하기\"를 누릅니다. 코드는 자동으로 채워집니다(iPhone은 위 코드를 입력)."),
            ),
            h("button", { onclick: () => go("#/onboarding") }, "이 화면에서 바로 등록하기"),
          ),
    ),
  );
}

export function linkCard(onPaired: (link: DeviceLink) => void): HTMLElement {
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "서버 계정 연결"),
    h("p", {}, "AI가 만든 승인 요청을 받으려면 이 금고를 elysia AID 계정에 연결해야 합니다."),
    accountCard({ newPrfSalt: null, onDone: (r) => onPaired(r.link), onCodePaired: onPaired }),
  );
}

/** #/pair/<code>: 서버 가입·로그인 후 돌아온 자리. */
export async function renderPair(root: HTMLElement, code: string, hasRecord: boolean, go: (r: string) => void, onPaired: (l: DeviceLink) => void): Promise<void> {
  mount(root, h("section", { class: "card" }, h("p", { class: "muted" }, "서버에 연결하는 중…")));
  try {
    const link = await pairDevice(__SERVER_ORIGIN__, code, deviceName());
    await saveDevice(link);
    onPaired(link);
    history.replaceState(null, "", "#/");
    mount(
      root,
      h("section", { class: "card" },
        h("p", { class: "ok" }, `연결됨: ${link.userHint}`),
        hasRecord
          ? h("p", {}, "이 기기에는 이미 금고가 있습니다. 설정에서 주소록을 서버에 다시 동기화하세요.")
          : h("p", {}, "이제 이 기기에 금고를 만듭니다."),
        h("button", { onclick: () => go(hasRecord ? "#/settings" : "#/onboarding") }, hasRecord ? "설정으로" : "금고 만들기 계속")),
    );
  } catch (e) {
    mount(root, h("section", { class: "card" }, h("p", { class: "bad" }, errorText(e)), h("button", { onclick: () => go("#/link") }, "다시 연결")));
  }
}

export function renderLink(root: HTMLElement, go: (r: string) => void, onPaired: (l: DeviceLink) => void): void {
  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, "서버 연결"), h("button", { class: "link", onclick: () => go("#/") }, "돌아가기")),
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
  if (!link) return h("section", { class: "card" }, h("h2", {}, "서버"), h("p", { class: "warn" }, "연결되지 않음"), h("button", { onclick: () => go("#/link") }, "서버 연결"));
  const out = h("p", { class: "small" });
  const sync = h("button", { class: "secondary" }, "주소록 서버에 다시 보내기 (생체 인증)");
  sync.disabled = !record;
  sync.addEventListener("click", async () => {
    sync.disabled = true;
    try {
      const v = await viewWithPasskey(record!);
      // 빈 주소록도 보낸다(서버 사본을 비운다, #128)
      await api.syncAddressBook(v.addressBook);
      out.className = "ok small";
      out.textContent = `주소록 ${v.addressBook.length}개를 서버에 보냈습니다.`;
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
    h("h2", {}, "서버"),
    account && accountLine(account),
    // 서버 주소는 문제 해결(진단 정보)의 "모드" 줄에 있다
    h("dl", { class: "kv" },
      h("dt", {}, "계정"), h("dd", { class: "account-name-text" }, account?.name ?? link.userHint),
      h("dt", {}, "연결 시각"), h("dd", {}, new Date(link.pairedAt).toLocaleString())),
    // 주소록·조회 키는 거래소 출금·잔고용이다. 거래소 연결이 없는 서버(#128)에서는 보이지 않는다(조회 키 등록은 서버가 404로 거부)
    serverHasExchange() && sync,
    serverHasExchange() && out,
    serverHasExchange() && h("button", { class: "secondary", onclick: () => go("#/read-key") }, "잔고 보기 전용 키"),
    h("button", { class: "danger", onclick: async () => { await unlink(); go("#/"); } }, "이 기기 연결 해제"),
  );
}
