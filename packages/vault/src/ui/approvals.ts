import { chargedAmount, type ExchangeApprovalRequest, type UpbitApprovalRequest } from "@elysia-aid/shared";
import { icon, type Place } from "./space.js";
import { isMockExchange, venueName } from "../server-env.js";
import { h, mount, errorText } from "../dom.js";
import type { VaultRecord } from "../envelope.js";
import { DemoVaultApi, UnpairedError, type VaultApi } from "../api.js";
import { openWithPasskey } from "../session.js";
import { POLICY_TEXT, signApproval } from "../sign.js";
import { recordUsage, usedLast24h } from "../usage.js";
import { activeSession, fmtSession, lockSession, sessionCovers, sessionMinutes, startSession, takeSession } from "../approval-session.js";
import { approvalSummary, fmtCoin, fmtQuote, splitMarket, upbitLimitNote, upbitSummary } from "../upbit-format.js";
import { replacedCard } from "./guide.js";
import { fmtTime, t } from "../i18n/index.js";
import { connectedWalletNote, isConnectedWallet } from "./phoenix-order.js";
import { idbPhantomStore, phantomStatus, type PhantomStore } from "../phoenix/phantom-flow.js";
import { loadPhoenixDelegateKey } from "../store.js";

// 데모 입력 기본값(값이라 번역하지 않는다: 라벨은 데모 주소록 항목과 같아야 한다)
export const DEMO_DEFAULT = { to_label: "내 메타마스크", netWork: "ETH", address: "0x000000000000000000000000000000000000dEaD" };

function remaining(a: ExchangeApprovalRequest): number {
  return Date.parse(a.expires_at) - Date.now();
}

function fmtRemaining(ms: number): string {
  if (ms <= 0) return t("apv.time.expired");
  const s = Math.ceil(ms / 1000);
  return t("apv.time.left", { m: Math.floor(s / 60), s: String(s % 60).padStart(2, "0") });
}

/** 대기 중 승인 목록 */
export async function pendingCard(api: VaultApi, go: (r: string) => void): Promise<HTMLElement> {
  const box = h("section", { class: "card" }, h("h2", {}, t("apv.pending.title")));
  try {
    const items = await api.pending();
    // 금고 한도 공유 요청(D16): 돈이 움직이지 않는 요청이지만 사용자가 골라야 하므로 같은 목록에 둔다
    const limitReqs = await api.limitRequests().catch(() => []);
    if (items.length === 0 && limitReqs.length === 0) box.append(h("p", { class: "muted" }, t("apv.pending.empty")));
    for (const l of limitReqs) {
      const left = Date.parse(l.expires_at) - Date.now();
      box.append(
        h("button", { class: "list-item", id: `limits-${l.id}`, onclick: () => go(`#/limits/${encodeURIComponent(l.id)}`) },
          h("div", {}, t("apv.pending.limitReq")),
          h("div", { class: left > 0 ? "muted small time-left" : "bad small time-left" }, fmtRemaining(left))),
      );
    }
    for (const a of items) {
      box.append(
        h("button", { class: "list-item", onclick: () => go(`#/approval/${encodeURIComponent(a.approval_id)}`) },
          h("div", {}, a.exchange === "upbit" ? `${venueName("upbit")} · ${approvalSummary(a)}` : approvalSummary(a)),
          h("div", { class: remaining(a) > 0 ? "muted small time-left" : "bad small time-left" }, fmtRemaining(remaining(a)))),
      );
    }
  } catch (e) {
    // 다른 곳에서 로그인해 끊겼으면 대기 목록 대신 이유와 다시 연결 버튼을 홈 맨 위에 하나만 보여 준다(4-1)
    if (e instanceof UnpairedError && e.replaced) return replacedCard(e.message, () => go("#/link"));
    box.append(h("p", { class: "bad" }, e instanceof UnpairedError ? e.message : t("apv.pending.loadFailed", { error: errorText(e) })));
    if (e instanceof UnpairedError) box.append(h("button", { onclick: () => go("#/link") }, t("apv.pending.reconnect")));
  }
  box.append(h("button", { class: "secondary", onclick: () => go("#/") }, t("apv.pending.refresh")));
  return box;
}

