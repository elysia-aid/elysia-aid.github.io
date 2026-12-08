import { ArbPlanDraft, isPhoenixVenue, type ArbPlanVenue } from "@elysia-aid/shared";
import { errorText, h, mount } from "../dom.js";
import { fmtDateTime, t, type MsgKey } from "../i18n/index.js";
import { lamportsToSol } from "../phoenix/sol-return.js";
import type { AllowlistReview } from "../plan/allowlist-gate.js";
import { approvePlan, PlanFlowError, type PlanDeps } from "../plan/flow.js";
import { buildPlanScope, type PlanProblem, type PlanRowKey, type PlanScope } from "../plan/scope.js";
import { phantomLaunchUrl } from "../solana/phantom-deeplink.js";
import { deviceKind } from "./guide.js";

/**
 * 화면 #/plan/<계획 ID>: 자동 아비트리지 계획 승인(시안 G4, 이슈 #131 할 일 1).
 *
 * - 값은 금고가 초안에서 직접 만든 범위(buildPlanScope)에서만 가져온다(규칙 3). 서버가 보낸 요약 숫자는 쓰지 않는다.
 * - 빠진 칸이 하나라도 있거나 문제가 있으면 승인 버튼을 열지 않는다(규칙 12). 정책 값으로 채운 칸은 "기본값(정책)"으로 표시한다.
 * - 공유 계정 다리는 위험(정상 운영 실행 몫, BAS 탈취 시 최대 2배, 미체결이어도 보낸 진입 수량 기준)을 보여 주고
 *   사용자가 이 화면에서 직접 체크해야 연다. 초안의 personal_reduction_accepted는 체크 기본값으로 쓰지 않는다.
 * - 최악의 경우: 강제되는 값의 최악 손실과, 강제 아닌 것(한쪽 다리 정리·BAS 탈취·정지·서명기 재부팅·미체결·장애)을 늘 보인다.
 * - 버튼 하나(생체 인증 1회)로 위임장·키·봉인·수수료 SOL(Phantom 1회)까지 한다. 취소하면 아무것도 보내지 않는다.
 * 서버가 준 글자(마켓 기호 등)는 textContent로만 넣는다(dom.ts).
 */


const hours = (s: number) => String(Math.round((s / 3600) * 100) / 100);
const venueName = (v: ArbPlanVenue) => t(`plan.venue.${v}` as MsgKey);
const sideName = (s: "long" | "short") => t(s === "long" ? "plan.leg.long" : "plan.leg.short");
const pct = (bps: number) => String(bps / 100);

function problemText(p: PlanProblem): string {
  switch (p.code) {
    case "venue_not_connected":
    case "venue_auto_blocked":
    case "venue_unavailable":
      return t(`plan.problem.${p.code}`, { venue: venueName(p.venue) });
    case "params":
      return t("plan.problem.params", { codes: p.failures.join(", ") || "-" });
    case "worst_case":
      return t("plan.problem.worst_case", { reason: p.reason });
    default:
      return t(`plan.problem.${p.code}` as MsgKey);
  }
}

function rowValue(key: PlanRowKey, s: PlanScope): string {
  const d = s.draft!;
  const p = s.draftParams;
  switch (key) {
    case "duration":
      return d.duration_s !== undefined ? t("plan.val.duration", { hours: hours(d.duration_s) }) : "";
    case "markets":
      return d.asset !== undefined && s.minGapPct !== null ? t("plan.val.markets", { asset: d.asset, gap: s.minGapPct }) : "";
    case "venues":
      return s.legs.map((l) => venueName(l.venue)).join(", ");
    case "budget":
      return p && s.budgetUsdc ? t("plan.val.budget", { total: s.budgetUsdc, leg: p.legs[0].notional_budget_usdc, margin: p.legs[0].margin_budget_usdc }) : "";
    case "leverage":
      return d.leverage !== undefined ? t("plan.val.leverage", { x: d.leverage }) : "";
    case "orderSize":
      return p ? t("plan.val.orderSize", { size: p.legs[0].max_order_notional_usdc }) : "";
    case "tolerance":
      return p ? t("plan.val.tolerance", { entry: pct(p.price_tolerance_bps.entry), exit: pct(p.price_tolerance_bps.exit) }) : "";
    case "stop":
      return p ? t("plan.val.stop", { stop: pct(p.stop.price_bps), limit: pct(p.stop.limit_tolerance_bps) }) : "";
    case "expiry":
      return p ? t("plan.val.expiry", { entry: fmtDateTime(p.window.entry_expires_s * 1000), exit: fmtDateTime(p.window.exit_expires_s * 1000) }) : "";
    case "maxLoss":
      return d.max_loss_usdc !== undefined ? t("plan.val.maxLoss", { loss: d.max_loss_usdc }) : "";
    case "entryRound":
      return p ? t("plan.val.entryRound", { min: Math.round((p.entry_window_s ?? 300) / 60) }) : "";
  }
}

