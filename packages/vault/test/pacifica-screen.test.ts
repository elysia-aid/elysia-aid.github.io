import { describe, expect, it } from "vitest";
import { x25519 } from "@noble/curves/ed25519";
import {
  base58Decode,
  base58Encode,
  importPacificaSecret,
  pacificaManualClientOrderId,
  verifyPacificaAgentManage,
  verifyPacificaTradeSubmission,
  type PacificaApproval,
  type PacificaInfoResponse,
  type PacificaLink,
  type PacificaMainnetTable,
  type PacificaSendResponse,
} from "@elysia-aid/shared";
import { b64u } from "../src/b64.js";
import type { VaultRecord } from "../src/envelope.js";
import { useLangForTest } from "../src/i18n/index.js";
import type { PacificaApi } from "../src/pacifica/api.js";
import { newPacificaMainnetKey } from "../src/pacifica/trade-flow.js";
import { finishPhantomReturn, idbPhantomStore, orderReturnRoute, startPhantomAgentManage, startPhantomConnect, type PhantomDeps, type PhantomReturnDeps } from "../src/phoenix/phantom-flow.js";
import type { PhoenixApi } from "../src/phoenix/api.js";
import type { PhoenixKeyBinding } from "../src/phoenix/sealed-key.js";
import { base58DecodeLong, decryptPhantomPayload, encryptPhantomPayload, phantomSharedKey } from "../src/solana/phantom-crypto.js";
import { readPhantomRedirect } from "../src/solana/phantom-deeplink.js";
import type { StoredPacificaMainnetKey } from "../src/store.js";
import { renderPacifica } from "../src/ui/pacifica.js";
import { collectPending, pacificaPendingSource } from "../src/ui/pending.js";
import { renderPhantomReturn } from "../src/ui/phantom-return.js";

/**
 * #152 할 일 6: Pacifica 금고 화면(Phoenix 화면을 본뜸), Phantom signMessage로 agent 키 등록, 홈 승인함.
 * Phantom 앱·서버는 가짜다(메인넷을 부르지 않는다). 메인 지갑은 RFC 8032 7.1 공개 시험 벡터 키(비밀값 아님).
 * 서버 흉내는 서버와 같은 shared 검증 함수(verifyPacificaAgentManage, verifyPacificaTradeSubmission)로 받은 본문을 확인한다.
 */
