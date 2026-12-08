import { describe, expect, it } from "vitest";
import { x25519 } from "@noble/curves/ed25519";
import {
  base58Decode,
  base58Encode,
  base64ToBytes,
  importPacificaSecret,
  parseLegacyMessage,
  parseTransaction,
  serializeTransaction,
  phoenixClientOrderId,
  type ExchangeApprovalRequest,
  type PhoenixInfoResponse,
  type PhoenixMainnetTable,
  type PhoenixOrderApproval,
} from "@elysia-aid/shared";
import { t, useLangForTest } from "../src/i18n/index.js";
import { encryptPhantomPayload, phantomSharedKey } from "../src/solana/phantom-crypto.js";
import { readPhantomRedirect } from "../src/solana/phantom-deeplink.js";
import { finishPhantomReturn, idbPhantomStore, orderReturnRoute, startPhantomConnect, type PhantomStore } from "../src/phoenix/phantom-flow.js";
import { newPhoenixDelegateKey, reviewOrder } from "../src/phoenix/flow.js";
import type { PhoenixApi } from "../src/phoenix/api.js";
import type { PhoenixKeyBinding } from "../src/phoenix/sealed-key.js";
import { b64u } from "../src/b64.js";
import type { PhantomPendingRequest, StoredPhoenixDelegateKey } from "../src/store.js";
import type { VaultRecord } from "../src/envelope.js";
import { renderPhoenix } from "../src/ui/phoenix.js";
import { renderPhantomReturn } from "../src/ui/phantom-return.js";
import { approvalParamsView, approvalRefView, connectedWalletAddresses } from "../src/ui/approvals.js";
import {
  isConnectedWallet,
  orderCardView,
  orderDoneView,
  orderHeadline,
  orderSummaryView,
  phantomStepsView,
  phoenixWithdrawFrame,
  solscanTxUrl,
  tickOrder,
  timeChipText,
} from "../src/ui/phoenix-order.js";
import { SCREENS, previewIndex } from "../src/ui/preview.js";

/**
 * #144: 주문·출금 화면 재설계(시안 12·I-3·13·G7). 화면만 바꾸고 승인 검사·서명 경로는 그대로다.
 * 서버·체인·Phantom은 가짜다(메인넷을 부르지 않는다). 메인 지갑은 RFC 8032 7.1 공개 시험 벡터 키(비밀값 아님).
 */
const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((b) => parseInt(b, 16)));
const MAIN_SECRET = "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb";
const NOW = Date.parse("2026-12-07T03:00:00Z");
const PRF = new Uint8Array(32).fill(7);
const BINDING: PhoenixKeyBinding = { user_id: "usr_test", credential_id: "cred_test_AAAA", prf_salt: b64u(new Uint8Array(32).fill(1)) };
const record = { ...BINDING, meta: { rp_id: "localhost" } } as unknown as VaultRecord;
const BASE = "https://vault.example/app/";
const HANGUL = /[가-힣]/;
const dbName = () => `aid-vault-order-test-${Math.random()}`;

async function sha(s: string) {
  return base58Encode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
}

async function fakeTable(): Promise<PhoenixMainnetTable> {
  return {
    perp_asset_map: await sha("perp-asset-map"),
    global_trader_index: [await sha("gti-0")],
    active_trader_buffer: [await sha("atb-0")],
    markets: [{ symbol: "SOL", orderbook: await sha("orderbook-sol"), tick_size_usdc: "0.001", base_lot_size: "0.01", max_base_size: "1", max_price_usdc: "200" }],
    sponsor_fee_payers: [],
    source: "test fixture",
  };
}

function approvalFor(k: { authority: string; publicKey: string }, over: Partial<PhoenixOrderApproval> = {}, params: Partial<PhoenixOrderApproval["params"]> = {}, id = "apv_ord1"): PhoenixOrderApproval {
  return {
    approval_id: id,
    exchange: "phoenix",
    network: "mainnet",
    kind: "order",
    created_at: "2026-12-07T02:59:00.000Z",
    expires_at: "2026-12-07T03:02:59.000Z",
    authority: k.authority,
    delegate: k.publicKey,
    trader_pda_index: 0,
    fee_payer: k.authority,
    params: { market: "SOL", side: "buy", size: "0.5", limit_price: "150", time_in_force: "IOC", reduce_only: false, client_order_id: phoenixClientOrderId(id), ...params },
    ...over,
  };
}

