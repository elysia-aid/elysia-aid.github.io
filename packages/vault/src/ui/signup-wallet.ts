import { PHOENIX_TRADER_PDA_INDEX, type AddressBookEntry, type PhoenixInfoResponse } from "@elysia-aid/shared";
import { h, errorText } from "../dom.js";
import type { VaultRecord } from "../envelope.js";
import type { VaultApi } from "../api.js";
import type { PhoenixApi } from "../phoenix/api.js";
import { newPhoenixDelegateKey, planDelegate } from "../phoenix/flow.js";
import { phoenixKeyBinding } from "../phoenix/sealed-key.js";
import { idbPhantomStore, phantomStatus, startPhantomConnect, startPhantomDelegate, type PhantomDeps, type PhantomStore } from "../phoenix/phantom-flow.js";
import type { PhantomRelayApi } from "../solana/phantom-relay-api.js";
import { loadPhoenixDelegateKey, savePhoenixDelegateKey, type StoredPhoenixDelegateKey } from "../store.js";
import { addWalletToAddressBook } from "../vault-edit.js";
import { lockSession } from "../approval-session.js";
import { noteSavedWallet, savedWallet } from "../signup-progress.js";
import { t } from "../i18n/index.js";
import { serverHasExchange } from "../server-env.js";

/**
 * 가입 03 "지갑과 거래소"(#142, 시안 B). 한 화면에 Phantom 지갑 연결 카드와 거래소 켜기 목록을 둔다.
 *
 * - 지갑 연결은 생체 인증 없이 Phantom 앱으로 간다(#123). 돌아오면(#/phantom-return → 다시 #/signup) 연결된 주소를 **전체로** 보여 준다.
 * - 주소록 저장(사용자 결정 2026-12-08 1번 (가)): 자동 저장하지 않는다. 연결 응답은 소유 증명이 아니어서(서버 중계로 위조될 수 있다)
 *   사용자가 주소를 보고 "주소록에 저장"을 확인했을 때만, 생체 인증 1회로 봉인하고 서버 사본을 보낸다.
 *   - 저장 칸은 기본으로 꺼져 있다. 사용자가 주소를 확인하고 직접 골라야 저장한다.
 *   - **남는 위험(사용자가 받아들임, 2026-12-08 #142 결정 1 (가))**: 연결 응답의 주소는 서버 중계로 위조될 수 있고,
 *     막는 것은 사용자의 눈 대조(앞·뒤 4글자 굵게), 기본 꺼진 칸, 생체 인증 1회뿐이다.
 *   - 거래소 연결이 없는 서버(serverHasExchange 거짓)에서는 저장 칸을 숨긴다. 설정에 보거나 지울 주소록 화면이 없기 때문이다(2026-12-08 #142 결정 2 (가)).
 *   - 2번: Phoenix "Enable"을 누르면 위임 키를 만드는 생체 인증과 **같은 인증**으로 저장한다(저장 칸을 골랐을 때).
 *     거래소를 켜지 않으면 "주소록에 저장" 버튼의 생체 인증 1회를 따로 쓴다. 위임 시작 확인 인증(startPhantomDelegate)은 그대로 남긴다.
 *   - Enable 순서: 인증 ① → 위임 키를 메모리에 만들기 → 위임 내용(planDelegate)과 함께 저장할 주소를 보여 주는 확인 화면 →
 *     사용자가 확인하면 주소록 저장 → 위임 키 저장 → 인증 ② → Phantom. 확인 전에는 주소록·위임 키·위임을 바꾸지 않고,
 *     취소하면 받은 PRF와 만든 키를 버린다. 확인 뒤 한 단계가 실패하면 다시 누를 때 끝난 단계는 건너뛴다.
 *     확인 화면은 CONFIRM_TTL_MS(2분) 뒤 닫고 PRF를 버린다. 주소록 저장이 실패하면(라벨 겹침 등) 바로 닫는다.
 *     이 지갑의 위임 키가 이미 있고 저장도 하지 않으면 인증 ①을 묻지 않는다(인증 ②는 그대로).
 * - Phoenix: 위임(DelegateTrader)은 이미 있는 startPhantomDelegate 경로를 쓴다. 켜짐 여부는 서버의 위임 기록(info.link)이 이 위임 키와 같을 때다(표시용).
 * - Pacifica: 준비 중. 켜기 버튼은 비활성이다.
 * - 켠 곳이 0곳이면 "Skip for now"만, 1곳 이상이면 "Next"만 보인다.
 * 서버·지갑이 준 글자(주소, 오류 문장)는 textContent로만 넣는다(dom.ts).
 */

