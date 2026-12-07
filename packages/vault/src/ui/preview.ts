import { exchangeDisplayName, type ExchangeApprovalRequest, type OnboardingStatus } from "@elysia-aid/shared";
import { h, mount } from "../dom.js";
import type { VaultApi } from "../api.js";
import { accountLine, chip } from "./space.js";
import { welcomeView, readinessView, buildFooter, stage1HomeView } from "./home.js";
import { stepDefs, stepNo, stepper, storedSummary } from "./onboarding.js";
import { addKeyView, keyListView } from "./key-perms.js";
import { mockPermissionPicker } from "./mock-perms.js";
import { COMBINED_KEY_NOTICE, STAGE_TITLE, TRADE_KEY_AS_COMBINED } from "../key-guide.js";
import type { VaultKey } from "../envelope.js";
import { FORM_CHOICES, policyForm } from "./policy-form.js";
import { connectAiBody } from "./connect-ai.js";
import { approvalParamsView, approvalRefView, flowStrip } from "./approvals.js";
import { approvalSummary } from "../upbit-format.js";
import { limitsDiagram, replacedCard } from "./guide.js";

/**
 * #/preview: 화면 미리보기(데모) 모드. 패스키 없이 주요 화면을 예시 데이터로 차례로 본다.
 * 관리자가 테스터 화면을 한 번에 점검하고, 시연에 쓴다.
 *
 * 보안 경로와 섞지 않는다:
 * - 화면 조각(표시만 하는 함수)만 쓴다. 승인·서명·저장·계정 연결 함수(sign, session, store, account)는 부르지 않는다.
 * - 서버 환경 상태(server-env)를 바꾸지 않고, 금고 레코드·기기 토큰을 읽지 않는다(main.ts가 그 전에 이 화면으로 보낸다).
 * - 화면 영역은 inert이고 모든 버튼·입력은 비활성이다. 조각 안의 버튼이 혹시 눌려도 VaultApi 자리에는 모든 호출을 거부하는 대역을 넣는다.
 */

/** 모든 호출을 거부하는 VaultApi 대역(서버로 아무것도 보내지 않는다) */
export const previewApi: VaultApi = new Proxy({} as VaultApi, {
  get(_t, k) {
    if (k === "mode") return "demo";
    if (k === "then") return undefined;
    return () => Promise.reject(new Error("미리보기에서는 동작하지 않습니다."));
  },
});

const noop = () => {};

/** 예시 값. 실제 계정·키·주소가 아니다 */
const SAMPLE_CODE = "PDAS";
const SAMPLE_ACCOUNT = { name: "홍길동", code: SAMPLE_CODE };
const SAMPLE_URL = "https://aid.example/mcp";
const SAMPLE_WALLET = "0x1111111111111111111111111111111111111111";

function sampleStatus(): OnboardingStatus {
  return {
    exchange: "mock-upbit",
    push_enabled: true,
    address_book: 1,
    read_key: true,
    read_key_required: true,
    ai_clients: 1,
    ai_client_names: ["Claude"],
    server_limits: { per_tx_usd: 100, per_day_usd: 300 },
    whitelist_wait_hours: null,
    account: { ...SAMPLE_ACCOUNT, vault_device: { name: "내 폰", created_at: "2026-11-28T09:00:00.000Z" } },
  };
}

/** 키 관리 예시: 2단계 거래 키(합친 키로 저장, 출금 권한 없음으로 확인) + 3단계 출금 키. 실제 키가 아니다 */
const SAMPLE_CHECKED_AT = "2026-12-04T09:00:00.000Z";
const SAMPLE_KEYS: VaultKey[] = [
  {
    purpose: "combined",
    access_key: "mock-preview-trade-key",
    signing_key_id: "preview-key-id-trade-01",
    hint: "mock…trad",
    check: { permissions: { read: "yes", trade: "yes", withdraw: "no" }, checked_at: SAMPLE_CHECKED_AT, source: "wallet_probe_via_server" },
  },
  {
    purpose: "withdraw",
    access_key: "mock-preview-wd-key",
    signing_key_id: "preview-key-id-wd-0001",
    hint: "mock…wdky",
    check: { permissions: { read: "yes", trade: "no", withdraw: "yes" }, checked_at: SAMPLE_CHECKED_AT, source: "wallet_probe_via_server" },
  },
];

