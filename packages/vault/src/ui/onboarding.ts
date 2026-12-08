import { AddressBookEntry, type VaultPolicy } from "@elysia-aid/shared";
import { h, mount, errorText } from "../dom.js";
import { b64u, randomBytes } from "../b64.js";
import { newPrfSalt, sealVault, type VaultPayload } from "../envelope.js";
import { combinedKeyNotice, nextStageHint, tradeKeyAsCombined } from "../key-guide.js";
import { isStandalone, PrfUnsupportedError, registerPasskey, type Registration } from "../passkey.js";
import { requestPersist, saveNewKeylessVault, saveNewVault } from "../store.js";
import { newSigningKey, type VaultExchange } from "../signing-key.js";
import { FORM_CHOICES, policyForm, recommendedPolicy } from "./policy-form.js";
import { parseUpbitWallet, UPBIT_NET_TYPES } from "../upbit-wallet.js";
import { DEMO_DEFAULT } from "./approvals.js";
import { SERVER_MODE, type VaultApi } from "../api.js";
import { accountCard, confirmUnlessSameStorage } from "./link.js";
import { LoginCancelledError, loginInVault } from "../account.js";
import { saveDevice, type DeviceLink } from "../store.js";
import { enablePush, pushSetupText } from "../push.js";
import { chip, type Place } from "./space.js";
import { venueName } from "../server-env.js";
import { hint, newMockKey } from "../format.js";
import { deviceKind, installGuide, limitsDiagram } from "./guide.js";
import { t } from "../i18n/index.js";

/**
 * 금고 등록.
 *
 * 서버 모드(가입, #128 사용자 결정 2026-12-08 1번): 홈 화면 → 계정 + 금고 패스키 → 금고 만들기 → 알림 → 홈.
 *   금고는 거래소 키 없이 만들고(envelope.ts), 1회 한도는 추천값(policy-form.ts recommendedPolicy)을 넣는다.
 *   출금 주소록과 거래소 키는 설정 → 한도·키 수정에서 나중에 더한다. 거래소 키가 없는 동안 금고는 거래소 요청에 서명하지 않는다.
 *   서버 모드의 계정 단계는 서버 계정 패스키 하나로 계정을 만들거나 로그인하고, 같은 인증에서 금고 PRF를 받는다(사이트 이동·연결 코드 없음).
 *
 * 데모 모드(서버 없음): 홈 화면 → 패스키 → 주소록 → 거래 키 → 한도 → 저장. 이 기기 안에서만 서명 흐름을 보여 준다.
 *
 * PRF를 가장 먼저 확인해, 지원하지 않는 기기에서는 다음 단계로 가지 않는다. 입력값은 저장 전까지 이 화면의 메모리에만 있다.
 * 화면 문구는 그릴 때 지금 언어로 읽는다(#134). 서버가 준 오류 문장(errorText)·알림 결과(push.ts pushSetupText)는 그대로 보인다.
 */

/**
 * 등록 단계 정의 하나로 진행 목록과 카드가 같이 쓴다.
 * 단계마다 "하는 일"과 "왜"를 한 줄씩, 그리고 그 단계에서 만든 것이 어디에 저장되는지(칩) 보여 준다.
 */
export type StepId = "home" | "account" | "vault" | "push" | "address" | "key" | "policy" | "save";
interface StepDef {
  id: StepId;
  name: string;
  does: string;
  why: string;
  places: [Place, string][];
}
/** 단계 번호(1부터) */
export const stepNo = (defs: StepDef[], id: StepId): number => defs.findIndex((d) => d.id === id) + 1;

const homeStep = (): StepDef => ({ id: "home", name: t("onb.step.home.name"), does: t("onb.step.home.does"), why: t("onb.step.home.why"), places: [] });

/**
 * 서버 모드(server=true)는 가입 단계(#128): 홈 화면 → 계정 + 금고 패스키 → 금고 만들기 → 알림. mock·venue는 보지 않는다.
 * 데모(server=false)는 거래소 키 금고 등록 단계. mock: 연습용 키를 이 폰에서 만드는지(가상 업비트).
 * upbitName: 업비트 계열 표시 이름. 미리보기는 서버 정보를 읽기 전에 그리므로 직접 넘긴다
 */