/** 주소록에 넣는 기본 이름(사용자가 바꿀 수 있다). 사용자가 보는 이름이라 사전에서 읽는다 */
export const defaultWalletLabel = (): string => t("onb.wallet.defaultLabel");

export interface WalletStepDeps {
  getRecord: () => VaultRecord;
  setRecord: (r: VaultRecord) => void;
  api: Pick<VaultApi, "mode" | "syncAddressBook">;
  phoenix: PhoenixApi;
  relay: PhantomRelayApi | null;
  /** 생체 인증 → 이 금고 패스키의 PRF */
  unlock: () => Promise<BufferSource>;
  /** Phantom 주소로 이동(Android는 intent 주소로 바꿔 넣는다) */
  navigate: (url: string) => void;
  /** 돌아올 주소의 바탕(금고 출처+경로) */
  base: string;
  /** #/phantom-return 등으로 이동 */
  go: (route: string) => void;
  store?: PhantomStore;
  now?: () => number;
  /** 시험에서 바꿔 넣는다 */
  startConnect?: typeof startPhantomConnect;
  startDelegate?: typeof startPhantomDelegate;
  /** 금고 저장소 이름(시험용). 기본은 앱 저장소 */
  dbName?: string;
  /** 주소록 저장을 보일지. 기본은 거래소 연결이 있는 서버일 때(serverHasExchange) */
  canSaveBook?: () => boolean;
  /** 위임 확인 화면을 열어 둘 수 있는 시간(시험용). 기본 CONFIRM_TTL_MS */
  confirmTtlMs?: number;
  loadKey?: () => Promise<StoredPhoenixDelegateKey | null>;
  saveKey?: (k: StoredPhoenixDelegateKey) => Promise<void>;
}

/**
 * 진행 중인 작업(생체 인증·저장·위임 확인 화면)이 있는지. 화면이 다시 보일 때(visibilitychange) 가입 화면을 새로 그리면
 * 진행 중 작업과 확인 화면이 사라지고 같은 작업을 또 누를 수 있으므로, 이 값이 참이면 다시 그리지 않는다(main.ts).
 */
let running = 0;
/** 위임 확인 화면(인증 ①의 PRF를 쥐고 있는 동안)을 열어 둘 수 있는 시간. 지나면 닫고 PRF를 버린다 */
export const CONFIRM_TTL_MS = 2 * 60_000;
let confirming = false;
export const walletStepBusy = (): boolean => running > 0 || confirming;

/**
 * 주소 전체 한 줄. 앞·뒤 4글자를 굵게 해 Phantom 앱의 주소와 맞춰 보기 쉽게 한다(가운데도 그대로 다 보인다).
 * 주소는 지갑·서버가 준 값이라 글자로만 넣는다
 */
export function addressLine(address: string, id: string): HTMLElement {
  if (address.length <= 8) return h("p", { class: "mono small", id }, address);
  return h("p", { class: "mono small", id }, h("strong", {}, address.slice(0, 4)), address.slice(4, -4), h("strong", {}, address.slice(-4)));
}

/** 켠 거래소 수: Phoenix 위임 기록이 이 지갑의 위임 키와 같으면 1 */
export function enabledVenueCount(info: PhoenixInfoResponse | null, key: StoredPhoenixDelegateKey | null, address: string | null): number {
  return info?.link && key && address && key.authority === address && info.link.delegate === key.publicKey ? 1 : 0;
}

