import { describeKeyUsage, keyUsage, purposeFit, type KeyPermissions, type MockKeyPermission, type PermissionState } from "@elysia-aid/shared";
import { h, errorText } from "../dom.js";
import { vaultKeyReportedPermissions, KeyPurpose, type VaultKey, type VaultRecord } from "../envelope.js";
import type { VaultApi } from "../api.js";
import { evaluatePrf } from "../passkey.js";
import { unb64u } from "../b64.js";
import { addKeyChecked, listVaultKeys, probeVaultKeys, purposeCheckPermissions, removeVaultKey, replaceVaultKey, setVaultKeyPurpose, type KeyChangeOutcome, type KeyList } from "../vault-edit.js";
import { lockSession } from "../approval-session.js";
import { isMockExchange } from "../server-env.js";
import { hint, newMockKey } from "../format.js";
import { combinedKeyNotice, lazyText, nextStageHint, revokeSteps, STAGE_TITLE, tradeKeyAsCombined } from "../key-guide.js";
import { mockPermissionPicker } from "./mock-perms.js";
import type { SendProbe } from "../key-probe.js";
import type { VaultExchange } from "../signing-key.js";
import { fmtDateTime, t } from "../i18n/index.js";

/**
 * 키 관리 화면(#44 키 권한 확인 + #45 키 추가·교체·삭제, 설계 v2 D31·D33·D38·D39).
 * - 키마다 "할 수 있는 일 / 할 수 없는 일"을 보여 준다. 권한 확인 결과는 **서버를 거친 안내용**이다. 화면에 그렇게 밝히고, 위임·PC 로컬 서명기 허용 근거로 쓰지 않는다.
 * - 용도(거래 / 출금 / 합친 키)를 바꾸거나 키를 추가·교체할 때 권한과 맞지 않으면 막거나 경고한다(purposeFit).
 * - 키마다 거래소에서 폐기하는 방법을 안내한다(D33).
 * - 키 목록은 주 키만 확인하는 수정 경로로 연다(추가 키 자리가 빠진 금고도 여기서 고친다).
 * 키 값(시크릿)은 이 폰 밖으로 보내지 않는다. 가상거래소의 연습용 키만 가상 계정 등록에 쓴다(mock- 키).
 */

/** 용도 표시 이름. 읽을 때 지금 언어(#134) */
export const PURPOSE_LABEL: Readonly<Record<KeyPurpose, string>> = lazyText({ trade: "onb.keys.purpose.trade", withdraw: "onb.keys.purpose.withdraw", combined: "onb.keys.purpose.combined" });
const STATE_LABEL: Readonly<Record<PermissionState, string>> = lazyText({ yes: "onb.keys.state.yes", no: "onb.keys.state.no", unknown: "onb.keys.state.unknown" });

/**
 * 권한 판정 한 건의 안내(할 수 있는 일 / 없는 일 / 참고). 서버를 거친 결과라는 점을 함께 적는다.
 * 할 수 있는 일·없는 일·참고 문장(describeKeyUsage)은 shared 패키지의 한국어 문구를 그대로 쓴다(#134 범위 밖).
 */
export function permissionSummary(p: KeyPermissions, checkedAt: string | null, viaServer: boolean): HTMLElement {
  const d = describeKeyUsage(keyUsage(p));
  return h("div", { class: "key-perms" },
    h("p", { class: "small" }, t("onb.keys.permLine", { read: STATE_LABEL[p.read], trade: STATE_LABEL[p.trade], withdraw: STATE_LABEL[p.withdraw] })),
    d.can.length ? h("p", { class: "small" }, h("strong", {}, t("onb.keys.can")), d.can.join(", ")) : "",
    d.cannot.length ? h("p", { class: "small" }, h("strong", {}, t("onb.keys.cannot")), d.cannot.join(", ")) : "",
    ...d.notes.map((n) => h("p", { class: "muted small" }, n)),
    viaServer
      ? h("p", { class: "muted small" }, t("onb.keys.viaServer", { at: checkedAt ? `(${fmtDateTime(checkedAt)})` : "" }))
      : h("p", { class: "muted small" }, t("onb.keys.unchecked")),
  );
}