/** 최악의 경우(접는 행, 기본 펼침). 강제 아님 항목은 늘 보인다 */
function worstView(s: PlanScope): HTMLElement {
  const w = s.worst;
  const small = s.draftParams?.limit_class === "small";
  return h(
    "details",
    { class: "plan-worst", id: "plan-worst", open: true },
    h("summary", {}, t("plan.worst.title")),
    w && h("p", { class: "warn small", id: "plan-worst-total" }, t("plan.worst.total", { total: w.worst_total_usdc })),
    h("p", { class: "warn small", id: "plan-worst-one-leg" }, t("plan.worst.oneLeg", { wait: s.draftParams?.one_leg_wait_s ?? 30 })),
    h("p", { class: "warn small", id: "plan-worst-bas" }, t("plan.worst.bas")),
    h("p", { class: "warn small", id: "plan-worst-enclave" }, t("plan.worst.enclave")),
    h("p", { class: "warn small", id: "plan-worst-unfilled" }, t("plan.worst.unfilled")),
    h("p", { class: "warn small", id: "plan-worst-outage" }, t("plan.worst.outage")),
    small && h("p", { class: "muted small", id: "plan-worst-small" }, t("plan.worst.small")),
  );
}

function legView(s: PlanScope, i: 0 | 1, accepted: boolean, onAccept: (v: boolean) => void): HTMLElement {
  const l = s.legs[i]!;
  const wl = s.worst?.legs.find((x) => x.venue === l.arbVenue && x.market === l.market);
  const box = h("input", { type: "checkbox", id: `plan-accept-${i}` }) as HTMLInputElement;
  box.checked = accepted;
  box.addEventListener("change", () => onAccept(box.checked));
  return h(
    "div",
    { class: "plan-leg", id: `plan-leg-${i}`, "data-venue": l.venue, "data-shared": l.shared ? "1" : "0" },
    h("p", {}, h("strong", {}, t("plan.leg.head", { venue: venueName(l.venue), market: l.market, side: sideName(l.side) }))),
    l.shared &&
      h(
        "div",
        { class: "warn small", id: `plan-shared-${i}` },
        h("p", {}, t("plan.leg.shared", { venue: venueName(l.venue) })),
        h("p", { id: `plan-shared-normal-${i}` }, t("plan.leg.sharedNormal", { n: wl?.personal_reduction_notional_usdc ?? "-" })),
        h("p", { id: `plan-shared-worst-${i}` }, t("plan.leg.sharedWorst", { n2: wl?.personal_reduction_worst_notional_usdc ?? "-" })),
        h("p", { id: `plan-shared-unfilled-${i}` }, t("plan.leg.sharedUnfilled")),
        h("label", { class: "check" }, box, " ", t("plan.leg.accept", { venue: venueName(l.venue) })),
      ),
  );
}

export interface PlanApproveUi {
  accepted: [boolean, boolean];
  allowlistOk: boolean;
  /** 이 화면에 그린 허용 목록(버전·요약값). 승인은 이 값으로만 한다(그리지 않았으면 null) */
  shownList: { version: number; digest: string } | null;
  reviewedAtS: number;
}

const short = (hex: string, n = 12) => `${hex.slice(0, n)}…`;

