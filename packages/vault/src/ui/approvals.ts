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
import { approvalSummary, fmtCoin, fmtQuote, splitMarket, UPBIT_LIMIT_NOTE, upbitSummary } from "../upbit-format.js";
import { replacedCard } from "./guide.js";

export const DEMO_DEFAULT = { to_label: "내 메타마스크", netWork: "ETH", address: "0x000000000000000000000000000000000000dEaD" };

function remaining(a: ExchangeApprovalRequest): number {
  return Date.parse(a.expires_at) - Date.now();
}

function fmtRemaining(ms: number): string {
  if (ms <= 0) return "만료됨";
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}분 ${String(s % 60).padStart(2, "0")}초 남음`;
}

/** 대기 중 승인 목록 */
export async function pendingCard(api: VaultApi, go: (r: string) => void): Promise<HTMLElement> {
  const box = h("section", { class: "card" }, h("h2", {}, "대기 중 승인"));
  try {
    const items = await api.pending();
    // 금고 한도 공유 요청(D16): 돈이 움직이지 않는 요청이지만 사용자가 골라야 하므로 같은 목록에 둔다
    const limitReqs = await api.limitRequests().catch(() => []);
    if (items.length === 0 && limitReqs.length === 0) box.append(h("p", { class: "muted" }, "대기 중인 요청이 없습니다."));
    for (const l of limitReqs) {
      const left = Date.parse(l.expires_at) - Date.now();
      box.append(
        h("button", { class: "list-item", id: `limits-${l.id}`, onclick: () => go(`#/limits/${encodeURIComponent(l.id)}`) },
          h("div", {}, "AI가 금고 한도를 보려고 합니다"),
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
    box.append(h("p", { class: "bad" }, e instanceof UnpairedError ? e.message : `목록을 가져오지 못했습니다: ${errorText(e)}`));
    if (e instanceof UnpairedError) box.append(h("button", { onclick: () => go("#/link") }, "서버 다시 연결"));
  }
  box.append(h("button", { class: "secondary", onclick: () => go("#/") }, "새로고침"));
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
      err.textContent = `요청 형식 오류: ${errorText(e).slice(0, 200)}`;
    }
  };
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "데모: 요청 만들기"),
    h("p", { class: "muted small" }, "서버(M3) 대신 이 기기에서 승인 요청을 만듭니다. 서명 결과는 거래소로 보내지 않습니다."),
    h("div", { class: "row" }, h("div", {}, h("label", {}, "자산"), coin), h("div", {}, h("label", {}, "수량"), amount)),
    h("label", {}, "받는 곳 라벨"), label,
    h("label", {}, "네트워크"), net,
    h("label", {}, "주소"), addr,
    err,
    h("button", {
      class: "secondary",
      onclick: run(() => api.createWithdraw(
        { coin: coin.value.trim().toUpperCase(), amount: amount.value.trim(), to_label: label.value.trim(), netWork: net.value.trim().toUpperCase(), address: addr.value.trim() },
        `${coin.value} ${amount.value}개 ${label.value}로 보내줘`,
      )),
    }, "출금 요청 만들기"),
    h("button", { class: "secondary", onclick: run(() => api.createSpot({ symbol: "ELUSDT", side: "BUY", quoteOrderQty: "20" }, "EL 20달러어치 사줘")) }, "현물 매수 요청 만들기 (ELUSDT 20 USDT)"),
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
      err.textContent = `요청 형식 오류: ${errorText(e).slice(0, 200)}`;
    }
  };
  return h(
    "section",
    { class: "card" },
    h("h2", {}, `데모: ${U} 요청 만들기`),
    h("p", { class: "muted small" }, `서버 대신 이 기기에서 ${U} 승인 요청을 만듭니다(3분 뒤 만료). 서명 결과는 거래소로 보내지 않습니다.`),
    h("div", { class: "row" }, h("div", {}, h("label", {}, "자산"), currency), h("div", {}, h("label", {}, "수량"), amount)),
    h("label", {}, "받는 곳 라벨"), label,
    h("label", {}, "네트워크 (net_type)"), net,
    h("label", {}, "주소"), addr,
    err,
    h("button", {
      class: "secondary",
      onclick: run(() => api.createUpbitWithdraw(
        { currency: currency.value.trim().toUpperCase(), amount: amount.value.trim(), to_label: label.value.trim(), net_type: net.value.trim().toUpperCase(), address: addr.value.trim() },
        `${currency.value} ${amount.value}개 ${label.value}로 보내줘`,
      )),
    }, `${U} 출금 요청 만들기`),
    h("button", { class: "secondary", onclick: run(() => api.createUpbitOrder({ market: "KRW-BTC", side: "bid", price: "10000" }, "비트코인 만 원어치 사줘")) }, `${U} 매수 요청 만들기 (KRW-BTC 10,000원)`),
    h("button", { class: "secondary", onclick: run(() => api.createUpbitOrder({ market: "KRW-BTC", side: "ask", volume: "0.0001" }, "비트코인 0.0001개 팔아줘")) }, `${U} 매도 요청 만들기 (KRW-BTC BTC 0.0001개)`),
  );
}

