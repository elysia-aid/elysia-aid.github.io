import { h, mount, errorText } from "../dom.js";
import type { VaultRecord } from "../envelope.js";
import { viewWithPasskey } from "../session.js";
import type { VaultApi } from "../api.js";
import { enablePush, pushSetupText } from "../push.js";
import { accountLine, chip, type Place } from "./space.js";
import { connectedAiLine, deviceKind, firstPromptBox, installGuide, type DeviceKind } from "./guide.js";
import { canRegister, isMockExchange, practiceInRealMode, serverAidMode, serverExchange, venueName } from "../server-env.js";
import { practiceTag } from "./mode-band.js";
import { upbitLimitNote } from "../upbit-format.js";
import { dailyLimitSummary } from "./limits.js";
import { SERVER_MODE } from "../api.js";
import { isStandalone } from "../passkey.js";
import { type ExchangeKind, type OnboardingStatus } from "@elysia-aid/shared";
import { exchangeDisplayName } from "../i18n/exchange-name.js";
import { separateVaultNotice } from "./link.js";
import type { VaultView } from "../session.js";
import { fmtDateTime, t } from "../i18n/index.js";
import { planReplaceBlockedView } from "./plan-guard.js";

/**
 * 시작 화면.
 * - 서버 모드(#128): "가입하기" 하나. 가입은 거래소 키 없이 계정 → 패스키 → 금고 → 알림 순서다(ui/onboarding.ts). 가상거래소 버튼은 없다.
 * - 데모 모드(서버 없음): 가상거래소(업비트형 모의)가 기본, MEXC는 "다른 거래소" 아래.
 */
export function renderWelcome(root: HTMLElement, go: (route: string) => void): void {
  if (SERVER_MODE()) {
    return mount(
      root,
      // 별개 금고 안내(#93, 독립 배포): Pages 주소에서만 보인다. 미리보기(serverWelcomeView)에는 넣지 않는다
      separateVaultNotice(),
      ...serverWelcomeView(go, { prompts: serverExchange(), device: deviceKind(), standalone: isStandalone(), real: serverAidMode() === "real" }),
    );
  }
  mount(
    root,
    ...welcomeView(go, {
      upbitOk: canRegister("upbit"),
      mexcOk: canRegister("mexc"),
      mock: isMockExchange(),
      server: serverExchange(),
      // 데모(서버 없음)는 기본이 가상 업비트라 업비트 예시를 보여 준다
      prompts: SERVER_MODE() ? serverExchange() : "mock-upbit",
      device: deviceKind(),
      standalone: isStandalone(),
      practice: practiceInRealMode(),
    }),
  );
}

export interface WelcomeEnv {
  upbitOk: boolean;
  mexcOk: boolean;
  mock: boolean;
  server: ExchangeKind;
  prompts: ExchangeKind;
  device: DeviceKind;
  standalone: boolean;
  /** 실제 모드 서버인데 거래소는 가상(#124): 가상거래소 버튼에 "연습" 표시와 실제 자금 구분 안내를 붙인다 */
  practice?: boolean;
}

/**
 * 서버 모드 시작 화면 본문(#128, #142 시안 A). 환경은 인자로만 받는다(미리보기·테스트가 예시 값으로 그린다).
 * - 폰(iPhone·Android)의 브라우저 탭: 가입 버튼 없이 "홈 화면에 추가" 안내만 보인다(설치한 앱에서 시작한다).
 * - 홈 화면 앱(standalone): "금고 만들기"(01b)로 시작한다.
 * - PC: 지금처럼 "가입하기".
 */