export const stepDefs = (server: boolean, mock: boolean, venue: VaultExchange, upbitName = venueName("upbit")): StepDef[] =>
  server
    ? [
        homeStep(),
        {
          id: "account",
          name: t("onb.step.account.server.name"),
          does: t("onb.step.account.server.does"),
          why: t("onb.step.account.server.why"),
          places: [["cloud", t("onb.place.account")], ["phone", t("onb.place.vaultKey")]],
        },
        {
          id: "vault",
          name: t("onb.step.vault.name"),
          does: t("onb.step.vault.does"),
          why: t("onb.step.vault.why"),
          places: [["phone", t("onb.place.vault")]],
        },
        { id: "push", name: t("onb.step.push.name"), does: t("onb.step.push.does"), why: t("onb.step.push.why"), places: [["cloud", t("onb.place.pushSub")]] },
      ]
    : [
        homeStep(),
        { id: "account", name: t("onb.step.account.demo.name"), does: t("onb.step.account.demo.does"), why: t("onb.step.account.demo.why"), places: [["phone", t("onb.place.vaultKey")]] },
        {
          id: "address",
          name: t("onb.step.address.name"),
          does: venue === "upbit" ? t("onb.step.address.doesUpbit") : t("onb.step.address.does"),
          why: t("onb.step.address.why"),
          places: [["phone", t("onb.place.original")]],
        },
        venue === "upbit"
          ? { id: "key", name: t("onb.step.key.upbit.name", { venue: upbitName }), does: t("onb.step.key.upbit.does", { venue: upbitName }), why: t("onb.step.key.upbit.why"), places: [["phone", t("onb.place.practiceKey")]] }
          : mock
          ? { id: "key", name: t("onb.step.key.mock.name"), does: t("onb.step.key.mock.does"), why: t("onb.step.key.mock.why"), places: [["phone", t("onb.place.practiceKey")]] }
          : { id: "key", name: t("onb.step.key.mexc.name"), does: t("onb.step.key.mexc.does"), why: t("onb.step.key.mexc.why"), places: [["phone", t("onb.place.tradeKey")]] },
        {
          id: "policy",
          name: t("onb.step.policy.name"),
          does: venue === "upbit" ? t("onb.step.policy.doesUpbit") : t("onb.step.policy.does"),
          why: t("onb.step.policy.why"),
          places: [["phone", t("onb.place.limits")]],
        },
        { id: "save", name: t("onb.step.save.name"), does: t("onb.step.save.does"), why: t("onb.step.save.why"), places: [["phone", t("onb.place.vault")]] },
      ];

/**
 * 단계 목록: 지난 단계 ✓, 지금 단계는 하는 일·왜·저장 위치를 펼친다.
 * 맨 위 칸 나뉜 진행 막대(li.step-bar)는 눈으로 보는 표시라 화면 읽기에서 숨긴다(단계 정보는 아래 목록이 전한다).
 * 막대를 ol 안에 두는 까닭: 저장 뒤 ol.stepper를 통째로 바꿔 그리므로(startOnboarding) 막대도 함께 바뀌게.
 */
export function stepper(defs: StepDef[], step: number): HTMLElement {
  return h(
    "ol",
    { class: "stepper", "aria-label": t("onb.stepper.aria") },
    h("li", { class: "step-bar", "aria-hidden": "true" }, ...defs.map((_, i) => h("span", { class: i + 1 < step ? "done" : i + 1 === step ? "now" : "" }))),
    ...defs.map((d, i) => {
      const k = i + 1;
      const state = k < step ? "done" : k === step ? "now" : "todo";
      return h(
        "li",
        { class: state, ...(state === "now" ? { "aria-current": "step" } : {}) },
        h("span", { class: "mark", "aria-hidden": "true" }, state === "done" ? "✓" : String(k)),
        h(
          "div",
          { class: "body" },
          h("span", { class: "name" }, d.name),
          state === "now" &&
            h(
              "div",
              { class: "detail" },
              h("p", {}, h("strong", {}, t("onb.stepper.does")), d.does),
              h("p", {}, h("strong", {}, t("onb.stepper.why")), d.why),
              d.places.length > 0 && h("div", { class: "chips" }, ...d.places.map(([p, text]) => chip(p, text))),
            ),
        ),
      );
    }),
  );
}

/** 단계 표시 배지("1/4", 영어는 "Step 1 of 4") */
const stepBadge = (step: number, total: number) => h("span", { class: "badge" }, t("onb.badge.step", { n: step, total }));