/**
 * 03 화면 본문. onNext(켠 곳 수)는 Next·Skip for now를 누를 때 부른다.
 * 화면 상태(연결·저장·위임)는 다시 그릴 때마다 저장소와 서버에서 읽는다(Phantom에서 돌아오면 새로 그린다).
 */
export async function walletStepBody(d: WalletStepDeps, onNext: (enabled: number) => void): Promise<HTMLElement> {
  const store = d.store ?? idbPhantomStore();
  const now = d.now ?? Date.now;
  const loadKey = d.loadKey ?? (() => loadPhoenixDelegateKey(d.dbName));
  const saveKey = d.saveKey ?? ((k: StoredPhoenixDelegateKey) => savePhoenixDelegateKey(k, d.dbName));
  const startConnect = d.startConnect ?? startPhantomConnect;
  const startDelegate = d.startDelegate ?? startPhantomDelegate;
  const deps = (): PhantomDeps => ({ store, binding: phoenixKeyBinding(d.getRecord()), base: d.base, relay: d.relay, now });
  // 거래소 연결이 없는 서버는 설정에 주소록 화면이 없으므로 저장하지 않는다(사용자 결정 2026-12-08 #142 2번 (가))
  const canSave = (d.canSaveBook ?? serverHasExchange)();
  const confirmTtlMs = d.confirmTtlMs ?? CONFIRM_TTL_MS;

  const root = h("div", { id: "signup-wallet" });
  const out = h("p", { class: "small", role: "status", id: "wallet-status" });
  /** 한 번에 하나만(생체 인증을 겹쳐 띄우지 않는다) */
  let busy = false;
  confirming = false;
  const guarded = (fn: () => Promise<void>) => async () => {
    if (busy) return;
    busy = true;
    running++;
    out.className = "small";
    out.textContent = "";
    try {
      await fn();
    } catch (e) {
      out.className = "bad small";
      out.textContent = errorText(e);
    } finally {
      busy = false;
      running--;
    }
  };

  let info: PhoenixInfoResponse | null = null;
  let infoError = "";
  try {
    info = await d.phoenix.info();
  } catch (e) {
    infoError = errorText(e);
  }

  /** 주소록에 저장: 받은 PRF 하나로 봉인하고 서버 사본을 보낸다. 돌려주는 값은 화면에 보일 결과 문장 */
  const saveWallet = async (prf: BufferSource, address: string, label: string): Promise<void> => {
    const entry: AddressBookEntry = { label, netWork: "SOL", address };
    const r = await addWalletToAddressBook(d.getRecord(), prf, entry, d.dbName);
    d.setRecord(r.record);
    // 봉인한 값이 바뀌었으니 승인 세션을 끝낸다(이전 주소록으로 서명하지 않게)
    lockSession();
    const shown = r.entries.find((e) => e.netWork.toUpperCase() === "SOL" && e.address === address)?.label ?? label;
    noteSavedWallet(d.getRecord().user_id, address, shown);
    // 서버 사본(라벨·주소): 실패해도 금고 저장은 남는다. 설정 → 출금 주소록에서 다시 보낼 수 있다
    if (d.api.mode === "server") {
      try {
        await d.api.syncAddressBook(r.entries);
      } catch (e) {
        out.className = "warn small";
        out.textContent = t("onb.wallet.syncFailed", { error: errorText(e) });
      }
    }
  };

  const draw = async (): Promise<void> => {
    const ph = phantomStatus(await store.loadSession(), now());
    const address = ph.state === "connected" ? ph.address : null;
    const key = await loadKey().catch(() => null);
    const state: WalletViewState = {
      phantom: ph.state,
      address,
      saved: address ? savedWallet(d.getRecord().user_id, address) : null,
      enabled: enabledVenueCount(info, key, address),
      phoenixOpen: !!info?.enabled,
      phoenixError: info ? null : infoError,
      canSave,
    };
    const view = walletStepView(state, {
      onConnect: guarded(async () => d.navigate(await startConnect(deps()))),
      onFinishConnect: () => d.go("#/phantom-return"),
      onSave: (form) =>
        guarded(async () => {
          if (!address) throw new Error(t("onb.venue.connectFirst"));
          if (!canSave) throw new Error(t("onb.wallet.noBook"));
          if (!form.save) throw new Error(t("onb.wallet.checkToSave"));
          const prf = await d.unlock();
          await saveWallet(prf, address, form.label);
          await draw();
        })(),
      onEnablePhoenix: (form) =>
        guarded(async () => {
          if (confirming) return;
          if (!address) throw new Error(t("onb.venue.connectFirst"));
          const current = await loadKey();
          // 다른 지갑의 위임 키가 이미 있으면 덮어쓰지 않는다(Phoenix 화면에서 지우고 다시 만든다)
          if (current && current.authority !== address) throw new Error(t("onb.venue.otherKey"));
          // 저장 칸은 기본으로 꺼져 있다. 사용자가 주소를 보고 직접 고른 경우에만 함께 저장한다(사용자 결정 1번 (가))
          // 거래소 연결이 없는 서버에서는 저장 칸이 없다(사용자 결정 2026-12-08 #142 2번 (가))
          const saveToo = canSave && !savedWallet(d.getRecord().user_id, address) && form.save;
          // 생체 인증 ① (사용자 결정 2번): 위임 키 만들기와 주소록 저장을 이 인증 하나로 한다.
          // 키를 만들 때 이 PRF로 금고가 열리는지(이 금고의 패스키인지)도 확인된다.
          // 이 지갑의 위임 키가 이미 있고 저장도 하지 않으면 PRF를 쓸 데가 없으므로 묻지 않는다(인증 ②는 그대로)
          let prf: BufferSource | null = current && !saveToo ? null : await d.unlock();
          // 새 위임 키는 여기서 메모리에만 만들고, 사용자가 확인한 뒤에 저장한다(취소하면 남지 않는다, 리뷰 2회차)
          const key = current ?? (await newPhoenixDelegateKey(address, PHOENIX_TRADER_PDA_INDEX, prf!, phoenixKeyBinding(d.getRecord())));
          let keySaved = !!current;
          let bookDone = !saveToo;
          if (bookDone) prf = null;
          // 위임 내용 확인(기존 Phoenix 화면 viaPhantom과 같은 내용, 규칙 3). 확인 전에는 주소록·위임 키·위임을 바꾸지 않는다
          const plan = planDelegate("delegate", key);
          confirming = true;
          let timer: ReturnType<typeof setTimeout> | null = null;
          /** 패널을 닫고 받은 PRF·만든 키를 버린다 */
          const close = async () => {
            if (timer !== null) clearTimeout(timer);
            timer = null;
            prf = null;
            confirming = false;
            await draw();
          };
          const cancel = () => void close();
          // PRF를 쥐고 있는 시간에 상한을 둔다(리뷰 3회차). 지나면 패널을 닫고 다시 켜기를 누르게 한다
          const expire = () => {
            timer = null;
            if (!confirming) return;
            // 확인 뒤 진행 중이면(인증 ②·Phantom 준비) 끝날 때까지 기다린다
            if (busy) {
              timer = setTimeout(expire, 1000);
              return;
            }
            void close().then(() => {
              out.className = "muted small";
              out.textContent = t("onb.venue.expired");
            });
          };
          timer = setTimeout(expire, confirmTtlMs);
          const panel = h("section", { class: "card", id: "venue-confirm" },
            h("p", {}, t("onb.venue.confirmAsk")),
            h("dl", { class: "kv" }, ...plan.lines.flatMap(([a, b]) => [h("dt", {}, a), h("dd", { class: "mono" }, b)])),
            ...(saveToo ? [h("p", { class: "small" }, t("onb.venue.confirmBook", { label: form.label })), addressLine(address, "venue-confirm-address")] : []),
            h("button", {
              id: "venue-phoenix-go",
              // 인증 ② 취소·서버 오류면 패널은 남고, 다시 누르면 끝난 단계는 건너뛴다.
              // 주소록 저장이 실패하면(라벨 겹침 등) 패널을 닫고 PRF를 버린다: 라벨을 고친 뒤 다시 켜기를 누른다(리뷰 3회차)
              onclick: guarded(async () => {
                if (!bookDone) {
                  if (!prf) throw new Error(t("onb.venue.again"));
                  try {
                    await saveWallet(prf, address, form.label);
                  } catch (e) {
                    await close();
                    throw e;
                  }
                  bookDone = true;
                  prf = null;
                }
                if (!keySaved) {
                  await saveKey(key);
                  keySaved = true;
                }
                // 생체 인증 ②: 위임 시작 확인(거래 권한을 바꾸는 설정, #123 리뷰). 그 뒤 Phantom 앱에서 사람이 서명한다
                const url = await startDelegate("delegate", key, d.phoenix, deps(), d.unlock);
                confirming = false;
                if (timer !== null) clearTimeout(timer);
                timer = null;
                d.navigate(url);
              }),
            }, t("onb.venue.go")),
            h("button", { class: "secondary", id: "venue-phoenix-cancel", onclick: cancel }, t("common.cancel")));
          root.querySelector("#venues")?.after(panel);
          panel.scrollIntoView?.({ block: "nearest" });
        })(),
      onNext,
    });
    root.replaceChildren(...view, out);
    // 상태 줄은 다음 버튼 위에 둔다
    const nextBtn = root.querySelector("#wallet-next, #wallet-skip");
    if (nextBtn) root.insertBefore(out, nextBtn);
  };

  await draw();
  return root;
}