const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
const MAIN_SECRET = "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb";
const NOW = Date.parse("2026-12-08T03:00:00Z");
const PRF = new Uint8Array(32).fill(5);
const BINDING: PhoenixKeyBinding = { user_id: "usr_pac", credential_id: "cred_pac_CCCC", prf_salt: b64u(new Uint8Array(32).fill(3)) };
const RECORD = { ...BINDING, meta: { rp_id: "localhost" } } as unknown as VaultRecord;
const BASE = "https://vault.example/app/";
const TABLE: PacificaMainnetTable = { markets: [{ symbol: "BTC", tick_size: "1", lot_size: "0.00001", max_amount: "0.001", max_price_usdc: "150000" }], source: "test fixture" };
const dbName = () => `aid-vault-pacifica-screen-${Math.random()}`;
const flush = () => new Promise((r) => setTimeout(r, 0));
async function until(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** 가짜 Phantom: connect와 signMessage(문서 규약: payload{message base58, session, display} → data{signature base58}) */
async function fakePhantom() {
  const wallet = await importPacificaSecret(hex(MAIN_SECRET));
  const phSecret = crypto.getRandomValues(new Uint8Array(32));
  const session = base58Encode(crypto.getRandomValues(new Uint8Array(64)));
  let shared: Uint8Array | null = null;
  const respond = (redirect: string, q: Record<string, string>) => {
    const u = new URL(redirect);
    for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
    return u.toString();
  };
  return {
    address: wallet.publicKey,
    connect(url: string): string {
      const u = new URL(url);
      shared = phantomSharedKey(base58Decode(u.searchParams.get("dapp_encryption_public_key")!), phSecret);
      const { nonce, payload } = encryptPhantomPayload({ public_key: wallet.publicKey, session }, shared);
      return respond(u.searchParams.get("redirect_link")!, { phantom_encryption_public_key: base58Encode(x25519.getPublicKey(phSecret)), nonce, data: payload });
    },
    /** tamper: other = 다른 메시지에 서명, reject = 사용자 거절 */
    async signMessage(url: string, tamper?: "other" | "reject"): Promise<{ url: string; text: string }> {
      const u = new URL(url);
      expect(u.origin + u.pathname).toBe("https://phantom.com/ul/v1/signMessage");
      const body = decryptPhantomPayload(u.searchParams.get("payload")!, u.searchParams.get("nonce")!, shared!) as { message: string; session: string; display: string };
      expect(body.session).toBe(session);
      expect(body.display).toBe("utf8");
      const bytes = base58DecodeLong(body.message);
      const text = new TextDecoder().decode(bytes);
      const redirect = u.searchParams.get("redirect_link")!;
      if (tamper === "reject") return { url: respond(redirect, { errorCode: "4001", errorMessage: "User rejected the request." }), text };
      const signed = tamper === "other" ? new TextEncoder().encode(text.replace("bind_agent_wallet", "withdraw")) : bytes;
      const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, wallet.privateKey, new Uint8Array(signed)));
      const { nonce, payload } = encryptPhantomPayload({ signature: base58Encode(sig) }, shared!);
      return { url: respond(redirect, { nonce, data: payload }), text };
    },
  };
}

const returned = (url: string) => readPhantomRedirect(new URL(url).search)!;

/** 가짜 Pacifica 서버 */
function fakeApi(o: { enabled?: boolean; reasons?: string[]; link?: PacificaLink | null; now: () => number; pending?: PacificaApproval[] }) {
  const agentCalls: Record<string, unknown>[] = [];
  const submitted: { id: string; ok: boolean }[] = [];
  const rejected: string[] = [];
  const state = { link: o.link ?? null };
  const approvals = o.pending ?? [];
  const api: PacificaApi = {
    info: async (): Promise<PacificaInfoResponse> => ({ enabled: o.enabled ?? true, mode: "test", reasons: o.reasons ?? [], link: state.link, max_order_usdc: "100", max_daily_usdc: "300", used_today_usdc: "0" }),
    agent: async (req) => {
      agentCalls.push(req as unknown as Record<string, unknown>);
      const v = await verifyPacificaAgentManage(req, o.now());
      return { delivery: v.ok ? "accepted" : "not_sent", status: v.ok ? 200 : null, link: null };
    },
    agentCheck: async () => ({ delivery: "refused", status: 422, link: null }),
    pending: async () => approvals,
    account: async () => ({ balance_usdc: null, equity_usdc: null, positions: [], fetched_at: new Date(o.now()).toISOString() }),
    submit: async (id, body): Promise<PacificaSendResponse> => {
      const v = await verifyPacificaTradeSubmission(body, approvals.find((a) => a.approval_id === id), TABLE, o.now());
      submitted.push({ id, ok: v.ok });
      return v.ok ? { status: "sent", order_id: "777" } : { status: "rejected_by_server", detail: v.reason };
    },
    reject: async (id) => void rejected.push(id),
  };
  return { api, agentCalls, submitted, rejected, state };
}

function orderApproval(id: string, key: StoredPacificaMainnetKey, expiresIn = 300_000): PacificaApproval {
  return {
    approval_id: id,
    exchange: "pacifica",
    network: "mainnet",
    // 만료된 요청도 만든 시각이 만료보다 앞이어야 모양 검사를 통과한다
    created_at: new Date(Math.min(NOW, NOW + expiresIn - 60_000)).toISOString(),
    expires_at: new Date(NOW + expiresIn).toISOString(),
    account: key.account,
    agent_wallet: key.publicKey,
    kind: "order",
    params: { symbol: "BTC", side: "buy", amount: "0.0005", price: "90000", tif: "IOC", reduce_only: false, client_order_id: pacificaManualClientOrderId(id) },
  };
}