/** 데모: 서버 대신 승인 요청을 만든다. 금고의 거래소(표시용 meta)에 맞는 요청을 만든다 */
export function demoCard(api: DemoVaultApi, refresh: () => void, exchange: "mexc" | "upbit" = "mexc"): HTMLElement {
  if (exchange === "upbit") return demoUpbitCard(api, refresh);
  const coin = h("input", { value: "EL" });
  const amount = h("input", { value: "500", inputmode: "decimal" });
  const label = h("input", { value: DEMO_DEFAULT.to_label });
  const net = h("input", { value: DEMO_DEFAULT.netWork });
  const addr = h("input", { value: DEMO_DEFAULT.address, class: "mono", autocapitalize: "off", spellcheck: "false" });
  const err = h("p", { class: "bad" });
  const run = (fn: () => void) => () => {
    err.textContent = "";
    try {
      fn();
      refresh();
    } catch (e) {
      err.textContent = t("apv.demo.formatError", { error: errorText(e).slice(0, 200) });
    }
  };
  return h(
    "section",
    { class: "card" },
    h("h2", {}, t("apv.demo.title")),
    h("p", { class: "muted small" }, t("apv.demo.desc")),
    h("div", { class: "row" }, h("div", {}, h("label", {}, t("apv.demo.asset")), coin), h("div", {}, h("label", {}, t("apv.demo.amount")), amount)),
    h("label", {}, t("apv.demo.toLabel")), label,
    h("label", {}, t("apv.demo.network")), net,
    h("label", {}, t("apv.demo.address")), addr,
    err,
    h("button", {
      class: "secondary",
      onclick: run(() => api.createWithdraw(
        { coin: coin.value.trim().toUpperCase(), amount: amount.value.trim(), to_label: label.value.trim(), netWork: net.value.trim().toUpperCase(), address: addr.value.trim() },
        t("apv.demo.withdrawIntent", { coin: coin.value, amount: amount.value, label: label.value }),
      )),
    }, t("apv.demo.createWithdraw")),
    h("button", { class: "secondary", onclick: run(() => api.createSpot({ symbol: "ELUSDT", side: "BUY", quoteOrderQty: "20" }, t("apv.demo.spotIntent"))) }, t("apv.demo.createSpot")),
  );
}

function demoUpbitCard(api: DemoVaultApi, refresh: () => void): HTMLElement {
  const U = venueName("upbit");
  const currency = h("input", { value: "ETH" });
  const amount = h("input", { value: "0.01", inputmode: "decimal" });
  const label = h("input", { value: DEMO_DEFAULT.to_label });
  const net = h("input", { value: DEMO_DEFAULT.netWork });
  const addr = h("input", { value: DEMO_DEFAULT.address, class: "mono", autocapitalize: "off", spellcheck: "false" });
  const err = h("p", { class: "bad" });
  const run = (fn: () => void) => () => {
    err.textContent = "";
    try {
      fn();
      refresh();
    } catch (e) {
      err.textContent = t("apv.demo.formatError", { error: errorText(e).slice(0, 200) });
    }
  };
  return h(
    "section",
    { class: "card" },
    h("h2", {}, t("apv.demo.upbitTitle", { venue: U })),
    h("p", { class: "muted small" }, t("apv.demo.upbitDesc", { venue: U })),
    h("div", { class: "row" }, h("div", {}, h("label", {}, t("apv.demo.asset")), currency), h("div", {}, h("label", {}, t("apv.demo.amount")), amount)),
    h("label", {}, t("apv.demo.toLabel")), label,
    h("label", {}, t("apv.demo.networkUpbit")), net,
    h("label", {}, t("apv.demo.address")), addr,
    err,
    h("button", {
      class: "secondary",
      onclick: run(() => api.createUpbitWithdraw(
        { currency: currency.value.trim().toUpperCase(), amount: amount.value.trim(), to_label: label.value.trim(), net_type: net.value.trim().toUpperCase(), address: addr.value.trim() },
        t("apv.demo.withdrawIntent", { coin: currency.value, amount: amount.value, label: label.value }),
      )),
    }, t("apv.demo.upbitCreateWithdraw", { venue: U })),
    h("button", { class: "secondary", onclick: run(() => api.createUpbitOrder({ market: "KRW-BTC", side: "bid", price: "10000" }, t("apv.demo.upbitBuyIntent"))) }, t("apv.demo.upbitCreateBuy", { venue: U })),
    h("button", { class: "secondary", onclick: run(() => api.createUpbitOrder({ market: "KRW-BTC", side: "ask", volume: "0.0001" }, t("apv.demo.upbitSellIntent"))) }, t("apv.demo.upbitCreateSell", { venue: U })),
  );
}

