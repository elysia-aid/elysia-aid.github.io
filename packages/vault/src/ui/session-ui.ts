import { h } from "../dom.js";
import {
  SESSION_CHOICES,
  SESSION_MAX_USES,
  activeSession,
  fmtSession,
  lockSession,
  sessionMinutes,
  setSessionMinutes,
  type SessionMinutes,
} from "../approval-session.js";
import { t } from "../i18n/index.js";

/** 홈 상단: 살아 있는 승인 세션(남은 시간·건수)과 "지금 잠그기". 세션이 없으면 false. */
export function sessionBand(refresh: () => void): HTMLElement | false {
  const v = activeSession();
  if (!v) return false;
  const label = h("span", {}, t("home.session.band", { state: fmtSession(v) }));
  const box = h(
    "section",
    { class: "session-band", role: "status" },
    h("div", {}, h("strong", {}, "🔓 "), label, h("div", { class: "small" }, t("home.session.bandNote"))),
    h("button", { class: "secondary small-btn", onclick: () => { lockSession(); refresh(); } }, t("home.session.lockNow")),
  );
  const tick = setInterval(() => {
    const now = activeSession();
    if (!box.isConnected || !now) {
      clearInterval(tick);
      if (box.isConnected) refresh();
      return;
    }
    label.textContent = t("home.session.band", { state: fmtSession(now) });
  }, 1000);
  return box;
}

/** 설정: 승인 세션 길이(꺼짐/5분/10분) */
export function sessionSettingsCard(): HTMLElement {
  const name = (m: SessionMinutes) => (m === 0 ? t("home.session.off") : t("home.session.minutes", { m }));
  const current = sessionMinutes();
  const status = h("p", { class: "small", role: "status" });
  const radios = SESSION_CHOICES.map((m) => {
    const input = h("input", { type: "radio", name: "session-minutes", value: String(m), ...(m === current ? { checked: true } : {}) });
    input.addEventListener("change", () => {
      setSessionMinutes(m);
      status.textContent = m === 0 ? t("home.session.turnedOff") : t("home.session.setTo", { m });
    });
    return h("label", { class: "check" }, input, name(m));
  });
  return h(
    "section",
    { class: "card" },
    h("h2", {}, t("home.session.title")),
    h("p", { class: "small" }, t("home.session.intro")),
    h(
      "ul",
      { class: "small" },
      h("li", {}, t("home.session.rule1")),
      h("li", {}, t("home.session.rule2")),
      h("li", {}, t("home.session.rule3", { n: SESSION_MAX_USES })),
      h("li", {}, t("home.session.rule4")),
      h("li", {}, t("home.session.rule5")),
    ),
    ...radios,
    status,
  );
}
