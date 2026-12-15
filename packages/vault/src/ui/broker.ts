import type { BrokerInfoResponse, BrokerLinkView, BrokerPlanStatusView } from "@elysia-aid/shared";
import { errorText, h, mount } from "../dom.js";
import type { VaultRecord } from "../envelope.js";
import { viewWithPasskey } from "../session.js";
import { loadBrokerApprovalKey, saveBrokerApprovalKey } from "../store.js";
import { BrokerApiError, type BrokerApi } from "../broker/api.js";
import { ensureBrokerApprovalKey, reviewBrokerPlan, signLink, signPlan, signStop, signUnlink, type BrokerKeyIo, type BrokerPlanReview } from "../broker/flow.js";
import { fmtDateTime, t } from "../i18n/index.js";

/**
 * 브로커 보관 방식 화면(docs/broker-link-contract.md).
 * - #/broker: 브로커 연결. Elysia 웹 My Exchanges에서 만든 코드를 넣고 → 생체 인증 → 승인 키(없으면 만든다)로 aid-link 서명 → 서버.
 *   연결돼 있으면 연결된 거래소(출금 차단 확인 여부 포함)·진행 중인 계획과 해제(생체 인증 → aid-unlink 서명). 서버는 활성 링크가 있으면
 *   새 링크를 받지 않는다(먼저 해제). Elysia 웹에서 해제했다면 "새 코드로 다시 연결"로 연결한다(서버가 broker-api에 확인한다).
 * - #/broker/plan/<승인 ID>: 계획 승인. params로 화면을 직접 만든다(규칙 3): 거래소·예산·레버리지·가격 차이·손절·기간·최악 손실 안내,
 *   한쪽 다리 잔존 위험, 거래소별 출금 차단 확인, 보관 방식 고지(계약 문구)와 남는 위험. 출금 차단이 확인되지 않은 거래소가 있으면
 *   따로 확인(체크)해야 승인 버튼이 켜진다. 생체 인증 → aid-broker-plan 서명(승인 시각 = 지금) → 서버 → 상태.
 *   진행 중인 계획은 "지금 청산하고 멈추기"(생체 인증 → aid-broker-stop 서명, close_runs: true)를 보낼 수 있다.
 * 서버가 준 글자는 textContent로만 넣는다(dom.ts). 생체 인증은 금고 패스키로 금고를 여는 것(viewWithPasskey)으로 한다.
 */

export interface BrokerScreenOptions {
  /** 생체 인증(기본: 금고 패스키로 금고 열기). 시험에서 바꿔 넣는다 */
  confirm?: () => Promise<void>;
  keys?: BrokerKeyIo;
  now?: () => number;
}

const defaults = (record: VaultRecord, o: BrokerScreenOptions) => ({
  confirm: o.confirm ?? (async () => void (await viewWithPasskey(record))),
  keys: o.keys ?? { load: () => loadBrokerApprovalKey(), save: (k) => saveBrokerApprovalKey(k) },
  now: o.now ?? Date.now,
});

const EXCHANGE_NAME: Record<string, string> = { bybit: "Bybit", mexc: "MEXC" };
const exName = (x: string) => EXCHANGE_NAME[x] ?? x;

function exchangesView(link: BrokerLinkView): HTMLElement {
  if (!link.exchanges.length) return h("p", { class: "muted small", id: "broker-no-exchanges" }, t("brk.linked.none"));
  return h(
    "ul",
    { id: "broker-exchanges" },
    ...link.exchanges.map((x) =>
      h(
        "li",
        { "data-exchange": x.exchange, "data-status": x.status, "data-withdraw": x.withdraw_blocked },
        t("brk.ex.line", { name: exName(x.exchange), status: x.status === "active" ? t("brk.ex.active") : t("brk.ex.inactive", { status: x.status }) }) +
          (x.can_trade_futures ? "" : t("brk.ex.noFutures")) +
          (x.withdraw_blocked === "verified" ? t("brk.ex.withdrawVerified") : t("brk.ex.withdrawUnknown")),
      ),
    ),
  );
}

/** 서버 오류를 금고 말로(활성 링크가 있어 새 링크를 받지 않았을 때) */
function linkErrorText(e: unknown): string {
  if (e instanceof BrokerApiError && e.status === 409 && e.message.startsWith("link_active")) return t("brk.link.active");
  return errorText(e);
}