/**
 * 이 금고에 연결한 지갑 주소. 표시용(#144): 출금 참고 카드의 "Your connected wallet".
 * - 만료된 Phantom 세션은 넣지 않는다(리뷰 1회차, phantomStatus와 같은 기준).
 * - Phantom connect 응답은 소유 증명이 아니고 중계로도 돌아온다(리뷰 2회차). 그래서 세션 주소가
 *   **사용자가 위임 키를 만들 때 직접 확인한 메인 지갑(key.authority)**과 같을 때만 연결 지갑으로 본다.
 *   위임 키가 없으면 아무것도 표시하지 않는다(경고가 그대로 남는다).
 */
export async function connectedWalletAddresses(
  store: Pick<PhantomStore, "loadSession"> = idbPhantomStore(),
  now: number = Date.now(),
  loadKey: () => Promise<{ authority: string } | null> = loadPhoenixDelegateKey,
): Promise<string[]> {
  const s = await store.loadSession().catch(() => null);
  const st = phantomStatus(s, now);
  if (st.state !== "connected") return [];
  const key = await loadKey().catch(() => null);
  return key && key.authority === st.address ? [st.address] : [];
}

/** 출금 요청의 주소·네트워크(params) */
function withdrawTarget(req: ExchangeApprovalRequest): { address: string; network: string } | null {
  if (req.kind !== "withdraw") return null;
  return req.exchange === "upbit" ? { address: req.params.address, network: req.params.net_type } : { address: req.params.address, network: req.params.netWork };
}

/** 업비트 승인 내용. 모든 값은 params에서 직접 표시한다(규칙 3) */
function upbitParams(req: UpbitApprovalRequest, timer: HTMLElement, U: string): (HTMLElement | false)[] {
  if (req.kind === "withdraw") {
    const p = req.params;
    return [
      h("p", { class: "muted" }, t("apv.upbit.withdrawTitle", { venue: U })),
      h("div", { class: "amount" }, fmtCoin(p.amount, p.currency)),
      h("p", { class: "summary-line" }, upbitSummary(req)),
      h("dl", { class: "kv" },
        h("dt", {}, t("apv.field.to")), h("dd", {}, h("strong", {}, p.to_label)),
        h("dt", {}, t("apv.field.addressFull")), h("dd", { class: "mono" }, p.address),
        h("dt", {}, t("apv.field.network")), h("dd", {}, `${p.net_type} (${U} net_type)`),
        h("dt", {}, t("apv.field.memo")), h("dd", { class: p.secondary_address ? "mono" : "muted" }, p.secondary_address ?? t("apv.common.none")),
        h("dt", {}, t("apv.field.withdrawMethod")), h("dd", {}, t("apv.upbit.normalWithdraw")),
        h("dt", {}, t("apv.field.timeLeft")), timer),
    ];
  }
  const p = req.params;
  const { quote, base } = splitMarket(p.market);
  const bid = p.side === "bid";
  return [
    h("p", { class: "muted" }, t("apv.upbit.orderTitle", { venue: U })),
    h("div", { class: "amount" }, upbitSummary(req)),
    h("dl", { class: "kv" },
      h("dt", {}, t("apv.field.market")), h("dd", {}, p.market),
      h("dt", {}, t("apv.field.kind")), h("dd", {}, bid ? t("apv.upbit.marketBuy") : t("apv.upbit.marketSell")),
      bid && h("dt", {}, t("apv.field.orderTotal")), bid && h("dd", {}, `${fmtQuote(p.price ?? "", quote)} (${quote})`),
      !bid && h("dt", {}, t("apv.field.quantity")), !bid && h("dd", {}, `${fmtCoin(p.volume ?? "", base)} (${base})`),
      h("dt", {}, t("apv.field.orderId")), h("dd", { class: "mono" }, p.identifier),
      h("dt", {}, t("apv.field.timeLeft")), timer),
    h("p", { class: "muted small" }, upbitLimitNote()),
  ];
}

