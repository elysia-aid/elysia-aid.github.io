import { phoenixClientOrderId, type ExchangeApprovalRequest, type OnboardingStatus, type PhoenixMainnetTable, type PhoenixOrderApproval } from "@elysia-aid/shared";
import { reviewOrder, type OrderReview } from "../phoenix/flow.js";
import type { StoredPhoenixDelegateKey } from "../store.js";
import { needsVenueView, orderCardView, orderDoneView, orderSummaryView, phantomStepsView, phoenixWithdrawFrame } from "./phoenix-order.js";
import { exchangeDisplayName } from "../i18n/exchange-name.js";
import { h, mount } from "../dom.js";
import type { VaultApi } from "../api.js";
import { accountLine, chip } from "./space.js";
import { serverWelcomeView, readinessView, buildFooter, stage1HomeView } from "./home.js";
import { stepDefs, stepNo, stepProgress, storedSummary, whatAndWhy } from "./onboarding.js";
import { walletStepView, type WalletViewState } from "./signup-wallet.js";
import { addKeyView, keyListView } from "./key-perms.js";
import { STAGE_TITLE } from "../key-guide.js";
import type { VaultKey } from "../envelope.js";
import { policyForm, recommendedPolicy } from "./policy-form.js";
import { connectAiBody } from "./connect-ai.js";
import { approvalParamsView, approvalRefView, flowStrip } from "./approvals.js";
import { approvalSummary } from "../upbit-format.js";
import { connectedAiLine, limitsDiagram, replacedCard } from "./guide.js";
import { askClaudeCard, orderVenues, connectionRow, enabledVenues, gapCardView, inboxCard, venuesCard, type VenueState } from "./hub.js";
import { t } from "../i18n/index.js";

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
    return () => Promise.reject(new Error(t("home.preview.apiRefused")));
  },
});

const noop = () => {};

/** 예시 값. 실제 계정·키·주소가 아니다(이름·라벨 예시는 지금 언어로) */
const SAMPLE_CODE = "PDAS";
const sampleAccount = () => ({ name: t("home.preview.sampleName"), code: SAMPLE_CODE });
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
    account: { ...sampleAccount(), vault_device: { name: t("home.preview.sampleDevice"), created_at: "2026-11-28T09:00:00.000Z" } },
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
    intent_text: t("home.preview.sampleIntentOrder"),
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
    intent_text: t("home.preview.sampleIntentWithdraw"),
    display: { fee: "0.0012 ETH", net_amount: "0.0088 ETH", first_time_address: true },
    params: { currency: "ETH", net_type: "ETH", to_label: t("home.preview.sampleTestWallet"), amount: "0.01", address: SAMPLE_WALLET, transaction_type: "default" },
  };
}

/** 미리보기의 거래소 표시 이름(예시 서버는 mock-upbit: "가상거래소(테스트)") */
// 그릴 때마다 지금 언어로 만든다(#134: 모듈을 읽을 때 정하면 언어를 바꿔도 남는다)
const ex = () => exchangeDisplayName(sampleStatus().exchange);

const top = (title: string) => h("header", { class: "top" }, h("h1", {}, title));
// 가입 5단계(#142: 홈 화면 앱 → 계정 → 지갑과 거래소 → 한도 → 알림). 진행 표시는 한 줄 + 막대, 하는 일·왜는 카드 맨 아래에 접어 둔다
const defs = () => stepDefs(true, false, "mexc");
const signupFrame = (step: number, title: string, ...body: (Node | string | false)[]) => [
  h("header", { class: "top" }, h("h1", {}, t("home.preview.signup"))),
  stepProgress(defs(), step),
  h("section", { class: "card" }, h("h2", {}, title), ...body, whatAndWhy(defs()[step - 1]!)),
];
/** 03 미리보기: 실제 화면과 같은 그리기 함수(walletStepView)에 예시 상태를 넣는다(저장·서버 호출 없음) */
const SAMPLE_SOL = "7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2";
// 미리보기는 거래소 연결이 있는 서버의 화면(주소록 저장 칸이 보이는 쪽)을 보여 준다
const walletPreview = (s: Omit<WalletViewState, "canSave">) => walletStepView({ ...s, canSave: true }, { onConnect: noop, onFinishConnect: noop, onSave: noop, onEnablePhoenix: noop, onNext: noop });
const SAMPLE_POLICY = recommendedPolicy();

