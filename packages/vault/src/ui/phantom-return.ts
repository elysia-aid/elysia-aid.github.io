import { PHOENIX_MAINNET_TABLE, type PhantomRedirectParams, type PhoenixMainnetTable } from "@elysia-aid/shared";
import { h, mount, errorText } from "../dom.js";
import type { VaultRecord } from "../envelope.js";
import { unb64u } from "../b64.js";
import { evaluatePrf } from "../passkey.js";
import type { PhoenixApi } from "../phoenix/api.js";
import {
  checkPhantomArrival,
  discardPhantomRequest,
  finishPhantomReturn,
  idbPhantomStore,
  sweepPhantomPending,
  takeRelayedResponse,
  type PhantomArrival,
  type PhantomDeps,
  type PhantomReturnResult,
  type PhantomStore,
} from "../phoenix/phantom-flow.js";
import { reviewOrder, type OrderReview } from "../phoenix/flow.js";
import { phoenixKeyBinding } from "../phoenix/sealed-key.js";
import { depositPhantomResponse, type PhantomRelayApi } from "../solana/phantom-relay-api.js";
import { loadPhoenixDelegateKey, loadPhoenixLedger } from "../store.js";

/**
 * Phantom에서 돌아온 뒤(이슈 #104).
 * - renderPhantomRelayDrop: 이 저장소에 그 요청이 없을 때(iPhone에서 홈 화면 앱 대신 Safari로 열림). 응답을 **풀지 않고** 서버 중계에 맡기고
 *   "금고 앱으로 돌아가세요"만 보여 준다(사용자 결정 2026-12-07). 이 페이지는 금고 기록·키를 읽지 않는다.
 * - renderPhantomReturn: 요청을 보낸 금고(같은 앱으로 돌아옴, 또는 홈 화면 앱이 중계에서 받음). 생체 인증 뒤 응답을 풀고 검사해 마무리한다.
 * - shareDirectResponse(#119): 같은 저장소로 돌아온 응답도 중계에 맡긴다(Android에서 Chrome 탭으로 돌아와도 설치 앱이 받게).
 */

/** 마무리 화면의 주문 내용(실제 모드 표시 + 금고가 params에서 만든 값). 검토할 수 없으면 그렇다고만 보인다(마무리에서 다시 검사해 막는다) */
function orderLines(rev: OrderReview | null): HTMLElement[] {
  if (!rev) return [h("p", { class: "bad small", id: "phantom-order-summary" }, "주문 내용을 읽지 못했습니다. 보내지 않습니다.")];
  return [
    h("p", { class: "warn" }, "실제 모드 · 메인넷 · 실제 자금"),
    h("dl", { class: "kv", id: "phantom-order-summary" }, ...rev.lines.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])),
  ];
}

/**
 * 앱을 열 때 Phantom이 돌려보낸 응답을 어디로 보낼지: 이 저장소의 기다리는 요청과 ID가 같으면 바로 마무리(direct),
 * 아니면(요청이 없거나 다른 요청 — iPhone에서 Safari로 열림) 풀지 않고 서버 중계에 맡긴다(relay). 저장소에서 읽는 것은 기다리는 요청의 ID뿐이다.
 */
export function phantomRedirectRoute(requestId: string, pending: { id: string } | null): "direct" | "relay" {
  return pending !== null && pending.id === requestId ? "direct" : "relay";
}

/**
 * 이 저장소에서 바로 마무리할 수 있는 응답(direct)도 서버 중계에 맡긴다(#119). Android에서 Phantom이 설치 앱이 아니라 Chrome 탭으로
 * 돌려보내면, 그 탭은 설치 앱과 저장소를 공유해 direct로 판단하지만 사용자는 설치 앱에서 기다린다. 그래서:
 * - 기다리는 요청에 받은 응답을 후보로 붙여 둔다(검사 전. 저장소를 공유하는 설치 앱의 자동 확인이 곧바로 본다)
 * - 중계에 등록한 요청이면 암호문을 **풀지 않고** 그대로 맡긴다(기존 중계 규칙: 요청당 맡기기 상한, 받기 1회)
 * 둘 다 실패해도 이 창에서 마무리할 수 있다. 같은 요청을 두 창이 마무리해도 기다리는 요청을 원자적으로 가져간 쪽만 보낸다(claimPending).
 * 돌려주는 값: 중계에 맡겼는지(true), 맡기지 않았는지(중계 등록이 없는 요청 — 해제 등, null), 실패했는지(false)
 */