const boundLink = (key: StoredPacificaMainnetKey, agent_bound: "other_refused" | "permission_refused" | "auth_refused" | "accepted" | null = "other_refused"): PacificaLink => ({
  account: key.account,
  agent_wallet: key.publicKey,
  bound_at: new Date(NOW - 60_000).toISOString(),
  probe: agent_bound ? { checked_at: new Date(NOW - 30_000).toISOString(), agent_bound, verdict: "blocked", reasons: [] } : null,
});

/** 연결까지 마친 금고(Phantom 세션) + 그 지갑의 Pacifica agent 키 */
async function connected() {
  const name = dbName();
  const clock = { t: NOW };
  const ph = await fakePhantom();
  const d: PhantomDeps = { store: idbPhantomStore(name), binding: BINDING, base: BASE, relay: null, now: () => clock.t };
  const back = returned(ph.connect(await startPhantomConnect(d)));
  const unusedPhoenix = {} as PhoenixApi;
  const ret = (over: Partial<PhantomReturnDeps> = {}): PhantomReturnDeps => ({ ...d, unlock: async () => PRF.slice(), api: unusedPhoenix, key: null, table: null, ledger: async () => [], ...over });
  expect(await finishPhantomReturn(back.requestId, back.params, ret())).toEqual({ kind: "connected", address: ph.address });
  const key = await newPacificaMainnetKey(ph.address, PRF, BINDING, new Date(NOW));
  return { name, clock, ph, d, key, ret };
}

