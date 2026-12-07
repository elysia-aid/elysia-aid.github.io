import { PHOENIX_MAINNET_TABLE, type PhantomRedirectParams, type PhoenixMainnetTable } from "@elysia-aid/shared";
import { h, mount, errorText } from "../dom.js";
import type { VaultRecord } from "../envelope.js";
import { unb64u } from "../b64.js";
import { evaluatePrf } from "../passkey.js";
import type { PhoenixApi } from "../phoenix/api.js";
import { finishPhantomReturn, idbPhantomStore, sweepPhantomPending, takeRelayedResponse, type PhantomDeps, type PhantomReturnResult, type PhantomStore } from "../phoenix/phantom-flow.js";
import { phoenixKeyBinding } from "../phoenix/sealed-key.js";
import { depositPhantomResponse, type PhantomRelayApi } from "../solana/phantom-relay-api.js";
import { loadPhoenixDelegateKey, loadPhoenixLedger } from "../store.js";

/**
 * Phantom에서 돌아온 뒤(이슈 #104).
 * - renderPhantomRelayDrop: 이 저장소에 그 요청이 없을 때(iPhone에서 홈 화면 앱 대신 Safari로 열림). 응답을 **풀지 않고** 서버 중계에 맡기고
 *   "금고 앱으로 돌아가세요"만 보여 준다(사용자 결정 2026-12-07). 이 페이지는 금고 기록·키를 읽지 않는다.
 * - renderPhantomReturn: 요청을 보낸 금고(같은 앱으로 돌아옴, 또는 홈 화면 앱이 중계에서 받음). 생체 인증 뒤 응답을 풀고 검사해 마무리한다.
 */

/**
 * 앱을 열 때 Phantom이 돌려보낸 응답을 어디로 보낼지: 이 저장소의 기다리는 요청과 ID가 같으면 바로 마무리(direct),
 * 아니면(요청이 없거나 다른 요청 — iPhone에서 Safari로 열림) 풀지 않고 서버 중계에 맡긴다(relay). 저장소에서 읽는 것은 기다리는 요청의 ID뿐이다.
 */
export function phantomRedirectRoute(requestId: string, pending: { id: string } | null): "direct" | "relay" {
  return pending !== null && pending.id === requestId ? "direct" : "relay";
}

export function renderPhantomRelayDrop(root: HTMLElement, requestId: string, params: PhantomRedirectParams, serverOrigin: string, fetchImpl?: typeof fetch): Promise<void> {
  const status = h("p", { id: "phantom-drop-status" }, "응답을 금고 앱으로 넘기는 중입니다…");
  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, "Phantom 응답")),
    h("section", { class: "card" },
      status,
      h("p", { class: "muted small" }, "이 창에서는 응답 내용을 열지 않습니다. 암호화된 응답을 서버에 맡겼다가, 요청을 보낸 금고 앱이 받아서 직접 엽니다.")),
  );
  return depositPhantomResponse(serverOrigin, requestId, params, fetchImpl).then(
    () => {
      status.className = "ok";
      status.textContent = "넘겼습니다. 이 창을 닫고 홈 화면의 금고 앱으로 돌아가세요. 금고 앱에서 \"응답 받아 마무리\"를 누르면 이어집니다.";
    },
    (e) => {
      status.className = "bad";
      status.textContent = `응답을 넘기지 못했습니다(만료됐거나 이미 넘겼을 수 있습니다): ${errorText(e)} 금고 앱으로 돌아가 처음부터 다시 하세요.`;
    },
  );
}

/** 홈 카드: Phantom 응답을 기다리는 요청이 있으면 보인다 */
export async function phantomPendingCard(go: (r: string) => void, store: PhantomStore = idbPhantomStore(), now: () => number = Date.now): Promise<HTMLElement | null> {
  // 만료된 요청은 여기서도 정리한다(주문이면 예약한 하루 사용량을 돌려준다)
  const s = await sweepPhantomPending(store, now()).catch(() => ({ pending: null, refunded: null }));
  if (s.refunded) return h("section", { class: "card", id: "phantom-refunded" }, h("p", { class: "small" }, "만료된 Phantom 주문 요청을 정리하고 예약했던 하루 사용량을 돌려줬습니다."));
  const p = s.pending;
  if (!p) return null;
  return h("section", { class: "card", id: "phantom-pending" },
    h("h2", {}, "Phantom 응답 기다리는 중"),
    h("p", { class: "small" }, "Phantom에서 서명하고 돌아왔으면 마무리하세요."),
    h("button", { onclick: () => go("#/phantom-return") }, "열기"));
}

