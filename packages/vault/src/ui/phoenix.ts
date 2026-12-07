import { PHOENIX_MAINNET_TABLE, PHOENIX_TRADER_PDA_INDEX, phoenixFeePayerMode, phoenixTraderAccount, type PhoenixInfoResponse, type PhoenixMainnetTable, type PhoenixReadProbe } from "@elysia-aid/shared";
import { h, mount, errorText } from "../dom.js";
import type { VaultRecord } from "../envelope.js";
import { discoverWalletStandard, type MainWallet, type MainWalletConnector } from "../solana/wallet-standard.js";
import { PHOENIX_ACCOUNT_NOTE, approveOrder, createDelegateHandoff, handoffUrl, newPhoenixDelegateKey, planDelegate, reviewOrder, runDelegate, runReadProbe, traderPdaIndexProblem } from "../phoenix/flow.js";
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

/**
 * 화면 #/phoenix: Phoenix 메인넷 소액 수동 거래(#100). 기능 우선 화면이다.
 * ① 메인 지갑 연결(선택, Wallet Standard) ② 위임 키 만들기·지우기(폰) ③ 위임 설정·해지(PC에서 1회용 주소로 메인 지갑 서명,
 * 또는 이 브라우저에 지갑이 있으면 바로) ④ 읽기 탐침 R1·R2 ⑤ 주문 승인(주문마다 생체 인증 + 위임 키, 수수료 방식이 메인 지갑이면 지갑 서명도).
 * 서버·지갑이 준 글자는 textContent로만 넣는다(dom.ts). 키를 만들고·지우고, 위임하고, 주문에 서명하는 동작은 패스키 인증 뒤에만 한다.
 */

const short = (s: string) => (s.length > 16 ? `${s.slice(0, 6)}…${s.slice(-6)}` : s);
/** replaceChildren·append에 넘길 때 빈 값(조건부 요소)을 뺀다 */
const keep = (...xs: (Node | string | false | null | undefined)[]): (Node | string)[] => xs.filter((x): x is Node | string => !!x);

