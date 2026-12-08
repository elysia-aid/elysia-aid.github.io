import { PACIFICA_MAINNET_TABLE, type PacificaAgentResponse, type PacificaInfoResponse, type PacificaMainnetTable } from "@elysia-aid/shared";
import { h, mount, errorText } from "../dom.js";
import type { VaultRecord } from "../envelope.js";
import { unb64u } from "../b64.js";
import { evaluatePrf } from "../passkey.js";
import type { PacificaApi } from "../pacifica/api.js";
import { approvePacifica, newPacificaMainnetKey, planAgentManage, reviewPacifica, runAgentManage, runBoundCheck, type PacificaReview } from "../pacifica/trade-flow.js";
import { phoenixKeyBinding } from "../phoenix/sealed-key.js";
import { disconnectPhantom, idbPhantomStore, phantomStatus, startPhantomAgentManage, startPhantomConnect, type PhantomDeps, type PhantomStore } from "../phoenix/phantom-flow.js";
import { phantomLaunchUrl } from "../solana/phantom-deeplink.js";
import type { PhantomRelayApi } from "../solana/phantom-relay-api.js";
import { discoverWalletStandard, type MainWallet, type MainWalletConnector } from "../solana/wallet-standard.js";
import {
  addPacificaLedgerEntry,
  deletePacificaMainnetKey,
  loadPacificaLedger,
  loadPacificaMainnetKey,
  savePacificaMainnetKey,
  type StoredPacificaMainnetKey,
} from "../store.js";
import { deviceKind } from "./guide.js";
import { pacificaBoundOf } from "./hub.js";
import { vaultPasskeyCheck } from "./pacifica-agent.js";
import { pacificaCardView, pacificaDoneView, pacificaNeedsView, pacificaPhantomStepsView } from "./pacifica-order.js";
import { orderExpired, startOrderTimer } from "./phoenix-order.js";
import { t, fmtDateTime } from "../i18n/index.js";

/**
 * 화면 #/pacifica: Pacifica 메인넷 소액 수동 거래(#152 할 일 6). Phoenix 화면(ui/phoenix.ts)을 그대로 본뜬다(운영 세션 지시 2026-12-08).
 * ① 메인 지갑 연결(Wallet Standard 또는 Phantom 앱, Phoenix와 같은 Phantom 세션) ② agent 키 만들기·지우기(봉투 봉인, 생체 인증)
 * ③ agent 키 등록·해지(bind_agent_wallet·revoke_agent_wallet = 메인 지갑 서명, 생체 인증 뒤) ④ 등록 확인(없는 주문 취소, agent 키 서명)
 * ⑤ 주문 승인(주문마다 생체 인증 1회 + agent 키. 메인 지갑 서명은 없다).
 * 흐름 함수는 pacifica/trade-flow.ts를 그대로 쓴다(서명·재검증 로직은 바꾸지 않는다).
 * 켜짐 = 서버에 이 키의 등록 기록이 있고 등록 확인까지 끝남(Phoenix의 "위임 기록 있음"에 해당, 운영 세션 지시).
 * 해지는 서버에서 Pacifica가 꺼져 있어도 연다(#160 결정: 꺼지면 해지만 보낸다).
 * 서버·지갑이 준 글자는 textContent로만 넣는다(dom.ts).
 */

const short = (s: string) => (s.length > 16 ? `${s.slice(0, 6)}…${s.slice(-6)}` : s);
const keep = (...xs: (Node | string | false | null | undefined)[]): (Node | string)[] => xs.filter((x): x is Node | string => !!x);

export interface PacificaScreenOptions {
  win?: Window;
  /** 키 지우기 확인(패스키). 기본은 금고 레코드의 패스키 */
  authorize?: () => Promise<void>;
  /** 생체 인증으로 PRF(agent 키 봉투 열쇠)를 받는다. 기본은 금고 레코드의 패스키 */
  unlock?: () => Promise<BufferSource>;
  /** 시험에서 가짜 표를 넣는다. 기본은 shared의 PACIFICA_MAINNET_TABLE(사람이 채운다) */
  table?: PacificaMainnetTable | null;
  now?: () => number;
  phantom?: { relay: PhantomRelayApi | null; store?: PhantomStore; navigate?: (url: string) => void; base?: string };
  /** #/pacifica/<승인 ID>: 그 주문 하나만 주문 화면(12, 꺼져 있으면 I-3)으로 그린다 */
  focus?: string;
  loadKey?: () => Promise<StoredPacificaMainnetKey | null>;
}

