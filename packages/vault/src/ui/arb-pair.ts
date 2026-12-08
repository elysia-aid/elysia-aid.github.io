import { PACIFICA_MAINNET_TABLE, PHOENIX_MAINNET_TABLE, decimalToUnits, type ArbPairSendResponse, type ArbPairStatusResponse, type ArbPairVenue, type PacificaMainnetTable, type PhoenixMainnetTable } from "@elysia-aid/shared";
import { errorText, h, mount } from "../dom.js";
import type { VaultRecord } from "../envelope.js";
import { unb64u } from "../b64.js";
import { evaluatePrf } from "../passkey.js";
import type { ArbCleanupOpts, ArbPairApi } from "../arb-pair/api.js";
import { localCleanupRecords, normalizeSizeInput, type CleanupRecords } from "../arb-pair/cleanup-record.js";
import { approveArbPair, reviewArbPair, type ArbPairReview } from "../arb-pair/flow.js";
import { phoenixKeyBinding } from "../phoenix/sealed-key.js";
import {
  addPacificaLedgerEntry,
  addPhoenixLedgerEntry,
  loadPacificaLedger,
  loadPacificaMainnetKey,
  loadPhoenixDelegateKey,
  loadPhoenixLedger,
  type StoredPacificaMainnetKey,
  type StoredPhoenixDelegateKey,
} from "../store.js";
import { arbPlanView } from "./arb-plan.js";
import { orderExpired, startOrderTimer } from "./phoenix-order.js";
import { t } from "../i18n/index.js";

/**
 * 화면 #/arb/<쌍 ID>: Pacifica ↔ Phoenix 수동 아비트리지 승인(#153).
 * 계획 카드(ui/arb-plan.ts, 시안 G4 구성 요소) → 막힌 이유 → 주 버튼(생체 인증 1회로 두 다리 서명) → "이 값에만" → 거절 → 결과.
 * 결과가 한쪽만 보냄·결과 불명이면 "남은 다리 정리" 버튼을 보인다(그 거래소의 reduce-only 단일 승인 요청을 서버가 미리 채워 만들고,
 * 사람이 그 화면에서 다시 승인해야 나간다. 자동 정리 없음). 두 다리를 다 보냈어도 한쪽만 체결됐으면 체결 확인 체크 뒤 같은 정리를 쓴다(#170).
 * 두 거래소가 이 금고에서 켜져 있어야 한다(Pacifica agent 키, Phoenix 위임 키). 켜는 일은 각 거래소 화면에서 한다.
 * 서버가 준 글자는 textContent로만 넣는다(dom.ts).
 */

export interface ArbPairScreenOptions {
  unlock?: () => Promise<BufferSource>;
  tables?: { pacifica: PacificaMainnetTable | null; phoenix: PhoenixMainnetTable | null };
  now?: () => number;
  loadKeys?: () => Promise<{ pacifica: StoredPacificaMainnetKey | null; phoenix: StoredPhoenixDelegateKey | null }>;
  /** 정리 수량 기록(기본: 이 기기의 저장소, 이슈 #170) */
  cleanupRecords?: CleanupRecords;
  ledgers?: {
    pacifica: () => Promise<import("../store.js").PhoenixLedgerEntry[]>;
    addPacifica: (e: import("../store.js").PhoenixLedgerEntry, today: string) => Promise<void>;
    phoenix: () => Promise<import("../store.js").PhoenixLedgerEntry[]>;
    addPhoenix: (e: import("../store.js").PhoenixLedgerEntry, today: string) => Promise<void>;
  };
}

const VENUE_ROUTE: Record<ArbPairVenue, string> = { pacifica: "#/pacifica/", phoenix: "#/phoenix/" };

/**
 * 결과 조각: 쌍 결과와 다리별 결과. 한쪽만 보냄·결과 불명이면 정리 버튼(cleanup)을 붙인다.
 * 두 다리를 다 보냈으면(both_sent) IOC라 한쪽만 체결됐을 수 있으므로 "한쪽만 체결됐나요?" 칸을 붙인다(이슈 #170 중간 1):
 * 사람이 거래소 화면에서 확인했다는 체크를 해야 다리별 버튼이 켜지고, 서버에도 그 표시(fill_checked)를 보낸다.
 * detail·order_id·tx_signature는 서버가 준 글자다(textContent로만).
 */