describe("Phantom signMessage registers the Pacifica agent key (#152)", () => {
  it("vault builds bind_agent_wallet, Phantom signs it, the vault re-verifies and the (fake) server accepts", async () => {
    const c = await connected();
    const f = fakeApi({ now: () => c.clock.t });
    let unlocks = 0;
    const url = await startPhantomAgentManage("bind", c.key, { ...c.d, returnTo: "#/pacifica/apv_p1" }, async () => (unlocks++, PRF.slice()));
    // 지갑에 묻기 전에 생체 인증 1회(봉투가 이 패스키로 풀리는지 확인)
    expect(unlocks).toBe(1);
    const pending = await c.d.store.loadPending();
    expect(pending?.method).toBe("signMessage");
    expect(pending?.purpose).toMatchObject({ kind: "pacifica-agent", agent_kind: "bind", account: c.key.account, agent_wallet: c.key.publicKey, timestamp: NOW });
    expect(orderReturnRoute(pending?.return_to)).toBe("#/pacifica/apv_p1");
    const signed = await c.ph.signMessage(url);
    // Phantom이 보는 글자는 금고가 만든 등록 메시지다(agent 키·유효 시간 30초)
    expect(signed.text).toContain('"type":"bind_agent_wallet"');
    expect(signed.text).toContain(c.key.publicKey);
    c.clock.t = NOW + 10_000;
    const back = returned(signed.url);
    const r = await finishPhantomReturn(back.requestId, back.params, c.ret({ pacifica: { api: f.api, key: c.key } }));
    expect(r).toMatchObject({ kind: "pacifica-agent", agent_kind: "bind", response: { delivery: "accepted" } });
    expect(f.agentCalls).toHaveLength(1);
    expect(f.agentCalls[0]).toMatchObject({ kind: "bind", account: c.key.account, agent_wallet: c.key.publicKey, timestamp: NOW });
    // 1회용: 요청은 가져가졌다
    expect(await c.d.store.loadPending()).toBeNull();
  });

  it("a signature over a different message is dropped (nothing sent, the request stays); a Phantom rejection is reported", async () => {
    const c = await connected();
    const f = fakeApi({ now: () => c.clock.t });
    const url = await startPhantomAgentManage("bind", c.key, c.d, async () => PRF.slice());
    const bad = returned((await c.ph.signMessage(url, "other")).url);
    await expect(finishPhantomReturn(bad.requestId, bad.params, c.ret({ pacifica: { api: f.api, key: c.key } }))).rejects.toThrow();
    expect(f.agentCalls).toHaveLength(0);
    expect(await c.d.store.loadPending()).not.toBeNull();
    const rej = returned((await c.ph.signMessage(url, "reject")).url);
    await expect(finishPhantomReturn(rej.requestId, rej.params, c.ret({ pacifica: { api: f.api, key: c.key } }))).rejects.toThrow(/4001|declined|거절/i);
    expect(f.agentCalls).toHaveLength(0);
  });

  it("after the 30-second validity the vault does not send and drops the request", async () => {
    const c = await connected();
    const f = fakeApi({ now: () => c.clock.t });
    const url = await startPhantomAgentManage("revoke", c.key, c.d, async () => PRF.slice());
    const back = returned((await c.ph.signMessage(url)).url);
    // 경계 바로 뒤(30초 + 1ms)부터 보내지 않는다
    c.clock.t = NOW + 30_001;
    useLangForTest("en");
    await expect(finishPhantomReturn(back.requestId, back.params, c.ret({ pacifica: { api: f.api, key: c.key } }))).rejects.toThrow(/30-second/);
    expect(f.agentCalls).toHaveLength(0);
    expect(await c.d.store.loadPending()).toBeNull();
  });

  it("refuses at start when Phantom is a different wallet, and when the biometric check fails (no request is made)", async () => {
    const c = await connected();
    const other = await newPacificaMainnetKey(c.key.publicKey, PRF, BINDING, new Date(NOW));
    await expect(startPhantomAgentManage("bind", other, c.d, async () => PRF.slice())).rejects.toThrow();
    await expect(startPhantomAgentManage("bind", c.key, c.d, async () => Promise.reject(new Error("cancelled")))).rejects.toThrow("cancelled");
    expect(await c.d.store.loadPending()).toBeNull();
  });

  it("refuses to finish when the stored request does not match this vault's key", async () => {
    const c = await connected();
    const f = fakeApi({ now: () => c.clock.t });
    const url = await startPhantomAgentManage("bind", c.key, c.d, async () => PRF.slice());
    const back = returned((await c.ph.signMessage(url)).url);
    const replaced = await newPacificaMainnetKey(c.key.account, PRF, BINDING, new Date(NOW));
    await expect(finishPhantomReturn(back.requestId, back.params, c.ret({ pacifica: { api: f.api, key: replaced } }))).rejects.toThrow();
    // Pacifica 의존성 없이(다른 화면에서) 마무리하려 해도 보내지 않는다
    await expect(finishPhantomReturn(back.requestId, back.params, c.ret())).rejects.toThrow();
    expect(f.agentCalls).toHaveLength(0);
  });

  it("the Phantom return screen shows step 2 and goes back to the Pacifica screen", async () => {
    useLangForTest("en");
    const c = await connected();
    const f = fakeApi({ now: () => c.clock.t });
    const url = await startPhantomAgentManage("bind", c.key, c.d, async () => PRF.slice());
    const back = returned((await c.ph.signMessage(url)).url);
    const root = document.createElement("div");
    document.body.append(root);
    const went: string[] = [];
    await renderPhantomReturn(root, (r) => went.push(r), RECORD, {} as PhoenixApi, null, back, { store: c.d.store, now: () => c.clock.t, base: BASE, pollMs: 0, pacifica: f.api, loadPacificaKey: async () => c.key });
    expect(root.querySelector("#pacifica-steps")!.getAttribute("data-step")).toBe("2");
    expect(root.textContent).toContain("Pacifica agent key registration signature");
    // Pacifica 등록 응답 화면에는 Phoenix 문구가 나오지 않는다(사용자 피드백 2026-12-09)
    expect(root.textContent).not.toContain("Phoenix");
    root.querySelector<HTMLButtonElement>("#phantom-finish")!.click();
    await until(() => !!root.querySelector("#pacifica-agent-result"));
    expect(root.querySelector("#pacifica-agent-result")!.getAttribute("data-delivery")).toBe("accepted");
    expect(root.textContent).not.toContain("Phoenix");
    expect(root.querySelector("#phantom-back")!.textContent).toBe("To Pacifica screen");
    root.querySelector<HTMLButtonElement>("#phantom-back")!.click();
    expect(went).toEqual(["#/pacifica"]);
    root.remove();
  });
});