export async function renderBrokerLink(root: HTMLElement, go: (r: string) => void, record: VaultRecord, api: BrokerApi, opts: BrokerScreenOptions = {}): Promise<void> {
  const { confirm, keys, now } = defaults(record, opts);
  const header = h("header", { class: "top" }, h("h1", {}, t("brk.title")), h("button", { class: "link", onclick: () => go("#/") }, t("common.home")));
  const out = h("p", { class: "small", role: "status", id: "broker-out" });
  let info: BrokerInfoResponse | null;
  try {
    info = await api.info();
  } catch (e) {
    return mount(root, header, h("section", { class: "card" }, h("p", { class: "bad" }, errorText(e))));
  }
  if (!info || !info.enabled) {
    return mount(root, header, h("section", { class: "card", id: "broker-off" }, h("p", { class: "muted" }, info ? t("brk.off") : t("brk.unsupported")), info?.reason ? h("p", { class: "muted small" }, info.reason) : false));
  }
  const account = info.aid_account;
  const busy = (b: HTMLButtonElement, fn: () => Promise<void>) => async () => {
    b.disabled = true;
    try {
      out.textContent = "";
      await fn();
    } catch (e) {
      out.textContent = linkErrorText(e);
      out.className = "small bad";
    } finally {
      b.disabled = false;
    }
  };
  /** 코드 입력 → 생체 인증 → 승인 키(없으면 만든다)로 aid-link 서명 → 서버. id 앞머리로 처음 연결·다시 연결을 나눈다 */
  const linkForm = (id: "broker" | "broker-relink", goLabel: string) => {
    const code = h("input", { id: `${id}-code`, autocomplete: "off", autocapitalize: "characters", spellcheck: "false", maxlength: "12", placeholder: "ABCD-EFGH", "aria-label": t("brk.code.label") }) as HTMLInputElement;
    const btn = h("button", { id: id === "broker" ? "broker-link" : "broker-relink" }, goLabel) as HTMLButtonElement;
    const result = h("div", {});
    btn.addEventListener(
      "click",
      busy(btn, async () => {
        // 코드 모양을 먼저 본다(생체 인증 전에 틀린 코드를 알린다)
        if (!/^[0-9A-Za-z]{4}-?[0-9A-Za-z]{4}$/.test(code.value.replace(/\s/g, ""))) throw new Error(t("brk.code.invalid"));
        await confirm();
        out.textContent = t("brk.link.working");
        const { key } = await ensureBrokerApprovalKey(keys, new Date(now()));
        const v = await api.link(await signLink(key, code.value, account, now()));
        out.textContent = "";
        btn.disabled = true;
        result.replaceChildren(h("div", { id: `${id}-link-done` }, h("p", { class: "ok" }, t("brk.link.done")), exchangesView(v)));
      }),
    );
    return { code, btn, result };
  };

  if (info.link) {
    const link = info.link;
    const unlinkBtn = h("button", { class: "secondary", id: "broker-unlink" }, t("brk.unlink.go")) as HTMLButtonElement;
    unlinkBtn.addEventListener(
      "click",
      busy(unlinkBtn, async () => {
        const key = await keys.load();
        if (!key) throw new Error(t("brk.key.missing"));
        await confirm();
        await api.unlink(await signUnlink(key, link.link_id, account, now()));
        mount(root, header, h("section", { class: "card", id: "broker-unlinked" }, h("p", { class: "ok" }, t("brk.unlink.done")), h("button", { onclick: () => go("#/broker") }, t("brk.title"))));
      }),
    );
    const running = info.plans ?? [];
    const relink = linkForm("broker-relink", t("brk.relink.go"));
    return mount(
      root,
      header,
      h("section", { class: "card", id: "broker-linked" },
        h("h2", {}, t("brk.linked.title")),
        h("p", { class: "muted small" }, t("brk.linked.at", { time: fmtDateTime(link.linked_at) })),
        exchangesView(link),
        running.length > 0 &&
          h("div", { id: "broker-running" },
            h("h3", {}, t("brk.plans.title")),
            h("ul", {}, ...running.map((p) => h("li", { "data-approval": p.approval_id }, t("brk.plans.line", { id: p.external_id ?? "-", status: t(`brk.status.${p.status}` as const) }), " ", h("button", { class: "link", onclick: () => go(`#/broker/plan/${p.approval_id}`) }, t("common.open")))))),
        h("p", { class: "muted small" }, t("brk.key.note")),
        h("p", { class: "muted small" }, t("brk.unlink.note")),
        unlinkBtn,
        h("details", { id: "broker-relink-box" },
          h("summary", {}, t("brk.relink.title")),
          h("p", { class: "muted small" }, t("brk.relink.note")),
          h("label", { for: "broker-relink-code" }, t("brk.code.label")),
          relink.code,
          relink.btn,
          relink.result)),
      out,
    );
  }

  const { code, btn: linkBtn, result } = linkForm("broker", t("brk.link.go"));
  mount(
    root,
    header,
    h("section", { class: "card", id: "broker-link-screen" },
      h("p", {}, t("brk.desc")),
      h("ol", { class: "small" }, h("li", {}, t("brk.how.1")), h("li", {}, t("brk.how.2")), h("li", {}, t("brk.how.3"))),
      h("label", { for: "broker-code" }, t("brk.code.label")),
      code,
      h("p", { class: "muted small" }, t("brk.key.note")),
      linkBtn,
      result),
    out,
  );
}

