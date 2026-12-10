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
  orderReturnRoute,
  sweepPhantomPending,
  takeRelayedResponse,
  type PhantomArrival,
  type PhantomDeps,
  type PhantomReturnResult,
  type PhantomStore,
  type PlanFeeSolReturn,
} from "../phoenix/phantom-flow.js";
import { reviewOrder, type OrderReview } from "../phoenix/flow.js";
import { phoenixKeyBinding } from "../phoenix/sealed-key.js";
import { depositPhantomResponse, type PhantomRelayApi } from "../solana/phantom-relay-api.js";
import { loadPacificaMainnetKey, loadPhoenixDelegateKey, loadPhoenixLedger, type StoredPacificaMainnetKey } from "../store.js";
import type { PacificaApi } from "../pacifica/api.js";
import { pacificaPhantomStepsView } from "./pacifica-order.js";
import { orderDoneView, orderSummaryView, phantomStepsView, tickOrder } from "./phoenix-order.js";
import { t, fmtTime } from "../i18n/index.js";

/**
 * Phantom에서 돌아온 뒤(이슈 #104).
 * - renderPhantomRelayDrop: 이 저장소에 그 요청이 없을 때(iPhone에서 홈 화면 앱 대신 Safari로 열림). 응답을 **풀지 않고** 서버 중계에 맡기고
 *   "금고 앱으로 돌아가세요"만 보여 준다(사용자 결정 2026-12-07). 이 페이지는 금고 기록·키를 읽지 않는다.
 * - renderPhantomReturn: 요청을 보낸 금고(같은 앱으로 돌아옴, 또는 홈 화면 앱이 중계에서 받음). 생체 인증 뒤 응답을 풀고 검사해 마무리한다.
 * - shareDirectResponse(#119): 같은 저장소로 돌아온 응답도 중계에 맡긴다(Android에서 Chrome 탭으로 돌아와도 설치 앱이 받게).
 */

/**
 * 마무리 화면의 주문 내용(실제 모드 표시 + 금고가 params에서 만든 값, 12와 같은 조각)과 Phantom 2단계 중 2단계(#144).
 * 검토할 수 없으면 그렇다고만 보인다(마무리에서 다시 검사해 막는다)
 */
function orderLines(rev: OrderReview | null, now: number): HTMLElement[] {
  if (!rev) return [h("p", { class: "bad small", id: "phantom-order-summary" }, t("phx.ret.orderUnreadable"))];
  return [orderSummaryView(rev, now, "phantom-order-summary"), phantomStepsView(2)];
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
  const status = h("p", { id: "phantom-drop-status" }, t("phx.drop.sending"));
  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, t("phx.ret.title"))),
    h("section", { class: "card" },
      status,
      h("p", { class: "muted small" }, t("phx.drop.note"))),
  );
  return depositPhantomResponse(serverOrigin, requestId, params, fetchImpl).then(
    () => {
      status.className = "ok";
      status.textContent = t("phx.drop.done");
    },
    (e) => {
      status.className = "bad";
      // errorText(e)는 서버가 준 오류 문구일 수 있다
      status.textContent = t("phx.drop.failed", { error: errorText(e) });
    },
  );
}

/**
 * 금고 앱이 다시 보일 때(Phantom에서 돌아옴) 응답 확인 화면(#/phantom-return)으로 옮길지(2026-12-10 사용자 보고).
 * iPhone에서는 Phantom 응답이 Safari를 거쳐 서버 중계로 오는데, Phoenix·Pacifica·계획 화면은 중계를 확인하지 않는다.
 * 그 화면에서 연결을 다시 누르면 새 요청이 이전 요청을 대체해 이미 맡겨진 응답을 버리게 된다.
 * 그래서 그 화면들에서, 서버 중계로 기다리는 요청이 아직 유효하면 자동 확인하는 응답 화면으로 옮긴다. 화면 이동만 하고 마무리는 그 화면이 한다.
 */