describe("Pacifica screen #/pacifica (#152)", () => {
  const screen = async (api: PacificaApi, key: StoredPacificaMainnetKey | null, o: { focus?: string; now?: () => number; unlock?: () => Promise<BufferSource>; store?: PhantomDeps["store"] } = {}) => {
    const root = document.createElement("div");
    document.body.append(root);
    const went: string[] = [];
    await renderPacifica(root, (r) => went.push(r), RECORD, api, {
      table: TABLE,
      now: o.now ?? (() => NOW),
      unlock: o.unlock ?? (async () => PRF.slice()),
      authorize: async () => {},
      loadKey: async () => key,
      phantom: { relay: null, store: o.store ?? idbPhantomStore(dbName()), navigate: () => {}, base: BASE },
      ...(o.focus ? { focus: o.focus } : {}),
    });
    return { root, went };
  };

  it("closed server: shows the server's reasons; register is off but revoke stays available (#160 decision)", async () => {
    useLangForTest("en");
    const key = await newPacificaMainnetKey((await fakePhantom()).address, PRF, BINDING, new Date(NOW));
    const f = fakeApi({ enabled: false, reasons: ["PACIFICA_LIVE is not set"], now: () => NOW });
    const { root } = await screen(f.api, key);
    expect(root.querySelector("#pacifica-status")!.getAttribute("data-enabled")).toBe("false");
    expect(root.querySelector("#pacifica-reasons")!.textContent).toBe("PACIFICA_LIVE is not set");
    expect(root.querySelector(".real-badge")).not.toBeNull();
    // 지갑 서명 수단이 없으면 둘 다 막히지만, 해지는 서버가 닫혀서 막히는 것이 아니다
    expect(root.querySelector<HTMLButtonElement>("#pacifica-bind")!.disabled).toBe(true);
    expect(root.querySelector("#pacifica-orders-closed")).not.toBeNull();
    expect(root.textContent).toContain("You can revoke even while Pacifica is closed.");
    root.remove();
  });

  it("closed server with a connected Phantom (a way to sign): register is disabled, revoke is enabled (#160 decision)", async () => {
    useLangForTest("en");
    const c = await connected();
    const f = fakeApi({ enabled: false, reasons: ["PACIFICA_LIVE is not set"], link: boundLink(c.key), now: () => NOW });
    const { root } = await screen(f.api, c.key, { store: c.d.store });
    expect(root.querySelector<HTMLButtonElement>("#pacifica-bind")!.disabled).toBe(true);
    expect(root.querySelector<HTMLButtonElement>("#pacifica-revoke")!.disabled).toBe(false);
    root.remove();
  });

  it("registered key cannot be deleted before revoking; registration check state is shown", async () => {
    useLangForTest("en");
    const key = await newPacificaMainnetKey((await fakePhantom()).address, PRF, BINDING, new Date(NOW));
    const f = fakeApi({ link: boundLink(key, null), now: () => NOW });
    const { root } = await screen(f.api, key);
    expect(root.querySelector<HTMLButtonElement>("#pacifica-key-delete")!.disabled).toBe(true);
    expect(root.querySelector("#pacifica-key-revoke-first")).not.toBeNull();
    expect(root.querySelector("#pacifica-probe")!.getAttribute("data-bound")).toBe("unchecked");
    expect(root.querySelector<HTMLButtonElement>("#pacifica-check")!.disabled).toBe(false);
    root.remove();
  });

  it("server status unreadable: the key cannot be deleted (registration unknown) (review round 2)", async () => {
    useLangForTest("en");
    const key = await newPacificaMainnetKey((await fakePhantom()).address, PRF, BINDING, new Date(NOW));
    const f = fakeApi({ now: () => NOW });
    f.api.info = async () => Promise.reject(new Error("offline"));
    const { root } = await screen(f.api, key);
    expect(root.querySelector<HTMLButtonElement>("#pacifica-key-delete")!.disabled).toBe(true);
    expect(root.querySelector("#pacifica-key-unknown")).not.toBeNull();
    root.remove();
  });

  it("order before the venue is on (registered, not checked) → I-3 with a registration-check action; reject works", async () => {
    useLangForTest("en");
    const key = await newPacificaMainnetKey((await fakePhantom()).address, PRF, BINDING, new Date(NOW));
    const a = orderApproval("apv_i3", key);
    const f = fakeApi({ link: boundLink(key, null), now: () => NOW, pending: [a] });
    const { root } = await screen(f.api, key, { focus: "apv_i3" });
    expect(root.querySelector("#pacifica-needs-apv_i3")).not.toBeNull();
    expect(root.querySelector("#needs-check")).not.toBeNull();
    expect(root.querySelector(".order-approve")).toBeNull();
    // 금고가 params에서 만든 값: 실제 모드, 수량
    expect(root.querySelector(".real-badge")).not.toBeNull();
    expect(root.querySelector(".order-headline")!.textContent).toBe("Long BTC-PERP 0.0005 BTC");
    root.querySelector<HTMLButtonElement>("#pacifica-reject-apv_i3")!.click();
    await until(() => f.rejected.length === 1);
    expect(f.rejected).toEqual(["apv_i3"]);
    root.remove();
  });

  it("registration check result decides I-3 or 12: auth_refused and an unexpected accepted stay off; permission_refused is on", async () => {
    const key = await newPacificaMainnetKey((await fakePhantom()).address, PRF, BINDING, new Date(NOW));
    for (const [bound, needs] of [["auth_refused", true], ["accepted", true], ["permission_refused", false], ["other_refused", false]] as const) {
      const id = `apv_${bound.replace("_", "")}`;
      const f = fakeApi({ link: boundLink(key, bound), now: () => NOW, pending: [orderApproval(id, key)] });
      const { root } = await screen(f.api, key, { focus: id });
      expect(!!root.querySelector(`#pacifica-needs-${id}`), bound).toBe(needs);
      expect(!!root.querySelector(`#pacifica-order-${id}`), bound).toBe(!needs);
      root.remove();
    }
  });

  it("on the order screen (I-3), the registration check result is shown there, not lost (review round 1)", async () => {
    useLangForTest("en");
    const key = await newPacificaMainnetKey((await fakePhantom()).address, PRF, BINDING, new Date(NOW));
    const f = fakeApi({ link: boundLink(key, null), now: () => NOW, pending: [orderApproval("apv_fc", key)] });
    const { root } = await screen(f.api, key, { focus: "apv_fc" });
    root.querySelector<HTMLButtonElement>("#needs-check")!.click();
    await until(() => !!root.querySelector("#pacifica-focus-result #pacifica-check-result"));
    expect(root.querySelector("#pacifica-check-result")!.textContent).toContain("refused");
    root.remove();
  });

  it("venue on: 12 approval card, one biometric check, the (fake) server re-verifies, done shows the order number", async () => {
    useLangForTest("en");
    const key = await newPacificaMainnetKey((await fakePhantom()).address, PRF, BINDING, new Date(NOW));
    const id = `apv_ok${Math.random().toString(36).slice(2, 8)}`;
    const f = fakeApi({ link: boundLink(key), now: () => NOW, pending: [orderApproval(id, key)] });
    let unlocks = 0;
    const { root } = await screen(f.api, key, { focus: id, unlock: async () => (unlocks++, PRF.slice()) });
    const card = root.querySelector(`#pacifica-order-${id}`)!;
    expect(card).not.toBeNull();
    expect(card.querySelector(".order-signers")!.textContent).toContain(key.publicKey);
    const approve = root.querySelector<HTMLButtonElement>(`#pacifica-approve-${id}`)!;
    expect(approve.disabled).toBe(false);
    approve.click();
    await until(() => !!root.querySelector("#order-done"));
    expect(unlocks).toBe(1);
    expect(f.submitted).toEqual([{ id, ok: true }]);
    expect(root.querySelector("#order-done")!.getAttribute("data-status")).toBe("sent");
    expect(root.querySelector("#order-done-id")!.textContent).toBe("777");
    expect(approve.disabled).toBe(true);
    root.remove();
  });

  it("an expired order cannot be approved", async () => {
    useLangForTest("en");
    const key = await newPacificaMainnetKey((await fakePhantom()).address, PRF, BINDING, new Date(NOW));
    const f = fakeApi({ link: boundLink(key), now: () => NOW, pending: [orderApproval("apv_exp", key, -1000)] });
    const { root } = await screen(f.api, key, { focus: "apv_exp" });
    expect(root.querySelector<HTMLButtonElement>("#pacifica-approve-apv_exp")!.disabled).toBe(true);
    await flush();
    expect(f.submitted).toHaveLength(0);
    root.remove();
  });
});