function statusView(v: BrokerPlanStatusView): HTMLElement {
  return h(
    "div",
    { id: "broker-status", "data-status": v.status },
    h("h3", {}, t("brk.status.title")),
    h("p", { class: v.status === "failed" ? "bad" : v.status === "active" ? "ok" : "" }, t(`brk.status.${v.status}` as const)),
    v.broker ? h("p", { class: "muted small" }, t("brk.status.broker", { id: v.external_id ?? "-", status: v.broker.status })) : false,
    v.broker?.runs ? h("p", { class: "muted small" }, t("brk.status.runs", { active: v.broker.runs.active, closed: v.broker.runs.closed, stopped: v.broker.runs.stopped_out })) : false,
    v.detail ? h("p", { class: "muted small" }, t("brk.status.detail", { detail: v.detail })) : false,
  );
}

/** 계획 카드: params에서 금고가 직접 만든 값만 */
function planCard(rev: BrokerPlanReview): HTMLElement {
  const p = rev.approval.params;
  const row = (k: string, v: string, id: string) => [h("dt", {}, k), h("dd", { id }, v)];
  return h(
    "div",
    {},
    h("p", { class: rev.approval.mode === "real" ? "bad" : "muted small", id: "broker-mode" }, rev.approval.mode === "real" ? t("brk.plan.mode.real") : t("brk.plan.mode.test")),
    h("p", {}, t("brk.plan.lead")),
    h("div", { class: "warn", id: "broker-custody", role: "note", "data-custody": "broker" }, h("p", { id: "broker-custody-mode" }, h("strong", {}, t("brk.plan.custodyMode"))), h("p", { id: "broker-custody-notice" }, t("brk.plan.custody")), h("p", { id: "broker-risk" }, t("brk.plan.risk")), h("p", { id: "broker-one-leg" }, t("brk.plan.oneLeg"))),
    h(
      "dl",
      { class: "kv", id: "broker-plan" },
      ...row(t("brk.f.exchanges"), p.exchanges.map(exName).join(" · "), "broker-f-exchanges"),
      ...row(t("brk.f.budget"), t("brk.v.usdt", { n: p.budget }), "broker-f-budget"),
      ...row(t("brk.f.leverage"), t("brk.v.leverage", { n: p.leverage }), "broker-f-leverage"),
      ...row(t("brk.f.entry"), t("brk.v.pct", { n: p.entry_gap_pct }), "broker-f-entry"),
      ...row(t("brk.f.exit"), t("brk.v.pct", { n: p.close_at_gap_pct }), "broker-f-exit"),
      ...row(t("brk.f.stop"), t("brk.v.pct", { n: p.stop_loss_gap_pct }), "broker-f-stop"),
      ...row(t("brk.f.window"), t("brk.v.window", { hours: rev.hours }), "broker-f-window"),
      ...row(t("brk.f.worst"), t("brk.v.usdt", { n: rev.worstUsdt }), "broker-f-worst"),
      ...row(t("brk.f.withdraw"), p.exchanges.map((x) => `${exName(x)}: ${rev.withdrawUnknown.includes(x) ? t("brk.w.unknown") : t("brk.w.verified")}`).join(" · "), "broker-f-withdraw"),
      ...row(t("brk.f.expires"), fmtDateTime(rev.approval.expires_at), "broker-f-expires"),
    ),
    h("p", { class: "muted small" }, t("brk.worst.note")),
    h("p", { class: "muted small" }, t("brk.plan.picker")),
  );
}

