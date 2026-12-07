import type { ConnectedAiClient } from "@elysia-aid/shared";
import { h, mount, errorText } from "../dom.js";
import type { VaultApi } from "../api.js";
import { loginAccountPasskey, type RequestOptionsJSON } from "../passkey.js";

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
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toLocaleString() : "알 수 없음";
};

function clientItem(c: ConnectedAiClient, i: number, onRevoke: (c: ConnectedAiClient, area: HTMLElement) => void): HTMLElement {
  const area = h("div", { class: "revoke-area" });
  const btn = h("button", { class: "danger", id: `ai-revoke-${i}` }, "연결 끊기");
  btn.addEventListener("click", () => onRevoke(c, area));
  area.append(btn);
  return h(
    "li",
    { class: "ai-client" },
    h("p", {}, h("strong", { class: "ai-client-name" }, c.name)),
    h("p", { class: "muted small" }, "돌아갈 곳: ", h("span", { class: "ai-client-host" }, c.redirect_hosts.length ? c.redirect_hosts.join(", ") : "알 수 없음")),
    h("p", { class: "muted small" }, `연결한 때: ${when(c.connected_at)}`),
    h("p", { class: "muted small" }, `마지막 사용: ${when(c.last_used_at)}`),
    area,
  );
}

export async function renderAiClients(root: HTMLElement, api: VaultApi, go: (r: string) => void): Promise<void> {
  const top = h("header", { class: "top" }, h("h1", {}, "연결된 AI"), h("button", { class: "link", onclick: () => go("#/") }, "홈"));
  const status = h("p", { class: "small", role: "status", id: "ai-clients-status" });
  const list = h("div", {}, h("p", { class: "muted" }, "불러오는 중…"));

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
        h("p", { id: "ai-clients-empty" }, "이 계정에 연결된 AI가 없습니다."),
        h("button", { class: "secondary", onclick: () => go("#/connect-ai") }, "AI 연결 방법 보기"),
      );
      return;
    }
    list.replaceChildren(h("ul", { class: "ai-clients" }, ...clients.map((c, i) => clientItem(c, i, ask))));
  };

  // 한 번 더 묻는다: 무엇이 끊기는지, 다시 쓰려면 어떻게 하는지
  const ask = (c: ConnectedAiClient, area: HTMLElement) => {
    const yes = h("button", { class: "danger", id: "ai-revoke-confirm" }, "지문·얼굴 인증하고 끊기");
    const no = h("button", { class: "secondary", id: "ai-revoke-cancel" }, "취소");
    const out = h("p", { class: "small", role: "status" });
    no.addEventListener("click", () => void refresh());
    yes.addEventListener("click", async () => {
      yes.disabled = no.disabled = true;
      out.className = "muted small";
      out.textContent = "기기의 지문·얼굴 인증 화면을 따라 주세요.";
      try {
        await revokeAiClient(api, c.client_id);
        status.className = "ok small";
        status.textContent = `${c.name} 연결을 끊었습니다. 이 AI는 이제 계정을 쓸 수 없습니다.`;
        await refresh();
      } catch (e) {
        yes.disabled = no.disabled = false;
        out.className = "bad small";
        out.textContent = errorText(e);
      }
    });
    area.replaceChildren(
      h("div", { class: "warn small" },
        h("p", {}, h("strong", {}, c.name), " 연결을 끊을까요?"),
        h("p", {}, "끊으면 이 AI는 바로 잔고 조회나 승인 요청을 할 수 없습니다. 다시 쓰려면 AI 앱에서 처음부터 다시 연결하세요."),
        h("p", { id: "ai-revoke-pending-note" }, "이 AI가 이미 보낸 승인 요청은 금고에 남습니다. 내가 원하지 않은 요청이면 홈에서 거절하세요.")),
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
      h("p", {}, "이 계정을 쓸 수 있는 AI 앱입니다. 내가 연결하지 않은 AI나 더 쓰지 않는 AI는 끊으세요."),
      h("p", { class: "muted small" }, "이름은 AI 앱이 정한 것이라 다를 수 있습니다. 모르는 이름이거나 \"돌아갈 곳\"이 낯설면 끊으세요."),
      status,
      list,
    ),
  );
  await refresh();
}