/** 마지막: 어디에 무엇이 저장됐나. 서버 모드는 거래소 키 없는 금고(#128) */
export function storedSummary(server: boolean, venue: VaultExchange, upbitName = venueName("upbit")): HTMLElement {
  const col = (place: Place, title: string, items: string[]) =>
    h("div", { class: `where ${place}` }, h("div", { class: "where-title" }, chip(place, title)), h("ul", {}, ...items.map((x) => h("li", {}, x))));
  return h(
    "section",
    { class: "card stored" },
    h("h2", {}, t("onb.stored.title")),
    h(
      "div",
      { class: "where-grid" },
      server
        ? col("phone", t("onb.stored.phoneOnly"), [t("onb.stored.keylessVault"), t("onb.stored.recommendedLimits"), t("onb.stored.vaultKey")])
        : col("phone", t("onb.stored.phoneOnly"), [
            venue === "upbit" ? t("onb.stored.upbitKey", { venue: upbitName }) : t("onb.stored.mexcKey"),
            venue === "upbit" ? t("onb.stored.limitsMarkets") : t("onb.stored.limitsSymbols"),
            t("onb.stored.addressBook"),
            t("onb.stored.vaultKey"),
          ]),
      server && col("cloud", t("onb.stored.server"), [t("onb.stored.account"), t("onb.place.pushSub"), t("onb.stored.approvals")]),
    ),
    h("p", { class: "muted small" }, server ? t("onb.stored.serverNote") : t("onb.stored.demoNote")),
  );
}

export interface OnboardingCtx {
  api: VaultApi;
  hasDevice: () => boolean;
  /** 이 단계에서 서버 계정에 연결되면 알린다(main의 기기 토큰 갱신) */
  onPaired: (l: DeviceLink) => void;
}

/** 새 금고 레코드의 공개 정보(시크릿 아님) */
function newMeta(reg: Registration, exchange: "mexc" | "upbit" | "none", accessKeyHint: string) {
  return {
    created_at: new Date().toISOString(),
    origin: location.origin,
    standalone: isStandalone(),
    prf_via: reg.prfVia,
    access_key_hint: accessKeyHint,
    exchange,
    ...(reg.rpId ? { rp_id: reg.rpId } : {}),
  };
}

const newUserId = () => `usr_local_${b64u(randomBytes(9))}`;

/** 기기 비밀번호 관리자에 보일 패스키 이름(데모·전용 패스키) */
const passkeyLabel = () => t("onb.passkey.label", { date: new Date().toISOString().slice(0, 10) });

/** PRF를 지원하지 않는 기기: 금고를 만들 수 없다 */
const prfUnsupportedBody = (done: () => void) => [
  h("p", { class: "bad" }, t("onb.prf.bad")),
  h("p", {}, t("onb.prf.works")),
  h("p", { class: "muted small" }, t("onb.prf.tech")),
  h("p", { class: "muted" }, t("onb.prf.cleanup")),
  h("button", { class: "secondary", onclick: done }, t("onb.restart")),
];

/** 홈 화면 단계 본문 */
const homeBody = (next: () => void) => {
  const ok = isStandalone();
  return [
    ok
      ? h("p", { class: "ok" }, t("onb.home.ok"))
      : h("div", {}, h("p", {}, t("onb.home.need")), installGuide(deviceKind(), false) || ""),
    h("button", { class: ok ? undefined : "secondary", onclick: next }, ok ? t("onb.next") : t("onb.home.continueAnyway")),
  ];
};

/**
 * 가입 주소(#/onboarding)를 열 수 있는지(#128 운영 리뷰). 이미 금고가 있는 기기에서 새 가입을 열면 홈으로 보낸다:
 * 새 가입은 저장 때 기존 금고·서명 키·Phoenix 위임 키를 비우므로, 기존 금고를 바꾸는 길은 재등록(#/reregister)뿐이다.
 */
export function onboardingRoute(kind: "onboarding" | "reregister/start", hasRecord: boolean): "new" | "reregister" | "home" {
  if (kind === "reregister/start") return "reregister";
  return hasRecord ? "home" : "new";
}

export function startOnboarding(root: HTMLElement, done: () => void, mode: "new" | "reregister" = "new", octx?: OnboardingCtx, venue: VaultExchange = "mexc"): void {
  if (SERVER_MODE()) {
    // 서버 모드는 계정 연결이 있어야 가입할 수 있다(main이 늘 넘긴다)
    if (!octx) return mount(root, h("section", { class: "card" }, h("p", { class: "bad" }, t("onb.noServer")), h("button", { class: "secondary", onclick: done }, t("onb.restart"))));
    return startSignup(root, done, mode, octx);
  }
  startDemoOnboarding(root, done, mode, venue);
}

/**
 * 서버 모드 가입(#128): 홈 화면 → 계정 + 금고 패스키 → 금고 만들기(거래소 키 없음, 추천 한도) → 알림 → 끝(홈).
 * 거래소 키·주소록 단계는 없다(설정에서 나중에 더한다). 가상거래소 연습 키도 만들지 않는다.
 */
