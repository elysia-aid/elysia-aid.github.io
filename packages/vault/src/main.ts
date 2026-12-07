import "./style.css";
import { h, mount, errorText } from "./dom.js";
import { deleteDevice, loadDevice, loadRecord, type DeviceLink } from "./store.js";
import type { VaultRecord } from "./envelope.js";
import { createApi, DemoVaultApi, SERVER_MODE } from "./api.js";
import { startOnboarding } from "./ui/onboarding.js";
import { buildFooter, readinessCard, renderReregister, renderWelcome, stage1HomeView, vaultCheckCard } from "./ui/home.js";
import { demoCard, pendingCard, renderApproval } from "./ui/approvals.js";
import { renderLimitShare } from "./ui/limits.js";
import { renderSettings } from "./ui/settings.js";
import { renderVaultEdit } from "./ui/vault-edit.js";
import { linkCard, renderJoin, renderLink, renderPair } from "./ui/link.js";
import { defaultVenue, isMockExchange, loadServerEnv } from "./server-env.js";
import { chip } from "./ui/space.js";
import { renderReadKey } from "./ui/readkey.js";
import { renderConnectAi } from "./ui/connect-ai.js";
import { renderAiClients } from "./ui/ai-clients.js";
import { renderDiagKey } from "./ui/diag-key.js";
import { renderPreview } from "./ui/preview.js";
import { installGuide, deviceKind } from "./ui/guide.js";
import { isStandalone } from "./passkey.js";
import { sessionBand } from "./ui/session-ui.js";
import { lockSession } from "./approval-session.js";
import { registerServiceWorker, resyncPush } from "./push.js";
import { refuseIfFramed } from "./frame-guard.js";
import { renderPacificaAgent } from "./ui/pacifica-agent.js";
import { renderConsent } from "./ui/consent.js";
import { pacificaAgentAvailable } from "./pacifica/agent-flow.js";

const app = document.getElementById("app")!;
let record: VaultRecord | null = null;
/** 서버 모드에서만 쓴다: 기기 토큰(페어링으로 받음) */
let device: DeviceLink | null = null;
const api = createApi(() => device);

function go(route: string): void {
  if (location.hash === route) void render();
  else location.hash = route;
}

const setDevice = (l: DeviceLink | null) => {
  device = l;
};

async function unlink(): Promise<void> {
  lockSession();
  await deleteDevice();
  device = null;
}

/**
 * 기기 토큰이 바뀌면(앱 시작, 새 로그인·연결, 같은 저장소의 다른 탭이 로그인) 푸시 구독을 그 토큰의 기기로 다시 보낸다.
 * 서버는 기기를 바꿀 때 이전 기기의 구독을 지우므로, 이걸 안 하면 앱을 다시 열 때까지 알림이 끊긴다.
 * 권한이 이미 있을 때만 하고(묻지 않음), 실패해도 조용히 넘어간다(resyncPush).
 */
let pushSyncedToken: string | null = null;
function resyncPushOnNewToken(): void {
  if (!device || device.token === pushSyncedToken) return;
  pushSyncedToken = device.token;
  void resyncPush(api);
}