/** 승인 상세. 서명할 값은 params에서 직접 표시한다. */
/**
 * 승인 흐름 띠: AI 요청 → AID 서버 전달 → 이 금고 확인·서명 → 거래소. 지금 어디인지 보여 준다.
 * stage: 3 = 이 금고에서 확인 중, 4 = 거래소로 전송됨, "stopped" = 금고에서 멈춤(거절·정책)
 */
export function flowStrip(stage: 3 | 4 | "stopped"): HTMLElement {
  const nodes: [string, Place | null][] = [
    [t("apv.flow.ai"), null],
    [t("apv.flow.server"), "cloud"],
    [t("apv.flow.vault"), "phone"],
    [t("apv.flow.exchange"), null],
  ];
  const at = stage === "stopped" ? 3 : stage;
  return h(
    "ol",
    { class: `flow ${stage === "stopped" ? "stopped" : ""}`, "aria-label": t("apv.flow.aria") },
    ...nodes.map(([label, place], i) => {
      const k = i + 1;
      const state = k < at || (stage === 4 && k === 4) ? "done" : k === at ? "now" : "todo";
      const mark = h("span", { class: "mark", "aria-hidden": "true" }, state === "done" ? "✓" : place ? icon(place === "phone" ? "lock" : "cloud") : String(k));
      return h("li", { class: `${state} ${place ?? ""}`, ...(state === "now" ? { "aria-current": "step" } : {}) }, mark, h("span", { class: "label" }, label));
    }),
  );
}

/**
 * 승인 내용(표시만). 모든 값은 params에서 직접 표시한다(규칙 3). 서명·전송과 무관한 순수 화면 조각이라
 * 미리보기(#/preview)도 예시 요청으로 같은 화면을 그린다. timer는 "남은 시간" 칸이다.
 * exName: 거래소 표시 이름. 미리보기는 서버 정보를 읽기 전에 그리므로 직접 넘긴다.
 */
export function approvalParamsView(req: ExchangeApprovalRequest, timer: HTMLElement, exName = venueName(req.exchange)): (HTMLElement | false)[] {
  if (req.exchange === "upbit") return upbitParams(req, timer, exName);
  if (req.kind === "withdraw")
    return [
      h("p", { class: "muted" }, t("apv.withdraw.title")),
      h("div", { class: "amount" }, `${req.params.amount} ${req.params.coin}`),
      h("dl", { class: "kv" },
        h("dt", {}, t("apv.field.to")), h("dd", {}, h("strong", {}, req.params.to_label)),
        h("dt", {}, t("apv.field.addressFull")), h("dd", { class: "mono" }, req.params.address),
        h("dt", {}, t("apv.field.network")), h("dd", {}, req.params.netWork),
        h("dt", {}, t("apv.field.orderId")), h("dd", { class: "mono" }, req.params.withdrawOrderId),
        h("dt", {}, t("apv.field.timeLeft")), timer),
    ];
  return [
    h("p", { class: "muted" }, t("apv.spot.title")),
    h("div", { class: "amount" }, `${req.params.symbol} ${req.params.side === "BUY" ? t("apv.spot.buy") : t("apv.spot.sell")}`),
    h("dl", { class: "kv" },
      h("dt", {}, t("apv.field.type")), h("dd", {}, req.params.type === "MARKET" ? t("apv.spot.market") : t("apv.spot.limit")),
      req.params.quoteOrderQty !== undefined && h("dt", {}, t("apv.field.orderAmount")), req.params.quoteOrderQty !== undefined && h("dd", {}, t("apv.spot.quoteAsset", { value: req.params.quoteOrderQty })),
      req.params.quantity !== undefined && h("dt", {}, t("apv.field.quantity")), req.params.quantity !== undefined && h("dd", {}, t("apv.spot.baseAsset", { value: req.params.quantity })),
      req.params.price !== undefined && h("dt", {}, t("apv.field.price")), req.params.price !== undefined && h("dd", {}, req.params.price),
      h("dt", {}, t("apv.field.orderId")), h("dd", { class: "mono" }, req.params.newClientOrderId),
      h("dt", {}, t("apv.field.timeLeft")), timer),
  ];
}