function approvalScreen(req: ExchangeApprovalRequest, done: boolean, wallets: readonly string[] = []): Node[] {
  const timer = h("dd", { class: "time-left" }, done ? "-" : t("home.preview.timeLeft"));
  return [
    // 미리보기 링크를 받은 사람이 실제 승인으로 오해하지 않게 제목과 내용 위에 "예시"를 밝힌다
    h("header", { class: "top" }, h("h1", {}, t("home.preview.approvalTitle")), h("button", { class: "link" }, t("home.preview.list"))),
    flowStrip(done ? 4 : 3),
    h("p", { class: "warn" }, t("home.preview.exampleWarn")),
    h("p", { class: "mock-note" }, t("home.preview.mockNote", { ex: ex() })),
    h("p", { class: "muted small" }, t("home.preview.exchangeLine", { ex: ex() })),
    h("section", { class: "card" }, ...approvalParamsView(req, timer, ex())),
    approvalRefView(req, wallets),
    h(
      "section",
      { class: "card" },
      h("p", { class: "small" }, t("home.preview.checkNote")),
      done
        ? h("div", {}, h("p", { class: "ok" }, t("home.preview.approved")), h("button", { class: "secondary" }, t("home.preview.backToList")))
        : h("div", {}, h("button", {}, t("home.preview.approveBio")), h("button", { class: "danger" }, t("home.preview.decline"))),
    ),
  ];
}

// ---- 주문·출금 화면(#144) 예시. 주소·키는 공개된 고정 프로그램 주소와 예시 지갑 주소다(실제 계정·키가 아니다) ----

/** 예시 Phoenix 표(미리보기 전용, 실제 메인넷 표가 아니다). 주소는 Solana 고정 프로그램 주소를 빌려 쓴다 */
const SAMPLE_TABLE: PhoenixMainnetTable = {
  perp_asset_map: "SysvarRent111111111111111111111111111111111",
  global_trader_index: ["SysvarC1ock11111111111111111111111111111111"],
  active_trader_buffer: ["SysvarS1otHashes111111111111111111111111111"],
  markets: [{ symbol: "SOL", orderbook: "SysvarRecentB1ockHashes11111111111111111111", tick_size_usdc: "0.001", base_lot_size: "0.01", max_base_size: "1", max_price_usdc: "200" }],
  sponsor_fee_payers: [],
  source: "preview sample",
};
const SAMPLE_DELEGATE = "Stake11111111111111111111111111111111111111";
/** 예시 거래 서명(실제 거래가 아니다) */
const SAMPLE_SIG = `PreviewSignature${"1".repeat(70)}`;

function sampleOrderReview(now: number): OrderReview {
  const id = "apv_preview_phoenix";
  const approval: PhoenixOrderApproval = {
    approval_id: id,
    exchange: "phoenix",
    network: "mainnet",
    kind: "order",
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + 179_000).toISOString(),
    authority: SAMPLE_SOL,
    delegate: SAMPLE_DELEGATE,
    trader_pda_index: 0,
    fee_payer: SAMPLE_SOL,
    intent_text: t("ord.preview.sampleIntent"),
    params: { market: "SOL", side: "buy", size: "0.5", limit_price: "100", time_in_force: "IOC", reduce_only: false, client_order_id: phoenixClientOrderId(id) },
  };
  const key = { publicKey: SAMPLE_DELEGATE, authority: SAMPLE_SOL, trader_pda_index: 0 } as StoredPhoenixDelegateKey;
  return reviewOrder(approval, key, SAMPLE_TABLE, [], now)!;
}

