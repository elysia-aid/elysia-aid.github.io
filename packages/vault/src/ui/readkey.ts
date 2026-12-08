import { exchangeDisplayName, type ReadKeyRejectReason } from "@elysia-aid/shared";
import { h, mount, errorText } from "../dom.js";
import type { VaultApi } from "../api.js";
import { serverExchange, venueName } from "../server-env.js";

/**
 * MEXC 조회 키(D7) 등록 화면. 이 키는 금고에 저장하지 않고 서버로만 보낸다.
 * 서버가 부작용 없는 호출로 권한을 탐침해 거래·출금 권한이 있으면 거부한다.
 * IP 바인딩은 API로 확인할 수 없어 사용자 확인을 받는다.
 */
export const READ_KEY_REASON: Record<ReadKeyRejectReason, string> = {
  invalid_key: "키가 올바르지 않습니다. Access Key와 Secret Key를 다시 확인하세요.",
  ip_not_allowed: "이 키에 바인딩된 IP가 AID 서버 IP와 다릅니다. MEXC에서 IP 설정을 확인하세요.",
  read_failed: "이 키로 잔고를 읽을 수 없습니다. Spot → Account → View Account Details를 켜서 새로 만드세요.",
  withdraw_read_failed: "이 키로 출금 기록을 읽을 수 없습니다. Spot → Withdraw → View Deposit/Withdrawal Details를 켜서 새로 만드세요.",
  has_trade_permission: "이 키에 거래 권한(Spot → Trade)이 있습니다. 서버에는 읽기 전용 키만 둘 수 있습니다. View 항목만 켜서 새로 만드세요.",
  has_withdraw_permission: "이 키에 출금 권한(Spot → Withdraw)이 있습니다. 서버에는 읽기 전용 키만 둘 수 있습니다. View 항목만 켜서 새로 만드세요.",
  probe_inconclusive: "권한을 확인하지 못했습니다(거래소 응답이 예상과 다름). 안전을 위해 등록하지 않았습니다. 잠시 후 다시 시도하세요.",
};

/** MEXC 조회 키 만드는 방법(설정 화면과 단계형 등록 1단계가 같이 쓴다, #45) */
export function mexcReadKeyGuide(): HTMLElement[] {
  return [
    h("p", { class: "muted small" }, "MEXC 앱·웹은 메뉴가 영어로 나올 수 있어, 괄호 안에 화면에 보이는 영어 이름을 함께 적었습니다."),
    h("ol", { class: "steps" },
      h("li", {}, "MEXC → 프로필 → API 관리(API Management) → API 키 만들기(Create API Key)"),
      h("li", {}, "\"보기\" 권한 3개만 켭니다: 계정 상세 보기(Account → View Account Details), 주문 내역 보기(Trade → View Order Details), 입출금 내역 보기(Withdraw → View Deposit/Withdrawal Details)"),
      h("li", {}, "나머지는 모두 끕니다: 계정 수정(Edit Account Info), 거래(Trade), 출금(Withdraw), 이체(Transfer), 선물·P2P(Futures·P2P) 전부"),
      h("li", {}, "허용 IP(IP 바인딩)에 AID 서버 주소를 넣습니다. 운영자가 알려 줍니다."),
      h("li", {}, "발급된 Access Key와 Secret Key를 아래에 붙여 넣습니다.")),
  ];
}

