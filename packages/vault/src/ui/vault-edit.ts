import type { AddressBookEntry } from "@elysia-aid/shared";
import { h, mount, errorText } from "../dom.js";
import type { VaultRecord } from "../envelope.js";
import type { VaultApi } from "../api.js";
import { evaluatePrf } from "../passkey.js";
import { unb64u } from "../b64.js";
import { addExchangeKey, readAddressBookForEdit, readPolicyForEdit, updateAddressBook, updatePolicy } from "../vault-edit.js";
import { lockSession } from "../approval-session.js";
import { policyForm } from "./policy-form.js";
import { limitsDiagram } from "./guide.js";
import { keyManageCard } from "./key-perms.js";
import { addressEditor, addressRow } from "./onboarding.js";
import { serverHasExchange } from "../server-env.js";
import { COMBINED_KEY_NOTICE, TRADE_KEY_AS_COMBINED } from "../key-guide.js";
import { hint } from "../format.js";

/**
 * 금고 수정(A-4): 한도·허용 심볼, 출금 주소록(#128), 거래소 키(#128) 또는 키 관리(추가·교체·삭제·권한 확인, #45).
 * 승인과 같이 생체 인증으로만 열고 저장한다(잠금 해제 세션 없음). 저장하면 승인 세션(D13)을 끝내 이전 값으로 서명하지 않게 한다.
 * 여기서 여는 경로는 모두 주 키만 확인한다(vault-edit.ts openV2): 추가 키 자리가 빠진 금고도 이 화면에서 고칠 수 있다.
 */
export function renderVaultEdit(root: HTMLElement, record: VaultRecord, api: VaultApi, go: (r: string) => void): void {
  const prfOf = (r: VaultRecord) => evaluatePrf(r.credential_id, unb64u(r.prf_salt), r.meta.rp_id);
  const getRecord = () => record;
  const setRecord = (r: VaultRecord) => (record = r);

  // 한도·허용 심볼: 열어서 현재 값을 채운 뒤, 저장할 때 한 번 더 생체 인증
  const policyArea = h("div", {});
  const openPolicy = h("button", { class: "secondary" }, "현재 한도 불러오기 (생체 인증)");
  openPolicy.addEventListener("click", async () => {
    openPolicy.disabled = true;
    try {
      const v = await readPolicyForEdit(record, await prfOf(record));
      record = v.record;
      // 거래소 키 없는 금고(#128)는 MEXC 자산·심볼로 한도를 정한다(거래소 키는 MEXC만 더할 수 있다)
      const form = policyForm({ limits: v.policy.limits, daily: v.policy.daily_limits, symbols: (s) => v.policy.symbols.some((x) => x.symbol === s.symbol) }, v.exchange ?? "mexc");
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
  const venue = record.meta.exchange === "upbit" ? "upbit" : "mexc";
  const diagram = h("div", {}, limitsDiagram(null, venue));
  if (api.mode === "server")
    void api.onboardingStatus().then((st) => st?.server_limits && diagram.replaceChildren(limitsDiagram(st.server_limits, venue))).catch(() => undefined);

  const keyless = record.meta.exchange === "none";
  const rotated = keyless
    ? `등록 ${new Date(record.meta.created_at).toLocaleString()} · 거래소 키 없음`
    : record.meta.key_rotated_at
    ? `주 키 마지막 교체 ${new Date(record.meta.key_rotated_at).toLocaleString()}`
    : `등록 ${new Date(record.meta.created_at).toLocaleString()} 이후 주 키 교체 없음`;
  // 거래소 키·주소록은 거래소 연결이 있는 서버나 데모에서만 다룬다(#128: 연결 없는 서버에는 실제 키·주소를 넣게 하지 않는다)
  const exchangeOk = api.mode === "demo" || serverHasExchange();
  const rerender = () => renderVaultEdit(root, record, api, go);
  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, "금고 수정"), h("button", { class: "link", onclick: () => go("#/settings") }, "설정")),
    h("section", { class: "card" },
      h("h2", {}, "한도와 허용 심볼"),
      h("p", { class: "muted small" }, "금고는 이 한도를 넘는 요청에 서명하지 않습니다. 1회 기준 수량입니다."),
      diagram,
      openPolicy,
      policyArea),
    exchangeOk ? addressBookCard(getRecord, setRecord, api) : noExchangeCard(),
    exchangeOk && (keyless ? exchangeKeyCard(getRecord, (r) => { setRecord(r); rerender(); }) : keyManageCard(getRecord, setRecord, api)),
    h("p", { class: "muted small center" }, rotated),
  );
}

