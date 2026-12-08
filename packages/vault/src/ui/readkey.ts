import { type ReadKeyRejectReason } from "@elysia-aid/shared";
import { exchangeDisplayName } from "../i18n/exchange-name.js";
import { h, mount, errorText } from "../dom.js";
import type { VaultApi } from "../api.js";
import { serverExchange, venueName } from "../server-env.js";
import { fmtDateTime, t } from "../i18n/index.js";

/**
 * MEXC 조회 키(D7) 등록 화면. 이 키는 금고에 저장하지 않고 서버로만 보낸다.
 * 서버가 부작용 없는 호출로 권한을 탐침해 거래·출금 권한이 있으면 거부한다.
 * IP 바인딩은 API로 확인할 수 없어 사용자 확인을 받는다.
 */
/** 거부 이유 문구. 읽는 순간의 언어로 만든다(#134: 이름은 그대로 두고 값은 getter) */
export const READ_KEY_REASON: Record<ReadKeyRejectReason, string> = {
  get invalid_key() { return t("set.rk.reason.invalid_key"); },
  get ip_not_allowed() { return t("set.rk.reason.ip_not_allowed"); },
  get read_failed() { return t("set.rk.reason.read_failed"); },
  get withdraw_read_failed() { return t("set.rk.reason.withdraw_read_failed"); },
  get has_trade_permission() { return t("set.rk.reason.has_trade_permission"); },
  get has_withdraw_permission() { return t("set.rk.reason.has_withdraw_permission"); },
  get probe_inconclusive() { return t("set.rk.reason.probe_inconclusive"); },
};

/** MEXC 조회 키 만드는 방법(설정 화면과 단계형 등록 1단계가 같이 쓴다, #45) */
export function mexcReadKeyGuide(): HTMLElement[] {
  return [
    h("p", { class: "muted small" }, t("set.rk.guideNote")),
    h("ol", { class: "steps" },
      h("li", {}, t("set.rk.step1")),
      h("li", {}, t("set.rk.step2")),
      h("li", {}, t("set.rk.step3")),
      h("li", {}, t("set.rk.step4")),
      h("li", {}, t("set.pasteKeys"))),
  ];
}

export async function renderReadKey(root: HTMLElement, api: VaultApi, go: (r: string) => void): Promise<void> {
  if (serverExchange() === "mock-upbit") return renderUpbitReadKey(root, api, go);
  // 거래소 연결이 없는 서버(#128): 조회 키를 받지 않는다(서버도 404). 실제 키를 넣는 칸을 보여 주지 않는다
  if (serverExchange() === "none") {
    return void mount(root,
      h("header", { class: "top" }, h("h1", {}, t("set.rk.title")), h("button", { class: "link", onclick: () => go("#/settings") }, t("set.title"))),
      h("section", { class: "card", id: "read-key-none" }, h("p", {}, t("set.rk.noExchange"))));
  }
  const ak = h("input", { autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "128" });
  const sk = h("input", { type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "256" });
  const ro = h("input", { type: "checkbox" });
  const ip = h("input", { type: "checkbox" });
  const out = h("div", {});
  const btn = h("button", {}, t("set.rk.register"));
  const statusBox = h("div", {});

  const showStatus = async () => {
    try {
      const s = await api.readKeyStatus();
      statusBox.replaceChildren(
        s.registered
          // hint·시각은 서버가 준 값(표시만)
          ? h("p", { class: "ok small" }, t("set.rk.registered", { hint: String(s.hint), date: fmtDateTime(s.verified_at!) }))
          : h("p", { class: "muted small" }, t("set.rk.none")),
        s.registered ? h("button", { class: "danger", onclick: async () => { await api.deleteReadKey(); await showStatus(); } }, t("set.rk.delete")) : "",
      );
    } catch (e) {
      statusBox.replaceChildren(h("p", { class: "bad small" }, errorText(e)));
    }
  };

  btn.addEventListener("click", async () => {
    const access_key = ak.value.trim();
    const secret = sk.value.trim();
    if (!access_key || !secret) return void out.replaceChildren(h("p", { class: "bad" }, t("set.bothRequired")));
    if (!ro.checked || !ip.checked) return void out.replaceChildren(h("p", { class: "bad" }, t("set.rk.checkBoth")));
    btn.disabled = true;
    out.replaceChildren(h("p", { class: "muted" }, t("set.rk.checking")));
    try {
      const r = await api.putReadKey({ access_key, secret, confirmed_read_only: true, confirmed_ip_bound: true });
      if (r.ok) {
        out.replaceChildren(h("p", { class: "ok" }, t("set.rk.ok")));
        ak.value = "";
      } else {
        out.replaceChildren(h("p", { class: "bad" }, READ_KEY_REASON[r.reason]));
      }
    } catch (e) {
      out.replaceChildren(h("p", { class: "bad" }, errorText(e)));
    } finally {
      // 시크릿은 화면에 남기지 않는다
      sk.value = "";
      btn.disabled = false;
      await showStatus();
    }
  });

  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, t("set.rk.title")), h("button", { class: "link", onclick: () => go("#/settings") }, t("set.title"))),
    h("section", { class: "card" },
      h("h2", {}, t("set.rk.cardTitle")),
      h("p", {}, t("set.rk.intro")),
      ...mexcReadKeyGuide(),
      h("p", { class: "muted small" }, t("set.rk.serverOnly")),
      h("label", {}, "Access Key"), ak,
      h("label", {}, "Secret Key"), sk,
      h("label", {}, ro, t("set.rk.confirmRo")),
      h("label", {}, ip, t("set.rk.confirmIp")),
      btn,
      out),
    h("section", { class: "card" }, h("h2", {}, t("set.rk.status")), statusBox),
  );
  await showStatus();
}

