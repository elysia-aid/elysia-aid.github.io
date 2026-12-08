import type { ConnectedAiClient } from "@elysia-aid/shared";
import { h, mount, errorText } from "../dom.js";
import type { VaultApi } from "../api.js";
import { loginAccountPasskey, type RequestOptionsJSON } from "../passkey.js";
import { fmtDateTime, t } from "../i18n/index.js";
import { rich } from "./guide.js";

/**
 * #/ai-clients: 연결된 AI 목록·연결 끊기(#95, 사용성 개선 U3의 "연결된 AI 목록·끊기").
 * 금고가 GitHub Pages로 옮기면 aid 웹 계정 화면을 쓸 수 없으므로, 잘못 허용한 AI 연결을 여기서 끊는다.
 * - 이름·돌아갈 곳은 AI 앱이 등록한 값이라 textContent로만 보여 주고 판단에 쓰지 않는다.
 * - 끊기는 지문·얼굴 인증(이 계정 패스키) 뒤에만 된다. 서버가 패스키 서명을 확인하고 그 AI의 토큰을 모두 무효로 한다.
 */

/** 끊기: 패스키 옵션 → 지문·얼굴 인증(PRF 없이, 계정 확인만) → 서버 확인 뒤 토큰 무효. 무효로 만든 토큰 수를 돌려준다 */
export async function revokeAiClient(api: VaultApi, clientId: string): Promise<number> {
  const o = await api.aiClientRevokeOptions(clientId);
  const { response } = await loginAccountPasskey(o.options as unknown as RequestOptionsJSON, null);
  return (await api.aiClientRevokeVerify({ flow_id: o.flow_id, response })).revoked_tokens;
}

const when = (iso: string): string => {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? fmtDateTime(ms) : t("set.aic.unknown");
};

// 이름·돌아갈 곳은 AI 앱이 등록하고 서버가 준 값이라 번역하지 않는다
function clientItem(c: ConnectedAiClient, i: number, onRevoke: (c: ConnectedAiClient, area: HTMLElement) => void): HTMLElement {
  const area = h("div", { class: "revoke-area" });
  const btn = h("button", { class: "danger", id: `ai-revoke-${i}` }, t("set.aic.revoke"));
  btn.addEventListener("click", () => onRevoke(c, area));
  area.append(btn);
  return h(
    "li",
    { class: "ai-client" },
    h("p", {}, h("strong", { class: "ai-client-name" }, c.name)),
    h("p", { class: "muted small" }, t("set.aic.redirect"), h("span", { class: "ai-client-host" }, c.redirect_hosts.length ? c.redirect_hosts.join(", ") : t("set.aic.unknown"))),
    h("p", { class: "muted small" }, t("set.aic.connectedAt", { when: when(c.connected_at) })),
    h("p", { class: "muted small" }, t("set.aic.lastUsed", { when: when(c.last_used_at) })),
    area,
  );
}

export async function renderAiClients(root: HTMLElement, api: VaultApi, go: (r: string) => void): Promise<void> {
  const top = h("header", { class: "top" }, h("h1", {}, t("set.ai.title")), h("button", { class: "link", onclick: () => go("#/") }, t("common.home")));
  const status = h("p", { class: "small", role: "status", id: "ai-clients-status" });
  const list = h("div", {}, h("p", { class: "muted" }, t("set.aic.loading")));

  const refresh = async (): Promise<void> => {
    let clients: ConnectedAiClient[];
    try {
      clients = await api.aiClients();
    } catch (e) {
      list.replaceChildren(h("p", { class: "bad", role: "alert" }, errorText(e)));
      return;
    }
    if (!clients.length) {
      list.replaceChildren(
        h("p", { id: "ai-clients-empty" }, t("set.aic.empty")),
        h("button", { class: "secondary", onclick: () => go("#/connect-ai") }, t("set.aic.howTo")),
      );
      return;
    }
    list.replaceChildren(h("ul", { class: "ai-clients" }, ...clients.map((c, i) => clientItem(c, i, ask))));
  };

  // 한 번 더 묻는다: 무엇이 끊기는지, 다시 쓰려면 어떻게 하는지
  const ask = (c: ConnectedAiClient, area: HTMLElement) => {
    const yes = h("button", { class: "danger", id: "ai-revoke-confirm" }, t("set.aic.confirm"));
    const no = h("button", { class: "secondary", id: "ai-revoke-cancel" }, t("common.cancel"));
    const out = h("p", { class: "small", role: "status" });
    no.addEventListener("click", () => void refresh());
    yes.addEventListener("click", async () => {
      yes.disabled = no.disabled = true;
      out.className = "muted small";
      out.textContent = t("set.aic.followDevice");
      try {
        await revokeAiClient(api, c.client_id);
        status.className = "ok small";
        status.textContent = t("set.aic.done", { name: c.name });
        await refresh();
      } catch (e) {
        yes.disabled = no.disabled = false;
        out.className = "bad small";
        out.textContent = errorText(e);
      }
    });
    area.replaceChildren(
      h("div", { class: "warn small" },
        h("p", {}, ...rich(t("set.aic.ask"), h("strong", {}, c.name))),
        h("p", {}, t("set.aic.askEffect")),
        h("p", { id: "ai-revoke-pending-note" }, t("set.aic.pendingNote"))),
      yes,
      no,
      out,
    );
  };

  mount(
    root,
    top,
    h(
      "section",
      { class: "card" },
      h("p", {}, t("set.aic.intro")),
      h("p", { class: "muted small" }, t("set.aic.nameNote")),
      status,
      list,
    ),
  );
  await refresh();
}