/** 가짜 Phoenix 서버(정보·대기 목록만. 서명·전송은 부르지 않는다) */
function fakeApi(a: PhoenixOrderApproval, link: PhoenixInfoResponse["link"]): PhoenixApi & { calls: string[] } {
  const calls: string[] = [];
  const info = { enabled: true, reasons: [], link, max_order_usdc: "100", max_daily_usdc: "300", used_today_usdc: "0", fee_payer_mode: "main_wallet" } as unknown as PhoenixInfoResponse & { link: unknown };
  const unused = async (): Promise<never> => {
    throw new Error("unused");
  };
  return {
    calls,
    info: async () => info,
    pending: async () => [a],
    probe: unused,
    async delegatePrepare() {
      calls.push("delegatePrepare");
      return { flow_id: "pdl_1", recent_blockhash: await sha("bh-delegate") };
    },
    // 지갑이 서명한 위임 트랜잭션을 받으면 서버 위임 기록이 생긴다(시험용: 서명 검사는 phoenix.test.ts가 맡는다)
    async delegateSubmit(_flow, tx) {
      calls.push("delegateSubmit");
      // 메인 지갑 서명이 붙어 왔는지(빈 서명 칸이 아닌지)만 본다
      if (parseTransaction(base64ToBytes(tx)).signatures.some((s) => s.every((b) => b === 0))) throw new Error("unsigned");
      info.link = { authority: a.authority, delegate: a.delegate, trader_pda_index: 0, delegated_at: "2026-12-07T03:00:30.000Z" };
      return { status: "sent", tx_signature: base58Encode(new Uint8Array(64).fill(9)) };
    },
    delegateHandoffOptions: unused,
    delegateHandoff: unused,
    context: unused,
    submit: unused,
    reject: async () => void calls.push("reject"),
  };
}

/** Phantom 연결만 흉내 낸다(connect 응답을 문서 규약대로 만든다) */
async function connectPhantom(store: PhantomStore, now: () => number): Promise<string> {
  const wallet = await importPacificaSecret(hex(MAIN_SECRET));
  const phSecret = crypto.getRandomValues(new Uint8Array(32));
  const d = { store, binding: BINDING, base: BASE, relay: null, now };
  const url = new URL(await startPhantomConnect(d));
  const shared = phantomSharedKey(base58Decode(url.searchParams.get("dapp_encryption_public_key")!), phSecret);
  const { nonce, payload } = encryptPhantomPayload({ public_key: wallet.publicKey, session: base58Encode(crypto.getRandomValues(new Uint8Array(64))) }, shared);
  const back = new URL(url.searchParams.get("redirect_link")!);
  back.searchParams.set("phantom_encryption_public_key", base58Encode(x25519.getPublicKey(phSecret)));
  back.searchParams.set("nonce", nonce);
  back.searchParams.set("data", payload);
  const r = readPhantomRedirect(back.search)!;
  await finishPhantomReturn(r.requestId, r.params, { ...d, unlock: async () => PRF.slice(), api: {} as PhoenixApi, key: null, table: null, ledger: async () => [] });
  return wallet.publicKey;
}

/**
 * 이 브라우저의 지갑 확장(Wallet Standard)을 흉내 내 등록한다. secretHex의 키로 받은 메시지에 그대로 서명한다.
 * 시험용 키는 RFC 8032 공개 시험 벡터(MAIN_SECRET) 또는 시험 안에서 만든 임의 값이다(비밀값 아님)
 */
async function registerExtensionWallet(secret: Uint8Array, name: string): Promise<string> {
  const s = await importPacificaSecret(secret);
  const account = { address: s.publicKey, publicKey: base58Decode(s.publicKey), chains: ["solana:mainnet"], features: ["solana:signMessage", "solana:signTransaction"] };
  const features = {
    "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
    "solana:signMessage": { version: "1.0.0", signMessage: async () => [] },
    "solana:signTransaction": {
      version: "1.0.0",
      signTransaction: async ({ transaction }: { transaction: Uint8Array }) => {
        const tx = parseTransaction(transaction);
        const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, s.privateKey, new Uint8Array(tx.message)));
        const keys = parseLegacyMessage(tx.message).accountKeys;
        return [{ signedTransaction: serializeTransaction(tx.signatures.map((x, i) => (keys[i] === s.publicKey ? sig : x)), tx.message) }];
      },
    },
  };
  const wallet = { version: "1.0.0", name, icon: "data:image/svg+xml;base64,AAAA", chains: ["solana:mainnet"], accounts: [], features };
  window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: ({ register }: { register: (w: unknown) => void }) => register(wallet) }));
  return s.publicKey;
}

/** 주문 화면의 지갑 확장 연결 버튼(이름으로 찾는다)을 눌러 연결하고, 다시 그려질 때까지 기다린다 */
async function connectExtension(root: HTMLElement, name: string): Promise<void> {
  await waitFor(() => [...root.querySelectorAll<HTMLButtonElement>("#order-wallet button")].some((b) => b.textContent!.includes(name)));
  [...root.querySelectorAll<HTMLButtonElement>("#order-wallet button")].find((b) => b.textContent!.includes(name))!.click();
  await waitFor(() => !!root.querySelector("#order-wallet .mono"));
}