/**
 * 가상 업비트: 잔고 보기 전용 키는 금고를 만들 때 자동으로 등록한다(onboarding step4Upbit). 키 발급 안내가 필요 없다.
 * 입력 칸을 두지 않는다(실제 업비트 키를 가상 서버에 넣지 않게). 상태만 보여 준다.
 */
export async function renderUpbitReadKey(root: HTMLElement, api: VaultApi, go: (r: string) => void): Promise<void> {
  const statusBox = h("div", {}, h("p", { class: "muted small" }, t("set.rk.checkingShort")));
  const U = venueName("upbit");
  // 아래 "참고"는 나중에 연결할 실제 업비트(#12) 안내라 실제 거래소 이름을 쓴다
  const real = exchangeDisplayName("upbit");
  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, t("set.rk.title")), h("button", { class: "link", onclick: () => go("#/settings") }, t("set.title"))),
    h("section", { class: "card" },
      h("h2", {}, t("set.rk.upbit.noNeed", { venue: U })),
      h("p", {}, t("set.rk.upbit.auto", { venue: U })),
      h("p", { class: "muted small" }, t("set.rk.upbit.use")),
      h("details", { class: "other" },
        h("summary", {}, t("set.rk.upbit.ref", { real })),
        h("ol", { class: "steps small" },
          h("li", {}, t("set.rk.upbit.s1", { real })),
          h("li", {}, t("set.rk.upbit.s2")),
          h("li", {}, t("set.rk.upbit.s3")),
          h("li", {}, t("set.rk.upbit.s4", { real }))))),
    h("section", { class: "card" }, h("h2", {}, t("set.rk.status")), statusBox),
  );
  try {
    const s = await api.readKeyStatus();
    statusBox.replaceChildren(
      s.registered
        ? h("p", { class: "ok small" }, t("set.rk.upbit.registered", { date: fmtDateTime(s.verified_at!) }))
        // 시작 화면 버튼 이름을 그대로 가리킨다. 그 버튼은 언제나 가상 표시 이름이다(home.ts welcomeView, #22)
        : h("p", { class: "warn small" }, t("set.rk.upbit.missing", { name: exchangeDisplayName("mock-upbit") })),
    );
  } catch (e) {
    statusBox.replaceChildren(h("p", { class: "bad small" }, errorText(e)));
  }
}