/** 키 하나에 할 수 있는 동작(화면이 넘긴다). 미리보기는 넘기지 않는다(버튼만 보인다) */
export interface KeyItemActions {
  purpose(k: VaultKey, p: KeyPurpose, out: HTMLElement): Promise<void>;
  replace(k: VaultKey, input: { accessKey: string; secret: string } | null, out: HTMLElement): Promise<void>;
  remove(k: VaultKey, out: HTMLElement): Promise<void>;
}

export interface KeyEnv {
  venue: VaultExchange;
  /** 가상거래소(연습용 키): 교체는 새 테스트 키 버튼, 폐기 안내는 "지울 것 없음" */
  mock: boolean;
}

const busy = (btn: HTMLButtonElement, fn: () => Promise<void>) => async () => {
  btn.disabled = true;
  try {
    await fn();
  } finally {
    btn.disabled = false;
  }
};

/** 키 하나: 용도·힌트, 할 수 있는 일, 용도 검사 결과, 용도 바꾸기, 교체, 금고에서 지우기, 거래소 폐기 안내 */
export function keyItemView(k: VaultKey, primary: boolean, env: KeyEnv, actions?: KeyItemActions): HTMLElement {
  const rep = vaultKeyReportedPermissions(k);
  // 용도 검사는 저장할 때와 같은 권한(출금 "없음"은 검증된 근거만)으로 한다
  const fit = purposeFit(k.purpose, purposeCheckPermissions(k));
  const out = h("p", { class: "small", role: "status" });

  const select = h("select", { "aria-label": t("onb.keys.purposeAria") }, ...KeyPurpose.options.map((p) => h("option", { value: p, selected: p === k.purpose }, PURPOSE_LABEL[p])));
  const purposeBtn = h("button", { class: "secondary" }, t("onb.keys.changePurpose"));
  purposeBtn.addEventListener("click", busy(purposeBtn, async () => actions?.purpose(k, select.value as KeyPurpose, out)));

  // 교체: 연습용 키는 새 테스트 키를 만들고, 실제 키는 거래소에서 새로 만든 키를 붙여 넣는다
  let replaceBox: HTMLElement;
  if (env.mock) {
    const b = h("button", { class: "secondary" }, t("onb.keys.replaceTest"));
    b.addEventListener("click", busy(b, async () => actions?.replace(k, null, out)));
    replaceBox = b;
  } else {
    const ak = h("input", { "aria-label": t("onb.keys.newAccessKey"), autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "128" });
    const sk = h("input", { "aria-label": t("onb.keys.newSecretKey"), type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "256" });
    const b = h("button", { class: "secondary" }, t("onb.keys.replaceNew"));
    b.addEventListener("click", busy(b, async () => {
      const accessKey = ak.value.trim(), secret = sk.value.trim();
      // 시크릿은 화면에 남기지 않는다
      sk.value = "";
      if (!accessKey || !secret) return void ((out.className = "bad small"), (out.textContent = t("onb.key.bothRequired")));
      await actions?.replace(k, { accessKey, secret }, out);
      ak.value = "";
    }));
    replaceBox = h("details", { class: "other" },
      h("summary", {}, t("onb.keys.replaceSummary")),
      h("p", { class: "muted small" }, t("onb.keys.replaceHelp")),
      h("label", {}, t("onb.keys.newAccessKey")), ak, h("label", {}, t("onb.keys.newSecretKey")), sk, b);
  }

  let removeBox: HTMLElement;
  if (primary) {
    removeBox = h("p", { class: "muted small" }, t("onb.keys.primaryNoDelete"));
  } else {
    const b = h("button", { class: "danger" }, t("onb.keys.deleteBtn"));
    b.addEventListener("click", busy(b, async () => {
      if (!confirm(t("onb.keys.deleteConfirm", { purpose: PURPOSE_LABEL[k.purpose], hint: k.hint }))) return;
      await actions?.remove(k, out);
    }));
    removeBox = b;
  }

  return h("div", { class: "key-item" },
    h("h3", {}, `${PURPOSE_LABEL[k.purpose]} · ${k.hint}`, primary ? h("span", { class: "badge" }, t("onb.keys.primaryBadge")) : ""),
    k.purpose === "combined" ? h("p", { class: "muted small" }, combinedKeyNotice()) : "",
    permissionSummary(rep.permissions, k.check?.checked_at ?? null, rep.source !== null),
    // 용도 검사 문장(purposeFit)은 shared 패키지의 한국어 문구 그대로다(#134 범위 밖)
    fit.level !== "ok" ? h("p", { class: fit.level === "block" ? "bad small" : "warn small" }, ...fit.messages.map((m) => h("span", {}, m, " "))) : "",
    h("label", {}, t("onb.keys.purposeLabel")), select, purposeBtn,
    replaceBox,
    removeBox,
    h("details", { class: "other" }, h("summary", {}, t("onb.keys.revokeSummary")), h("ol", { class: "steps small" }, ...revokeSteps(env.venue, env.mock).map((s) => h("li", {}, s)))),
    out,
  );
}