async function render(): Promise<void> {
  // 진단 화면은 금고·서버 상태와 무관하게 열린다(로그인 없이, 레코드 읽기 오류에도).
  if (location.hash === "#/diag-key") return renderDiagKey(app);
  // 미리보기(예시 데이터): 금고 레코드·기기 토큰·서버 환경을 읽기 전에 보낸다(저장·서버 호출 없음, ui/preview.ts)
  if (/^#\/preview(\/|$)/.test(location.hash)) return renderPreview(app, location.hash, go);
  // AI 커넥터 연결 동의(#93): 금고 레코드·기기 연결과 무관하게 연다(PC 브라우저처럼 금고가 없는 곳, 레코드 읽기 오류에도)
  const consent = location.hash.match(/^#\/consent\/([A-Za-z0-9_-]{43})$/);
  if (consent && SERVER_MODE()) return renderConsent(app, consent[1]!);
  try {
    record = await loadRecord();
    device = SERVER_MODE() ? await loadDevice() : null;
    resyncPushOnNewToken();
  } catch (e) {
    return mount(app, h("section", { class: "card" }, h("p", { class: "bad" }, errorText(e)), h("button", { onclick: () => go("#/reregister") }, "재등록")));
  }
  const route = location.hash || "#/";
  await loadServerEnv();
  markMockBand();

  const join = route.match(/^#\/join\/([A-Za-z0-9-]{10,16})$/);
  if (join && SERVER_MODE()) return renderJoin(app, join[1]!, !!record, go);

  const pair = route.match(/^#\/pair\/([A-Za-z0-9_-]+)$/);
  if (pair && SERVER_MODE()) return renderPair(app, pair[1]!, !!record, go, setDevice);
  if (route === "#/link" && SERVER_MODE()) return renderLink(app, go, setDevice);
  const onb = route.match(/^#\/(onboarding|reregister\/start)(?:\/(upbit|mexc))?$/);
  if (onb) {
    const venue = (onb[2] as "upbit" | "mexc" | undefined) ?? defaultVenue();
    return startOnboarding(app, () => go("#/"), onb[1] === "onboarding" ? "new" : "reregister", { api, hasDevice: () => !!device, onPaired: setDevice }, venue);
  }
  if (route === "#/reregister") return renderReregister(app, go);
  if (route === "#/settings") return renderSettings(app, record, api, go, device, unlink);
  if (route === "#/vault-edit" && record) return renderVaultEdit(app, record, api, go);
  if (route === "#/read-key" && SERVER_MODE()) return renderReadKey(app, api, go);
  if (route === "#/connect-ai" && SERVER_MODE() && device) return renderConnectAi(app, api, go);
  if (route === "#/ai-clients" && SERVER_MODE() && device) return renderAiClients(app, api, go);
  if (!record) {
    // 1단계(조회 키)까지 한 계정 연결 기기: 금고 없이 2단계로 이어 가는 홈(#45). 그 밖은 시작 화면
    if (SERVER_MODE() && device) return mount(app, ...stage1HomeView(go, defaultVenue(), await readinessCard(api, go, () => void render())));
    return renderWelcome(app, go);
  }

  // Pacifica agent 키(테스트넷, #84): 개발·테스트 모드에서만 연다(화면 안에서도 다시 확인)
  if (route === "#/pacifica-agent" && pacificaAgentAvailable()) return renderPacificaAgent(app, go, record);

  const m = route.match(/^#\/approval\/(.+)$/);
  if (m) return renderApproval(app, decodeURIComponent(m[1]!), record, api, go);
  const lim = route.match(/^#\/limits\/(lim_[A-Za-z0-9_-]+)$/);
  if (lim && SERVER_MODE()) return renderLimitShare(app, lim[1]!, record, api, go);

  mount(
    app,
    h("header", { class: "top" }, h("h1", {}, "AID 금고"),
      h("div", {}, api.mode === "demo" && h("span", { class: "badge" }, "데모 모드"), " ", h("button", { class: "link", onclick: () => go("#/settings") }, "설정"))),
    sessionBand(() => void render()),
    // iPhone Safari 탭에서 연 금고: 홈 화면 앱과 저장소가 따로라는 것을 알린다(잘못 연 경우 안내). 다른 기기는 표시하지 않는다.
    deviceKind() === "ios" && installGuide("ios", isStandalone(), true),
    SERVER_MODE() && !device
      ? linkCard((l) => {
          setDevice(l);
          void render();
        })
      : await pendingCard(api, go),
    SERVER_MODE() && device && (await readinessCard(api, go, () => void render())),
    api instanceof DemoVaultApi && demoCard(api, () => void render(), record.meta.exchange ?? "mexc"),
    vaultCheckCard(record),
    buildFooter(),
  );
}

/** 모의 거래소면 상단 띠에 표시한다(한 번만) */
function markMockBand(): void {
  const band = document.querySelector("header.space");
  if (!band || !isMockExchange() || band.querySelector(".chip.mock")) return;
  const c = chip("phone", "모의 거래소");
  c.className = "chip mock";
  c.title = "실제 자산은 이동하지 않습니다";
  band.querySelector(".space-name")?.after(c);
}

// 다른 페이지의 iframe 안이면 아무것도 그리지 않고 멈춘다(규칙 7, frame-ancestors 대체)
if (!refuseIfFramed(window, document)) {
  window.addEventListener("hashchange", () => void render());
  // 알림을 눌러 돌아왔을 때 등: 홈 화면이 다시 보이면 대기 목록을 새로 받는다
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && (location.hash || "#/") === "#/") void render();
  });
  void render();

  // 푸시 구독 맞추기는 render()가 토큰이 바뀔 때마다 한다(resyncPushOnNewToken, 앱을 열 때 포함)

  void registerServiceWorker();
}