export async function renderReadKey(root: HTMLElement, api: VaultApi, go: (r: string) => void): Promise<void> {
  if (serverExchange() === "mock-upbit") return renderUpbitReadKey(root, api, go);
  // 거래소 연결이 없는 서버(#128): 조회 키를 받지 않는다(서버도 404). 실제 키를 넣는 칸을 보여 주지 않는다
  if (serverExchange() === "none") {
    return void mount(root,
      h("header", { class: "top" }, h("h1", {}, "잔고 보기 전용 키"), h("button", { class: "link", onclick: () => go("#/settings") }, "설정")),
      h("section", { class: "card", id: "read-key-none" }, h("p", {}, "이 서버는 거래소에 연결돼 있지 않아 조회 키를 받지 않습니다.")));
  }
  const ak = h("input", { autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "128" });
  const sk = h("input", { type: "password", autocomplete: "off", autocapitalize: "off", spellcheck: "false", maxlength: "256" });
  const ro = h("input", { type: "checkbox" });
  const ip = h("input", { type: "checkbox" });
  const out = h("div", {});
  const btn = h("button", {}, "서버에 등록 (권한 확인)");
  const statusBox = h("div", {});

  const showStatus = async () => {
    try {
      const s = await api.readKeyStatus();
      statusBox.replaceChildren(
        s.registered
          ? h("p", { class: "ok small" }, `등록됨: ${s.hint} · 확인 ${new Date(s.verified_at!).toLocaleString()}`)
          : h("p", { class: "muted small" }, "등록된 잔고 보기 전용 키가 없습니다."),
        s.registered ? h("button", { class: "danger", onclick: async () => { await api.deleteReadKey(); await showStatus(); } }, "키 삭제") : "",
      );
    } catch (e) {
      statusBox.replaceChildren(h("p", { class: "bad small" }, errorText(e)));
    }
  };

  btn.addEventListener("click", async () => {
    const access_key = ak.value.trim();
    const secret = sk.value.trim();
    if (!access_key || !secret) return void out.replaceChildren(h("p", { class: "bad" }, "두 값을 모두 입력하세요."));
    if (!ro.checked || !ip.checked) return void out.replaceChildren(h("p", { class: "bad" }, "두 항목을 확인하고 체크하세요."));
    btn.disabled = true;
    out.replaceChildren(h("p", { class: "muted" }, "서버가 권한을 확인하는 중…"));
    try {
      const r = await api.putReadKey({ access_key, secret, confirmed_read_only: true, confirmed_ip_bound: true });
      if (r.ok) {
        out.replaceChildren(h("p", { class: "ok" }, "잔고 보기 전용 키를 등록했습니다. 돈을 움직일 권한이 없는 것을 확인했습니다."));
        ak.value = "";
      } else {
        out.replaceChildren(h("p", { class: "bad" }, READ_KEY_REASON[r.reason]));
      }
    } catch (e) {
      out.replaceChildren(h("p", { class: "bad" }, errorText(e)));
    } finally {
      // 시크릿은 화면에 남기지 않는다
      sk.value = "";
      btn.disabled = false;
      await showStatus();
    }
  });

  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, "잔고 보기 전용 키"), h("button", { class: "link", onclick: () => go("#/settings") }, "설정")),
    h("section", { class: "card" },
      h("h2", {}, "MEXC 잔고 보기 전용 키"),
      h("p", {}, "AI가 잔고와 출금·주문 상태를 확인할 때 쓰는 키입니다. 이 키로는 돈을 움직일 수 없습니다."),
      ...mexcReadKeyGuide(),
      h("p", { class: "muted small" }, "이 키는 금고에 저장하지 않고 AID 서버로만 보냅니다. 서버는 암호화해 보관하고, 등록 전에 거래·출금 권한이 없는지 직접 확인합니다. 거래·출금 키는 이 폰 금고에만 있고 서버로 가지 않습니다."),
      h("label", {}, "Access Key"), ak,
      h("label", {}, "Secret Key"), sk,
      h("label", {}, ro, " \"보기\" 권한 3개만 켰습니다(거래·출금 꺼짐)"),
      h("label", {}, ip, " 허용 IP에 AID 서버 주소를 넣었습니다"),
      btn,
      out),
    h("section", { class: "card" }, h("h2", {}, "현재 상태"), statusBox),
  );
  await showStatus();
}

/**
 * 가상 업비트: 잔고 보기 전용 키는 금고를 만들 때 자동으로 등록한다(onboarding step4Upbit). 키 발급 안내가 필요 없다.
 * 입력 칸을 두지 않는다(실제 업비트 키를 가상 서버에 넣지 않게). 상태만 보여 준다.
 */
export async function renderUpbitReadKey(root: HTMLElement, api: VaultApi, go: (r: string) => void): Promise<void> {
  const statusBox = h("div", {}, h("p", { class: "muted small" }, "확인하는 중…"));
  const U = venueName("upbit");
  // 아래 "참고"는 나중에 연결할 실제 업비트(#12) 안내라 실제 거래소 이름을 쓴다
  const real = exchangeDisplayName("upbit");
  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, "잔고 보기 전용 키"), h("button", { class: "link", onclick: () => go("#/settings") }, "설정")),
    h("section", { class: "card" },
      h("h2", {}, `${U}: 발급할 필요 없음`),
      h("p", {}, `${U}는 등록 1단계(조회 키)에서 이 키를 자동으로 만들어 등록합니다. 거래소에서 키를 발급하거나 붙여 넣을 일이 없습니다.`),
      h("p", { class: "muted small" }, "이 키로 AI가 잔고를 보고, 출금 주소가 허용된 주소인지 서버가 대조합니다. 이 키로는 돈을 움직일 수 없습니다."),
      h("details", { class: "other" },
        h("summary", {}, `참고: 실제 ${real}라면`),
        h("ol", { class: "steps small" },
          h("li", {}, `${real} 웹 → 마이페이지 → Open API 관리`),
          h("li", {}, "권한은 \"자산조회\", \"주문조회\", \"출금조회\"만 체크합니다. \"주문하기\", \"출금하기\"는 체크하지 않습니다."),
          h("li", {}, "허용 IP 주소 칸에 AID 서버 주소(운영자가 알려 줌)를 넣고 발급받습니다."),
          h("li", {}, `실제 ${real} 연결은 아직 열리지 않았습니다. 지금은 이 단계를 하지 마세요.`)))),
    h("section", { class: "card" }, h("h2", {}, "현재 상태"), statusBox),
  );
  try {
    const s = await api.readKeyStatus();
    statusBox.replaceChildren(
      s.registered
        ? h("p", { class: "ok small" }, `등록됨 · 확인 ${new Date(s.verified_at!).toLocaleString()}`)
        // 시작 화면 버튼 이름을 그대로 가리킨다. 그 버튼은 언제나 가상 표시 이름이다(home.ts welcomeView, #22)
        : h("p", { class: "warn small" }, `등록된 키가 없습니다. 출금 요청을 만들려면 필요합니다. 설정 → 금고 삭제 후 "${exchangeDisplayName("mock-upbit")}로 시작하기"로 다시 등록하면 자동으로 등록됩니다.`),
    );
  } catch (e) {
    statusBox.replaceChildren(h("p", { class: "bad small" }, errorText(e)));
  }
}
