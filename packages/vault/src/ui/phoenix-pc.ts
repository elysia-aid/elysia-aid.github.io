import { PhoenixHandoffCode, type PhoenixHandoffView } from "@elysia-aid/shared";
import { h, mount, errorText } from "../dom.js";
import { discoverWalletStandard, type MainWallet, type MainWalletConnector } from "../solana/wallet-standard.js";
import { describeHandoff, handoffMismatch, runHandoff, type HandoffExpected } from "../phoenix/flow.js";
import type { PhoenixHandoffApi } from "../phoenix/api.js";
import { buildFooter } from "./home.js";
import { t, fmtTime } from "../i18n/index.js";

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
    h("header", { class: "top" }, h("h1", {}, t("phx.pc.title"))),
    h("section", { class: "card" },
      h("p", { class: "warn" }, t("phx.pc.warn")),
      h("p", { class: "muted small" }, t("phx.pc.scope")),
      body),
    h("section", { class: "card" }, h("h2", {}, t("phx.pc.walletTitle")), walletArea),
    out,
    // 금고 홈과 같은 build 꼬리말(#124): PC에서 연 화면이 어느 빌드인지 폰과 맞춰 본다
    buildFooter(),
  );
  if (!PhoenixHandoffCode.safeParse(code).success) {
    body.replaceChildren(h("p", { class: "bad" }, t("phx.pc.badCode")));
    return;
  }
  let view: PhoenixHandoffView;
  try {
    view = await api.view(code);
  } catch (e) {
    // 서버가 준 오류 문구일 수 있다(그대로 보인다)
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
    h("p", {}, v.kind === "delegate" ? t("phx.pc.kindDelegate") : t("phx.pc.kindRevoke")),
    h("p", { class: "warn" }, t("phx.pc.verifyWarn")),
    h("dl", { class: "kv" }, ...describeHandoff(v).flatMap(([k, val]) => [h("dt", {}, k), h("dd", { class: "mono" }, val)])),
    h("p", { class: "muted small" }, t("phx.pc.validUntil", { time: fmtTime(v.expires_at) })),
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
            // r.detail은 서버가 준 문구다
            h("p", { class: r.status === "sent" ? "ok" : "bad" }, r.status === "sent" ? t("phx.pc.sent") : t("phx.common.sendFailed", { detail: r.detail ?? r.status })),
            ...(r.tx_signature ? [h("p", { class: "mono small" }, t("phx.common.tx", { sig: r.tx_signature }))] : []),
          );
        } catch (e) {
          out.textContent = errorText(e);
        }
      },
    }, t("phx.common.signAndSend"));

  const drawWallet = (connectors: MainWalletConnector[]) => {
    if (done) return;
    if (wallet) {
      const w = wallet;
      walletArea.replaceChildren(
        h("p", {}, t("phx.common.connected"), h("span", { class: "mono" }, w.address), ` (${w.walletName})`),
        w.address !== v.authority
          ? h("p", { class: "bad" }, t("phx.pc.wrongWallet"))
          : !w.signTransaction && !w.signAndSendTransaction
            ? h("p", { class: "bad" }, t("phx.pc.noSignTx"))
            : sendButton(),
      );
      return;
    }
    walletArea.replaceChildren(
      connectors.length === 0
        ? h("p", { class: "muted small" }, t("phx.pc.noWallet"))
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
            }, t("phx.common.connectWallet", { name: c.name })))),
    );
  };
  const discovery = discoverWalletStandard(win, (cs) => drawWallet(cs));
  win.addEventListener("hashchange", () => discovery.stop(), { once: true });
  drawWallet(discovery.connectors());
}
