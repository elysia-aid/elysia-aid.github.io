import { AddressBookEntry, type VaultPolicy } from "@elysia-aid/shared";
import { h, mount, errorText } from "../dom.js";
import { b64u, randomBytes } from "../b64.js";
import { newPrfSalt, sealVault, type KeyCheck, type VaultPayload } from "../envelope.js";
import { probeSignerFor, probeWithSigner } from "../key-probe.js";
import { permissionSummary } from "./key-perms.js";
import { COMBINED_KEY_NOTICE, nextStageHint, STAGE_TITLE, TRADE_KEY_AS_COMBINED } from "../key-guide.js";
import { mexcReadKeyGuide, READ_KEY_REASON } from "./readkey.js";
import { isStandalone, PrfUnsupportedError, registerPasskey, type Registration } from "../passkey.js";
import { requestPersist, saveNewVault } from "../store.js";
import { newSigningKey, type VaultExchange } from "../signing-key.js";
import { FORM_CHOICES, policyForm } from "./policy-form.js";
import { parseUpbitWallet, upbitTestWithdrawAddresses, UPBIT_NET_TYPES } from "../upbit-wallet.js";
import { DEMO_DEFAULT } from "./approvals.js";
import { NoMockAccountError, SERVER_MODE, type VaultApi } from "../api.js";
import { accountCard, confirmUnlessSameStorage } from "./link.js";
import { LoginCancelledError, loginInVault } from "../account.js";
import { saveDevice, type DeviceLink } from "../store.js";
import { enablePush, pushSetupText } from "../push.js";
import { chip, type Place } from "./space.js";
import { canRegister, isMockExchange, venueName } from "../server-env.js";
import { hint, newMockKey, randomEvmAddress } from "../format.js";
import { mockPermissionPicker } from "./mock-perms.js";
import { deviceKind, installGuide, limitsDiagram } from "./guide.js";

/**
 * 온보딩 (design-v1 흐름 1, 단계형 등록 D31 #45). 순서: 홈 화면 → 패스키(PRF 확인) → (서버 모드) 조회 키 → 주소록 → 거래 키 → 정책 → 저장.
 * 조회 키(1단계)만 하고 멈추면 금고는 만들지 않는다(서버 계정 + 조회 키만). 출금 키(3단계)는 금고 수정 → 키 관리에서 더한다.
 * 서버 모드의 2단계는 "계정 + 금고 패스키": 서버 계정 패스키 하나로 계정을 만들거나 로그인하고,
 * 같은 인증에서 금고 PRF를 받는다(사이트 이동·연결 코드 없음).
 * PRF를 가장 먼저 확인해, 지원하지 않는 기기에서는 키를 입력하기 전에 멈춘다.
 * 입력값은 저장 전까지 이 화면의 메모리에만 있다.
 */

/**
 * 온보딩 단계 정의 하나로 진행 목록과 카드가 같이 쓴다.
 * 단계마다 "하는 일"과 "왜"를 한 줄씩, 그리고 그 단계에서 만든 것이 어디에 저장되는지(칩) 보여 준다.
 */
export type StepId = "home" | "account" | "read" | "address" | "key" | "policy" | "save";
interface StepDef {
  id: StepId;
  name: string;
  does: string;
  why: string;
  places: [Place, string][];
}
/** 단계 번호(1부터). 서버 모드에만 조회 키 단계가 있어 번호가 모드마다 다르다 */
export const stepNo = (defs: StepDef[], id: StepId): number => defs.findIndex((d) => d.id === id) + 1;

/**
 * 1단계 연습용 조회 키(#45, 모의 전용). 가상 계정이 이미 있으면(재등록 등) 조회 키만 붙인다.
 * 계정을 새로 만들면 기존 실행 키와 연습 잔고가 사라지므로, 서버가 "가상 계정 없음"이라고 답할 때(NoMockAccountError)만 새로 만든다.
 * 확인 체크(읽기 전용·IP)는 코드가 넣는다. 서버는 이 키의 권한을 직접 탐침해 조회 전용일 때만 받는다(#41).
 * 실제 거래소에서는 이 자동 확인 경로를 쓰지 않는다(사용자가 직접 확인, 절대 규칙 6)
 */
export async function registerPracticeReadKey(api: Pick<VaultApi, "registerMockAccount" | "putReadKey">, rk: { accessKey: string; secret: string }): Promise<void> {
  try {
    await api.registerMockAccount(rk.accessKey, rk.secret, { permissions: ["read"], addKey: true });
  } catch (e) {
    if (!(e instanceof NoMockAccountError)) throw e;
    await api.registerMockAccount(rk.accessKey, rk.secret, { permissions: ["read"] });
  }
  const r = await api.putReadKey({ access_key: rk.accessKey, secret: rk.secret, confirmed_read_only: true, confirmed_ip_bound: true });
  if (!r.ok) throw new Error(READ_KEY_REASON[r.reason]);
}

/**
 * 단계형 등록(설계 v2 D31, #45): 서버 모드는 조회 키(1단계, 잃을 것 없음) → 주소록·거래 키(2단계, 건별 승인) 순서다.
 * 출금 키(3단계)는 필요할 때 설정 → 한도·키 수정 → 키 관리에서 더한다. 서버 onboarding_status의 신뢰 단계와 같은 순서다.
 * upbitName: 업비트 계열 표시 이름. 미리보기는 서버 정보를 읽기 전에 그리므로 직접 넘긴다
 */
