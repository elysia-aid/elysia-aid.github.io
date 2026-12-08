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
import { COMBINED_KEY_NOTICE, nextStageHint, revokeSteps, STAGE_TITLE, TRADE_KEY_AS_COMBINED } from "../key-guide.js";
import { mockPermissionPicker } from "./mock-perms.js";
import type { SendProbe } from "../key-probe.js";
import type { VaultExchange } from "../signing-key.js";

/**
 * 키 관리 화면(#44 키 권한 확인 + #45 키 추가·교체·삭제, 설계 v2 D31·D33·D38·D39).
 * - 키마다 "할 수 있는 일 / 할 수 없는 일"을 보여 준다. 권한 확인 결과는 **서버를 거친 안내용**이다. 화면에 그렇게 밝히고, 위임·PC 로컬 서명기 허용 근거로 쓰지 않는다.
 * - 용도(거래 / 출금 / 합친 키)를 바꾸거나 키를 추가·교체할 때 권한과 맞지 않으면 막거나 경고한다(purposeFit).
 * - 키마다 거래소에서 폐기하는 방법을 안내한다(D33).
 * - 키 목록은 주 키만 확인하는 수정 경로로 연다(추가 키 자리가 빠진 금고도 여기서 고친다).
 * 키 값(시크릿)은 이 폰 밖으로 보내지 않는다. 가상거래소의 연습용 키만 가상 계정 등록에 쓴다(mock- 키).
 */

export const PURPOSE_LABEL: Record<KeyPurpose, string> = { trade: "거래 키", withdraw: "출금 키", combined: "합친 키(거래+출금)" };
const STATE_LABEL: Record<PermissionState, string> = { yes: "있음", no: "없음", unknown: "확인 안 됨(있는 것으로 봄)" };