function sampleOrder(now: number): ExchangeApprovalRequest {
  return {
    approval_id: "apv_preview_order",
    exchange: "upbit",
    kind: "spot_order",
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + 3 * 60_000).toISOString(),
    intent_text: "비트코인 1만 원어치 사 줘",
    params: { market: "KRW-BTC", side: "bid", ord_type: "price", price: "10000", identifier: "aidpreviewOrder1" },
  };
}

function sampleWithdraw(now: number): ExchangeApprovalRequest {
  return {
    approval_id: "apv_preview_withdraw",
    exchange: "upbit",
    kind: "withdraw",
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + 3 * 60_000).toISOString(),
    intent_text: "테스트 지갑으로 ETH 0.01개 보내 줘",
    display: { fee: "0.0012 ETH", net_amount: "0.0088 ETH", first_time_address: true },
    params: { currency: "ETH", net_type: "ETH", to_label: "테스트 지갑", amount: "0.01", address: SAMPLE_WALLET, transaction_type: "default" },
  };
}

/** 미리보기의 거래소 표시 이름(예시 서버는 mock-upbit: "가상거래소(테스트)") */
const EX = exchangeDisplayName(sampleStatus().exchange);

const top = (title: string) => h("header", { class: "top" }, h("h1", {}, title));
// 서버 정보(server-env)를 읽기 전에 그리므로 표시 이름을 직접 넘긴다
const defs = stepDefs(true, true, "upbit", EX);
const onboardingFrame = (step: number, title: string, ...body: (Node | string | false)[]) => [
  h("header", { class: "top" }, h("h1", {}, "금고 등록"), h("span", {}, h("span", { class: "badge" }, EX), " ", h("span", { class: "badge" }, `${step}/${defs.length}`))),
  stepper(defs, step),
  h("section", { class: "card" }, h("h2", {}, title), ...body),
];

function approvalScreen(req: ExchangeApprovalRequest, done: boolean): Node[] {
  const timer = h("dd", { class: "time-left" }, done ? "-" : "2분 59초 남음");
  return [
    // 미리보기 링크를 받은 사람이 실제 승인으로 오해하지 않게 제목과 내용 위에 "예시"를 밝힌다
    h("header", { class: "top" }, h("h1", {}, "승인 요청 (예시)"), h("button", { class: "link" }, "목록")),
    flowStrip(done ? 4 : 3),
    h("p", { class: "warn" }, "예시 화면입니다. 실제 요청이 아니며 아무것도 승인·전송되지 않았습니다."),
    h("p", { class: "mock-note" }, `${EX}: 실제 자산은 이동하지 않습니다. 승인·서명 절차는 실제와 같습니다.`),
    h("p", { class: "muted small" }, `거래소: ${EX}`),
    h("section", { class: "card" }, ...approvalParamsView(req, timer, EX)),
    approvalRefView(req),
    h(
      "section",
      { class: "card" },
      h("p", { class: "small" }, "위 금액·주소·네트워크가 맞을 때만 승인하세요. 승인하면 이 값에만 유효한 서명이 만들어집니다."),
      done
        ? h("div", {}, h("p", { class: "ok" }, "승인 완료"), h("button", { class: "secondary" }, "목록으로"))
        : h("div", {}, h("button", {}, "생체 인증 후 승인"), h("button", { class: "danger" }, "거절")),
    ),
  ];
}

interface Screen {
  slug: string;
  title: string;
  build(now: number): Node[];
}