/** 등록·해지 결과 한 줄. detail은 서버가 준 문구다 */
function agentResultLine(kind: "bind" | "revoke", r: PacificaAgentResponse): HTMLElement {
  const ok = r.delivery === "accepted";
  return h("p", { class: ok ? "ok" : "bad", id: "pacifica-agent-result", "data-delivery": r.delivery },
    ok ? (kind === "bind" ? t("pact.ui.agent.bound") : t("pact.ui.agent.revoked")) : t("pact.ui.agent.failed", { delivery: r.delivery, detail: r.detail ?? String(r.status ?? "") }));
}

export async function renderPacifica(root: HTMLElement, go: (r: string) => void, record: VaultRecord, api: PacificaApi, opts: PacificaScreenOptions = {}): Promise<void> {
  const win = opts.win ?? window;
  const authorize = opts.authorize ?? vaultPasskeyCheck(record);
  const unlock = opts.unlock ?? (() => evaluatePrf(record.credential_id, unb64u(record.prf_salt), record.meta.rp_id));
  const binding = phoenixKeyBinding(record);
  const table = opts.table === undefined ? PACIFICA_MAINNET_TABLE : opts.table;
  const now = opts.now ?? Date.now;
  const focusId = opts.focus ?? null;
  let info: PacificaInfoResponse | null = null;
  let infoError = "";
  const loadInfo = async () => {
    try {
      info = await api.info();
      infoError = "";
    } catch (e) {
      info = null;
      infoError = errorText(e);
    }
  };
  await loadInfo();
  let wallet: MainWallet | null = null;
  let key: StoredPacificaMainnetKey | null = await (opts.loadKey ?? loadPacificaMainnetKey)();
  const phantomStore = opts.phantom?.store ?? idbPhantomStore();
  const phantomDeps: PhantomDeps = {
    store: phantomStore,
    binding,
    base: opts.phantom?.base ?? `${win.location.origin}${win.location.pathname}`,
    relay: opts.phantom?.relay ?? null,
    now,
  };
  const navigate = opts.phantom?.navigate ?? ((url: string) => win.location.assign(phantomLaunchUrl(url, deviceKind())));
  let phantom = phantomStatus(await phantomStore.loadSession(), now());
  /** Phantom으로 메인 지갑 서명을 받을 수 있는지(연결됐고 agent 키의 메인 지갑과 같음) */
  const phantomReady = () => phantom.state === "connected" && !!key && phantom.address === key.account;
  /** 서버 기록이 이 금고의 agent 키인지 */
  const linkIsMine = () => !!info?.link && !!key && info.link.agent_wallet === key.publicKey && info.link.account === key.account;

  const statusArea = h("div", {});
  const walletArea = h("div", {});
  const phantomArea = h("div", {});
  const keyArea = h("div", {});
  const agentArea = h("div", {});
  const checkArea = h("div", {});
  const ordersArea = h("div", {});
  const out = h("p", { class: "small", role: "status", id: "pacifica-out" });
  // 주문 화면(focus)에는 등록·확인 영역이 붙지 않으므로, 그 결과를 여기에 보인다
  const focusResult = h("div", { role: "status", id: "pacifica-focus-result" });
  /** 등록·확인 결과 줄을 보이는 곳: 설정 화면이면 해당 영역 맨 위, 주문 화면이면 focusResult */
  const showResult = (area: HTMLElement, ...nodes: HTMLElement[]) => {
    if (focusId) focusResult.replaceChildren(...nodes);
    else area.prepend(...nodes);
  };

  const guarded = (fn: () => Promise<void>) => async () => {
    try {
      out.textContent = "";
      await fn();
    } catch (e) {
      out.textContent = errorText(e);
    }
  };
  const redrawAll = async () => {
    drawStatus();
    drawPhantom();
    drawKey();
    await drawOrders();
  };

  const drawStatus = () => {
    if (!info) {
      statusArea.replaceChildren(h("p", { class: "bad", id: "pacifica-status" }, t("pact.ui.status.infoFailed", { error: infoError })));
      return;
    }
    const rows: Node[] = [h("p", { class: info.enabled ? "ok" : "bad", id: "pacifica-status", "data-enabled": String(info.enabled) }, info.enabled ? t("pact.ui.status.open") : t("pact.ui.status.closed"))];
    // 닫힌 이유(reasons)는 서버가 준 문구다(번역하지 않는다)
    if (!info.enabled) rows.push(h("ul", { id: "pacifica-reasons" }, ...info.reasons.map((r) => h("li", { class: "small" }, r))));
    if (!table) rows.push(h("p", { class: "bad", id: "pacifica-no-table" }, t("pact.ui.status.noTable")));
    rows.push(h("p", { class: "muted small" }, t("pact.ui.status.limits", { perOrder: info.max_order_usdc, perDay: info.max_daily_usdc, used: info.used_today_usdc })));
    statusArea.replaceChildren(...rows);
  };

  const drawWallet = (connectors: MainWalletConnector[]) => {
    if (wallet) {
      walletArea.replaceChildren(h("p", {}, t("phx.common.connected"), h("span", { class: "mono" }, short(wallet.address)), ` (${wallet.walletName})`));
      return;
    }
    if (focusId && connectors.length === 0) {
      walletArea.replaceChildren();
      return;
    }
    walletArea.replaceChildren(
      connectors.length === 0
        ? h("p", { class: "muted small" }, t("phx.wallet.none"))
        : h("div", {}, ...connectors.map((c) =>
            h("button", {
              class: "secondary",
              onclick: guarded(async () => {
                wallet = await c.connect();
                drawWallet(connectors);
                await redrawAll();
              }),
            }, t("phx.common.connectWallet", { name: c.name })))),
    );
  };

  /** Phantom 앱 연결(Phoenix 화면과 같은 세션). 연결에는 생체 인증이 없다(#123) */
  const drawPhantom = () => {
    const rows: (Node | string | false | null | undefined)[] = [];
    if (phantom.state === "connected") {
      rows.push(
        h("p", { id: "phantom-state" }, t("phx.phantom.connected"), h("span", { class: "mono" }, short(phantom.address)), t("phx.phantom.expiresAt", { time: fmtDateTime(phantom.expires_at) })),
        key && phantom.address !== key.account && h("p", { class: "warn" }, t("pact.ui.phantom.walletMismatch")),
        h("button", {
          class: "secondary",
          id: "phantom-disconnect",
          onclick: guarded(async () => {
            const url = await disconnectPhantom(phantomDeps);
            phantom = { state: "none" };
            await redrawAll();
            if (url) navigate(url);
            else out.textContent = t("phx.phantom.cleared");
          }),
        }, t("phx.phantom.disconnect")),
      );
    } else {
      rows.push(
        phantom.state === "connecting" && h("p", { class: "muted small" }, t("phx.phantom.connecting")),
        phantom.state === "expired" && h("p", { class: "muted small" }, t("phx.phantom.expired")),
        h("button", { class: "secondary", id: "phantom-connect", onclick: guarded(async () => navigate(await startPhantomConnect(phantomDeps))) }, t("phx.phantom.connect")),
      );
    }
    rows.push(h("p", { class: "muted small" }, t("pact.ui.phantom.note")));
    phantomArea.replaceChildren(...keep(...rows));
  };

  const accountInput = h("input", { type: "text", id: "pacifica-account", autocomplete: "off", spellcheck: "false", placeholder: t("pact.ui.key.accountPlaceholder") }) as HTMLInputElement;

  const create = guarded(async () => {
    // Phantom이 연결돼 있고 칸이 비었으면 그 주소를 칸에 넣어 보여 주기만 한다(Phoenix와 같음: connect 응답은 소유 증명이 아니므로 확인 뒤 다시 누른다)
    if (!wallet && !accountInput.value.trim() && phantom.state === "connected") {
      accountInput.value = phantom.address;
      throw new Error(t("pact.ui.key.phantomFilled"));
    }
    const account = wallet?.address ?? accountInput.value.trim();
    const k = await newPacificaMainnetKey(account, await unlock(), binding);
    // 이미 다른 키가 있으면 저장소가 거부한다(등록된 이전 키를 잃지 않게)
    await savePacificaMainnetKey(k);
    key = k;
    out.textContent = t("pact.ui.key.created");
    await redrawAll();
  });

  const drawKey = () => {
    const rows: (Node | string)[] = [];
    if (key) {
      const current = key;
      rows.push(h("dl", { class: "kv", id: "pacifica-key" },
        h("dt", {}, t("pact.plan.agentKey")), h("dd", { class: "mono" }, current.publicKey),
        h("dt", {}, t("pact.plan.mainWallet")), h("dd", { class: "mono" }, current.account)));
      if (wallet && wallet.address !== current.account) rows.push(h("p", { class: "warn" }, t("pact.flow.walletMismatch")));
      rows.push(h("p", { class: "muted small" }, t("pact.ui.key.sealedNote")));
      // 서버에 이 키가 등록돼 있으면 지우기 전에 해지하게 한다(지우면 해지할 공개키를 잃는다, #160 리뷰 1회차)
      const registered = linkIsMine();
      // 서버 상태를 못 읽었으면 등록 여부를 모르므로 지우지 않게 한다(리뷰 2회차)
      const unknown = !info;
      rows.push(h("button", {
        class: "danger",
        id: "pacifica-key-delete",
        disabled: registered || unknown,
        onclick: () => keyArea.replaceChildren(
          h("p", { class: "warn" }, t("pact.ui.key.deleteWarn")),
          h("p", { class: "mono small" }, current.publicKey),
          h("button", { class: "danger", id: "pacifica-key-delete-go", onclick: guarded(async () => {
            await authorize();
            await deletePacificaMainnetKey();
            key = null;
            out.textContent = t("pact.ui.key.deleted");
            await redrawAll();
          }) }, t("phx.key.deleteConfirm")),
          h("button", { class: "secondary", onclick: drawKey }, t("common.cancel"))),
      }, t("phx.key.delete")));
      if (registered) rows.push(h("p", { class: "muted small", id: "pacifica-key-revoke-first" }, t("pact.ui.key.revokeFirst")));
      else if (unknown) rows.push(h("p", { class: "muted small", id: "pacifica-key-unknown" }, t("pact.ui.key.serverUnknown")));
    } else {
      rows.push(...keep(
        wallet
          ? h("p", {}, t("phx.key.mainWalletLabel"), h("span", { class: "mono" }, short(wallet.address)))
          : h("div", {}, h("label", { for: "pacifica-account" }, t("pact.ui.key.accountLabel")), accountInput),
        h("button", { id: "pacifica-key-create", onclick: create }, t("pact.ui.key.create")),
        h("p", { class: "muted small" }, t("pact.ui.key.createNote")),
      ));
    }
    keyArea.replaceChildren(...rows);
    drawAgent();
    drawCheck();
  };

  /** 등록·해지 결과를 받은 뒤: 서버 상태를 다시 읽고 다시 그린다 */
  const afterAgent = async (kind: "bind" | "revoke", r: PacificaAgentResponse) => {
    await loadInfo();
    await redrawAll();
    const next = kind === "bind" && r.delivery === "accepted" ? [h("p", { class: "small", id: "pacifica-next-check" }, t("pact.ui.agent.nextCheck"))] : [];
    showResult(agentArea, agentResultLine(kind, r), ...next);
  };

  /** 등록·해지 내용을 보여 주고, 확인하면 지갑 확장(runAgentManage) 또는 Phantom(startPhantomAgentManage)으로 서명을 받는다 */
  const confirmAgent = (area: HTMLElement, kind: "bind" | "revoke", current: StoredPacificaMainnetKey, back: () => void, returnTo?: string) => () => {
    const viaWallet = !!wallet;
    area.replaceChildren(...keep(
      h("p", {}, viaWallet ? t("pact.ui.agent.walletAsk") : t("pact.ui.agent.phantomAsk")),
      h("dl", { class: "kv" }, ...planAgentManage(kind, current).flatMap(([k, v]) => [h("dt", {}, k), h("dd", { class: "mono" }, v)])),
      !viaWallet && pacificaPhantomStepsView(1),
      h("button", {
        id: "pacifica-agent-go",
        onclick: guarded(async () => {
          if (wallet) {
            const r = await runAgentManage(kind, current, wallet, api, now(), { unlock, binding });
            await afterAgent(kind, r);
          } else {
            navigate(await startPhantomAgentManage(kind, current, returnTo ? { ...phantomDeps, returnTo } : phantomDeps, unlock));
          }
        }),
      }, viaWallet ? t("phx.common.signAndSend") : t("phx.delegate.phantomGo")),
      h("button", { class: "secondary", onclick: back }, t("common.cancel"))));
  };

  const drawAgent = () => {
    if (!key) {
      agentArea.replaceChildren(h("p", { class: "muted small" }, t("pact.ui.agent.needKey")));
      return;
    }
    const current = key;
    const canSign = !!wallet || phantomReady();
    const rows: (Node | string | false | null | undefined)[] = [];
    if (info?.link) {
      rows.push(h("p", { class: "small", id: "pacifica-link" }, t("pact.ui.agent.serverRecord", { agent: short(info.link.agent_wallet), time: fmtDateTime(info.link.bound_at) })));
      if (!linkIsMine()) rows.push(h("p", { class: "warn small", id: "pacifica-link-other" }, t("pact.ui.agent.otherKey")));
    }
    if (wallet && wallet.address !== current.account) rows.push(h("p", { class: "warn" }, t("pact.flow.walletMismatch")));
    else if (!canSign) rows.push(h("p", { class: "muted small", id: "pacifica-agent-how" }, phantom.state === "connected" ? t("pact.ui.phantom.walletMismatch") : t("pact.ui.agent.howTo")));
    // 등록은 서버가 열려 있을 때만. 해지는 꺼져 있어도 연다(#160 결정)
    rows.push(
      h("button", { class: "secondary", id: "pacifica-bind", disabled: !canSign || !info?.enabled, onclick: confirmAgent(agentArea, "bind", current, drawAgent) }, t("pact.ui.agent.bind")),
      h("button", { class: "secondary", id: "pacifica-revoke", disabled: !canSign, onclick: confirmAgent(agentArea, "revoke", current, drawAgent) }, t("pact.ui.agent.revoke")),
      info && !info.enabled && h("p", { class: "muted small" }, t("pact.ui.agent.revokeWhenClosed")),
    );
    agentArea.replaceChildren(...keep(...rows));
  };

  /** 등록 확인(없는 주문 취소 하나, agent 키 서명). 생체 인증 1회 */
  const runCheck = async () => {
    if (!key) throw new Error(t("pact.review.noKey"));
    const r = await runBoundCheck(key, await unlock(), binding, api, now());
    await loadInfo();
    await redrawAll();
    // detail은 서버가 준 문구다
    showResult(checkArea, h("p", { class: r.delivery === "failed" || r.delivery === "not_sent" ? "bad" : "small", id: "pacifica-check-result" }, t("pact.ui.check.sent", { delivery: r.delivery, detail: r.detail ?? "" })));
  };

  const drawCheck = () => {
    const probe = linkIsMine() ? info?.link?.probe ?? null : null;
    const bound = pacificaBoundOf(info?.link ?? null, key);
    checkArea.replaceChildren(...keep(
      probe
        ? h("p", { class: bound === "bound" ? "ok" : "bad", id: "pacifica-probe", "data-bound": bound },
            bound === "bound" ? t("pact.ui.check.ok", { time: fmtDateTime(probe.checked_at) }) : t("pact.ui.check.failed", { result: probe.agent_bound }))
        : h("p", { class: "muted small", id: "pacifica-probe", "data-bound": bound }, t("pact.ui.check.none")),
      // 탐침 이유(reasons)는 서버가 준 문구다
      probe && probe.reasons.length > 0 && h("details", { class: "other" }, h("summary", {}, t("pact.ui.check.reasons")), h("ul", {}, ...probe.reasons.map((r) => h("li", { class: "small" }, r)))),
      h("button", { class: "secondary", id: "pacifica-check", disabled: !info?.enabled || !linkIsMine(), onclick: guarded(runCheck) }, t("pact.ui.check.run")),
      h("p", { class: "muted small" }, t("pact.ui.check.note")),
    ));
  };

  const rejectButton = (id: string, result: HTMLElement) =>
    h("button", {
      class: "secondary",
      id: `pacifica-reject-${id}`,
      onclick: guarded(async () => {
        await api.reject(id, { reason: "user_rejected" });
        result.replaceChildren(h("p", {}, t("phx.orders.rejected")));
      }),
    }, t("phx.orders.reject"));

  /** I-3: Pacifica가 아직 켜지지 않음(등록·등록 확인 전). 할 수 있는 다음 한 단계를 그 자리에서 하고, 같은 주문으로 돌아온다 */
  const needsBox = (rev: PacificaReview): HTMLElement => {
    const id = rev.approval.approval_id;
    const returnTo = `#/pacifica/${id}`;
    const result = h("div", {});
    const notes: string[] = [];
    const actions: (HTMLElement | false)[] = [];
    const expired = orderExpired(rev.approval.expires_at, now());
    const setupButton = () => h("button", { class: "secondary", id: "needs-setup", onclick: () => go("#/pacifica") }, t("pact.ui.needs.setup"));
    if (!key) {
      notes.push(t("pact.review.noKey"), t("pact.ui.needs.noKey"));
      actions.push(setupButton());
    } else if (!linkIsMine()) {
      const current = key;
      if (wallet || phantomReady()) {
        actions.push(h("button", { id: "needs-enable", "data-expire-off": true, disabled: expired || !info?.enabled, onclick: confirmAgent(result, "bind", current, () => result.replaceChildren(), returnTo) }, t("pact.ui.needs.bind")));
      } else if (phantom.state === "connected") {
        notes.push(t("pact.ui.phantom.walletMismatch"));
        actions.push(setupButton());
      } else {
        notes.push(t("ord.needs.connectFirst"));
        actions.push(h("button", { id: "needs-connect", "data-expire-off": true, disabled: expired, onclick: guarded(async () => navigate(await startPhantomConnect({ ...phantomDeps, returnTo }))) }, t("phx.orders.connectPhantom")));
      }
    } else {
      // 등록은 됐고 등록 확인이 남음(또는 확인 결과가 등록 안 됨)
      notes.push(t("pact.ui.needs.checkFirst"));
      actions.push(h("button", { id: "needs-check", "data-expire-off": true, disabled: expired || !info?.enabled, onclick: guarded(runCheck) }, t("pact.ui.check.run")));
    }
    return pacificaNeedsView(rev, { now: now(), notes, actions, after: [rejectButton(id, result)], result });
  };

  /** 12 주문 승인 카드. 승인 검사·서명은 approvePacifica 그대로(생체 인증 1회) */
  const orderBox = (raw: unknown, rev: PacificaReview): HTMLElement => {
    const id = rev.approval.approval_id;
    const why = [...rev.problems];
    if (!table && !why.length) why.push(t("pact.ui.status.noTable"));
    const result = h("div", {});
    const primary = h("button", {
      class: "order-approve",
      id: `pacifica-approve-${id}`,
      disabled: why.length > 0,
      "data-expire-off": true,
      onclick: guarded(async () => {
        if (!key) throw new Error(t("pact.review.noKey"));
        const r = await approvePacifica(raw, { api, key, table, ledger: loadPacificaLedger, addLedger: addPacificaLedgerEntry, unlock, binding, now });
        // 보냈을 때만 버튼을 막는다(같은 승인에는 금고가 다시 서명하지 않는다 — 실패면 이유를 본다)
        if (r.status === "sent") primary.disabled = true;
        result.replaceChildren(pacificaDoneView(r, rev.approval.kind));
      }),
    }, rev.approval.kind === "cancel" ? t("pact.ui.orders.approveCancel") : t("phx.orders.approve")) as HTMLButtonElement;
    return pacificaCardView(rev, { now: now(), why, primary, after: [rejectButton(id, result)], result });
  };

  const drawOrders = async () => {
    if (!info?.enabled) {
      ordersArea.replaceChildren(h("p", { class: "muted small", id: "pacifica-orders-closed" }, t("pact.ui.orders.closed")));
      return;
    }
    let pending: unknown[];
    try {
      pending = await api.pending();
    } catch (e) {
      ordersArea.replaceChildren(h("p", { class: "bad" }, errorText(e)));
      return;
    }
    const shown = focusId ? pending.filter((p) => (p as { approval_id?: unknown }).approval_id === focusId) : pending;
    const missing = focusId && shown.length === 0;
    if (pending.length === 0 && !focusId) {
      ordersArea.replaceChildren(h("p", { class: "muted small", id: "pacifica-orders-none" }, t("phx.orders.none")), h("button", { class: "secondary", onclick: guarded(drawOrders) }, t("phx.orders.refresh")));
      return;
    }
    const ledger = await loadPacificaLedger();
    // 등록 확인까지 끝나지 않았으면 이 금고에서 Pacifica가 꺼진 상태다 → I-3
    const venueOff = pacificaBoundOf(info.link, key) !== "bound";
    const boxes = shown.map((raw) => {
      const rev = reviewPacifica(raw, key, table, ledger, now());
      if (!rev) return h("div", { class: "approval" }, h("p", { class: "bad" }, t("pact.flow.malformed")));
      const box = venueOff ? needsBox(rev) : orderBox(raw, rev);
      startOrderTimer(root, box, now);
      return box;
    });
    ordersArea.replaceChildren(...keep(missing && h("p", { class: "muted small", id: "pacifica-focus-missing" }, t("phx.orders.focusMissing")), ...boxes));
  };

  const discovery = discoverWalletStandard(win, (cs) => drawWallet(cs));
  win.addEventListener("hashchange", () => discovery.stop(), { once: true });
  drawStatus();
  drawWallet(discovery.connectors());
  drawPhantom();
  drawKey();
  await drawOrders();

  if (focusId) {
    mount(
      root,
      h("header", { class: "top" }, h("h1", {}, t("ord.title")), h("button", { class: "link", onclick: () => go("#/") }, t("common.home"))),
      h("section", { class: "card", id: "order-screen" }, ordersArea),
      h("div", { id: "order-wallet" }, walletArea),
      focusResult,
      out,
      h("button", { class: "link", id: "order-pacifica-settings", onclick: () => go("#/pacifica") }, t("pact.ui.screen")),
    );
    return;
  }

  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, t("pact.ui.title")), h("button", { class: "link", onclick: () => go("#/") }, t("common.home"))),
    h("section", { class: "card" },
      h("p", { class: "warn real-badge" }, t("phx.realModeBadge")),
      h("p", { class: "warn" }, t("pact.ui.warn")),
      h("p", { class: "muted small" }, t("pact.ui.scope")),
      statusArea),
    h("section", { class: "card" }, h("h2", {}, t("phx.main.h.wallet")), walletArea, h("h3", {}, t("phx.main.h.phantom")), phantomArea),
    h("section", { class: "card" }, h("h2", {}, t("pact.ui.h.key")), keyArea),
    h("section", { class: "card" }, h("h2", {}, t("pact.ui.h.agent")), agentArea),
    h("section", { class: "card" }, h("h2", {}, t("pact.ui.h.check")), checkArea),
    h("section", { class: "card" }, h("h2", {}, t("phx.main.h.orders")), ordersArea),
    out,
  );
}