describe("home inbox includes Pacifica requests (#152)", () => {
  it("Pacifica orders route to #/pacifica/<id>; a closed server gives an empty list (not a failure)", async () => {
    useLangForTest("en");
    const key = { account: "4Nd1mYwJ8sZ1mQzM6r5m6q8u9VbXyZ1a2b3c4d5e6f7g", publicKey: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" } as StoredPacificaMainnetKey;
    const a = orderApproval("apv_in1", key);
    const open = await collectPending({ approvals: async () => [], limits: async () => [], phoenix: async () => [], pacifica: pacificaPendingSource(async () => ({ enabled: true }), async () => [a]) });
    expect(open.items).toEqual([{ kind: "pacifica", route: "#/pacifica/apv_in1", label: "Pacifica BTC-PERP Buy 0.0005 (mainnet)", expires_at: a.expires_at }]);
    const closed = await collectPending({ approvals: async () => [], limits: async () => [], phoenix: async () => [], pacifica: pacificaPendingSource(async () => ({ enabled: false }), async () => Promise.reject(new Error("404"))) });
    expect(closed.failedSources).toEqual([]);
    const down = await collectPending({ approvals: async () => [], limits: async () => [], phoenix: async () => [], pacifica: async () => Promise.reject(new Error("down")) });
    expect(down.failedSources).toEqual(["pacifica"]);
    expect(down.failed).toBe(false);
    const all = await collectPending({ approvals: async () => Promise.reject(new Error("x")), limits: async () => Promise.reject(new Error("x")), phoenix: async () => Promise.reject(new Error("x")), pacifica: async () => Promise.reject(new Error("x")) });
    expect(all.failed).toBe(true);
  });

  it("order return route accepts only the Phoenix and Pacifica order shapes", () => {
    expect(orderReturnRoute("#/pacifica/apv_abc")).toBe("#/pacifica/apv_abc");
    expect(orderReturnRoute("#/phoenix/apv_abc")).toBe("#/phoenix/apv_abc");
    expect(orderReturnRoute("#/pacifica/../x")).toBeNull();
    expect(orderReturnRoute("https://evil.example/#/pacifica/apv_abc")).toBeNull();
  });
});