/** 참고 카드(서버 제공, 서명에 쓰이지 않음). fee·net_amount·intent_text는 서버가 준 글자를 그대로 보여 준다 */
export function approvalRefView(req: ExchangeApprovalRequest, wallets: readonly string[] = []): HTMLElement {
  // 출금 주소가 이 금고에 연결한 지갑이면 "처음 보내는 주소" 경고 대신 "Your connected wallet"(#144, C 결정)
  // 연결 지갑 표시는 서명 값 카드가 아니라 이 참고 카드에만 둔다(리뷰 1회차). Solana 네트워크 출금일 때만 맞춰 본다
  const target = withdrawTarget(req);
  const connected = !!target && isConnectedWallet(target.address, wallets, target.network);
  return h(
    "section",
    { class: "card" },
    h("h2", {}, t("apv.ref.title")),
    connected && connectedWalletNote(),
    !connected && req.display?.first_time_address && h("p", { class: "warn" }, t("apv.ref.firstAddress")),
    req.display?.fee && h("p", { class: "small" }, t("apv.ref.fee", { fee: req.display.fee })),
    req.display?.net_amount && h("p", { class: "small" }, t("apv.ref.net", { amount: req.display.net_amount })),
    req.intent_text && h("p", { class: "small" }, t("apv.ref.intent"), req.intent_text, "”"),
    h("p", { class: "muted small" }, t("apv.ref.meta", { id: req.approval_id, time: fmtTime(req.created_at) })),
  );
}