/** 업비트 승인 내용. 모든 값은 params에서 직접 표시한다(규칙 3) */
function upbitParams(req: UpbitApprovalRequest, timer: HTMLElement, U: string): (HTMLElement | false)[] {
  if (req.kind === "withdraw") {
    const p = req.params;
    return [
      h("p", { class: "muted" }, `${U} 출금 승인 요청`),
      h("div", { class: "amount" }, fmtCoin(p.amount, p.currency)),
      h("p", { class: "summary-line" }, upbitSummary(req)),
      h("dl", { class: "kv" },
        h("dt", {}, "받는 곳"), h("dd", {}, h("strong", {}, p.to_label)),
        h("dt", {}, "주소(전체)"), h("dd", { class: "mono" }, p.address),
        h("dt", {}, "네트워크"), h("dd", {}, `${p.net_type} (${U} net_type)`),
        h("dt", {}, "메모·태그"), h("dd", { class: p.secondary_address ? "mono" : "muted" }, p.secondary_address ?? "없음"),
        h("dt", {}, "출금 방식"), h("dd", {}, "일반 출금"),
        h("dt", {}, "남은 시간"), timer),
    ];
  }
  const p = req.params;
  const { quote, base } = splitMarket(p.market);
  const bid = p.side === "bid";
  return [
    h("p", { class: "muted" }, `${U} 주문 승인 요청`),
    h("div", { class: "amount" }, upbitSummary(req)),
    h("dl", { class: "kv" },
      h("dt", {}, "마켓"), h("dd", {}, p.market),
      h("dt", {}, "종류"), h("dd", {}, bid ? "시장가 매수" : "시장가 매도"),
      bid && h("dt", {}, "주문 총액"), bid && h("dd", {}, `${fmtQuote(p.price ?? "", quote)} (${quote})`),
      !bid && h("dt", {}, "수량"), !bid && h("dd", {}, `${fmtCoin(p.volume ?? "", base)} (${base})`),
      h("dt", {}, "주문 ID"), h("dd", { class: "mono" }, p.identifier),
      h("dt", {}, "남은 시간"), timer),
    h("p", { class: "muted small" }, UPBIT_LIMIT_NOTE),
  ];
}

/** 승인 상세. 서명할 값은 params에서 직접 표시한다. */
/**
 * 승인 흐름 띠: AI 요청 → AID 서버 전달 → 이 금고 확인·서명 → 거래소. 지금 어디인지 보여 준다.
 * stage: 3 = 이 금고에서 확인 중, 4 = 거래소로 전송됨, "stopped" = 금고에서 멈춤(거절·정책)
 */
