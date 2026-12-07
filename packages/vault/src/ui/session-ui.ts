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

/** 홈 상단: 살아 있는 승인 세션(남은 시간·건수)과 "지금 잠그기". 세션이 없으면 false. */
export function sessionBand(refresh: () => void): HTMLElement | false {
  const v = activeSession();
  if (!v) return false;
  const label = h("span", {}, `승인 세션 ${fmtSession(v)}`);
  const box = h(
    "section",
    { class: "session-band", role: "status" },
    h("div", {}, h("strong", {}, "🔓 "), label, h("div", { class: "small" }, "현물 주문은 탭으로 승인됩니다. 출금은 생체 인증.")),
    h("button", { class: "secondary small-btn", onclick: () => { lockSession(); refresh(); } }, "지금 잠그기"),
  );
  const tick = setInterval(() => {
    const now = activeSession();
    if (!box.isConnected || !now) {
      clearInterval(tick);
      if (box.isConnected) refresh();
      return;
    }
    label.textContent = `승인 세션 ${fmtSession(now)}`;
  }, 1000);
  return box;
}

/** 설정: 승인 세션 길이(꺼짐/5분/10분) */
export function sessionSettingsCard(): HTMLElement {
  const name = (m: SessionMinutes) => (m === 0 ? "끄기 (매번 생체 인증)" : `${m}분`);
  const current = sessionMinutes();
  const status = h("p", { class: "small", role: "status" });
  const radios = SESSION_CHOICES.map((m) => {
    const input = h("input", { type: "radio", name: "session-minutes", value: String(m), ...(m === current ? { checked: true } : {}) });
    input.addEventListener("change", () => {
      setSessionMinutes(m);
      status.textContent = m === 0 ? "꺼졌습니다. 살아 있던 세션도 잠갔습니다." : `${m}분으로 설정했습니다. 다음 생체 인증 승인부터 적용됩니다.`;
    });
    return h("label", { class: "check" }, input, name(m));
  });
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "승인 세션"),
    h("p", { class: "small" }, "생체 인증으로 한 번 승인하면, 정한 시간 동안 현물 주문은 내용을 확인하고 탭만으로 승인합니다."),
    h(
      "ul",
      { class: "small" },
      h("li", {}, "출금은 언제나 매번 생체 인증합니다."),
      h("li", {}, "출금 권한이 있거나 권한을 확인하지 못한 키로 서명하는 주문도 매번 생체 인증합니다. 거래 키의 출금 권한 확인 기능이 생기기 전까지는 모든 키가 여기에 해당해 세션이 시작되지 않습니다."),
      h("li", {}, `세션당 최대 ${SESSION_MAX_USES}건, 시간은 연장되지 않습니다.`),
      h("li", {}, "1회 한도·허용 심볼 검사와 서버 재검증은 그대로입니다."),
      h("li", {}, "앱이 다시 열리거나 '지금 잠그기'를 누르면 끝납니다. 키는 메모리에만 있고 저장하지 않습니다."),
    ),
    ...radios,
    status,
  );
}
