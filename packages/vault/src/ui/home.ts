import { h, mount, errorText } from "../dom.js";
import type { VaultRecord } from "../envelope.js";
import { viewWithPasskey } from "../session.js";
import type { VaultApi } from "../api.js";
import { enablePush, pushSetupText } from "../push.js";
import { accountLine, chip, type Place } from "./space.js";
import { connectedAiLine, deviceKind, firstPromptBox, installGuide, type DeviceKind } from "./guide.js";
import { canRegister, isMockExchange, practiceInRealMode, serverAidMode, serverExchange, venueName } from "../server-env.js";
import { practiceTag } from "./mode-band.js";
import { UPBIT_LIMIT_NOTE } from "../upbit-format.js";
import { dailyLimitSummary } from "./limits.js";
import { SERVER_MODE } from "../api.js";
import { isStandalone } from "../passkey.js";
import { exchangeDisplayName, type ExchangeKind, type OnboardingStatus } from "@elysia-aid/shared";
import { separateVaultNotice } from "./link.js";
import type { VaultView } from "../session.js";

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

/** 서버 모드 시작 화면 본문(#128). 환경은 인자로만 받는다(미리보기·테스트가 예시 값으로 그린다) */
export function serverWelcomeView(go: (route: string) => void, env: { prompts: ExchangeKind; device: DeviceKind; standalone: boolean; real?: boolean }): HTMLElement[] {
  return [
    h("header", { class: "top" }, h("h1", {}, "AID 금고")),
    installGuide(env.device, env.standalone) || h("span", {}),
    h(
      "section",
      { class: "card" },
      h("h2", {}, "이 기기에 금고가 없습니다"),
      h("p", {}, "AI가 만든 요청은 이 금고에서 내용을 확인하고 지문·얼굴 인증으로 승인해야 실행됩니다."),
      // 실제 모드 서버(#124, 규칙 11): 실제 자금이 움직일 수 있다는 것을 가입 전에 알린다
      env.real && h("p", { class: "real-mode-note", id: "real-mode-note" }, "실제 모드 서버입니다. 승인한 요청은 메인넷에서 실제 자금으로 실행될 수 있습니다(예: 켜져 있는 Phoenix(솔라나) 주문)."),
      h("button", { id: "start", onclick: () => go("#/onboarding") }, "가입하기"),
      h("p", { class: "muted small" }, "계정 → 패스키 → 금고 → 알림 순서로 약 2분 걸립니다. 거래소 키는 필요하지 않습니다. 출금 주소록과 거래소 키는 필요할 때 설정에서 더합니다."),
      h("button", { class: "secondary", onclick: () => go("#/reregister") }, "재등록 (기기 변경·분실·저장소 삭제)"),
      h("button", { class: "link", onclick: () => go("#/settings") }, "설정·문제 해결"),
    ),
    h("section", { class: "card" }, h("h2", {}, "준비가 끝나면"), firstPromptBox(env.prompts)),
    buildFooter(),
  ];
}

/** 데모 모드 시작 화면 본문. 환경은 인자로만 받는다(미리보기가 예시 값으로 그린다) */
export function welcomeView(go: (route: string) => void, env: WelcomeEnv): HTMLElement[] {
  // 모의(MEXC형) 서버면 "가상 MEXC", 실제 MEXC 서버·데모면 "MEXC"
  const mexcLabel = env.mock ? "가상 MEXC로 시작하기" : "MEXC로 시작하기";
  const otherNote = (ok: boolean) => !ok && h("p", { class: "muted small" }, `이 서버는 ${exchangeDisplayName(env.server)}용이라 고를 수 없습니다.`);
  // 이 버튼은 언제나 가상 등록(연습용 키·테스트 지갑, #/onboarding/upbit)으로 이어지므로 모드와 관계없이 가상 표시 이름을 쓴다(#22).
  // 서버 정보가 없거나 실제 MEXC 서버여서 비활성일 때도 "업비트"로 보이면 실제 업비트를 쓸 수 있다고 오해한다.
  // 모드를 모를 때 실제 이름을 쓰는 안전 규칙(venueDisplayName)은 승인 화면 등 다른 곳에서 그대로 쓴다.
  // 실제 업비트(#12)를 연결하면 실제 등록 버튼은 따로 이름을 정한다.
  const upbitName = exchangeDisplayName("mock-upbit");
  return [
    h("header", { class: "top" }, h("h1", {}, "AID 금고")),
    installGuide(env.device, env.standalone) || h("span", {}),
    h(
      "section",
      { class: "card" },
      h("h2", {}, "이 기기에 금고가 없습니다"),
      h("p", {}, "AI가 만든 출금·거래 요청은 이 금고에서 내용을 확인하고 지문·얼굴 인증으로 승인해야 실행됩니다."),
      env.practice && h("p", { class: "real-mode-note", id: "real-mode-note" }, "실제 모드 서버입니다. 거래소 연결은 연습용 가상거래소라 실제 돈이 움직이지 않습니다. Phoenix(솔라나) 주문은 켜져 있으면 메인넷 실제 자금입니다."),
      h("button", { id: "start-upbit", onclick: () => go("#/onboarding/upbit"), disabled: !env.upbitOk }, env.practice && practiceTag(), `${upbitName}로 시작하기`),
      h("p", { class: "muted small" }, "연습용 키와 테스트 지갑을 자동으로 만듭니다. 실제 돈은 움직이지 않습니다. 약 5분 걸립니다."),
      otherNote(env.upbitOk),
      h(
        "details",
        { class: "other", open: !env.upbitOk },
        h("summary", {}, "다른 거래소"),
        h("button", { id: "start-mexc", class: env.upbitOk ? "secondary" : "", onclick: () => go("#/onboarding/mexc"), disabled: !env.mexcOk }, env.practice && env.mock && practiceTag(), mexcLabel),
        otherNote(env.mexcOk),
      ),
      h("button", { class: "secondary", onclick: () => go("#/reregister") }, "재등록 (기기 변경·분실·저장소 삭제)"),
      h("button", { class: "link", onclick: () => go("#/settings") }, "설정·문제 해결"),
    ),
    h("section", { class: "card" }, h("h2", {}, "준비가 끝나면"), firstPromptBox(env.prompts)),
    buildFooter(),
  ];
}