export function flowStrip(stage: 3 | 4 | "stopped"): HTMLElement {
  const nodes: [string, Place | null][] = [
    ["AI가 요청", null],
    ["AID 서버가 전달", "cloud"],
    ["이 금고가 확인·서명", "phone"],
    ["거래소", null],
  ];
  const at = stage === "stopped" ? 3 : stage;
  return h(
    "ol",
    { class: `flow ${stage === "stopped" ? "stopped" : ""}`, "aria-label": "승인 흐름" },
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
      h("p", { class: "muted" }, "출금 승인 요청"),
      h("div", { class: "amount" }, `${req.params.amount} ${req.params.coin}`),
      h("dl", { class: "kv" },
        h("dt", {}, "받는 곳"), h("dd", {}, h("strong", {}, req.params.to_label)),
        h("dt", {}, "주소(전체)"), h("dd", { class: "mono" }, req.params.address),
        h("dt", {}, "네트워크"), h("dd", {}, req.params.netWork),
        h("dt", {}, "주문 ID"), h("dd", { class: "mono" }, req.params.withdrawOrderId),
        h("dt", {}, "남은 시간"), timer),
    ];
  return [
    h("p", { class: "muted" }, "현물 주문 승인 요청"),
    h("div", { class: "amount" }, `${req.params.symbol} ${req.params.side === "BUY" ? "매수" : "매도"}`),
    h("dl", { class: "kv" },
      h("dt", {}, "유형"), h("dd", {}, req.params.type === "MARKET" ? "시장가" : "지정가"),
      req.params.quoteOrderQty !== undefined && h("dt", {}, "주문 금액"), req.params.quoteOrderQty !== undefined && h("dd", {}, `${req.params.quoteOrderQty} (quote 자산)`),
      req.params.quantity !== undefined && h("dt", {}, "수량"), req.params.quantity !== undefined && h("dd", {}, `${req.params.quantity} (base 자산)`),
      req.params.price !== undefined && h("dt", {}, "가격"), req.params.price !== undefined && h("dd", {}, req.params.price),
      h("dt", {}, "주문 ID"), h("dd", { class: "mono" }, req.params.newClientOrderId),
      h("dt", {}, "남은 시간"), timer),
  ];
}

/** 참고 카드(서버 제공, 서명에 쓰이지 않음) */
export function approvalRefView(req: ExchangeApprovalRequest): HTMLElement {
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "참고 (서버 제공, 서명에 쓰이지 않음)"),
    req.display?.first_time_address && h("p", { class: "warn" }, "처음 보내는 주소입니다. 주소를 한 글자씩 확인하세요."),
    req.display?.fee && h("p", { class: "small" }, `예상 수수료: ${req.display.fee}`),
    req.display?.net_amount && h("p", { class: "small" }, `예상 실수령: ${req.display.net_amount}`),
    req.intent_text && h("p", { class: "small" }, "AI가 받은 요청: “", req.intent_text, "”"),
    h("p", { class: "muted small" }, `요청 ID ${req.approval_id} · 생성 ${new Date(req.created_at).toLocaleTimeString()}`),
  );
}

