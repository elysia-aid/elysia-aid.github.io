import { h, mount, errorText } from "../dom.js";
import type { VaultRecord } from "../envelope.js";
import type { VaultApi } from "../api.js";
import { isStandalone, prfCapability } from "../passkey.js";
import { enablePush, notificationState, pushSetupText, pushSubscriptionCode, pushSubscriptionLabel, showTestNotification } from "../push.js";
import { deleteRecord, loadPlanBookRaw, requestPersist, VaultDeleteBlockedError } from "../store.js";
import { planBookBlocksDelete } from "../plan/state.js";
import { buildFooter } from "./home.js";
import { serverCard } from "./link.js";
import type { DeviceLink } from "../store.js";
import { SERVER_MODE } from "../api.js";
import { sessionSettingsCard } from "./session-ui.js";
import { accountNameCard } from "./account-name.js";
import { lockSession } from "../approval-session.js";
import { pacificaAgentAvailable } from "../pacifica/agent-flow.js";
import { fmtDateTime, getLang, LANGS, setLang, t, type Lang } from "../i18n/index.js";

/**
 * 언어 선택(#134): English / 한국어. 고른 값은 이 기기에만 저장한다(서버로 보내지 않는다).
 * 고르면 앱 틀과 지금 화면을 바로 그 언어로 다시 그린다.
 */
export function languageCard(rerender: () => void): HTMLElement {
  const current = getLang();
  const option = (lang: Lang) =>
    h("label", { class: "lang-option" },
      h("input", {
        type: "radio",
        name: "vault-lang",
        value: lang,
        id: `lang-${lang}`,
        checked: lang === current,
        onchange: () => {
          setLang(lang);
          rerender();
        },
      }),
      " ",
      t(lang === "en" ? "lang.en" : "lang.ko"));
  return h("section", { class: "card", id: "language" },
    h("h2", {}, t("lang.title")),
    h("p", { class: "muted small" }, t("lang.desc")),
    h("div", { role: "radiogroup", "aria-label": t("lang.title") }, ...LANGS.map(option)));
}

/**
 * 금고 삭제 칸(#131 운영 결정 2026-12-09): 살아 있을 수 있는 자동 실행이 있으면 삭제를 막고 "먼저 철회"로 보낸다.
 * 철회 확인(enclave 서명 응답) 또는 탈출 만료 뒤에만 지운다. 화면 확인과 별도로 삭제 트랜잭션 안에서 다시 확인한다(store.ts deleteRecord).
 */
export function vaultDeleteArea(
  go: (r: string) => void,
  d: { loadPlan: () => Promise<unknown>; del: (refuseIfPlan: (raw: unknown) => boolean) => Promise<void>; lock: () => void; now?: () => number },
): HTMLElement {
  const now = d.now ?? Date.now;
  const blocks = (raw: unknown) => planBookBlocksDelete(raw, Math.floor(now() / 1000));
  const area = h("div", { id: "vault-delete" });
  const showBlocked = () =>
    area.replaceChildren(
      h("p", { class: "warn", id: "vault-delete-blocked" }, t("set.del.planActive")),
      h("button", { id: "vault-delete-to-plan", onclick: () => go("#/plan") }, t("set.del.toPlan")),
      // 패스키를 잃었거나 기록을 읽을 수 없을 때의 길(#131 운영 결정 A와 같은 안내)
      h("p", { class: "muted small", id: "vault-delete-lost-passkey" }, t("plan.guard.lostPasskey")),
      h("button", { class: "secondary", onclick: () => area.replaceChildren(delBtn) }, t("common.cancel")),
    );
  const askDelete = async () => {
    let raw: unknown;
    try {
      raw = await d.loadPlan();
    } catch {
      raw = {}; // 읽지 못하면 막는다(planBookBlocksDelete: 읽을 수 없는 기록)
    }
    if (blocks(raw)) return showBlocked();
    area.replaceChildren(
      h("p", { class: "warn" }, t("set.del.warn")),
      h("button", {
        class: "danger",
        id: "vault-delete-confirm",
        onclick: async () => {
          try {
            await d.del(blocks);
          } catch (e) {
            if (e instanceof VaultDeleteBlockedError) return showBlocked();
            throw e;
          }
          d.lock();
          go("#/");
        },
      }, t("set.del.confirm")),
      h("button", { class: "secondary", onclick: () => area.replaceChildren(delBtn) }, t("common.cancel")),
    );
  };
  const delBtn = h("button", { class: "danger", id: "vault-delete-btn", onclick: () => void askDelete() }, t("set.del.button"));
  area.append(delBtn);
  return area;
}