/**
 * 허용 측정값 목록 재승인 칸(#131 운영 결정 1번): "enclave 버전이 바뀌었습니다"와 새 목록 항목(빌드 커밋·측정값 요약·사유)·변경 이력을 보이고,
 * 사용자가 체크하면 계획 승인과 같은 생체 인증 1회로 승인한다. 이력이 없으면(형식상 있을 수 없음) null → 승인 버튼을 열지 않는다.
 * 목록 글자는 금고 내장 목록에서만 오고 textContent로만 넣는다.
 */
function allowlistReviewView(p: AllowlistReview, ui: PlanApproveUi, change: () => void): HTMLElement | null {
  if (p.list.changes.length === 0) return null;
  const isNew = (v: number) => p.approved_version === null || v > p.approved_version;
  return h(
    "div",
    { id: "plan-allowlist", "data-version": String(p.list.version), "data-reason": p.reason },
    h("p", { class: "warn small", id: "plan-allowlist-head" }, t(p.reason === "list_changed" ? "plan.allowlist.changed" : "plan.allowlist.first", { from: p.approved_version ?? "-", to: p.list.version })),
    h("p", { class: "small" }, t("plan.allowlist.entries")),
    p.list.entries.length === 0
      ? h("p", { class: "muted small", id: "plan-allowlist-empty" }, t("plan.allowlist.none"))
      : h(
          "ul",
          { class: "small", id: "plan-allowlist-entries" },
          ...p.list.entries.map((e, i) =>
            h(
              "li",
              { id: `plan-allowlist-entry-${i}`, class: "mono" },
              t("plan.allowlist.entry", { commit: short(e.commit), build: e.build, pcr0: short(e.pcr0), pcr1: short(e.pcr1), pcr2: short(e.pcr2), added: fmtDateTime(e.added_at) }),
              h("br", {}),
              h("span", { class: "muted" }, e.reason),
            ),
          ),
        ),
    h("p", { class: "small" }, t("plan.allowlist.history")),
    h(
      "ol",
      { class: "small", id: "plan-allowlist-changes" },
      ...p.list.changes.map((c) =>
        h("li", { "data-version": String(c.version), "data-new": isNew(c.version) ? "1" : "0", class: isNew(c.version) ? "" : "muted" }, `v${c.version} · ${fmtDateTime(c.date)} · `, c.summary, isNew(c.version) ? ` (${t("plan.allowlist.new")})` : ""),
      ),
    ),
    h(
      "label",
      { class: "check" },
      (() => {
        const b = h("input", { type: "checkbox", id: "plan-allowlist-accept" }) as HTMLInputElement;
        b.checked = ui.allowlistOk;
        b.addEventListener("change", () => {
          ui.allowlistOk = b.checked;
          change();
        });
        return b;
      })(),
      " ",
      t("plan.allowlist.accept"),
    ),
  );
}

/**
 * 승인 카드. accepted·allowlistOk는 이 화면 상태(사용자 체크)다. onChange는 체크가 바뀌면 다시 그리게 부른다.
 */
