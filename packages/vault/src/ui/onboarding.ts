import { AddressBookEntry, type VaultPolicy } from "@elysia-aid/shared";
import { h, mount, errorText } from "../dom.js";
import { b64u, randomBytes } from "../b64.js";
import { newPrfSalt, sealVault, type VaultPayload } from "../envelope.js";
import { COMBINED_KEY_NOTICE, nextStageHint, TRADE_KEY_AS_COMBINED } from "../key-guide.js";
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

const HOME_STEP: StepDef = { id: "home", name: "홈 화면 앱", does: "금고를 홈 화면에 추가한 아이콘으로 엽니다.", why: "브라우저 탭에 둔 금고는 지워지거나, iPhone에서는 홈 화면 아이콘에서 보이지 않을 수 있습니다.", places: [] };

/**
 * 서버 모드(server=true)는 가입 단계(#128): 홈 화면 → 계정 + 금고 패스키 → 금고 만들기 → 알림. mock·venue는 보지 않는다.
 * 데모(server=false)는 거래소 키 금고 등록 단계. mock: 연습용 키를 이 폰에서 만드는지(가상 업비트).
 * upbitName: 업비트 계열 표시 이름. 미리보기는 서버 정보를 읽기 전에 그리므로 직접 넘긴다
 */
export const stepDefs = (server: boolean, mock: boolean, venue: VaultExchange, upbitName = venueName("upbit")): StepDef[] =>
  server
    ? [
        HOME_STEP,
        {
          id: "account",
          name: "계정 + 금고 패스키",
          does: "초대 코드로 계정을 만들고, 지문·얼굴 인증 패스키를 만듭니다.",
          why: "AI 요청을 이 폰으로 받고, 승인할 때마다 지문으로 확인하기 위해서입니다.",
          places: [["cloud", "계정"], ["phone", "금고 열쇠"]],
        },
        {
          id: "vault",
          name: "금고 만들기",
          does: "거래소 키 없이 금고를 만들고 1회 한도 추천값을 넣습니다.",
          why: "AI 요청을 이 폰에서 확인하고 지문으로 승인하기 위해서입니다. 출금 주소록과 거래소 키는 설정에서 나중에 더합니다.",
          places: [["phone", "금고"]],
        },
        { id: "push", name: "알림", does: "승인 요청 알림을 켭니다.", why: "AI가 승인 요청을 보내면 바로 알 수 있습니다. 알림에는 금액·주소가 없습니다.", places: [["cloud", "알림 구독"]] },
      ]
    : [
        HOME_STEP,
        { id: "account", name: "금고 패스키", does: "지문·얼굴로 금고를 잠급니다.", why: "승인할 때마다 지문으로 확인해야 키가 풀리게 하기 위해서입니다.", places: [["phone", "금고 열쇠"]] },
        {
          id: "address",
          name: "출금 주소록",
          does: venue === "upbit" ? "출금을 받을 본인 지갑 1개를 등록합니다(거래소당 1개)." : "출금을 받을 본인 지갑 주소를 등록합니다.",
          why: "AI는 주소 대신 라벨로만 출금을 요청할 수 있습니다.",
          places: [["phone", "원본"]],
        },
        venue === "upbit"
          ? { id: "key", name: `거래 키 (${upbitName})`, does: `${upbitName}용 연습 거래 키를 이 폰에서 자동으로 만듭니다. 거래소에서 발급할 필요가 없습니다.`, why: "실제 키 없이 \"요청 → 폰에서 확인 → 지문 승인\" 흐름을 그대로 써 보기 위해서입니다.", places: [["phone", "연습용 거래 키"]] }
          : mock
          ? { id: "key", name: "거래 키 (모의)", does: "모의 거래소용 연습 거래 키를 이 폰에서 만듭니다.", why: "실제 MEXC 키 없이 승인 흐름을 그대로 써 보기 위해서입니다.", places: [["phone", "연습용 거래 키"]] }
          : { id: "key", name: "MEXC 거래 키", does: "주문에 쓸 키를 금고에 넣습니다. 거래 권한만 켠 키를 권장합니다.", why: "승인한 주문에만 이 폰에서 서명하기 위해서입니다. 서버·AI는 이 키를 받지 않습니다.", places: [["phone", "거래 키"]] },
        {
          id: "policy",
          name: "1회 한도",
          does: venue === "upbit" ? "자산별 1회 최대 수량과 거래할 마켓을 정합니다." : "자산별 1회 최대 수량과 거래할 심볼을 정합니다.",
          why: "서버나 AI가 무엇을 보내든, 한도를 넘는 요청에는 서명하지 않습니다.",
          places: [["phone", "한도"]],
        },
        { id: "save", name: "저장", does: "금고를 암호화해 이 폰에 저장합니다.", why: "다음부터는 지문으로만 열 수 있습니다.", places: [["phone", "금고"]] },
      ];