/**
 * 금고 없는 홈(#45, #128): 서버 계정에 연결돼 있지만 이 기기에 금고가 없다(가입 중 금고 전에 멈췄거나, 금고를 지운 경우).
 * 가입 흐름으로 금고를 만든다(이미 연결된 기기는 계정 패스키로 바로 잠근다). 거래소 키는 필요하지 않다.
 */
export function stage1HomeView(go: (route: string) => void, readiness: HTMLElement | false): HTMLElement[] {
  return [
    h("header", { class: "top" }, h("h1", {}, "AID 금고"), h("button", { class: "link settings-link", onclick: () => go("#/settings") }, "설정")),
    h(
      "section",
      { class: "card" },
      h("h2", {}, "이 기기에 금고가 없습니다"),
      h("p", {}, "계정에 연결돼 있고, 이 기기에는 아직 금고가 없습니다. 금고가 있어야 AI 요청을 이 폰에서 확인하고 승인할 수 있습니다."),
      h("button", { id: "start-stage2", onclick: () => go("#/onboarding") }, "금고 만들기"),
      h("p", { class: "muted small" }, "거래소 키 없이 만듭니다. 출금 주소록과 거래소 키는 필요할 때 설정에서 더합니다."),
      h("button", { class: "secondary", onclick: () => go("#/reregister") }, "재등록 (기기 변경·분실·저장소 삭제)"),
    ),
    readiness || h("span", {}),
    buildFooter(),
  ];
}