export function planApproveView(
  raw: unknown,
  d: Pick<PlanDeps, "mode" | "connected" | "now" | "allowlist">,
  ui: PlanApproveUi,
  on: { change: () => void; approve: () => void; decline: () => void },
): { el: HTMLElement; scope: PlanScope; canApprove: boolean } {
  // 화면에 보이는 기간·만료는 reviewedAtS 기준이고, 승인은 같은 값으로 봉인한다(approvePlan reviewedAtS)
  const s = buildPlanScope(raw, { mode: d.mode, nowS: ui.reviewedAtS, connected: d.connected, accepted: ui.accepted });
  // 허용 목록이 바뀌었으면(운영 결정 1번) 이 화면에 목록·이력을 보이고, 보인 목록(버전·요약값)을 승인 근거로 넘긴다
  const pendingList = d.allowlist?.pending() ?? null;
  const listView = pendingList ? allowlistReviewView(pendingList, ui, on.change) : null;
  ui.shownList = pendingList && listView ? { version: pendingList.list.version, digest: pendingList.digest } : null;
  const sharedOk = s.legs.length === 2 && s.legs.every((l) => !l.shared || l.accepted);
  // 목록·이력을 보이지 못했으면(listView 없음) 열지 않는다
  const canApprove = s.approvable && (!pendingList || (listView !== null && ui.allowlistOk));
  const problems = [
    ...(s.missing.length ? [t("plan.problem.missing", { keys: s.missing.map((k) => t(`plan.row.${k}` as MsgKey)).join(", ") })] : []),
    ...s.problems.map(problemText),
    ...(s.legs.length === 2 && !sharedOk ? [t("plan.problem.accept")] : []),
  ];
  const d0 = s.draft;
  const card = h(
    "section",
    { class: "card plan-approve", id: "plan-approve", "data-approvable": canApprove ? "1" : "0" },
    h("p", { class: d.mode === "real" ? "warn real-badge" : "muted small mode-badge", id: "plan-mode", "data-mode": d.mode }, t(d.mode === "real" ? "plan.mode.real" : "plan.mode.test")),
    // 실제 모드(규칙 11): 실제 다리만(가상 거래소 없음, Pacifica 자동 다리는 E8 전까지 막힘)
    d.mode === "real" && h("p", { class: "warn small", id: "plan-real-legs" }, t("plan.realLegs")),
    h("h2", {}, t("plan.title")),
    h(
      "div",
      { class: "plan-big" },
      h("div", { class: "plan-big-cell", id: "plan-budget" }, h("div", { class: "muted small" }, t("plan.big.budget")), h("div", { class: "amount" }, s.budgetUsdc ? `${s.budgetUsdc} USDC` : "—")),
      h(
        "div",
        { class: "plan-big-cell", id: "plan-max-loss" },
        h("div", { class: "muted small" }, t("plan.big.maxLoss")),
        h("div", { class: "amount" }, d0?.max_loss_usdc !== undefined ? `${d0.max_loss_usdc} USDC` : "—"),
      ),
    ),
    h("p", { class: "muted small", id: "plan-max-loss-note" }, t("plan.big.maxLossNote")),
    d0 &&
      h(
        "dl",
        { class: "kv order-rows", id: "plan-scope" },
        ...s.rows.flatMap((r) => [
          h("dt", {}, t(`plan.row.${r.key}` as MsgKey)),
          h(
            "dd",
            { id: `plan-row-${r.key}`, "data-missing": r.missing ? "1" : "0", "data-policy": r.fromPolicy ? "1" : "0" },
            r.missing ? h("span", { class: "bad" }, t("plan.val.missing")) : rowValue(r.key, s),
            r.fromPolicy && !r.missing ? h("span", { class: "muted small" }, ` · ${t("plan.val.policy")}`) : false,
          ),
        ]),
      ),
    worstView(s),
    s.legs.length === 2 &&
      h(
        "div",
        { id: "plan-legs" },
        legView(s, 0, ui.accepted[0], (v) => {
          ui.accepted[0] = v;
          on.change();
        }),
        legView(s, 1, ui.accepted[1], (v) => {
          ui.accepted[1] = v;
          on.change();
        }),
      ),
    s.feeSolLamports !== null &&
      h(
        "p",
        { class: "small", id: "plan-fee-sol" },
        t("plan.feeSol", { sol: lamportsToSol(s.feeSolLamports) }),
        s.draftParams?.legs.some((l) => isPhoenixVenue(l.venue) && l.venue === "mock-phoenix") ? ` ${t("plan.feeSol.virtual")}` : "",
        // 메인넷 다리(실제 모드)면 Phantom 왕복을 미리 알린다(#180)
        s.draftParams?.legs.some((l) => l.venue === "phoenix") ? ` ${t("plan.feeSol.wallet")}` : "",
      ),
    listView ?? false,
    problems.length > 0 && h("ul", { class: "bad small", id: "plan-problems" }, ...problems.map((p) => h("li", {}, p))),
    h("div", { class: "plan-box muted small", id: "plan-box" }, h("p", {}, t("plan.box.phone")), h("p", {}, t("plan.box.checked")), h("p", { id: "plan-box-sealed" }, t("plan.box.sealed"))),
    h("button", { id: "plan-approve-btn", disabled: !canApprove, onclick: on.approve }, t("plan.approve")),
    h("button", { class: "secondary", id: "plan-decline", onclick: on.decline }, t("plan.decline")),
    h("p", { class: "muted small only-these" }, t("plan.only")),
    h("div", { class: "small", id: "plan-result", role: "status" }),
  );
  return { el: card, scope: s, canApprove };
}

