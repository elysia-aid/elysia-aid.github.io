import { PhoenixHandoffCode, type PhoenixHandoffView } from "@elysia-aid/shared";
import { h, mount, errorText } from "../dom.js";
import { discoverWalletStandard, type MainWallet, type MainWalletConnector } from "../solana/wallet-standard.js";
import { describeHandoff, handoffMismatch, runHandoff, type HandoffExpected } from "../phoenix/flow.js";
import type { PhoenixHandoffApi } from "../phoenix/api.js";
import { buildFooter } from "./home.js";

/**
 * 화면 #/phoenix-pc/<코드>: PC에서 Phoenix 위임 설정·해지(사용자 결정 2026-12-07: 위임 설정은 PC에서).
 * 이 화면은 금고 계정·패스키·키 없이 연다. 폰 금고가 생체 인증 뒤 정한 위임 내용(1회용 코드)에 메인 지갑 서명만 붙인다.
 * 위임 키는 여기 없다(폰에만 있다). 메시지는 이 화면이 shared 함수로 직접 만들고, 서버는 다시 만들어 비교한 뒤 보낸다.
 */
export async function renderPhoenixPc(root: HTMLElement, code: string, expected: HandoffExpected, api: PhoenixHandoffApi, opts: { win?: Window } = {}): Promise<void> {
  const win = opts.win ?? window;
  const body = h("div", {});
  const walletArea = h("div", {});
  const out = h("p", { class: "small", role: "status" });
  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, "Phoenix 위임(PC)")),
    h("section", { class: "card" },
      h("p", { class: "warn" }, "Solana 메인넷 · 실제 자금입니다. 폰 금고에서 받은 주소로만 여세요."),
      h("p", { class: "muted small" }, "이 화면은 위임 설정·해지 하나에 메인 지갑 서명만 붙입니다. 주문·출금·이체는 만들지 않고, 위임 키는 폰에만 있습니다."),
      body),
    h("section", { class: "card" }, h("h2", {}, "메인 솔라나 지갑"), walletArea),
    out,
    // 금고 홈과 같은 build 꼬리말(#124): PC에서 연 화면이 어느 빌드인지 폰과 맞춰 본다
    buildFooter(),
  );
  if (!PhoenixHandoffCode.safeParse(code).success) {
    body.replaceChildren(h("p", { class: "bad" }, "주소가 올바르지 않습니다. 폰 금고에서 다시 만드세요."));
    return;
  }
  let view: PhoenixHandoffView;
  try {
    view = await api.view(code);
  } catch (e) {
    body.replaceChildren(h("p", { class: "bad" }, errorText(e)));
    return;
  }
  const v = view;
  // 폰이 주소 조각으로 넘긴 값(서버를 거치지 않음)과 다르면 아무것도 서명하지 않는다
  const mismatch = handoffMismatch(v, expected);
  if (mismatch) {
    body.replaceChildren(h("p", { class: "bad", id: "phoenix-pc-mismatch" }, mismatch));
    return;
  }
  let wallet: MainWallet | null = null;
  let done = false;
  body.replaceChildren(
    h("p", {}, v.kind === "delegate" ? "위임 설정 요청입니다." : "위임 해지 요청입니다."),
    h("p", { class: "warn" }, "이 주소를 직접 폰 금고에서 받은 것이 아니면 서명하지 마세요. 서명 전에 아래 \"새 위임 키\"가 폰 금고 ② 화면의 위임 공개키와 같은지 직접 비교하세요."),
    h("dl", { class: "kv" }, ...describeHandoff(v).flatMap(([k, val]) => [h("dt", {}, k), h("dd", { class: "mono" }, val)])),
    h("p", { class: "muted small" }, `${new Date(v.expires_at).toLocaleTimeString()}까지 유효합니다.`),
  );

  const sendButton = (): HTMLElement =>
    h("button", {
      id: "phoenix-pc-send",
      onclick: async () => {
        if (!wallet || done) return;
        try {
          out.textContent = "";
          const r = await runHandoff(code, v, expected, wallet, api);
          done = true;
          walletArea.replaceChildren(
            h("p", { class: r.status === "sent" ? "ok" : "bad" }, r.status === "sent" ? "지갑이 보냈습니다(아직 체인 확정 전). 폰 금고 ④ 탐침으로 R1이 통과하는지 확인하세요." : `보내지 못했습니다: ${r.detail ?? r.status}`),
            ...(r.tx_signature ? [h("p", { class: "mono small" }, `트랜잭션: ${r.tx_signature}`)] : []),
          );
        } catch (e) {
          out.textContent = errorText(e);
        }
      },
    }, "지갑으로 서명하고 보내기");

  const drawWallet = (connectors: MainWalletConnector[]) => {
    if (done) return;
    if (wallet) {
      const w = wallet;
      walletArea.replaceChildren(
        h("p", {}, "연결됨: ", h("span", { class: "mono" }, w.address), ` (${w.walletName})`),
        w.address !== v.authority
          ? h("p", { class: "bad" }, "이 지갑은 폰 금고에서 정한 메인 지갑이 아닙니다. 맞는 지갑으로 다시 연결하세요.")
          : !w.signTransaction && !w.signAndSendTransaction
            ? h("p", { class: "bad" }, "이 지갑은 트랜잭션 서명을 지원하지 않습니다.")
            : sendButton(),
      );
      return;
    }
    walletArea.replaceChildren(
      connectors.length === 0
        ? h("p", { class: "muted small" }, "이 브라우저에서 솔라나 지갑을 찾지 못했습니다. 지갑 확장 프로그램이 있는 브라우저에서 여세요.")
        : h("div", {}, ...connectors.map((c) =>
            h("button", {
              class: "secondary",
              onclick: async () => {
                try {
                  wallet = await c.connect();
                  drawWallet(connectors);
                } catch (e) {
                  out.textContent = errorText(e);
                }
              },
            }, `${c.name} 연결`))),
    );
  };
  const discovery = discoverWalletStandard(win, (cs) => drawWallet(cs));
  win.addEventListener("hashchange", () => discovery.stop(), { once: true });
  drawWallet(discovery.connectors());
}