/** 키 목록 본문(키들 + 다음 단계 안내). 미리보기는 actions 없이 예시 키로 그린다 */
export function keyListView(list: Pick<KeyList, "keys" | "primaryId">, env: KeyEnv, actions?: KeyItemActions): HTMLElement {
  const next = nextStageHint(list.keys.map((k) => k.purpose));
  return h("div", {}, ...list.keys.map((k) => keyItemView(k, k.signing_key_id === list.primaryId, env, actions)), next ? h("p", { class: "small next-hint" }, next) : "");
}

export type AddRole = "trade" | "withdraw";

/**
 * 키 추가 입력(2단계 거래 키·3단계 출금 키). 거래에 쓰는 키는 "합친 키" 용도로 넣는다(TRADE_KEY_AS_COMBINED).
 * 출금 권한이 있는 키로 거래하는 구성(C·D)을 고르면 먼저 안내한다(D38). 막지는 않는다(관리자 결정 2026-12-04).
 */
export function addKeyView(env: KeyEnv, onAdd?: (role: AddRole, input: { accessKey: string; secret: string } | { mockPermissions: MockKeyPermission[] }, out: HTMLElement) => Promise<void>): HTMLElement {
  const out = h("p", { class: "small", role: "status" });
  const notice = h("p", { class: "warn small", hidden: true }, combinedKeyNotice());
  let role: AddRole = "withdraw";
  const roleSel = h("select", { "aria-label": t("onb.keys.addWhich") },
    h("option", { value: "withdraw", selected: true }, t("onb.keys.optWithdraw")),
    h("option", { value: "trade" }, t("onb.keys.optTrade")));
  const help = h("p", { class: "muted small" });
  const defaults: Record<AddRole, MockKeyPermission[]> = { withdraw: ["read", "withdraw"], trade: ["read", "trade"] };
  const body = h("div", {});
  const btn = h("button", {}, "");
  let read: () => ({ accessKey: string; secret: string } | { mockPermissions: MockKeyPermission[] } | string);

  const draw = () => {
    help.textContent =
      role === "withdraw"
        ? t("onb.keys.helpWithdraw")
        : t("onb.keys.helpTrade", { notice: tradeKeyAsCombined() });
    notice.hidden = true;
    if (env.mock) {
      const picker = mockPermissionPicker({ defaults: defaults[role], summary: t("onb.keys.pickTestPerms"), onChange: (p) => (notice.hidden = !(role === "trade" && p.includes("withdraw"))) });
      body.replaceChildren(picker.el);
      read = () => {
        const p = picker.read();
        return p ? { mockPermissions: p } : t("onb.keys.pickOne");
      };
      btn.textContent = t("onb.keys.addTest");
    } else {
      const ak = h("input", { "aria-label": "Access Key", autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "128" });
      const sk = h("input", { "aria-label": "Secret Key", type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "256" });
      const both = h("input", { type: "checkbox" });
      both.addEventListener("change", () => (notice.hidden = !both.checked));
      body.replaceChildren(
        h("ol", { class: "steps small" },
          h("li", {}, t("onb.keys.mexcStep1")),
          h("li", {}, role === "withdraw" ? t("onb.keys.mexcStep2Withdraw") : t("onb.keys.mexcStep2Trade")),
          h("li", {}, t("onb.keys.mexcStep3")),
          h("li", {}, t("onb.keys.mexcStep4"))),
        h("label", {}, "Access Key"), ak, h("label", {}, "Secret Key"), sk,
        role === "trade" ? h("label", { class: "check" }, both, t("onb.key.hasWithdraw")) : "",
      );
      read = () => {
        const accessKey = ak.value.trim(), secret = sk.value.trim();
        sk.value = "";
        return accessKey && secret ? { accessKey, secret } : t("onb.key.bothRequired");
      };
      btn.textContent = t("onb.keys.addBtn");
    }
  };
  roleSel.addEventListener("change", () => {
    role = roleSel.value as AddRole;
    draw();
  });
  btn.addEventListener("click", busy(btn, async () => {
    const v = read();
    if (typeof v === "string") return void ((out.className = "bad small"), (out.textContent = v));
    await onAdd?.(role, v, out);
  }));
  draw();
  return h("div", { class: "key-add" }, h("h3", {}, t("onb.keys.addTitle")), h("label", {}, t("onb.keys.addWhich")), roleSel, help, body, notice, btn, out);
}