async function setup(opts: { link: boolean; phantom: boolean; expiresAt?: string; withKey?: boolean; over?: Partial<PhoenixOrderApproval>; noFocus?: boolean }) {
  const name = dbName();
  const store = idbPhantomStore(name);
  const clock = { t: NOW };
  const now = () => clock.t;
  const mainAddress = opts.phantom ? await connectPhantom(store, now) : (await importPacificaSecret(hex(MAIN_SECRET))).publicKey;
  const key = await newPhoenixDelegateKey(mainAddress, 0, PRF, BINDING, new Date(NOW));
  const a = approvalFor(key, { ...(opts.expiresAt ? { expires_at: opts.expiresAt } : {}), ...opts.over });
  const link = opts.link ? { authority: key.authority, delegate: key.publicKey, trader_pda_index: 0, delegated_at: "2026-12-07T02:00:00.000Z" } : null;
  const api = fakeApi(a, link as PhoenixInfoResponse["link"]);
  const table = await fakeTable();
  const nav: string[] = [];
  const routes: string[] = [];
  const root = document.createElement("div");
  await renderPhoenix(root, (r) => routes.push(r), record, api, {
    table,
    now,
    ...(opts.noFocus ? {} : { focus: a.approval_id }),
    authorize: async () => void api.calls.push("authorize"),
    unlock: async () => PRF.slice(),
    handoffPasskey: async () => {
      throw new Error("unused");
    },
    loadKey: async () => (opts.withKey === false ? null : key),
    phantom: { relay: null, store, navigate: (u) => void nav.push(u), base: BASE },
  });
  return { root, a, key, api, store, nav, routes, clock, table };
}

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("12 order approval: values come straight from params (rule 3)", () => {
  it("headline, value rows and details are built from params, not from the AI's text", async () => {
    useLangForTest("en");
    const k = { authority: await sha("main"), publicKey: await sha("delegate") };
    const table = await fakeTable();
    // AI가 보낸 글은 다른 주문을 말한다. 화면 큰 숫자·값 행은 params만 따른다
    const a = approvalFor(k, { intent_text: "Short BTC-PERP $9999" });
    const rev = reviewOrder(a, null, table, [], NOW)!;
    const box = orderSummaryView(rev, NOW);
    expect(box.querySelector(".order-headline")!.textContent).toBe("Long SOL-PERP $75");
    const rows = [...box.querySelectorAll(".order-rows dt")].map((d) => d.textContent);
    expect(rows).toEqual(["Venue", "Type", "Size", "Limit price", "Signatures · fee"]);
    expect([...box.querySelectorAll(".order-rows dd")].slice(0, 3).map((d) => d.textContent)).toEqual(["Phoenix · Solana", "Limit IOC", "0.5 SOL"]);
    // 지정가와 서명자·수수료 지불자는 접지 않고 늘 보인다(리뷰 1회차)
    const limit = box.querySelector(".order-rows .order-limit")!;
    expect(limit.textContent).toBe("150 USDC (fills only at or below this price)");
    expect(limit.closest("details")).toBeNull();
    expect(box.querySelector(".order-rows .order-signers")!.textContent).toContain("main wallet (fee payer");
    // 접는 Details 안에 금고가 만든 전체 값이 있고, AI 글은 그 안에만 있다
    const details = box.querySelector("details.order-details")!;
    expect(details.querySelector("summary")!.textContent).toBe("Details");
    expect(details.textContent).toContain("150 USDC (fills only at or below this price)");
    expect(box.querySelector(".order-head")!.textContent).not.toContain("9999");
    // 실제 모드 표시(규칙 11)는 맨 위에 남는다
    expect(box.firstElementChild!.textContent).toBe("Real mode · Mainnet · Real funds");
    // params가 바뀌면 화면도 바뀐다: 매도·축소 전용, 다른 수량. 축소 전용은 새 포지션처럼 읽히지 않게 "Reduce"(리뷰 1회차)
    const sell = reviewOrder(approvalFor(k, {}, { side: "sell", size: "0.2", reduce_only: true }), null, table, [], NOW)!;
    expect(orderHeadline(sell)).toBe("Reduce long SOL-PERP $30");
    expect([...orderSummaryView(sell, NOW).querySelectorAll(".order-rows dd")].slice(0, 3).map((d) => d.textContent)).toEqual(["Phoenix · Solana", "Limit IOC · reduce-only", "0.2 SOL"]);
    expect(orderHeadline(reviewOrder(approvalFor(k, {}, { side: "sell", size: "0.2" }), null, table, [], NOW)!)).toBe("Short SOL-PERP $30");
    expect(orderHeadline(reviewOrder(approvalFor(k, {}, { reduce_only: true }), null, table, [], NOW)!)).toBe("Reduce short SOL-PERP $75");
    // 명목가를 계산할 수 없으면(표 없음) 금액 대신 수량
    expect(orderHeadline(reviewOrder(a, null, null, [], NOW)!)).toBe("Long SOL-PERP 0.5 SOL");
  });

  it("the time chip reads m:ss left and Expired; the note under the button limits the signature to these values", async () => {
    useLangForTest("en");
    expect(timeChipText("2026-12-07T03:02:59.000Z", NOW)).toBe("2:59 left");
    expect(timeChipText("2026-12-07T03:00:00.000Z", NOW)).toBe("Expired");
    const k = { authority: await sha("main"), publicKey: await sha("delegate") };
    const rev = reviewOrder(approvalFor(k), null, await fakeTable(), [], NOW)!;
    const primary = document.createElement("button");
    const card = orderCardView(rev, { now: NOW, step: null, why: [], primary, result: document.createElement("div") });
    const note = card.querySelector(".only-these")!;
    expect(note.textContent).toBe("Your signature works only for these values.");
    expect(primary.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(card.querySelector("#order-steps")).toBeNull();
    useLangForTest("ko");
    expect(timeChipText("2026-12-07T03:02:59.000Z", NOW)).toBe("2:59 남음");
  });
});

describe("Phantom two-step progress (#144, operations decision)", () => {
  it("step 1 is current before Phantom, step 2 after coming back; labels follow the issue", () => {
    useLangForTest("en");
    const one = phantomStepsView(1);
    const li1 = [...one.querySelectorAll("li")];
    expect(li1.map((l) => l.querySelector(".label")!.textContent)).toEqual(["Sign the network fee in Phantom", "Come back and approve once with Face ID"]);
    expect(li1.map((l) => l.dataset.state)).toEqual(["now", "todo"]);
    expect(li1[0]!.getAttribute("aria-current")).toBe("step");
    expect(one.querySelector("#order-step-now")!.textContent).toBe("Step 1 of 2");
    const two = phantomStepsView(2);
    expect([...two.querySelectorAll("li")].map((l) => l.dataset.state)).toEqual(["done", "now"]);
    expect(two.querySelector("#order-step-now")!.textContent).toBe("Step 2 of 2");
  });

  it("order screen (#/phoenix/<id>) with Phantom connected: step 1, the Phantom button, real-mode badge, no Hangul in English", async () => {
    useLangForTest("en");
    const s = await setup({ link: true, phantom: true });
    const card = s.root.querySelector(`#phoenix-order-${s.a.approval_id}`)!;
    expect(s.root.querySelector("h1")!.textContent).toBe("Approve order");
    expect(card.querySelector("#order-steps")!.getAttribute("data-step")).toBe("1");
    expect(card.querySelector(".order-headline")!.textContent).toBe("Long SOL-PERP $75");
    expect(card.querySelector(".time-chip")!.textContent).toBe("2:59 left");
    expect(card.textContent).toContain("Real mode · Mainnet · Real funds");
    const btn = card.querySelector<HTMLButtonElement>("button.phantom-approve")!;
    expect(btn.textContent).toBe("Sign the fee in Phantom");
    expect(btn.disabled).toBe(false);
    // 설정 조각(지갑·키·위임·탐침)은 이 화면에 없다. "Phoenix settings"로 간다
    expect(s.root.querySelector("#phoenix-authority")).toBeNull();
    (s.root.querySelector("#order-phoenix-settings") as HTMLButtonElement).click();
    expect(s.routes).toEqual(["#/phoenix"]);
    const c = s.root.cloneNode(true) as HTMLElement;
    c.querySelectorAll(".mono").forEach((e) => e.remove());
    expect(c.textContent).not.toMatch(HANGUL);
  });

  it("the Phantom finish screen shows step 2 of 2 above the single fingerprint button", async () => {
    const k = { authority: await sha("main"), publicKey: await sha("delegate") };
    const pending = {
      id: "p".repeat(43),
      method: "signTransaction",
      session_id: "s1",
      request_nonce: null,
      relayed: false,
      created_at: "2026-12-07T03:00:00.000Z",
      expires_at: "2026-12-07T03:10:00.000Z",
      purpose: { kind: "phoenix-order", approval: approvalFor(k), recent_blockhash: await sha("bh"), slot: "1", message_sha256: "x" },
    } as unknown as PhantomPendingRequest;
    const root = document.createElement("div");
    await renderPhantomReturn(root, () => {}, record, {} as PhoenixApi, null, null, { store: memStore(pending), unlock: async () => PRF.slice(), table: await fakeTable(), now: () => NOW, base: BASE, pollMs: 0 });
    const steps = root.querySelector("#order-steps")!;
    expect(steps.getAttribute("data-step")).toBe("2");
    expect(steps.textContent).toContain("2단계 중 2단계");
    expect(steps.compareDocumentPosition(root.querySelector("#phantom-finish")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(root.querySelector("#phantom-order-summary .order-headline")!.textContent).toBe("롱 SOL-PERP $75");
  });

  it("the Phantom finish screen's timer ticks like 12; once the order expires, finishing is off and discarding stays (review 1)", async () => {
    const k = { authority: await sha("main"), publicKey: await sha("delegate") };
    const clock = { t: NOW };
    const pending = {
      id: "r".repeat(43),
      method: "signTransaction",
      session_id: "s1",
      request_nonce: null,
      relayed: false,
      created_at: "2026-12-07T03:00:00.000Z",
      expires_at: "2026-12-07T03:10:00.000Z",
      // 주문 남은 시간 2초
      purpose: { kind: "phoenix-order", approval: approvalFor(k, { expires_at: "2026-12-07T03:00:02.000Z" }), recent_blockhash: await sha("bh"), slot: "1", message_sha256: "x" },
    } as unknown as PhantomPendingRequest;
    const root = document.createElement("div");
    document.body.append(root);
    try {
      await renderPhantomReturn(root, () => {}, record, {} as PhoenixApi, null, null, { store: memStore(pending), unlock: async () => PRF.slice(), table: await fakeTable(), now: () => clock.t, base: BASE, pollMs: 0 });
      const finish = root.querySelector<HTMLButtonElement>("#phantom-finish")!;
      expect(root.querySelector("#phantom-order-summary .time-chip")!.textContent).toBe("0:02 남음");
      expect(finish.disabled).toBe(false);
      clock.t = NOW + 3000;
      await waitFor(() => root.querySelector("#phantom-order-summary .time-chip")!.textContent === "만료됨");
      expect(finish.disabled).toBe(true);
      expect(root.querySelector<HTMLButtonElement>("#phantom-discard")!.disabled).toBe(false);
    } finally {
      root.remove();
    }
  });
});

/** 기다리는 요청 하나만 가진 메모리 저장소(버리기만 동작) */
function memStore(pending: PhantomPendingRequest | null): PhantomStore {
  let p = pending;
  return {
    sealKey: async () => {
      throw new Error("unused");
    },
    loadSession: async () => null,
    saveSession: async () => {},
    deleteSession: async () => {},
    loadPending: async () => p,
    savePending: async () => {},
    deletePending: async () => void (p = null),
    claimPending: async () => false,
    addCandidates: async () => p,
    dropCandidates: async () => {},
    expirePending: async () => ({ expired: false, refunded: null }),
    discardPending: async (id) => {
      const ok = !!p && p.id === id;
      if (ok) p = null;
      return { discarded: ok, refunded: null };
    },
    seenNonces: async () => [],
    addSeenNonce: async () => {},
  };
}

describe("I-3: an order while the venue is off (\"This order needs Phoenix\")", () => {
  it("shows the same order and timer, lists the real steps, and Enable starts the Phantom delegation that returns to this order", async () => {
    useLangForTest("en");
    const s = await setup({ link: false, phantom: true });
    const box = s.root.querySelector(`#phoenix-needs-${s.a.approval_id}`)!;
    expect(box.querySelector("#needs-title")!.textContent).toBe("This order needs Phoenix");
    expect(box.querySelector(".order-headline")!.textContent).toBe("Long SOL-PERP $75");
    expect(box.querySelector(".time-chip")!.textContent).toBe("2:59 left");
    // 실제 흐름 그대로: 켜기 확인(금고 생체 인증) → Phantom 위임 → Phantom 수수료 → Face ID 승인. 거래소마다 처음 한 번
    expect([...box.querySelectorAll("#needs-steps li")].map((l) => l.textContent)).toEqual([
      "Confirm enabling with Face ID in the vault",
      "Sign the delegation in Phantom",
      "Back on the order, sign the network fee in Phantom",
      "Approve the order once with Face ID",
    ]);
    expect(box.textContent).toContain("You only do this once per venue.");
    expect(s.root.querySelector("button.phantom-approve")).toBeNull();
    // 켜기 → 위임 내용 확인 → 생체 인증 후 Phantom으로
    (box.querySelector("#needs-enable") as HTMLButtonElement).click();
    const go = box.querySelector<HTMLButtonElement>("#needs-enable-go")!;
    expect(box.textContent).toContain(s.key.publicKey);
    go.click();
    await waitFor(() => s.nav.length === 1);
    expect(s.nav[0]).toMatch(/^https:\/\/phantom\.com\/ul\/v1\/signTransaction\?/);
    const pending = (await s.store.loadPending())!;
    expect(pending.purpose.kind).toBe("phoenix-delegate");
    // 돌아올 곳은 같은 주문
    expect(pending.return_to).toBe(`#/phoenix/${s.a.approval_id}`);
    expect(s.api.calls).toEqual(["delegatePrepare"]);
  });

  it("without Phantom: Connect Phantom also comes back to this order; without a key: send to Phoenix settings", async () => {
    const s = await setup({ link: false, phantom: false });
    (s.root.querySelector("#needs-connect") as HTMLButtonElement).click();
    await waitFor(() => s.nav.length === 1);
    expect((await s.store.loadPending())!.return_to).toBe(`#/phoenix/${s.a.approval_id}`);
    const n = await setup({ link: false, phantom: true, withKey: false });
    expect(n.root.querySelector("#needs-enable")).toBeNull();
    expect(n.root.textContent).toContain("이 금고에 Phoenix 위임 키가 없습니다.");
    (n.root.querySelector("#needs-setup") as HTMLButtonElement).click();
    expect(n.routes).toEqual(["#/phoenix"]);
  });

  it("the timer running out while on I-3 is handled like 12: Expired chip, buttons off, expiry notice", async () => {
    useLangForTest("en");
    const s = await setup({ link: false, phantom: true });
    const box = s.root.querySelector<HTMLElement>(`#phoenix-needs-${s.a.approval_id}`)!;
    const enable = box.querySelector<HTMLButtonElement>("#needs-enable")!;
    const notice = box.querySelector<HTMLElement>(".order-expired")!;
    expect(enable.disabled).toBe(false);
    expect(notice.hidden).toBe(true);
    expect(tickOrder(box, Date.parse(s.a.expires_at) + 1)).toBe(true);
    expect(box.querySelector(".time-chip")!.textContent).toBe("Expired");
    expect(enable.disabled).toBe(true);
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toContain("This request has expired");
  });

  it("PC with a wallet extension: the order screen offers to connect it; Enable checks the wallet, asks for the vault passkey, delegates and redraws the same order as 12 (review 3)", async () => {
    useLangForTest("en");
    const s = await setup({ link: false, phantom: false });
    const name = `Order test wallet ${Math.random()}`;
    await registerExtensionWallet(hex(MAIN_SECRET), name);
    await connectExtension(s.root, name);
    const box = s.root.querySelector<HTMLElement>(`#phoenix-needs-${s.a.approval_id}`)!;
    (box.querySelector("#needs-enable") as HTMLButtonElement).click();
    (box.querySelector("#needs-enable-go") as HTMLButtonElement).click();
    await waitFor(() => !!s.root.querySelector(`#phoenix-order-${s.a.approval_id}`));
    // 순서: 금고 패스키 확인 → 서버 위임 준비 → 지갑 서명 → 전송
    expect(s.api.calls).toEqual(["authorize", "delegatePrepare", "delegateSubmit"]);
    expect(s.root.querySelector(`#phoenix-needs-${s.a.approval_id}`)).toBeNull();
    expect(s.root.querySelector(`#phoenix-order-${s.a.approval_id} .order-headline`)!.textContent).toBe("Long SOL-PERP $75");
  });

  it("a wallet extension that is not the delegate key's main wallet: Enable stops before the passkey and the server", async () => {
    useLangForTest("en");
    const s = await setup({ link: false, phantom: false });
    const name = `Other wallet ${Math.random()}`;
    await registerExtensionWallet(crypto.getRandomValues(new Uint8Array(32)), name);
    await connectExtension(s.root, name);
    const box = s.root.querySelector<HTMLElement>(`#phoenix-needs-${s.a.approval_id}`)!;
    (box.querySelector("#needs-enable") as HTMLButtonElement).click();
    (box.querySelector("#needs-enable-go") as HTMLButtonElement).click();
    await waitFor(() => s.root.textContent!.includes(t("phx.err.walletMismatch")));
    expect(s.api.calls).toEqual([]);
    expect(s.root.querySelector(`#phoenix-needs-${s.a.approval_id}`)).not.toBeNull();
  });

  it("a phone without a wallet extension shows no wallet area on the order screen", async () => {
    const s = await setup({ link: true, phantom: true });
    expect(s.root.querySelector("#order-wallet")!.textContent).toBe("");
  });

  it("a reason enabling can't fix (wallet mismatch) is shown on I-3 and Enable is off (review 1)", async () => {
    useLangForTest("en");
    const s = await setup({ link: false, phantom: true, over: { authority: await sha("someone-else") } });
    const box = s.root.querySelector<HTMLElement>(`#phoenix-needs-${s.a.approval_id}`)!;
    expect(box.textContent).toContain("The request's main wallet is not the wallet that created this vault's delegate key.");
    expect(box.querySelector<HTMLButtonElement>("#needs-enable")!.disabled).toBe(true);
    expect(s.api.calls).toEqual([]);
  });

  it("the Phoenix settings screen (no focus) also shows an order as I-3 while the venue is off", async () => {
    useLangForTest("en");
    const s = await setup({ link: false, phantom: true, noFocus: true });
    expect(s.root.querySelector(`#phoenix-needs-${s.a.approval_id}`)).not.toBeNull();
    expect(s.root.querySelector(`#phoenix-order-${s.a.approval_id}`)).toBeNull();
    const on = await setup({ link: true, phantom: true, noFocus: true });
    expect(on.root.querySelector(`#phoenix-order-${on.a.approval_id}`)).not.toBeNull();
  });

  it("the timer running out while on 12 turns the approve button off and shows the notice", async () => {
    useLangForTest("en");
    const s = await setup({ link: true, phantom: true });
    const card = s.root.querySelector<HTMLElement>(`#phoenix-order-${s.a.approval_id}`)!;
    const btn = card.querySelector<HTMLButtonElement>("button.phantom-approve")!;
    expect(btn.disabled).toBe(false);
    expect(tickOrder(card, Date.parse(s.a.expires_at))).toBe(true);
    expect(btn.disabled).toBe(true);
    expect(card.querySelector(".time-chip")!.textContent).toBe("Expired");
    expect(card.querySelector<HTMLElement>(".order-expired")!.hidden).toBe(false);
  });

  it("coming back after the timer ran out during signing: the same order shows as expired on 12 and can't be signed", async () => {
    useLangForTest("en");
    // 위임은 끝났고(서버 기록 있음) 주문 시간이 지난 뒤 돌아옴
    const s = await setup({ link: true, phantom: true, expiresAt: "2026-12-07T02:59:59.000Z" });
    const card = s.root.querySelector(`#phoenix-order-${s.a.approval_id}`)!;
    expect(card.querySelector(".time-chip")!.textContent).toBe("Expired");
    expect(card.querySelector<HTMLButtonElement>("button.phantom-approve")!.disabled).toBe(true);
    expect(card.querySelector<HTMLElement>(".order-expired")!.hidden).toBe(false);
    expect(card.querySelector(".why-blocked")!.textContent).toContain("expired");
  });

  it("the Phantom return screen sends the user back to the same order; a malformed return route is ignored", async () => {
    const pendingWith = (return_to: string): PhantomPendingRequest =>
      ({
        id: "q".repeat(43),
        method: "signTransaction",
        session_id: "s1",
        request_nonce: null,
        relayed: false,
        created_at: "2026-12-07T03:00:00.000Z",
        expires_at: "2026-12-07T03:10:00.000Z",
        purpose: { kind: "phoenix-delegate", plan_kind: "delegate", flow_id: "pdl_1", authority: "a", trader_pda_index: 0, new_position_authority: "b", recent_blockhash: "c" },
        return_to,
      }) as PhantomPendingRequest;
    const back = async (return_to: string) => {
      const routes: string[] = [];
      const root = document.createElement("div");
      await renderPhantomReturn(root, (r) => routes.push(r), record, {} as PhoenixApi, null, null, { store: memStore(pendingWith(return_to)), unlock: async () => PRF.slice(), table: null, now: () => NOW, base: BASE, pollMs: 0 });
      (root.querySelector("#phantom-discard") as HTMLButtonElement).click();
      await waitFor(() => !!root.querySelector("#phantom-back"));
      const b = root.querySelector<HTMLButtonElement>("#phantom-back")!;
      b.click();
      return { label: b.textContent, route: routes[0] };
    };
    expect(await back("#/phoenix/apv_ord1")).toEqual({ label: "주문으로 돌아가기", route: "#/phoenix/apv_ord1" });
    for (const bad of ["#/settings", "https://evil.example/#/phoenix/apv_ord1", "#/phoenix/apv_ord1/x", "#/phoenix"]) {
      expect(orderReturnRoute(bad)).toBeNull();
      expect(await back(bad)).toEqual({ label: "Phoenix 화면으로", route: "#/phoenix" });
    }
  });
});

describe("completion screen: result and Solscan link (navigation only)", () => {
  it("shows the transaction signature and a Solscan link that opens outside the vault", () => {
    useLangForTest("en");
    const sig = base58Encode(new Uint8Array(64).fill(3));
    const v = orderDoneView({ status: "sent", tx_signature: sig }, { slot: "1", last: "151" });
    expect(v.querySelector("#order-done-title")!.textContent).toBe("Order sent");
    expect(v.querySelector("#order-done-sig")!.textContent).toBe(sig);
    const a = v.querySelector<HTMLAnchorElement>("#order-solscan")!;
    expect(a.getAttribute("href")).toBe(`https://solscan.io/tx/${sig}`);
    expect(a.target).toBe("_blank");
    expect(a.rel).toBe("noopener noreferrer");
  });

  it("no link for a signature that isn't base58 (server text); failures say so", () => {
    useLangForTest("en");
    for (const bad of ["javascript:alert(1)", "abc", `${"1".repeat(70)}/../x`, "0".repeat(88)]) expect(solscanTxUrl(bad)).toBeNull();
    const v = orderDoneView({ status: "sent", tx_signature: "javascript:alert(1)" });
    expect(v.querySelector("#order-solscan")).toBeNull();
    const f = orderDoneView({ status: "rejected_by_server", detail: "stale blockhash" });
    expect(f.querySelector("#order-done-title")!.textContent).toBe("Couldn't send: stale blockhash");
    expect(f.querySelector("#order-solscan")).toBeNull();
  });
});

describe("13 withdrawal: the connected wallet instead of the new-address warning", () => {
  const ADDR = "7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2";
  const withdraw = (address: string, net_type = "SOL"): ExchangeApprovalRequest => ({
    approval_id: "apv_wd1",
    exchange: "upbit",
    kind: "withdraw",
    created_at: "2026-12-07T03:00:00.000Z",
    expires_at: "2026-12-07T03:03:00.000Z",
    display: { first_time_address: true },
    params: { currency: "SOL", net_type, to_label: "My Phantom", amount: "0.5", address, transaction_type: "default" },
  });

  it("an address equal to the connected wallet shows \"Your connected wallet\" in the reference card only, not among the signed values", () => {
    useLangForTest("en");
    const timer = document.createElement("dd");
    const card = document.createElement("div");
    card.append(...(approvalParamsView(withdraw(ADDR), timer, "Upbit").filter(Boolean) as HTMLElement[]));
    // 서명 값 카드에는 params(주소록 라벨·전체 주소)만 있고 연결 지갑 표시는 없다(리뷰 1회차)
    expect(card.textContent).toContain("My Phantom");
    expect(card.textContent).toContain(ADDR);
    expect(card.textContent).not.toContain("Your connected wallet");
    const ref = approvalRefView(withdraw(ADDR), [ADDR]);
    expect(ref.querySelector("#withdraw-connected")!.textContent).toContain("Your connected wallet");
    expect(ref.textContent).not.toContain("first time sending to this address");
  });

  it("any other address (one character off, no wallet, not a Solana network) keeps the warning", () => {
    useLangForTest("en");
    const other = `${ADDR.slice(0, -1)}3`;
    for (const [req, wallets] of [[withdraw(other), [ADDR]], [withdraw(ADDR), []], [withdraw(ADDR.toLowerCase()), [ADDR]], [withdraw(ADDR, "TRX"), [ADDR]]] as const) {
      const ref = approvalRefView(req, wallets);
      expect(ref.querySelector("#withdraw-connected")).toBeNull();
      expect(ref.textContent).toContain("first time sending to this address");
    }
    expect(isConnectedWallet("", [""])).toBe(false);
    expect(isConnectedWallet(ADDR, [ADDR], "Solana")).toBe(true);
    expect(isConnectedWallet(ADDR, [ADDR], "ETH")).toBe(false);
  });

  it("the connected wallet is the vault's Phantom session address; nothing while connecting or after the session expired", async () => {
    const session = (state: "connected" | "connecting", address: string | null, expires_at = "2026-12-08T03:00:00.000Z") => ({
      loadSession: async () => ({ id: "s", state, dapp_public_key: "x", address, created_at: "2026-12-07T02:00:00.000Z", expires_at, sealed: { v: 2 as const, iv: "", ct: "" } }),
    });
    // 사용자가 위임 키를 만들 때 확인한 메인 지갑(key.authority)과 같을 때만(리뷰 2회차: connect 응답은 소유 증명이 아니다)
    const mine = async () => ({ authority: ADDR });
    expect(await connectedWalletAddresses(session("connected", ADDR), NOW, mine)).toEqual([ADDR]);
    expect(await connectedWalletAddresses(session("connected", ADDR), NOW, async () => ({ authority: `${ADDR.slice(0, -1)}3` }))).toEqual([]);
    expect(await connectedWalletAddresses(session("connected", ADDR), NOW, async () => null)).toEqual([]);
    expect(await connectedWalletAddresses(session("connected", ADDR), NOW, () => Promise.reject(new Error("db")))).toEqual([]);
    expect(await connectedWalletAddresses(session("connected", ADDR, "2026-12-07T02:59:59.000Z"), NOW, mine)).toEqual([]);
    expect(await connectedWalletAddresses(session("connecting", null), NOW, mine)).toEqual([]);
    expect(await connectedWalletAddresses({ loadSession: async () => null }, NOW, mine)).toEqual([]);
    expect(await connectedWalletAddresses({ loadSession: async () => Promise.reject(new Error("db")) }, NOW, mine)).toEqual([]);
  });

  it("MEXC withdrawals use netWork for the Solana check", () => {
    useLangForTest("en");
    const mexc = (netWork: string) => ({
      approval_id: "apv_wd2",
      exchange: "mexc",
      kind: "withdraw",
      created_at: "2026-12-07T03:00:00.000Z",
      expires_at: "2026-12-07T03:03:00.000Z",
      display: { first_time_address: true },
      params: { coin: "SOL", netWork, address: ADDR, amount: "0.5", to_label: "My Phantom", withdrawOrderId: "w1" },
    }) as unknown as ExchangeApprovalRequest;
    expect(approvalRefView(mexc("SOL"), [ADDR]).querySelector("#withdraw-connected")).not.toBeNull();
    expect(approvalRefView(mexc("BSC"), [ADDR]).querySelector("#withdraw-connected")).toBeNull();
  });

  it("G7 Phoenix withdrawal frame carries the always-Face-ID-and-wallet wording (no route yet)", () => {
    useLangForTest("en");
    const el = document.createElement("div");
    el.append(...phoenixWithdrawFrame({ amount: "48.2", to_label: "My Phantom", address: ADDR }, NOW, "2026-12-07T03:02:59.000Z", [ADDR]));
    expect(el.querySelector("#phoenix-withdraw-always")!.textContent).toBe("Always needs Face ID and your wallet signature. The AI can ask, but only you can approve.");
    expect(el.textContent).toContain("Real mode · Mainnet · Real funds");
    expect(el.querySelector("button")!.disabled).toBe(true);
    expect(el.querySelector("#withdraw-connected")).not.toBeNull();
    // 연결 지갑이 아닌 Solana 주소에는 "Your connected wallet"을 붙이지 않는다(리뷰 3회차)
    const other = document.createElement("div");
    other.append(...phoenixWithdrawFrame({ amount: "48.2", to_label: "Someone", address: ADDR }, NOW, "2026-12-07T03:02:59.000Z", []));
    expect(other.querySelector("#withdraw-connected")).toBeNull();
  });
});

describe("previews for the new screens", () => {
  it("draw in both languages; the sample Phoenix order passes the vault's own review", () => {
    for (const lang of ["en", "ko"] as const) {
      useLangForTest(lang);
      for (const slug of ["phoenix-order", "phoenix-order-back", "phoenix-needs-venue", "phoenix-done", "approve-withdraw-connected", "phoenix-withdraw"]) {
        const s = SCREENS.find((x) => x.slug === slug)!;
        // 미리보기 주소(#/preview/<slug>)로 열리는 이름이어야 한다
        expect(previewIndex(`#/preview/${slug}`)).toBe(SCREENS.indexOf(s));
        const el = document.createElement("div");
        el.append(...s.build(NOW));
        expect(el.textContent!.length).toBeGreaterThan(20);
        if (lang === "en") {
          const c = el.cloneNode(true) as HTMLElement;
          c.querySelectorAll(".mono").forEach((e) => e.remove());
          expect(c.textContent).not.toMatch(HANGUL);
        }
      }
    }
    useLangForTest("en");
    const el = document.createElement("div");
    el.append(...SCREENS.find((x) => x.slug === "phoenix-order")!.build(NOW));
    expect(el.querySelector(".why-blocked")).toBeNull();
    expect(el.querySelector(".order-headline")!.textContent).toBe("Long SOL-PERP $50");
  });
});