export function serverWelcomeView(go: (route: string) => void, env: { prompts: ExchangeKind; device: DeviceKind; standalone: boolean; real?: boolean }): HTMLElement[] {
  const installOnly = !env.standalone && env.device !== "desktop";
  return [
    h("header", { class: "top" }, h("h1", {}, t("home.title"))),
    installGuide(env.device, env.standalone) || h("span", {}),
    installOnly
      ? h(
          "section",
          { class: "card", id: "welcome-install-only" },
          h("h2", {}, t("home.welcome.installFirst")),
          h("p", {}, t("home.welcome.installFirstBody")),
          env.real && h("p", { class: "real-mode-note", id: "real-mode-note" }, t("home.welcome.realModeNote")),
          h("button", { class: "link", onclick: () => go("#/settings") }, t("home.welcome.settingsHelp")),
        )
      : h(
          "section",
          { class: "card" },
          h("h2", {}, t("home.welcome.noVault")),
          h("p", {}, t("home.welcome.serverIntro")),
          // 실제 모드 서버(#124, 규칙 11): 실제 자금이 움직일 수 있다는 것을 가입 전에 알린다
          env.real && h("p", { class: "real-mode-note", id: "real-mode-note" }, t("home.welcome.realModeNote")),
          h("button", { id: "start", onclick: () => go("#/onboarding") }, env.standalone ? t("home.welcome.createVault") : t("home.welcome.signup")),
          h("p", { class: "muted small" }, t("home.welcome.signupNote")),
          h("button", { class: "secondary", onclick: () => go("#/reregister") }, t("home.welcome.reregister")),
          h("button", { class: "link", onclick: () => go("#/settings") }, t("home.welcome.settingsHelp")),
        ),
    h("section", { class: "card" }, h("h2", {}, t("home.welcome.whenReady")), firstPromptBox(env.prompts)),
    buildFooter(),
  ];
}

/** 데모 모드 시작 화면 본문. 환경은 인자로만 받는다(미리보기가 예시 값으로 그린다) */
export function welcomeView(go: (route: string) => void, env: WelcomeEnv): HTMLElement[] {
  // 모의(MEXC형) 서버면 "가상 MEXC", 실제 MEXC 서버·데모면 "MEXC"
  const mexcLabel = env.mock ? t("home.welcome.mockMexc") : t("home.welcome.mexc");
  const otherNote = (ok: boolean) => !ok && h("p", { class: "muted small" }, t("home.welcome.otherNote", { exchange: exchangeDisplayName(env.server) }));
  // 이 버튼은 언제나 가상 등록(연습용 키·테스트 지갑, #/onboarding/upbit)으로 이어지므로 모드와 관계없이 가상 표시 이름을 쓴다(#22).
  // 서버 정보가 없거나 실제 MEXC 서버여서 비활성일 때도 "업비트"로 보이면 실제 업비트를 쓸 수 있다고 오해한다.
  // 모드를 모를 때 실제 이름을 쓰는 안전 규칙(venueDisplayName)은 승인 화면 등 다른 곳에서 그대로 쓴다.
  // 실제 업비트(#12)를 연결하면 실제 등록 버튼은 따로 이름을 정한다.
  const upbitName = exchangeDisplayName("mock-upbit");
  return [
    h("header", { class: "top" }, h("h1", {}, t("home.title"))),
    installGuide(env.device, env.standalone) || h("span", {}),
    h(
      "section",
      { class: "card" },
      h("h2", {}, t("home.welcome.noVault")),
      h("p", {}, t("home.welcome.demoIntro")),
      env.practice && h("p", { class: "real-mode-note", id: "real-mode-note" }, t("home.welcome.practiceNote")),
      h("button", { id: "start-upbit", onclick: () => go("#/onboarding/upbit"), disabled: !env.upbitOk }, env.practice && practiceTag(), t("home.welcome.startWith", { name: upbitName })),
      h("p", { class: "muted small" }, t("home.welcome.practiceStartNote")),
      otherNote(env.upbitOk),
      h(
        "details",
        { class: "other", open: !env.upbitOk },
        h("summary", {}, t("home.welcome.otherExchanges")),
        h("button", { id: "start-mexc", class: env.upbitOk ? "secondary" : "", onclick: () => go("#/onboarding/mexc"), disabled: !env.mexcOk }, env.practice && env.mock && practiceTag(), mexcLabel),
        otherNote(env.mexcOk),
      ),
      h("button", { class: "secondary", onclick: () => go("#/reregister") }, t("home.welcome.reregister")),
      h("button", { class: "link", onclick: () => go("#/settings") }, t("home.welcome.settingsHelp")),
    ),
    h("section", { class: "card" }, h("h2", {}, t("home.welcome.whenReady")), firstPromptBox(env.prompts)),
    buildFooter(),
  ];
}