function describe(r: PhantomReturnResult): HTMLElement[] {
  switch (r.kind) {
    case "connected":
      return [h("p", { class: "ok" }, "Phantom을 연결했습니다: ", h("span", { class: "mono" }, r.address))];
    case "disconnected":
      return [h("p", { class: "ok" }, "Phantom 연결을 해제했습니다.")];
    case "phoenix-delegate": {
      const s = r.send;
      return [
        h("p", { class: s.status === "sent" ? "ok" : "bad" }, s.status === "sent" ? `${r.plan_kind === "delegate" ? "위임 설정" : "위임 해지"}을 보냈습니다(아직 체인 확정 전). Phoenix 화면 ④ 탐침으로 확인하세요.` : `보내지 못했습니다: ${s.detail ?? s.status}`),
        ...(s.tx_signature ? [h("p", { class: "mono small" }, `트랜잭션: ${s.tx_signature}`)] : []),
      ];
    }
    case "phoenix-order": {
      const s = r.result.send;
      return [
        h("p", { class: s.status === "sent" ? "ok" : "bad" }, s.status === "sent" ? "주문을 보냈습니다(체결 여부는 트랜잭션으로 확인)." : `보내지 못했습니다: ${s.detail ?? s.status}`),
        ...(s.tx_signature ? [h("p", { class: "mono small" }, `트랜잭션: ${s.tx_signature}`)] : []),
        h("p", { class: "muted small" }, `받은 슬롯 ${r.result.slot}, 만료 슬롯 ${r.result.lastValidSlot}`),
      ];
    }
  }
}

export interface PhantomReturnOptions {
  store?: PhantomStore;
  unlock?: () => Promise<BufferSource>;
  table?: PhoenixMainnetTable | null;
  now?: () => number;
  base?: string;
}