export async function shareDirectResponse(
  requestId: string,
  params: PhantomRedirectParams,
  pending: { id: string; relayed: boolean } | null,
  store: Pick<PhantomStore, "addCandidates">,
  serverOrigin: string,
  fetchImpl?: typeof fetch,
  timeoutMs = SHARE_TIMEOUT_MS,
): Promise<boolean | null> {
  if (!pending || pending.id !== requestId) return false;
  await store.addCandidates(requestId, [params]).catch(() => null);
  if (!pending.relayed) return null;
  // 맡기기가 늦어도 화면을 오래 막지 않는다(주문은 약 1분 안에 마무리해야 한다, 리뷰 2회차). 시간이 지나면 "넘기지 못함"으로 보고 이 창에서 이어 간다
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const sent = depositPhantomResponse(serverOrigin, requestId, params, fetchImpl).then(
    () => true,
    () => false,
  );
  try {
    return await Promise.race([sent, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** 바로 돌아온 응답을 중계에 맡길 때 기다리는 최대 시간 */
export const SHARE_TIMEOUT_MS = 3000;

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
      status.textContent = "넘겼습니다. 이 창을 닫고 홈 화면의 금고 앱으로 돌아가세요. 금고 앱의 \"Phantom 응답\" 화면이 자동으로 받으면 마무리 버튼을 한 번 누르세요(주문이면 그때 지문 한 번).";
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
  /** 자동 확인 간격(ms, #119). 0이면 자동 확인하지 않는다 */
  pollMs?: number;
  /** 바로 돌아온 응답을 서버 중계에 맡겼는지(shareDirectResponse 결과: true 맡김, false 실패, null 중계 없는 요청) */
  shared?: boolean | null;
  /** 설치한 앱이 아니라 브라우저 탭에서 열렸는지(안내 문구만 바꾼다) */
  inBrowserTab?: boolean;
}

/** 기다림 화면의 자동 확인 간격(#119). 서버 중계 받기 제한(기기 토큰 기준 분당 60회, 등록과 함께)보다 넉넉히 낮다 */
export const PHANTOM_POLL_MS = 3000;

/**
 * direct: 같은 저장소로 바로 돌아온 응답(주소 쿼리에서 읽음). 없으면 중계에서 받는다.
 * 기다리는 동안 몇 초마다 자동으로 중계를 확인하고(생체 인증 없음), 응답이 도착하면 "생체 인증 후 마무리"를 한 번 누르게 한다(#119).
 * (WebAuthn은 사용자 동작 없이 부르면 iPhone에서 막히므로 생체 인증을 자동으로 띄우지 않는다)
 */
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
  /** 자동 확인 상태(#119). 응답이 도착했거나 요청이 사라지면 멈추고, 마무리가 실패해 요청이 남으면 다시 돈다 */
  const wait = h("p", { class: "muted small", id: "phantom-wait-status", role: "status" }, "");
  let incoming = direct;
  let finished = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const pollMs = opts.pollMs ?? PHANTOM_POLL_MS;
  const isOrder = pending?.purpose.kind === "phoenix-order";
  // 금고 생체 인증은 주문의 위임 키를 풀 때만 한다(#123). 연결·위임 설정/해지·해제는 응답 검사만 하고 마무리한다
  const finishLabel = isOrder ? "응답 확인 후 지문 한 번으로 보내기" : "응답 받아 마무리";
  const finishButton = h("button", { id: "phantom-finish", onclick: () => void finishOnce() }, finishLabel) as HTMLButtonElement;
  const discardButton = h("button", { class: "secondary", id: "phantom-discard", onclick: () => void discard() }, pending?.purpose.kind === "phoenix-order" ? "이 요청 버리기(예약한 하루 사용량 돌려받기)" : "이 요청 버리기") as HTMLButtonElement;
  const backButton = () => h("button", { onclick: () => go("#/phoenix") }, "Phoenix 화면으로");

  /** 이 화면이 아직 보이고 끝나지 않았는지(다른 화면으로 가면 root의 내용이 바뀌어 자동 확인이 멈춘다) */
  const alive = () => !finished && root.contains(body);
  const stopPolling = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const schedule = () => {
    if (timer === null && pollMs > 0 && alive()) timer = setTimeout(() => void poll(), pollMs);
  };
  const showArrived = () => {
    wait.className = "ok small";
    wait.textContent = isOrder ? "Phantom 응답이 도착했습니다. 아래 버튼을 누르면 응답을 확인한 뒤 지문 한 번으로 주문을 보냅니다." : "Phantom 응답이 도착했습니다. 아래 버튼을 눌러 마무리하세요.";
  };
  /** 요청이 이 저장소에서 사라짐: 다른 창(예: Chrome 탭)이 먼저 마무리했거나, 버렸거나, 만료됐다 */
  const showGone = (refunded: string | null) => {
    finished = true;
    stopPolling();
    body.replaceChildren(
      h("p", { class: "muted", id: "phantom-gone" }, refunded ? "Phantom 요청이 만료돼 정리했고, 예약했던 하루 사용량을 돌려줬습니다." : "이 요청은 더 기다리지 않습니다(다른 창에서 마무리했거나, 버렸거나, 만료됐습니다). 결과는 Phoenix 화면에서 확인하세요."),
      backButton(),
    );
  };
  /** 생체 인증 없이 확인만 한다: 중계에서 받아 후보로 붙이고, 후보가 생기면 멈춘다 */
  const poll = async () => {
    timer = null;
    if (!pending || !alive() || running) return schedule();
    let s: PhantomArrival;
    try {
      s = await checkPhantomArrival(base, pending.id);
    } catch (e) {
      if (!alive()) return;
      // 서버에 이 요청이 없음(서버 재시작으로 메모리 중계가 사라짐, 만료): 더 받을 수 없으니 확인을 멈추고 처음부터 다시 하라고 알린다
      if ((e as { status?: unknown }).status === 404) {
        stopPolling();
        wait.className = "bad small";
        wait.textContent = "서버가 이 요청을 더 이상 갖고 있지 않습니다(서버 재시작 또는 만료). 이미 받아 둔 응답이 없다면 이 요청을 버리고 처음부터 다시 하세요.";
        return;
      }
      wait.className = "muted small";
      wait.textContent = `서버에서 응답을 확인하지 못했습니다(${errorText(e)}). 잠시 뒤 다시 확인합니다.`;
      return schedule();
    }
    // 확인하는 동안 마무리를 시작했거나 끝났으면 화면을 건드리지 않는다(마무리 쪽이 결과를 보인다)
    if (!alive() || running) return schedule();
    if (s.state === "gone") return showGone(s.refunded);
    if (s.state === "arrived") return showArrived();
    wait.className = "muted small";
    wait.textContent =
      s.state === "rejected"
        ? `Phantom에서 거절했다는 응답(코드 ${s.code})이 왔습니다. 확인할 수 없는 값이라 요청은 남겨 두었습니다. Phantom에서 다시 서명하면 자동으로 이어지고, 그만두려면 이 요청을 버리세요.`
        : "Phantom 응답을 기다리는 중입니다. 몇 초마다 자동으로 확인합니다(버튼을 누르지 않아도 됩니다).";
    schedule();
  };

  /** 실행 중에는 다시 누를 수 없다(버튼도 막는다). 끝나지 않았으면(요청이 남음) 자동 확인을 다시 시작한다 */
  const finishOnce = async () => {
    if (running || finished) return;
    running = true;
    stopPolling();
    finishButton.disabled = true;
    discardButton.disabled = true;
    try {
      await finish();
    } finally {
      running = false;
      finishButton.disabled = finished;
      discardButton.disabled = finished;
      if (!finished) {
        wait.textContent = "";
        schedule();
      }
    }
  };

  /**
   * 이 요청 버리기(#119). 주문이면 만료 정리와 같은 규칙으로 예약한 하루 사용량을 돌려준다(기록은 금액 0으로 남아 같은 승인에는 다시 서명하지 않는다).
   * 다른 창이 먼저 가져갔으면(보내는 중) 버리지 않는다. 생체 인증은 묻지 않는다: 버리면 서명·전송할 길이 없어질 뿐 돈이 움직이지 않는다.
   */
  const discard = async () => {
    if (!pending || running || finished) return;
    stopPolling();
    finished = true;
    const r = await discardPhantomRequest(store, pending.id).catch(() => ({ discarded: false, refunded: null }));
    body.replaceChildren(
      h("p", { id: "phantom-discarded", class: r.discarded ? "ok" : "muted" },
        r.discarded
          ? r.refunded
            ? "요청을 버리고 예약했던 하루 사용량을 돌려줬습니다. 이 주문은 다시 서명하지 않으니 새 승인 요청을 받으세요."
            : "요청을 버렸습니다."
          : "이 요청은 이미 처리됐거나 정리됐습니다(다른 창에서 마무리했을 수 있습니다)."),
      backButton(),
    );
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
      out.textContent = "아직 응답이 없습니다. Phantom에서 서명하고 돌아오면 이 화면이 자동으로 확인합니다.";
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
      body.replaceChildren(...describe(res), backButton());
    } catch (e) {
      // 요청이 남아 있으면(맞지 않는 응답을 버림, 주문의 생체 인증 취소, 확인할 수 없는 거절 응답) 다시 누를 수 있다
      if (await store.loadPending().catch(() => null)) {
        out.textContent = errorText(e);
        return;
      }
      // 요청을 가져간 뒤(또는 만료로 정리된 뒤) 실패하면 처음부터 다시 한다
      finished = true;
      body.replaceChildren(h("p", { class: "bad" }, `${errorText(e)}`), h("p", { class: "muted small" }, "이 요청은 다시 쓸 수 없습니다. Phoenix 화면에서 처음부터 다시 하세요."), backButton());
    }
  };

  if (!pending) {
    body.replaceChildren(h("p", { class: "muted" }, "기다리는 Phantom 요청이 없습니다."), backButton());
  } else {
    const what = pending.purpose.kind === "connect" ? "Phantom 연결" : pending.purpose.kind === "phoenix-delegate" ? "Phoenix 위임 설정·해지 서명" : pending.purpose.kind === "phoenix-order" ? "Phoenix 주문 수수료 서명" : "Phantom 연결 해제";
    const where = !direct
      ? "Phantom이 Safari나 Chrome 탭으로 돌아가면, 그 탭이 서버에 맡긴 암호화된 응답을 받아 이 금고가 직접 엽니다."
      : opts.inBrowserTab
        ? `Phantom이 이 브라우저 탭으로 돌려보낸 응답입니다. ${opts.shared === true ? "금고 앱에도 넘겼으니 홈 화면의 금고 앱으로 돌아가 마무리하세요. " : opts.shared === false ? "금고 앱으로 넘기지 못했습니다. " : ""}이 탭에서 바로 마무리해도 됩니다. 먼저 마무리한 쪽만 보내고, 같은 요청을 두 번 보내지 않습니다.`
        : "Phantom이 이 앱으로 돌려보낸 응답입니다.";
    // 주문이면 지문을 대기 전에 무엇을 보내는지 보여 준다(#123 리뷰: 이 화면의 지문이 주문의 유일한 금고 인증이다).
    // 값은 기다리는 요청에 저장한 승인 요청(params)에서 금고가 직접 만든다(서버 문자열을 쓰지 않는다)
    const orderSummary = isOrder && pending.purpose.kind === "phoenix-order"
      ? orderLines(reviewOrder(pending.purpose.approval, await loadPhoenixDelegateKey().catch(() => null), table, await loadPhoenixLedger().catch(() => []), now()))
      : [];
    body.replaceChildren(
      h("p", {}, `${what} 응답을 마무리합니다.`),
      ...orderSummary,
      h("p", { class: "muted small", id: "phantom-return-where" }, where),
      h("p", { class: "muted small" }, "금고가 만든 트랜잭션과 바이트까지 같은지(명령·계정·수수료 지불자), 지갑 서명이 맞는지 확인한 뒤에만 보냅니다."),
      h("p", { class: "muted small" }, "받은 응답이 이 요청과 맞지 않으면 그 응답만 버리고 요청은 남겨 둡니다(진짜 응답을 계속 받을 수 있습니다)."),
      wait,
      finishButton,
      ...(isOrder
        ? [h("p", { class: "muted small", id: "phantom-order-expiry" }, `주문 요청은 ${new Date(pending.expires_at).toLocaleTimeString()}까지 기다립니다. 그때까지 마무리하지 않거나 이 요청을 버리면 예약했던 하루 사용량을 돌려줍니다.`)]
        : []),
      discardButton,
    );
  }
  mount(root, h("header", { class: "top" }, h("h1", {}, "Phantom 응답")), h("section", { class: "card" }, body), out);
  if (!pending) return;
  // 바로 돌아온 응답이 있으면 곧바로 마무리를 안내하고, 아니면 자동 확인을 시작한다(앞서 받아 둔 쓸 만한 후보가 있으면 첫 확인에서 "도착")
  if (incoming) showArrived();
  else await poll();
}