/**
 * 단계 목록: 지난 단계 ✓, 지금 단계는 하는 일·왜·저장 위치를 펼친다.
 * 맨 위 칸 나뉜 진행 막대(li.step-bar)는 눈으로 보는 표시라 화면 읽기에서 숨긴다(단계 정보는 아래 목록이 전한다).
 * 막대를 ol 안에 두는 까닭: 저장 뒤 ol.stepper를 통째로 바꿔 그리므로(startOnboarding) 막대도 함께 바뀌게.
 */
export function stepper(defs: StepDef[], step: number): HTMLElement {
  return h(
    "ol",
    { class: "stepper", "aria-label": "등록 단계" },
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
              h("p", {}, h("strong", {}, "하는 일 "), d.does),
              h("p", {}, h("strong", {}, "왜 "), d.why),
              d.places.length > 0 && h("div", { class: "chips" }, ...d.places.map(([p, t]) => chip(p, t))),
            ),
        ),
      );
    }),
  );
}

/** 마지막: 어디에 무엇이 저장됐나. 서버 모드는 거래소 키 없는 금고(#128) */
export function storedSummary(server: boolean, venue: VaultExchange, upbitName = venueName("upbit")): HTMLElement {
  const col = (place: Place, title: string, items: string[]) =>
    h("div", { class: `where ${place}` }, h("div", { class: "where-title" }, chip(place, title)), h("ul", {}, ...items.map((t) => h("li", {}, t))));
  return h(
    "section",
    { class: "card stored" },
    h("h2", {}, "어디에 무엇이 저장됐나"),
    h(
      "div",
      { class: "where-grid" },
      server
        ? col("phone", "이 폰에만", ["금고 (거래소 키 없음)", "1회 한도 (추천값)", "금고 열쇠 (지문·얼굴 인증으로만 열림)"])
        : col("phone", "이 폰에만", [
            venue === "upbit" ? `${upbitName} 연습용 거래 키 (밖으로 꺼낼 수 없음)` : "MEXC 거래 키 (암호화)",
            venue === "upbit" ? "1회 한도·허용 마켓" : "1회 한도·허용 심볼",
            "출금 주소록 원본",
            "금고 열쇠 (지문·얼굴 인증으로만 열림)",
          ]),
      server && col("cloud", "AID 서버", ["계정 (패스키 공개 정보)", "알림 구독", "승인 기록"]),
    ),
    h(
      "p",
      { class: "muted small" },
      server
        ? "서버에는 돈을 움직일 수 있는 키가 없습니다. 출금 주소록과 거래소 키는 설정 → 한도·키 수정에서 필요할 때 더합니다."
        : "데모 모드: 서버 없이 이 폰에서만 동작합니다.",
    ),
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

/** PRF를 지원하지 않는 기기: 금고를 만들 수 없다 */
const prfUnsupportedBody = (done: () => void) => [
  h("p", { class: "bad" }, "이 기기의 패스키가 금고를 잠그는 기능을 지원하지 않아 금고를 만들 수 없습니다."),
  h("p", {}, "되는 환경: Android Chrome(Google 비밀번호 관리자), Mac·Windows Chrome 최신 버전. iPhone은 iOS 18 이상 Safari·홈 화면 앱(확인 중)."),
  h("p", { class: "muted small" }, "기술 정보: 패스키 PRF 확장 미지원. 운영자에게 알릴 때 이 문장을 함께 보내 주세요."),
  h("p", { class: "muted" }, "만든 패스키는 기기 설정의 비밀번호 관리자에서 지워도 됩니다."),
  h("button", { class: "secondary", onclick: done }, "처음으로"),
];

/** 홈 화면 단계 본문 */
const homeBody = (next: () => void) => {
  const ok = isStandalone();
  return [
    ok
      ? h("p", { class: "ok" }, "홈 화면 앱으로 실행 중입니다.")
      : h("div", {}, h("p", {}, "금고는 홈 화면에 추가한 아이콘에서 등록해야 오래 보관되고 알림이 옵니다."), installGuide(deviceKind(), false) || ""),
    h("button", { class: ok ? undefined : "secondary", onclick: next }, ok ? "다음" : "그래도 이 화면에서 계속"),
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
    if (!octx) return mount(root, h("section", { class: "card" }, h("p", { class: "bad" }, "서버 연결 정보가 없어 금고를 만들 수 없습니다."), h("button", { class: "secondary", onclick: done }, "처음으로")));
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

  const frame = (id: StepId, title: string, ...body: (Node | string | false)[]) => {
    const step = stepNo(defs, id);
    return mount(
      root,
      h("header", { class: "top" }, h("h1", {}, mode === "new" ? "가입" : "금고 재등록"), h("span", { class: "badge" }, `${step}/${defs.length}`)),
      stepper(defs, step),
      h("section", { class: "card" }, h("h2", {}, title), ...body),
      // 금고를 만든 뒤(알림 단계)에는 그만둬도 금고가 남으므로 "나중에 하기"로 끝낸다
      id === "push"
        ? h("button", { class: "link", onclick: done }, "나중에 하기 (홈으로)")
        : h("button", { class: "link", onclick: () => { if (confirm("가입을 그만둘까요? 금고는 아직 만들지 않았습니다.")) done(); } }, "그만두기"),
    );
  };

  const prfUnsupported = () => frame("account", "이 기기에서는 금고를 만들 수 없습니다", ...prfUnsupportedBody(done));

  const withVault = (r: Registration | null, salt: Uint8Array<ArrayBuffer> | null) => {
    if (!r || !salt) throw new Error("금고 패스키를 받지 못했습니다.");
    reg = r;
    prfSalt = salt;
    stepVault();
  };

  // 1. 홈 화면
  const stepHome = () => frame("home", "홈 화면에서 실행", ...homeBody(stepAccount));

  // 2. 계정 + 금고 패스키. 계정 패스키 하나로 서버 인증과 금고 PRF를 같이 받는다.
  const stepAccount = () => {
    if (octx.hasDevice()) return stepRelock();
    frame(
      "account",
      "계정 + 금고 패스키",
      h("p", { class: "muted small" }, "패스키는 하나만 만듭니다. 금고를 푸는 열쇠는 이 폰 안에서만 계산되고 서버로 가지 않습니다."),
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
    const btn = h("button", { id: "relock" }, "계정 패스키로 금고 잠그기");
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      out.className = "muted small";
      out.textContent = "기기의 지문·얼굴 인증 화면을 따라 주세요.";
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
        out.textContent = errorText(e);
      }
    });
    frame(
      "account",
      "금고 패스키",
      h("p", {}, "이 기기는 이미 AID 계정에 연결돼 있습니다. 계정 패스키로 한 번 인증하면 새 금고를 잠급니다."),
      btn,
      ask,
      out,
      h("details", { class: "other" }, h("summary", {}, "다른 방법: 이 기기 전용 패스키 만들기"), h("p", { class: "muted small" }, "계정 패스키가 이 폰에 없을 때(PC에서 만든 경우) 쓰세요."), h("button", { class: "secondary", onclick: stepPasskey }, "전용 패스키로 진행")),
    );
  };

  // 2''. 이 기기 전용 패스키(연결 코드로 계정에 붙은 경우 등)
  const stepPasskey = () => {
    const out = h("div", {});
    const btn = h("button", {}, "패스키 만들기");
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      out.replaceChildren(h("p", { class: "muted" }, "기기의 생체 인증 화면을 따라 주세요."));
      try {
        const salt = newPrfSalt();
        withVault(await registerPasskey(`AID 금고 ${new Date().toISOString().slice(0, 10)}`, salt), salt);
      } catch (e) {
        btn.disabled = false;
        if (e instanceof PrfUnsupportedError) return prfUnsupported();
        out.replaceChildren(h("p", { class: "bad" }, errorText(e)));
      }
    });
    frame(
      "account",
      "패스키 만들기",
      h("p", {}, "이 기기의 지문·얼굴 인증으로 금고를 잠급니다."),
      h("p", { class: "muted" }, "패스키가 Google·iCloud 비밀번호 관리자에 저장돼도 금고 암호문은 이 기기에만 있습니다."),
      btn,
      out,
    );
  };

  // 3. 금고 만들기: 거래소 키 없이, 1회 한도 추천값으로 봉인해 저장한다
  const stepVault = () => {
    const policy = recommendedPolicy();
    const out = h("div", {});
    const btn = h("button", { id: "create-vault" }, "금고 만들기");
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      out.replaceChildren(h("p", { class: "muted" }, "암호화해 저장하는 중…"));
      try {
        const payload: VaultPayload = { address_book: [], policy };
        const record = await sealVault(payload, reg!.prfOutput, { user_id: newUserId(), credential_id: reg!.credentialId, prf_salt: prfSalt!, meta: newMeta(reg!, "none", "") });
        // 이전 금고의 레코드·실행 키가 남지 않게 비우고 저장한다. 새 가입은 기존 금고가 있으면 거부한다(재등록만 바꾼다, Phoenix 위임 키 보호)
        await saveNewKeylessVault(record, undefined, { replace: mode === "reregister" });
        reg = undefined;
        stepPush(await requestPersist());
      } catch (e) {
        btn.disabled = false;
        out.replaceChildren(h("p", { class: "bad" }, `저장 실패: ${errorText(e)}`));
      }
    });
    frame(
      "vault",
      "금고 만들기",
      h("p", {}, "이 기기에 금고를 만듭니다. 방금 만든 패스키(지문·얼굴 인증)로만 열립니다."),
      h("h3", {}, "1회 한도 (추천값)"),
      policySummary(policy),
      h("p", { class: "muted small" }, "금고는 이 한도를 넘는 요청에 서명하지 않습니다. 설정 → 한도·키 수정에서 언제든 바꿉니다."),
      h("p", { class: "small" }, "출금 주소록과 거래소 키는 지금 넣지 않습니다. 필요할 때 설정에서 더합니다. 거래소 키가 없는 동안 이 금고는 거래소 출금·주문에 서명하지 않습니다."),
      btn,
      out,
    );
  };

  // 4. 알림
  const stepPush = (persisted: boolean | null) =>
    frame(
      "push",
      "알림 켜기",
      h("p", { class: "ok" }, "금고를 만들었습니다."),
      persisted === false ? h("p", { class: "muted small" }, "참고: 이 브라우저는 저장 공간이 부족하면 금고를 지울 수 있습니다. 지워지면 \"재등록\"으로 다시 만들면 됩니다.") : "",
      pushBox(octx.api),
      h("button", { id: "signup-finish", onclick: finish }, "다음"),
    );

  // 끝: 무엇이 어디에 있는지 보여 주고 홈으로
  const finish = () =>
    mount(
      root,
      h("header", { class: "top" }, h("h1", {}, mode === "new" ? "가입" : "금고 재등록"), h("span", { class: "badge" }, "완료")),
      stepper(defs, defs.length + 1),
      h("section", { class: "card" },
        h("h2", {}, "가입을 마쳤습니다"),
        h("p", { class: "small" }, h("strong", {}, "다음: AI 앱 연결."), " Claude 같은 AI 앱에 플러그인(elysia AID)을 추가해야 AI가 요청을 보낼 수 있습니다. PC에서 합니다."),
        h("button", { onclick: () => (location.hash = "#/connect-ai") }, "AI 연결 방법 보기"),
        h("button", { class: "secondary", id: "signup-home", onclick: done }, "홈으로")),
      storedSummary(true, "mexc"),
    );

  stepHome();
}