export function renderReregister(root: HTMLElement, go: (route: string) => void): void {
  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, "금고 재등록")),
    h(
      "section",
      { class: "card" },
      h("p", {}, "금고가 지워졌거나 기기를 바꿨다면 아래 순서로 다시 등록합니다. 자산은 그대로입니다."),
      SERVER_MODE()
        ? h("p", { class: "small" }, "\"재등록 시작\"을 누르면 계정 패스키로 새 금고를 만듭니다. 거래소 키는 필요하지 않습니다. Phoenix 위임은 새 금고에서 다시 합니다.")
        : h("p", { class: "small" }, h("strong", {}, `${venueName("upbit")}: `), "\"재등록 시작\"만 누르면 됩니다. 연습용 키와 테스트 지갑을 새로 만듭니다."),
      h(
        "details",
        { class: "other" },
        h("summary", {}, "실제 MEXC를 쓰는 경우"),
        h(
          "ol",
          { class: "steps" },
          h("li", {}, "기기를 잃어버렸다면 먼저 MEXC에서 기존 거래·출금 키를 삭제합니다."),
          h("li", {}, "MEXC에서 새 거래·출금 키를 발급합니다(현물 거래 + 출금, AID 서버 주소만 허용)."),
          h("li", {}, SERVER_MODE() ? "새 금고를 만든 뒤 설정 → 한도·키 수정에서 새 키와 주소록을 넣습니다." : "이 기기에서 새 패스키를 만들고 새 키와 주소록을 입력합니다."),
          h("li", {}, "서버는 이전 기기의 승인 권한을 폐기합니다."),
        ),
        h("p", { class: "warn" }, "새 키에는 MEXC 출금 제한(약 24시간)이 걸릴 수 있습니다."),
      ),
      h("button", { onclick: () => go("#/reregister/start") }, "재등록 시작"),
      h("button", { class: "secondary", onclick: () => go("#/") }, "돌아가기"),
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
  const btn = h("button", { class: "secondary" }, "금고 열어 확인 (생체 인증)");
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      const v = await viewWithPasskey(record);
      const daily = dailyLimitSummary(v.policy);
      out.replaceChildren(
        h("p", { class: "ok" }, "잠금 해제 성공"),
        h("dl", { class: "kv" },
          ...vaultKeyRows(v, record.meta.access_key_hint),
          h("dt", {}, "주소록"),
          h("dd", {}, v.addressBook.length ? "" : "없음 (설정 → 한도·키 수정에서 추가)", ...v.addressBook.map((e) => h("div", {}, `${e.label} · ${e.netWork}${e.secondary_address ? ` · 메모 ${e.secondary_address}` : ""} · `, h("span", { class: "mono" }, e.address)))),
          h("dt", {}, "1회 한도"), h("dd", {}, Object.entries(v.policy.limits).map(([a, n]) => `${n} ${a}`).join(", ")),
          // 하루 한도(D26)는 설정한 금고만 보인다. 이 폰 금고가 서명한 것만 센다
          ...(daily ? [h("dt", {}, "하루 한도 (최근 24시간)"), h("dd", {}, daily, h("div", { class: "muted small" }, "이 폰 금고가 서명한 것만 셉니다."))] : []),
          h("dt", {}, v.exchange === "upbit" ? "거래 마켓" : "거래 심볼"), h("dd", {}, v.policy.symbols.map((s) => s.symbol).join(", ") || "없음"),
        ),
        v.exchange === "upbit" ? h("p", { class: "muted small" }, UPBIT_LIMIT_NOTE) : "",
      );
    } catch (e) {
      out.replaceChildren(h("p", { class: "bad" }, `잠금 해제 실패: ${errorText(e)}`));
    } finally {
      btn.disabled = false;
    }
  });
  // 기술 정보(PRF 경로 등)는 설정 → 문제 해결에서 본다
  return h("section", { class: "card", id: "vault-check" }, h("h2", {}, practice && practiceTag(), "금고"),
    // "연습"은 거래소 키에만 해당한다. Phoenix(실제 자금) 주문 키도 이 금고의 패스키로 보호되므로 가볍게 지우지 않게 알린다(리뷰 1회차)
    practice && h("p", { class: "muted small", id: "vault-phoenix-note" }, "거래소 키는 연습용이지만, Phoenix 주문 키(실제 자금)도 이 금고의 패스키로 보호됩니다. 금고를 지우거나 재등록하기 전에 확인하세요."),
    h("p", { class: "muted small" }, `등록 ${new Date(record.meta.created_at).toLocaleString()}`), btn, out);
}

/**
 * 금고 확인 화면의 거래소·키 줄(#128).
 * - 거래소 키 없음: "없음"과 추가하는 곳
 * - 예전 가상거래소 키: 키를 보여 주지 않고 숨겼다고만 알린다(사용자 결정 2026-12-08 2번)
 * - 실제 거래소 키: 지금처럼 거래소 이름과 키 일부
 */
export function vaultKeyRows(v: Pick<VaultView, "exchange" | "virtual">, accessKeyHint: string): HTMLElement[] {
  if (v.exchange === null) return [h("dt", {}, "거래소 키"), h("dd", {}, "없음 (설정 → 한도·키 수정에서 추가)")];
  if (v.virtual) return [h("dt", {}, "거래소 키"), h("dd", { id: "virtual-key-hidden" }, "예전 가상거래소(테스트) 키라 화면에서 숨겼습니다. 실제 거래소를 쓰려면 금고를 새로 만드세요(재등록).")];
  return [h("dt", {}, "거래소"), h("dd", {}, venueName(v.exchange)), h("dt", {}, "키 (일부만 표시)"), h("dd", { class: "mono" }, accessKeyHint)];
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
  let st;
  try {
    st = await api.onboardingStatus();
  } catch {
    // 연결이 끊긴 경우(다른 곳에서 로그인 포함)는 대기 중 승인 카드 자리에서 알린다(approvals.ts pendingCard)
    return false;
  }
  if (!st) return false;
  return readinessView(st, api, go, refresh);
}