export type AddInput = { accessKey: string; secret: string } | { mockPermissions: MockKeyPermission[] };

/**
 * 연습용 키를 교체할 때 새 키의 권한. 이전 판정에서 "없음"이 아닌 권한을 그대로 쓴다.
 * 판정이 없거나 실행 권한(거래·출금)이 하나도 남지 않으면 용도별 기본 권한을 쓴다(권한이 넓어지지 않게):
 * 출금 키 = 조회+출금, 거래 키 = 조회+거래, 합친 키 = 모든 권한(합친 키는 원래 거래·출금 둘 다에 쓰는 키다)
 */
export function replacementMockPermissions(k: Pick<VaultKey, "purpose" | "check">): MockKeyPermission[] | undefined {
  const byPurpose: MockKeyPermission[] | undefined = k.purpose === "withdraw" ? ["read", "withdraw"] : k.purpose === "trade" ? ["read", "trade"] : undefined;
  if (!k.check) return byPurpose;
  const kept = (["read", "trade", "withdraw"] as const).filter((p) => k.check!.permissions[p] !== "no");
  return kept.some((p) => p !== "read") ? [...kept] : (byPurpose ?? ["read", "trade"]);
}

export interface KeyChangeDeps {
  api: Pick<VaultApi, "registerMockAccount" | "removeMockKey">;
  /** 서버 모드인지(연습용 키를 가상 계정에 등록·삭제한다) */
  server: boolean;
  /** 가상거래소 금고인지(연습용 키를 이 폰에서 만든다) */
  mock: boolean;
  send?: SendProbe;
  getRecord: () => VaultRecord;
  prf: (r: VaultRecord) => Promise<BufferSource>;
  /** 화면에 보이는 현재 키 목록 */
  keys: () => VaultKey[];
  dbName?: string;
}

export interface KeyChangeResult {
  list: KeyList;
  text: string;
  level: "ok" | "warn";
}

