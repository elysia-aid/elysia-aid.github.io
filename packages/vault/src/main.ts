import "./style.css";
import { h, mount, errorText } from "./dom.js";
import { deleteDevice, loadDevice, loadRecord, type DeviceLink } from "./store.js";
import type { VaultRecord } from "./envelope.js";
import { createApi, DemoVaultApi, SERVER_MODE } from "./api.js";
import { onboardingRoute, resumeSignup, startOnboarding, type OnboardingCtx } from "./ui/onboarding.js";
import { signupRoute, signupStage } from "./signup-progress.js";
import { walletStepBusy } from "./ui/signup-wallet.js";
import { buildFooter, loadOnboarding, readinessCard, readinessView, renderReregister, renderWelcome, stage1HomeView, vaultCheckCard } from "./ui/home.js";
import { askClaudeCard, orderVenues, connectionRow, enabledVenues, fillPhoenixBalance, gapCard, inboxCard, loadVenueState, venuesCard } from "./ui/hub.js";
import { accountLine } from "./ui/space.js";
import { connectedAiLine } from "./ui/guide.js";
import { loadPhoenixDelegateKey } from "./store.js";
import { demoCard, pendingCard, renderApproval } from "./ui/approvals.js";
import { renderLimitShare } from "./ui/limits.js";
import { renderSettings } from "./ui/settings.js";
import { renderVaultEdit } from "./ui/vault-edit.js";
import { linkCard, renderJoin, renderLink, renderPair } from "./ui/link.js";
import { defaultVenue, isMockExchange, loadServerEnv, serverAidMode } from "./server-env.js";
import { bandBadgeFor, markModeBand } from "./ui/mode-band.js";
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
import { applyLatestBeforeRender, startUpdateWatch } from "./update.js";
import { refuseIfFramed } from "./frame-guard.js";
import { renderPacificaAgent } from "./ui/pacifica-agent.js";
import { renderConsent } from "./ui/consent.js";
import { pacificaAgentAvailable } from "./pacifica/agent-flow.js";
import { renderPhoenix } from "./ui/phoenix.js";
import { HttpPhoenixApi, HttpPhoenixHandoffApi } from "./phoenix/api.js";
import { renderPhoenixPc } from "./ui/phoenix-pc.js";
import { parseHandoffHash } from "./phoenix/flow.js";
import { PHANTOM_REQUEST_PARAM, readPhantomRedirect } from "./solana/phantom-deeplink.js";
import { HttpPhantomRelayApi } from "./solana/phantom-relay-api.js";
import { phantomPendingCard, phantomRedirectRoute, phantomResumeRoute, renderPhantomRelayDrop, renderPhantomReturn, shareDirectResponse } from "./ui/phantom-return.js";
import { idbPhantomStore } from "./phoenix/phantom-flow.js";
import { loadPacificaMainnetKey, loadPhantomPending } from "./store.js";
import { arbPairPendingSource, collectPending, pacificaPendingSource, pendingTarget, phoenixPendingSource, renderPendingList } from "./ui/pending.js";
import { HttpPacificaApi } from "./pacifica/api.js";
import { renderPacifica } from "./ui/pacifica.js";
import { HttpArbPairApi } from "./arb-pair/api.js";
import { renderArbPair } from "./ui/arb-pair.js";
import { applyDocumentLang, syncServiceWorkerLang, t } from "./i18n/index.js";
import { HttpArbPlanApi } from "./plan/api.js";
import { appFeeSolWallet, appPlanDeps, appPlanFeeSolReturn, idbPlanStore } from "./plan/app.js";
import { renderPlanApprove } from "./ui/plan-approve.js";
import { planHomeCard, renderPlanRun } from "./ui/plan-run.js";
import { replaceBlockedNow } from "./ui/plan-guard.js";
import { HttpBrokerApi, brokerPendingSource } from "./broker/api.js";
import { renderBrokerLink, renderBrokerPlan } from "./ui/broker.js";
import { rehearsalVault } from "./plan/rehearsal.js";
import { installRehearsalBanner } from "./ui/rehearsal-banner.js";