/**
 * 금고 없는 홈(#45, #128): 서버 계정에 연결돼 있지만 이 기기에 금고가 없다(가입 중 금고 전에 멈췄거나, 금고를 지운 경우).
 * 가입 흐름으로 금고를 만든다(이미 연결된 기기는 계정 패스키로 바로 잠근다). 거래소 키는 필요하지 않다.
 */
export function stage1HomeView(go: (route: string) => void, readiness: HTMLElement | false): HTMLElement[] {
  return [
    h("header", { class: "top" }, h("h1", {}, t("home.title")), h("button", { class: "link settings-link", onclick: () => go("#/settings") }, t("home.settings"))),
    h(
      "section",
      { class: "card" },
      h("h2", {}, t("home.welcome.noVault")),
      h("p", {}, t("home.stage1.intro")),
      h("button", { id: "start-stage2", onclick: () => go("#/onboarding") }, t("home.stage1.create")),
      h("p", { class: "muted small" }, t("home.stage1.note")),
      h("button", { class: "secondary", onclick: () => go("#/reregister") }, t("home.welcome.reregister")),
    ),
    readiness || h("span", {}),
    buildFooter(),
  ];
}

export function renderReregister(root: HTMLElement, go: (route: string) => void, planBlocked = false): void {
  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, t("home.rereg.title"))),
    h(
      "section",
      { class: "card" },
      h("p", {}, t("home.rereg.intro")),
      SERVER_MODE()
        ? h("p", { class: "small" }, t("home.rereg.serverNote"))
        : h("p", { class: "small" }, h("strong", {}, `${venueName("upbit")}: `), t("home.rereg.demoNote")),
      h(
        "details",
        { class: "other" },
        h("summary", {}, t("home.rereg.mexcSummary")),
        h(
          "ol",
          { class: "steps" },
          h("li", {}, t("home.rereg.mexc1")),
          h("li", {}, t("home.rereg.mexc2")),
          h("li", {}, SERVER_MODE() ? t("home.rereg.mexc3Server") : t("home.rereg.mexc3Demo")),
          h("li", {}, t("home.rereg.mexc4")),
        ),
        h("p", { class: "warn" }, t("home.rereg.mexcWarn")),
      ),
      // 살아 있을 수 있는 자동 실행이 있으면 시작 대신 "먼저 철회" 안내(#131 운영 결정 A)
      planBlocked ? planReplaceBlockedView(go) : h("button", { id: "rereg-start", onclick: () => go("#/reregister/start") }, t("home.rereg.start")),
      h("button", { class: "secondary", onclick: () => go("#/") }, t("home.back")),
    ),
  );
}

/**
 * 금고 확인: 생체 인증으로 열어 주소록·한도를 보여 준다(시크릿은 표시하지 않음).
 * 거래소 키 없는 금고(#128)도 연다. 예전 가상거래소 키가 든 금고는 그 키를 보여 주지 않는다(사용자 결정 2026-12-08 2번).
 * practice: 실제 모드 서버인데 거래소는 가상(#124)이면 제목에 "연습" 표시를 붙인다(이 금고는 거래소 키 금고다).
 */