export const stepDefs = (server: boolean, mock: boolean, venue: VaultExchange, upbitName = venueName("upbit")): StepDef[] => [
  { id: "home", name: "홈 화면 앱", does: "금고를 홈 화면에 추가한 아이콘으로 엽니다.", why: "브라우저 탭에 둔 금고는 지워지거나, iPhone에서는 홈 화면 아이콘에서 보이지 않을 수 있습니다.", places: [] },
  server
    ? {
        id: "account",
        name: "계정 + 금고 패스키",
        does: "초대 코드로 계정을 만들고, 지문·얼굴로 금고를 잠급니다.",
        why: "AI 요청을 이 폰으로 받고, 승인할 때마다 지문으로 확인하기 위해서입니다.",
        places: [["cloud", "계정"], ["phone", "금고 열쇠"]],
      }
    : { id: "account", name: "금고 패스키", does: "지문·얼굴로 금고를 잠급니다.", why: "승인할 때마다 지문으로 확인해야 키가 풀리게 하기 위해서입니다.", places: [["phone", "금고 열쇠"]] },
  ...(server
    ? [
        {
          id: "read" as const,
          name: "조회 키 (1단계)",
          does: mock ? "잔고 보기 전용 연습 키를 이 폰에서 만들어 서버에 등록합니다." : "잔고 보기 전용 키(조회 권한만)를 서버에 등록합니다.",
          why: "돈을 움직일 수 없는 키로 먼저 AI가 잔고를 보게 합니다. 권한은 써 보면서 늘립니다.",
          places: [["cloud", "조회 키 (암호화)"]] as [Place, string][],
        },
      ]
    : []),
  {
    id: "address",
    name: "출금 주소록",
    does: venue === "upbit" ? "출금을 받을 본인 지갑 1개를 등록합니다(거래소당 1개)." : "출금을 받을 본인 지갑 주소를 등록합니다.",
    why: "AI는 주소 대신 라벨로만 출금을 요청할 수 있습니다.",
    places: server ? [["phone", "원본"], ["cloud", "라벨·주소 사본"]] : [["phone", "원본"]],
  },
  venue === "upbit"
    ? { id: "key", name: `거래 키 (2단계, ${upbitName})`, does: `${upbitName}용 연습 거래 키를 이 폰에서 자동으로 만듭니다. 거래소에서 발급할 필요가 없습니다.`, why: "실제 키 없이 \"요청 → 폰에서 확인 → 지문 승인\" 흐름을 그대로 써 보기 위해서입니다.", places: [["phone", "연습용 거래 키"]] }
    : mock
    ? { id: "key", name: "거래 키 (2단계, 모의)", does: "모의 거래소용 연습 거래 키를 이 폰에서 만듭니다.", why: "실제 MEXC 키 없이 승인 흐름을 그대로 써 보기 위해서입니다.", places: [["phone", "연습용 거래 키"]] }
    : { id: "key", name: "MEXC 거래 키 (2단계)", does: "주문에 쓸 키를 금고에 넣습니다. 거래 권한만 켠 키를 권장합니다.", why: "승인한 주문에만 이 폰에서 서명하기 위해서입니다. 서버·AI는 이 키를 받지 않습니다.", places: [["phone", "거래 키"]] },
  {
    id: "policy",
    name: "1회 한도",
    does: venue === "upbit" ? "자산별 1회 최대 수량과 거래할 마켓을 정합니다." : "자산별 1회 최대 수량과 거래할 심볼을 정합니다.",
    why: "서버나 AI가 무엇을 보내든, 한도를 넘는 요청에는 서명하지 않습니다.",
    places: [["phone", "한도"]],
  },
  {
    id: "save",
    name: server ? "저장 + 알림" : "저장",
    does: server ? "금고를 암호화해 저장하고 승인 알림을 켭니다." : "금고를 암호화해 이 폰에 저장합니다.",
    why: server ? "AI가 승인 요청을 보내면 바로 알 수 있습니다." : "다음부터는 지문으로만 열 수 있습니다.",
    places: server ? [["phone", "금고"], ["cloud", "알림 구독"]] : [["phone", "금고"]],
  },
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

/** 마지막: 어디에 무엇이 저장됐나 */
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
      col("phone", "이 폰에만", [
        venue === "upbit" ? `${upbitName} 연습용 거래 키 (밖으로 꺼낼 수 없음)` : "MEXC 거래 키 (암호화, 출금 키는 3단계에서 추가)",
        venue === "upbit" ? "1회 한도·허용 마켓" : "1회 한도·허용 심볼",
        "출금 주소록 원본",
        "금고 열쇠 (지문·얼굴 인증으로만 열림)",
      ]),
      server && col("cloud", "AID 서버", ["계정 (패스키 공개 정보)", "주소록 사본 (라벨·주소)", "알림 구독", "승인 기록", "잔고 보기 전용 키 (돈을 움직일 수 없음)"]),
    ),
    h("p", { class: "muted small" }, server ? "서버에는 돈을 움직일 수 있는 키가 없습니다. 요청은 이 폰에서 지문으로 승인해야 실행됩니다." : "데모 모드: 서버 없이 이 폰에서만 동작합니다."),
  );
}

interface Draft {
  reg?: Registration;
  prfSalt?: Uint8Array<ArrayBuffer>;
  addressBook: AddressBookEntry[];
  accessKey?: string;
  secretKey?: string;
  policy?: VaultPolicy;
  /** 서버 조회 키가 등록돼 있음(1단계 완료). 가상 업비트는 없으면 2단계에서 자동 등록한다 */
  readKeyDone?: boolean;
}