/** 홈 카드: 서버가 열려 있고 승인 대기 Phoenix 주문이 있을 때만 보인다(오류는 조용히 넘긴다) */
export async function phoenixPendingCard(api: PhoenixApi, go: (r: string) => void): Promise<HTMLElement | null> {
  try {
    const info = await api.info();
    if (!info.enabled || !info.link) return null;
    const n = (await api.pending()).length;
    if (n === 0) return null;
    return h("section", { class: "card", id: "phoenix-pending" },
      h("h2", {}, "Phoenix 주문 승인 대기"),
      h("p", {}, `메인넷 주문 ${n}건이 승인을 기다립니다.`),
      h("button", { onclick: () => go("#/phoenix") }, "열기"));
  } catch {
    return null;
  }
}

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
  /** 알림에서 온 주문(#/phoenix/<승인 ID>, #123): 그 카드를 강조하고 화면을 옮긴다 */
  focus?: string;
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
  let key: StoredPhoenixDelegateKey | null = await loadPhoenixDelegateKey();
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
      statusArea.replaceChildren(h("p", { class: "bad" }, `서버 상태를 받지 못했습니다: ${infoError}`));
      return;
    }
    const rows: Node[] = [
      h("p", { class: info.enabled ? "ok" : "bad" }, info.enabled ? "서버: Phoenix 수동 주문이 열려 있습니다." : "서버: Phoenix 수동 주문이 닫혀 있습니다."),
    ];
    if (!info.enabled) rows.push(h("ul", {}, ...info.reasons.map((r) => h("li", { class: "small" }, r))));
    if (!table) rows.push(h("p", { class: "bad" }, "이 금고 빌드의 Phoenix 표가 비어 있어 주문에 서명하지 않습니다."));
    rows.push(h("p", { class: "muted small" }, `상한: 주문당 ${info.max_order_usdc} USDC, 하루(UTC) ${info.max_daily_usdc} USDC. 서버 기준 오늘 사용: ${info.used_today_usdc} USDC.`));
    statusArea.replaceChildren(...rows);
  };

  const drawWallet = (connectors: MainWalletConnector[]) => {
    if (wallet) {
      walletArea.replaceChildren(...keep(
        h("p", {}, "연결됨: ", h("span", { class: "mono" }, short(wallet.address)), ` (${wallet.walletName})`),
        !wallet.signTransaction && h("p", { class: "bad" }, "이 지갑은 트랜잭션 서명을 지원하지 않아 위임·주문을 할 수 없습니다."),
      ));
      return;
    }
    walletArea.replaceChildren(
      connectors.length === 0
        ? h("p", { class: "muted small" }, "이 브라우저에서 솔라나 지갑 확장을 찾지 못했습니다. 폰에서는 아래 Phantom 앱 연결을 쓰세요.")
        : h("div", {}, ...connectors.map((c) =>
            h("button", {
              class: "secondary",
              onclick: guarded(async () => {
                wallet = await c.connect();
                drawWallet(connectors);
                drawKey();
                await drawOrders();
              }),
            }, `${c.name} 연결`))),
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
        h("p", { id: "phantom-state" }, "Phantom 앱 연결됨: ", h("span", { class: "mono" }, short(phantom.address)), ` (금고 기준 만료 ${new Date(phantom.expires_at).toLocaleString()})`),
        key && phantom.address !== key.authority && h("p", { class: "warn" }, "Phantom 지갑이 위임 키를 만든 지갑과 다릅니다. 이 지갑으로는 위임·주문 서명을 요청하지 않습니다."),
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
            else out.textContent = "이 금고에서 Phantom 연결 기록을 지웠습니다.";
          }),
        }, "Phantom 연결 해제"),
      );
    } else {
      rows.push(
        phantom.state === "connecting" && h("p", { class: "muted small" }, "Phantom 연결 응답을 기다리고 있습니다. 응답을 받았으면 홈의 \"Phantom 응답\"에서 마무리하세요. 다시 연결해도 됩니다."),
        phantom.state === "expired" && h("p", { class: "muted small" }, "Phantom 연결이 만료됐습니다. 다시 연결하세요."),
        h("button", { class: "secondary", id: "phantom-connect", onclick: connectPhantom }, "Phantom 앱 연결"),
      );
    }
    rows.push(h("p", { class: "muted small" }, "Phantom 앱으로 갔다가 이 금고로 돌아옵니다. Phantom이 Safari나 Chrome 탭으로 돌려보내도 응답은 서버를 거쳐 이 앱으로 옵니다. 그 탭에 \"금고 앱으로 돌아가세요\"가 보이면 이 앱으로 돌아오세요(기다리는 화면이 자동으로 확인합니다). 연결 정보는 이 기기에서만 풀 수 있는 키로 암호화해 둡니다. 연결 자체로는 서명할 수 없고, 서명은 매번 Phantom 앱에서 승인합니다."));
    phantomArea.replaceChildren(...keep(...rows));
  };

  const authorityInput = h("input", { type: "text", id: "phoenix-authority", autocomplete: "off", spellcheck: "false", placeholder: "메인 솔라나 지갑 주소" }) as HTMLInputElement;

  const create = guarded(async () => {
    // 트레이더 계정 번호는 0번으로 고정한다(#123: Phoenix는 지금 지갑당 계정 0번만 쓸 수 있다). 입력칸은 두지 않는다
    const pda = PHOENIX_TRADER_PDA_INDEX;
    // 지갑을 연결했으면 그 주소, 아니면(폰) 사용자가 넣은 주소. 잘못 넣으면 PC 지갑이 다른 주소라 위임 서명 단계에서 막힌다
    // Phantom 앱이 연결돼 있고 칸이 비었으면 그 주소를 칸에 넣어 보여 주기만 한다(#104). 사용자가 확인하고 다시 눌러야 쓴다
    // (connect 응답은 소유 증명이 아니므로 확인 없이 위임 키의 지갑 주소로 쓰지 않는다)
    if (!wallet && !authorityInput.value.trim() && phantom.state === "connected") {
      authorityInput.value = phantom.address;
      throw new Error("Phantom에 연결된 주소를 칸에 넣었습니다. 내 메인 지갑 주소가 맞는지 확인한 뒤 다시 누르세요.");
    }
    const authority = wallet?.address ?? authorityInput.value.trim();
    const k = await newPhoenixDelegateKey(authority, pda, await unlock(), binding);
    await savePhoenixDelegateKey(k);
    key = k;
    out.textContent = "위임 키를 만들었습니다. 다음으로 위임을 설정하세요.";
    drawKey();
    await drawOrders();
  });

  const drawKey = () => {
    const rows: (Node | string)[] = [];
    if (key) {
      const current = key;
      rows.push(h("dl", { class: "kv" },
        h("dt", {}, "위임 공개키"), h("dd", { class: "mono" }, current.publicKey),
        h("dt", {}, "메인 지갑"), h("dd", { class: "mono" }, current.authority),
        h("dt", {}, "트레이더 계정"), h("dd", { class: "mono" }, `${phoenixTraderAccount(current.authority, current.trader_pda_index)} (번호 ${current.trader_pda_index})`)));
      if (wallet && wallet.address !== current.authority) rows.push(h("p", { class: "warn" }, "연결한 지갑이 이 위임 키를 만든 지갑과 다릅니다."));
      // 예전에 0이 아닌 번호로 만든 키(#123): 위임·주문을 하지 않는다. 지우고 다시 만들게 안내한다
      const pdaProblem = traderPdaIndexProblem(current.trader_pda_index);
      if (pdaProblem) rows.push(h("p", { class: "bad", id: "phoenix-pda-problem" }, `${pdaProblem} 이 키로는 위임·주문을 하지 않습니다. 아래에서 이 키를 지우고 다시 만드세요(새 키는 0번 계정).`));
      rows.push(h("p", { class: "muted small" }, "개인키는 이 금고의 패스키 봉투 안에 암호화해 둡니다. 주문마다 생체 인증으로 풀어 금고가 만든 Phoenix IOC 주문에만 서명하고 바로 버립니다."));
      rows.push(h("button", {
        class: "danger",
        onclick: () => keyArea.replaceChildren(
          h("p", { class: "warn" }, "이 기기에서 위임 키를 지웁니다. 체인에 걸린 위임은 그대로 남으므로 먼저 ③에서 위임을 해지하세요. 위임 키 공개키:"),
          h("p", { class: "mono small" }, current.publicKey),
          h("button", { class: "danger", onclick: guarded(async () => {
            await authorize();
            await deletePhoenixDelegateKey();
            key = null;
            out.textContent = "위임 키를 지웠습니다.";
            drawKey();
          }) }, "정말 지우기"),
          h("button", { class: "secondary", onclick: drawKey }, "취소")),
      }, "이 기기에서 위임 키 지우기"));
    } else {
      rows.push(...keep(
        wallet
          ? h("p", {}, "메인 지갑: ", h("span", { class: "mono" }, short(wallet.address)))
          : h("div", {},
              h("label", { for: "phoenix-authority" }, "메인 솔라나 지갑 주소(위임은 PC에서 이 지갑으로 서명합니다)"),
              authorityInput),
        h("p", { id: "phoenix-pda" }, `트레이더 계정: ${PHOENIX_TRADER_PDA_INDEX}번(고정)`),
        h("p", { class: "muted small" }, PHOENIX_ACCOUNT_NOTE),
        h("button", { onclick: create }, "위임 키 만들기"),
        h("p", { class: "muted small" }, "위임 키는 폰 금고에서 만드세요(생체 인증). 키는 이 금고의 패스키 봉투 안에만 있습니다."),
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
      h("p", {}, `PC 브라우저(메인 지갑 확장이 있는 곳)에서 아래 주소를 그대로(끝까지) 여세요. ${new Date(r.expires_at).toLocaleTimeString()}까지, 한 번만 쓸 수 있습니다.`),
      // 짧게 줄인 표시 + 전체 주소 복사·QR(#124)
      handoffShare(url),
      h("p", { class: "muted small" }, `주소 끝에 이 폰의 위임 키(${short(current.publicKey)})가 들어 있어, PC 화면이 서버가 준 내용과 대조합니다. PC에서 서명하기 전에 PC 화면의 "새 위임 키"가 이 폰의 위임 공개키와 같은지도 직접 보세요.`),
      h("dl", { class: "kv" }, ...r.plan.lines.flatMap(([k, v]) => [h("dt", {}, k), h("dd", { class: "mono" }, v)])),
      h("p", { class: "muted small" }, "PC에서 보낸 뒤 이 화면 ④ 탐침으로 R1이 통과(해지는 \"위임 키가 걸려 있지 않습니다\")하는지 확인하세요. 주소를 다른 사람에게 보내지 마세요."),
      h("button", { class: "secondary", onclick: drawDelegate }, "돌아가기"));
  });

  const drawDelegate = () => {
    if (!key || !info?.enabled) {
      delegateArea.replaceChildren(h("p", { class: "muted small" }, "서버가 열려 있고 위임 키가 있으면 위임을 설정·해지할 수 있습니다."));
      return;
    }
    const current = key;
    if (traderPdaIndexProblem(current.trader_pda_index)) {
      delegateArea.replaceChildren(h("p", { class: "bad small" }, "이 위임 키는 0번이 아닌 트레이더 계정으로 만들어져 이 화면에서 위임하지 않습니다(② 참고)."));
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
          h("p", {}, "Phantom 앱에 아래 트랜잭션 서명을 요청합니다. Phantom 화면의 내용도 같은지 확인하세요."),
          h("dl", { class: "kv" }, ...plan.lines.flatMap(([k, v]) => [h("dt", {}, k), h("dd", { class: "mono" }, v)])),
          h("button", {
            id: "phantom-delegate-go",
            onclick: guarded(async () => {
              const url = await startPhantomDelegate(kind, current, api, phantomDeps, unlock);
              navigate(url);
            }),
          }, "생체 인증 후 Phantom으로 서명하기"),
          h("button", { class: "secondary", onclick: drawDelegate }, "취소"));
      };
      delegateArea.replaceChildren(...keep(
        info.link && h("p", { class: "small" }, `서버 기록(전송 기준, 체인 확정 전일 수 있음): ${short(info.link.delegate)} 위임 (${new Date(info.link.delegated_at).toLocaleString()}). 실제 상태는 ④ 탐침으로 확인하세요.`),
        phantomReady() && h("button", { class: "secondary", id: "phantom-delegate", onclick: viaPhantom("delegate") }, "Phantom으로 위임 설정"),
        phantomReady() && h("button", { class: "secondary", id: "phantom-revoke", onclick: viaPhantom("revoke") }, "Phantom으로 위임 해지"),
        h("p", { class: "muted small" }, phantomReady() ? "또는 PC에서 메인 지갑(확장)으로 서명할 수 있습니다." : "위임 설정·해지는 PC에서 메인 지갑으로 서명하거나, ①에서 Phantom 앱을 연결해 이 폰에서 서명합니다."),
        h("button", { class: "secondary", id: "phoenix-handoff-delegate", onclick: handoff("delegate", current) }, "PC에서 위임 설정하기"),
        h("button", { class: "secondary", id: "phoenix-handoff-revoke", onclick: handoff("revoke", current) }, "PC에서 위임 해지하기")));
      return;
    }
    const w = wallet;
    const start = (kind: "delegate" | "revoke") => guarded(async () => {
      if (w.address !== current.authority) throw new Error("연결한 지갑이 위임 키를 만든 지갑과 다릅니다.");
      const plan = planDelegate(kind, current);
      delegateArea.replaceChildren(
        h("p", {}, "지갑에 아래 트랜잭션 서명을 요청합니다. 지갑 화면의 내용도 같은지 확인하세요."),
        h("dl", { class: "kv" }, ...plan.lines.flatMap(([k, v]) => [h("dt", {}, k), h("dd", { class: "mono" }, v)])),
        h("button", { onclick: guarded(async () => {
          await authorize();
          const r = await runDelegate(plan, current, w, api);
          delegateArea.replaceChildren(...keep(
            h("p", { class: r.status === "sent" ? "ok" : "bad" }, r.status === "sent" ? "보냈습니다(아직 체인 확정 전). 잠시 뒤 ④ 탐침으로 실제로 바뀌었는지 확인하세요. 해지는 탐침에서 \"위임 키가 걸려 있지 않습니다\"가 나와야 끝난 것입니다." : `보내지 못했습니다: ${r.detail ?? r.status}`),
            r.tx_signature && h("p", { class: "mono small" }, `트랜잭션: ${r.tx_signature}`),
            h("button", { class: "secondary", onclick: drawDelegate }, "돌아가기")));
        }) }, "지갑으로 서명하고 보내기"),
        h("button", { class: "secondary", onclick: drawDelegate }, "취소"));
    });
    delegateArea.replaceChildren(...keep(
      info.link && h("p", { class: "small" }, `서버 기록(전송 기준, 체인 확정 전일 수 있음): ${short(info.link.delegate)} 위임 (${new Date(info.link.delegated_at).toLocaleString()}). 실제 상태는 ④ 탐침으로 확인하세요.`),
      h("button", { class: "secondary", onclick: start("delegate") }, "위임 설정"),
      h("button", { class: "secondary", onclick: start("revoke") }, "위임 해지")));
  };

  const drawProbe = (p: PhoenixReadProbe) =>
    probeArea.replaceChildren(
      h("p", { class: p.r1.ok ? "ok" : "bad" }, `R1 위임 확인: ${p.r1.ok ? "통과" : "실패"} — ${p.r1.detail}`),
      h("p", { class: p.r2.ok ? "ok" : "warn" }, `R2 스왑 차단: ${p.r2.ok ? "켜짐" : "꺼짐"} — ${p.r2.detail}`),
      h("p", { class: "muted small" }, "값은 서버가 RPC에서 받아 전달한 공개 데이터입니다. 서버가 꾸밀 수 있어 참고용이며, 주문은 체인에서 위임 키 서명으로 다시 검사됩니다."));

  const drawOrders = async () => {
    if (!info?.enabled) {
      ordersArea.replaceChildren(h("p", { class: "muted small" }, "서버가 닫혀 있어 승인 요청이 없습니다."));
      return;
    }
    let pending;
    try {
      pending = await api.pending();
    } catch (e) {
      ordersArea.replaceChildren(h("p", { class: "bad" }, errorText(e)));
      return;
    }
    if (pending.length === 0) {
      ordersArea.replaceChildren(h("p", { class: "muted small" }, "승인 대기 중인 Phoenix 주문이 없습니다."), h("button", { class: "secondary", onclick: guarded(drawOrders) }, "새로고침"));
      return;
    }
    const ledger = await loadPhoenixLedger();
    const boxes = pending.map((raw) => {
      const rev = reviewOrder(raw, key, table, ledger, now());
      const box = h("div", { class: "approval" });
      if (!rev) {
        box.append(h("p", { class: "bad" }, "모양이 올바르지 않은 승인 요청입니다."));
        return box;
      }
      const id = rev.approval.approval_id;
      box.id = `phoenix-order-${id}`;
      if (focusId === id) box.classList.add("focus");
      const needsWallet = phoenixFeePayerMode(rev.approval, table) === "main_wallet";
      // 지갑 확장이 없고 Phantom 앱이 연결돼 있으면 Phantom으로 수수료 서명을 받는다(#104)
      const viaPhantom = needsWallet && !wallet && phantomReady();
      /** 메인 지갑 서명이 필요한데 받을 길이 없음(지갑 확장 없음, Phantom 미연결·다른 지갑) */
      const walletMissing = needsWallet && !wallet && !viaPhantom;
      // 승인 버튼이 막힌 이유를 버튼 바로 위에 모은다(#123 피드백 8: 예전에는 "거절" 아래에 있어 보이지 않았다)
      const why: string[] = [...rev.problems];
      if (!key && !why.length) why.push("위임 키가 필요합니다(②).");
      if (walletMissing) {
        why.push(
          phantom.state === "connected" && key && phantom.address !== key.authority
            ? "이 주문은 메인 지갑이 수수료를 냅니다. 연결된 Phantom 지갑이 위임 키를 만든 지갑과 달라 서명을 요청할 수 없습니다. 맞는 지갑으로 다시 연결하세요."
            : "이 주문은 메인 지갑이 수수료를 내므로 Phantom 연결이 필요합니다(PC에서는 지갑 확장을 ①에서 연결해도 됩니다).",
        );
      }
      const blocked = why.length > 0;
      const result = h("div", {});
      box.append(
        h("p", { class: "warn" }, "실제 모드 · 메인넷 · 실제 자금"),
        h("dl", { class: "kv" }, ...rev.lines.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])),
        ...keep(blocked && h("div", { class: "why-blocked", id: `phoenix-why-${id}`, role: "note" }, ...why.map((p) => h("p", { class: "bad small" }, p)))),
        // Phantom이 없어서 막혔으면 카드 안에서 바로 연결한다(#123). 다른 이유가 있으면 연결해도 승인할 수 없으므로 두지 않는다
        ...keep(walletMissing && why.length === 1 && h("button", { class: "secondary phantom-connect-inline", onclick: connectPhantom }, "Phantom 연결하기")),
        ...keep(viaPhantom && h("p", { class: "muted small" }, "Phantom에서 수수료 서명 → 돌아와 지문 한 번으로 보내기. 위임 키 서명은 돌아온 뒤 지문 한 번으로만 합니다. 약 1분(150슬롯) 안에 Phantom에서 서명하고 돌아와 마무리해야 체인이 받습니다.")),
        ...keep(viaPhantom && h("button", {
          class: "phantom-approve",
          disabled: blocked,
          onclick: guarded(async () => {
            if (!key) throw new Error("위임 키가 필요합니다.");
            // 시작에는 금고 생체 인증이 없다(#123). 사용량 예약 뒤 Phantom으로 간다
            const url = await startPhantomOrder(raw, { api, key, table, ledger: loadPhoenixLedger, addLedger: addPhoenixLedgerEntry, binding, now }, phantomDeps);
            navigate(url);
          }),
        }, "Phantom에서 수수료 서명하기")),
        ...keep(!viaPhantom && h("button", {
          disabled: blocked,
          onclick: guarded(async () => {
            if (!key) throw new Error("위임 키가 필요합니다.");
            const r = await approveOrder(raw, { api, wallet, key, table, ledger: loadPhoenixLedger, addLedger: addPhoenixLedgerEntry, unlock, binding, now });
            result.replaceChildren(...keep(
              h("p", { class: r.send.status === "sent" ? "ok" : "bad" }, r.send.status === "sent" ? "보냈습니다(체결 여부는 트랜잭션으로 확인)." : `보내지 못했습니다: ${r.send.detail ?? r.send.status}`),
              r.send.tx_signature && h("p", { class: "mono small" }, `트랜잭션: ${r.send.tx_signature}`),
              h("p", { class: "muted small" }, `받은 슬롯 ${r.slot}, 만료 슬롯 ${r.lastValidSlot}`)));
          }),
        }, "생체 인증 후 서명·보내기")),
        h("button", {
          class: "secondary",
          onclick: guarded(async () => {
            await api.reject(id, { reason: "user_rejected" });
            result.replaceChildren(h("p", {}, "거절했습니다."));
          }),
        }, "거절"),
        result,
      );
      return box;
    });
    // 알림에서 특정 주문으로 왔는데(#/phoenix/<승인 ID>) 그 주문이 목록에 없으면 알린다
    const missing = focusId && !pending.some((p) => (p as { approval_id?: unknown }).approval_id === focusId);
    ordersArea.replaceChildren(...keep(missing && h("p", { class: "muted small", id: "phoenix-focus-missing" }, "알림의 주문은 더 이상 승인 대기 중이 아닙니다(처리됐거나 만료됐습니다)."), ...boxes));
  };

  const discovery = discoverWalletStandard(win, (cs) => drawWallet(cs));
  win.addEventListener("hashchange", () => discovery.stop(), { once: true });
  drawStatus();
  drawWallet(discovery.connectors());
  drawPhantom();
  drawKey();
  await drawOrders();

  mount(
    root,
    h("header", { class: "top" }, h("h1", {}, "Phoenix 수동 거래"), h("button", { class: "link", onclick: () => go("#/settings") }, "설정")),
    h("section", { class: "card" },
      h("p", { class: "warn" }, "Solana 메인넷 · 실제 자금입니다. 주문마다 보내기 직전에 이 금고의 생체 인증이 한 번 필요합니다(수수료를 메인 지갑이 내는 설정이면 그 전에 지갑 서명도 — 폰에서는 Phantom 앱에서 서명하고 돌아와 지문 한 번)."),
      h("p", { class: "muted small" }, `수수료 지불: ${info?.fee_payer_mode === "delegate" ? "위임 키(위임 키 주소에 SOL을 조금 넣어 두세요)" : info?.fee_payer_mode === "sponsor" ? "대납" : "메인 지갑"}.`),
      h("p", { class: "muted small" }, "금고는 Phoenix 주문(IOC 지정가)과 위임 설정·해지만 만듭니다. 담보 이동·스왑·출금은 만들지 않습니다. 메인 지갑 개인키는 금고에 들어오지 않습니다."),
      statusArea),
    h("section", { class: "card" }, h("h2", {}, "① 메인 솔라나 지갑"), walletArea, h("h3", {}, "폰: Phantom 앱"), phantomArea),
    h("section", { class: "card" }, h("h2", {}, "② 위임 키"), keyArea),
    h("section", { class: "card" }, h("h2", {}, "③ 위임 설정·해지"), delegateArea),
    h("section", { class: "card" },
      h("h2", {}, "④ 읽기 탐침(R1·R2)"),
      h("button", {
        class: "secondary",
        disabled: !info?.enabled,
        onclick: guarded(async () => {
          if (!key) throw new Error("먼저 위임 키를 만드세요.");
          drawProbe(await runReadProbe(key, api));
        }),
      }, "탐침"),
      probeArea),
    h("section", { class: "card" }, h("h2", {}, "⑤ 주문 승인"), ordersArea),
    out,
  );
  // 알림에서 온 주문이면 그 카드로 옮긴다(#123). 화면에 붙은 뒤에 한다
  if (focusId) root.querySelector(`#phoenix-order-${CSS.escape(focusId)}`)?.scrollIntoView({ block: "center" });
}