export async function renderBrokerPlan(root: HTMLElement, go: (r: string) => void, record: VaultRecord, api: BrokerApi, approvalId: string, opts: BrokerScreenOptions = {}): Promise<void> {
  const { confirm, keys, now } = defaults(record, opts);
  const header = h("header", { class: "top" }, h("h1", {}, t("brk.plan.title")), h("button", { class: "link", onclick: () => go("#/") }, t("common.home")));
  const out = h("p", { class: "small", role: "status", id: "broker-out" });
  const status = h("div", {});
  /** 상태 + (진행 중이면) 지금 청산하고 멈추기: 생체 인증 → aid-broker-stop(close_runs: true) 서명 → 서버 */
  const showStatus = (v: BrokerPlanStatusView) => {
    const planId = v.external_id;
    const linkId = v.link_id;
    if (!((v.status === "active" || v.status === "stopping") && planId && linkId)) return status.replaceChildren(statusView(v));
    const closeBtn = h("button", { class: "secondary", id: "broker-close" }, t("brk.close.go")) as HTMLButtonElement;
    closeBtn.addEventListener("click", async () => {
      closeBtn.disabled = true;
      try {
        out.textContent = "";
        out.className = "small";
        const key = await keys.load();
        if (!key) throw new Error(t("brk.key.missing"));
        await confirm();
        out.textContent = t("brk.close.working");
        const after = await api.stop(approvalId, await signStop(key, { linkId, planId }, now()));
        out.textContent = t("brk.close.done");
        out.className = "small ok";
        showStatus(after);
      } catch (e) {
        out.textContent = errorText(e);
        out.className = "small bad";
        closeBtn.disabled = false;
      }
    });
    status.replaceChildren(statusView(v), h("div", { class: "warn", id: "broker-close-box", role: "note" }, h("h3", {}, t("brk.close.title")), h("p", { class: "small" }, t("brk.close.note")), closeBtn));
  };
  const refresh = h("button", { class: "link", id: "broker-refresh" }, t("brk.status.refresh")) as HTMLButtonElement;
  refresh.addEventListener("click", async () => {
    try {
      out.textContent = "";
      showStatus(await api.plan(approvalId));
    } catch (e) {
      out.textContent = errorText(e);
    }
  });
  let raw: unknown;
  try {
    raw = (await api.pending()).find((a) => a.approval_id === approvalId);
  } catch (e) {
    return mount(root, header, h("section", { class: "card" }, h("p", { class: "bad" }, errorText(e))));
  }
  if (!raw) {
    // 대기 중이 아니면 상태만 보인다(승인했거나 거절·만료됨). 진행 중이면 지금 청산하고 멈추기
    try {
      showStatus(await api.plan(approvalId));
    } catch (e) {
      out.textContent = errorText(e);
    }
    return mount(root, header, h("section", { class: "card", id: "broker-plan-screen" }, h("p", { class: "muted", id: "broker-not-pending" }, t("brk.plan.notPending")), status, refresh), out);
  }
  const rev = reviewBrokerPlan(raw, now());
  if (!rev) return mount(root, header, h("section", { class: "card", id: "broker-plan-screen" }, h("p", { class: "bad", id: "broker-malformed" }, t("brk.plan.malformed"))));

  // 출금 차단이 확인되지 않은 거래소가 있으면 따로 확인(체크)해야 승인할 수 있다
  const ack = rev.withdrawUnknown.length > 0 ? (h("input", { type: "checkbox", id: "broker-withdraw-ack" }) as HTMLInputElement) : null;
  const blocked = () => rev.problems.length > 0 || (ack !== null && !ack.checked);
  const approve = h("button", { class: "order-approve", id: "broker-approve", disabled: blocked() }, t("brk.plan.approve")) as HTMLButtonElement;
  const reject = h("button", { class: "secondary", id: "broker-reject" }, t("brk.plan.reject")) as HTMLButtonElement;
  ack?.addEventListener("change", () => {
    if (!approve.dataset.done) approve.disabled = blocked();
  });
  const lock = () => {
    approve.dataset.done = "1";
    approve.disabled = true;
    reject.disabled = true;
    if (ack) ack.disabled = true;
  };
  approve.addEventListener("click", async () => {
    if (blocked()) return;
    approve.disabled = true;
    try {
      out.textContent = "";
      out.className = "small";
      const key = await keys.load();
      if (!key) throw new Error(t("brk.key.missing"));
      await confirm();
      out.textContent = t("brk.plan.working");
      // 승인 시각 = 생체 인증을 마친 지금(§4 starts_at)
      const v = await api.approve(approvalId, await signPlan(key, raw, now()));
      lock();
      out.textContent = t("brk.plan.sent");
      out.className = "small ok";
      showStatus(v);
    } catch (e) {
      out.textContent = errorText(e);
      out.className = "small bad";
      approve.disabled = blocked();
    }
  });
  reject.addEventListener("click", async () => {
    try {
      out.textContent = "";
      const v = await api.reject(approvalId);
      lock();
      out.textContent = t("brk.plan.rejected");
      status.replaceChildren(statusView(v));
    } catch (e) {
      out.textContent = errorText(e);
    }
  });
  mount(
    root,
    header,
    h("section", { class: "card", id: "broker-plan-screen", "data-expires": rev.approval.expires_at },
      planCard(rev),
      ack !== null &&
        h("div", { class: "warn", id: "broker-withdraw-unknown", role: "note" },
          h("label", { for: "broker-withdraw-ack" }, ack, " ", t("brk.plan.withdrawAck", { names: rev.withdrawUnknown.map(exName).join("·") }))),
      rev.problems.length > 0 && h("div", { class: "why-blocked", id: "broker-why", role: "note" }, ...rev.problems.map((p) => h("p", { class: "bad small" }, p))),
      approve,
      reject,
      status,
      refresh),
    out,
  );
}