/** 03 화면 상태(저장소·서버에서 읽은 값). 미리보기도 이 값으로 그린다 */
export interface WalletViewState {
  phantom: "none" | "connecting" | "expired" | "connected";
  /** 연결된 지갑 주소(연결 전 null) */
  address: string | null;
  /** 이 지갑을 주소록에 저장한 라벨(아직 안 했으면 null) */
  saved: string | null;
  /** 켠 거래소 수 */
  enabled: number;
  /** 서버에서 Phoenix가 열려 있는지 */
  phoenixOpen: boolean;
  /** Phoenix 정보를 받지 못한 이유(받았으면 null). 서버가 준 문장일 수 있다 */
  phoenixError: string | null;
  /** 주소록 저장을 보일지(거래소 연결이 없는 서버는 false: 설정에 주소록 화면이 없다) */
  canSave: boolean;
}

export interface WalletForm {
  label: string;
  save: boolean;
}

export interface WalletViewHandlers {
  onConnect: () => void;
  onFinishConnect: () => void;
  onSave: (form: WalletForm) => void;
  onEnablePhoenix: (form: WalletForm) => void;
  onNext: (enabled: number) => void;
}

/** 03 화면 그리기(상태 → 화면). 저장·서버 호출은 하지 않고 버튼은 handlers만 부른다 */
export function walletStepView(s: WalletViewState, on: WalletViewHandlers): HTMLElement[] {
  const label = h("input", { id: "book-label", maxlength: "64", value: defaultWalletLabel(), autocomplete: "off" }) as HTMLInputElement;
  // 기본은 꺼짐: 사용자가 주소를 확인하고 직접 골라야 저장한다(사용자 결정 1번 (가), 리뷰 1회차)
  const saveBox = h("input", { type: "checkbox", id: "book-save" }) as HTMLInputElement;
  const form = (): WalletForm => ({ label: label.value.trim() || defaultWalletLabel(), save: s.canSave && saveBox.checked });

  // ── 지갑 카드 ──
  const wallet = h("section", { class: "card", id: "wallet-card" }, h("h3", {}, t("onb.wallet.connectTitle")));
  if (s.address) {
    wallet.append(
      h("p", { class: "ok", id: "wallet-connected" }, t("onb.wallet.connected")),
      h("p", { class: "small" }, t("onb.wallet.connectedSub")),
      addressLine(s.address, "wallet-address"),
    );
    if (s.saved) {
      wallet.append(h("p", { class: "ok small", id: "book-saved" }, t("onb.wallet.saved", { label: s.saved })));
    } else if (!s.canSave) {
      // 거래소 연결이 없는 서버: 보거나 지울 화면이 없는 곳에 저장하지 않는다(사용자 결정 2026-12-08 #142 2번 (가))
      wallet.append(h("p", { class: "muted small", id: "book-unavailable" }, t("onb.wallet.noBook")));
    } else {
      wallet.append(
        h("label", { class: "check" }, saveBox, t("onb.wallet.saveCheck")),
        h("label", { for: "book-label" }, t("onb.wallet.labelLabel")),
        label,
        h("p", { class: "muted small" }, t("onb.wallet.checkAddress")),
        h("button", { class: "secondary", id: "book-save-btn", onclick: () => on.onSave(form()) }, t("onb.wallet.saveBtn")),
      );
    }
  } else {
    wallet.append(h("p", { class: "muted small" }, t("onb.wallet.connectWhy")));
    if (s.phantom === "connecting") {
      wallet.append(
        h("p", { class: "muted small" }, t("onb.wallet.connecting")),
        h("button", { id: "wallet-finish", onclick: on.onFinishConnect }, t("onb.wallet.finishConnect")),
      );
    }
    if (s.phantom === "expired") wallet.append(h("p", { class: "muted small" }, t("onb.wallet.expired")));
    wallet.append(h("button", { id: "wallet-connect", class: s.phantom === "connecting" ? "secondary" : undefined, onclick: on.onConnect }, t("onb.wallet.connectBtn")));
  }

  // ── 거래소 목록 ──
  const phoenixState = s.enabled
    ? h("span", { class: "ok-pill", id: "venue-phoenix-on" }, t("onb.venue.enabled"))
    : h("button", { class: "secondary small-btn", id: "venue-phoenix", disabled: !s.address || !s.phoenixOpen, onclick: () => on.onEnablePhoenix(form()) }, t("onb.venue.enable"));
  const phoenixNote = s.phoenixError !== null
    ? t("onb.venue.phoenixInfoFailed", { error: s.phoenixError })
    : !s.phoenixOpen
    ? t("onb.venue.phoenixClosed")
    : !s.address
    ? t("onb.venue.connectFirst")
    : s.enabled
    ? t("onb.venue.phoenixOnNote")
    : t("onb.venue.phoenixNote");
  const venues = h(
    "section",
    { class: "card", id: "venues" },
    h("h3", {}, t("onb.venue.title")),
    h("p", { class: "muted small" }, t("onb.venue.desc")),
    h(
      "ul",
      { class: "venue-list" },
      h("li", { id: "venue-phoenix-row" },
        h("div", { class: "venue-head" }, h("strong", {}, "Phoenix"), phoenixState),
        h("p", { class: "muted small" }, phoenixNote)),
      h("li", { id: "venue-pacifica-row" },
        h("div", { class: "venue-head" },
          h("strong", {}, "Pacifica"),
          h("span", { class: "badge", id: "venue-pacifica-soon" }, t("onb.venue.comingSoon")),
          h("button", { class: "secondary small-btn", id: "venue-pacifica", disabled: true }, t("onb.venue.enable"))),
        h("p", { class: "muted small" }, t("onb.venue.pacificaNote"))),
    ),
  );

  // 켠 곳이 0곳이면 "Skip for now"만, 1곳 이상이면 "Next"만
  const next = s.enabled > 0
    ? h("button", { id: "wallet-next", onclick: () => on.onNext(s.enabled) }, t("onb.next"))
    : h("button", { class: "secondary", id: "wallet-skip", onclick: () => on.onNext(0) }, t("onb.wallet.skip"));
  return [wallet, venues, next];
}