export function arbDoneView(
  send: ArbPairSendResponse,
  kind: "open" | "close",
  cleanup?: (venue: ArbPairVenue, opts: ArbCleanupOpts) => Promise<void>,
  allowed?: readonly ArbPairVenue[],
  legSizes?: { pacifica: string; phoenix: string },
): HTMLElement {
  const legLine = (venue: ArbPairVenue) => {
    const l = send[venue];
    return h(
      "li",
      { "data-venue": venue, "data-status": l.status },
      `${t(`arbp.venue.${venue}` as const)}: ${t(`arbp.leg.${l.status}` as const)}`,
      l.order_id ? h("span", { class: "mono small" }, ` #${l.order_id}`) : false,
      l.tx_signature ? h("span", { class: "mono small" }, ` ${l.tx_signature.slice(0, 12)}…`) : false,
      l.detail ? h("div", { class: "muted small" }, l.detail) : false,
    );
  };
  const needsCleanup = send.outcome === "one_leg" || send.outcome === "unknown";
  // 정리할 다리: 진입 쌍이면 보낸(또는 모르는) 다리, 닫기 쌍이면 보내지 못한(또는 모르는) 다리
  // 서버가 정한 목록(allowed, 상태 조회)이 있으면 그것만 쓴다: 이미 정리 요청이 살아 있는 다리는 버튼을 보이지 않는다(리뷰 2회차)
  const cleanupVenues = (["pacifica", "phoenix"] as const).filter((v) => {
    if (allowed) return allowed.includes(v);
    const s = send[v].status;
    return s === "send_unknown" || (kind === "open" ? s === "sent" : s !== "sent");
  });
  const out = h("div", { class: "muted small", id: "arb-cleanup-result", role: "status" });
  // 정리 수량 = 거래소 화면에서 확인한 그 다리의 체결 수량(이슈 #170 운영 리뷰 중간). IOC는 일부만 체결될 수 있어
  // 다리 수량 전체로 정리하면 같은 마켓의 개인 포지션이 더 줄 수 있다. 서버도 0 초과·다리 수량 이하·수량 단위 배수를 검사한다
  const filledInput = h("input", { type: "text", inputmode: "decimal", autocomplete: "off", id: "arb-filled-size", "aria-describedby": "arb-filled-help" }) as HTMLInputElement;
  const filledBox = h(
    "div",
    { id: "arb-filled" },
    h("label", { class: "small", for: "arb-filled-size" }, t("arbp.done.filledSize")),
    filledInput,
    h("p", { class: "muted small", id: "arb-filled-help" }, legSizes ? t("arbp.done.filledHelpSizes", { pacifica: legSizes.pacifica, phoenix: legSizes.phoenix }) : t("arbp.done.filledHelp")),
  );
  /** 입력한 체결 수량(정규 10진수, 0 초과, 알면 다리 수량 이하). 틀리면 이유를 보이고 null */
  const readFilled = (v: ArbPairVenue): string | null => {
    // "0.20"·".5"·"1." 같은 표기는 정규형으로 바꿔 받는다(리뷰: 형식만 다른 값을 0 이하처럼 거부하지 않게)
    const s = normalizeSizeInput(filledInput.value);
    if (s === null || decimalToUnits(s) <= 0n) {
      out.textContent = t("arbp.done.filledInvalid");
      return null;
    }
    if (legSizes && decimalToUnits(s) > decimalToUnits(legSizes[v])) {
      out.textContent = t("arbp.done.filledOverLeg", { size: legSizes[v] });
      return null;
    }
    return s;
  };
  const run = async (v: ArbPairVenue, fillChecked: boolean) => {
    if (!cleanup) return;
    const filledSize = readFilled(v);
    if (!filledSize) return;
    try {
      await cleanup(v, { filledSize, ...(fillChecked ? { fillChecked: true } : {}) });
    } catch (e) {
      out.textContent = errorText(e);
    }
  };
  // both_sent: 체결 확인 체크를 해야 버튼이 켜진다. 서버 목록(allowed)이 있으면 그것만, 없으면(방금 보낸 결과) 두 거래소 모두
  const partialVenues = (["pacifica", "phoenix"] as const).filter((v) => (allowed ? allowed.includes(v) : true));
  const partial =
    send.outcome === "both_sent" && cleanup && partialVenues.length > 0
      ? (() => {
          const check = h("input", { type: "checkbox", id: "arb-fill-check" }) as HTMLInputElement;
          const buttons = partialVenues.map(
            (v) =>
              h("button", {
                class: "secondary",
                id: `arb-partial-${v}`,
                disabled: true,
                onclick: async () => {
                  if (!check.checked) return;
                  await run(v, true);
                },
              }, t(kind === "open" ? "arbp.done.partialCleanupOpen" : "arbp.done.partialCleanupClose", { venue: t(`arbp.venue.${v}` as const) })) as HTMLButtonElement,
          );
          check.addEventListener("change", () => buttons.forEach((b) => (b.disabled = !check.checked)));
          return h(
            "details",
            { class: "other", id: "arb-partial" },
            h("summary", {}, t("arbp.done.partial.title")),
            h("p", { class: "warn small", id: "arb-partial-note" }, t(kind === "open" ? "arbp.done.partialOpen" : "arbp.done.partialClose")),
            // 한 쌍에서 한 다리만 정리한다: 두 다리 모두 일부 체결이면 이 버튼으로는 한 다리만 맞출 수 있다(운영 리뷰: 한계를 화면에)
            h("p", { class: "muted small", id: "arb-partial-both" }, t("arbp.done.partialBoth")),
            h("label", { class: "small" }, check, ` ${t("arbp.done.fillCheck")}`),
            filledBox,
            ...buttons,
          );
        })()
      : false;
  return h(
    "div",
    { class: "order-done", id: "arb-done", "data-outcome": send.outcome },
    h("p", { class: send.outcome === "both_sent" ? "ok" : "bad", id: "arb-done-title" }, t(`arbp.done.${send.outcome}` as const)),
    h("ul", { class: "small", id: "arb-done-legs" }, legLine("pacifica"), legLine("phoenix")),
    send.outcome === "both_sent" && h("p", { class: "muted small" }, t(kind === "open" ? "arbp.done.noteOpen" : "arbp.done.noteClose")),
    needsCleanup && h("p", { class: "warn small", id: "arb-cleanup-note" }, t("arbp.done.cleanupNote")),
    needsCleanup && cleanup && cleanupVenues.length > 0 && filledBox,
    ...(needsCleanup && cleanup
      ? cleanupVenues.map((v) =>
          h("button", {
            class: "secondary",
            id: `arb-cleanup-${v}`,
            onclick: () => run(v, false),
          }, t("arbp.done.cleanup", { venue: t(`arbp.venue.${v}` as const) })),
        )
      : []),
    partial,
    out,
  );
}

