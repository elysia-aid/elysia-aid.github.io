import { h, mount, errorText } from "../dom.js";
import type { VaultRecord } from "../envelope.js";
import type { VaultApi } from "../api.js";
import { isStandalone, prfCapability } from "../passkey.js";
import { enablePush, notificationState, pushSetupText, pushSubscriptionState, showTestNotification } from "../push.js";
import { deleteRecord, requestPersist } from "../store.js";
import { buildFooter } from "./home.js";
import { serverCard } from "./link.js";
import type { DeviceLink } from "../store.js";
import { SERVER_MODE } from "../api.js";
import { sessionSettingsCard } from "./session-ui.js";
import { accountNameCard } from "./account-name.js";
import { lockSession } from "../approval-session.js";
import { pacificaAgentAvailable } from "../pacifica/agent-flow.js";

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

  row("모드", api.mode === "demo" ? "데모 (서버 없음)" : `서버 ${__SERVER_ORIGIN__}`);
  row("빌드 commit", __BUILD_COMMIT__, "mono");
  row("origin", location.origin, "mono");
  row("보안 컨텍스트", String(isSecureContext), isSecureContext ? "ok" : "bad");
  row("홈 화면 앱", String(isStandalone()));
  row("PRF 지원(조회)", await prfCapability());
  let persisted = "알 수 없음";
  try { persisted = String(await navigator.storage.persisted()); } catch { /* 없음 */ }
  row("저장소 유지(persisted)", persisted, persisted === "true" ? "ok" : "");
  try {
    const e = await navigator.storage.estimate();
    row("저장소 사용", `${Math.round((e.usage ?? 0) / 1024)}KB / ${Math.round((e.quota ?? 0) / 1048576)}MB`);
  } catch { /* 없음 */ }
  row("알림 권한", notificationState());
  const subState = await pushSubscriptionState();
  row("푸시 구독", subState, subState === "있음" ? "ok" : "");
  const swReg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
  row("service worker", swReg ? "등록됨" : "없음", swReg ? "ok" : "bad");
  if (record) {
    row("금고 등록", new Date(record.meta.created_at).toLocaleString());
    row("등록 당시 홈 화면", String(record.meta.standalone));
    row("PRF 경로", record.meta.prf_via);
  }

  const out = h("p", { class: "small" });
  const diagOut = h("p", { class: "small" });
  const act = (fn: () => Promise<string>, to = out) => async () => {
    try { to.textContent = await fn(); } catch (e) { to.textContent = errorText(e); }
  };

  const delArea = h("div", {});
  const askDelete = () => {
    delArea.replaceChildren(
      h("p", { class: "warn" }, "이 기기의 금고 암호문을 지웁니다. 거래소 키가 필요하면 다시 등록해야 합니다. 패스키는 기기 비밀번호 관리자에서 따로 지우세요."),
      h("button", { class: "danger", onclick: async () => { lockSession(); await deleteRecord(); go("#/"); } }, "정말 삭제"),
      h("button", { class: "secondary", onclick: () => delArea.replaceChildren(delBtn) }, "취소"),
    );
  };
  const delBtn = h("button", { class: "danger", onclick: askDelete }, "금고 삭제");
  delArea.append(delBtn);

  const account = SERVER_MODE() && device ? ((await api.onboardingStatus().catch(() => null))?.account ?? null) : null;
  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, "설정"), h("button", { class: "link", onclick: () => go("#/") }, "홈")),
    h("section", { class: "card" },
      h("h2", {}, "알림"),
      h("p", { class: "muted small" }, "새 승인 요청이 오면 알림을 받습니다. 알림에는 금액·주소를 넣지 않습니다."),
      h("button", { class: "secondary", onclick: act(async () => pushSetupText[await enablePush(api)]) }, "알림 켜기"),
      h("button", { class: "secondary", onclick: act(async () => { await showTestNotification(); return "테스트 알림을 보냈습니다."; }) }, "테스트 알림"),
      out),
    record && account && accountNameCard(api, record, account),
    record && sessionSettingsCard(),
    SERVER_MODE() && serverCard(device, record, api, go, unlink, account),
    // 연결된 AI 목록·끊기(#95): 기기 토큰이 있어야 목록을 받는다
    SERVER_MODE() && device && h("section", { class: "card" },
      h("h2", {}, "연결된 AI"),
      h("p", { class: "muted small" }, "이 계정을 쓰는 AI 앱을 보고, 내가 연결하지 않았거나 더 쓰지 않는 AI를 끊습니다(지문·얼굴 인증)."),
      h("button", { class: "secondary", id: "open-ai-clients", onclick: () => go("#/ai-clients") }, "연결된 AI 보기·끊기")),
    record && h("section", { class: "card" },
      h("h2", {}, "금고 관리"),
      h("p", { class: "muted small" }, "한도·허용 마켓을 바꾸고, 거래·출금 키를 추가·교체·삭제합니다(지문·얼굴 인증). 키마다 할 수 있는 일과 폐기 방법도 여기서 봅니다."),
      h("button", { class: "secondary", onclick: () => go("#/vault-edit") }, "한도·키 수정"),
      delArea),
    // Pacifica agent 키(테스트넷, #84): 개발·테스트 모드에서만 보인다
    record && pacificaAgentAvailable() && h("section", { class: "card" },
      h("h2", {}, "Pacifica 거래 전용 키(테스트넷)"),
      h("p", { class: "muted small" }, "메인 솔라나 지갑을 연결하고, 출금·이체 권한 없는 거래 전용 키를 만들어 권한을 확인합니다. 개발·테스트 모드 전용입니다."),
      h("button", { class: "secondary", onclick: () => go("#/pacifica-agent") }, "열기")),
    // Phoenix 메인넷 소액 수동 거래(#100): 서버에 연결된 기기에서만. 서버가 닫혀 있으면 화면이 이유를 보여 준다
    record && SERVER_MODE() && device && h("section", { class: "card" },
      h("h2", {}, "Phoenix 수동 거래(메인넷)"),
      h("p", { class: "muted small" }, "메인 솔라나 지갑을 연결하고, 이 금고의 위임 키로 Phoenix 소액 주문을 주문마다 승인합니다(실제 자금). 운영자가 열어 둔 서버에서만 쓸 수 있습니다."),
      h("button", { class: "secondary", id: "open-phoenix", onclick: () => go("#/phoenix") }, "열기")),
    // 기술 진단 정보(PRF, origin, 저장소 유지 등)는 평소에는 접어 둔다. 문제가 생기면 운영자가 이 화면 캡처를 받는다.
    h("section", { class: "card", id: "troubleshoot" },
      h("h2", {}, "문제 해결"),
      h("p", { class: "muted small" }, "알림이 안 오거나 금고가 사라졌을 때 운영자에게 이 정보를 보내 주세요. 키는 여기 나오지 않습니다."),
      h("details", { class: "other" },
        h("summary", {}, "진단 정보 보기"),
        diag,
        h("button", { class: "secondary", onclick: act(async () => `persist(): ${await requestPersist()}`, diagOut) }, "저장소 유지 요청"),
        diagOut,
        h("button", { class: "link", onclick: () => go("#/diag-key") }, "키 저장 진단"))),
    buildFooter(),
  );
}