export const SCREENS: Screen[] = [
  {
    slug: "welcome",
    title: "시작 (iPhone Safari에서 연 경우)",
    build: () => welcomeView(noop, { upbitOk: true, mexcOk: false, mock: true, server: "mock-upbit", prompts: "mock-upbit", device: "ios", standalone: false }),
  },
  {
    slug: "start-upbit",
    title: `${EX} 시작 (계정 만들기)`,
    build: () =>
      onboardingFrame(
        stepNo(defs, "account"),
        "계정 + 금고 패스키",
        h("p", { class: "muted small" }, "패스키는 하나만 만듭니다. 거래소 키를 푸는 열쇠는 이 폰 안에서만 계산되고 서버로 가지 않습니다."),
        h("label", {}, "초대 코드"),
        h("input", { value: "ABCDE-FGHJK" }),
        h("label", {}, "이름"),
        h("input", { value: SAMPLE_ACCOUNT.name }),
        h("button", {}, "초대 코드로 계정 만들기"),
        h("p", { class: "muted small center" }, "이미 계정이 있나요?"),
        h("button", { class: "secondary" }, "기존 계정으로 로그인"),
      ),
  },
  {
    slug: "read-key",
    title: "1단계: 조회 키",
    build: () =>
      onboardingFrame(
        stepNo(defs, "read"),
        "조회 키 (1단계)",
        h("p", {}, "먼저 잔고만 볼 수 있는 키로 시작합니다. 이 키로는 돈을 움직일 수 없습니다."),
        h("p", { class: "muted small" }, "연습용이라 거래소에서 발급할 필요가 없습니다. 버튼을 누르면 이 폰이 조회 권한만 있는 키를 만들고 서버에 등록합니다."),
        h("button", {}, "연습용 조회 키 만들기"),
      ),
  },
  {
    slug: "read-key-done",
    title: "1단계 완료",
    build: () =>
      onboardingFrame(
        stepNo(defs, "read"),
        "1단계 완료",
        h("p", { class: "ok" }, "조회 키를 서버에 등록했습니다. 서버가 거래·출금 권한이 없는 것을 직접 확인했습니다."),
        h("p", {}, "이제 AI가 잔고를 볼 수 있습니다. 이 키로는 돈을 움직일 수 없습니다."),
        h("p", { class: "muted small" }, `다음은 ${STAGE_TITLE[2]}. 여기서 멈추고 나중에 홈에서 이어 가도 됩니다.`),
        h("button", {}, "2단계로: 거래 키 추가"),
        h("button", { class: "secondary" }, "여기까지 하고 홈으로"),
      ),
  },
  {
    slug: "read-only-home",
    title: "홈 (1단계까지 한 경우)",
    build: () => stage1HomeView(noop, "upbit", readinessView({ ...sampleStatus(), address_book: 0, ai_clients: 0, ai_client_names: [] }, previewApi, noop, noop)),
  },
  {
    slug: "address-book",
    title: "주소록",
    build: () =>
      onboardingFrame(
        stepNo(defs, "address"),
        "출금 주소록",
        h("p", {}, "출금은 여기 등록한 본인 지갑으로만 할 수 있습니다. AI는 라벨로만 요청합니다."),
        h("p", { class: "muted small" }, `${EX}라 실제 지갑이 필요 없습니다. 테스트 지갑 주소를 넣어 두었습니다.`),
        h("div", { class: "card" }, h("strong", {}, "테스트 지갑"), " ", h("span", { class: "badge" }, "ETH 네트워크"), h("div", { class: "mono" }, SAMPLE_WALLET)),
        h("button", {}, "다음"),
      ),
  },
  {
    slug: "trade-key",
    title: "2단계: 거래 키 (출금 권한도 고른 경우)",
    build: () =>
      onboardingFrame(
        stepNo(defs, "key"),
        `거래 키 (2단계, ${EX})`,
        h("p", {}, "거래소에서 키를 발급할 필요가 없습니다. 버튼을 누르면 이 폰이 연습용 거래 키를 만듭니다."),
        h("p", { class: "muted small" }, TRADE_KEY_AS_COMBINED),
        mockPermissionPicker({ defaults: ["read", "trade", "withdraw"], summary: "키 권한 고르기 (기본: 조회+거래, 권장)" }).el,
        // 출금 권한도 고르면(구성 C·D) 먼저 보여 주는 안내
        h("p", { class: "warn small" }, COMBINED_KEY_NOTICE),
        h("button", {}, `${EX} 테스트 거래 키 사용`),
      ),
  },
  {
    slug: "limits",
    title: "한도 (두 가지 한도)",
    build: () =>
      onboardingFrame(
        stepNo(defs, "policy"),
        "금고 한도",
        h("p", {}, "서버나 AI가 무엇을 보내든, 금고는 이 한도를 넘는 요청에 서명하지 않습니다. 1회 기준 수량입니다."),
        limitsDiagram(sampleStatus().server_limits, "upbit"),
        ...policyForm({ limits: FORM_CHOICES.upbit.mockLimits, symbols: () => true }, "upbit").fields,
        h("button", {}, "다음"),
      ),
  },
  {
    slug: "stored",
    title: "등록 완료",
    build: () => [top("금고 등록"), stepper(defs, defs.length + 1), h("section", { class: "card" }, h("h2", {}, "저장"), h("p", { class: "ok" }, "금고를 저장했습니다."), h("button", {}, "AI 연결 방법 보기")), storedSummary(true, "upbit", EX)],
  },
  {
    slug: "connect-ai",
    title: "AI 연결 (PC claude.ai)",
    build: () => [top("AI 연결 (PC)"), connectAiBody(SAMPLE_URL, SAMPLE_ACCOUNT, h("button", {}, "연결 확인"), h("div", {}))],
  },
  {
    slug: "home",
    title: "홈 (준비 완료 · 연결된 AI)",
    build: (now) => [
      h("header", { class: "top" }, h("h1", {}, "AID 금고"), h("button", { class: "link settings-link" }, "설정")),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "대기 중 승인"),
        h("button", { class: "list-item" }, h("div", {}, `${EX} · ${approvalSummary(sampleOrder(now))}`), h("div", { class: "muted small time-left" }, "2분 59초 남음")),
      ),
      readinessView(sampleStatus(), previewApi, noop, noop),
      buildFooter(),
    ],
  },
  { slug: "approve-order", title: "승인 화면: 주문", build: (now) => approvalScreen(sampleOrder(now), false) },
  { slug: "approve-withdraw", title: "승인 화면: 출금", build: (now) => approvalScreen(sampleWithdraw(now), false) },
  { slug: "approved", title: "승인 완료", build: (now) => approvalScreen(sampleOrder(now), true) },
  {
    slug: "replaced",
    title: "끊김 카드",
    build: () => [
      h("header", { class: "top" }, h("h1", {}, "AID 금고"), h("button", { class: "link settings-link" }, "설정")),
      replacedCard("2026. 11. 28. 오후 3:00:00에 다른 곳(Chrome on Mac)에서 같은 계정으로 로그인했습니다. 한 계정에는 금고 앱 하나만 연결되므로 이 폰의 연결이 끊겼고, 지금은 알림과 승인 요청을 받지 못합니다.", noop),
    ],
  },
  {
    slug: "settings",
    title: "설정",
    build: () => [
      h("header", { class: "top" }, h("h1", {}, "설정"), h("button", { class: "link" }, "홈")),
      h("section", { class: "card" }, h("h2", {}, "알림"), h("p", { class: "muted small" }, "새 승인 요청이 오면 알림을 받습니다. 알림에는 금액·주소를 넣지 않습니다."), h("button", { class: "secondary" }, "알림 켜기"), h("button", { class: "secondary" }, "테스트 알림")),
      h("section", { class: "card" }, h("h2", {}, "서버"), accountLine(SAMPLE_ACCOUNT), h("button", { class: "secondary" }, "주소록 서버에 다시 보내기 (생체 인증)"), h("button", { class: "secondary" }, "잔고 보기 전용 키"), h("button", { class: "danger" }, "이 기기 연결 해제")),
      h("section", { class: "card" }, h("h2", {}, "금고 관리"), h("p", { class: "muted small" }, "한도·허용 마켓을 바꾸고, 거래·출금 키를 추가·교체·삭제합니다(지문·얼굴 인증). 키마다 할 수 있는 일과 폐기 방법도 여기서 봅니다."), h("button", { class: "secondary" }, "한도·키 수정"), h("button", { class: "danger" }, "금고 삭제")),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "문제 해결"),
        h("p", { class: "muted small" }, "알림이 안 오거나 금고가 사라졌을 때 운영자에게 이 정보를 보내 주세요. 키는 여기 나오지 않습니다."),
        h("details", { class: "other", open: true }, h("summary", {}, "진단 정보 보기"), h("dl", { class: "kv" }, h("dt", {}, "홈 화면 앱"), h("dd", {}, "true"), h("dt", {}, "PRF 경로"), h("dd", {}, "create"), h("dt", {}, "저장소 유지(persisted)"), h("dd", {}, "true"))),
      ),
    ],
  },
  {
    slug: "key-manage",
    title: "키 관리 (거래 키 + 출금 키)",
    build: () => [
      h("header", { class: "top" }, h("h1", {}, "금고 수정"), h("button", { class: "link" }, "설정")),
      h(
        "section",
        { class: "card" },
        h("h2", {}, "키 관리"),
        h("ol", { class: "steps small" }, h("li", {}, STAGE_TITLE[1]), h("li", {}, STAGE_TITLE[2]), h("li", {}, STAGE_TITLE[3])),
        keyListView({ keys: SAMPLE_KEYS, primaryId: SAMPLE_KEYS[0]!.signing_key_id }, { venue: "upbit", mock: true }),
        addKeyView({ venue: "upbit", mock: true }),
      ),
    ],
  },
];