const app = document.getElementById("app")!;
let record: VaultRecord | null = null;
/** 서버 모드에서만 쓴다: 기기 토큰(페어링으로 받음) */
let device: DeviceLink | null = null;
const api = createApi(() => device);
/** Phoenix 수동 주문 API(#100). 서버 모드에서만 쓴다 */
const phoenixApi = new HttpPhoenixApi(__SERVER_ORIGIN__, () => device?.token ?? null);
/** Pacifica 메인넷 소액 수동 거래 API(#152). 서버 모드에서만 쓴다 */
const pacificaApi = new HttpPacificaApi(__SERVER_ORIGIN__, () => device?.token ?? null);
/** Pacifica 대기 목록 출처(닫힌 서버는 빈 목록). info를 한 번만 묻게 넘길 수 있다 */
const pacificaSource = (info: () => Promise<{ enabled: boolean }> = () => pacificaApi.info()) => pacificaPendingSource(info, () => pacificaApi.pending());
/** Pacifica ↔ Phoenix 수동 아비트리지 API(#153). 서버 모드에서만 쓴다 */
const arbPairApi = new HttpArbPairApi(__SERVER_ORIGIN__, () => device?.token ?? null);
/** 아비트리지 쌍 대기 목록 출처: 두 거래소가 모두 열렸을 때만 묻는다. info를 한 번만 묻게 넘길 수 있다 */
const arbPairSource = (
  phx: () => Promise<{ enabled: boolean }> = () => phoenixApi.info(),
  pac: () => Promise<{ enabled: boolean }> = () => pacificaApi.info(),
) => arbPairPendingSource(() => Promise.all([phx(), pac()]), () => arbPairApi.pending());
/** 자동 아비트리지 계획 API(#131, 서버 경로는 E7). 서버 모드에서만 쓴다 */
const planApi = new HttpArbPlanApi(__SERVER_ORIGIN__, () => device?.token ?? null);
/** 브로커 보관 방식(docs/broker-link-contract.md): 브로커 연결·계획 승인. 서버 모드에서만 쓴다 */
const brokerApi = new HttpBrokerApi(__SERVER_ORIGIN__, () => device?.token ?? null);
const brokerSource = () => brokerPendingSource(brokerApi);
/** Phantom 응답 중계(#104). 서버 모드에서만 쓴다 */
const phantomRelay = new HttpPhantomRelayApi(__SERVER_ORIGIN__, () => device?.token ?? null);

/**
 * Phantom이 돌려보낸 주소(?phantom_req=…&nonce=…&data=…)는 앱을 열 때 한 번만 읽고 주소에서 지운다(기록·다시 열기에 남지 않게).
 * 이 저장소에 같은 요청이 있으면 그 응답으로 마무리하고, 없으면(iPhone에서 홈 화면 앱 대신 Safari로 열림) 풀지 않고 서버 중계에 맡긴다.
 * 같은 요청이 있어도 중계에 함께 맡긴다(#119: Android Chrome 탭은 설치 앱과 저장소를 공유하지만 사용자는 설치 앱에서 기다린다).
 */
let phantomRedirect = readPhantomRedirect(location.search);
/** Phantom에서 돌아왔는데 응답 모양·길이가 맞지 않아 읽지 못한 경우: 조용히 넘기지 않고 알린다 */
let phantomUnreadable = !phantomRedirect && new URLSearchParams(location.search).has(PHANTOM_REQUEST_PARAM);
if (new URLSearchParams(location.search).has(PHANTOM_REQUEST_PARAM)) history.replaceState(null, "", `${location.pathname}${location.hash}`);
let phantomDirect: ReturnType<typeof readPhantomRedirect> = null;
/** 바로 돌아온 응답을 중계에도 맡겼는지(#119, shareDirectResponse 결과) */
let phantomShared: boolean | null = null;

/** 서비스 워커 등록(앱 시작 때 한 번). PC 위임 화면이 그리기 전에 최신 버전 확인에 쓴다 */
let swRegistration: Promise<ServiceWorkerRegistration | null> = Promise.resolve(null);

function go(route: string): void {
  if (location.hash === route) void render();
  else location.hash = route;
}