/**
 * 키 관리의 추가·교체·삭제(#45). 화면(keyManageCard)과 분리해 테스트한다. 실패하면 이유와 함께 throw한다(금고는 바뀌지 않음).
 * 연습용 키는 이 폰에서 만들어 같은 가상 계정에 붙인다(같은 잔고). 시크릿은 가상 계정 등록에만 쓰고 버린다.
 * - 금고 저장이 실패하면 방금 가상 계정에 붙인 키를 되돌린다(쓰지 않는 키가 남지 않게)
 * - 금고에서 빠진 연습용 키는 가상 계정에서도 지운다(쌓여서 추가 상한에 걸리지 않게). 이 삭제가 실패해도 금고 변경은 그대로 두고 안내만 덧붙인다
 */
export function keyChanges(d: KeyChangeDeps) {
  const resultText = (o: KeyChangeOutcome, done: string) =>
    // probeError는 서버를 거친 오류 문장일 수 있다(번역하지 않고 그대로 넣는다)
    [done, o.fit.level === "warn" ? t("onb.keys.checkThis", { messages: o.fit.messages.join(" ") }) : "", o.probeError ? t("onb.keys.probeFailed", { error: o.probeError }) : ""].filter(Boolean).join(" ");
  const level = (o: KeyChangeOutcome): "ok" | "warn" => (o.fit.level === "warn" ? "warn" : "ok");
  const mockKey = async (permissions?: MockKeyPermission[]) => {
    const k = newMockKey();
    if (d.server) await d.api.registerMockAccount(k.accessKey, k.secret, { addKey: true, ...(permissions ? { permissions } : {}) });
    return k;
  };
  const retireMockKey = async (accessKey: string): Promise<string> => {
    if (!d.server || !accessKey.startsWith("mock-")) return "";
    try {
      await d.api.removeMockKey(accessKey);
      return "";
    } catch (e) {
      return t("onb.keys.retireFailed", { error: errorText(e) });
    }
  };
  const undoMockKey = async (key: { accessKey: string } | null) => {
    if (key) await retireMockKey(key.accessKey);
  };

  return {
    async add(role: AddRole, input: AddInput): Promise<KeyChangeResult> {
      const keys = d.keys();
      // 조회만 되는 키는 금고에 넣지 않는다(실행 키가 아니다. 조회 키는 1단계에서 서버에만 등록한다)
      if ("mockPermissions" in input && !input.mockPermissions.some((p) => p === "trade" || p === "withdraw")) {
        throw new Error(t("onb.keys.errReadOnly"));
      }
      // 거래에 쓰는 키는 합친 키로 둔다. 이미 합친 키가 있으면 거래 키를 더 넣지 않는다
      // ("거래 키" 용도는 출금 권한 없음을 검증할 수 있을 때까지 용도 검사가 늘 막으므로, 가상 계정에 붙이기 전에 멈춘다)
      if (role === "trade" && keys.some((k) => k.purpose === "combined")) {
        throw new Error(t("onb.keys.errCombinedExists"));
      }
      const purpose: KeyPurpose = role === "withdraw" ? "withdraw" : "combined";
      // 같은 용도의 키가 있으면 가상 계정에 붙이기 전에 멈춘다(금고 검사와 같은 문장)
      if (keys.some((k) => k.purpose === purpose)) throw new Error(t("onb.keys.errSamePurpose"));
      let made: { accessKey: string } | null = null;
      try {
        const key = "mockPermissions" in input ? (made = await mockKey(input.mockPermissions)) : input;
        const r = d.getRecord();
        const o = await addKeyChecked(r, await d.prf(r), { purpose, accessKey: key.accessKey, secret: key.secret, hint: hint(key.accessKey) }, d.send, d.dbName);
        return { list: o, text: resultText(o, t("onb.keys.added", { purpose: PURPOSE_LABEL[purpose], hint: hint(key.accessKey) })), level: level(o) };
      } catch (e) {
        // 용도 검사·생체 인증 취소 등으로 금고에 넣지 못했으면 방금 가상 계정에 붙인 키를 되돌린다
        await undoMockKey(made);
        throw e;
      }
    },

    async replace(k: VaultKey, input: { accessKey: string; secret: string } | null): Promise<KeyChangeResult> {
      let made: { accessKey: string } | null = null;
      let o: KeyChangeOutcome;
      let key: { accessKey: string; secret: string };
      try {
        key = input ?? (made = await mockKey(replacementMockPermissions(k)));
        const r = d.getRecord();
        o = await replaceVaultKey(r, await d.prf(r), k.signing_key_id, { ...key, hint: hint(key.accessKey) }, d.send, d.dbName);
      } catch (e) {
        await undoMockKey(made);
        throw e;
      }
      const note = d.mock ? await retireMockKey(k.access_key) : "";
      const done = d.mock ? t("onb.keys.replacedMock", { hint: hint(key.accessKey), note }) : t("onb.keys.replaced", { hint: hint(key.accessKey), old: k.hint });
      return { list: o, text: resultText(o, done), level: level(o) };
    },

    async remove(k: VaultKey, primaryId: string): Promise<KeyChangeResult> {
      const r = d.getRecord();
      const record = await removeVaultKey(r, await d.prf(r), k.signing_key_id, d.dbName);
      const keys = d.keys().filter((x) => x.signing_key_id !== k.signing_key_id);
      const note = d.mock ? await retireMockKey(k.access_key) : "";
      return { list: { record, keys, primaryId }, text: d.mock ? t("onb.keys.removedMock", { hint: k.hint, note }) : t("onb.keys.removed", { hint: k.hint }), level: "ok" };
    },
  };
}