export function vaultCheckCard(record: VaultRecord, practice = practiceInRealMode()): HTMLElement {
  const out = h("div", {});
  const btn = h("button", { class: "secondary" }, t("home.vault.open"));
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      const v = await viewWithPasskey(record);
      const daily = dailyLimitSummary(v.policy);
      out.replaceChildren(
        h("p", { class: "ok" }, t("home.vault.unlocked")),
        h("dl", { class: "kv" },
          ...vaultKeyRows(v, record.meta.access_key_hint),
          h("dt", {}, t("home.vault.addressBook")),
          h("dd", {}, v.addressBook.length ? "" : t("home.vault.noneAdd"), ...v.addressBook.map((e) => h("div", {}, `${e.label} · ${e.netWork}${e.secondary_address ? t("home.vault.memo", { memo: e.secondary_address }) : ""} · `, h("span", { class: "mono" }, e.address)))),
          h("dt", {}, t("home.vault.perTx")), h("dd", {}, Object.entries(v.policy.limits).map(([a, n]) => `${n} ${a}`).join(", ")),
          // 하루 한도(D26)는 설정한 금고만 보인다. 이 폰 금고가 서명한 것만 센다
          ...(daily ? [h("dt", {}, t("home.vault.daily")), h("dd", {}, daily, h("div", { class: "muted small" }, t("home.vault.dailyNote")))] : []),
          h("dt", {}, v.exchange === "upbit" ? t("home.vault.markets") : t("home.vault.symbols")), h("dd", {}, v.policy.symbols.map((s) => s.symbol).join(", ") || t("home.vault.none")),
        ),
        v.exchange === "upbit" ? h("p", { class: "muted small" }, upbitLimitNote()) : "",
      );
    } catch (e) {
      out.replaceChildren(h("p", { class: "bad" }, t("home.vault.unlockFailed", { error: errorText(e) })));
    } finally {
      btn.disabled = false;
    }
  });
  // 기술 정보(PRF 경로 등)는 설정 → 문제 해결에서 본다
  return h("section", { class: "card", id: "vault-check" }, h("h2", {}, practice && practiceTag(), t("home.vault.title")),
    // "연습"은 거래소 키에만 해당한다. Phoenix(실제 자금) 주문 키도 이 금고의 패스키로 보호되므로 가볍게 지우지 않게 알린다(리뷰 1회차)
    practice && h("p", { class: "muted small", id: "vault-phoenix-note" }, t("home.vault.phoenixNote")),
    h("p", { class: "muted small" }, t("home.vault.registered", { when: fmtDateTime(record.meta.created_at) })), btn, out);
}

/**
 * 금고 확인 화면의 거래소·키 줄(#128).
 * - 거래소 키 없음: "없음"과 추가하는 곳
 * - 예전 가상거래소 키: 키를 보여 주지 않고 숨겼다고만 알린다(사용자 결정 2026-12-08 2번)
 * - 실제 거래소 키: 지금처럼 거래소 이름과 키 일부
 */
export function vaultKeyRows(v: Pick<VaultView, "exchange" | "virtual">, accessKeyHint: string): HTMLElement[] {
  if (v.exchange === null) return [h("dt", {}, t("home.vault.exchangeKey")), h("dd", {}, t("home.vault.noneAdd"))];
  if (v.virtual) return [h("dt", {}, t("home.vault.exchangeKey")), h("dd", { id: "virtual-key-hidden" }, t("home.vault.virtualHidden"))];
  return [h("dt", {}, t("home.vault.exchange")), h("dd", {}, venueName(v.exchange)), h("dt", {}, t("home.vault.keyHint")), h("dd", { class: "mono" }, accessKeyHint)];
}

export function buildFooter(): HTMLElement {
  return h("footer", { class: "build muted small" }, `build ${__BUILD_COMMIT__}`);
}

interface ReadyItem {
  name: string;
  /** 무엇을 위한 것인지 한 줄 */
  why: string;
  state: "done" | "todo" | "wait" | "skip";
  status?: string;
  place?: Place;
  action?: HTMLElement;
}

/**
 * 금고 홈 준비 상태 체크리스트(서버 GET /vault/onboarding, MCP onboarding_status와 같은 기준).
 * 항목마다 무엇을 위한 것인지와 해야 할 일 버튼을 붙인다. 데모 모드에서는 보이지 않는다.
 */
export async function readinessCard(api: VaultApi, go: (r: string) => void, refresh: () => void): Promise<HTMLElement | false> {
  const st = await loadOnboarding(api);
  return st ? readinessView(st, api, go, refresh) : false;
}

/** 준비 상태를 읽는다. 연결이 끊긴 경우(다른 곳에서 로그인 포함)는 승인함 자리에서 알리므로 여기서는 null */
export async function loadOnboarding(api: VaultApi): Promise<OnboardingStatus | null> {
  try {
    return (await api.onboardingStatus()) ?? null;
  } catch {
    return null;
  }
}