/** 준비 상태 카드 본문(상태는 인자로 받는다. 미리보기가 예시 상태로 그린다) */
export function readinessView(st: OnboardingStatus, api: VaultApi, go: (r: string) => void, refresh: () => void): HTMLElement {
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
    { name: "계정 연결", why: "AI가 만든 승인 요청을 이 폰으로 받습니다.", state: "done", place: "cloud" },
    {
      name: "알림",
      why: "승인 요청이 오면 바로 알려 줍니다. 알림에는 금액·주소가 없습니다.",
      state: st.push_enabled ? "done" : "todo",
      action: btn("알림 켜기", async () => {
        const r = await enablePush(api);
        if (r !== "subscribed") throw new Error(pushSetupText[r]);
        refresh();
      }),
    },
    {
      name: "출금 주소록",
      why: "AI는 여기 등록한 라벨로만 출금을 요청할 수 있습니다.",
      state: st.address_book > 0 ? "done" : "todo",
      status: st.address_book > 0 ? `서버 사본 ${st.address_book}개` : undefined,
      place: "phone",
      action: btn("주소록 추가하기", () => go("#/vault-edit")),
      cexOnly: true,
    },
    st.read_key_required
      ? {
          cexOnly: true,
          name: "잔고 보기 전용 키",
          why: st.exchange === "mock-upbit" ? "AI가 잔고를 보고, 출금 주소가 맞는지 대조할 때 씁니다. 돈은 움직일 수 없습니다." : "AI가 잔고·출금 상태를 볼 수 있습니다. 이 키로는 돈을 움직일 수 없습니다.",
          state: st.read_key ? "done" : "todo",
          status: st.read_key && st.exchange === "mock-upbit" ? `${exchangeDisplayName(st.exchange)}는 금고를 만들 때 자동 등록` : undefined,
          place: "cloud",
          action: btn(st.exchange === "mock-upbit" ? "상태 보기" : "키 등록", () => go("#/read-key")),
        }
      : { name: "잔고 보기 전용 키", why: "AI가 잔고·출금 상태를 볼 때 씁니다.", state: "skip", status: "모의 거래소에서는 필요 없음", cexOnly: true },
    {
      name: "AI 연결 (PC)",
      why: "PC의 claude.ai에 elysia AID를 추가하면 AI가 승인 요청을 만들 수 있습니다.",
      state: st.ai_clients > 0 ? "done" : "todo",
      status: st.ai_clients > 0 ? `${st.ai_clients}개 연결됨` : undefined,
      action: btn("AI 연결 방법 보기", () => go("#/connect-ai")),
    },
    st.exchange === "none"
      ? { name: "출금 허용 주소", why: "", state: "skip", cexOnly: true }
      : st.exchange === "mock"
      ? { name: "출금 허용 주소", why: "실제 MEXC에서는 주소록 주소를 출금 허용 목록에 넣고 약 24시간 기다려야 출금할 수 있습니다.", state: "skip", status: "모의 거래소에서는 필요 없음" }
      : st.exchange === "mock-upbit"
      ? {
          name: "출금 허용 주소",
          why: `${exchangeDisplayName(st.exchange)}는 출금 허용 주소로 등록한 지갑으로만 출금됩니다.`,
          state: "skip",
          status: `${exchangeDisplayName(st.exchange)}는 금고를 만들 때 자동 등록`,
        }
      : st.whitelist_wait_hours === null
      ? {
          name: "출금 화이트리스트",
          why: "MEXC에서 주소록 주소를 화이트리스트로 지정하고 화이트리스트 기능을 켜야 출금할 수 있습니다. 서버는 주소 등록만 확인할 수 있어 지정·켜기는 직접 확인해 주세요.",
          state: "todo",
          action: btn("지정·기능 켜기를 마쳤어요", async () => {
            await api.markWhitelistRegistered();
            refresh();
          }),
        }
      : {
          name: "출금 화이트리스트",
          why: "화이트리스트 지정 후 약 24시간은 출금이 제한됩니다.",
          state: st.whitelist_wait_hours > 0 ? "wait" : "done",
          status: st.whitelist_wait_hours > 0 ? `약 ${st.whitelist_wait_hours}시간 남음` : undefined,
        },
  ];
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
    h("h2", {}, "준비 상태 ", h("span", { class: "badge" }, `${done}/${counted.length}`)),
    accountLine(st.account),
    // 연결 직후 계정 혼동 확인: 어떤 AI가 이 계정에 연결됐는지 이름으로 보여 준다
    connectedAiLine(st.ai_client_names, st.ai_clients),
    !st.account.name && h("p", { class: "small" }, "계정 이름이 없어 PC 로그인 때 폰의 선택 창에서 구분하기 어렵습니다. ", h("button", { class: "link", onclick: () => go("#/settings") }, "이름 정하기")),
    next
      ? h("p", { class: "next-hint" }, "다음 할 일: ", h("strong", {}, next.name))
      : done === counted.length
      ? h("div", { class: "next-hint" }, h("p", { class: "ok" }, "준비 완료"), firstPromptBox(st.exchange))
      : h("p", { class: "next-hint muted" }, "기다리는 항목이 끝나면 준비가 완료됩니다."),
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