export async function phantomResumeRoute(hash: string, store: Pick<PhantomStore, "loadPending"> = idbPhantomStore(), now: number = Date.now()): Promise<string | null> {
  if (!/^#\/(phoenix|pacifica|plan)(\/|$)/.test(hash)) return null;
  const p = await store.loadPending().catch(() => null);
  if (!p || !p.relayed || !(Date.parse(p.expires_at) > now)) return null;
  return "#/phantom-return";
}

/** 홈 카드: Phantom 응답을 기다리는 요청이 있으면 보인다 */
export async function phantomPendingCard(go: (r: string) => void, store: PhantomStore = idbPhantomStore(), now: () => number = Date.now): Promise<HTMLElement | null> {
  // 만료된 요청은 여기서도 정리한다(주문이면 예약한 하루 사용량을 돌려준다)
  const s = await sweepPhantomPending(store, now()).catch(() => ({ pending: null, refunded: null }));
  if (s.refunded) return h("section", { class: "card", id: "phantom-refunded" }, h("p", { class: "small" }, t("phx.ret.refunded")));
  const p = s.pending;
  if (!p) return null;
  return h("section", { class: "card", id: "phantom-pending" },
    h("h2", {}, t("phx.ret.pendingTitle")),
    h("p", { class: "small" }, t("phx.ret.pendingBody")),
    h("button", { onclick: () => go("#/phantom-return") }, t("common.open")));
}

// 보내지 못한 이유(detail)는 서버가 준 문구다
function describe(r: PhantomReturnResult): HTMLElement[] {
  switch (r.kind) {
    case "connected":
      return [h("p", { class: "ok" }, t("phx.ret.connected"), h("span", { class: "mono" }, r.address))];
    case "disconnected":
      return [h("p", { class: "ok" }, t("phx.ret.disconnected"))];
    case "phoenix-delegate": {
      const s = r.send;
      return [
        h("p", { class: s.status === "sent" ? "ok" : "bad" }, s.status === "sent" ? (r.plan_kind === "delegate" ? t("phx.ret.delegateSent") : t("phx.ret.revokeSent")) : t("phx.common.sendFailed", { detail: s.detail ?? s.status })),
        ...(s.tx_signature ? [h("p", { class: "mono small" }, t("phx.common.tx", { sig: s.tx_signature }))] : []),
      ];
    }
    case "phoenix-order":
      // 완료 화면 조각(#144): 결과·거래 서명·Solscan 링크
      return [orderDoneView(r.result.send, { slot: r.result.slot, last: r.result.lastValidSlot })];
    case "pacifica-agent": {
      // detail은 서버가 준 문구다
      const ok = r.response.delivery === "accepted";
      return [
        h("p", { class: ok ? "ok" : "bad", id: "pacifica-agent-result", "data-delivery": r.response.delivery },
          ok ? (r.agent_kind === "bind" ? t("pact.ui.agent.bound") : t("pact.ui.agent.revoked")) : t("pact.ui.agent.failed", { delivery: r.response.delivery, detail: r.response.detail ?? String(r.response.status ?? "") })),
        ok && r.agent_kind === "bind" ? h("p", { class: "small" }, t("pact.ui.agent.nextCheck")) : h("span", {}),
      ];
    }
    case "plan-fee-sol": {
      // 보낸 이체 서명은 금고가 검증한 지갑 서명이다. 계획이 열렸는지는 enclave 응답으로만(running)
      const s = r.state;
      return [
        h("p", { class: "ok", id: "plan-fee-sol-sent" }, t("plan.feeSol.sent")),
        ...(s.fee_sol?.signature ? [h("p", { class: "mono small" }, t("phx.common.tx", { sig: s.fee_sol.signature }))] : []),
        h("p", { class: s.status === "running" ? "ok" : "bad", id: "plan-fee-sol-open", "data-status": s.status }, s.status === "running" ? t("plan.feeSol.opened") : t("plan.run.openFailed", { detail: s.open_error ?? "-" })),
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
  /** "돌아가기" 버튼이 갈 곳. 기본은 Phoenix 화면(Pacifica 등록이면 Pacifica 화면), 가입 중이면 가입 03(#/signup, #142) */
  backRoute?: string;
  /** Pacifica agent 키 등록·해지 마무리(#152). 없으면 그 요청은 마무리하지 않는다 */
  pacifica?: PacificaApi;
  /** Pacifica agent 키 읽기(시험에서 바꿔 넣는다) */
  loadPacificaKey?: () => Promise<StoredPacificaMainnetKey | null>;
  /** 계획 수수료 SOL 마무리(#180). 없으면 그 요청은 마무리하지 않는다 */
  plan?: PlanFeeSolReturn;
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
  const out = h("p", { class: "small", role: "status", id: "phantom-return-status" }, swept.refunded ? t("phx.ret.refunded") : "");
  /** 자동 확인 상태(#119). 응답이 도착했거나 요청이 사라지면 멈추고, 마무리가 실패해 요청이 남으면 다시 돈다 */
  const wait = h("p", { class: "muted small", id: "phantom-wait-status", role: "status" }, "");
  let incoming = direct;
  let finished = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** 주문의 남은 시간이 다 됨(리뷰 1회차): 마무리 버튼을 막는다. 버리기(하루 사용량 돌려받기)는 그대로 둔다 */
  let expired = false;
  const pollMs = opts.pollMs ?? PHANTOM_POLL_MS;
  const isOrder = pending?.purpose.kind === "phoenix-order";
  // 금고 생체 인증은 주문의 위임 키를 풀 때만 한다(#123). 연결·위임 설정/해지·해제는 응답 검사만 하고 마무리한다
  const finishLabel = isOrder ? t("phx.ret.finishOrder") : t("phx.ret.finish");
  const finishButton = h("button", { id: "phantom-finish", onclick: () => void finishOnce() }, finishLabel) as HTMLButtonElement;
  const discardButton = h("button", { class: "secondary", id: "phantom-discard", onclick: () => void discard() }, pending?.purpose.kind === "phoenix-order" ? t("phx.ret.discardOrder") : t("phx.ret.discard")) as HTMLButtonElement;
  // 주문 화면에서 Phoenix를 켜러(위임·연결) 갔으면 같은 주문으로 돌아간다(#144, I-3). 모양이 맞는 주문 경로만 받는다
  const orderRoute = orderReturnRoute(pending?.return_to);
  const isPacifica = pending?.purpose.kind === "pacifica-agent";
  const isPlan = pending?.purpose.kind === "plan-fee-sol";
  const backRoute = orderRoute ?? (isPlan ? "#/plan" : undefined) ?? opts.backRoute ?? (isPacifica ? "#/pacifica" : "#/phoenix");
  const backButton = () =>
    h(
      "button",
      { id: "phantom-back", onclick: () => go(backRoute) },
      orderRoute ? t("ord.ret.backToOrder") : backRoute === "#/plan" ? t("plan.back.run") : backRoute === "#/signup" ? t("phx.ret.backSignup") : backRoute === "#/pacifica" ? t("pact.ui.ret.back") : t("phx.ret.back"),
    );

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
    wait.textContent = isOrder ? t("phx.ret.arrivedOrder") : t("phx.ret.arrived");
  };
  /** 요청이 이 저장소에서 사라짐: 다른 창(예: Chrome 탭)이 먼저 마무리했거나, 버렸거나, 만료됐다 */
  const showGone = (refunded: string | null) => {
    finished = true;
    stopPolling();
    body.replaceChildren(
      h("p", { class: "muted", id: "phantom-gone" }, refunded ? t("phx.ret.goneRefunded") : isPacifica ? t("pact.ui.ret.gone") : t("phx.ret.gone")),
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
        wait.textContent = t("phx.ret.serverGone");
        return;
      }
      wait.className = "muted small";
      // errorText(e)는 서버가 준 오류 문구일 수 있다
      wait.textContent = t("phx.ret.checkFailed", { error: errorText(e) });
      return schedule();
    }
    // 확인하는 동안 마무리를 시작했거나 끝났으면 화면을 건드리지 않는다(마무리 쪽이 결과를 보인다)
    if (!alive() || running) return schedule();
    if (s.state === "gone") return showGone(s.refunded);
    if (s.state === "arrived") return showArrived();
    wait.className = "muted small";
    wait.textContent =
      s.state === "rejected"
        ? t("phx.ret.rejected", { code: s.code })
        : t("phx.ret.waiting");
    schedule();
  };

  /** 실행 중에는 다시 누를 수 없다(버튼도 막는다). 끝나지 않았으면(요청이 남음) 자동 확인을 다시 시작한다 */
  const finishOnce = async () => {
    if (running || finished || expired) return;
    running = true;
    stopPolling();
    finishButton.disabled = true;
    discardButton.disabled = true;
    try {
      await finish();
    } finally {
      running = false;
      finishButton.disabled = finished || expired;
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
            ? t("phx.ret.discardedRefunded")
            : t("phx.ret.discarded")
          : t("phx.ret.discardGone")),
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
        // errorText(e)는 서버가 준 오류 문구일 수 있다
        out.textContent = t("phx.ret.takeFailed", { error: errorText(e) });
      }
    }
    const cur = await store.loadPending().catch(() => null);
    if (!incoming && !(cur?.candidates ?? []).length) {
      out.textContent = t("phx.ret.noResponseYet");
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
        ...(opts.pacifica ? { pacifica: { api: opts.pacifica, key: await (opts.loadPacificaKey ?? loadPacificaMainnetKey)().catch(() => null) } } : {}),
        ...(opts.plan ? { plan: opts.plan } : {}),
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
      body.replaceChildren(h("p", { class: "bad" }, `${errorText(e)}`), h("p", { class: "muted small" }, isPacifica ? t("pact.ui.ret.cannotReuse") : t("phx.ret.cannotReuse")), backButton());
    }
  };

  if (!pending) {
    body.replaceChildren(h("p", { class: "muted" }, t("phx.ret.noPending")), backButton());
  } else {
    const pk = pending.purpose.kind;
    const what =
      pk === "connect" ? t("phx.ret.whatConnect")
      : pk === "phoenix-delegate" ? t("phx.ret.whatDelegate")
      : pk === "phoenix-order" ? t("phx.ret.whatOrder")
      : pk === "pacifica-agent" ? (pending.purpose.agent_kind === "bind" ? t("pact.ui.ret.whatBind") : t("pact.ui.ret.whatRevoke"))
      : pk === "plan-fee-sol" ? t("plan.feeSol.what")
      : t("phx.ret.whatDisconnect");
    const where = !direct
      ? t("phx.ret.whereRelay")
      : opts.inBrowserTab
        ? t("phx.ret.whereTab", { shared: opts.shared === true ? t("phx.ret.sharedYes") : opts.shared === false ? t("phx.ret.sharedNo") : "" })
        : t("phx.ret.whereApp");
    // 주문이면 지문을 대기 전에 무엇을 보내는지 보여 준다(#123 리뷰: 이 화면의 지문이 주문의 유일한 금고 인증이다).
    // 값은 기다리는 요청에 저장한 승인 요청(params)에서 금고가 직접 만든다(서버 문자열을 쓰지 않는다)
    const orderSummary = isOrder && pending.purpose.kind === "phoenix-order"
      ? orderLines(reviewOrder(pending.purpose.approval, await loadPhoenixDelegateKey().catch(() => null), table, await loadPhoenixLedger().catch(() => []), now()), now())
      : [];
    body.replaceChildren(
      h("p", {}, t("phx.ret.finishing", { what })),
      ...orderSummary,
      // Pacifica 등록·해지(#152): Phantom 2단계 중 2단계와 30초 유효 시간 안내
      ...(isPacifica ? [pacificaPhantomStepsView(2)] : []),
      h("p", { class: "muted small", id: "phantom-return-where" }, where),
      h("p", { class: "muted small" }, isPacifica ? t("pact.ui.ret.checks") : t("phx.ret.checks")),
      h("p", { class: "muted small" }, t("phx.ret.mismatchKept")),
      wait,
      finishButton,
      ...(isOrder
        ? [h("p", { class: "muted small", id: "phantom-order-expiry" }, t("phx.ret.orderExpiry", { time: fmtTime(pending.expires_at) }))]
        : []),
      discardButton,
    );
  }
  mount(root, h("header", { class: "top" }, h("h1", {}, t("phx.ret.title"))), h("section", { class: "card" }, body), out);
  if (!pending) return;
  // 주문 요약의 남은 시간 칩을 12와 같이 1초마다 고치고, 다 되면 마무리를 막는다(리뷰 1회차). 마무리 단계의 만료 재검사는 그대로다
  const summaryBox = isOrder ? body.querySelector<HTMLElement>(".order-summary[data-expires]") : null;
  if (summaryBox) {
    // 돌려주는 값: 타이머를 멈출지(마무리가 끝났거나 만료됨)
    const onTick = () => {
      if (finished) return true;
      if (!tickOrder(summaryBox, now())) return false;
      expired = true;
      finishButton.disabled = true;
      return true;
    };
    if (!onTick()) {
      const iv = setInterval(() => {
        if (!root.contains(summaryBox) || onTick()) clearInterval(iv);
      }, 1000);
    }
  }
  // 바로 돌아온 응답이 있으면 곧바로 마무리를 안내하고, 아니면 자동 확인을 시작한다(앞서 받아 둔 쓸 만한 후보가 있으면 첫 확인에서 "도착")
  if (incoming) showArrived();
  else await poll();
}