/** 미리보기 화면 번호: #/preview → 0, #/preview/<slug> → 그 화면, 모르는 값은 0 */
export function previewIndex(hash: string): number {
  const slug = hash.match(/^#\/preview(?:\/([a-z-]+))?$/)?.[1];
  const i = slug ? SCREENS.findIndex((s) => s.slug === slug) : 0;
  return i < 0 ? 0 : i;
}

export function renderPreview(root: HTMLElement, hash: string, go: (r: string) => void): void {
  const i = previewIndex(hash);
  const s = SCREENS[i]!;
  const to = (k: number) => go(`#/preview/${SCREENS[(k + SCREENS.length) % SCREENS.length]!.slug}`);
  const screen = h("div", { class: "preview-screen", inert: true, "aria-label": `미리보기: ${s.title}` }, ...s.build(Date.now()));
  // 눈으로도 비활성임을 보이게: 화면 안의 버튼·입력은 모두 끈다(inert가 클릭·포커스를 막는다)
  for (const el of screen.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("button, input, select, textarea")) el.disabled = true;
  for (const d of screen.querySelectorAll("details")) d.open = true;
  const picker = h("select", { "aria-label": "미리볼 화면", id: "preview-pick" }, ...SCREENS.map((x, k) => h("option", { value: x.slug, ...(k === i ? { selected: true } : {}) }, `${k + 1}. ${x.title}`)));
  picker.addEventListener("change", () => go(`#/preview/${picker.value}`));
  mount(
    root,
    h(
      "div",
      { class: "preview-band", role: "note", id: "preview-band" },
      h("strong", {}, "미리보기"),
      " 예시 데이터 · 버튼은 동작하지 않습니다 · 서명·저장·서버 호출 없음 ",
      chip("phone", `${i + 1}/${SCREENS.length}`),
    ),
    h("nav", { class: "preview-nav" }, h("button", { class: "secondary small-btn", onclick: () => to(i - 1) }, "← 이전"), picker, h("button", { class: "secondary small-btn", onclick: () => to(i + 1) }, "다음 →")),
    screen,
    h("p", { class: "muted small center" }, h("button", { class: "link", onclick: () => go("#/") }, "미리보기 끝내기")),
  );
}