/** 한도 요약(1회 한도·허용 심볼) */
function policySummary(p: VaultPolicy): HTMLElement {
  return h("dl", { class: "kv", id: "recommended-policy" },
    ...Object.entries(p.limits).flatMap(([asset, max]) => [h("dt", {}, `${asset} 1회 최대`), h("dd", {}, `${max} ${asset}`)]),
    h("dt", {}, "거래 허용 심볼"), h("dd", {}, p.symbols.map((s) => s.symbol).join(", ") || "없음"));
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

  const frame = (id: StepId, title: string, ...body: (Node | string | false)[]) => {
    const step = stepNo(defs, id);
    return mount(
      root,
      h("header", { class: "top" },
        h("h1", {}, mode === "new" ? "금고 등록" : "금고 재등록"),
        h("span", {}, h("span", { class: "badge" }, venueName(venue)), " ", h("span", { class: "badge" }, `${step}/${defs.length}`))),
      stepper(defs, step),
      h("section", { class: "card" }, h("h2", {}, title), ...body),
      h("button", { class: "link", onclick: () => { if (confirm("등록을 그만둘까요? 입력한 내용은 저장되지 않습니다.")) done(); } }, "그만두기"),
    );
  };

  // 1. 홈 화면
  const step1 = () => frame("home", "홈 화면에서 실행", ...homeBody(step2));

  // 2. 패스키
  const step2 = () => {
    const out = h("div", {});
    const btn = h("button", {}, "패스키 만들기");
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      out.replaceChildren(h("p", { class: "muted" }, "기기의 생체 인증 화면을 따라 주세요."));
      try {
        d.prfSalt = newPrfSalt();
        d.reg = await registerPasskey(`AID 금고 ${new Date().toISOString().slice(0, 10)}`, d.prfSalt);
        step3();
      } catch (e) {
        btn.disabled = false;
        if (e instanceof PrfUnsupportedError) return frame("account", "이 기기에서는 등록할 수 없습니다", ...prfUnsupportedBody(done));
        out.replaceChildren(h("p", { class: "bad" }, errorText(e)));
      }
    });
    frame(
      "account",
      "패스키 만들기",
      h("p", {}, "이 기기의 지문·얼굴 인증으로 금고를 잠급니다. 거래소 키는 이 패스키로만 풀 수 있습니다."),
      h("p", { class: "muted" }, "패스키가 Google·iCloud 비밀번호 관리자에 저장돼도 금고 암호문은 이 기기에만 있습니다."),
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
    const next = h("button", { onclick: step4 }, "다음");
    const redraw = () => {
      next.disabled = d.addressBook.length !== 1;
      const e = d.addressBook[0];
      if (e) {
        box.replaceChildren(
          h("div", { class: "card" },
            h("strong", {}, e.label), " ", h("span", { class: "badge" }, `${e.netWork} 네트워크`),
            h("div", { class: "mono" }, e.address),
            e.secondary_address && h("div", { class: "small" }, "메모·태그 ", h("span", { class: "mono" }, e.secondary_address)),
            h("button", { class: "link", onclick: () => { d.addressBook = []; redraw(); } }, "삭제하고 다른 지갑 입력")),
          h("p", { class: "muted small" }, `${U}는 거래소당 출금 지갑 1개만 등록합니다. 둘 이상이면 금고가 ${U} 출금에 서명하지 않습니다.`),
        );
        return;
      }
      const label = h("input", { placeholder: "예: 내 메타마스크", maxlength: "64" });
      const net = h("input", { value: "ETH", maxlength: "32", autocapitalize: "characters", list: "upbit-networks" });
      const networks = h("datalist", { id: "upbit-networks" }, ...UPBIT_NET_TYPES.map((n) => h("option", { value: n })));
      const addr = h("input", { placeholder: "0x…", maxlength: "128", autocomplete: "off", autocapitalize: "off", spellcheck: "false" });
      const memo = h("input", { placeholder: "없으면 비워 두세요", maxlength: "128", autocomplete: "off", autocapitalize: "off", spellcheck: "false" });
      const err = h("p", { class: "bad" });
      const add = () => {
        const r = parseUpbitWallet({ label: label.value, netWork: net.value, address: addr.value, memo: memo.value });
        if (!r.ok) return void (err.textContent = r.error);
        d.addressBook = [r.entry];
        redraw();
      };
      box.replaceChildren(
        h("label", {}, "라벨"), label,
        h("label", {}, `네트워크 (${U} net_type)`), net, networks,
        h("p", { class: "muted small" }, `${U} 출금 화면의 네트워크 코드와 같아야 합니다(예: ETH, BTC, TRX).`),
        h("label", {}, "주소"), addr,
        h("label", {}, "메모·태그 (XRP 등 필요한 경우만)"), memo,
        err,
        h("button", { class: "secondary", onclick: add }, "지갑 등록"),
      );
    };
    frame(
      "address",
      "출금 주소록",
      h("p", {}, "출금은 여기 등록한 본인 지갑으로만 할 수 있습니다. AI는 라벨로만 요청합니다."),
      h("p", { class: "muted small" }, `${U}라 실제 지갑이 필요 없습니다. 테스트 지갑 주소를 넣어 두었습니다.`),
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
    const next = h("button", { onclick: step4 }, "다음");
    frame(
      "address",
      "출금 주소록",
      h("p", {}, "출금은 여기 등록한 본인 지갑으로만 할 수 있습니다. AI는 라벨로만 요청합니다."),
      h("p", { class: "badge" }, "데모 모드: 더미 주소가 채워져 있습니다. 그대로 추가하세요."),
      list,
      ...editor.fields,
      next,
    );
    editor.redraw();
  };

  // 4(업비트). 가상 업비트 테스트 키: 이 폰에서 만든다(시크릿은 HMAC-SHA512 추출 불가 키로만 남는다). 직접 입력 칸은 두지 않는다.
  const step4Upbit = () => {
    const use = h("button", { id: "mock-key" }, `${U} 테스트 거래 키 사용`);
    use.addEventListener("click", () => {
      const k = newMockKey();
      d.accessKey = k.accessKey;
      d.secretKey = k.secret;
      step5();
    });
    frame(
      "key",
      `거래 키 (${U})`,
      h("p", {}, "거래소에서 키를 발급할 필요가 없습니다. 버튼을 누르면 이 폰이 연습용 거래 키를 만듭니다."),
      h("p", { class: "muted small" }, "데모 모드: 서버 없이 이 폰에서만 서명을 확인합니다."),
      h("p", { class: "muted small" }, TRADE_KEY_AS_COMBINED),
      use,
    );
  };

  // 4. MEXC 실행 키(데모: 데모 요청에만 서명하고 어디에도 보내지 않는다)
  const step4 = () => {
    if (venue === "upbit") return step4Upbit();
    const ak = h("input", { autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "128" });
    const sk = h("input", { type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "256" });
    const err = h("p", { class: "bad" });
    const notice = h("p", { class: "warn small", hidden: true, id: "combined-notice" }, COMBINED_KEY_NOTICE);
    const both = h("input", { type: "checkbox", id: "key-has-withdraw" });
    both.addEventListener("change", () => (notice.hidden = !both.checked));
    const nextBtn = h("button", {
      onclick: () => {
        const a = ak.value.trim(), s = sk.value.trim();
        if (!a || !s) return void (err.textContent = "두 값을 모두 입력하세요.");
        d.accessKey = a;
        d.secretKey = s;
        sk.value = "";
        step5();
      },
    }, "다음");
    frame(
      "key",
      "MEXC 거래 키",
      h("p", { class: "muted" }, "이 키는 이 기기 금고에만 암호화돼 저장되고 서버·PC·AI로 보내지 않습니다."),
      h("p", { class: "muted small" }, TRADE_KEY_AS_COMBINED),
      h("label", {}, "Access Key"), ak,
      h("label", {}, "Secret Key"), sk,
      h("label", { class: "check" }, both, " 이 키에 출금 권한도 켰습니다(키 하나로 거래·출금)"),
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
      "금고 한도",
      h("p", {}, "서버나 AI가 무엇을 보내든, 금고는 이 한도를 넘는 요청에 서명하지 않습니다. 1회 기준 수량입니다."),
      limitsDiagram(null, venue),
      venue === "upbit"
        ? h("p", { class: "muted small" }, "비운 자산은 요청이 와도 서명하지 않습니다.")
        : h("p", { class: "muted small" }, "매수는 결제 자산(USDT), 매도·출금은 그 자산(EL 등)의 한도가 있어야 합니다. 비운 자산은 요청이 와도 서명하지 않습니다."),
      mock && h("p", { class: "muted small" }, "연습용 기본값을 채워 두었습니다. 그대로 진행해도 됩니다."),
      ...form.fields,
      err,
      h("button", {
        onclick: () => {
          const policy = form.read();
          if (typeof policy === "string") return void (err.textContent = policy);
          d.policy = policy;
          void step6();
        },
      }, "다음"),
    );
  };

  // 6. 저장
  const step6 = async () => {
    const out = h("div", {}, h("p", { class: "muted" }, "암호화해 저장하는 중…"));
    frame("save", "저장", out);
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
        h("p", { class: "ok" }, "금고를 저장했습니다."),
        h("p", { class: "muted small" }, TRADE_KEY_AS_COMBINED),
        h("p", { class: "small next-hint" }, nextStageHint(["combined"]) ?? ""),
        persisted === false
          ? h("p", { class: "muted small" }, "참고: 이 브라우저는 저장 공간이 부족하면 금고를 지울 수 있습니다. 지워지면 \"재등록\"으로 다시 만들면 됩니다.")
          : "",
        h("button", { onclick: done }, "완료"),
      );
      root.querySelector("ol.stepper")?.replaceWith(stepper(defs, defs.length + 1));
      root.querySelector("section.card")?.after(storedSummary(false, venue));
      root.querySelector(":scope > button.link")?.remove();
    } catch (e) {
      out.replaceChildren(h("p", { class: "bad" }, `저장 실패: ${errorText(e)}`), h("button", { class: "secondary", onclick: done }, "처음으로"));
    }
  };

  step1();
}