/** 권한 판정 한 건의 안내(할 수 있는 일 / 없는 일 / 참고). 서버를 거친 결과라는 점을 함께 적는다 */
export function permissionSummary(p: KeyPermissions, checkedAt: string | null, viaServer: boolean): HTMLElement {
  const d = describeKeyUsage(keyUsage(p));
  return h("div", { class: "key-perms" },
    h("p", { class: "small" }, `조회 ${STATE_LABEL[p.read]} · 거래 ${STATE_LABEL[p.trade]} · 출금 ${STATE_LABEL[p.withdraw]}`),
    d.can.length ? h("p", { class: "small" }, h("strong", {}, "할 수 있는 일: "), d.can.join(", ")) : "",
    d.cannot.length ? h("p", { class: "small" }, h("strong", {}, "할 수 없는 일: "), d.cannot.join(", ")) : "",
    ...d.notes.map((n) => h("p", { class: "muted small" }, n)),
    viaServer
      ? h("p", { class: "muted small" }, `서버를 거쳐 확인한 결과입니다${checkedAt ? `(${new Date(checkedAt).toLocaleString()})` : ""}. 화면 안내용이며, 자동 주문(위임)·PC 서명기 허용은 이 결과만으로 정하지 않습니다.`)
      : h("p", { class: "muted small" }, "아직 권한을 확인하지 않은 키입니다. 모든 권한이 있는 것으로 봅니다."),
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

  const select = h("select", { "aria-label": "키 용도" }, ...KeyPurpose.options.map((p) => h("option", { value: p, selected: p === k.purpose }, PURPOSE_LABEL[p])));
  const purposeBtn = h("button", { class: "secondary" }, "용도 바꾸기 (생체 인증)");
  purposeBtn.addEventListener("click", busy(purposeBtn, async () => actions?.purpose(k, select.value as KeyPurpose, out)));

  // 교체: 연습용 키는 새 테스트 키를 만들고, 실제 키는 거래소에서 새로 만든 키를 붙여 넣는다
  let replaceBox: HTMLElement;
  if (env.mock) {
    const b = h("button", { class: "secondary" }, "새 테스트 키로 교체 (생체 인증)");
    b.addEventListener("click", busy(b, async () => actions?.replace(k, null, out)));
    replaceBox = b;
  } else {
    const ak = h("input", { "aria-label": "새 Access Key", autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "128" });
    const sk = h("input", { "aria-label": "새 Secret Key", type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "256" });
    const b = h("button", { class: "secondary" }, "새 키로 교체 (생체 인증)");
    b.addEventListener("click", busy(b, async () => {
      const accessKey = ak.value.trim(), secret = sk.value.trim();
      // 시크릿은 화면에 남기지 않는다
      sk.value = "";
      if (!accessKey || !secret) return void ((out.className = "bad small"), (out.textContent = "두 값을 모두 입력하세요."));
      await actions?.replace(k, { accessKey, secret }, out);
      ak.value = "";
    }));
    replaceBox = h("details", { class: "other" },
      h("summary", {}, "이 키 교체"),
      h("p", { class: "muted small" }, "거래소에서 같은 권한의 새 키를 만든 뒤 붙여 넣습니다. 새 Secret은 이 폰에서 바로 꺼낼 수 없는 키로 바뀝니다. 교체가 끝나면 거래소에서 이전 키를 지우세요."),
      h("label", {}, "새 Access Key"), ak, h("label", {}, "새 Secret Key"), sk, b);
  }

  let removeBox: HTMLElement;
  if (primary) {
    removeBox = h("p", { class: "muted small" }, "처음 등록한 키(주 키)는 지울 수 없습니다. 바꾸려면 교체를 쓰세요.");
  } else {
    const b = h("button", { class: "danger" }, "금고에서 지우기 (생체 인증)");
    b.addEventListener("click", busy(b, async () => {
      if (!confirm(`${PURPOSE_LABEL[k.purpose]}(${k.hint})를 금고에서 지울까요? 거래소에서도 지워야 완전히 끊깁니다.`)) return;
      await actions?.remove(k, out);
    }));
    removeBox = b;
  }

  return h("div", { class: "key-item" },
    h("h3", {}, `${PURPOSE_LABEL[k.purpose]} · ${k.hint}`, primary ? h("span", { class: "badge" }, " 주 키") : ""),
    k.purpose === "combined" ? h("p", { class: "muted small" }, COMBINED_KEY_NOTICE) : "",
    permissionSummary(rep.permissions, k.check?.checked_at ?? null, rep.source !== null),
    fit.level !== "ok" ? h("p", { class: fit.level === "block" ? "bad small" : "warn small" }, ...fit.messages.map((m) => h("span", {}, m, " "))) : "",
    h("label", {}, "용도"), select, purposeBtn,
    replaceBox,
    removeBox,
    h("details", { class: "other" }, h("summary", {}, "거래소에서 이 키 폐기하는 방법"), h("ol", { class: "steps small" }, ...revokeSteps(env.venue, env.mock).map((s) => h("li", {}, s)))),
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
  const notice = h("p", { class: "warn small", hidden: true }, COMBINED_KEY_NOTICE);
  let role: AddRole = "withdraw";
  const roleSel = h("select", { "aria-label": "추가할 키" },
    h("option", { value: "withdraw", selected: true }, "출금 키 (3단계)"),
    h("option", { value: "trade" }, "거래 키 (2단계, 합친 키로 저장)"));
  const help = h("p", { class: "muted small" });
  const defaults: Record<AddRole, MockKeyPermission[]> = { withdraw: ["read", "withdraw"], trade: ["read", "trade"] };
  const body = h("div", {});
  const btn = h("button", {}, "");
  let read: () => ({ accessKey: string; secret: string } | { mockPermissions: MockKeyPermission[] } | string);

  const draw = () => {
    help.textContent =
      role === "withdraw"
        ? "출금 권한만 켠 키를 권장합니다. 출금은 언제나 폰 승인을 받고, 금고 주소록의 주소로만 보냅니다."
        : `거래 권한만 켠 키를 권장합니다. ${TRADE_KEY_AS_COMBINED}`;
    notice.hidden = true;
    if (env.mock) {
      const picker = mockPermissionPicker({ defaults: defaults[role], summary: "테스트 키 권한 고르기", onChange: (p) => (notice.hidden = !(role === "trade" && p.includes("withdraw"))) });
      body.replaceChildren(picker.el);
      read = () => {
        const p = picker.read();
        return p ? { mockPermissions: p } : "권한을 하나 이상 고르세요.";
      };
      btn.textContent = "테스트 키 만들어 추가 (생체 인증)";
    } else {
      const ak = h("input", { "aria-label": "Access Key", autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "128" });
      const sk = h("input", { "aria-label": "Secret Key", type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "256" });
      const both = h("input", { type: "checkbox" });
      both.addEventListener("change", () => (notice.hidden = !both.checked));
      body.replaceChildren(
        h("ol", { class: "steps small" },
          h("li", {}, "MEXC → 프로필 → API 관리에서 새 키를 만듭니다."),
          h("li", {}, role === "withdraw" ? "권한은 \"출금\"만 켭니다." : "권한은 \"현물 거래\"만 켭니다."),
          h("li", {}, "허용 IP(IP 바인딩)에 AID 서버 주소를 넣습니다."),
          h("li", {}, "발급된 Access Key와 Secret Key를 붙여 넣습니다. Secret은 이 폰에서 바로 꺼낼 수 없는 키로 바뀝니다.")),
        h("label", {}, "Access Key"), ak, h("label", {}, "Secret Key"), sk,
        role === "trade" ? h("label", { class: "check" }, both, " 이 키에 출금 권한도 켰습니다(키 하나로 거래·출금)") : "",
      );
      read = () => {
        const accessKey = ak.value.trim(), secret = sk.value.trim();
        sk.value = "";
        return accessKey && secret ? { accessKey, secret } : "두 값을 모두 입력하세요.";
      };
      btn.textContent = "키 추가 (생체 인증)";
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
  return h("div", { class: "key-add" }, h("h3", {}, "키 추가"), h("label", {}, "추가할 키"), roleSel, help, body, notice, btn, out);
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
    [done, o.fit.level === "warn" ? `확인하세요: ${o.fit.messages.join(" ")}` : "", o.probeError ? `권한은 확인하지 못했습니다(${o.probeError}).` : ""].filter(Boolean).join(" ");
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
      return ` 가상거래소에서 이전 키는 지우지 못했습니다(${errorText(e)}).`;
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
        throw new Error("조회만 되는 키는 금고에 넣지 않습니다. 거래나 출금 권한을 골라 주세요.");
      }
      // 거래에 쓰는 키는 합친 키로 둔다. 이미 합친 키가 있으면 거래 키를 더 넣지 않는다
      // ("거래 키" 용도는 출금 권한 없음을 검증할 수 있을 때까지 용도 검사가 늘 막으므로, 가상 계정에 붙이기 전에 멈춘다)
      if (role === "trade" && keys.some((k) => k.purpose === "combined")) {
        throw new Error("거래에 쓰는 합친 키가 이미 있습니다. 다른 키로 바꾸려면 그 키의 \"교체\"를 써 주세요.");
      }
      const purpose: KeyPurpose = role === "withdraw" ? "withdraw" : "combined";
      // 같은 용도의 키가 있으면 가상 계정에 붙이기 전에 멈춘다(금고 검사와 같은 문장)
      if (keys.some((k) => k.purpose === purpose)) throw new Error("같은 용도의 키가 이미 있습니다. 바꾸려면 그 키의 \"교체\"를 써 주세요.");
      let made: { accessKey: string } | null = null;
      try {
        const key = "mockPermissions" in input ? (made = await mockKey(input.mockPermissions)) : input;
        const r = d.getRecord();
        const o = await addKeyChecked(r, await d.prf(r), { purpose, accessKey: key.accessKey, secret: key.secret, hint: hint(key.accessKey) }, d.send, d.dbName);
        return { list: o, text: resultText(o, `${PURPOSE_LABEL[purpose]}를 추가했습니다(${hint(key.accessKey)}).`), level: level(o) };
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
      const done = d.mock ? `교체했습니다(${hint(key.accessKey)}).${note}` : `교체했습니다(${hint(key.accessKey)}). 거래소에서 이전 키(${k.hint})를 지우세요.`;
      return { list: o, text: resultText(o, done), level: level(o) };
    },

    async remove(k: VaultKey, primaryId: string): Promise<KeyChangeResult> {
      const r = d.getRecord();
      const record = await removeVaultKey(r, await d.prf(r), k.signing_key_id, d.dbName);
      const keys = d.keys().filter((x) => x.signing_key_id !== k.signing_key_id);
      const note = d.mock ? await retireMockKey(k.access_key) : "";
      return { list: { record, keys, primaryId }, text: d.mock ? `지웠습니다(${k.hint}).${note}` : `금고에서 지웠습니다(${k.hint}). 거래소에서도 이 키를 지워야 완전히 끊깁니다.`, level: "ok" };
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
  const virtualNote = () => h("p", { class: "muted small", id: "virtual-keys-hidden" }, "예전 가상거래소(테스트) 키라 화면에서 숨겼습니다. 이 금고에서는 키를 추가·교체하지 않습니다. 실제 거래소를 쓰려면 금고를 새로 만드세요(재등록).");
  if (hideVirtual && venue === "upbit") return h("section", { class: "card" }, h("h2", {}, "키 관리"), virtualNote());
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
        changed(r, r.fit.level === "warn" ? `바꿨습니다. 확인하세요: ${r.fit.messages.join(" ")}` : "바꿨습니다.", r.fit.level === "warn" ? "warn small" : "ok small");
      } catch (e) {
        // block(권한과 맞지 않는 용도)이면 저장하지 않고 이유를 보여 준다
        fail(out, "바꾸지 않았습니다", e);
      }
    },
    async replace(k, input, out) {
      try {
        const r = await ops.replace(k, input);
        changed(r.list, r.text, cls(r));
      } catch (e) {
        fail(out, "교체하지 않았습니다", e);
      }
    },
    async remove(k, out) {
      try {
        const r = await ops.remove(k, state!.primaryId);
        changed(r.list, r.text, cls(r));
      } catch (e) {
        fail(out, "지우지 않았습니다", e);
      }
    },
  };

  const onAdd = async (role: AddRole, input: AddInput, out: HTMLElement) => {
    try {
      const r = await ops.add(role, input);
      changed(r.list, r.text, cls(r));
    } catch (e) {
      fail(out, "추가하지 않았습니다", e);
    }
  };

  const open = h("button", {}, "키 목록 보기 (생체 인증)");
  open.addEventListener("click", busy(open, async () => {
    try {
      show(await listVaultKeys(getRecord(), await prfOf(getRecord())));
      msg.textContent = "";
    } catch (e) {
      fail(msg, "열지 못했습니다", e);
    }
  }));

  // 권한 다시 확인(#44): 모든 키를 탐침해 판정을 저장한다. 가상거래소에서만
  const probe = h("button", { class: "secondary" }, "권한 다시 확인 (생체 인증)");
  probe.addEventListener("click", busy(probe, async () => {
    msg.className = "small";
    msg.textContent = "확인하는 중…";
    try {
      const o = await probeVaultKeys(getRecord(), await prfOf(getRecord()), (b) => api.keyProbe(b));
      changed(o, o.failures.length ? `${o.failures.length}개 키를 확인하지 못했습니다: ${o.failures.map((f) => f.error).join(" / ")}` : "확인했습니다.", o.failures.length ? "bad small" : "ok small");
    } catch (e) {
      fail(msg, "확인 실패", e);
    }
  }));

  return h("section", { class: "card" },
    h("h2", {}, "키 관리"),
    h("ol", { class: "steps small" }, h("li", {}, STAGE_TITLE[1]), h("li", {}, STAGE_TITLE[2]), h("li", {}, STAGE_TITLE[3])),
    h("p", { class: "muted small" }, "조회 키는 서버에만 둡니다(설정 → 잔고 보기 전용 키). 거래·출금 키는 이 폰 금고에만 있고, 키 값은 폰 밖으로 나가지 않습니다."),
    h("p", { class: "muted small" }, send
      ? "키마다 할 수 있는 일과 없는 일을 보여 줍니다. 권한은 이 금고가 서명한 확인 요청(돈이 움직이지 않는 요청)을 서버가 거래소에 보내 확인합니다. 확인하지 못한 권한은 있는 것으로 봅니다."
      : "권한 확인은 지금 가상거래소(테스트)에서만 됩니다. 실제 거래소는 안전 확인을 마친 뒤 엽니다. 확인하지 않은 키는 모든 권한이 있는 것으로 봅니다."),
    open,
    send ? probe : "",
    msg,
    list,
  );
}
