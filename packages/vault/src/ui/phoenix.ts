import { PHOENIX_MAINNET_TABLE, PHOENIX_TRADER_PDA_INDEX, phoenixFeePayerMode, phoenixTraderAccount, type PhoenixInfoResponse, type PhoenixMainnetTable, type PhoenixReadProbe } from "@elysia-aid/shared";
import { h, mount, errorText } from "../dom.js";
import type { VaultRecord } from "../envelope.js";
import { discoverWalletStandard, type MainWallet, type MainWalletConnector } from "../solana/wallet-standard.js";
import { phoenixAccountNote, phoenixProbeText, approveOrder, createDelegateHandoff, handoffUrl, newPhoenixDelegateKey, planDelegate, reviewOrder, runDelegate, runReadProbe, traderPdaIndexProblem, type OrderReview } from "../phoenix/flow.js";
import { lamportsToSol, runSolReturn, solReturnProblem } from "../phoenix/sol-return.js";
import { needsVenueView, orderCardView, orderDoneView, orderExpired, startOrderTimer } from "./phoenix-order.js";
import type { PhoenixApi } from "../phoenix/api.js";
import {
  addPhoenixLedgerEntry,
  deletePhoenixDelegateKey,
  loadPhoenixDelegateKey,
  loadPhoenixLedger,
  savePhoenixDelegateKey,
  type StoredPhoenixDelegateKey,
} from "../store.js";
import { vaultPasskeyCheck } from "./pacifica-agent.js";
import { evaluatePrf, loginAccountPasskey, type RequestOptionsJSON } from "../passkey.js";
import type { HandoffPasskey } from "../phoenix/flow.js";
import { unb64u } from "../b64.js";
import { phoenixKeyBinding } from "../phoenix/sealed-key.js";
import { disconnectPhantom, idbPhantomStore, phantomStatus, startPhantomConnect, startPhantomDelegate, startPhantomOrder, type PhantomDeps, type PhantomStore } from "../phoenix/phantom-flow.js";
import type { PhantomRelayApi } from "../solana/phantom-relay-api.js";
import { phantomLaunchUrl } from "../solana/phantom-deeplink.js";
import { deviceKind } from "./guide.js";
import { handoffShare } from "./handoff-share.js";
import { t, fmtDateTime, fmtTime } from "../i18n/index.js";

/**
 * 화면 #/phoenix: Phoenix 메인넷 소액 수동 거래(#100). 기능 우선 화면이다.
 * ① 메인 지갑 연결(선택, Wallet Standard) ② 위임 키 만들기·지우기(폰) ③ 위임 설정·해지(PC에서 1회용 주소로 메인 지갑 서명,
 * 또는 이 브라우저에 지갑이 있으면 바로) ④ 읽기 탐침 R1·R2 ⑤ 주문 승인(주문마다 생체 인증 + 위임 키, 수수료 방식이 메인 지갑이면 지갑 서명도)
 * ⑥ 위임 키에 남은 수수료 SOL을 메인 지갑으로 돌려받기(건마다 생체 인증, #170).
 * 서버·지갑이 준 글자는 textContent로만 넣는다(dom.ts). 키를 만들고·지우고, 위임하고, 주문에 서명하는 동작은 패스키 인증 뒤에만 한다.
 */

const short = (s: string) => (s.length > 16 ? `${s.slice(0, 6)}…${s.slice(-6)}` : s);
/** replaceChildren·append에 넘길 때 빈 값(조건부 요소)을 뺀다 */
const keep = (...xs: (Node | string | false | null | undefined)[]): (Node | string)[] => xs.filter((x): x is Node | string => !!x);

// 홈의 Phoenix 주문 대기 카드는 #143에서 홈 통합 승인함(ui/hub.ts inboxCard)으로 합쳤다

export interface PhoenixScreenOptions {
  win?: Window;
  authorize?: () => Promise<void>;
  /** 생체 인증으로 이 금고 패스키의 PRF 출력을 받는다(위임 키 봉투). 기본은 금고 레코드의 패스키 */
  unlock?: () => Promise<BufferSource>;
  /** PC 위임 코드용 패스키 assertion(서버가 검증). 기본은 이 기기의 계정 패스키 */
  handoffPasskey?: HandoffPasskey;
  /** 시험에서 가짜 표를 넣는다. 기본은 shared의 PHOENIX_MAINNET_TABLE(사람이 채운다) */
  table?: PhoenixMainnetTable | null;
  now?: () => number;
  /** Phantom 딥링크(#104). relay는 서버 중계(iPhone 홈 화면 앱), navigate는 Phantom 주소로 이동(시험에서 바꿔 넣는다) */
  phantom?: { relay: PhantomRelayApi | null; store?: PhantomStore; navigate?: (url: string) => void; base?: string };
  /** 알림·승인함에서 온 주문(#/phoenix/<승인 ID>, #123): 그 주문 하나만 주문 승인 화면(12, 꺼진 거래소면 I-3)으로 그린다(#144) */
  focus?: string;
  /** 위임 키 읽기(시험에서 바꿔 넣는다). 기본은 이 기기 저장소 */
  loadKey?: () => Promise<StoredPhoenixDelegateKey | null>;
}