/** 주소록 한 줄(라벨·네트워크·주소, 삭제 버튼) */
export function addressRow(e: AddressBookEntry, onRemove: () => void): HTMLElement {
  return h("div", { class: "card" },
    h("strong", {}, e.label), " ", h("span", { class: "badge" }, e.netWork),
    h("div", { class: "mono" }, e.address),
    h("button", { class: "link", onclick: onRemove }, "삭제"));
}

/**
 * MEXC형 출금 주소 입력칸(데모 등록과 설정의 주소록 화면이 같이 쓴다, #128). 넣은 값은 list 배열에 바로 더한다.
 * 라벨·네트워크·주소를 모두 받고, EVM 주소 모양과 라벨 중복을 확인한다. 실제 지갑 대신 무작위 테스트 주소를 넣는 버튼은 두지 않는다
 * (가상거래소가 없어 테스트 주소로 할 일이 없다).
 */
export function addressEditor(list: AddressBookEntry[], changed: () => void, initial: { label?: string; address?: string } = {}): { fields: HTMLElement[]; redraw: () => void } {
  const label = h("input", { placeholder: "예: 내 메타마스크", maxlength: "64", value: initial.label });
  const net = h("input", { value: "ETH", maxlength: "32", autocapitalize: "characters", list: "networks" });
  const networks = h("datalist", { id: "networks" }, ...["ETH", "BTC", "TRX", "BSC", "SOL"].map((n) => h("option", { value: n })));
  const addr = h("input", { placeholder: "0x…", maxlength: "128", autocomplete: "off", autocapitalize: "off", spellcheck: "false", value: initial.address });
  const err = h("p", { class: "bad" });
  const add = () => {
    err.textContent = "";
    const entry = { label: label.value.trim(), netWork: net.value.trim().toUpperCase(), address: addr.value.trim() };
    const parsed = AddressBookEntry.safeParse(entry);
    if (!parsed.success) return void (err.textContent = "라벨·네트워크·주소를 모두 입력하세요.");
    if (/^0x/i.test(entry.address) && !/^0x[0-9a-fA-F]{40}$/.test(entry.address)) return void (err.textContent = "EVM 주소는 0x + 16진수 40자리입니다.");
    if (list.some((e) => e.label === entry.label)) return void (err.textContent = "같은 라벨이 이미 있습니다.");
    list.push(parsed.data);
    label.value = addr.value = "";
    changed();
  };
  return {
    fields: [
      h("label", {}, "라벨"), label,
      h("label", {}, "네트워크 (MEXC 표기)"), net, networks,
      h("label", {}, "주소"), addr,
      err,
      h("button", { class: "secondary", id: "address-add", onclick: add }, "주소 추가"),
    ],
    redraw: changed,
  };
}

/** 새 승인 요청 알림 켜기(권한 요청은 버튼 탭 안에서) */
function pushBox(api: VaultApi): HTMLElement {
  const out = h("p", { class: "small" });
  const btn = h("button", { class: "secondary", id: "signup-push" }, "알림 켜기 (권장)");
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      const r = await enablePush(api);
      out.className = r === "subscribed" ? "ok small" : "warn small";
      out.textContent = pushSetupText[r];
      if (r !== "subscribed") btn.disabled = false;
    } catch (e) {
      btn.disabled = false;
      out.className = "bad small";
      out.textContent = errorText(e);
    }
  });
  return h("div", {}, h("p", { class: "muted small" }, "AI가 승인 요청을 보내면 폰에 알림이 옵니다. 알림에는 금액·주소가 들어가지 않습니다."), btn, out);
}

export { hint };