export function flowErrorText(e: unknown): string {
  if (e instanceof PlanFlowError) return t(`plan.flow.${e.code}` as MsgKey, { detail: e.detail });
  return errorText(e);
}

/**
 * #/plan/<id>: 서버의 초안 목록에서 그 계획을 찾아 그린다.
 * navigate: 메인넷 수수료 SOL을 Phantom으로 보낼 때 그 주소로 옮긴다(#180, 스위치가 켜졌을 때만 불린다)
 */
export async function renderPlanApprove(
  root: HTMLElement,
  go: (r: string) => void,
  planId: string,
  d: PlanDeps,
  navigate: (url: string) => void = (url) => location.assign(phantomLaunchUrl(url, deviceKind())),
): Promise<void> {
  let drafts: unknown[] = [];
  try {
    drafts = await d.api.drafts();
  } catch (e) {
    return mount(root, h("section", { class: "card" }, h("p", { class: "bad" }, errorText(e)), h("button", { onclick: () => go("#/") }, t("plan.back"))));
  }
  const raw = drafts.find((x) => ArbPlanDraft.shape.plan_id.safeParse((x as { plan_id?: unknown })?.plan_id).success && (x as { plan_id: string }).plan_id === planId);
  if (!raw) return mount(root, h("section", { class: "card", id: "plan-none" }, h("p", {}, t("plan.list.none")), h("button", { onclick: () => go("#/") }, t("plan.back"))));
  // 체크 기본값은 언제나 꺼짐(초안의 personal_reduction_accepted를 쓰지 않는다)
  const ui: PlanApproveUi = { accepted: [false, false], allowlistOk: false, shownList: null, reviewedAtS: Math.floor(d.now() / 1000) };
  let busy = false;
  let first = true;
  const draw = (notice?: string) => {
    // 그릴 때마다 지금 시각으로 기간을 다시 계산해 보인다(승인은 이 값 그대로, 60초 안에만)
    ui.reviewedAtS = Math.floor(d.now() / 1000);
    const v = planApproveView(raw, d, ui, {
      change: () => draw(),
      approve: async () => {
        if (busy) return;
        busy = true;
        const out = root.querySelector<HTMLElement>("#plan-result")!;
        const btn = root.querySelector<HTMLButtonElement>("#plan-approve-btn")!;
        btn.disabled = true;
        out.textContent = t("plan.working");
        try {
          let wallet = false;
          await approvePlan(raw, [ui.accepted[0], ui.accepted[1]], d, {
            approveAllowlist: ui.allowlistOk && ui.shownList ? ui.shownList : undefined,
            reviewedAtS: ui.reviewedAtS,
            onWallet: (url) => {
              wallet = true;
              navigate(url);
            },
          });
          // Phantom으로 간 경우 돌아오면 Phantom 마무리 화면이 이어 간다
          if (!wallet) go("#/plan");
        } catch (e) {
          // 화면이 오래 열려 있었다: 새 기간으로 다시 그리고 다시 확인하게 한다
          if (e instanceof PlanFlowError && e.code === "review_stale") {
            busy = false;
            draw(flowErrorText(e));
            return;
          }
          out.textContent = flowErrorText(e);
          out.className = "bad small";
          btn.disabled = false;
        } finally {
          busy = false;
        }
      },
      decline: async () => {
        try {
          await d.api.decline(planId);
          mount(root, h("section", { class: "card", id: "plan-declined" }, h("p", {}, t("plan.declined")), h("button", { onclick: () => go("#/") }, t("plan.back"))));
        } catch (e) {
          root.querySelector<HTMLElement>("#plan-result")!.textContent = errorText(e);
        }
      },
    });
    // 체크를 바꿀 때는 다시 그려도 화면 위치를 옮기지 않는다
    if (first) mount(root, v.el);
    else root.replaceChildren(v.el);
    first = false;
    if (notice) {
      const out = root.querySelector<HTMLElement>("#plan-result")!;
      out.textContent = notice;
      out.className = "warn small";
    }
  };
  draw();
}