function startSignup(root: HTMLElement, done: () => void, mode: "new" | "reregister", octx: OnboardingCtx): void {
  const defs = stepDefs(true, false, "mexc");
  let reg: Registration | undefined;
  let prfSalt: Uint8Array<ArrayBuffer> | undefined;
  const title = () => (mode === "new" ? t("onb.signup.title") : t("onb.reregister.title"));

  const frame = (id: StepId, heading: string, ...body: (Node | string | false)[]) => {
    const step = stepNo(defs, id);
    return mount(
      root,
      h("header", { class: "top" }, h("h1", {}, title()), stepBadge(step, defs.length)),
      stepper(defs, step),
      h("section", { class: "card" }, h("h2", {}, heading), ...body),
      // 금고를 만든 뒤(알림 단계)에는 그만둬도 금고가 남으므로 "나중에 하기"로 끝낸다
      id === "push"
        ? h("button", { class: "link", onclick: done }, t("onb.signup.later"))
        : h("button", { class: "link", onclick: () => { if (confirm(t("onb.signup.quitConfirm"))) done(); } }, t("onb.quit")),
    );
  };

  const prfUnsupported = () => frame("account", t("onb.prf.titleSignup"), ...prfUnsupportedBody(done));

  const withVault = (r: Registration | null, salt: Uint8Array<ArrayBuffer> | null) => {
    if (!r || !salt) throw new Error(t("onb.signup.noVaultPasskey"));
    reg = r;
    prfSalt = salt;
    stepVault();
  };

  // 1. 홈 화면
  const stepHome = () => frame("home", t("onb.home.title"), ...homeBody(stepAccount));

  // 2. 계정 + 금고 패스키. 계정 패스키 하나로 서버 인증과 금고 PRF를 같이 받는다.
  const stepAccount = () => {
    if (octx.hasDevice()) return stepRelock();
    frame(
      "account",
      t("onb.step.account.server.name"),
      h("p", { class: "muted small" }, t("onb.account.oneKey")),
      accountCard({
        newPrfSalt,
        onDone: (r, salt) => {
          octx.onPaired(r.link);
          withVault(r.registration, salt);
        },
        onCodePaired: (l) => {
          octx.onPaired(l);
          stepPasskey();
        },
        onPrfUnsupported: prfUnsupported,
      }),
    );
  };

  // 2'. 이미 계정에 연결된 기기(재등록 등): 계정 패스키로 다시 잠근다. 다른 방법은 이 기기 전용 패스키.
  const stepRelock = () => {
    const out = h("p", { class: "small", role: "status" });
    const ask = h("div", {});
    // 이 저장소 토큰이 아직 유효하면 "연결된 기기"는 바로 이 기기다 → 묻지 않고 진행. 끊긴 토큰이면 다른 앱이 연결된 것이므로 묻는다.
    const confirmReplace = confirmUnlessSameStorage(ask, () => (out.textContent = ""));
    const btn = h("button", { id: "relock" }, t("onb.relock.btn"));
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      out.className = "muted small";
      out.textContent = t("onb.relock.follow");
      try {
        const salt = newPrfSalt();
        const r = await loginInVault(__SERVER_ORIGIN__, salt, confirmReplace);
        await saveDevice(r.link);
        octx.onPaired(r.link);
        withVault(r.registration, salt);
      } catch (e) {
        btn.disabled = false;
        if (e instanceof PrfUnsupportedError) return prfUnsupported();
        out.className = e instanceof LoginCancelledError ? "muted small" : "bad small";
        // 서버가 준 오류 문장이면 번역하지 않고 그대로 보인다(account.ts post)
        out.textContent = errorText(e);
      }
    });
    frame(
      "account",
      t("onb.step.account.demo.name"),
      h("p", {}, t("onb.relock.body")),
      btn,
      ask,
      out,
      h("details", { class: "other" }, h("summary", {}, t("onb.relock.other")), h("p", { class: "muted small" }, t("onb.relock.otherNote")), h("button", { class: "secondary", onclick: stepPasskey }, t("onb.relock.otherBtn"))),
    );
  };

  // 2''. 이 기기 전용 패스키(연결 코드로 계정에 붙은 경우 등)
  const stepPasskey = () => {
    const out = h("div", {});
    const btn = h("button", {}, t("onb.passkey.create"));
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      out.replaceChildren(h("p", { class: "muted" }, t("onb.passkey.follow")));
      try {
        const salt = newPrfSalt();
        withVault(await registerPasskey(passkeyLabel(), salt), salt);
      } catch (e) {
        btn.disabled = false;
        if (e instanceof PrfUnsupportedError) return prfUnsupported();
        out.replaceChildren(h("p", { class: "bad" }, errorText(e)));
      }
    });
    frame(
      "account",
      t("onb.passkey.create"),
      h("p", {}, t("onb.passkey.body")),
      h("p", { class: "muted" }, t("onb.passkey.syncNote")),
      btn,
      out,
    );
  };

  // 3. 금고 만들기: 거래소 키 없이, 1회 한도 추천값으로 봉인해 저장한다
  const stepVault = () => {
    const policy = recommendedPolicy();
    const out = h("div", {});
    const btn = h("button", { id: "create-vault" }, t("onb.step.vault.name"));
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      out.replaceChildren(h("p", { class: "muted" }, t("onb.saving")));
      try {
        const payload: VaultPayload = { address_book: [], policy };
        const record = await sealVault(payload, reg!.prfOutput, { user_id: newUserId(), credential_id: reg!.credentialId, prf_salt: prfSalt!, meta: newMeta(reg!, "none", "") });
        // 이전 금고의 레코드·실행 키가 남지 않게 비우고 저장한다. 새 가입은 기존 금고가 있으면 거부한다(재등록만 바꾼다, Phoenix 위임 키 보호)
        await saveNewKeylessVault(record, undefined, { replace: mode === "reregister" });
        reg = undefined;
        stepPush(await requestPersist());
      } catch (e) {
        btn.disabled = false;
        out.replaceChildren(h("p", { class: "bad" }, t("onb.saveFailed", { error: errorText(e) })));
      }
    });
    frame(
      "vault",
      t("onb.step.vault.name"),
      h("p", {}, t("onb.vault.body")),
      h("h3", {}, t("onb.stored.recommendedLimits")),
      policySummary(policy),
      h("p", { class: "muted small" }, t("onb.vault.limitsNote")),
      h("p", { class: "small" }, t("onb.vault.noKeys")),
      btn,
      out,
    );
  };

  // 4. 알림
  const stepPush = (persisted: boolean | null) =>
    frame(
      "push",
      t("onb.push.title"),
      h("p", { class: "ok" }, t("onb.push.created")),
      persisted === false ? h("p", { class: "muted small" }, t("onb.persistNote")) : "",
      pushBox(octx.api),
      h("button", { id: "signup-finish", onclick: finish }, t("onb.next")),
    );

  // 끝: 무엇이 어디에 있는지 보여 주고 홈으로
  const finish = () =>
    mount(
      root,
      h("header", { class: "top" }, h("h1", {}, title()), h("span", { class: "badge" }, t("onb.badge.done"))),
      stepper(defs, defs.length + 1),
      h("section", { class: "card" },
        h("h2", {}, t("onb.done.title")),
        h("p", { class: "small" }, h("strong", {}, t("onb.done.nextStrong")), t("onb.done.next")),
        h("button", { onclick: () => (location.hash = "#/connect-ai") }, t("onb.done.howTo")),
        h("button", { class: "secondary", id: "signup-home", onclick: done }, t("common.goHome"))),
      storedSummary(true, "mexc"),
    );

  stepHome();
}