/** 금고 수정 화면의 "키 관리" 카드 */
export function keyManageCard(getRecord: () => VaultRecord, setRecord: (r: VaultRecord) => void, api: VaultApi): HTMLElement {
  const prfOf = (r: VaultRecord) => evaluatePrf(r.credential_id, unb64u(r.prf_salt), r.meta.rp_id);
  const venue: VaultExchange = getRecord().meta.exchange === "upbit" ? "upbit" : "mexc";
  // 업비트 금고는 가상 업비트뿐이다(실제 업비트 어댑터 없음)
  const mock = venue === "upbit" || isMockExchange();
  // 서버 모드의 예전 가상거래소 키(#128, 사용자 결정 2026-12-08 2번): 그 키는 화면에서 숨긴다. 데모(서버 없음)는 연습 키가 본래 쓰임이라 그대로 둔다
  const hideVirtual = api.mode === "server";
  const virtualNote = () => h("p", { class: "muted small", id: "virtual-keys-hidden" }, t("onb.keys.virtualHidden"));
  if (hideVirtual && venue === "upbit") return h("section", { class: "card" }, h("h2", {}, t("onb.keys.title")), virtualNote());
  const env: KeyEnv = { venue, mock };
  const server = api.mode === "server";
  // 가상거래소(서버 모드)에서만 탐침한다. 실제 거래소 탐침 경로는 아직 열지 않았다(#44)
  const send = server && isMockExchange() ? (b: Parameters<VaultApi["keyProbe"]>[0]) => api.keyProbe(b) : undefined;
  const list = h("div", {});
  const msg = h("p", { class: "small", role: "status" });
  let state: Pick<KeyList, "keys" | "primaryId"> | null = null;

  const show = (l: KeyList) => {
    setRecord(l.record);
    if (hideVirtual && l.keys.some((k) => k.access_key.startsWith("mock-"))) {
      state = null;
      return void list.replaceChildren(virtualNote());
    }
    state = { keys: l.keys, primaryId: l.primaryId };
    list.replaceChildren(keyListView(state, env, actions), addKeyView(env, onAdd));
  };
  // 금고를 바꾼 뒤에는 승인 세션을 끝내고(다른 금고 수정과 같음) 목록을 다시 그린다(용도를 바꾸면 제목도 바뀐다). 결과는 카드 상태 줄에 남긴다
  const changed = (l: KeyList, text: string, cls = "ok small") => {
    lockSession();
    show(l);
    msg.className = cls;
    msg.textContent = text;
  };
  const fail = (out: HTMLElement, what: string, e: unknown) => {
    out.className = "bad small";
    out.textContent = `${what}: ${errorText(e)}`;
  };
  const ops = keyChanges({ api, server, mock, ...(send ? { send } : {}), getRecord, prf: prfOf, keys: () => state?.keys ?? [] });
  const cls = (r: KeyChangeResult) => (r.level === "warn" ? "warn small" : "ok small");

  const actions: KeyItemActions = {
    async purpose(k, purpose, out) {
      try {
        const r = await setVaultKeyPurpose(getRecord(), await prfOf(getRecord()), k.signing_key_id, purpose);
        changed(r, r.fit.level === "warn" ? t("onb.keys.changedCheck", { messages: r.fit.messages.join(" ") }) : t("onb.keys.changed"), r.fit.level === "warn" ? "warn small" : "ok small");
      } catch (e) {
        // block(권한과 맞지 않는 용도)이면 저장하지 않고 이유를 보여 준다
        fail(out, t("onb.keys.failPurpose"), e);
      }
    },
    async replace(k, input, out) {
      try {
        const r = await ops.replace(k, input);
        changed(r.list, r.text, cls(r));
      } catch (e) {
        fail(out, t("onb.keys.failReplace"), e);
      }
    },
    async remove(k, out) {
      try {
        const r = await ops.remove(k, state!.primaryId);
        changed(r.list, r.text, cls(r));
      } catch (e) {
        fail(out, t("onb.keys.failRemove"), e);
      }
    },
  };

  const onAdd = async (role: AddRole, input: AddInput, out: HTMLElement) => {
    try {
      const r = await ops.add(role, input);
      changed(r.list, r.text, cls(r));
    } catch (e) {
      fail(out, t("onb.keys.failAdd"), e);
    }
  };

  const open = h("button", {}, t("onb.keys.open"));
  open.addEventListener("click", busy(open, async () => {
    try {
      show(await listVaultKeys(getRecord(), await prfOf(getRecord())));
      msg.textContent = "";
    } catch (e) {
      fail(msg, t("onb.keys.failOpen"), e);
    }
  }));

  // 권한 다시 확인(#44): 모든 키를 탐침해 판정을 저장한다. 가상거래소에서만
  const probe = h("button", { class: "secondary" }, t("onb.keys.recheck"));
  probe.addEventListener("click", busy(probe, async () => {
    msg.className = "small";
    msg.textContent = t("onb.keys.checking");
    try {
      const o = await probeVaultKeys(getRecord(), await prfOf(getRecord()), (b) => api.keyProbe(b));
      // 실패 이유(f.error)는 서버를 거친 오류 문장일 수 있다(번역하지 않는다)
      changed(o, o.failures.length ? t("onb.keys.probeSomeFailed", { n: o.failures.length, errors: o.failures.map((f) => f.error).join(" / ") }) : t("onb.keys.checked"), o.failures.length ? "bad small" : "ok small");
    } catch (e) {
      fail(msg, t("onb.keys.failProbe"), e);
    }
  }));

  return h("section", { class: "card" },
    h("h2", {}, t("onb.keys.title")),
    h("ol", { class: "steps small" }, h("li", {}, STAGE_TITLE[1]), h("li", {}, STAGE_TITLE[2]), h("li", {}, STAGE_TITLE[3])),
    h("p", { class: "muted small" }, t("onb.keys.where")),
    h("p", { class: "muted small" }, send ? t("onb.keys.probeHelp") : t("onb.keys.probeMockOnly")),
    open,
    send ? probe : "",
    msg,
    list,
  );
}
