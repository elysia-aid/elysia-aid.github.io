import { h, mount, errorText } from "../dom.js";
import type { VaultRecord } from "../envelope.js";
import type { VaultApi } from "../api.js";
import { evaluatePrf } from "../passkey.js";
import { unb64u } from "../b64.js";
import { readPolicyForEdit, updatePolicy } from "../vault-edit.js";
import { lockSession } from "../approval-session.js";
import { policyForm } from "./policy-form.js";
import { limitsDiagram } from "./guide.js";
import { keyManageCard } from "./key-perms.js";

/**
 * 금고 수정(A-4): 한도·허용 심볼, 키 관리(추가·교체·삭제·권한 확인, #45). 승인과 같이 생체 인증으로만 열고 저장한다(잠금 해제 세션 없음).
 * 저장하면 승인 세션(D13)을 끝내 이전 값으로 서명하지 않게 한다.
 * 여기서 여는 경로는 모두 주 키만 확인한다(vault-edit.ts openV2): 추가 키 자리가 빠진 금고도 이 화면에서 고칠 수 있다.
 */
export function renderVaultEdit(root: HTMLElement, record: VaultRecord, api: VaultApi, go: (r: string) => void): void {
  const prfOf = (r: VaultRecord) => evaluatePrf(r.credential_id, unb64u(r.prf_salt), r.meta.rp_id);

  // 한도·허용 심볼: 열어서 현재 값을 채운 뒤, 저장할 때 한 번 더 생체 인증
  const policyArea = h("div", {});
  const openPolicy = h("button", { class: "secondary" }, "현재 한도 불러오기 (생체 인증)");
  openPolicy.addEventListener("click", async () => {
    openPolicy.disabled = true;
    try {
      const v = await readPolicyForEdit(record, await prfOf(record));
      record = v.record;
      const form = policyForm({ limits: v.policy.limits, daily: v.policy.daily_limits, symbols: (s) => v.policy.symbols.some((x) => x.symbol === s.symbol) }, v.exchange);
      const msg = h("p", { class: "small", role: "status" });
      const save = h("button", {}, "저장 (생체 인증)");
      save.addEventListener("click", async () => {
        const policy = form.read();
        if (typeof policy === "string") return void ((msg.className = "bad small"), (msg.textContent = policy));
        save.disabled = true;
        try {
          record = await updatePolicy(record, await prfOf(record), policy);
          lockSession();
          msg.className = "ok small";
          msg.textContent = "저장했습니다. 다음 승인부터 새 한도가 적용됩니다.";
        } catch (e) {
          msg.className = "bad small";
          msg.textContent = `저장 실패: ${errorText(e)}`;
        } finally {
          save.disabled = false;
        }
      });
      policyArea.replaceChildren(...form.fields, msg, save);
    } catch (e) {
      policyArea.replaceChildren(h("p", { class: "bad" }, `잠금 해제 실패: ${errorText(e)}`));
    } finally {
      openPolicy.disabled = false;
    }
  });

  // 두 한도 그림(서버 한도는 서버 모드에서 받으면 금액을 채운다. 표시용)
  const venue = record.meta.exchange ?? "mexc";
  const diagram = h("div", {}, limitsDiagram(null, venue));
  if (api.mode === "server")
    void api.onboardingStatus().then((st) => st?.server_limits && diagram.replaceChildren(limitsDiagram(st.server_limits, venue))).catch(() => undefined);

  const rotated = record.meta.key_rotated_at ? `주 키 마지막 교체 ${new Date(record.meta.key_rotated_at).toLocaleString()}` : `등록 ${new Date(record.meta.created_at).toLocaleString()} 이후 주 키 교체 없음`;
  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, "금고 수정"), h("button", { class: "link", onclick: () => go("#/settings") }, "설정")),
    h("section", { class: "card" },
      h("h2", {}, "한도와 허용 심볼"),
      h("p", { class: "muted small" }, "금고는 이 한도를 넘는 요청에 서명하지 않습니다. 1회 기준 수량입니다."),
      diagram,
      openPolicy,
      policyArea),
    // 키 관리(#45): 키마다 할 수 있는 일 / 없는 일, 추가·교체·삭제, 용도 바꾸기, 거래소 폐기 방법
    keyManageCard(() => record, (r) => (record = r), api),
    h("p", { class: "muted small center" }, rotated),
  );
}