/** direct: 같은 앱으로 바로 돌아온 응답(주소 쿼리에서 읽음). 없으면 중계에서 받는다 */
export async function renderPhantomReturn(
  root: HTMLElement,
  go: (r: string) => void,
  record: VaultRecord,
  api: PhoenixApi,
  relay: PhantomRelayApi | null,
  direct: { requestId: string; params: PhantomRedirectParams } | null,
  opts: PhantomReturnOptions = {},
): Promise<void> {
  const store = opts.store ?? idbPhantomStore();
  const unlock = opts.unlock ?? (() => evaluatePrf(record.credential_id, unb64u(record.prf_salt), record.meta.rp_id));
  const now = opts.now ?? Date.now;
  const table = opts.table === undefined ? PHOENIX_MAINNET_TABLE : opts.table;
  const base: PhantomDeps = { store, binding: phoenixKeyBinding(record), base: opts.base ?? `${location.origin}${location.pathname}`, relay, now };
  // 만료된 요청은 먼저 정리한다(주문이면 예약한 하루 사용량을 돌려준다)
  const swept = await sweepPhantomPending(store, now());
  const pending = swept.pending;
  const body = h("div", {});
  const out = h("p", { class: "small", role: "status", id: "phantom-return-status" }, swept.refunded ? "만료된 Phantom 주문 요청을 정리하고 예약했던 하루 사용량을 돌려줬습니다." : "");
  let incoming = direct;
  let finished = false;
  let running = false;
  const finishButton = h("button", { id: "phantom-finish", onclick: () => void finishOnce() }, "생체 인증 후 응답 받아 마무리") as HTMLButtonElement;

  /** 실행 중에는 다시 누를 수 없다(버튼도 막는다) */
  const finishOnce = async () => {
    if (running || finished) return;
    running = true;
    finishButton.disabled = true;
    try {
      await finish();
    } finally {
      running = false;
      finishButton.disabled = finished;
    }
  };

  const finish = async () => {
    out.textContent = "";
    if (!pending) return;
    // 중계에서 새로 맡겨진 응답을 받아 기다리는 요청에 붙여 둔다(바로 돌아온 응답은 마무리 때 붙인다)
    if (!incoming && pending.relayed) {
      try {
        await takeRelayedResponse(base);
      } catch (e) {
        // 받기 실패는 다시 눌러 볼 수 있다(기다리는 요청은 그대로). 이미 받아 둔 응답이 있으면 그것으로 이어 간다
        out.textContent = `서버에서 응답을 받지 못했습니다: ${errorText(e)}`;
      }
    }
    const cur = await store.loadPending().catch(() => null);
    if (!incoming && !(cur?.candidates ?? []).length) {
      out.textContent = "아직 응답이 없습니다. Phantom에서 서명한 뒤 Safari에 \"금고 앱으로 돌아가세요\"가 보이면 다시 누르세요.";
      return;
    }
    const fresh = incoming;
    incoming = null;
    try {
      const res = await finishPhantomReturn(pending.id, fresh ? fresh.params : null, {
        ...base,
        unlock,
        api,
        key: await loadPhoenixDelegateKey(),
        table,
        ledger: loadPhoenixLedger,
      });
      finished = true;
      body.replaceChildren(...describe(res), h("button", { onclick: () => go("#/phoenix") }, "Phoenix 화면으로"));
    } catch (e) {
      // 요청이 남아 있으면(맞지 않는 응답을 버림, 생체 인증 취소, 확인할 수 없는 거절 응답) 다시 누를 수 있다
      if (await store.loadPending().catch(() => null)) {
        out.textContent = errorText(e);
        return;
      }
      // 요청을 가져간 뒤(또는 만료로 정리된 뒤) 실패하면 처음부터 다시 한다
      finished = true;
      body.replaceChildren(h("p", { class: "bad" }, `${errorText(e)}`), h("p", { class: "muted small" }, "이 요청은 다시 쓸 수 없습니다. Phoenix 화면에서 처음부터 다시 하세요."), h("button", { onclick: () => go("#/phoenix") }, "Phoenix 화면으로"));
    }
  };
  // 주문 요청은 버리지 않는다: 예약한 사용량은 만료 때 돌려준다(버리면 돌려줄 기록이 사라진다)
  const isOrder = pending?.purpose.kind === "phoenix-order";

  if (!pending) {
    body.replaceChildren(h("p", { class: "muted" }, "기다리는 Phantom 요청이 없습니다."), h("button", { onclick: () => go("#/phoenix") }, "Phoenix 화면으로"));
  } else {
    const what = pending.purpose.kind === "connect" ? "Phantom 연결" : pending.purpose.kind === "phoenix-delegate" ? "Phoenix 위임 설정·해지 서명" : pending.purpose.kind === "phoenix-order" ? "Phoenix 주문 수수료 서명" : "Phantom 연결 해제";
    body.replaceChildren(
      h("p", {}, `${what} 응답을 마무리합니다.`),
      h("p", { class: "muted small" }, direct ? "Phantom이 이 앱으로 돌려보낸 응답입니다." : "iPhone에서는 Phantom이 Safari로 돌아가므로, Safari가 서버에 맡긴 암호화된 응답을 받아 이 금고가 직접 엽니다."),
      h("p", { class: "muted small" }, "금고가 만든 트랜잭션과 바이트까지 같은지(명령·계정·수수료 지불자), 지갑 서명이 맞는지 확인한 뒤에만 보냅니다."),
      h("p", { class: "muted small" }, "받은 응답이 이 요청과 맞지 않으면 그 응답만 버리고 요청은 남겨 둡니다(진짜 응답을 계속 받을 수 있습니다)."),
      finishButton,
      ...(isOrder
        ? [h("p", { class: "muted small", id: "phantom-order-expiry" }, `주문 요청은 ${new Date(pending.expires_at).toLocaleTimeString()}까지 기다립니다. 그때까지 마무리하지 않으면 정리되고 예약했던 하루 사용량을 돌려줍니다.`)]
        : [
            h("button", {
              class: "secondary",
              onclick: async () => {
                await store.deletePending();
                go("#/phoenix");
              },
            }, "이 요청 버리기"),
          ]),
    );
  }
  mount(root, h("header", { class: "top" }, h("h1", {}, "Phantom 응답")), h("section", { class: "card" }, body), out);
}