export async function renderSettings(
  root: HTMLElement,
  record: VaultRecord | null,
  api: VaultApi,
  go: (r: string) => void,
  device: DeviceLink | null = null,
  unlink: () => Promise<void> = async () => {},
): Promise<void> {
  const diag = h("dl", { class: "kv" });
  const row = (k: string, v: string, cls = "") => diag.append(h("dt", {}, k), h("dd", { class: cls }, v));

  // 진단 표: 사람이 읽는 이름만 번역하고 기술 값(true/false, origin, commit 등)은 그대로 둔다
  row(t("set.diag.mode"), api.mode === "demo" ? t("set.diag.modeDemo") : t("set.diag.modeServer", { origin: __SERVER_ORIGIN__ }));
  row(t("set.diag.buildCommit"), __BUILD_COMMIT__, "mono");
  row("origin", location.origin, "mono");
  row(t("set.diag.secureContext"), String(isSecureContext), isSecureContext ? "ok" : "bad");
  row(t("set.diag.standalone"), String(isStandalone()));
  row(t("set.diag.prf"), await prfCapability());
  let persisted = t("set.diag.unknown");
  try { persisted = String(await navigator.storage.persisted()); } catch { /* 없음 */ }
  row(t("set.diag.persisted"), persisted, persisted === "true" ? "ok" : "");
  try {
    const e = await navigator.storage.estimate();
    row(t("set.diag.storageUsage"), `${Math.round((e.usage ?? 0) / 1024)}KB / ${Math.round((e.quota ?? 0) / 1048576)}MB`);
  } catch { /* 없음 */ }
  row(t("set.diag.notifPerm"), notificationState());
  // 표시 글자는 언어마다 다르므로 코드로 비교한다(#134)
  const subCode = await pushSubscriptionCode();
  row(t("set.diag.pushSub"), pushSubscriptionLabel(subCode), subCode === "yes" ? "ok" : "");
  const swReg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
  row("service worker", swReg ? t("set.diag.swRegistered") : t("set.diag.swNone"), swReg ? "ok" : "bad");
  if (record) {
    row(t("set.diag.vaultCreated"), fmtDateTime(record.meta.created_at));
    row(t("set.diag.createdStandalone"), String(record.meta.standalone));
    row(t("set.diag.prfVia"), record.meta.prf_via);
  }

  const out = h("p", { class: "small" });
  const diagOut = h("p", { class: "small" });
  const act = (fn: () => Promise<string>, to = out) => async () => {
    try { to.textContent = await fn(); } catch (e) { to.textContent = errorText(e); }
  };

  const delArea = vaultDeleteArea(go, {
    loadPlan: () => loadPlanBookRaw(),
    del: (refuseIfPlan) => deleteRecord(undefined, { refuseIfPlan }),
    lock: lockSession,
  });

  const account = SERVER_MODE() && device ? ((await api.onboardingStatus().catch(() => null))?.account ?? null) : null;
  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, t("set.title")), h("button", { class: "link", onclick: () => go("#/") }, t("common.home"))),
    languageCard(() => go("#/settings")),
    h("section", { class: "card" },
      h("h2", {}, t("set.notif.title")),
      h("p", { class: "muted small" }, t("set.notif.desc")),
      h("button", { class: "secondary", onclick: act(async () => pushSetupText[await enablePush(api)]) }, t("set.notif.enable")),
      h("button", { class: "secondary", onclick: act(async () => { await showTestNotification(); return t("set.notif.testSent"); }) }, t("set.notif.test")),
      out),
    record && account && accountNameCard(api, record, account),
    record && sessionSettingsCard(),
    SERVER_MODE() && serverCard(device, record, api, go, unlink, account),
    // 연결된 AI 목록·끊기(#95): 기기 토큰이 있어야 목록을 받는다
    SERVER_MODE() && device && h("section", { class: "card" },
      h("h2", {}, t("set.ai.title")),
      h("p", { class: "muted small" }, t("set.ai.desc")),
      h("button", { class: "secondary", id: "open-ai-clients", onclick: () => go("#/ai-clients") }, t("set.ai.open"))),
    record && h("section", { class: "card" },
      h("h2", {}, t("set.manage.title")),
      h("p", { class: "muted small" }, t("set.manage.desc")),
      h("button", { class: "secondary", onclick: () => go("#/vault-edit") }, t("set.manage.edit")),
      delArea),
    // Pacifica agent 키(테스트넷, #84): 개발·테스트 모드에서만 보인다
    record && pacificaAgentAvailable() && h("section", { class: "card" },
      h("h2", {}, t("set.pacCard.title")),
      h("p", { class: "muted small" }, t("set.pacCard.desc")),
      h("button", { class: "secondary", onclick: () => go("#/pacifica-agent") }, t("common.open"))),
    // Phoenix 화면(#100)으로 가는 입구는 홈의 거래소 목록이다(#143). 설정에는 두지 않는다
    // 기술 진단 정보(PRF, origin, 저장소 유지 등)는 평소에는 접어 둔다. 문제가 생기면 운영자가 이 화면 캡처를 받는다.
    h("section", { class: "card", id: "troubleshoot" },
      h("h2", {}, t("set.trouble.title")),
      h("p", { class: "muted small" }, t("set.trouble.desc")),
      h("details", { class: "other" },
        h("summary", {}, t("set.trouble.show")),
        diag,
        h("button", { class: "secondary", onclick: act(async () => `persist(): ${await requestPersist()}`, diagOut) }, t("set.trouble.persist")),
        diagOut,
        h("button", { class: "link", onclick: () => go("#/diag-key") }, t("set.dk.title")))),
    buildFooter(),
  );
}