export async function renderArbPair(root: HTMLElement, go: (r: string) => void, record: VaultRecord, api: ArbPairApi, arbId: string, opts: ArbPairScreenOptions = {}): Promise<void> {
  const unlock = opts.unlock ?? (() => evaluatePrf(record.credential_id, unb64u(record.prf_salt), record.meta.rp_id));
  const binding = phoenixKeyBinding(record);
  const tables = opts.tables ?? { pacifica: PACIFICA_MAINNET_TABLE, phoenix: PHOENIX_MAINNET_TABLE };
  const now = opts.now ?? Date.now;
  const ledgers = opts.ledgers ?? { pacifica: loadPacificaLedger, addPacifica: addPacificaLedgerEntry, phoenix: loadPhoenixLedger, addPhoenix: addPhoenixLedgerEntry };
  const keys = await (opts.loadKeys ?? (async () => ({ pacifica: await loadPacificaMainnetKey(), phoenix: await loadPhoenixDelegateKey() })))();
  const out = h("p", { class: "small", role: "status", id: "arb-out" });
  const area = h("div", {});
  const header = h("header", { class: "top" }, h("h1", {}, t("arbp.ui.title")), h("button", { class: "link", onclick: () => go("#/") }, t("common.home")));

  const cleanupRecords = opts.cleanupRecords ?? localCleanupRecords(now);
  const cleanup = (id: string) => async (venue: ArbPairVenue, o: ArbCleanupOpts) => {
    const r = await api.cleanup(id, venue, o);
    // 사람이 넣은 수량을 서버가 돌려준 승인 ID로 이 기기에 남긴다. 그 승인을 검토할 때 주문 수량과 대조한다(서버 값만 믿지 않음)
    cleanupRecords.put({ approval_id: r.approval_id, venue, filled_size: o.filledSize, at_ms: now() });
    go(`${VENUE_ROUTE[venue]}${r.approval_id}`);
  };

  const guarded = (fn: () => Promise<void>) => async () => {
    try {
      out.textContent = "";
      await fn();
    } catch (e) {
      out.textContent = errorText(e);
    }
  };

  let pending: unknown[] = [];
  try {
    pending = await api.pending();
  } catch (e) {
    mount(root, header, h("section", { class: "card" }, h("p", { class: "bad" }, errorText(e))));
    return;
  }
  const raw = pending.find((p) => (p as { arb_id?: unknown }).arb_id === arbId);
  if (!raw) {
    // 대기 중이 아니면 상태를 묻고, 한쪽만 보냄·결과 불명이면 결과와 정리 버튼을 다시 보인다
    let st: ArbPairStatusResponse | null = null;
    try {
      st = await api.status(arbId);
    } catch (e) {
      out.textContent = errorText(e);
    }
    mount(
      root,
      header,
      h("section", { class: "card", id: "arb-screen" },
        st?.result
          ? arbDoneView(st.result, st.kind, cleanup(arbId), st.cleanup_venues ?? [], st.leg_sizes)
          : st?.status === "unknown"
            ? // 전송 중 멈춰 결과 기록이 없는 쌍: 다리별로 모른다고 보이고, 버튼은 서버가 정한 거래소에만
              arbDoneView({ outcome: "unknown", pacifica: { status: "send_unknown" }, phoenix: { status: "send_unknown" } }, st.kind, cleanup(arbId), st.cleanup_venues ?? [], st.leg_sizes)
            : h("p", { class: "muted", id: "arb-not-pending" }, st ? t("arbp.ui.notPending", { status: t(`arbp.status.${st.status}` as const) }) : t("phx.orders.focusMissing"))),
      out,
    );
    return;
  }

  const draw = async () => {
    const rev = reviewArbPair(raw, keys, tables, { pacifica: await ledgers.pacifica(), phoenix: await ledgers.phoenix() }, now());
    if (!rev) {
      area.replaceChildren(h("p", { class: "bad" }, t("arbp.flow.malformed")));
      return;
    }
    area.replaceChildren(card(rev));
  };

  const card = (rev: ArbPairReview): HTMLElement => {
    const a = rev.approval;
    const why = [...rev.problems];
    const setup: HTMLElement[] = [];
    // 거래소가 이 금고에서 아직 켜지지 않았으면 그 화면으로 보낸다(같은 승인으로 돌아오지는 않는다: 쌍은 5분 안에 만료된다)
    if (!keys.pacifica) setup.push(h("button", { class: "secondary", id: "arb-setup-pacifica", onclick: () => go("#/pacifica") }, t("arbp.ui.setupPacifica")));
    if (!keys.phoenix) setup.push(h("button", { class: "secondary", id: "arb-setup-phoenix", onclick: () => go("#/phoenix") }, t("arbp.ui.setupPhoenix")));
    const result = h("div", {});
    const expired = orderExpired(a.expires_at, now());
    const primary = h("button", {
      class: "order-approve",
      id: `arb-approve-${a.arb_id}`,
      disabled: why.length > 0 || !rev.plan,
      "data-expire-off": true,
      onclick: guarded(async () => {
        if (!keys.pacifica || !keys.phoenix) throw new Error(t("arbp.ui.needBoth"));
        const r = await approveArbPair(raw, {
          api,
          pacificaKey: keys.pacifica,
          phoenixKey: keys.phoenix,
          tables,
          pacificaLedger: ledgers.pacifica,
          addPacificaLedger: ledgers.addPacifica,
          phoenixLedger: ledgers.phoenix,
          addPhoenixLedger: ledgers.addPhoenix,
          unlock,
          binding,
          now,
        });
        // 같은 쌍에는 금고가 다시 서명하지 않는다(어느 결과든 버튼을 막는다)
        primary.disabled = true;
        reject.disabled = true;
        result.replaceChildren(arbDoneView(r, a.kind, cleanup(a.arb_id), undefined, { pacifica: a.legs.pacifica.params.amount, phoenix: a.legs.phoenix.params.size }));
      }),
    }, t("arbp.ui.approve")) as HTMLButtonElement;
    const reject = h("button", {
      class: "secondary",
      id: `arb-reject-${a.arb_id}`,
      onclick: guarded(async () => {
        await api.reject(a.arb_id, { reason: "user_rejected" });
        primary.disabled = true;
        reject.disabled = true;
        result.replaceChildren(h("p", { id: "arb-rejected" }, t("phx.orders.rejected")));
      }),
    }, t("phx.orders.reject")) as HTMLButtonElement;
    const box = h(
      "div",
      { class: "approval order-card", id: `arb-card-${a.arb_id}`, "data-expires": a.expires_at },
      rev.plan ? arbPlanView(rev.plan, { kind: a.kind, now: now(), expiresAt: a.expires_at }) : h("p", { class: "bad" }, t("arbp.ui.noPlan")),
      h("p", { class: "muted small" }, t("arbp.ui.oneAuth")),
      h("details", { class: "other order-details" },
        h("summary", {}, t("ord.details")),
        h("h3", {}, "Pacifica"),
        rev.pac ? h("dl", { class: "kv" }, ...rev.pac.lines.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])) : false,
        h("h3", {}, "Phoenix"),
        rev.phx ? h("dl", { class: "kv" }, ...rev.phx.lines.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])) : false),
      why.length > 0 && h("div", { class: "why-blocked", id: `arb-why-${a.arb_id}`, role: "note" }, ...why.map((p) => h("p", { class: "bad small" }, p))),
      h("p", { class: "bad small order-expired", hidden: !expired }, t("ord.expired")),
      ...setup,
      primary,
      h("p", { class: "muted small only-these" }, t("ord.onlyThese")),
      reject,
      result,
    );
    startOrderTimer(root, box, now);
    return box;
  };

  await draw();
  mount(root, header, h("section", { class: "card", id: "arb-screen" }, area), out);
}