/** 지금 기록을 바꿔 끼우고 그린다(#/pending처럼 거쳐 가는 경로가 뒤로 가기에 남지 않게) */
function replaceRoute(route: string): Promise<void> {
  history.replaceState(null, "", `${location.pathname}${location.search}${route}`);
  return render();
}

const setDevice = (l: DeviceLink | null) => {
  device = l;
};

/** 가입 화면 맥락(#142: 03 지갑과 거래소에 Phoenix API·Phantom 중계를 넘긴다) */
const signupCtx = (): OnboardingCtx => ({ api, hasDevice: () => !!device, onPaired: setDevice, phoenix: phoenixApi, relay: phantomRelay });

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
  if (phantomRedirect && SERVER_MODE()) {
    const r = phantomRedirect;
    phantomRedirect = null;
    const pending = await loadPhantomPending().catch(() => null);
    if (phantomRedirectRoute(r.requestId, pending) === "relay") return renderPhantomRelayDrop(app, r.requestId, r.params, __SERVER_ORIGIN__);
    // 바로 마무리할 수 있어도 중계에 맡기고 후보로 붙여 둔다(#119: Android에서 Chrome 탭으로 돌아오면 설치 앱이 기다린다)
    phantomShared = await shareDirectResponse(r.requestId, r.params, pending, idbPhantomStore(), __SERVER_ORIGIN__);
    phantomDirect = r;
    history.replaceState(null, "", `${location.pathname}#/phantom-return`);
  }
  if (phantomUnreadable && SERVER_MODE()) {
    phantomUnreadable = false;
    return mount(
      app,
      h("h1", {}, t("home.phantom.title")),
      h("div", { class: "card", id: "phantom-unreadable" },
        h("p", {}, t("home.phantom.unreadable")),
        h("p", { class: "muted small" }, t("home.phantom.unreadableHelp")),
        h("button", { onclick: () => go("#/") }, t("common.goHome"))),
    );
  }
  // 미리보기(예시 데이터): 금고 레코드·기기 토큰·서버 환경을 읽기 전에 보낸다(저장·서버 호출 없음, ui/preview.ts)
  if (/^#\/preview(\/|$)/.test(location.hash)) return renderPreview(app, location.hash, go);
  // AI 플러그인 연결 동의(#93): 금고 레코드·기기 연결과 무관하게 연다(PC 브라우저처럼 금고가 없는 곳, 레코드 읽기 오류에도)
  const consent = location.hash.match(/^#\/consent\/([A-Za-z0-9_-]{43})$/);
  if (consent && SERVER_MODE()) return renderConsent(app, consent[1]!);
  // PC에서 Phoenix 위임하기(#100, 사용자 결정 2026-12-07): 폰 금고가 준 1회용 주소. 금고 레코드·기기 연결 없이 연다
  if (location.hash.startsWith("#/phoenix-pc/") && SERVER_MODE()) {
    const pcLink = parseHandoffHash(location.hash);
    if (!pcLink) return mount(app, h("section", { class: "card" }, h("p", { class: "bad" }, t("home.phoenixPc.badLink"))));
    // 최신 버전 확인을 화면보다 먼저 끝낸다(#124): 새 버전이면 지갑 버튼을 그리지 않고 새로고침한다(서명 도중 끊김 방지)
    mount(app, h("p", { class: "muted small", id: "phoenix-pc-checking" }, t("home.phoenixPc.checking")));
    if (await applyLatestBeforeRender(await swRegistration)) return mount(app, h("p", { class: "muted small", id: "phoenix-pc-updating" }, t("home.phoenixPc.updating")));
    return renderPhoenixPc(app, pcLink.code, pcLink.expected, new HttpPhoenixHandoffApi(__SERVER_ORIGIN__));
  }
  try {
    record = await loadRecord();
    device = SERVER_MODE() ? await loadDevice() : null;
    resyncPushOnNewToken();
  } catch (e) {
    return mount(app, h("section", { class: "card" }, h("p", { class: "bad" }, errorText(e)), h("button", { onclick: () => go("#/reregister") }, t("home.reregisterShort"))));
  }
  const route = location.hash || "#/";
  await loadServerEnv();
  markBand();

  const join = route.match(/^#\/join\/([A-Za-z0-9-]{10,16})$/);
  if (join && SERVER_MODE()) return renderJoin(app, join[1]!, !!record, go);

  const pair = route.match(/^#\/pair\/([A-Za-z0-9_-]+)$/);
  if (pair && SERVER_MODE()) return renderPair(app, pair[1]!, !!record, go, setDevice);
  if (route === "#/link" && SERVER_MODE()) return renderLink(app, go, setDevice);
  const onb = route.match(/^#\/(onboarding|reregister\/start)(?:\/(upbit|mexc))?$/);
  if (onb) {
    // 금고가 있는 기기에서 새 가입을 열면 홈으로(기존 금고·Phoenix 위임 키를 지우지 않게). 기존 금고를 바꾸는 길은 재등록뿐이다
    const mode = onboardingRoute(onb[1] as "onboarding" | "reregister/start", !!record);
    if (mode === "home") return go("#/");
    // 살아 있을 수 있는 자동 실행이 있으면 재등록을 시작하지 않는다(#131 운영 결정 A). 저장 트랜잭션도 다시 확인한다
    if (mode === "reregister" && (await replaceBlockedNow())) return go("#/reregister");
    const venue = (onb[2] as "upbit" | "mexc" | undefined) ?? defaultVenue();
    return startOnboarding(app, () => go("#/"), mode, signupCtx(), venue);
  }
  // 가입 이어 가기(#142): 금고를 만든 뒤 지갑과 거래소·한도·완료 단계. 이 금고의 진행 기록이 있을 때만 연다(예전 금고는 홈으로)
  const stage = SERVER_MODE() && device && record ? signupStage(record.user_id) : null;
  // 완료(done) 단계는 홈을 막지 않는다(대기 중인 승인을 보러 홈에 바로 들어갈 수 있게)
  const sr = signupRoute(route, stage);
  if (sr === "resume" && stage && record) return resumeSignup(app, () => go("#/"), record, signupCtx(), stage);
  if (sr === "home") return replaceRoute("#/");
  if (sr === "signup") return replaceRoute("#/signup");
  if (route === "#/reregister") return renderReregister(app, go, await replaceBlockedNow());
  if (route === "#/settings") return renderSettings(app, record, api, go, device, unlink, brokerApi);
  if (route === "#/vault-edit" && record) return renderVaultEdit(app, record, api, go);
  if (route === "#/read-key" && SERVER_MODE()) return renderReadKey(app, api, go);
  if (route === "#/connect-ai" && SERVER_MODE() && device) return renderConnectAi(app, api, go);
  if (route === "#/ai-clients" && SERVER_MODE() && device) return renderAiClients(app, api, go);
  if (!record) {
    // 계정에 연결됐지만 금고가 없는 기기(가입 중 멈춤, 금고 삭제): 금고 만들기로 이어 가는 홈(#45, #128). 그 밖은 시작 화면
    if (SERVER_MODE() && device) return mount(app, ...stage1HomeView(go, await readinessCard(api, go, () => void render())));
    return renderWelcome(app, go);
  }

  // Pacifica agent 키(테스트넷, #84): 개발·테스트 모드에서만 연다(화면 안에서도 다시 확인)
  if (route === "#/pacifica-agent" && pacificaAgentAvailable()) return renderPacificaAgent(app, go, record);
  // 알림을 누르면 오는 경로(#123): 서버의 대기 목록을 받아 1건이면 그 화면, 여러 건이면 목록, 0건이면 홈
  if (route === "#/pending" && SERVER_MODE() && device) {
    const { items, failed } = await collectPending({
      approvals: () => api.pending(),
      limits: () => api.limitRequests(),
      phoenix: () => phoenixApi.pending(),
      pacifica: pacificaSource(),
      arbPair: arbPairSource(),
      broker: brokerSource(),
    });
    // 뒤로 가기로 #/pending에 다시 오지 않게 바꿔 끼운다. 여러 건이면 홈(위쪽 통합 승인함, #143)
    return replaceRoute(failed ? "#/" : pendingTarget(items));
  }
  if (route === "#/pending") return replaceRoute("#/");
  // 전체 요청 목록(#143, 홈 승인함의 "All requests >")
  if (route === "#/requests" && SERVER_MODE() && device) {
    const c = await collectPending({ approvals: () => api.pending(), limits: () => api.limitRequests(), phoenix: phoenixPendingSource(() => phoenixApi.info(), () => phoenixApi.pending()), pacifica: pacificaSource(), arbPair: arbPairSource(), broker: brokerSource() });
    return renderPendingList(app, c, go);
  }
  // Pacifica ↔ Phoenix 수동 아비트리지(#153): #/arb/<쌍 ID> 승인 화면(생체 인증 1회로 두 다리)
  const arb = route.match(/^#\/arb\/(arb_[A-Za-z0-9]{16})$/);
  if (arb && SERVER_MODE() && device) return renderArbPair(app, go, record, arbPairApi, arb[1]!);
  // 브로커 보관 방식(docs/broker-link-contract.md): #/broker 연결·해제, #/broker/plan/<승인 ID> 계획 승인
  if (route === "#/broker" && SERVER_MODE() && device) return renderBrokerLink(app, go, record, brokerApi);
  const brokerPlan = route.match(/^#\/broker\/plan\/(bap_[A-Za-z0-9]{16})$/);
  if (brokerPlan && SERVER_MODE() && device) return renderBrokerPlan(app, go, record, brokerApi, brokerPlan[1]!);
  // 자동 아비트리지 계획(#131): #/plan/<계획 ID> 승인(G4), #/plan 실행 중·재봉인·철회·종료(G5~G7). 자동 실행 알림도 #/plan으로 온다
  const plan = route.match(/^#\/plan(?:\/(plan_[A-Za-z0-9]{16,64}))?$/);
  if (plan && SERVER_MODE() && device) {
    // 메인넷 수수료 SOL은 Phantom으로(#180). 스위치가 꺼져 있으면 이 함수는 불리지 않는다(defaultFeeSolSender가 먼저 막는다)
    const deps = await appPlanDeps(record, planApi, Date.now, appFeeSolWallet(record, planApi, phantomRelay));
    return plan[1] ? renderPlanApprove(app, go, plan[1], deps) : renderPlanRun(app, go, deps);
  }
  // Phoenix 메인넷 소액 수동 거래(#100): 서버에 연결된 기기에서만. 열림 여부는 화면이 서버에 묻는다
  // #/phoenix/<승인 ID>: 알림에서 온 주문으로 옮겨 강조한다(#123)
  const phx = route.match(/^#\/phoenix(?:\/(apv_[A-Za-z0-9_-]{1,64}))?$/);
  if (phx && SERVER_MODE() && device) return renderPhoenix(app, go, record, phoenixApi, { phantom: { relay: phantomRelay }, ...(phx[1] ? { focus: phx[1] } : {}) });
  // Pacifica 메인넷 소액 수동 거래(#152): 같은 방식. #/pacifica/<승인 ID>는 그 주문 하나(12, 꺼져 있으면 I-3)
  const pac = route.match(/^#\/pacifica(?:\/(apv_[A-Za-z0-9_-]{1,64}))?$/);
  if (pac && SERVER_MODE() && device) return renderPacifica(app, go, record, pacificaApi, { phantom: { relay: phantomRelay }, ...(pac[1] ? { focus: pac[1] } : {}) });
  // Phantom에서 돌아온 응답 마무리(#104): 바로 돌아온 응답(phantomDirect) 또는 서버 중계에서 받는다
  if (route === "#/phantom-return" && SERVER_MODE() && device) {
    const direct = phantomDirect;
    const shared = phantomShared;
    phantomDirect = null;
    phantomShared = null;
    // 가입 중(#142)이면 마무리 뒤 "돌아가기"가 가입 03으로 간다
    // 계획 수수료 SOL 요청(#180)이면 계획 쪽 대조·마무리 함수를 넘긴다(그 밖의 요청은 쓰지 않는다)
    // 계획 의존성을 읽지 못해도 다른 Phantom 요청(연결·위임·주문)의 마무리는 막지 않는다(그때 계획 요청은 마무리하지 않는다)
    const planReturn = await appPlanDeps(record, planApi).then(appPlanFeeSolReturn, () => undefined);
    return renderPhantomReturn(app, go, record, phoenixApi, phantomRelay, direct, { shared, inBrowserTab: !isStandalone(), pacifica: pacificaApi, ...(planReturn ? { plan: planReturn } : {}), ...(signupStage(record.user_id) ? { backRoute: "#/signup" } : {}) });
  }
  // 바로 돌아온 응답이 있는데 이 기기가 서버에 연결돼 있지 않으면 조용히 버리지 않고 알린다
  if (route === "#/phantom-return" && phantomDirect) {
    phantomDirect = null;
    return mount(app, h("section", { class: "card", id: "phantom-no-device" },
      h("p", { class: "bad" }, t("home.phantom.noDevice")),
      h("button", { onclick: () => go("#/") }, t("common.goHome"))));
  }

  const m = route.match(/^#\/approval\/(.+)$/);
  if (m) return renderApproval(app, decodeURIComponent(m[1]!), record, api, go);
  const lim = route.match(/^#\/limits\/(lim_[A-Za-z0-9_-]+)$/);
  if (lim && SERVER_MODE()) return renderLimitShare(app, lim[1]!, record, api, go);

  if (SERVER_MODE() && device) return renderHub(record);

  mount(
    app,
    h("header", { class: "top" }, h("h1", {}, t("home.title")),
      h("div", {}, api.mode === "demo" && h("span", { class: "badge" }, t("home.demoBadge")), " ", h("button", { class: "link settings-link", onclick: () => go("#/settings") }, t("home.settings")))),
    sessionBand(() => void render()),
    // iPhone Safari 탭에서 연 금고: 홈 화면 앱과 저장소가 따로라는 것을 알린다(잘못 연 경우 안내). 다른 기기는 표시하지 않는다.
    deviceKind() === "ios" && installGuide("ios", isStandalone(), true),
    // 서버에 연결된 기기는 위 renderHub가 그린다. 여기는 연결 전(서버 모드)과 데모 모드뿐이다
    SERVER_MODE()
      ? linkCard((l) => {
          setDevice(l);
          void render();
        })
      : await pendingCard(api, go),
    api instanceof DemoVaultApi && demoCard(api, () => void render(), record.meta.exchange === "upbit" ? "upbit" : "mexc"),
    vaultCheckCard(record),
    buildFooter(),
  );
}

/**
 * 서버에 연결된 금고의 홈(#143, 시안 F·I). 순서: Ask Claude → 통합 승인함 → 거래소 목록 → Gap Arbitrage → 할 일 → 연결 정보.
 * 서버 호출은 함께 시작하고, Phoenix 잔고·갭 시세는 화면을 그린 뒤 채운다(홈을 막지 않게).
 */
async function renderHub(rec: VaultRecord): Promise<void> {
  // Phoenix 열림 여부(info)는 한 번만 묻고 승인함·거래소 목록이 같이 쓴다(닫힌 서버는 승인함 경고에서 뺀다, 리뷰 2회차)
  const infoP = phoenixApi.info();
  infoP.catch(() => {});
  // Pacifica 열림 여부(#152)도 한 번만 묻고 승인함·거래소 목록이 같이 쓴다
  const pacInfoP = pacificaApi.info();
  pacInfoP.catch(() => {});
  const [pending, venues, st, phantomCard, planCard] = await Promise.all([
    collectPending({ approvals: () => api.pending(), limits: () => api.limitRequests(), phoenix: phoenixPendingSource(() => infoP, () => phoenixApi.pending()), pacifica: pacificaSource(() => pacInfoP), arbPair: arbPairSource(() => infoP, () => pacInfoP), broker: brokerSource() }),
    loadVenueState({ info: () => infoP }, idbPhantomStore(), () => loadPhoenixDelegateKey(), Date.now, { info: () => pacInfoP, loadKey: () => loadPacificaMainnetKey() }),
    loadOnboarding(api),
    phantomPendingCard(go),
    planHomeCard(go, () => idbPlanStore().load()),
  ]);
  const enabled = enabledVenues(venues);
  const venueCard = venuesCard(venues, go);
  // 가격 출처(#153 할 일 6): 서버가 고정 경로로 받은 두 곳의 SOL-PERP 공개 가격(참고용). Pacifica가 닫힌 서버면 카드가 "준비 중"으로 둔다
  const gap = gapCard(() => arbPairApi.gap().then((q) => ({ pacifica: q.pacifica, phoenix: q.phoenix })), venues, go);
  const p = venues.phoenix;
  const v = p.kind === "enabled" && p.keyMismatch ? "check" : p.kind;
  mount(
    app,
    h("header", { class: "top" }, h("h1", {}, t("home.title")), h("button", { class: "link settings-link", onclick: () => go("#/settings") }, t("home.settings"))),
    sessionBand(() => void render()),
    deviceKind() === "ios" && installGuide("ios", isStandalone(), true),
    askClaudeCard(enabled, orderVenues(venues)),
    inboxCard(pending, go),
    phantomCard,
    planCard,
    venueCard,
    gap.el,
    st && readinessView(st, api, go, () => void render(), { compact: true, ...(v === "off" || v === "wallet" || v === "enabled" || v === "check" ? { venue: v } : {}) }),
    st ? connectionRow(st.ai_clients, accountLine(st.account), connectedAiLine(st.ai_client_names, st.ai_clients)) : connectionRow(null),
    vaultCheckCard(rec),
    buildFooter(),
  );
  if (venues.phoenix.kind === "enabled") void fillPhoenixBalance(venueCard, phoenixApi);
}

/** 상단 띠에 서버 모드 배지를 단다(#124: 실제 모드면 "실제 모드", 개발·테스트 모드의 모의 거래소면 "모의 거래소") */
function markBand(): void {
  markModeBand(document.querySelector("header.space"), bandBadgeFor(serverAidMode(), isMockExchange()));
}

// 다른 페이지의 iframe 안이면 아무것도 그리지 않고 멈춘다(규칙 7, frame-ancestors 대체)
if (!refuseIfFramed(window, document)) {
  // 로컬 리허설 금고만: 모든 화면 맨 위 고정 띠(시험용 · 실제 키·자금 금지, PR #206 리뷰 7). 문구는 아래 applyDocumentLang이 언어에 맞춘다
  installRehearsalBanner(document, rehearsalVault() !== null);
  // 화면 언어(#134): 고른 적이 없으면 영어. 앱 틀(index.html)의 고정 문구와 서비스 워커 알림 언어를 맞춘다
  applyDocumentLang();
  void syncServiceWorkerLang();
  swRegistration = registerServiceWorker();
  window.addEventListener("hashchange", () => void render());
  // 알림을 눌러 돌아왔을 때 등: 홈 화면이 다시 보이면 대기 목록을 새로 받는다
  // 가입 03(#/signup)도 다시 그린다: Phantom 앱에서 돌아오면 연결·위임 상태를 새로 읽는다(#142).
  // 단 03 화면일 때만, 그리고 생체 인증·저장·위임 확인 화면이 진행 중이 아닐 때만(진행 중 작업과 입력값을 잃지 않게)
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    const hash = location.hash || "#/";
    if (hash === "#/") void render();
    else if (hash === "#/signup" && document.getElementById("signup-wallet") && !walletStepBusy()) void render();
    // Phantom에서 돌아온 Phoenix·Pacifica·계획 화면: 중계로 기다리는 요청이 있으면 응답 확인 화면으로(그 화면이 자동으로 받아 간다)
    else if (SERVER_MODE()) void phantomResumeRoute(hash).then((r) => { if (r && (location.hash || "#/") === hash) location.hash = r; });
  });
  void render();

  // 푸시 구독 맞추기는 render()가 토큰이 바뀔 때마다 한다(resyncPushOnNewToken, 앱을 열 때 포함)

  // 새 버전 안내(#124): 새 서비스 워커가 기다리면 "새 버전이 있습니다 — 새로고침" 띠. PC 위임 화면은 render()가 그리기 전에 최신을 확인한다
  void swRegistration.then((reg) => startUpdateWatch(reg));
}
