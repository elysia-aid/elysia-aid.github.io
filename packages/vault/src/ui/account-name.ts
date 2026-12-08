import { h, errorText } from "../dom.js";
import type { VaultApi } from "../api.js";
import type { VaultRecord } from "../envelope.js";
import { assertUserHandle, renameStoredPasskey } from "../passkey.js";
import { accountLine } from "./space.js";
import { t } from "../i18n/index.js";

/**
 * 설정: 계정 이름 정하기 + 저장된 패스키 이름 바꾸기.
 * PC에서 QR로 로그인할 때 폰의 계정 선택 창에 "AID 사용자"처럼 구분 안 되는 이름이 보이는 문제를 고친다.
 * 1) 서버에 이름 저장(동의 화면·금고·AI 응답에 바로 반영)
 * 2) 생체 인증 1회로 user handle을 받아, 지원 브라우저면 폰·비밀번호 관리자의 패스키 이름도 바꿔 달라고 알린다.
 * 계정 이름(r.name)과 패스키 이름(r.passkey_name)은 서버가 돌려준 값이라 번역하지 않고 그대로 넣는다.
 */
export function accountNameCard(api: VaultApi, record: VaultRecord, account: { name: string | null; code: string }): HTMLElement {
  const input = h("input", { id: "account-name", maxlength: "40", placeholder: t("onb.accountName.placeholder"), autocomplete: "nickname", value: account.name ?? undefined });
  const out = h("div", { role: "status" });
  const line = h("div", {}, accountLine(account));
  const btn = h("button", { class: "secondary" }, t("onb.accountName.btn"));
  btn.addEventListener("click", async () => {
    const name = input.value.trim();
    if (!name) {
      out.replaceChildren(h("p", { class: "bad small" }, t("onb.accountName.empty")));
      return;
    }
    btn.disabled = true;
    out.replaceChildren(h("p", { class: "muted small" }, t("onb.accountName.progress")));
    try {
      const r = await api.renameAccount(name);
      line.replaceChildren(accountLine({ name: r.name, code: account.code }));
      // 같은 화면의 다른 계정 표시(서버 카드 등)도 새 이름으로 맞춘다
      for (const el of document.querySelectorAll(".account-line strong, .account-name-text")) el.textContent = r.name;
      const rpId = record.meta.rp_id ?? location.hostname;
      let result: "signalled" | "unsupported" | "no_handle";
      try {
        const handle = await assertUserHandle(record.credential_id, record.meta.rp_id);
        result = handle ? await renameStoredPasskey(rpId, handle, r.passkey_name) : "no_handle";
      } catch (e) {
        out.replaceChildren(
          h("p", { class: "ok small" }, t("onb.accountName.saved", { name: r.name })),
          h("p", { class: "warn small" }, t("onb.accountName.renameFailed", { error: errorText(e) })),
        );
        return;
      }
      out.replaceChildren(
        h("p", { class: "ok small" }, t("onb.accountName.saved", { name: r.name })),
        result === "signalled"
          ? h("p", { class: "small" }, t("onb.accountName.signalled", { name: r.passkey_name }))
          : h("p", { class: "warn small" }, t("onb.accountName.unsupported")),
      );
    } catch (e) {
      out.replaceChildren(h("p", { class: "bad small" }, errorText(e)));
    } finally {
      btn.disabled = false;
    }
  });
  return h(
    "section",
    { class: "card", id: "account-name-card" },
    h("h2", {}, t("onb.accountName.title")),
    line,
    h("p", { class: "muted small" }, t("onb.accountName.help")),
    h("label", { for: "account-name" }, t("onb.accountName.label")),
    input,
    btn,
    out,
  );
}