/** 한도 요약(1회 한도·허용 심볼) */
function policySummary(p: VaultPolicy): HTMLElement {
  return h("dl", { class: "kv", id: "recommended-policy" },
    ...Object.entries(p.limits).flatMap(([asset, max]) => [h("dt", {}, t("onb.policy.perTx", { asset })), h("dd", {}, `${max} ${asset}`)]),
    h("dt", {}, t("onb.policy.symbols")), h("dd", {}, p.symbols.map((s) => s.symbol).join(", ") || t("onb.policy.none")));
}

interface DemoDraft {
  reg?: Registration;
  prfSalt?: Uint8Array<ArrayBuffer>;
  addressBook: AddressBookEntry[];
  accessKey?: string;
  secretKey?: string;
  policy?: VaultPolicy;
}

/**
 * 데모 모드(서버 없음) 등록: 이 기기 안에서만 서명 흐름을 보여 준다. 가상 업비트는 연습용 키·더미 지갑을 자동으로 넣는다.
 * MEXC는 화면 연습용으로 키를 직접 넣는다(데모 요청에만 서명하고 어디에도 보내지 않는다).
 */
function startDemoOnboarding(root: HTMLElement, done: () => void, mode: "new" | "reregister", venue: VaultExchange): void {
  const d: DemoDraft = { addressBook: [] };
  // 업비트는 가상(모의)만 있다(실제 업비트 어댑터 없음): 언제나 테스트 키를 쓴다
  const mock = venue === "upbit";
  const defs = stepDefs(false, mock, venue);
  const U = venueName("upbit");

  const frame = (id: StepId, heading: string, ...body: (Node | string | false)[]) => {
    const step = stepNo(defs, id);
    return mount(
      root,
      h("header", { class: "top" },
        h("h1", {}, mode === "new" ? t("onb.demo.title") : t("onb.reregister.title")),
        h("span", {}, h("span", { class: "badge" }, venueName(venue)), " ", stepBadge(step, defs.length))),
      stepper(defs, step),
      h("section", { class: "card" }, h("h2", {}, heading), ...body),
      h("button", { class: "link", onclick: () => { if (confirm(t("onb.demo.quitConfirm"))) done(); } }, t("onb.quit")),
    );
  };

  // 1. 홈 화면
  const step1 = () => frame("home", t("onb.home.title"), ...homeBody(step2));

  // 2. 패스키
  const step2 = () => {
    const out = h("div", {});
    const btn = h("button", {}, t("onb.passkey.create"));
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      out.replaceChildren(h("p", { class: "muted" }, t("onb.passkey.follow")));
      try {
        d.prfSalt = newPrfSalt();
        d.reg = await registerPasskey(passkeyLabel(), d.prfSalt);
        step3();
      } catch (e) {
        btn.disabled = false;
        if (e instanceof PrfUnsupportedError) return frame("account", t("onb.prf.titleDemo"), ...prfUnsupportedBody(done));
        out.replaceChildren(h("p", { class: "bad" }, errorText(e)));
      }
    });
    frame(
      "account",
      t("onb.passkey.create"),
      h("p", {}, t("onb.passkey.bodyDemo")),
      h("p", { class: "muted" }, t("onb.passkey.syncNote")),
      btn,
      out,
    );
  };

  // 3. 주소록
  const step3 = () => (venue === "upbit" ? step3Upbit() : step3Mexc());

  // 3(업비트). 거래소당 출금 지갑 1개. 가상 업비트라 데모 요청과 같은 더미 지갑을 바로 넣는다.
  const step3Upbit = () => {
    if (d.addressBook.length === 0) {
      const test = parseUpbitWallet({ label: DEMO_DEFAULT.to_label, netWork: DEMO_DEFAULT.netWork, address: DEMO_DEFAULT.address, memo: "" });
      if (test.ok) d.addressBook.push(test.entry);
    }
    const box = h("div", {});
    const next = h("button", { onclick: step4 }, t("onb.next"));
    const redraw = () => {
      next.disabled = d.addressBook.length !== 1;
      const e = d.addressBook[0];
      if (e) {
        box.replaceChildren(
          h("div", { class: "card" },
            h("strong", {}, e.label), " ", h("span", { class: "badge" }, t("onb.addr.network", { net: e.netWork })),
            h("div", { class: "mono" }, e.address),
            e.secondary_address && h("div", { class: "small" }, t("onb.addr.memoTag"), h("span", { class: "mono" }, e.secondary_address)),
            h("button", { class: "link", onclick: () => { d.addressBook = []; redraw(); } }, t("onb.addr.replace"))),
          h("p", { class: "muted small" }, t("onb.addr.upbitOne", { venue: U })),
        );
        return;
      }
      const label = h("input", { placeholder: t("onb.addr.labelPlaceholder"), maxlength: "64" });
      const net = h("input", { value: "ETH", maxlength: "32", autocapitalize: "characters", list: "upbit-networks" });
      const networks = h("datalist", { id: "upbit-networks" }, ...UPBIT_NET_TYPES.map((n) => h("option", { value: n })));
      const addr = h("input", { placeholder: "0x…", maxlength: "128", autocomplete: "off", autocapitalize: "off", spellcheck: "false" });
      const memo = h("input", { placeholder: t("onb.addr.memoPlaceholder"), maxlength: "128", autocomplete: "off", autocapitalize: "off", spellcheck: "false" });
      const err = h("p", { class: "bad" });
      const add = () => {
        const r = parseUpbitWallet({ label: label.value, netWork: net.value, address: addr.value, memo: memo.value });
        if (!r.ok) return void (err.textContent = r.error);
        d.addressBook = [r.entry];
        redraw();
      };
      box.replaceChildren(
        h("label", {}, t("onb.addr.label")), label,
        h("label", {}, t("onb.addr.upbitNetwork", { venue: U })), net, networks,
        h("p", { class: "muted small" }, t("onb.addr.upbitNetworkNote", { venue: U })),
        h("label", {}, t("onb.addr.address")), addr,
        h("label", {}, t("onb.addr.memoLabel")), memo,
        err,
        h("button", { class: "secondary", onclick: add }, t("onb.addr.registerWallet")),
      );
    };
    frame(
      "address",
      t("onb.step.address.name"),
      h("p", {}, t("onb.addr.body")),
      h("p", { class: "muted small" }, t("onb.addr.upbitTest", { venue: U })),
      box,
      next,
    );
    redraw();
  };

  const step3Mexc = () => {
    const list = h("div", {});
    const editor = addressEditor(d.addressBook, () => {
      list.replaceChildren(...d.addressBook.map((e, i) => addressRow(e, () => { d.addressBook.splice(i, 1); editor.redraw(); })));
      next.disabled = d.addressBook.length === 0;
    }, { label: DEMO_DEFAULT.to_label, address: DEMO_DEFAULT.address });
    const next = h("button", { onclick: step4 }, t("onb.next"));
    frame(
      "address",
      t("onb.step.address.name"),
      h("p", {}, t("onb.addr.body")),
      h("p", { class: "badge" }, t("onb.addr.demoBadge")),
      list,
      ...editor.fields,
      next,
    );
    editor.redraw();
  };

  // 4(업비트). 가상 업비트 테스트 키: 이 폰에서 만든다(시크릿은 HMAC-SHA512 추출 불가 키로만 남는다). 직접 입력 칸은 두지 않는다.
  const step4Upbit = () => {
    const use = h("button", { id: "mock-key" }, t("onb.key.useTest", { venue: U }));
    use.addEventListener("click", () => {
      const k = newMockKey();
      d.accessKey = k.accessKey;
      d.secretKey = k.secret;
      step5();
    });
    frame(
      "key",
      t("onb.step.key.upbit.name", { venue: U }),
      h("p", {}, t("onb.key.upbitBody")),
      h("p", { class: "muted small" }, t("onb.key.demoNote")),
      h("p", { class: "muted small" }, tradeKeyAsCombined()),
      use,
    );
  };

  // 4. MEXC 실행 키(데모: 데모 요청에만 서명하고 어디에도 보내지 않는다)
  const step4 = () => {
    if (venue === "upbit") return step4Upbit();
    const ak = h("input", { autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "128" });
    const sk = h("input", { type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "256" });
    const err = h("p", { class: "bad" });
    const notice = h("p", { class: "warn small", hidden: true, id: "combined-notice" }, combinedKeyNotice());
    const both = h("input", { type: "checkbox", id: "key-has-withdraw" });
    both.addEventListener("change", () => (notice.hidden = !both.checked));
    const nextBtn = h("button", {
      onclick: () => {
        const a = ak.value.trim(), s = sk.value.trim();
        if (!a || !s) return void (err.textContent = t("onb.key.bothRequired"));
        d.accessKey = a;
        d.secretKey = s;
        sk.value = "";
        step5();
      },
    }, t("onb.next"));
    frame(
      "key",
      t("onb.step.key.mexc.name"),
      h("p", { class: "muted" }, t("onb.key.mexcBody")),
      h("p", { class: "muted small" }, tradeKeyAsCombined()),
      h("label", {}, "Access Key"), ak,
      h("label", {}, "Secret Key"), sk,
      h("label", { class: "check" }, both, t("onb.key.hasWithdraw")),
      notice,
      err,
      nextBtn,
    );
  };

  // 5. 정책
  const step5 = () => {
    const form = policyForm({ limits: mock ? FORM_CHOICES[venue].mockLimits : {}, symbols: (s) => mock || s.symbol === "ELUSDT" }, venue);
    const err = h("p", { class: "bad" });
    frame(
      "policy",
      t("onb.limits.title"),
      h("p", {}, t("onb.limits.body")),
      limitsDiagram(null, venue),
      venue === "upbit"
        ? h("p", { class: "muted small" }, t("onb.limits.emptyUpbit"))
        : h("p", { class: "muted small" }, t("onb.limits.emptyMexc")),
      mock && h("p", { class: "muted small" }, t("onb.limits.mockDefaults")),
      ...form.fields,
      err,
      h("button", {
        onclick: () => {
          const policy = form.read();
          if (typeof policy === "string") return void (err.textContent = policy);
          d.policy = policy;
          void step6();
        },
      }, t("onb.next")),
    );
  };

  // 6. 저장
  const step6 = async () => {
    const out = h("div", {}, h("p", { class: "muted" }, t("onb.saving")));
    frame("save", t("onb.step.save.name"), out);
    try {
      // #2: 시크릿은 여기서 추출 불가 키로 바꾸고 바로 버린다. payload에는 키 id만 봉인한다.
      const sk = await newSigningKey(d.secretKey!, new Date(), venue);
      d.secretKey = undefined;
      // 거래에 쓰는 키는 "합친 키"로 저장한다(#45, 관리자 결정 2026-12-04)
      const payload: VaultPayload = { exchange: venue, access_key: d.accessKey!, signing_key_id: sk.id, address_book: d.addressBook, policy: d.policy! };
      const record = await sealVault(payload, d.reg!.prfOutput, { user_id: newUserId(), credential_id: d.reg!.credentialId, prf_salt: d.prfSalt!, meta: newMeta(d.reg!, venue, hint(d.accessKey!)) });
      await saveNewVault(record, sk);
      d.reg = undefined;
      const persisted = await requestPersist();
      out.replaceChildren(
        h("p", { class: "ok" }, t("onb.saved")),
        h("p", { class: "muted small" }, tradeKeyAsCombined()),
        h("p", { class: "small next-hint" }, nextStageHint(["combined"]) ?? ""),
        persisted === false
          ? h("p", { class: "muted small" }, t("onb.persistNote"))
          : "",
        h("button", { onclick: done }, t("onb.finish")),
      );
      root.querySelector("ol.stepper")?.replaceWith(stepper(defs, defs.length + 1));
      root.querySelector("section.card")?.after(storedSummary(false, venue));
      root.querySelector(":scope > button.link")?.remove();
    } catch (e) {
      out.replaceChildren(h("p", { class: "bad" }, t("onb.saveFailed", { error: errorText(e) })), h("button", { class: "secondary", onclick: done }, t("onb.restart")));
    }
  };

  step1();
}

