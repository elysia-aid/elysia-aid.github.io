import { h, errorText } from "../dom.js";
import type { VaultApi } from "../api.js";
import type { VaultRecord } from "../envelope.js";
import { assertUserHandle, renameStoredPasskey } from "../passkey.js";
import { accountLine } from "./space.js";

/**
 * 설정: 계정 이름 정하기 + 저장된 패스키 이름 바꾸기.
 * PC에서 QR로 로그인할 때 폰의 계정 선택 창에 "AID 사용자"처럼 구분 안 되는 이름이 보이는 문제를 고친다.
 * 1) 서버에 이름 저장(동의 화면·금고·AI 응답에 바로 반영)
 * 2) 생체 인증 1회로 user handle을 받아, 지원 브라우저면 폰·비밀번호 관리자의 패스키 이름도 바꿔 달라고 알린다.
 */
export function accountNameCard(api: VaultApi, record: VaultRecord, account: { name: string | null; code: string }): HTMLElement {
  const input = h("input", { id: "account-name", maxlength: "40", placeholder: "예: 홍길동", autocomplete: "nickname", value: account.name ?? undefined });
  const out = h("div", { role: "status" });
  const line = h("div", {}, accountLine(account));
  const btn = h("button", { class: "secondary" }, "저장하고 패스키 이름 바꾸기 (생체 인증)");
  btn.addEventListener("click", async () => {
    const name = input.value.trim();
    if (!name) {
      out.replaceChildren(h("p", { class: "bad small" }, "이름을 입력하세요."));
      return;
    }
    btn.disabled = true;
    out.replaceChildren(h("p", { class: "muted small" }, "계정 이름 저장 → 생체 인증 → 패스키 이름 변경"));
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
          h("p", { class: "ok small" }, `계정 이름을 "${r.name}"(으)로 저장했습니다. 연결 동의 화면·금고·AI에는 새 이름이 보입니다.`),
          h("p", { class: "warn small" }, `패스키 이름은 바꾸지 못했습니다: ${errorText(e)}`),
        );
        return;
      }
      out.replaceChildren(
        h("p", { class: "ok small" }, `계정 이름을 "${r.name}"(으)로 저장했습니다. 연결 동의 화면·금고·AI에는 새 이름이 보입니다.`),
        result === "signalled"
          ? h("p", { class: "small" }, `이 폰의 패스키 이름을 "${r.passkey_name}"(으)로 바꿔 달라고 요청했습니다. 비밀번호 관리자에 따라 바로 또는 동기화 후 반영됩니다. PC에서 QR로 로그인할 때 폰의 선택 창에서 확인하세요.`)
          : h("p", { class: "warn small" }, "이 브라우저는 저장된 패스키 이름 변경을 지원하지 않습니다. 선택 창에는 예전 이름이 그대로 보일 수 있습니다. 안 쓰는 계정의 패스키는 비밀번호 관리자에서 지우면 헷갈리지 않습니다."),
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
    h("h2", {}, "계정 이름"),
    line,
    h("p", { class: "muted small" }, "PC에서 QR로 로그인할 때 폰에 뜨는 계정 선택 창, 연결 동의 화면, AI 응답에 이 이름이 보입니다. 계정이 여러 개면 구분되는 이름으로 정하세요."),
    h("label", { for: "account-name" }, "이름"),
    input,
    btn,
    out,
  );
}