/**
 * 할 일 목록 옵션(#143).
 * - venue: 거래소 켜기 항목(가입 05에서 옮겨 옴). off = 지갑 연결부터, wallet = 지갑만 연결함 → 거래소 켜기, enabled = 끝남,
 *   check = 위임 기록은 있지만 이 폰의 위임 키가 다름(확인 필요). 없으면 항목을 두지 않는다.
 * - compact: 새 홈에서는 계정 줄·연결된 AI 줄을 "Connected to Claude" 접는 행으로 옮기고, 준비 완료의 예시 문장은 Ask Claude 카드가 보여 준다.
 */
export interface ReadinessOptions {
  venue?: "off" | "wallet" | "enabled" | "check";
  compact?: boolean;
}

/** 준비 상태 카드 본문(상태는 인자로 받는다. 미리보기가 예시 상태로 그린다) */
export function readinessView(st: OnboardingStatus, api: VaultApi, go: (r: string) => void, refresh: () => void, opts: ReadinessOptions = {}): HTMLElement {
  const btn = (label: string, fn: () => Promise<unknown> | void) => {
    const b = h("button", { class: "secondary small-btn" }, label);
    b.addEventListener("click", async () => {
      b.disabled = true;
      try {
        await fn();
      } catch (e) {
        b.after(h("p", { class: "bad small" }, errorText(e)));
      }
      b.disabled = false;
    });
    return b;
  };
  // 거래소 연결이 없는 서버(#128): 주소록·조회 키·출금 허용 주소 항목이 없다(서버 onboarding_status도 금고·알림만 본다)
  const cex = st.exchange !== "none";
  const all: (ReadyItem & { cexOnly?: true })[] = [
    { name: t("home.ready.account.name"), why: t("home.ready.account.why"), state: "done", place: "cloud" },
    {
      name: t("home.ready.push.name"),
      why: t("home.ready.push.why"),
      state: st.push_enabled ? "done" : "todo",
      action: btn(t("home.ready.push.action"), async () => {
        const r = await enablePush(api);
        if (r !== "subscribed") throw new Error(pushSetupText[r]);
        refresh();
      }),
    },
    {
      name: t("home.ready.book.name"),
      why: t("home.ready.book.why"),
      state: st.address_book > 0 ? "done" : "todo",
      status: st.address_book > 0 ? t("home.ready.book.status", { n: st.address_book }) : undefined,
      place: "phone",
      action: btn(t("home.ready.book.action"), () => go("#/vault-edit")),
      cexOnly: true,
    },
    st.read_key_required
      ? {
          cexOnly: true,
          name: t("home.ready.readKey.name"),
          why: st.exchange === "mock-upbit" ? t("home.ready.readKey.whyUpbit") : t("home.ready.readKey.why"),
          state: st.read_key ? "done" : "todo",
          status: st.read_key && st.exchange === "mock-upbit" ? t("home.ready.autoRegistered", { exchange: exchangeDisplayName(st.exchange) }) : undefined,
          place: "cloud",
          action: btn(st.exchange === "mock-upbit" ? t("home.ready.readKey.viewStatus") : t("home.ready.readKey.register"), () => go("#/read-key")),
        }
      : { name: t("home.ready.readKey.name"), why: t("home.ready.readKey.skipWhy"), state: "skip", status: t("home.ready.notNeededMock"), cexOnly: true },
    {
      name: t("home.ready.ai.name"),
      why: t("home.ready.ai.why"),
      state: st.ai_clients > 0 ? "done" : "todo",
      status: st.ai_clients > 0 ? t("home.ready.ai.status", { n: st.ai_clients }) : undefined,
      action: btn(t("home.ready.ai.action"), () => go("#/connect-ai")),
    },
    st.exchange === "none"
      ? { name: t("home.ready.allow.name"), why: "", state: "skip", cexOnly: true }
      : st.exchange === "mock"
      ? { name: t("home.ready.allow.name"), why: t("home.ready.allow.mockWhy"), state: "skip", status: t("home.ready.notNeededMock") }
      : st.exchange === "mock-upbit"
      ? {
          name: t("home.ready.allow.name"),
          why: t("home.ready.allow.upbitWhy", { exchange: exchangeDisplayName(st.exchange) }),
          state: "skip",
          status: t("home.ready.autoRegistered", { exchange: exchangeDisplayName(st.exchange) }),
        }
      : st.whitelist_wait_hours === null
      ? {
          name: t("home.ready.wl.name"),
          why: t("home.ready.wl.why"),
          state: "todo",
          action: btn(t("home.ready.wl.action"), async () => {
            await api.markWhitelistRegistered();
            refresh();
          }),
        }
      : {
          name: t("home.ready.wl.name"),
          why: t("home.ready.wl.waitWhy"),
          state: st.whitelist_wait_hours > 0 ? "wait" : "done",
          status: st.whitelist_wait_hours > 0 ? t("home.ready.wl.hoursLeft", { h: st.whitelist_wait_hours }) : undefined,
        },
  ];
  // 거래소 켜기(#143, 가입 05에서 옮겨 옴): Phoenix 위임 기록이 있으면 끝남(사용자 결정 2026-12-08 3번)
  if (opts.venue)
    all.push(
      opts.venue === "enabled"
        ? { name: t("hub.todo.enable.name"), why: t("hub.todo.enable.doneWhy"), state: "done" }
        : opts.venue === "check"
        ? // 위임 기록은 있지만 이 폰의 위임 키가 다르거나 없다(리뷰 1회차): 끝남으로 세지 않고 확인을 권한다
          { name: t("hub.todo.enable.name"), why: t("hub.todo.check.why"), state: "todo", action: btn(t("hub.todo.check.action"), () => go("#/phoenix")) }
        : opts.venue === "wallet"
        ? { name: t("hub.todo.enable.name"), why: t("hub.todo.enable.why"), state: "todo", action: btn(t("hub.todo.enable.action"), () => go("#/phoenix")) }
        : { name: t("hub.todo.wallet.name"), why: t("hub.todo.wallet.why"), state: "todo", action: btn(t("hub.todo.wallet.action"), () => go("#/phoenix")) },
    );
  const items: ReadyItem[] = all.filter((i) => cex || !i.cexOnly);
  const counted = items.filter((i) => i.state !== "skip");
  const done = counted.filter((i) => i.state === "done").length;
  const MARK = { done: "✓", todo: "!", wait: "…", skip: "–" } as const;
  const next = items.find((i) => i.state === "todo");
  // 다음 할 일만 주 버튼으로 강조한다(나머지 todo는 보조 버튼)
  if (next?.action instanceof HTMLButtonElement) next.action.className = "small-btn";
  return h(
    "section",
    { class: "card ready" },
    h("h2", {}, t("home.ready.title"), h("span", { class: "badge" }, `${done}/${counted.length}`)),
    !opts.compact && accountLine(st.account),
    // 연결 직후 계정 혼동 확인: 어떤 AI가 이 계정에 연결됐는지 이름으로 보여 준다(새 홈에서는 "Connected to Claude" 행으로 옮긴다)
    !opts.compact && connectedAiLine(st.ai_client_names, st.ai_clients),
    !st.account.name && h("p", { class: "small" }, t("home.ready.noName"), h("button", { class: "link", onclick: () => go("#/settings") }, t("home.ready.setName"))),
    next
      ? h("p", { class: "next-hint" }, t("home.ready.next"), h("strong", {}, next.name))
      : done === counted.length
      ? h("div", { class: "next-hint" }, h("p", { class: "ok" }, t("home.ready.done")), !opts.compact && firstPromptBox(st.exchange))
      : h("p", { class: "next-hint muted" }, t("home.ready.waiting")),
    h(
      "ul",
      { class: "ready-list" },
      ...items.map((i) =>
        h(
          "li",
          { class: i === next ? `${i.state} next` : i.state },
          h("span", { class: "mark", "aria-hidden": "true" }, MARK[i.state]),
          h(
            "div",
            { class: "body" },
            h("div", { class: "name" }, i.name, " ", i.place && chip(i.place), i.status && h("span", { class: "muted small" }, ` ${i.status}`)),
            h("div", { class: "muted small" }, i.why),
            i.state === "todo" && i.action,
          ),
        ),
      ),
    ),
  );
}