/** 주소록 한 줄(라벨·네트워크·주소, 삭제 버튼) */
export function addressRow(e: AddressBookEntry, onRemove: () => void): HTMLElement {
  return h("div", { class: "card" },
    h("strong", {}, e.label), " ", h("span", { class: "badge" }, e.netWork),
    h("div", { class: "mono" }, e.address),
    h("button", { class: "link", onclick: onRemove }, t("onb.addr.delete")));
}

/**
 * MEXC형 출금 주소 입력칸(데모 등록과 설정의 주소록 화면이 같이 쓴다, #128). 넣은 값은 list 배열에 바로 더한다.
 * 라벨·네트워크·주소를 모두 받고, EVM 주소 모양과 라벨 중복을 확인한다. 실제 지갑 대신 무작위 테스트 주소를 넣는 버튼은 두지 않는다
 * (가상거래소가 없어 테스트 주소로 할 일이 없다).
 */
export function addressEditor(list: AddressBookEntry[], changed: () => void, initial: { label?: string; address?: string } = {}): { fields: HTMLElement[]; redraw: () => void } {
  const label = h("input", { placeholder: t("onb.addr.labelPlaceholder"), maxlength: "64", value: initial.label });
  const net = h("input", { value: "ETH", maxlength: "32", autocapitalize: "characters", list: "networks" });
  const networks = h("datalist", { id: "networks" }, ...["ETH", "BTC", "TRX", "BSC", "SOL"].map((n) => h("option", { value: n })));
  const addr = h("input", { placeholder: "0x…", maxlength: "128", autocomplete: "off", autocapitalize: "off", spellcheck: "false", value: initial.address });
  const err = h("p", { class: "bad" });
  const add = () => {
    err.textContent = "";
    const entry = { label: label.value.trim(), netWork: net.value.trim().toUpperCase(), address: addr.value.trim() };
    const parsed = AddressBookEntry.safeParse(entry);
    if (!parsed.success) return void (err.textContent = t("onb.addr.errAll"));
    if (/^0x/i.test(entry.address) && !/^0x[0-9a-fA-F]{40}$/.test(entry.address)) return void (err.textContent = t("onb.addr.errEvm"));
    if (list.some((e) => e.label === entry.label)) return void (err.textContent = t("onb.addr.errDupLabel"));
    list.push(parsed.data);
    label.value = addr.value = "";
    changed();
  };
  return {
    fields: [
      h("label", {}, t("onb.addr.label")), label,
      h("label", {}, t("onb.addr.mexcNetwork")), net, networks,
      h("label", {}, t("onb.addr.address")), addr,
      err,
      h("button", { class: "secondary", id: "address-add", onclick: add }, t("onb.addr.add")),
    ],
    redraw: changed,
  };
}

/** 새 승인 요청 알림 켜기(권한 요청은 버튼 탭 안에서) */
function pushBox(api: VaultApi): HTMLElement {
  const out = h("p", { class: "small" });
  const btn = h("button", { class: "secondary", id: "signup-push" }, t("onb.push.btn"));
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      const r = await enablePush(api);
      out.className = r === "subscribed" ? "ok small" : "warn small";
      // 결과 문장은 push.ts(다른 화면 묶음)의 표를 그대로 쓴다
      out.textContent = pushSetupText[r];
      if (r !== "subscribed") btn.disabled = false;
    } catch (e) {
      btn.disabled = false;
      out.className = "bad small";
      out.textContent = errorText(e);
    }
  });
  return h("div", {}, h("p", { class: "muted small" }, t("onb.push.note")), btn, out);
}

export { hint };