const orderHeader = () => h("header", { class: "top" }, h("h1", {}, t("ord.title")), h("button", { class: "link" }, t("common.home")));

interface Screen {
  slug: string;
  /** 화면 이름(지금 언어로 읽는다) */
  readonly title: string;
  build(now: number): Node[];
}

export const SCREENS: Screen[] = [
  {
    slug: "welcome-browser",
    get title() {
      return t("home.preview.s.welcomeBrowser");
    },
    build: () => serverWelcomeView(noop, { prompts: "none", device: "ios", standalone: false }),
  },
  {
    slug: "welcome",
    get title() {
      return t("home.preview.s.welcome");
    },
    build: () => serverWelcomeView(noop, { prompts: "none", device: "ios", standalone: true }),
  },
  {
    slug: "signup-account",
    get title() {
      return t("home.preview.s.signupAccount");
    },
    build: () =>
      signupFrame(
        stepNo(defs(), "account"),
        t("onb.account.createVault"),
        h("p", { class: "muted small" }, t("home.preview.passkeyNote")),
        h("label", {}, t("home.link.inviteLabel")),
        h("input", { value: "ABCDE-FGHJK" }),
        h("label", {}, t("home.link.nameLabel")),
        h("input", { value: sampleAccount().name }),
        h("button", {}, t("home.link.signup")),
        h("p", { class: "muted small center" }, t("home.link.haveAccount")),
        h("button", { class: "secondary" }, t("home.link.login")),
      ),
  },
  {
    slug: "signup-wallet",
    get title() {
      return t("home.preview.s.signupWallet");
    },
    build: () => signupFrame(stepNo(defs(), "wallet"), t("onb.step.wallet.name"), ...walletPreview({ phantom: "none", address: null, saved: null, enabled: 0, phoenixOpen: true, phoenixError: null })),
  },
  {
    slug: "signup-wallet-connected",
    get title() {
      return t("home.preview.s.signupWalletConnected");
    },
    build: () => signupFrame(stepNo(defs(), "wallet"), t("onb.step.wallet.name"), ...walletPreview({ phantom: "connected", address: SAMPLE_SOL, saved: null, enabled: 0, phoenixOpen: true, phoenixError: null })),
  },
  {
    slug: "signup-wallet-enabled",
    get title() {
      return t("home.preview.s.signupWalletEnabled");
    },
    build: () => signupFrame(stepNo(defs(), "wallet"), t("onb.step.wallet.name"), ...walletPreview({ phantom: "connected", address: SAMPLE_SOL, saved: t("onb.wallet.defaultLabel"), enabled: 1, phoenixOpen: true, phoenixError: null })),
  },
  {
    slug: "signup-limits",
    get title() {
      return t("home.preview.s.signupLimits");
    },
    build: () =>
      signupFrame(
        stepNo(defs(), "limits"),
        t("onb.step.limits.name"),
        h("p", {}, t("onb.limits.signupBody")),
        h("dl", { class: "kv" }, ...Object.entries(SAMPLE_POLICY.limits).flatMap(([a, n]) => [h("dt", {}, t("home.preview.perTxMax", { a })), h("dd", {}, `${n} ${a}`)])),
        h("button", {}, t("onb.limits.recommended")),
        h("details", { class: "other" }, h("summary", {}, t("onb.limits.own")), ...policyForm({ limits: SAMPLE_POLICY.limits, symbols: () => true }, "mexc").fields, h("button", {}, t("onb.limits.saveOwn"))),
      ),
  },
  {
    slug: "signup-done",
    get title() {
      return t("home.preview.s.signupDone");
    },
    build: () => [
      top(t("home.preview.signup")),
      stepProgress(defs(), stepNo(defs(), "push")),
      h("section", { class: "card" },
        h("h2", {}, t("onb.done.title")),
        h("p", { class: "ok" }, t("onb.push.created")),
        h("h3", {}, t("onb.push.title")),
        h("p", { class: "muted small" }, t("home.preview.pushNote")),
        h("button", { class: "secondary" }, t("home.preview.pushRecommended")),
        h("button", {}, t("onb.done.howTo")),
        h("button", { class: "secondary" }, t("common.goHome")),
        whatAndWhy(defs()[stepNo(defs(), "push") - 1]!)),
      storedSummary(true, "mexc"),
    ],
  },
  {
    slug: "no-vault-home",
    get title() {
      return t("home.preview.s.noVaultHome");
    },
    build: () => stage1HomeView(noop, readinessView({ ...sampleStatus(), exchange: "none", read_key_required: false, address_book: 0, ai_clients: 0, ai_client_names: [] }, previewApi, noop, noop)),
  },
  {
    slug: "address-book",
    get title() {
      return t("home.preview.s.addressBook");
    },
    build: () => [
      h("header", { class: "top" }, h("h1", {}, t("home.preview.editVault")), h("button", { class: "link" }, t("home.settings"))),
      h(
        "section",
        { class: "card" },
        h("h2", {}, t("home.ready.book.name")),
        h("p", { class: "muted small" }, t("home.preview.bookNote")),
        h("div", { class: "card" }, h("strong", {}, t("home.preview.sampleMyWallet")), " ", h("span", { class: "badge" }, "ETH"), h("div", { class: "mono" }, SAMPLE_WALLET)),
        h("button", { class: "secondary" }, t("home.preview.addAddress")),
        h("button", {}, t("home.preview.saveBio")),
      ),
    ],
  },
  {
    slug: "limits",
    get title() {
      return t("home.preview.s.limits");
    },
    build: () => [
      h("header", { class: "top" }, h("h1", {}, t("home.preview.editVault")), h("button", { class: "link" }, t("home.settings"))),
      h(
        "section",
        { class: "card" },
        h("h2", {}, t("home.preview.limitsTitle")),
        h("p", { class: "muted small" }, t("home.preview.limitsNote")),
        limitsDiagram(sampleStatus().server_limits, "mexc"),
        ...policyForm({ limits: SAMPLE_POLICY.limits, symbols: () => true }, "mexc").fields,
        h("button", {}, t("home.preview.saveBio")),
      ),
    ],
  },
  {
    slug: "connect-ai",
    get title() {
      return t("home.preview.s.connectAi");
    },
    build: () => [top(t("home.ready.ai.name")), connectAiBody(SAMPLE_URL, sampleAccount(), h("button", {}, t("home.preview.checkConnection")), h("div", {}))],
  },
  {
    slug: "home",
    get title() {
      return t("home.preview.s.home");
    },
    // 홈 재설계(#143): Ask Claude → 통합 승인함 → 거래소 목록 → Gap Arbitrage(준비 중) → 할 일 → 연결 정보
    build: (now) => {
      const order = sampleOrder(now);
      const st = { ...sampleStatus(), exchange: "none", read_key_required: false, address_book: 0 } as OnboardingStatus;
      const venues: VenueState = { phoenix: { kind: "enabled", keyMismatch: false }, pacifica: { kind: "closed", reasons: [], hasKey: false } };
      return [
        h("header", { class: "top" }, h("h1", {}, t("home.title")), h("button", { class: "link settings-link" }, t("home.settings"))),
        askClaudeCard(enabledVenues(venues), orderVenues(venues)),
        inboxCard({ items: [{ kind: "approval", route: "#/preview/approve-order", label: `${ex()} · ${approvalSummary(order)}`, expires_at: order.expires_at }], failed: false, failedSources: [] }, noop),
        venuesCard(venues, noop, { kind: "ok", usdc: "48.20" }),
        gapCardView({ kind: "soon" }, venues, noop),
        readinessView(st, previewApi, noop, noop, { compact: true, venue: "enabled" }),
        connectionRow(st.ai_clients, accountLine(st.account), connectedAiLine(st.ai_client_names, st.ai_clients)),
        buildFooter(),
      ];
    },
  },
  {
    slug: "approve-order",
    get title() {
      return t("home.preview.s.approveOrder");
    },
    build: (now) => approvalScreen(sampleOrder(now), false),
  },
  {
    slug: "approve-withdraw",
    get title() {
      return t("home.preview.s.approveWithdraw");
    },
    build: (now) => approvalScreen(sampleWithdraw(now), false),
  },
  {
    slug: "approved",
    get title() {
      return t("home.preview.approved");
    },
    build: (now) => approvalScreen(sampleOrder(now), true),
  },
  {
    slug: "approve-withdraw-connected",
    get title() {
      return t("ord.preview.withdrawConnected");
    },
    // 13: 주소록 라벨의 주소가 연결한 지갑이면 "처음 보내는 주소" 경고 대신 "Your connected wallet"
    build: (now) => {
      const w = sampleWithdraw(now);
      if (w.exchange !== "upbit" || w.kind !== "withdraw") return [];
      return approvalScreen({ ...w, params: { ...w.params, currency: "SOL", net_type: "SOL", amount: "0.5", to_label: t("onb.wallet.defaultLabel"), address: SAMPLE_SOL } }, false, [SAMPLE_SOL]);
    },
  },
  {
    slug: "phoenix-order",
    get title() {
      return t("ord.preview.order");
    },
    build: (now) => {
      const rev = sampleOrderReview(now);
      const result = h("div", {});
      return [
        orderHeader(),
        h("section", { class: "card" },
          orderCardView(rev, {
            now,
            step: 1,
            why: [],
            before: [h("p", { class: "muted small" }, t("phx.orders.phantomNote"))],
            primary: h("button", { class: "phantom-approve" }, t("phx.orders.phantomSign")),
            after: [h("button", { class: "secondary" }, t("phx.orders.reject"))],
            result,
          })),
        h("button", { class: "link" }, t("ord.phoenixScreen")),
      ];
    },
  },
  {
    slug: "phoenix-order-back",
    get title() {
      return t("ord.preview.orderStep2");
    },
    build: (now) => [
      h("header", { class: "top" }, h("h1", {}, t("phx.ret.title"))),
      h("section", { class: "card" },
        h("p", {}, t("phx.ret.finishing", { what: t("phx.ret.whatOrder") })),
        orderSummaryView(sampleOrderReview(now), now),
        phantomStepsView(2),
        h("p", { class: "ok small" }, t("phx.ret.arrivedOrder")),
        h("button", {}, t("phx.ret.finishOrder")),
        h("button", { class: "secondary" }, t("phx.ret.discardOrder"))),
    ],
  },
  {
    slug: "phoenix-needs-venue",
    get title() {
      return t("ord.preview.needs");
    },
    build: (now) => [
      orderHeader(),
      h("section", { class: "card" },
        needsVenueView(sampleOrderReview(now), {
          now,
          feeMode: "main_wallet",
          notes: [],
          actions: [h("button", {}, t("ord.needs.enable"))],
          after: [h("button", { class: "secondary" }, t("phx.orders.reject"))],
          result: h("div", {}),
        })),
    ],
  },
  {
    slug: "phoenix-done",
    get title() {
      return t("ord.preview.done");
    },
    build: (now) => [
      orderHeader(),
      h("section", { class: "card" },
        orderSummaryView(sampleOrderReview(now), now),
        orderDoneView({ status: "sent", tx_signature: SAMPLE_SIG }, { slot: "300000000", last: "300000150" }),
        h("button", { class: "secondary" }, t("ord.done.back"))),
    ],
  },
  {
    slug: "phoenix-withdraw",
    get title() {
      return t("ord.preview.phoenixWithdraw");
    },
    // G7: Phoenix 출금 경로가 아직 없어 화면 틀만(버튼 동작 없음)
    build: (now) => [
      h("header", { class: "top" }, h("h1", {}, t("home.preview.approvalTitle"))),
      ...phoenixWithdrawFrame({ amount: "48.2", to_label: t("onb.wallet.defaultLabel"), address: SAMPLE_SOL }, now, new Date(now + 179_000).toISOString(), [SAMPLE_SOL]),
    ],
  },
  {
    slug: "replaced",
    get title() {
      return t("home.preview.s.replaced");
    },
    build: () => [
      h("header", { class: "top" }, h("h1", {}, t("home.title")), h("button", { class: "link settings-link" }, t("home.settings"))),
      replacedCard(t("home.preview.replacedSample"), noop),
    ],
  },
  {
    slug: "settings",
    get title() {
      return t("home.preview.s.settings");
    },
    build: () => [
      h("header", { class: "top" }, h("h1", {}, t("home.settings")), h("button", { class: "link" }, t("common.home"))),
      h("section", { class: "card" }, h("h2", {}, t("home.ready.push.name")), h("p", { class: "muted small" }, t("home.preview.pushCardNote")), h("button", { class: "secondary" }, t("home.ready.push.action")), h("button", { class: "secondary" }, t("home.preview.testPush"))),
      h("section", { class: "card" }, h("h2", {}, t("home.server.title")), accountLine(sampleAccount()), h("button", { class: "secondary" }, t("home.server.sync")), h("button", { class: "secondary" }, t("home.server.readKey")), h("button", { class: "danger" }, t("home.server.unlink"))),
      h("section", { class: "card" }, h("h2", {}, t("home.preview.vaultManage")), h("p", { class: "muted small" }, t("home.preview.vaultManageNote")), h("button", { class: "secondary" }, t("home.preview.editLimitsKeys")), h("button", { class: "danger" }, t("home.preview.deleteVault"))),
      h(
        "section",
        { class: "card" },
        h("h2", {}, t("home.preview.troubleshoot")),
        h("p", { class: "muted small" }, t("home.preview.troubleshootNote")),
        h("details", { class: "other", open: true }, h("summary", {}, t("home.preview.showDiag")), h("dl", { class: "kv" }, h("dt", {}, t("home.preview.diagStandalone")), h("dd", {}, "true"), h("dt", {}, t("home.preview.diagPrf")), h("dd", {}, "create"), h("dt", {}, t("home.preview.diagPersisted")), h("dd", {}, "true"))),
      ),
    ],
  },
  {
    slug: "key-manage",
    get title() {
      return t("home.preview.s.keyManage");
    },
    build: () => [
      h("header", { class: "top" }, h("h1", {}, t("home.preview.editVault")), h("button", { class: "link" }, t("home.settings"))),
      h(
        "section",
        { class: "card" },
        h("h2", {}, t("home.preview.keyManage")),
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
  const screen = h("div", { class: "preview-screen", inert: true, "aria-label": t("home.preview.screenAria", { title: s.title }) }, ...s.build(Date.now()));
  // 눈으로도 비활성임을 보이게: 화면 안의 버튼·입력은 모두 끈다(inert가 클릭·포커스를 막는다)
  for (const el of screen.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("button, input, select, textarea")) el.disabled = true;
  for (const d of screen.querySelectorAll("details")) d.open = true;
  const picker = h("select", { "aria-label": t("home.preview.pickAria"), id: "preview-pick" }, ...SCREENS.map((x, k) => h("option", { value: x.slug, ...(k === i ? { selected: true } : {}) }, `${k + 1}. ${x.title}`)));
  picker.addEventListener("change", () => go(`#/preview/${picker.value}`));
  mount(
    root,
    h(
      "div",
      { class: "preview-band", role: "note", id: "preview-band" },
      h("strong", {}, t("home.preview.band")),
      t("home.preview.bandNote"),
      chip("phone", `${i + 1}/${SCREENS.length}`),
    ),
    h("nav", { class: "preview-nav" }, h("button", { class: "secondary small-btn", onclick: () => to(i - 1) }, t("home.preview.prev")), picker, h("button", { class: "secondary small-btn", onclick: () => to(i + 1) }, t("home.preview.nextScreen"))),
    screen,
    h("p", { class: "muted small center" }, h("button", { class: "link", onclick: () => go("#/") }, t("home.preview.exit"))),
  );
}