/** 거래소 연결이 없는 서버(#128): 주소록·거래소 키를 넣을 곳이 없다는 안내 */
function noExchangeCard(): HTMLElement {
  return h("section", { class: "card", id: "no-exchange" },
    h("h2", {}, "출금 주소록과 거래소 키"),
    h("p", { class: "muted small" }, "이 서버는 거래소에 연결돼 있지 않아 출금 주소록과 거래소 키를 쓰지 않습니다. 거래소 연결이 열리면 여기서 더합니다."));
}

/**
 * 출금 주소록(#128, 사용자 결정 2026-12-08 1번: 주소록은 설정에서 나중에 더한다). 생체 인증으로 열고, 바꾼 뒤 다시 생체 인증으로 저장한다.
 * 저장하면 승인 세션을 끝내고, 서버 모드에서는 서버 사본(라벨·주소)을 보낸다. 금고 정책은 봉인된 주소록만 본다.
 */
export function addressBookCard(getRecord: () => VaultRecord, setRecord: (r: VaultRecord) => void, api: Pick<VaultApi, "mode" | "syncAddressBook">): HTMLElement {
  const prfOf = (r: VaultRecord) => evaluatePrf(r.credential_id, unb64u(r.prf_salt), r.meta.rp_id);
  const area = h("div", {});
  const msg = h("p", { class: "small", role: "status" });
  const open = h("button", { class: "secondary", id: "address-open" }, "주소록 불러오기 (생체 인증)");
  open.addEventListener("click", async () => {
    open.disabled = true;
    msg.textContent = "";
    try {
      const v = await readAddressBookForEdit(getRecord(), await prfOf(getRecord()));
      setRecord(v.record);
      if (v.virtual) {
        area.replaceChildren(h("p", { class: "muted small", id: "address-virtual" }, "예전 가상거래소(테스트) 금고라 주소록을 바꾸지 않습니다. 실제 거래소를 쓰려면 금고를 새로 만드세요(재등록)."));
        return;
      }
      const list: AddressBookEntry[] = v.addressBook.map((e) => ({ ...e }));
      const rows = h("div", {});
      const save = h("button", { id: "address-save" }, "저장 (생체 인증)");
      const redraw = () => rows.replaceChildren(...(list.length ? list.map((e, i) => addressRow(e, () => { list.splice(i, 1); redraw(); })) : [h("p", { class: "muted small" }, "등록한 주소가 없습니다.")]));
      const editor = addressEditor(list, redraw);
      save.addEventListener("click", async () => {
        save.disabled = true;
        try {
          const r = await updateAddressBook(getRecord(), await prfOf(getRecord()), list);
          setRecord(r);
          lockSession();
          let synced = "";
          // 빈 목록도 보낸다: 서버 사본을 모두 지운다(지운 라벨로 AI가 계속 요청을 만들지 않게)
          if (api.mode === "server") {
            try {
              await api.syncAddressBook(list);
              synced = list.length ? " 서버에 사본(라벨·주소)을 보냈습니다. 새 주소를 더했다면 MEXC 화이트리스트 확인을 다시 해 주세요." : " 서버 사본도 지웠습니다.";
            } catch (e) {
              synced = ` 서버 사본은 바꾸지 못했습니다(${errorText(e)}). 서버에는 예전 주소록이 남아 있을 수 있습니다. 설정 → 서버에서 다시 보낼 수 있습니다.`;
            }
          }
          msg.className = "ok small";
          msg.textContent = `저장했습니다(${list.length}개).${synced}`;
        } catch (e) {
          msg.className = "bad small";
          msg.textContent = `저장 실패: ${errorText(e)}`;
        } finally {
          save.disabled = false;
        }
      });
      area.replaceChildren(
        h("p", { class: "warn small" }, "MEXC 출금 주소록에 같은 주소를 등록하고 화이트리스트로 지정한 뒤, 화이트리스트 기능을 켜세요. 그래야 키가 새도 출금이 이 주소로만 갑니다."),
        rows,
        ...editor.fields,
        save,
      );
      redraw();
    } catch (e) {
      msg.className = "bad small";
      msg.textContent = `잠금 해제 실패: ${errorText(e)}`;
    } finally {
      open.disabled = false;
    }
  });
  return h("section", { class: "card", id: "address-book" },
    h("h2", {}, "출금 주소록"),
    h("p", { class: "muted small" }, "출금은 여기 등록한 본인 지갑으로만 할 수 있습니다. AI는 라벨로만 요청합니다. 주소록이 비어 있으면 금고는 출금에 서명하지 않습니다."),
    open,
    msg,
    area);
}