export async function renderPhoenix(root: HTMLElement, go: (r: string) => void, record: VaultRecord, api: PhoenixApi, opts: PhoenixScreenOptions = {}): Promise<void> {
  const win = opts.win ?? window;
  const authorize = opts.authorize ?? vaultPasskeyCheck(record);
  // 위임 키를 만들거나 주문에 서명할 때: 생체 인증 + PRF(봉투 열쇠). 다른 동작(키 지우기·PC 위임 코드)은 authorize만 쓴다
  const unlock = opts.unlock ?? (() => evaluatePrf(record.credential_id, unb64u(record.prf_salt), record.meta.rp_id));
  const binding = phoenixKeyBinding(record);
  const handoffPasskey: HandoffPasskey =
    opts.handoffPasskey ?? (async (o) => (await loginAccountPasskey(o as unknown as RequestOptionsJSON, null)).response);
  const table = opts.table === undefined ? PHOENIX_MAINNET_TABLE : opts.table;
  const now = opts.now ?? Date.now;
  const focusId = opts.focus ?? null;
  let info: PhoenixInfoResponse | null = null;
  let infoError = "";
  try {
    info = await api.info();
  } catch (e) {
    infoError = errorText(e);
  }
  let wallet: MainWallet | null = null;
  let key: StoredPhoenixDelegateKey | null = await (opts.loadKey ?? loadPhoenixDelegateKey)();
  // Phantom 딥링크(#104): 폰에서 메인 지갑 서명. 세션은 패스키 봉투 안에 있고, 쓸 때마다 생체 인증으로 푼다
  const phantomStore = opts.phantom?.store ?? idbPhantomStore();
  const phantomDeps: PhantomDeps = {
    store: phantomStore,
    binding,
    base: opts.phantom?.base ?? `${win.location.origin}${win.location.pathname}`,
    relay: opts.phantom?.relay ?? null,
    now,
  };
  // Android는 Phantom 앱을 intent로 연다(#119: Play 스토어로 빠지지 않게, 앱이 없을 때만 스토어)
  const navigate = opts.phantom?.navigate ?? ((url: string) => win.location.assign(phantomLaunchUrl(url, deviceKind())));
  let phantom = phantomStatus(await phantomStore.loadSession(), now());
  /** Phantom으로 메인 지갑 서명을 받을 수 있는지(연결됐고 위임 키의 지갑과 같음) */
  const phantomReady = () => phantom.state === "connected" && !!key && phantom.address === key.authority;
  const statusArea = h("div", {});
  const phantomArea = h("div", {});
  const walletArea = h("div", {});
  const keyArea = h("div", {});
  const delegateArea = h("div", {});
  const probeArea = h("div", {});
  const ordersArea = h("div", {});
  const out = h("p", { class: "small", role: "status" });

  const fail = (e: unknown) => (out.textContent = errorText(e));
  const guarded = (fn: () => Promise<void>) => async () => {
    try {
      out.textContent = "";
      await fn();
    } catch (e) {
      fail(e);
    }
  };

  const drawStatus = () => {
    if (!info) {
      // infoError는 서버가 준 오류 문구일 수 있다(그대로 보인다)
      statusArea.replaceChildren(h("p", { class: "bad" }, t("phx.status.infoFailed", { error: infoError })));
      return;
    }
    const rows: Node[] = [
      h("p", { class: info.enabled ? "ok" : "bad" }, info.enabled ? t("phx.status.open") : t("phx.status.closed")),
    ];
    // 닫힌 이유(reasons)는 서버가 준 문구다(번역하지 않는다)
    if (!info.enabled) rows.push(h("ul", {}, ...info.reasons.map((r) => h("li", { class: "small" }, r))));
    if (!table) rows.push(h("p", { class: "bad" }, t("phx.status.noTable")));
    rows.push(h("p", { class: "muted small" }, t("phx.status.limits", { perOrder: info.max_order_usdc, perDay: info.max_daily_usdc, used: info.used_today_usdc })));
    statusArea.replaceChildren(...rows);
  };

  const drawWallet = (connectors: MainWalletConnector[]) => {
    if (wallet) {
      walletArea.replaceChildren(...keep(
        h("p", {}, t("phx.common.connected"), h("span", { class: "mono" }, short(wallet.address)), ` (${wallet.walletName})`),
        !wallet.signTransaction && h("p", { class: "bad" }, t("phx.wallet.noSignTx")),
      ));
      return;
    }
    // 주문 화면(focus)에서는 지갑 확장이 없으면(폰) 아무것도 보이지 않는다. 있으면(PC) 연결 버튼을 보인다(리뷰 3회차)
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
                drawKey();
                await drawOrders();
              }),
            }, t("phx.common.connectWallet", { name: c.name })))),
    );
  };

  /** Phantom 연결 시작(#104). 생체 인증 없음(#123): 연결로는 서명할 수 없고, 서명은 Phantom 앱에서 사람이 승인한다 */
  const connectPhantom = guarded(async () => {
    const url = await startPhantomConnect(phantomDeps);
    navigate(url);
  });

  /** Phantom 앱 연결(#104). Phantom 앱으로 이동했다 돌아온다. 금고 생체 인증은 주문을 보내기 직전(위임 키)에만 한다(#123) */
  const drawPhantom = () => {
    const rows: (Node | string | false | null | undefined)[] = [];
    if (phantom.state === "connected") {
      rows.push(
        h("p", { id: "phantom-state" }, t("phx.phantom.connected"), h("span", { class: "mono" }, short(phantom.address)), t("phx.phantom.expiresAt", { time: fmtDateTime(phantom.expires_at) })),
        key && phantom.address !== key.authority && h("p", { class: "warn" }, t("phx.phantom.walletMismatch")),
        h("button", {
          class: "secondary",
          id: "phantom-disconnect",
          onclick: guarded(async () => {
            // 금고 쪽 기록을 지우고, 세션이 풀리면 Phantom에도 해제를 알린다(생체 인증 없음, #123)
            const url = await disconnectPhantom(phantomDeps);
            phantom = { state: "none" };
            drawPhantom();
            drawDelegate();
            await drawOrders();
            if (url) navigate(url);
            else out.textContent = t("phx.phantom.cleared");
          }),
        }, t("phx.phantom.disconnect")),
      );
    } else {
      rows.push(
        phantom.state === "connecting" && h("p", { class: "muted small" }, t("phx.phantom.connecting")),
        phantom.state === "expired" && h("p", { class: "muted small" }, t("phx.phantom.expired")),
        h("button", { class: "secondary", id: "phantom-connect", onclick: connectPhantom }, t("phx.phantom.connect")),
      );
    }
    rows.push(h("p", { class: "muted small" }, t("phx.phantom.note")));
    phantomArea.replaceChildren(...keep(...rows));
  };

  const authorityInput = h("input", { type: "text", id: "phoenix-authority", autocomplete: "off", spellcheck: "false", placeholder: t("phx.key.authorityPlaceholder") }) as HTMLInputElement;

  const create = guarded(async () => {
    // 트레이더 계정 번호는 0번으로 고정한다(#123: Phoenix는 지금 지갑당 계정 0번만 쓸 수 있다). 입력칸은 두지 않는다
    const pda = PHOENIX_TRADER_PDA_INDEX;
    // 지갑을 연결했으면 그 주소, 아니면(폰) 사용자가 넣은 주소. 잘못 넣으면 PC 지갑이 다른 주소라 위임 서명 단계에서 막힌다
    // Phantom 앱이 연결돼 있고 칸이 비었으면 그 주소를 칸에 넣어 보여 주기만 한다(#104). 사용자가 확인하고 다시 눌러야 쓴다
    // (connect 응답은 소유 증명이 아니므로 확인 없이 위임 키의 지갑 주소로 쓰지 않는다)
    if (!wallet && !authorityInput.value.trim() && phantom.state === "connected") {
      authorityInput.value = phantom.address;
      throw new Error(t("phx.key.phantomFilled"));
    }
    const authority = wallet?.address ?? authorityInput.value.trim();
    const k = await newPhoenixDelegateKey(authority, pda, await unlock(), binding);
    await savePhoenixDelegateKey(k);
    key = k;
    out.textContent = t("phx.key.created");
    drawKey();
    await drawOrders();
  });

  const drawKey = () => {
    const rows: (Node | string)[] = [];
    if (key) {
      const current = key;
      rows.push(h("dl", { class: "kv" },
        h("dt", {}, t("phx.key.pub")), h("dd", { class: "mono" }, current.publicKey),
        h("dt", {}, t("phx.key.mainWallet")), h("dd", { class: "mono" }, current.authority),
        h("dt", {}, t("phx.key.trader")), h("dd", { class: "mono" }, t("phx.key.traderValue", { account: phoenixTraderAccount(current.authority, current.trader_pda_index), index: current.trader_pda_index }))));
      if (wallet && wallet.address !== current.authority) rows.push(h("p", { class: "warn" }, t("phx.key.walletMismatch")));
      // 예전에 0이 아닌 번호로 만든 키(#123): 위임·주문을 하지 않는다. 지우고 다시 만들게 안내한다
      const pdaProblem = traderPdaIndexProblem(current.trader_pda_index);
      if (pdaProblem) rows.push(h("p", { class: "bad", id: "phoenix-pda-problem" }, t("phx.key.pdaProblem", { problem: pdaProblem })));
      rows.push(h("p", { class: "muted small" }, t("phx.key.sealedNote")));
      rows.push(h("button", {
        class: "danger",
        onclick: () => keyArea.replaceChildren(
          h("p", { class: "warn" }, t("phx.key.deleteWarn")),
          h("p", { class: "mono small" }, current.publicKey),
          h("button", { class: "danger", onclick: guarded(async () => {
            await authorize();
            await deletePhoenixDelegateKey();
            key = null;
            out.textContent = t("phx.key.deleted");
            drawKey();
          }) }, t("phx.key.deleteConfirm")),
          h("button", { class: "secondary", onclick: drawKey }, t("common.cancel"))),
      }, t("phx.key.delete")));
    } else {
      rows.push(...keep(
        wallet
          ? h("p", {}, t("phx.key.mainWalletLabel"), h("span", { class: "mono" }, short(wallet.address)))
          : h("div", {},
              h("label", { for: "phoenix-authority" }, t("phx.key.authorityLabel")),
              authorityInput),
        h("p", { id: "phoenix-pda" }, t("phx.key.pdaFixed", { index: PHOENIX_TRADER_PDA_INDEX })),
        h("p", { class: "muted small" }, phoenixAccountNote()),
        h("button", { onclick: create }, t("phx.key.create")),
        h("p", { class: "muted small" }, t("phx.key.createNote")),
      ));
    }
    keyArea.replaceChildren(...rows);
    drawDelegate();
  };

  /** PC에서 위임하기: 폰이 위임 내용을 정하고 1회용 주소를 받는다(사용자 결정 2026-12-07) */
  const handoff = (kind: "delegate" | "revoke", current: StoredPhoenixDelegateKey) => guarded(async () => {
    // 생체 인증은 서버가 검증하는 패스키 assertion으로 한다(challenge에 위임 내용이 묶임)
    const r = await createDelegateHandoff(kind, current, api, handoffPasskey);
    const base = `${win.location.origin}${win.location.pathname}`;
    const url = handoffUrl(base, r.code, r.plan, current.trader_pda_index);
    delegateArea.replaceChildren(
      h("p", {}, t("phx.handoff.open", { time: fmtTime(r.expires_at) })),
      // 짧게 줄인 표시 + 전체 주소 복사·QR(#124)
      handoffShare(url),
      h("p", { class: "muted small" }, t("phx.handoff.keyNote", { key: short(current.publicKey) })),
      h("dl", { class: "kv" }, ...r.plan.lines.flatMap(([k, v]) => [h("dt", {}, k), h("dd", { class: "mono" }, v)])),
      h("p", { class: "muted small" }, t("phx.handoff.after")),
      h("button", { class: "secondary", onclick: drawDelegate }, t("phx.common.back")));
  });

  const drawDelegate = () => {
    if (!key || !info?.enabled) {
      delegateArea.replaceChildren(h("p", { class: "muted small" }, t("phx.delegate.unavailable")));
      return;
    }
    const current = key;
    if (traderPdaIndexProblem(current.trader_pda_index)) {
      delegateArea.replaceChildren(h("p", { class: "bad small" }, t("phx.delegate.pdaBlocked")));
      return;
    }
    if (!wallet) {
      /**
       * Phantom 앱으로 위임 설정·해지(#104): 내용을 먼저 보여 주고 Phantom으로 서명을 요청한다.
       * 거래 권한을 바꾸는 설정이라 금고 생체 인증 1회를 남긴다(#123 리뷰). 연결·주문 시작에는 생체 인증이 없다.
       */
      const viaPhantom = (kind: "delegate" | "revoke") => () => {
        const plan = planDelegate(kind, current);
        delegateArea.replaceChildren(
          h("p", {}, t("phx.delegate.phantomAsk")),
          h("dl", { class: "kv" }, ...plan.lines.flatMap(([k, v]) => [h("dt", {}, k), h("dd", { class: "mono" }, v)])),
          h("button", {
            id: "phantom-delegate-go",
            onclick: guarded(async () => {
              const url = await startPhantomDelegate(kind, current, api, phantomDeps, unlock);
              navigate(url);
            }),
          }, t("phx.delegate.phantomGo")),
          h("button", { class: "secondary", onclick: drawDelegate }, t("common.cancel")));
      };
      delegateArea.replaceChildren(...keep(
        info.link && h("p", { class: "small" }, t("phx.delegate.serverRecord", { delegate: short(info.link.delegate), time: fmtDateTime(info.link.delegated_at) })),
        phantomReady() && h("button", { class: "secondary", id: "phantom-delegate", onclick: viaPhantom("delegate") }, t("phx.delegate.phantomSet")),
        phantomReady() && h("button", { class: "secondary", id: "phantom-revoke", onclick: viaPhantom("revoke") }, t("phx.delegate.phantomRevoke")),
        h("p", { class: "muted small" }, phantomReady() ? t("phx.delegate.orPc") : t("phx.delegate.howTo")),
        h("button", { class: "secondary", id: "phoenix-handoff-delegate", onclick: handoff("delegate", current) }, t("phx.delegate.pcSet")),
        h("button", { class: "secondary", id: "phoenix-handoff-revoke", onclick: handoff("revoke", current) }, t("phx.delegate.pcRevoke"))));
      return;
    }
    const w = wallet;
    const start = (kind: "delegate" | "revoke") => guarded(async () => {
      if (w.address !== current.authority) throw new Error(t("phx.err.walletMismatch"));
      const plan = planDelegate(kind, current);
      delegateArea.replaceChildren(
        h("p", {}, t("phx.delegate.walletAsk")),
        h("dl", { class: "kv" }, ...plan.lines.flatMap(([k, v]) => [h("dt", {}, k), h("dd", { class: "mono" }, v)])),
        h("button", { onclick: guarded(async () => {
          await authorize();
          const r = await runDelegate(plan, current, w, api);
          delegateArea.replaceChildren(...keep(
            // r.detail은 서버가 준 문구다
            h("p", { class: r.status === "sent" ? "ok" : "bad" }, r.status === "sent" ? t("phx.delegate.sent") : t("phx.common.sendFailed", { detail: r.detail ?? r.status })),
            r.tx_signature && h("p", { class: "mono small" }, t("phx.common.tx", { sig: r.tx_signature })),
            h("button", { class: "secondary", onclick: drawDelegate }, t("phx.common.back"))));
        }) }, t("phx.common.signAndSend")),
        h("button", { class: "secondary", onclick: drawDelegate }, t("common.cancel")));
    });
    delegateArea.replaceChildren(...keep(
      info.link && h("p", { class: "small" }, t("phx.delegate.serverRecord", { delegate: short(info.link.delegate), time: fmtDateTime(info.link.delegated_at) })),
      h("button", { class: "secondary", onclick: start("delegate") }, t("phx.delegate.set")),
      h("button", { class: "secondary", onclick: start("revoke") }, t("phx.delegate.revoke"))));
  };

  // 탐침 문구는 shared가 준 코드로 화면 언어에서 고른다(#134). 판정(ok)은 shared 그대로
  const drawProbe = (p: PhoenixReadProbe) =>
    probeArea.replaceChildren(
      h("p", { class: p.r1.ok ? "ok" : "bad" }, t("phx.probe.r1", { result: p.r1.ok ? t("phx.probe.pass") : t("phx.probe.fail"), detail: phoenixProbeText(p.r1, "r1") })),
      h("p", { class: p.r2.ok ? "ok" : "warn" }, t("phx.probe.r2", { result: p.r2.ok ? t("phx.probe.on") : t("phx.probe.off"), detail: phoenixProbeText(p.r2, "r2") })),
      h("p", { class: "muted small" }, t("phx.probe.note")));

  /** 거절 버튼(12·I-3 공통) */
  const rejectButton = (id: string, result: HTMLElement) =>
    h("button", {
      class: "secondary",
      onclick: guarded(async () => {
        await api.reject(id, { reason: "user_rejected" });
        result.replaceChildren(h("p", {}, t("phx.orders.rejected")));
      }),
    }, t("phx.orders.reject"));

  /**
   * I-3(#144): 이 금고에서 Phoenix가 아직 켜지지 않은 상태(서버 위임 기록 없음)의 주문. 그 자리에서 켜고(위임 서명) 같은 주문(12)으로 돌아온다.
   * 위임 서명은 기존 경로를 그대로 쓴다(Phantom: startPhantomDelegate — 금고 생체 인증 1회 + Phantom 서명, 지갑 확장: runDelegate).
   * Phantom으로 가면 돌아올 곳을 이 주문 경로로 적어 두고(return_to), 서명 중 타이머가 끝나면 돌아왔을 때 12와 같이 만료로 보인다.
   */
  const needsVenueBox = (rev: OrderReview): HTMLElement => {
    const id = rev.approval.approval_id;
    const returnTo = `#/phoenix/${id}`;
    const result = h("div", {});
    const notes: string[] = [];
    const actions: (HTMLElement | false)[] = [];
    const setupButton = () => h("button", { class: "secondary", id: "needs-setup", onclick: () => go("#/phoenix") }, t("ord.needs.setup"));
    /** 켜기 전에 위임 내용을 보여 주고, 확인하면 서명으로 간다(기존 Phoenix 화면의 위임과 같은 순서) */
    const showPlan = (current: StoredPhoenixDelegateKey, go2: () => Promise<void>, label: string) => () => {
      const plan = planDelegate("delegate", current);
      result.replaceChildren(
        h("p", {}, t("phx.delegate.phantomAsk")),
        h("dl", { class: "kv" }, ...plan.lines.flatMap(([k, v]) => [h("dt", {}, k), h("dd", { class: "mono" }, v)])),
        h("button", { id: "needs-enable-go", "data-expire-off": true, disabled: orderExpired(rev.approval.expires_at, now()), onclick: guarded(go2) }, label),
        h("button", { class: "secondary", onclick: () => result.replaceChildren() }, t("common.cancel")));
    };
    if (!key) {
      notes.push(t("phx.review.noKey"), t("ord.needs.noKey"));
      actions.push(setupButton());
    } else if (traderPdaIndexProblem(key.trader_pda_index)) {
      notes.push(t("phx.delegate.pdaBlocked"));
      actions.push(setupButton());
    } else if (wallet) {
      // 이 브라우저의 지갑 확장으로 위임(PC). 보낸 뒤 상태를 다시 읽어 같은 주문을 12로 그린다
      const current = key;
      const w = wallet;
      actions.push(h("button", {
        id: "needs-enable",
        "data-expire-off": true,
        onclick: showPlan(current, async () => {
          if (w.address !== current.authority) throw new Error(t("phx.err.walletMismatch"));
          await authorize();
          const r = await runDelegate(planDelegate("delegate", current), current, w, api);
          if (r.status !== "sent") throw new Error(t("phx.common.sendFailed", { detail: r.detail ?? r.status }));
          out.textContent = t("ord.needs.enabled");
          info = await api.info();
          drawStatus();
          drawDelegate();
          await drawOrders();
        }, t("phx.common.signAndSend")),
      }, t("ord.needs.enable")));
    } else if (phantomReady()) {
      const current = key;
      actions.push(h("button", {
        id: "needs-enable",
        "data-expire-off": true,
        onclick: showPlan(current, async () => {
          const url = await startPhantomDelegate("delegate", current, api, { ...phantomDeps, returnTo }, unlock);
          navigate(url);
        }, t("phx.delegate.phantomGo")),
      }, t("ord.needs.enable")));
    } else if (phantom.state === "connected") {
      // Phantom이 다른 지갑으로 연결됨: 여기서 바꾸지 않고 설정으로 보낸다
      notes.push(t("phx.orders.phantomWrongWallet"));
      actions.push(setupButton());
    } else {
      notes.push(t("ord.needs.connectFirst"));
      actions.push(h("button", {
        id: "needs-connect",
        "data-expire-off": true,
        onclick: guarded(async () => navigate(await startPhantomConnect({ ...phantomDeps, returnTo }))),
      }, t("phx.orders.connectPhantom")));
    }
    // 켜도 풀리지 않는 이유(지갑·위임 키 불일치, 수수료 방식, 한도, 표 문제)가 있으면 먼저 보이고 켜기를 막는다(리뷰 1회차).
    // 키 없음은 위 안내가 맡고, 만료는 만료 안내(.order-expired)가 맡는다
    const unfixable = key ? rev.problems.filter((p) => p !== t("phx.review.expired")) : [];
    notes.unshift(...unfixable);
    if (unfixable.length || orderExpired(rev.approval.expires_at, now())) for (const a of actions) if (a && a.hasAttribute("data-expire-off")) (a as HTMLButtonElement).disabled = true;
    return needsVenueView(rev, { now: now(), feeMode: phoenixFeePayerMode(rev.approval, table), notes, actions, after: [rejectButton(id, result)], result });
  };

  /** 12 주문 승인 카드(#144). 승인 검사·서명 경로는 그대로(approveOrder·startPhantomOrder) */
  const orderBox = (raw: unknown, rev: OrderReview): HTMLElement => {
    const id = rev.approval.approval_id;
    const needsWallet = phoenixFeePayerMode(rev.approval, table) === "main_wallet";
    // 지갑 확장이 없고 Phantom 앱이 연결돼 있으면 Phantom으로 수수료 서명을 받는다(#104)
    const viaPhantom = needsWallet && !wallet && phantomReady();
    /** 메인 지갑 서명이 필요한데 받을 길이 없음(지갑 확장 없음, Phantom 미연결·다른 지갑) */
    const walletMissing = needsWallet && !wallet && !viaPhantom;
    // 승인 버튼이 막힌 이유를 버튼 바로 위에 모은다(#123 피드백 8: 예전에는 "거절" 아래에 있어 보이지 않았다)
    const why: string[] = [...rev.problems];
    if (!key && !why.length) why.push(t("phx.orders.needKey"));
    if (walletMissing) {
      why.push(
        phantom.state === "connected" && key && phantom.address !== key.authority
          ? t("phx.orders.phantomWrongWallet")
          : t("phx.orders.needPhantom"),
      );
    }
    const blocked = why.length > 0;
    const result = h("div", {});
    const primary = viaPhantom
      ? h("button", {
          class: "phantom-approve",
          disabled: blocked,
          "data-expire-off": true,
          onclick: guarded(async () => {
            if (!key) throw new Error(t("phx.err.needKey"));
            // 시작에는 금고 생체 인증이 없다(#123). 사용량 예약 뒤 Phantom으로 간다
            const url = await startPhantomOrder(raw, { api, key, table, ledger: loadPhoenixLedger, addLedger: addPhoenixLedgerEntry, binding, now }, phantomDeps);
            navigate(url);
          }),
        }, t("phx.orders.phantomSign"))
      : h("button", {
          class: "order-approve",
          disabled: blocked,
          "data-expire-off": true,
          onclick: guarded(async () => {
            if (!key) throw new Error(t("phx.err.needKey"));
            const r = await approveOrder(raw, { api, wallet, key, table, ledger: loadPhoenixLedger, addLedger: addPhoenixLedgerEntry, unlock, binding, now });
            // 완료 화면 조각: 결과·거래 서명·Solscan 링크(#144). 보냈을 때만 버튼을 막는다(실패면 예전처럼 다시 누를 수 있다, 리뷰 2회차)
            if (r.send.status === "sent") primary.disabled = true;
            result.replaceChildren(orderDoneView(r.send, { slot: r.slot, last: r.lastValidSlot }));
          }),
        }, t("phx.orders.approve"));
    return orderCardView(rev, {
      now: now(),
      step: needsWallet ? 1 : null,
      why,
      before: [
        // Phantom이 없어서 막혔으면 카드 안에서 바로 연결한다(#123). 다른 이유가 있으면 연결해도 승인할 수 없으므로 두지 않는다
        walletMissing && why.length === 1 && h("button", { class: "secondary phantom-connect-inline", onclick: guarded(async () => navigate(await startPhantomConnect({ ...phantomDeps, returnTo: `#/phoenix/${id}` }))) }, t("phx.orders.connectPhantom")),
        viaPhantom && h("p", { class: "muted small" }, t("phx.orders.phantomNote")),
      ],
      primary,
      after: [rejectButton(id, result)],
      result,
    });
  };

  const drawOrders = async () => {
    if (!info?.enabled) {
      ordersArea.replaceChildren(h("p", { class: "muted small" }, t("phx.orders.closed")));
      return;
    }
    let pending;
    try {
      pending = await api.pending();
    } catch (e) {
      ordersArea.replaceChildren(h("p", { class: "bad" }, errorText(e)));
      return;
    }
    // 주문 화면(#/phoenix/<승인 ID>, #144)에서는 그 주문만 그린다
    const shown = focusId ? pending.filter((p) => (p as { approval_id?: unknown }).approval_id === focusId) : pending;
    // 알림에서 특정 주문으로 왔는데(#/phoenix/<승인 ID>) 그 주문이 목록에 없으면 알린다
    const missing = focusId && shown.length === 0;
    if (pending.length === 0 && !focusId) {
      ordersArea.replaceChildren(h("p", { class: "muted small" }, t("phx.orders.none")), h("button", { class: "secondary", onclick: guarded(drawOrders) }, t("phx.orders.refresh")));
      return;
    }
    const ledger = await loadPhoenixLedger();
    // 서버에 위임 기록이 없으면 이 금고에서 Phoenix가 꺼진 상태다(사용자 결정 2026-12-08 3번과 같은 기준) → I-3
    const venueOff = !info.link;
    const boxes = shown.map((raw) => {
      const rev = reviewOrder(raw, key, table, ledger, now());
      if (!rev) return h("div", { class: "approval" }, h("p", { class: "bad" }, t("phx.orders.malformed")));
      const box = venueOff ? needsVenueBox(rev) : orderBox(raw, rev);
      startOrderTimer(root, box, now);
      return box;
    });
    ordersArea.replaceChildren(...keep(missing && h("p", { class: "muted small", id: "phoenix-focus-missing" }, t("phx.orders.focusMissing")), ...boxes));
  };

  const discovery = discoverWalletStandard(win, (cs) => drawWallet(cs));
  win.addEventListener("hashchange", () => discovery.stop(), { once: true });
  drawStatus();
  drawWallet(discovery.connectors());
  drawPhantom();
  drawKey();
  await drawOrders();

  if (focusId) {
    // 주문 화면(#144, 시안 12·I-3): 알림·승인함에서 온 주문 하나만 보인다. 설정 조각(키·위임·탐침)은 "Phoenix 설정"에서.
    // 지갑 확장 연결은 PC에서 수수료를 메인 지갑이 내는 주문·I-3 켜기에 필요하므로 이 화면에도 둔다(리뷰 3회차, 예전 화면과 같은 동작)
    mount(
      root,
      h("header", { class: "top" }, h("h1", {}, t("ord.title")), h("button", { class: "link", onclick: () => go("#/") }, t("common.home"))),
      h("section", { class: "card", id: "order-screen" }, ordersArea),
      h("div", { id: "order-wallet" }, walletArea),
      out,
      h("button", { class: "link", id: "order-phoenix-settings", onclick: () => go("#/phoenix") }, t("ord.phoenixScreen")),
    );
    return;
  }

  const feeMode = info?.fee_payer_mode === "delegate" ? t("phx.main.feeDelegate") : info?.fee_payer_mode === "sponsor" ? t("phx.main.feeSponsor") : t("phx.main.feeMain");
  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, t("phx.main.title")), h("button", { class: "link", onclick: () => go("#/settings") }, t("phx.main.settings"))),
    h("section", { class: "card" },
      h("p", { class: "warn" }, t("phx.main.warn")),
      h("p", { class: "muted small" }, t("phx.main.feePayer", { mode: feeMode })),
      h("p", { class: "muted small" }, t("phx.main.scope")),
      statusArea),
    h("section", { class: "card" }, h("h2", {}, t("phx.main.h.wallet")), walletArea, h("h3", {}, t("phx.main.h.phantom")), phantomArea),
    h("section", { class: "card" }, h("h2", {}, t("phx.main.h.key")), keyArea),
    h("section", { class: "card" }, h("h2", {}, t("phx.main.h.delegate")), delegateArea),
    h("section", { class: "card" },
      h("h2", {}, t("phx.main.h.probe")),
      h("button", {
        class: "secondary",
        disabled: !info?.enabled,
        onclick: guarded(async () => {
          if (!key) throw new Error(t("phx.main.createKeyFirst"));
          drawProbe(await runReadProbe(key, api));
        }),
      }, t("phx.main.probe")),
      probeArea),
    h("section", { class: "card" }, h("h2", {}, t("phx.main.h.orders")), ordersArea),
    solReturnSection(),
    out,
  );

  /**
   * ⑥ 위임 키에 남은 수수료 SOL 돌려받기(#170 낮음 6). 위임 기록·위임 키가 있고 서버가 이 경로를 줄 때만 그린다.
   * "남은 SOL 확인" → 서버 준비(잔고·blockhash) → 금고 기록과 대조한 값 표시 → 생체 인증 뒤 서명·전송. 받는 곳은 위임 키 기록의 메인 지갑뿐이다.
   */
  function solReturnSection(): HTMLElement | false {
    if (!info?.enabled || !info.link || !key || !api.solReturnPrepare) return false;
    const k = key;
    const area = h("div", { id: "phx-solret-area" });
    const check = h("button", {
      class: "secondary",
      id: "phx-solret-check",
      onclick: guarded(async () => {
        const prep = await api.solReturnPrepare!();
        const problem = solReturnProblem(prep, k);
        const result = h("div", { role: "status", id: "phx-solret-result" });
        const approve = h("button", {
          class: "order-approve",
          id: "phx-solret-approve",
          disabled: !!problem,
          onclick: guarded(async () => {
            approve.disabled = true;
            const r = await runSolReturn(prep, { api, key: k, unlock, binding });
            // tx_signature·detail은 서버가 준 글자다(textContent로만)
            result.replaceChildren(
              h("p", { class: r.status === "sent" ? "ok" : "bad" }, r.status === "sent" ? t("phx.solret.sent") : t("phx.common.sendFailed", { detail: r.detail ?? r.status })),
              ...keep(r.tx_signature && h("p", { class: "mono small" }, t("phx.common.tx", { sig: r.tx_signature }))),
            );
          }),
        }, t("phx.solret.approve")) as HTMLButtonElement;
        area.replaceChildren(
          // 규칙 11: 승인 화면에 실제 모드·메인넷·실제 자금을 보인다(서버 모드와 상관없이 메인넷 이체로 표시)
          h("p", { class: "warn", id: "phx-solret-real" }, t("phx.realModeBadge")),
          h("p", { class: "small", id: "phx-solret-balance" }, t("phx.solret.balance", { sol: lamportsToSol(BigInt(prep.balance_lamports)) })),
          h("p", { class: "small", id: "phx-solret-returnable" }, t("phx.solret.returnable", { sol: lamportsToSol(BigInt(prep.returnable_lamports)) })),
          // 받는 곳은 금고 기록의 메인 지갑(서버 값과 같을 때만 버튼이 켜진다)
          h("p", { class: "mono small", id: "phx-solret-recipient" }, t("phx.solret.recipient", { address: k.authority })),
          ...keep(problem && h("p", { class: "bad small", id: "phx-solret-problem" }, problem)),
          approve,
          result,
        );
      }),
    }, t("phx.solret.check"));
    return h("section", { class: "card", id: "phx-solret" }, h("h2", {}, t("phx.main.h.solReturn")), h("p", { class: "muted small" }, t("phx.solret.note")), check, area);
  }
}