export interface OnboardingCtx {
  api: VaultApi;
  hasDevice: () => boolean;
  /** 이 단계에서 서버 계정에 연결되면 알린다(main의 기기 토큰 갱신) */
  onPaired: (l: DeviceLink) => void;
}

export function startOnboarding(root: HTMLElement, done: () => void, mode: "new" | "reregister" = "new", octx?: OnboardingCtx, venue: VaultExchange = "mexc"): void {
  const server = SERVER_MODE();
  const d: Draft = { addressBook: [] };
  // 업비트는 가상(모의)만 있다(실제 업비트 어댑터 없음): 언제나 테스트 키를 쓴다
  const mock = venue === "upbit" || isMockExchange();
  const defs = stepDefs(server, mock, venue);
  // 업비트 계열 표시 이름(이슈 #19: 가상 업비트는 "가상거래소(테스트)")
  const U = venueName("upbit");
  if (!canRegister(venue)) {
    return mount(
      root,
      h("header", { class: "top" }, h("h1", {}, "금고 등록")),
      h("section", { class: "card" },
        h("p", { class: "bad" }, `이 서버는 ${venueName(venue === "upbit" ? "mexc" : "upbit")}용이라 ${venueName(venue)} 금고를 등록할 수 없습니다.`),
        h("button", { class: "secondary", onclick: done }, "처음으로")),
    );
  }
  const userId = `usr_local_${b64u(randomBytes(9))}`;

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
  const step1 = () => {
    const ok = isStandalone();
    frame(
      "home",
      "홈 화면에서 실행",
      ok
        ? h("p", { class: "ok" }, "홈 화면 앱으로 실행 중입니다.")
        : h("div", {}, h("p", {}, "금고는 홈 화면에 추가한 아이콘에서 등록해야 오래 보관되고 알림이 옵니다."), installGuide(deviceKind(), false) || ""),
      h("button", { class: ok ? undefined : "secondary", onclick: server && octx ? stepAccount : step2 }, ok ? "다음" : "그래도 이 화면에서 계속"),
    );
  };

  // 2. (서버 모드) 계정 + 금고 패스키. 계정 패스키 하나로 서버 인증과 금고 PRF를 같이 받는다.
  const withVault = (reg: Registration | null, salt: Uint8Array<ArrayBuffer> | null) => {
    if (!reg || !salt) throw new Error("금고 패스키를 받지 못했습니다.");
    d.reg = reg;
    d.prfSalt = salt;
    afterPasskey();
  };
  const stepAccount = () => {
    if (octx!.hasDevice()) return stepRelock();
    frame(
      "account",
      "계정 + 금고 패스키",
      h("p", { class: "muted small" }, "패스키는 하나만 만듭니다. 거래소 키를 푸는 열쇠는 이 폰 안에서만 계산되고 서버로 가지 않습니다."),
      accountCard({
        newPrfSalt,
        onDone: (r, salt) => {
          octx!.onPaired(r.link);
          withVault(r.registration, salt);
        },
        onCodePaired: (l) => {
          octx!.onPaired(l);
          step2();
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
        octx!.onPaired(r.link);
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
      h("details", { class: "other" }, h("summary", {}, "다른 방법: 이 기기 전용 패스키 만들기"), h("p", { class: "muted small" }, "계정 패스키가 이 폰에 없을 때(PC에서 만든 경우) 쓰세요."), h("button", { class: "secondary", onclick: step2 }, "전용 패스키로 진행")),
    );
  };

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
        afterPasskey();
      } catch (e) {
        btn.disabled = false;
        if (e instanceof PrfUnsupportedError) return prfUnsupported();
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

  const prfUnsupported = () =>
    frame(
      "account",
      "이 기기에서는 등록할 수 없습니다",
      h("p", { class: "bad" }, "이 기기의 패스키가 금고를 잠그는 기능을 지원하지 않아 금고를 만들 수 없습니다."),
      h("p", {}, "되는 환경: Android Chrome(Google 비밀번호 관리자), Mac·Windows Chrome 최신 버전. iPhone은 iOS 18 이상 Safari·홈 화면 앱(확인 중)."),
      h("p", { class: "muted small" }, "기술 정보: 패스키 PRF 확장 미지원. 운영자에게 알릴 때 이 문장을 함께 보내 주세요."),
      h("p", { class: "muted" }, "만든 패스키는 기기 설정의 비밀번호 관리자에서 지워도 됩니다."),
      h("button", { class: "secondary", onclick: done }, "처음으로"),
    );

  // 패스키 다음: 서버 모드는 1단계(조회 키), 데모는 주소록
  const afterPasskey = () => (server && octx ? void stepRead(octx) : step3());

  /**
   * 1단계: 조회 키(설계 v2 D31·흐름 1-3, #45). 금고에 두지 않고 서버로만 보낸다(규칙 6: 서버가 직접 탐침해 거래·출금 권한이 있으면 거부).
   * 이미 등록돼 있으면(1단계를 마치고 다시 온 경우) 건너뛴다. 금고는 2단계에서 만든다(관리자 결정 2026-12-04, 금고 형식은 그대로).
   * 가상거래소: 이 폰에서 연습용 조회 키(mock-)를 만들어 조회 전용 가상 계정으로 등록한다. 2단계의 거래 키가 같은 계정에 붙는다(서버 keysCarriedOnReplace).
   */
  const stepRead = async (o: OnboardingCtx) => {
    try {
      if ((await o.api.readKeyStatus()).registered) {
        d.readKeyDone = true;
        return step3();
      }
    } catch {
      // 상태를 못 읽어도 등록 화면은 보여 준다
    }
    const out = h("div", {}, "");
    const finish = () => {
      d.readKeyDone = true;
      stage1Done();
    };
    if (mock) {
      const use = h("button", { id: "mock-read-key" }, "연습용 조회 키 만들기");
      use.addEventListener("click", async () => {
        use.disabled = true;
        out.replaceChildren(h("p", { class: "muted small" }, "조회 전용 연습 키를 만들어 등록하는 중…"));
        try {
          // 모의 전용: 확인 체크(읽기 전용·IP)를 코드가 넣는다. 서버는 이 키의 권한을 직접 탐침해 조회 전용일 때만 받는다(#41).
          // 실제 거래소에서는 이 자동 확인 경로를 쓰지 않는다(사용자가 직접 확인, 절대 규칙 6)
          await registerPracticeReadKey(o.api, newMockKey());
          finish();
        } catch (e) {
          use.disabled = false;
          out.replaceChildren(h("p", { class: "bad small" }, errorText(e)));
        }
      });
      return frame(
        "read",
        "조회 키 (1단계)",
        h("p", {}, "먼저 잔고만 볼 수 있는 키로 시작합니다. 이 키로는 돈을 움직일 수 없습니다."),
        h("p", { class: "muted small" }, `연습용이라 거래소에서 발급할 필요가 없습니다. 버튼을 누르면 이 폰이 조회 권한만 있는 키를 만들고 서버에 등록합니다. 연습 잔고: ${venue === "upbit" ? "1,000,000원 · BTC 0.01 · ETH 0.5 · USDT 100" : "EL 100,000 · USDT 500 · BTC 0.01"}`),
        use,
        out,
      );
    }
    const ak = h("input", { autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "128" });
    const sk = h("input", { type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "256" });
    const ro = h("input", { type: "checkbox" });
    const ip = h("input", { type: "checkbox" });
    const btn = h("button", {}, "서버에 등록 (권한 확인)");
    btn.addEventListener("click", async () => {
      const access_key = ak.value.trim();
      const secret = sk.value.trim();
      // 시크릿은 화면에 남기지 않는다
      sk.value = "";
      if (!access_key || !secret) return void out.replaceChildren(h("p", { class: "bad" }, "두 값을 모두 입력하세요."));
      if (!ro.checked || !ip.checked) return void out.replaceChildren(h("p", { class: "bad" }, "두 항목을 확인하고 체크하세요."));
      btn.disabled = true;
      out.replaceChildren(h("p", { class: "muted" }, "서버가 권한을 확인하는 중…"));
      try {
        const r = await o.api.putReadKey({ access_key, secret, confirmed_read_only: true, confirmed_ip_bound: true });
        if (!r.ok) throw new Error(READ_KEY_REASON[r.reason]);
        finish();
      } catch (e) {
        btn.disabled = false;
        out.replaceChildren(h("p", { class: "bad" }, errorText(e)));
      }
    });
    frame(
      "read",
      "MEXC 조회 키 (1단계)",
      h("p", {}, "먼저 잔고만 볼 수 있는 키로 시작합니다. 이 키로는 돈을 움직일 수 없습니다."),
      ...mexcReadKeyGuide(),
      h("p", { class: "muted small" }, "이 키는 금고에 저장하지 않고 AID 서버로만 보냅니다. 서버는 등록 전에 거래·출금 권한이 없는지 직접 확인합니다."),
      h("label", {}, "Access Key"), ak,
      h("label", {}, "Secret Key"), sk,
      h("label", {}, ro, " \"보기\" 권한 3개만 켰습니다(거래·출금 꺼짐)"),
      h("label", {}, ip, " 허용 IP에 AID 서버 주소를 넣었습니다"),
      btn,
      out,
      h("details", { class: "other" }, h("summary", {}, "나중에 하기"), h("p", { class: "muted small" }, "조회 키 없이 거래 키부터 등록할 수 있습니다. 조회 키는 설정 → 잔고 보기 전용 키에서 언제든 등록합니다."), h("button", { class: "secondary", onclick: step3 }, "건너뛰고 2단계로")),
    );
  };

  /** 1단계 완료: 여기서 멈춰도 된다(AI가 잔고를 본다). 2단계로 이어 가면 주소록 → 거래 키 → 한도 → 저장 */
  const stage1Done = () =>
    frame(
      "read",
      "1단계 완료",
      h("p", { class: "ok" }, "조회 키를 서버에 등록했습니다. 서버가 거래·출금 권한이 없는 것을 직접 확인했습니다."),
      h("p", {}, "이제 AI가 잔고를 볼 수 있습니다. 이 키로는 돈을 움직일 수 없습니다."),
      h("p", { class: "muted small" }, `다음은 ${STAGE_TITLE[2]}. 여기서 멈추고 나중에 홈에서 이어 가도 됩니다.`),
      h("button", { id: "to-stage2", onclick: step3 }, "2단계로: 거래 키 추가"),
      h("button", { class: "secondary", onclick: done }, "여기까지 하고 홈으로"),
    );

  // 3. 주소록
  const step3 = () => (venue === "upbit" ? step3Upbit() : step3Mexc());

  // 3(업비트). 거래소당 출금 지갑 1개. 네트워크는 업비트 net_type 표기, 메모·태그 칸이 있다.
  // 가상 업비트라 테스트 지갑을 바로 넣는다(서버 모드: 무작위 테스트 주소, 데모: 데모 요청과 같은 더미 주소).
  const step3Upbit = () => {
    if (d.addressBook.length === 0) {
      const test = parseUpbitWallet(
        __SERVER_ORIGIN__
          ? { label: "테스트 지갑", netWork: "ETH", address: randomEvmAddress(), memo: "" }
          : { label: DEMO_DEFAULT.to_label, netWork: DEMO_DEFAULT.netWork, address: DEMO_DEFAULT.address, memo: "" },
      );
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
      h("p", { class: "muted small" }, `${U}라 실제 지갑이 필요 없습니다. 테스트 지갑 주소를 넣어 두었습니다. 다음 단계에서 이 주소를 ${U}의 출금 허용 주소로 함께 등록합니다.`),
      box,
      next,
    );
    redraw();
  };

  const step3Mexc = () => {
    const list = h("div", {});
    const demo = !__SERVER_ORIGIN__;
    const label = h("input", { placeholder: "예: 내 메타마스크", maxlength: "64", value: demo ? DEMO_DEFAULT.to_label : undefined });
    const net = h("input", { value: "ETH", maxlength: "32", autocapitalize: "characters", list: "networks" });
    const networks = h("datalist", { id: "networks" }, ...["ETH", "BTC", "TRX", "BSC", "SOL"].map((n) => h("option", { value: n })));
    const addr = h("input", { placeholder: "0x…", maxlength: "128", autocomplete: "off", autocapitalize: "off", spellcheck: "false", value: demo ? DEMO_DEFAULT.address : undefined });
    const err = h("p", { class: "bad" });
    const next = h("button", { onclick: step4 }, "다음");
    const testBtn = h("button", { id: "test-address" }, "테스트 주소 넣기");
    const redraw = () => {
      // 주소가 생기면 "다음"이 주 버튼이 되도록 테스트 버튼은 보조로 바꾼다
      testBtn.className = d.addressBook.length ? "secondary" : "";
      list.replaceChildren(
        ...d.addressBook.map((e, i) =>
          h("div", { class: "card" },
            h("strong", {}, e.label), " ", h("span", { class: "badge" }, e.netWork),
            h("div", { class: "mono" }, e.address),
            h("button", { class: "link", onclick: () => { d.addressBook.splice(i, 1); redraw(); } }, "삭제")),
        ),
      );
      next.disabled = d.addressBook.length === 0;
    };
    const add = () => {
      err.textContent = "";
      const entry = { label: label.value.trim(), netWork: net.value.trim().toUpperCase(), address: addr.value.trim() };
      const parsed = AddressBookEntry.safeParse(entry);
      if (!parsed.success) return void (err.textContent = "라벨·네트워크·주소를 모두 입력하세요.");
      if (/^0x/i.test(entry.address) && !/^0x[0-9a-fA-F]{40}$/.test(entry.address)) return void (err.textContent = "EVM 주소는 0x + 16진수 40자리입니다.");
      if (d.addressBook.some((e) => e.label === entry.label)) return void (err.textContent = "같은 라벨이 이미 있습니다.");
      d.addressBook.push(parsed.data);
      label.value = addr.value = "";
      redraw();
    };
    // 모의 거래소: 실제 지갑 없이 테스트 주소를 바로 넣는다
    const fillTest = () => {
      let n = 1;
      while (d.addressBook.some((e) => e.label === (n === 1 ? "테스트 지갑" : `테스트 지갑 ${n}`))) n++;
      label.value = n === 1 ? "테스트 지갑" : `테스트 지갑 ${n}`;
      net.value = "ETH";
      addr.value = randomEvmAddress();
      add();
    };
    testBtn.addEventListener("click", fillTest);
    frame(
      "address",
      "출금 주소록",
      h("p", {}, "출금은 여기 등록한 본인 지갑으로만 할 수 있습니다. AI는 라벨로만 요청합니다."),
      demo && h("p", { class: "badge" }, "데모 모드: 더미 주소가 채워져 있습니다. 그대로 추가하세요."),
      mock
        ? h("div", {}, h("p", { class: "muted small" }, "모의 거래소라 실제 지갑이 필요 없습니다. 테스트 주소로 바로 진행하세요."), testBtn)
        : h("p", { class: "warn" }, "MEXC 출금 주소록에 같은 주소를 등록하고 화이트리스트로 지정한 뒤, 화이트리스트 기능을 켜세요. 그래야 키가 새도 출금이 이 주소로만 갑니다. 지정 후 약 24시간 출금이 제한될 수 있습니다."),
      list,
      h("label", {}, "라벨"), label,
      h("label", {}, "네트워크 (MEXC 표기)"), net, networks,
      h("label", {}, "주소"), addr,
      err,
      h("button", { class: "secondary", onclick: add }, "주소 추가"),
      next,
    );
    redraw();
  };

  /**
   * 2단계 거래 키 공통 안내(#45, D38). 거래에 쓰는 키는 "합친 키"로 저장한다(관리자 결정 2026-12-04).
   * 출금 권한도 고르면(구성 C·D) "거래도 매번 폰 승인, 자동 주문 불가"를 먼저 보여 준다. 막지는 않는다.
   */
  const combinedNotice = () => h("p", { class: "warn small", hidden: true, id: "combined-notice" }, COMBINED_KEY_NOTICE);
  const stage2Picker = (notice: HTMLElement) =>
    mockPermissionPicker({ defaults: ["read", "trade"], summary: "키 권한 고르기 (기본: 조회+거래, 권장)", onChange: (p) => (notice.hidden = !p.includes("withdraw")) });

  // 4(업비트). 가상 업비트 테스트 키: 이 폰에서 만들고(시크릿은 HMAC-SHA512 추출 불가 키로만 남는다),
  // 서버 모드에서는 가상 업비트 계정 등록 + 테스트 지갑을 출금 허용 주소로 등록 + (1단계를 건너뛴 경우만) 모의 조회 키 등록을 한 번에 한다.
  // 모의 키는 mock- 접두어라 서버가 실제 키로 받지 않는다(규칙 1). 직접 입력 칸은 두지 않는다(실제 업비트 키를 넣게 만들지 않음).
  const step4Upbit = () => {
    const out = h("p", { class: "small", role: "status" });
    const use = h("button", { id: "mock-key" }, `${U} 테스트 거래 키 사용`);
    const notice = combinedNotice();
    const perms = stage2Picker(notice);
    use.addEventListener("click", async () => {
      const permissions = perms.read();
      if (!permissions) {
        out.className = "bad small";
        out.textContent = "권한을 하나 이상 고르세요.";
        return;
      }
      use.disabled = true;
      out.className = "muted small";
      out.textContent = `테스트 키를 만들어 ${U}에 등록하는 중…`;
      try {
        const k = newMockKey();
        // 서버 모드인데 서버 연결 정보가 없으면 가상 업비트에 등록할 수 없다(나중에 전송이 실패하므로 여기서 멈춘다)
        if (server && !octx) throw new Error(`서버 연결 정보가 없어 ${U} 계정을 등록할 수 없습니다. 처음부터 다시 시작해 주세요.`);
        if (server && octx) {
          // 1단계의 조회 전용 계정을 이 키로 교체한다. 서버에 등록된 조회 키는 같은 계정에 남는다(keysCarriedOnReplace)
          await octx.api.registerMockAccount(k.accessKey, k.secret, { withdrawAddresses: upbitTestWithdrawAddresses(d.addressBook[0]!), permissions });
        }
        if (server && octx && !d.readKeyDone) {
          // 1단계를 건너뛴 경우: 가상 업비트는 출금 허용 주소 대조에 조회 키가 필요하다(실제 업비트와 같음). 모의 조회 키를 만들어 바로 등록한다.
          // 조회 전용 키로 같은 가상 계정에 붙여 두므로 서버 탐침이 실제 권한(조회만)을 확인한다(#41).
          // 모의 전용: 확인 체크(읽기 전용·IP)를 코드가 넣지만 서버 탐침은 mock- 키만 받는다.
          // 실제 업비트 어댑터(#12)를 열 때 이 자동 확인 경로를 남기지 않는다(사용자가 직접 확인해야 함, 절대 규칙 6).
          const rk = newMockKey();
          await octx.api.registerMockAccount(rk.accessKey, rk.secret, { permissions: ["read"], addKey: true });
          const r = await octx.api.putReadKey({ access_key: rk.accessKey, secret: rk.secret, confirmed_read_only: true, confirmed_ip_bound: true });
          if (!r.ok) throw new Error(`잔고 보기 전용 키(연습용) 등록 실패(${r.reason}). 다시 시도하세요.`);
        }
        d.accessKey = k.accessKey;
        d.secretKey = k.secret;
        step5();
      } catch (e) {
        use.disabled = false;
        out.className = "bad small";
        out.textContent = errorText(e);
      }
    });
    frame(
      "key",
      `거래 키 (2단계, ${U})`,
      h("p", {}, "거래소에서 키를 발급할 필요가 없습니다. 버튼을 누르면 이 폰이 연습용 거래 키를 만듭니다. 승인할 때마다 지문 → 이 폰에서 서명 → 서버가 다시 확인하는 흐름은 실제와 같습니다."),
      server
        ? h("p", { class: "muted small" }, `자동으로 함께 하는 일: 테스트 지갑을 출금 허용 주소로 등록${d.readKeyDone ? "" : ", 잔고 보기 전용 키 등록"}. 출금 키는 필요할 때 3단계(설정 → 한도·키 수정 → 키 관리)에서 더합니다.`)
        : h("p", { class: "muted small" }, "데모 모드: 서버 없이 이 폰에서만 서명을 확인합니다."),
      h("p", { class: "muted small" }, TRADE_KEY_AS_COMBINED),
      server && perms.el,
      notice,
      use,
      out,
    );
  };

  // 4. MEXC 실행 키
  const step4 = () => {
    if (venue === "upbit") return step4Upbit();
    const ak = h("input", { autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "128" });
    const sk = h("input", { type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "256" });
    const err = h("p", { class: "bad" });
    const manualNext = h("button", {
      onclick: () => {
        const a = ak.value.trim(), s = sk.value.trim();
        if (!a || !s) return void (err.textContent = "두 값을 모두 입력하세요.");
        d.accessKey = a;
        d.secretKey = s;
        sk.value = "";
        step5();
      },
    }, "다음");
    if (mock) {
      const out = h("p", { class: "small", role: "status" });
      const use = h("button", { id: "mock-key" }, "모의 테스트 거래 키 사용");
      const notice = combinedNotice();
      const perms = stage2Picker(notice);
      use.addEventListener("click", async () => {
        const permissions = perms.read();
        if (!permissions) {
          out.className = "bad small";
          out.textContent = "권한을 하나 이상 고르세요.";
          return;
        }
        use.disabled = true;
        out.className = "muted small";
        out.textContent = "테스트 키를 만들어 모의 거래소에 등록하는 중…";
        try {
          const k = newMockKey();
          // 1단계의 조회 전용 계정을 이 키로 교체한다. 서버에 등록된 조회 키는 같은 계정에 남는다(keysCarriedOnReplace)
          await octx!.api.registerMockAccount(k.accessKey, k.secret, { permissions });
          d.accessKey = k.accessKey;
          d.secretKey = k.secret;
          step5();
        } catch (e) {
          use.disabled = false;
          out.className = "bad small";
          out.textContent = errorText(e);
        }
      });
      return frame(
        "key",
        "거래 키 (2단계, 모의)",
        h("p", {}, "지금 서버는 모의 거래소입니다. 실제 MEXC 키 대신 이 폰에서 테스트 거래 키를 만들어 씁니다."),
        h("p", { class: "muted small" }, "테스트 키로도 승인할 때마다 지문 → 이 폰에서 서명 → 서버 재검증 흐름은 실제와 똑같습니다. 출금 키는 필요할 때 3단계(설정 → 한도·키 수정 → 키 관리)에서 더합니다."),
        h("p", { class: "muted small" }, TRADE_KEY_AS_COMBINED),
        perms.el,
        notice,
        use,
        out,
        h("details", { class: "other" }, h("summary", {}, "다른 방법: 키 직접 입력"), h("label", {}, "Access Key"), ak, h("label", {}, "Secret Key"), sk, err, manualNext),
      );
    }
    // 실제 MEXC: 거래 권한만 켠 키를 권장한다. 출금 권한도 켰다고 하면 구성 C·D 안내를 먼저 보여 준다(막지 않는다)
    const notice = combinedNotice();
    const both = h("input", { type: "checkbox", id: "key-has-withdraw" });
    both.addEventListener("change", () => (notice.hidden = !both.checked));
    frame(
      "key",
      "MEXC 거래 키 (2단계)",
      h(
        "ol",
        { class: "steps" },
        h("li", {}, "MEXC → 프로필 → API 관리 → API 키 만들기"),
        h("li", {}, "권한은 \"현물 거래\"만 켭니다(권장). 출금은 필요할 때 3단계에서 출금 키로 따로 만듭니다."),
        h("li", {}, "IP 바인딩: AID 서버 IP를 입력합니다."),
        h("li", {}, "발급된 Access Key와 Secret Key를 아래에 붙여 넣습니다."),
      ),
      h("p", { class: "muted" }, "이 키는 이 기기 금고에만 암호화돼 저장되고 서버·PC·AI로 보내지 않습니다. 조회 키는 1단계처럼 서버에만 둡니다."),
      h("p", { class: "muted small" }, TRADE_KEY_AS_COMBINED),
      h("label", {}, "Access Key"), ak,
      h("label", {}, "Secret Key"), sk,
      h("label", { class: "check" }, both, " 이 키에 출금 권한도 켰습니다(키 하나로 거래·출금)"),
      notice,
      err,
      manualNext,
    );
  };

  // 5. 정책
  const step5 = () => {
    const form = policyForm({ limits: mock ? FORM_CHOICES[venue].mockLimits : {}, symbols: (s) => mock || s.symbol === "ELUSDT" }, venue);
    const err = h("p", { class: "bad" });
    // 두 한도 그림. 서버 한도 금액은 받으면 채운다(표시용, 실패해도 진행에 영향 없음)
    const diagram = h("div", {}, limitsDiagram(null, venue));
    if (server && octx)
      void octx.api.onboardingStatus().then((st) => st?.server_limits && diagram.replaceChildren(limitsDiagram(st.server_limits, venue))).catch(() => undefined);
    frame(
      "policy",
      "금고 한도",
      h("p", {}, "서버나 AI가 무엇을 보내든, 금고는 이 한도를 넘는 요청에 서명하지 않습니다. 1회 기준 수량입니다."),
      diagram,
      // 업비트 안내(원화·코인 수량 기준)는 policyForm 맨 위에 나온다
      venue === "upbit"
        ? h("p", { class: "muted small" }, "비운 자산은 요청이 와도 서명하지 않습니다.")
        : h("p", { class: "muted small" }, "매수는 결제 자산(USDT), 매도·출금은 그 자산(EL 등)의 한도가 있어야 합니다. 비운 자산은 요청이 와도 서명하지 않습니다."),
      mock && h("p", { class: "muted small" }, "모의 거래소용 기본값을 채워 두었습니다. 그대로 진행해도 됩니다."),
      ...form.fields,
      err,
      h("button", {
        onclick: () => {
          const policy = form.read();
          if (typeof policy === "string") return void (err.textContent = policy);
          d.policy = policy;
          step6();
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
      // 거래소·알고리즘을 키와 함께 기록한다(업비트 = HMAC-SHA512)
      const sk = await newSigningKey(d.secretKey!, new Date(), venue);
      d.secretKey = undefined;
      // #44: 가상거래소에서는 저장 전에 이 키의 권한을 탐침해(금고가 서명, 서버가 전송) 판정을 키 목록에 함께 봉인하고 완료 화면에 보여 준다.
      // 서버를 거친 안내용이다. 확인하지 못해도 저장은 계속한다(판정 없음 = 모든 권한이 있는 것으로 봄).
      let check: KeyCheck | undefined;
      let probeNote: HTMLElement | "" = "";
      if (server && octx && mock) {
        try {
          check = await probeWithSigner(probeSignerFor(venue, sk.key), d.accessKey!, (b) => octx.api.keyProbe(b));
        } catch (e) {
          probeNote = h("p", { class: "muted small" }, `키 권한을 확인하지 못했습니다(${errorText(e)}). 설정 → 한도·키 수정 → 키 관리에서 다시 확인할 수 있습니다.`);
        }
      }
      // 2단계 키는 "합친 키"로 저장한다(#45, 관리자 결정 2026-12-04): 출금 권한이 없다는 검증된 근거가 아직 없어 모든 실행을 폰에서 승인한다
      const payload: VaultPayload = {
        exchange: venue,
        access_key: d.accessKey!,
        signing_key_id: sk.id,
        address_book: d.addressBook,
        policy: d.policy!,
        ...(check ? { keys: [{ purpose: "combined" as const, access_key: d.accessKey!, signing_key_id: sk.id, hint: hint(d.accessKey!), check }] } : {}),
      };
      const permsBox = h("div", {},
        check
          ? h("div", {},
              h("h3", {}, "이 키로 할 수 있는 일"),
              permissionSummary(check.permissions, check.checked_at, true),
              // 거래 권한이 없는 키는 주문이 거래소에서 거부된다. 막지는 않고 알린다(안내용 판정이므로 막는 쪽 경고로만 쓴다)
              check.permissions.trade === "no"
                ? h("p", { class: "warn small" }, "확인하세요: 이 키에는 거래 권한이 없어 주문을 거래소가 거부합니다. 설정 → 한도·키 수정 → 키 관리에서 교체할 수 있습니다.")
                : "")
          : probeNote,
        h("p", { class: "muted small" }, TRADE_KEY_AS_COMBINED),
        h("p", { class: "small next-hint" }, nextStageHint(["combined"]) ?? ""),
      );
      const record = await sealVault(payload, d.reg!.prfOutput, {
        user_id: userId,
        credential_id: d.reg!.credentialId,
        prf_salt: d.prfSalt!,
        meta: {
          created_at: new Date().toISOString(),
          origin: location.origin,
          standalone: isStandalone(),
          prf_via: d.reg!.prfVia,
          access_key_hint: hint(d.accessKey!),
          exchange: venue,
          ...(d.reg!.rpId ? { rp_id: d.reg!.rpId } : {}),
        },
      });
      // 이전 금고의 추가 키(#42)가 남지 않게 비우고 한 트랜잭션으로 저장
      await saveNewVault(record, sk);
      d.reg = undefined;
      const persisted = await requestPersist();
      let synced: HTMLElement | false = false;
      if (server && octx) {
        try {
          await octx.api.syncAddressBook(d.addressBook);
          synced = h("p", { class: "ok small" }, `주소록 ${d.addressBook.length}개를 서버에 등록했습니다(라벨·주소만).`);
        } catch (e) {
          synced = h("p", { class: "bad small" }, `주소록 서버 등록 실패: ${errorText(e)} — 설정에서 다시 보낼 수 있습니다.`);
        }
      }
      const wlOut = h("p", { class: "small" });
      const wlBtn = h("button", { class: "secondary" }, "MEXC 화이트리스트 지정·기능 켜기를 마쳤어요");
      wlBtn.addEventListener("click", async () => {
        wlBtn.disabled = true;
        try {
          await octx!.api.markWhitelistRegistered();
          wlOut.className = "ok small";
          wlOut.textContent = "기록했습니다. 약 24시간 뒤부터 출금할 수 있습니다(대기가 끝나면 AI가 알려 줍니다).";
        } catch (e) {
          wlBtn.disabled = false;
          wlOut.className = "bad small";
          wlOut.textContent = errorText(e);
        }
      });
      out.replaceChildren(
        h("p", { class: "ok" }, server ? "2단계 완료: 금고를 저장했습니다." : "금고를 저장했습니다."),
        permsBox,
        persisted === false
          ? h("p", { class: "muted small" }, "참고: 이 브라우저는 저장 공간이 부족하면 금고를 지울 수 있습니다. 지워지면 \"재등록\"으로 다시 만들면 됩니다.")
          : "",
        h("div", {}, synced || ""),
        server && octx && !mock ? h("div", {}, wlBtn, wlOut) : "",
        server && octx ? h("h3", {}, "남은 일 2가지") : "",
        server && octx ? h("p", { class: "small" }, h("strong", {}, "1. 알림 켜기."), " 승인 요청이 오면 바로 알 수 있습니다.") : "",
        server && octx ? pushBox(octx.api) : "",
        server && octx ? h("p", { class: "small" }, h("strong", {}, "2. AI 앱 연결."), " Claude 같은 AI 앱에 플러그인(elysia AID)을 추가해야 AI가 요청을 보낼 수 있습니다. PC에서 합니다.") : "",
        server && octx ? h("button", { onclick: () => (location.hash = "#/connect-ai") }, "AI 연결 방법 보기") : "",
        server && octx && !mock && !d.readKeyDone ? h("p", { class: "muted small" }, "1단계를 건너뛰었습니다: 설정 → \"잔고 보기 전용 키\"를 등록하면 AI가 잔고·출금 상태를 확인할 수 있습니다.") : "",
        h("button", { class: server && octx ? "secondary" : undefined, onclick: done }, server && octx ? "나중에 하기 (홈으로)" : "완료"),
      );
      root.querySelector("ol.stepper")?.replaceWith(stepper(defs, defs.length + 1));
      root.querySelector("section.card")?.after(storedSummary(server, venue));
      root.querySelector(":scope > button.link")?.remove();
    } catch (e) {
      out.replaceChildren(h("p", { class: "bad" }, `저장 실패: ${errorText(e)}`), h("button", { class: "secondary", onclick: done }, "처음으로"));
    }
  };

  step1();
}

/** 온보딩 마지막: 새 승인 요청 알림 켜기(권한 요청은 버튼 탭 안에서) */
function pushBox(api: VaultApi): HTMLElement {
  const out = h("p", { class: "small" });
  const btn = h("button", { class: "secondary" }, "알림 켜기 (권장)");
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