/**
 * 거래소 키 없는 금고에 첫 거래소 키(MEXC)를 넣는다(#128). 거래소 연결이 있는 서버에서만 보인다.
 * 거래 권한만 켠 키를 권장하고, 출금 권한도 켰다고 하면 구성 C·D 안내를 먼저 보여 준다(막지 않는다, 가입 때 거래 키 단계와 같음).
 * 키는 이 금고에만 들어가고 서버·AI로 가지 않는다. 한도는 지금 금고 한도(가입 때 추천값)를 그대로 쓰므로 위 "한도와 허용 심볼"에서 확인하라고 알린다.
 */
export function exchangeKeyCard(getRecord: () => VaultRecord, onAdded: (r: VaultRecord) => void): HTMLElement {
  const prfOf = (r: VaultRecord) => evaluatePrf(r.credential_id, unb64u(r.prf_salt), r.meta.rp_id);
  const ak = h("input", { id: "exchange-key-access", autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "128" });
  const sk = h("input", { id: "exchange-key-secret", type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "256" });
  const notice = h("p", { class: "warn small", hidden: true }, COMBINED_KEY_NOTICE);
  const both = h("input", { type: "checkbox" });
  both.addEventListener("change", () => (notice.hidden = !both.checked));
  const out = h("p", { class: "small", role: "status" });
  // 실제 키와 함께 봉인할 한도(리뷰 1회차, 막는 쪽): 예전 실제 MEXC 등록과 같이 1회 한도는 비워 두고 허용 심볼은 ELUSDT 하나로 시작한다.
  // 가입 때 자동으로 넣은 추천값은 실제 키에 그대로 쓰지 않는다. 사용자가 여기서 넣은 한도가 키와 같이 저장된다
  const limits = policyForm({ limits: {}, symbols: (s) => s.symbol === "ELUSDT" }, "mexc");
  const btn = h("button", { id: "exchange-key-add" }, "키와 한도를 금고에 넣기 (생체 인증)");
  btn.addEventListener("click", async () => {
    const accessKey = ak.value.trim();
    const secret = sk.value.trim();
    // 시크릿은 화면에 남기지 않는다
    sk.value = "";
    if (!accessKey || !secret) return void ((out.className = "bad small"), (out.textContent = "두 값을 모두 입력하세요."));
    const policy = limits.read();
    if (typeof policy === "string") return void ((out.className = "bad small"), (out.textContent = `${policy} 시크릿은 지웠으니 다시 붙여 넣어 주세요.`));
    btn.disabled = true;
    try {
      const r = await addExchangeKey(getRecord(), await prfOf(getRecord()), { accessKey, secret, hint: hint(accessKey) }, policy);
      lockSession();
      onAdded(r);
    } catch (e) {
      btn.disabled = false;
      out.className = "bad small";
      out.textContent = `넣지 않았습니다: ${errorText(e)}`;
    }
  });
  return h("section", { class: "card", id: "exchange-key" },
    h("h2", {}, "거래소 키 (MEXC)"),
    h("p", {}, "이 금고에는 아직 거래소 키가 없습니다. 키를 넣으면 AI가 요청한 MEXC 주문·출금을 이 폰에서 확인하고 지문으로 승인할 수 있습니다."),
    h(
      "ol",
      { class: "steps" },
      h("li", {}, "MEXC → 프로필 → API 관리 → API 키 만들기"),
      h("li", {}, "권한은 \"현물 거래\"만 켭니다(권장). 출금은 필요할 때 키 관리에서 출금 키로 따로 더합니다."),
      h("li", {}, "IP 바인딩: AID 서버 IP를 입력합니다."),
      h("li", {}, "발급된 Access Key와 Secret Key를 아래에 붙여 넣습니다."),
    ),
    h("p", { class: "muted small" }, "이 키는 이 기기 금고에만 암호화돼 저장되고 서버·PC·AI로 보내지 않습니다."),
    h("p", { class: "muted small" }, TRADE_KEY_AS_COMBINED),
    h("label", {}, "Access Key"), ak,
    h("label", {}, "Secret Key"), sk,
    h("label", { class: "check" }, both, " 이 키에 출금 권한도 켰습니다(키 하나로 거래·출금)"),
    notice,
    h("h3", {}, "이 키로 쓸 금고 한도"),
    h("p", { class: "small" }, "실제 자금에 쓰는 키라서 한도를 직접 정합니다. 금고는 이 한도를 넘는 주문·출금에 서명하지 않습니다(1회 기준 수량). 지금 금고 한도(가입 때 넣은 추천 한도나 위에서 고친 값, 하루 한도 포함)는 이 값으로 모두 바뀝니다. 하루 한도를 쓰려면 여기서 다시 넣으세요."),
    ...limits.fields,
    btn,
    out);
}