export async function renderApproval(root: HTMLElement, id: string, record: VaultRecord, api: VaultApi, go: (r: string) => void): Promise<void> {
  let a: ExchangeApprovalRequest | undefined;
  try {
    a = (await api.pending()).find((x) => x.approval_id === id);
  } catch (e) {
    return mount(root, h("section", { class: "card" }, h("p", { class: "bad" }, errorText(e)), h("button", { onclick: () => go("#/") }, t("apv.nav.list"))));
  }
  if (!a) return mount(root, h("section", { class: "card" }, h("p", {}, t("apv.notFound")), h("button", { onclick: () => go("#/") }, t("apv.nav.list"))));
  const req = a;

  const timer = h("dd", { class: "time-left" }, fmtRemaining(remaining(req)));
  const approveBtn = h("button", {}, t("apv.btn.approveBio"));
  // 승인 세션(D13): 현물 주문이고 세션이 살아 있으면 탭으로 승인한다. 출금은 언제나 생체 인증.
  const sessionBtn = h("button", { hidden: true });
  const sessionNote = h("p", { class: "muted small" });
  const rejectBtn = h("button", { class: "danger" }, t("apv.btn.reject"));
  const out = h("div", {});
  let working = false;
  const renderMode = () => {
    const v = sessionCovers(req.kind, record.credential_id, Date.now(), req.exchange) ? activeSession() : null;
    sessionBtn.hidden = !v;
    if (v) sessionBtn.textContent = t("apv.btn.approveSession", { left: fmtSession(v) });
    approveBtn.className = v ? "secondary" : "";
    approveBtn.textContent = v ? t("apv.btn.approveBioAlt") : t("apv.btn.approveBio");
    sessionNote.textContent =
      req.kind === "withdraw" && activeSession()
        ? t("apv.session.withdrawAlways")
        : req.exchange === "upbit" && activeSession()
        ? t("apv.session.upbitAlways", { venue: venueName("upbit") })
        : v
          ? t("apv.session.active")
          : "";
    const off = working || remaining(req) <= 0;
    approveBtn.disabled = off;
    sessionBtn.disabled = off;
  };
  const tick = setInterval(() => {
    if (!root.contains(timer)) return clearInterval(tick);
    timer.textContent = fmtRemaining(remaining(req));
    timer.className = remaining(req) > 0 ? "time-left" : "time-left bad";
    renderMode();
  }, 1000);
  renderMode();

  // 출금이면 연결한 지갑 주소를 읽어 둔다(표시만, #144)
  const wallets = req.kind === "withdraw" ? await connectedWalletAddresses() : [];
  const params = approvalParamsView(req, timer);
  const ref = approvalRefView(req, wallets);

  const busy = (b: boolean) => { working = b; rejectBtn.disabled = b; renderMode(); };

  const approve = async (viaSession: boolean) => {
    busy(true);
    out.replaceChildren(h("p", { class: "muted" }, viaSession ? t("apv.progress.session") : t("apv.progress.passkey")));
    try {
      let opened;
      let auth: "passkey" | "session" = "passkey";
      let started = false;
      if (viaSession) {
        opened = takeSession(req.kind, record.credential_id, Date.now(), req.exchange);
        if (!opened) {
          busy(false);
          out.replaceChildren(h("p", { class: "warn" }, t("apv.session.ended")));
          return;
        }
        auth = "session";
      } else {
        opened = await openWithPasskey(record);
        // 세션이 없을 때만 새로 시작한다(연장하지 않는다). 설정이 꺼져 있으면 시작하지 않는다.
        if (!activeSession()) started = startSession(opened, record.credential_id);
      }
      const res = await signApproval(req, opened, Date.now(), auth, await usedLast24h());
      if (!res.ok && res.policy.reasons.some((r) => r.code === "session_not_allowed")) {
        // D38 방어 코드: 세션에는 묶음 승인 가능한 주문 키만 들어가므로(approval-session.ts) 보통 닿지 않는다.
        // 닿으면 요청은 거절하지 않고 세션을 잠근 뒤 생체 인증 승인으로 돌린다
        lockSession();
        busy(false);
        out.replaceChildren(h("p", { class: "warn" }, POLICY_TEXT.session_not_allowed!));
        return;
      }
      if (!res.ok) {
        await api.reject(req.approval_id, { reason: "policy_failed", detail: res.policy.reasons.map((r) => r.code).join(",") });
        root.querySelector("ol.flow")?.replaceWith(flowStrip("stopped"));
        out.replaceChildren(
          h("p", { class: "bad" }, t("apv.policyRejected")),
          h("ul", {}, ...res.policy.reasons.map((r) => h("li", {}, `${POLICY_TEXT[r.code] ?? r.code}: ${r.detail}`))),
          h("button", { class: "secondary", onclick: () => go("#/") }, t("apv.nav.backToList")),
        );
        return;
      }
      // 하루 한도(D26) 기록: 서명한 요청은 전송될 수 있으므로 전송 전에 센다
      const charged = chargedAmount(req, opened.policy);
      if (charged) await recordUsage({ at: Date.now(), ...charged });
      const resp = await api.submit(res.submission);
      if (resp.status === "sent") root.querySelector("ol.flow")?.replaceWith(flowStrip(4));
      out.replaceChildren(h("div", {},
        h("p", { class: resp.status === "sent" ? "ok" : "bad" }, resp.status === "sent" ? t("apv.result.approved") : t("apv.result.sendFailed", { status: resp.status })),
        started && h("p", { class: "small" }, t("apv.session.started", { minutes: sessionMinutes() })),
        // 서버가 준 설명(resp.detail)은 그대로 보여 준다
        resp.detail && h("p", { class: "small" }, resp.detail),
        api.mode === "demo" &&
          h("details", {},
            h("summary", { class: "small" }, t("apv.demo.showQuery")),
            h("p", { class: "mono" }, res.query),
            "signature" in res.submission
              ? h("p", { class: "mono" }, `signature=${res.submission.signature}`)
              : h("p", { class: "muted small" }, t("apv.demo.upbitJwtNote", { venue: venueName("upbit") }))),
        h("button", { class: "secondary", onclick: () => go("#/") }, t("apv.nav.backToList")),
      ));
    } catch (e) {
      busy(false);
      out.replaceChildren(h("p", { class: "bad" }, errorText(e)));
    }
  };
  approveBtn.addEventListener("click", () => void approve(false));
  sessionBtn.addEventListener("click", () => void approve(true));

  rejectBtn.addEventListener("click", async () => {
    busy(true);
    try {
      await api.reject(req.approval_id, { reason: "user_declined" });
      go("#/");
    } catch (e) {
      busy(false);
      out.replaceChildren(h("p", { class: "bad" }, errorText(e)));
    }
  });

  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, t("apv.title")), h("button", { class: "link", onclick: () => go("#/") }, t("apv.nav.list"))),
    flowStrip(3),
    (isMockExchange() || (api.mode === "demo" && req.exchange === "upbit")) &&
      h("p", { class: "mock-note" }, t("apv.mockNote", { venue: req.exchange === "upbit" ? venueName("upbit") : t("apv.mockExchange") })),
    h("p", { class: "muted small" }, t("apv.exchangeLine", { venue: venueName(req.exchange) })),
    h("section", { class: "card" }, ...params),
    ref,
    h("section", { class: "card" },
      h("p", { class: "small" }, t("apv.checkWarning")),
      sessionNote, sessionBtn, approveBtn, rejectBtn, out),
  );
}