export async function renderApproval(root: HTMLElement, id: string, record: VaultRecord, api: VaultApi, go: (r: string) => void): Promise<void> {
  let a: ExchangeApprovalRequest | undefined;
  try {
    a = (await api.pending()).find((x) => x.approval_id === id);
  } catch (e) {
    return mount(root, h("section", { class: "card" }, h("p", { class: "bad" }, errorText(e)), h("button", { onclick: () => go("#/") }, "목록")));
  }
  if (!a) return mount(root, h("section", { class: "card" }, h("p", {}, "요청이 없거나 이미 처리되었습니다."), h("button", { onclick: () => go("#/") }, "목록")));
  const req = a;

  const timer = h("dd", { class: "time-left" }, fmtRemaining(remaining(req)));
  const approveBtn = h("button", {}, "생체 인증 후 승인");
  // 승인 세션(D13): 현물 주문이고 세션이 살아 있으면 탭으로 승인한다. 출금은 언제나 생체 인증.
  const sessionBtn = h("button", { hidden: true });
  const sessionNote = h("p", { class: "muted small" });
  const rejectBtn = h("button", { class: "danger" }, "거절");
  const out = h("div", {});
  let working = false;
  const renderMode = () => {
    const v = sessionCovers(req.kind, record.credential_id, Date.now(), req.exchange) ? activeSession() : null;
    sessionBtn.hidden = !v;
    if (v) sessionBtn.textContent = `승인 (세션 ${fmtSession(v)})`;
    approveBtn.className = v ? "secondary" : "";
    approveBtn.textContent = v ? "생체 인증으로 승인" : "생체 인증 후 승인";
    sessionNote.textContent =
      req.kind === "withdraw" && activeSession()
        ? "출금은 승인 세션과 관계없이 매번 생체 인증합니다."
        : req.exchange === "upbit" && activeSession()
        ? `${venueName("upbit")} 요청은 승인 세션과 관계없이 매번 생체 인증합니다.`
        : v
          ? "승인 세션 중입니다. 내용을 확인하고 탭하면 서명합니다(현물 주문만)."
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

  const params = approvalParamsView(req, timer);
  const ref = approvalRefView(req);

  const busy = (b: boolean) => { working = b; rejectBtn.disabled = b; renderMode(); };

  const approve = async (viaSession: boolean) => {
    busy(true);
    out.replaceChildren(h("p", { class: "muted" }, viaSession ? "승인 세션 → 금고 정책 검사 → 서명" : "생체 인증 → 금고 정책 검사 → 서명"));
    try {
      let opened;
      let auth: "passkey" | "session" = "passkey";
      let started = false;
      if (viaSession) {
        opened = takeSession(req.kind, record.credential_id, Date.now(), req.exchange);
        if (!opened) {
          busy(false);
          out.replaceChildren(h("p", { class: "warn" }, "승인 세션이 끝났습니다. 생체 인증으로 승인하세요."));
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
          h("p", { class: "bad" }, "금고 정책에 맞지 않아 서명하지 않았고, 요청을 거절했습니다."),
          h("ul", {}, ...res.policy.reasons.map((r) => h("li", {}, `${POLICY_TEXT[r.code] ?? r.code}: ${r.detail}`))),
          h("button", { class: "secondary", onclick: () => go("#/") }, "목록으로"),
        );
        return;
      }
      // 하루 한도(D26) 기록: 서명한 요청은 전송될 수 있으므로 전송 전에 센다
      const charged = chargedAmount(req, opened.policy);
      if (charged) await recordUsage({ at: Date.now(), ...charged });
      const resp = await api.submit(res.submission);
      if (resp.status === "sent") root.querySelector("ol.flow")?.replaceWith(flowStrip(4));
      out.replaceChildren(h("div", {},
        h("p", { class: resp.status === "sent" ? "ok" : "bad" }, resp.status === "sent" ? "승인 완료" : `전송 실패 (${resp.status})`),
        started && h("p", { class: "small" }, `승인 세션을 시작했습니다: ${sessionMinutes()}분 동안 현물 주문은 생체 인증 없이 탭으로 승인합니다(최대 10건, 출금 제외). 홈에서 지금 잠글 수 있습니다.`),
        resp.detail && h("p", { class: "small" }, resp.detail),
        api.mode === "demo" &&
          h("details", {},
            h("summary", { class: "small" }, "서명한 쿼리 보기"),
            h("p", { class: "mono" }, res.query),
            "signature" in res.submission
              ? h("p", { class: "mono" }, `signature=${res.submission.signature}`)
              : h("p", { class: "muted small" }, `${venueName("upbit")}: 이 쿼리의 SHA-512 해시를 JWT(HS512)에 넣어 서명했습니다. JWT는 화면에 표시하지 않습니다.`)),
        h("button", { class: "secondary", onclick: () => go("#/") }, "목록으로"),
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
    h("header", { class: "top" }, h("h1", {}, "승인 요청"), h("button", { class: "link", onclick: () => go("#/") }, "목록")),
    flowStrip(3),
    (isMockExchange() || (api.mode === "demo" && req.exchange === "upbit")) &&
      h("p", { class: "mock-note" }, `${req.exchange === "upbit" ? venueName("upbit") : "모의 거래소"}: 실제 자산은 이동하지 않습니다. 승인·서명 절차는 실제와 같습니다.`),
    h("p", { class: "muted small" }, `거래소: ${venueName(req.exchange)}`),
    h("section", { class: "card" }, ...params),
    ref,
    h("section", { class: "card" },
      h("p", { class: "small" }, "위 금액·주소·네트워크가 맞을 때만 승인하세요. 승인하면 이 값에만 유효한 서명이 만들어집니다."),
      sessionNote, sessionBtn, approveBtn, rejectBtn, out),
  );
}
