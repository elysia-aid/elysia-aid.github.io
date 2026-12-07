import { describe, expect, it } from "vitest";
import { x25519 } from "@noble/curves/ed25519";
import { xsalsa20poly1305 } from "@noble/ciphers/salsa.js";
import {
  LIGHTHOUSE_PROGRAM_ID,
  PHOENIX_DISCRIMINATORS,
  base58Decode,
  base58Encode,
  base64ToBytes,
  bytesToBase64,
  compileLegacyMessage,
  decompileLegacyMessage,
  importPacificaSecret,
  parseTransaction,
  phoenixClientOrderId,
  pubkeyBytes,
  serializeTransaction,
  verifyPhoenixOrderSubmission,
  verifySolanaSignature,
  type PhantomRedirectParams,
  type PhoenixMainnetTable,
  type PhoenixOrderApproval,
  type PhoenixSendResponse,
} from "@elysia-aid/shared";
import { base58DecodeLong, decryptPhantomPayload, encryptPhantomPayload, newDappKeyPair, phantomSharedKey } from "../src/solana/phantom-crypto.js";
import { PHANTOM_ANDROID_PACKAGE, PHANTOM_REQUEST_PARAM, checkResponseNonce, phantomLaunchUrl, readPhantomRedirect } from "../src/solana/phantom-deeplink.js";
import { PHANTOM_SESSION_TTL_MS, newPhantomSealKey, openPhantomSession } from "../src/solana/phantom-session.js";
import { PhantomRelayError, type PhantomRelayApi } from "../src/solana/phantom-relay-api.js";
import {
  checkPhantomArrival,
  disconnectPhantom,
  discardPhantomRequest,
  finishPhantomReturn,
  idbPhantomStore,
  phantomStatus,
  startPhantomConnect,
  startPhantomDelegate,
  startPhantomOrder,
  PHANTOM_PENDING_TTL_MS,
  sweepPhantomPending,
  takeRelayedResponse,
  type PhantomDeps,
  type PhantomReturnDeps,
} from "../src/phoenix/phantom-flow.js";
import { newPhoenixDelegateKey } from "../src/phoenix/flow.js";
import type { PhoenixApi } from "../src/phoenix/api.js";
import type { PhoenixKeyBinding } from "../src/phoenix/sealed-key.js";
import { b64u } from "../src/b64.js";
import { addPhoenixLedgerEntry, loadPhoenixLedger, type StoredPhoenixDelegateKey } from "../src/store.js";
import { phantomPendingCard, phantomRedirectRoute, renderPhantomRelayDrop, renderPhantomReturn, shareDirectResponse } from "../src/ui/phantom-return.js";
import type { VaultRecord } from "../src/envelope.js";
import { PHANTOM_DATA_MAX_CHARS } from "@elysia-aid/shared";

/**
 * 이슈 #104: 폰 금고 ↔ Phantom 딥링크. Phantom 앱은 가짜다(이 파일의 fakePhantom: 문서 규약대로 URL을 읽고 응답 쿼리를 만든다).
 * 메인 지갑은 RFC 8032 7.1 공개 시험 벡터 키(비밀값 아님). 서버·체인은 가짜다(메인넷을 부르지 않는다).
 */
const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const MAIN_SECRET = "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb";
const NOW = Date.parse("2026-12-07T03:00:00Z");
const PRF = new Uint8Array(32).fill(7);
const OTHER_PRF = new Uint8Array(32).fill(9);
/** 이 금고의 패스키(생체 인증) 흉내 */
const passkey = async () => PRF.slice();
const BINDING: PhoenixKeyBinding = { user_id: "usr_test", credential_id: "cred_test_AAAA", prf_salt: b64u(new Uint8Array(32).fill(1)) };
const BASE = "https://vault.example/app/";
const dbName = () => `aid-vault-phantom-test-${Math.random()}`;

async function sha(s: string) {
  return base58Encode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
}

/**
 * 가짜 서버 중계(기기 하나). 서버처럼 새 등록이 이전 등록을 바꾸고, 맡긴 값은 큐에 쌓였다가 받으면 비워진다(요청은 남는다).
 * fail이면 등록이 실패한다(서버 오류·가득 참). deposit은 Safari(또는 선점하려는 쪽)가 맡기는 것
 */
function fakeRelay() {
  const reg = new Map<string, PhantomRedirectParams[]>();
  const relay: PhantomRelayApi & { reg: typeof reg; fail: boolean; deposit(id: string, p: PhantomRedirectParams): void } = {
    reg,
    fail: false,
    async register(id) {
      if (relay.fail) throw new Error("중계가 가득 찼습니다.");
      if (reg.has(id)) throw new Error("dup");
      reg.clear();
      reg.set(id, []);
    },
    deposit(id, p) {
      const q = reg.get(id);
      if (!q) throw new Error("404");
      q.push(p);
    },
    async take(id) {
      const q = reg.get(id);
      if (!q) throw new Error("404");
      if (!q.length) return { status: "waiting" };
      const out = q.splice(0);
      return { status: "ready", params: out };
    },
  };
  return relay;
}

/**
 * 가짜 Phantom 앱. connect는 새 X25519 키로 공유 키를 만들고 {public_key, session}을 암호화해 돌려보낸다.
 * signTransaction은 payload를 풀어 세션을 확인하고, 지갑 키로 서명해 {transaction}을 돌려보낸다. tamper로 나쁜 지갑을 흉내 낸다.
 */
async function fakePhantom() {
  const wallet = await importPacificaSecret(hex(MAIN_SECRET));
  const phSecret = crypto.getRandomValues(new Uint8Array(32));
  const phPub = x25519.getPublicKey(phSecret);
  const session = base58Encode(crypto.getRandomValues(new Uint8Array(120)));
  let shared: Uint8Array | null = null;
  const respond = (redirect: string, q: Record<string, string>) => {
    const u = new URL(redirect);
    for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
    return u.toString();
  };
  const signWith = async (msg: Uint8Array) => new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, wallet.privateKey, new Uint8Array(msg)));
  return {
    address: wallet.publicKey,
    session,
    connect(url: string): string {
      const u = new URL(url);
      expect(u.origin + u.pathname).toBe("https://phantom.com/ul/v1/connect");
      expect(u.searchParams.get("cluster")).toBe("mainnet-beta");
      expect(u.searchParams.get("app_url")).toBe("https://vault.example");
      const dappPub = base58Decode(u.searchParams.get("dapp_encryption_public_key")!);
      shared = phantomSharedKey(dappPub, phSecret);
      const { nonce, payload } = encryptPhantomPayload({ public_key: wallet.publicKey, session }, shared);
      return respond(u.searchParams.get("redirect_link")!, { phantom_encryption_public_key: base58Encode(phPub), nonce, data: payload });
    },
    async signTransaction(url: string, tamper?: "add-instruction" | "fee-payer" | "signature" | "wrong-key" | "reject" | "lighthouse" | "lighthouse-new-writable"): Promise<string> {
      const u = new URL(url);
      expect(u.origin + u.pathname).toBe("https://phantom.com/ul/v1/signTransaction");
      const body = decryptPhantomPayload(u.searchParams.get("payload")!, u.searchParams.get("nonce")!, shared!) as { transaction: string; session: string };
      expect(body.session).toBe(session);
      const redirect = u.searchParams.get("redirect_link")!;
      if (tamper === "reject") return respond(redirect, { errorCode: "4001", errorMessage: "User rejected the request." });
      const t = parseTransaction(base58DecodeLong(body.transaction));
      // 지갑에는 서명 칸이 빈 트랜잭션만 온다(금고 위임 키 서명이 넘어오지 않음)
      expect(t.signatures.every((s) => s.every((b) => b === 0))).toBe(true);
      let msg = t.message;
      let sigs = t.signatures;
      if (tamper === "add-instruction") {
        // 지갑이 우선 수수료 명령을 끼워 넣음(수수료 지불자는 그대로)
        const ixs = t.parsed.instructions.map((ix) => ({ programId: ix.programId, accounts: ix.accounts.map((i) => ({ pubkey: t.parsed.accountKeys[i]!, isSigner: i < t.parsed.numSigners, isWritable: true })), data: ix.data }));
        msg = compileLegacyMessage(wallet.publicKey, [{ programId: "ComputeBudget111111111111111111111111111111", accounts: [], data: Uint8Array.of(3, 1, 0, 0, 0, 0, 0, 0, 0) }, ...ixs], t.parsed.recentBlockhash);
        sigs = Array.from({ length: msg[0]! }, () => new Uint8Array(64));
      } else if (tamper === "fee-payer") {
        // 수수료 지불자를 다른 계정으로 바꾸고(지갑은 여전히 서명자)
        const other = await sha("someone-else");
        const ixs = t.parsed.instructions.map((ix) => ({ programId: ix.programId, accounts: ix.accounts.map((i) => ({ pubkey: t.parsed.accountKeys[i]!, isSigner: i < t.parsed.numSigners, isWritable: true })), data: ix.data }));
        msg = compileLegacyMessage(other, ixs, t.parsed.recentBlockhash);
        sigs = Array.from({ length: msg[0]! }, () => new Uint8Array(64));
      } else if (tamper === "lighthouse" || tamper === "lighthouse-new-writable") {
        // 실제 Phantom처럼 Lighthouse 명령을 덧붙여 서명(#117). new-writable은 쓰기 가능한 새 계정을 참조(규칙 밖)
        const d = decompileLegacyMessage(msg);
        const extra =
          tamper === "lighthouse"
            ? [
                { programId: LIGHTHOUSE_PROGRAM_ID, accounts: [{ pubkey: d.feePayer, isSigner: false, isWritable: false }], data: Uint8Array.of(5, 0, 1, 2) },
                { programId: LIGHTHOUSE_PROGRAM_ID, accounts: [], data: Uint8Array.of(15, 0, 1) },
              ]
            : [{ programId: LIGHTHOUSE_PROGRAM_ID, accounts: [{ pubkey: "SysvarC1ock11111111111111111111111111111111", isSigner: false, isWritable: true }], data: Uint8Array.of(5, 0, 1, 2) }];
        msg = compileLegacyMessage(d.feePayer, [...d.instructions, ...extra], d.recentBlockhash);
        sigs = Array.from({ length: msg[0]! }, () => new Uint8Array(64));
      }
      const parsedKeys = parseTransaction(serializeTransaction(sigs, msg)).parsed.accountKeys;
      const sig = await signWith(msg);
      if (tamper === "signature") sig[0]! ^= 1;
      const out = sigs.map((s, i) => (parsedKeys[i] === wallet.publicKey ? sig : s));
      const key = tamper === "wrong-key" ? crypto.getRandomValues(new Uint8Array(32)) : shared!;
      const { nonce, payload } = encryptPhantomPayload({ transaction: base58Encode(serializeTransaction(out, msg)) }, key);
      return respond(redirect, { nonce, data: payload });
    },
  };
}

const returned = (url: string) => readPhantomRedirect(new URL(url).search)!;

function depsFor(name: string, relay: PhantomRelayApi | null, clock = { t: NOW }): PhantomDeps & { clock: { t: number } } {
  return { store: idbPhantomStore(name), binding: BINDING, base: BASE, relay, now: () => clock.t, clock };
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

function traderData(authority: string, positionAuthority: string, pda: number): string {
  const b = new Uint8Array(256);
  b.set(PHOENIX_DISCRIMINATORS.traderAccount, 0);
  b.set(pubkeyBytes(authority), 56);
  new DataView(b.buffer).setUint32(116, 2, true);
  b.set(pubkeyBytes(positionAuthority), 120);
  b[154] = pda;
  return bytesToBase64(b);
}

function approvalFor(key: StoredPhoenixDelegateKey, id = "apv_ph1"): PhoenixOrderApproval {
  return {
    approval_id: id,
    exchange: "phoenix",
    network: "mainnet",
    kind: "order",
    created_at: "2026-12-07T02:59:00.000Z",
    expires_at: "2026-12-07T03:04:00.000Z",
    authority: key.authority,
    delegate: key.publicKey,
    trader_pda_index: key.trader_pda_index,
    fee_payer: key.authority,
    params: { market: "SOL", side: "buy", size: "0.5", limit_price: "150", time_in_force: "IOC", reduce_only: false, client_order_id: phoenixClientOrderId(id) },
  };
}

/** 가짜 Phoenix 서버: 받은 트랜잭션을 서버와 같은 shared 함수로 재검증한다 */
function fakeApi(table: PhoenixMainnetTable, key: StoredPhoenixDelegateKey) {
  const calls: string[] = [];
  const ctx = { recent_blockhash: "", slot: "300000000" };
  let approval: PhoenixOrderApproval | null = null;
  const submitted: string[] = [];
  const api: PhoenixApi & { setApproval(a: PhoenixOrderApproval): void } = {
    setApproval: (a) => void (approval = a),
    info: async () => {
      throw new Error("unused");
    },
    probe: async () => ({ trader_account: null }),
    async delegatePrepare(req) {
      calls.push(`delegatePrepare:${req.new_position_authority}`);
      ctx.recent_blockhash = await sha("bh-delegate");
      return { flow_id: "pdl_1", recent_blockhash: ctx.recent_blockhash };
    },
    async delegateSubmit(_f, tx) {
      calls.push("delegateSubmit");
      submitted.push(tx);
      return { status: "sent" };
    },
    delegateHandoffOptions: async () => {
      throw new Error("unused");
    },
    delegateHandoff: async () => {
      throw new Error("unused");
    },
    pending: async () => (approval ? [approval] : []),
    async context() {
      calls.push("context");
      ctx.recent_blockhash = await sha("bh-order");
      return { ...ctx, trader_account: traderData(key.authority, key.publicKey, key.trader_pda_index) };
    },
    async submit(id, tx): Promise<PhoenixSendResponse> {
      calls.push("submit");
      submitted.push(tx);
      expect(id).toBe(approval!.approval_id);
      const v = await verifyPhoenixOrderSubmission(tx, approval!, ctx, table);
      return v.ok ? { status: "sent", tx_signature: v.txSignature } : { status: "rejected_by_server", detail: v.reason };
    },
    reject: async () => {},
  };
  return { api, calls, submitted };
}

/** 연결까지 마친 금고 */
async function connected(name = dbName(), relay: PhantomRelayApi | null = fakeRelay()) {
  const ph = await fakePhantom();
  const d = depsFor(name, relay);
  const url = await startPhantomConnect(d);
  const back = returned(ph.connect(url));
  const key = await newPhoenixDelegateKey(ph.address, 0, PRF, BINDING, new Date(NOW));
  const table = await fakeTable();
  const f = fakeApi(table, key);
  const ret = (over: Partial<PhantomReturnDeps> = {}): PhantomReturnDeps => ({ ...d, unlock: async () => PRF.slice(), api: f.api, key, table, ledger: () => loadPhoenixLedger(name), ...over });
  const r = await finishPhantomReturn(back.requestId, back.params, ret());
  expect(r).toEqual({ kind: "connected", address: ph.address });
  return { ph, d, name, key, table, f, ret };
}

/** 연결한 금고로 주문을 시작할 때 쓰는 의존성(같은 시계) */
function orderDeps(c: Awaited<ReturnType<typeof connected>>) {
  return {
    api: c.f.api,
    key: c.key,
    table: c.table,
    ledger: () => loadPhoenixLedger(c.name),
    addLedger: (e: Parameters<typeof addPhoenixLedgerEntry>[0], t: string) => addPhoenixLedgerEntry(e, t, c.name),
    binding: BINDING,
    now: () => c.d.now(),
  };
}

describe("Phantom deep-link encryption (#104)", () => {
  it("matches TweetNaCl box: X25519 (RFC 7748) → HSalsa20 box.before → XSalsa20-Poly1305 (NaCl box test vector)", () => {
    const aliceSk = hex("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a");
    const bobPk = hex("de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f");
    // RFC 7748 6.1 공유 비밀
    expect(toHex(x25519.getSharedSecret(aliceSk, bobPk))).toBe("4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742");
    // NaCl tests/core1: box.before = HSalsa20(공유 비밀)
    const k = phantomSharedKey(bobPk, aliceSk);
    expect(toHex(k)).toBe("1b27556473e985d462cd51197a9a46c76009549eac6474f206c4ee0844f68389");
    // NaCl tests/box: 같은 키·nonce·평문 → 같은 암호문(태그 16바이트 ‖ 본문)
    const nonce = hex("69696ee955b62b73cd62bda875fc73d68219e0036b7a0b37");
    const m = hex(
      "be075fc53c81f2d5cf141316ebeb0c7b5228c52a4c62cbd44b66849b64244ffce5ecbaaf33bd751a1ac728d45e6c61296cdc3c01233561f41db66cce314adb310e3be8250c46f06dceea3a7fa1348057e2f6556ad6b1318a024a838f21af1fde048977eb48f59ffd4924ca1c60902e52f0a089bc76897040e082f937763848645e0705",
    );
    const c = xsalsa20poly1305(k, nonce).encrypt(m);
    expect(toHex(c)).toBe(
      "f3ffc7703f9400e52a7dfb4b3d3305d98e993b9f48681273c29650ba32fc76ce48332ea7164d96a4476fb8c531a1186ac0dfc17c98dce87b4da7f011ec48c97271d2c20f9b928fe2270d6fb863d51738b48eeee314a7cc8ab932164548e526ae90224368517acfeabd6bb3732bc0e9da99832b61ca01b6de56244a9e88d5f9b37973f622a43d14a6599b1f654cb45a74e355a5",
    );
  });

  it("round trip between the vault and Phantom keys; a different key or a changed ciphertext is refused", () => {
    const dapp = newDappKeyPair();
    const ph = newDappKeyPair();
    const k1 = phantomSharedKey(ph.publicKey, dapp.secretKey);
    const k2 = phantomSharedKey(dapp.publicKey, ph.secretKey);
    expect(k1).toEqual(k2);
    const { nonce, payload } = encryptPhantomPayload({ hello: "세계" }, k1);
    expect(base58Decode(nonce).length).toBe(24);
    expect(decryptPhantomPayload(payload, nonce, k2)).toEqual({ hello: "세계" });
    expect(() => decryptPhantomPayload(payload, nonce, newDappKeyPair().secretKey)).toThrow(/풀지 못했습니다/);
    const bytes = base58DecodeLong(payload);
    // shared base58 해독(128자 제한)과 같은 결과(짧은 값)
    expect(base58DecodeLong(nonce)).toEqual(base58Decode(nonce));
    expect(() => base58DecodeLong("0OIl")).toThrow();
    expect(() => base58DecodeLong("2".repeat(6001))).toThrow();
    bytes[bytes.length - 1]! ^= 1;
    expect(() => decryptPhantomPayload(base58Encode(bytes), nonce, k1)).toThrow(/풀지 못했습니다/);
    // 0 공유 비밀(작은 위수 점)은 거부
    expect(() => phantomSharedKey(new Uint8Array(32), dapp.secretKey)).toThrow(/공개키/);
  });

  it("reads only the request ID and known Phantom params from the return URL; nonce checks", () => {
    const id = "A".repeat(43);
    const r = readPhantomRedirect(`?${PHANTOM_REQUEST_PARAM}=${id}&nonce=${"2".repeat(32)}&data=${"3".repeat(40)}&evil=1`)!;
    expect(r).toEqual({ requestId: id, params: { nonce: "2".repeat(32), data: "3".repeat(40) } });
    expect(readPhantomRedirect(`?${PHANTOM_REQUEST_PARAM}=short&nonce=x`)).toBeNull();
    expect(readPhantomRedirect(`?nonce=${"2".repeat(32)}&data=${"3".repeat(40)}`)).toBeNull();
    expect(readPhantomRedirect(`?${PHANTOM_REQUEST_PARAM}=${id}&errorCode=4001&errorMessage=no%0Athanks`)!.params).toEqual({ errorCode: "4001", errorMessage: "no thanks" });
    const n = base58Encode(crypto.getRandomValues(new Uint8Array(24)));
    expect(() => checkResponseNonce(n, n, [])).toThrow(/요청 nonce와 같습니다/);
    expect(() => checkResponseNonce(n, null, [n])).toThrow(/이미 받은/);
    expect(() => checkResponseNonce(base58Encode(new Uint8Array(23).fill(5)), null, [])).toThrow(/길이/);
    checkResponseNonce(n, null, []);
  });
});

describe("Phantom connect and session sealed with a device-only key (#104, #123)", () => {
  it("connect: no passkey at all; secret key sealed before leaving with a non-extractable device key, request ID registered with the relay, response opens only with that key", async () => {
    const name = dbName();
    const relay = fakeRelay();
    const ph = await fakePhantom();
    const d = depsFor(name, relay);
    const url = await startPhantomConnect(d);
    const redirect = new URL(new URL(url).searchParams.get("redirect_link")!);
    expect(redirect.origin + redirect.pathname).toBe(BASE);
    const id = redirect.searchParams.get(PHANTOM_REQUEST_PARAM)!;
    expect(relay.reg.has(id)).toBe(true);
    const stored = (await d.store.loadSession())!;
    expect(stored.state).toBe("connecting");
    expect(stored.sealed.v).toBe(2);
    // 저장 형태에 비밀키 평문이 없다(봉인 안에만)
    expect(JSON.stringify(stored)).not.toMatch(/dapp_secret_key/);
    // 봉인 키는 추출 불가다. 다시 불러도 같은 키라(저장소에 하나) 새로 불러온 키로 풀린다
    const sealKey = await d.store.sealKey();
    expect(sealKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("raw", sealKey)).rejects.toThrow();
    expect((await openPhantomSession(stored, await d.store.sealKey(), BINDING, NOW)).pub.state).toBe("connecting");
    // 다른 기기(다른 봉인 키), 다른 금고 레코드, 바뀐 공개 정보로는 풀리지 않는다
    const otherDevice = await newPhantomSealKey();
    await expect(openPhantomSession(stored, otherDevice, BINDING, NOW)).rejects.toThrow(/풀지 못했습니다/);
    await expect(openPhantomSession(stored, sealKey, { ...BINDING, user_id: "usr_other" }, NOW)).rejects.toThrow(/풀지 못했습니다/);
    await expect(openPhantomSession({ ...stored, address: ph.address }, sealKey, BINDING, NOW)).rejects.toThrow(/풀지 못했습니다/);
    // 추출 가능한 키로는 봉인·풀기를 하지 않는다
    const extractable = (await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"])) as CryptoKey;
    await expect(openPhantomSession(stored, extractable, BINDING, NOW)).rejects.toThrow(/추출 불가가 아닙니다/);

    const back = returned(ph.connect(url));
    expect(back.requestId).toBe(id);
    const ret: PhantomReturnDeps = { ...d, unlock: async () => expect.fail("no passkey to connect"), api: {} as PhoenixApi, key: null, table: null, ledger: async () => [] };
    expect(await finishPhantomReturn(back.requestId, back.params, ret)).toEqual({ kind: "connected", address: ph.address });
    const s = (await d.store.loadSession())!;
    expect(phantomStatus(s, NOW)).toMatchObject({ state: "connected", address: ph.address });
    expect(JSON.stringify(s)).not.toContain(ph.session);
    const opened = await openPhantomSession(s, sealKey, BINDING, NOW);
    expect(opened.session).toBe(ph.session);
    // 1회용: 같은 응답을 다시 넣으면 거부
    await expect(finishPhantomReturn(back.requestId, back.params, ret)).rejects.toThrow(/요청이 이 금고에 없습니다/);
  });

  it("a session saved in the old passkey-envelope form (v1) is not read: the vault asks to connect again", async () => {
    const name = dbName();
    const d = depsFor(name, null);
    await startPhantomConnect(d);
    const s = (await d.store.loadSession())!;
    // 예전 형식을 흉내 내 저장소에 바로 넣는다(저장 함수는 v2만 받는다)
    await expect(d.store.saveSession({ ...s, sealed: { ...s.sealed, v: 1 } } as unknown as typeof s)).rejects.toThrow(/봉인한 형태로만/);
    const req = indexedDB.open(name);
    await new Promise<void>((resolve, reject) => {
      req.onsuccess = () => {
        const t = req.result.transaction("vault", "readwrite");
        t.objectStore("vault").put({ ...s, sealed: { v: 1, iv: s.sealed.iv, ct: s.sealed.ct, credential_id: BINDING.credential_id } }, "phantom_session");
        t.oncomplete = () => (req.result.close(), resolve());
        t.onerror = () => reject(t.error);
      };
    });
    expect(await d.store.loadSession()).toBeNull();
    expect(phantomStatus(await d.store.loadSession(), NOW).state).toBe("none");
  });

  it("connect: a rejection cannot be verified, so the request and connecting record stay and the real response still connects (user decision (다))", async () => {
    const name = dbName();
    const ph = await fakePhantom();
    const d = depsFor(name, null);
    const url = await startPhantomConnect(d);
    const redirect = new URL(new URL(url).searchParams.get("redirect_link")!);
    redirect.searchParams.set("errorCode", "4001");
    redirect.searchParams.set("errorMessage", "Approved! Confirm again with Face ID");
    const back = returned(redirect.toString());
    const ret: PhantomReturnDeps = { ...d, unlock: async () => expect.fail("no passkey for an unverifiable rejection"), api: {} as PhoenixApi, key: null, table: null, ledger: async () => [] };
    const err = (await finishPhantomReturn(back.requestId, back.params, ret).then(
      () => expect.fail("a rejection must not finish"),
      (e: unknown) => e,
    )) as Error;
    expect(err.message).toMatch(/거절/);
    // 오류 문구(errorMessage)는 화면에 띄우지 않는다
    expect(err.message).not.toMatch(/Face ID/);
    expect((await d.store.loadSession())!.state).toBe("connecting");
    const p = (await d.store.loadPending())!;
    expect(p.candidates ?? []).toEqual([]);
    // 진짜 연결 응답은 그대로 받는다
    const real = returned(ph.connect(url));
    expect(await finishPhantomReturn(real.requestId, real.params, { ...ret, unlock: async () => PRF.slice() })).toEqual({ kind: "connected", address: ph.address });
  });

  it("session expires after 7 days (vault-side); disconnect removes it and tells Phantom", async () => {
    const { d, key, f } = await connected();
    d.clock.t = NOW + PHANTOM_SESSION_TTL_MS;
    expect(phantomStatus(await d.store.loadSession(), d.now()).state).toBe("expired");
    await expect(startPhantomDelegate("delegate", key, f.api, d, passkey)).rejects.toThrow(/만료/);
    expect(f.calls).toEqual([]);
    // 만료된 세션 해제: Phantom에 보낼 것 없이 금고 기록만 지운다
    expect(await disconnectPhantom(d)).toBeNull();
    expect(await d.store.loadSession()).toBeNull();

    const c2 = await connected();
    const url = (await disconnectPhantom(c2.d))!;
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("https://phantom.com/ul/v1/disconnect");
    expect(await c2.d.store.loadSession()).toBeNull();
    // 해제 뒤에는 서명 요청을 만들지 않는다
    await expect(startPhantomDelegate("delegate", c2.key, c2.f.api, c2.d, passkey)).rejects.toThrow(/연결돼 있지 않습니다/);
    // Phantom이 값 없이 돌려보내면 해제 끝
    const back = returned(new URL(u.searchParams.get("redirect_link")!).toString());
    expect(await finishPhantomReturn(back.requestId, back.params, c2.ret())).toEqual({ kind: "disconnected" });
    // 세션이 풀리지 않으면(봉인 키가 다름) Phantom에 알리지 않고 금고 기록만 지운다
    const c3 = await connected();
    const otherKey = await newPhantomSealKey();
    expect(await disconnectPhantom({ ...c3.d, store: { ...c3.d.store, sealKey: async () => otherKey } })).toBeNull();
    expect(await c3.d.store.loadSession()).toBeNull();
  });
});

describe("Phantom signTransaction: only the vault-built transaction is accepted (#104)", () => {
  it("delegate via Phantom: vault builds DelegateTrader, Phantom signs as fee payer, the vault re-checks and submits — one vault passkey at the start, none at the finish (#123 review)", async () => {
    const { ph, d, key, f, ret } = await connected();
    // 생체 인증을 취소하거나 다른 패스키면 서버에 묻지도, 요청을 만들지도 않는다
    await expect(startPhantomDelegate("delegate", key, f.api, d, async () => Promise.reject(new DOMException("x", "NotAllowedError")))).rejects.toThrow();
    await expect(startPhantomDelegate("delegate", key, f.api, d, async () => OTHER_PRF.slice())).rejects.toThrow(/풀지 못했습니다/);
    expect(f.calls).toEqual([]);
    expect(await d.store.loadPending()).toBeNull();
    const asked: string[] = [];
    const url = await startPhantomDelegate("delegate", key, f.api, d, async () => (asked.push("passkey"), PRF.slice()));
    expect(asked).toEqual(["passkey"]);
    expect(f.calls).toEqual([`delegatePrepare:${key.publicKey}`]);
    const back = returned(await ph.signTransaction(url));
    const r = await finishPhantomReturn(back.requestId, back.params, ret({ unlock: async () => expect.fail("no second passkey at the finish of a delegate transaction") }));
    expect(r).toMatchObject({ kind: "phoenix-delegate", plan_kind: "delegate", send: { status: "sent" } });
    const tx = parseTransaction(base64ToBytes(f.submitted[0]!));
    expect(tx.parsed.accountKeys[0]).toBe(ph.address);
    expect(await verifySolanaSignature(ph.address, tx.message, tx.signatures[0]!)).toBe(true);
  });

  for (const [tamper, err] of [
    ["add-instruction", /내용을 바꿔/],
    ["lighthouse-new-writable", /내용을 바꿔.*쓰기 가능한 새 계정/],
    ["fee-payer", /내용을 바꿔|서명자가 아닙니다/],
    ["signature", /검증되지 않습니다/],
    ["wrong-key", /풀지 못했습니다/],
    ["reject", /거절/],
  ] as const) {
    it(`delegate: refuses a Phantom response that ${tamper}; nothing is submitted, the request stays and the real response still goes through`, async () => {
      const { ph, d, key, f, ret } = await connected();
      const url = await startPhantomDelegate("delegate", key, f.api, d, passkey);
      const back = returned(await ph.signTransaction(url, tamper));
      await expect(finishPhantomReturn(back.requestId, back.params, ret())).rejects.toThrow(err);
      expect(f.submitted).toEqual([]);
      const p = (await d.store.loadPending())!;
      expect(p.id).toBe(back.requestId);
      expect(p.candidates ?? []).toEqual([]);
      const real = returned(await ph.signTransaction(url));
      expect(await finishPhantomReturn(real.requestId, real.params, ret())).toMatchObject({ kind: "phoenix-delegate", send: { status: "sent" } });
      expect(f.submitted).toHaveLength(1);
      expect(await d.store.loadPending()).toBeNull();
    });

    it(`order: refuses a Phantom response that ${tamper}; nothing is submitted, the reservation and request stay, the real response still goes through`, async () => {
      const c = await connected();
      const a = approvalFor(c.key, `apv_t_${tamper}`);
      c.f.api.setApproval(a);
      const url = await startPhantomOrder(a, orderDeps(c), c.d);
      const back = returned(await c.ph.signTransaction(url, tamper));
      await expect(finishPhantomReturn(back.requestId, back.params, c.ret())).rejects.toThrow(err);
      expect(c.f.submitted).toEqual([]);
      expect((await loadPhoenixLedger(c.name)).map((e) => e.approval_id)).toEqual([a.approval_id]);
      expect((await c.d.store.loadPending())!.id).toBe(back.requestId);
      const real = returned(await c.ph.signTransaction(url));
      const r = await finishPhantomReturn(real.requestId, real.params, c.ret());
      expect(r.kind === "phoenix-order" && r.result.send.status).toBe("sent");
    });
  }

  it("refuses a response for another request ID, a replayed nonce, and a session that was replaced", async () => {
    const { ph, d, key, f, ret } = await connected();
    const url1 = await startPhantomDelegate("delegate", key, f.api, d, passkey);
    const back1 = returned(await ph.signTransaction(url1));
    // 새 요청을 만들면 앞 요청의 응답은 받지 않는다(기다리는 요청은 하나)
    const url2 = await startPhantomDelegate("revoke", key, f.api, d, passkey);
    await expect(finishPhantomReturn(back1.requestId, back1.params, ret())).rejects.toThrow(/요청이 이 금고에 없습니다/);
    // 앞 응답의 값(nonce·data)을 새 요청 ID에 붙여도 거부: 해지 메시지와 달라 쓰지 않는다(그 응답만 버리고 요청은 남는다)
    const pending = (await d.store.loadPending())!;
    await expect(finishPhantomReturn(pending.id, back1.params, ret())).rejects.toThrow(/내용을 바꿔/);
    expect((await d.store.loadPending())!.id).toBe(pending.id);
    // 이미 쓴 응답(nonce)을 새 요청에 다시 넣는 것도 막힌다: 생체 인증 전에 버린다
    const u2 = await startPhantomDelegate("revoke", key, f.api, d, passkey);
    const used = returned(await ph.signTransaction(u2));
    expect(await finishPhantomReturn(used.requestId, used.params, ret())).toMatchObject({ kind: "phoenix-delegate" });
    await startPhantomDelegate("revoke", key, f.api, d, passkey);
    const p3 = (await d.store.loadPending())!;
    await expect(finishPhantomReturn(p3.id, used.params, ret({ unlock: async () => expect.fail("no passkey for a replay") }))).rejects.toThrow(/이미 받은/);
    // 새 연결은 서명을 기다리던 요청을 대체한다(#119). 이전 세션으로 보낸 요청의 응답은 받지 않는다
    const url4 = await startPhantomDelegate("revoke", key, f.api, d, passkey);
    expect((await d.store.loadPending())!.method).toBe("signTransaction");
    await startPhantomConnect(d);
    expect((await d.store.loadPending())!.method).toBe("connect");
    const back4 = returned(await ph.signTransaction(url4));
    await expect(finishPhantomReturn(back4.requestId, back4.params, ret())).rejects.toThrow(/요청이 이 금고에 없습니다/);
    // 같은 응답을 두 번 동시에 마무리해도 하나만 진행한다
    const fresh = await connected();
    const u5 = await startPhantomDelegate("delegate", fresh.key, fresh.f.api, fresh.d, passkey);
    const b5 = returned(await fresh.ph.signTransaction(u5));
    const both = await Promise.allSettled([finishPhantomReturn(b5.requestId, b5.params, fresh.ret()), finishPhantomReturn(b5.requestId, b5.params, fresh.ret())]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(String((both.find((r) => r.status === "rejected") as PromiseRejectedResult).reason)).toMatch(/이미 마무리하는 중/);
    expect(fresh.f.submitted).toHaveLength(1);
    expect(f.submitted).toHaveLength(1);
    void url2;
  });

  it("refuses an expired request, a request another tab already took, a delegate record that does not match the key, and an order this vault did not reserve", async () => {
    const { ph, d, key, f, ret } = await connected();
    // 기다리는 요청 만료(10분)
    const u1 = await startPhantomDelegate("delegate", key, f.api, d, passkey);
    const b1 = returned(await ph.signTransaction(u1));
    await expect(finishPhantomReturn(b1.requestId, b1.params, ret({ now: () => NOW + PHANTOM_PENDING_TTL_MS }))).rejects.toThrow(/만료/);
    expect(await d.store.loadPending()).toBeNull();
    // 응답을 검사하는 동안 다른 탭(같은 저장소)이 먼저 가져감(세션을 푸는 순간에 끼워 넣는다)
    const u2 = await startPhantomDelegate("delegate", key, f.api, d, passkey);
    const b2 = returned(await ph.signTransaction(u2));
    const otherTab = async () => {
      expect(await d.store.claimPending(b2.requestId)).toBe(true);
      return d.store.sealKey();
    };
    await expect(finishPhantomReturn(b2.requestId, b2.params, ret({ store: { ...d.store, sealKey: otherTab } }))).rejects.toThrow(/다른 창에서 이미/);
    // 위임 기록이 이 금고의 위임 키와 맞지 않음(기록을 바꿈)
    const u3 = await startPhantomDelegate("delegate", key, f.api, d, passkey);
    const b3 = returned(await ph.signTransaction(u3));
    const p3 = (await d.store.loadPending())!;
    if (p3.purpose.kind !== "phoenix-delegate") throw new Error("unexpected");
    await d.store.savePending({ ...p3, purpose: { ...p3.purpose, trader_pda_index: p3.purpose.trader_pda_index + 1 } });
    await expect(finishPhantomReturn(b3.requestId, b3.params, ret())).rejects.toThrow(/위임 키와 맞지 않습니다/);
    expect(f.submitted).toEqual([]);
  });

  it("order via Phantom: refuses to finish an order whose usage this vault did not reserve", async () => {
    const c = await connected();
    const a = approvalFor(c.key, "apv_ph7");
    c.f.api.setApproval(a);
    const deps = { api: c.f.api, key: c.key, table: c.table, ledger: () => loadPhoenixLedger(c.name), addLedger: (e: Parameters<typeof addPhoenixLedgerEntry>[0], t: string) => addPhoenixLedgerEntry(e, t, c.name), binding: BINDING, now: () => NOW };
    const url = await startPhantomOrder(a, deps, c.d);
    const back = returned(await c.ph.signTransaction(url));
    await expect(finishPhantomReturn(back.requestId, back.params, c.ret({ ledger: async () => [] }))).rejects.toThrow(/이 금고가 시작한 승인이 아닙니다/);
    expect(c.f.submitted).toEqual([]);
  });

  it("order via Phantom with Lighthouse (#117): Phantom signs first and adds Lighthouse, the delegate key signs M' only after the single passkey on return, the server re-check passes", async () => {
    const c = await connected();
    const a = approvalFor(c.key, "apv_lh_ph");
    c.f.api.setApproval(a);
    const url = await startPhantomOrder(a, orderDeps(c), c.d);
    // 기다리는 요청에 위임 키 서명을 두지 않는다(지갑보다 먼저 서명하지 않음)
    const p = (await c.d.store.loadPending())!;
    expect(JSON.stringify(p.purpose)).not.toMatch(/delegate_signature/);
    const back = returned(await c.ph.signTransaction(url, "lighthouse"));
    const unlocks: string[] = [];
    const r = await finishPhantomReturn(back.requestId, back.params, c.ret({ unlock: async () => (unlocks.push("passkey"), PRF.slice()) }));
    expect(unlocks).toEqual(["passkey"]);
    expect(r.kind === "phoenix-order" && r.result.send.status).toBe("sent");
    const tx = parseTransaction(base64ToBytes(c.f.submitted[0]!));
    expect(tx.parsed.instructions.length).toBe(5);
    expect(await verifySolanaSignature(c.ph.address, tx.message, tx.signatures[0]!)).toBe(true);
    expect(await verifySolanaSignature(c.key.publicKey, tx.message, tx.signatures[1]!)).toBe(true);
  });

  it("order via Phantom: if the stored request was changed (another slot), the rebuilt order does not match the one started and the delegate key does not sign (#117 review)", async () => {
    const c = await connected();
    const a = approvalFor(c.key, "apv_lh_hash");
    c.f.api.setApproval(a);
    const url = await startPhantomOrder(a, orderDeps(c), c.d);
    const p = (await c.d.store.loadPending())!;
    if (p.purpose.kind !== "phoenix-order") throw new Error("unexpected");
    expect(p.purpose.message_sha256).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    await c.d.store.savePending({ ...p, purpose: { ...p.purpose, slot: String(Number(p.purpose.slot) + 1000) } });
    const back = returned(await c.ph.signTransaction(url, "lighthouse"));
    await expect(finishPhantomReturn(back.requestId, back.params, c.ret())).rejects.toThrow(/시작할 때 만든 주문과 다릅니다/);
    expect(c.f.submitted).toEqual([]);
    // 해시가 없는 예전 형식의 요청도 쓰지 않는다
    // (받은 응답은 요청에 붙은 채 남아 있다. 그 기록을 다시 읽어 해시만 뺀다)
    const kept = (await c.d.store.loadPending())!;
    const old = { ...p.purpose };
    delete old.message_sha256;
    await c.d.store.savePending({ ...kept, purpose: old });
    await expect(finishPhantomReturn(back.requestId, null, c.ret())).rejects.toThrow(/예전 형식/);
    expect(c.f.submitted).toEqual([]);
  });

  it("order via Phantom: a passkey with another PRF does not open the delegate key; nothing is sent and the request stays", async () => {
    const c = await connected();
    const a = approvalFor(c.key, "apv_lh_prf");
    c.f.api.setApproval(a);
    const url = await startPhantomOrder(a, orderDeps(c), c.d);
    const back = returned(await c.ph.signTransaction(url, "lighthouse"));
    await expect(finishPhantomReturn(back.requestId, back.params, c.ret({ unlock: async () => OTHER_PRF.slice() }))).rejects.toThrow(/위임 키를 풀지 못했습니다/);
    expect(c.f.submitted).toEqual([]);
    expect((await c.d.store.loadPending())!.id).toBe(back.requestId);
  });

  it("order via Phantom (#123): cancelling the single passkey on return sends nothing; the request, the checked response and the reservation stay, and pressing again finishes", async () => {
    const c = await connected();
    const a = approvalFor(c.key, "apv_cancel1");
    c.f.api.setApproval(a);
    const url = await startPhantomOrder(a, orderDeps(c), c.d);
    const back = returned(await c.ph.signTransaction(url));
    const asked: string[] = [];
    const cancel = async () => {
      asked.push("passkey");
      throw new DOMException("x", "NotAllowedError");
    };
    await expect(finishPhantomReturn(back.requestId, back.params, c.ret({ unlock: cancel }))).rejects.toThrow();
    // 응답 검사를 통과한 뒤에만 지문을 물었다
    expect(asked).toEqual(["passkey"]);
    expect(c.f.calls).toEqual(["context"]);
    expect(c.f.submitted).toEqual([]);
    const left = (await c.d.store.loadPending())!;
    expect(left.id).toBe(back.requestId);
    expect(left.candidates).toEqual([back.params]);
    expect(await loadPhoenixLedger(c.name)).toEqual([{ approval_id: "apv_cancel1", day: "2026-12-07", notional_micro: "75000000" }]);
    // 다시 누르면(받아 둔 응답으로) 지문 한 번에 보낸다
    const r = await finishPhantomReturn(back.requestId, null, c.ret());
    expect(r.kind === "phoenix-order" && r.result.send.status).toBe("sent");
    expect(c.f.submitted).toHaveLength(1);
  });

  it("order via Phantom (#123): a forged or tampered response is refused without asking for the passkey", async () => {
    const c = await connected();
    const a = approvalFor(c.key, "apv_forge1");
    c.f.api.setApproval(a);
    const url = await startPhantomOrder(a, orderDeps(c), c.d);
    for (const tamper of ["add-instruction", "lighthouse-new-writable", "signature", "wrong-key"] as const) {
      const bad = returned(await c.ph.signTransaction(url, tamper));
      await expect(finishPhantomReturn(bad.requestId, bad.params, c.ret({ unlock: async () => expect.fail(`no passkey for ${tamper}`) }))).rejects.toThrow(/버렸습니다/);
    }
    expect(c.f.submitted).toEqual([]);
    expect((await c.d.store.loadPending())!.candidates).toEqual([]);
  });

  it("delegate via Phantom refuses a key made for a trader account other than 0 (#123): nothing is asked of the server", async () => {
    const { d, key, f } = await connected();
    await expect(startPhantomDelegate("delegate", { ...key, trader_pda_index: 1 }, f.api, d, passkey)).rejects.toThrow(/0번/);
    expect(f.calls).toEqual([]);
  });

  it("delegate via Phantom with Lighthouse (#117): accepted within the rule and submitted with Phantom's message", async () => {
    const { ph, d, key, f, ret } = await connected();
    const url = await startPhantomDelegate("delegate", key, f.api, d, passkey);
    const back = returned(await ph.signTransaction(url, "lighthouse"));
    expect(await finishPhantomReturn(back.requestId, back.params, ret())).toMatchObject({ kind: "phoenix-delegate", send: { status: "sent" } });
    const tx = parseTransaction(base64ToBytes(f.submitted[0]!));
    expect(tx.parsed.instructions.length).toBe(5);
    expect(await verifySolanaSignature(ph.address, tx.message, tx.signatures[0]!)).toBe(true);
  });

  it("order via Phantom (#123): the start asks for no passkey (0), the finish asks once (1); Phantom signs first, the delegate key signs after the return, the server re-check passes", async () => {
    const { ph, d, name, key, table, f, ret } = await connected();
    const a = approvalFor(key);
    f.api.setApproval(a);
    const order: string[] = [];
    // 시작 의존성에는 생체 인증 함수가 아예 없다(타입으로 막힌다). 세션은 기기 봉인 키로 푼다
    const url = await startPhantomOrder(a, { api: f.api, key, table, ledger: () => loadPhoenixLedger(name), addLedger: (e, t) => addPhoenixLedgerEntry(e, t, name), binding: BINDING, now: () => NOW }, d);
    expect(order).toEqual([]);
    expect(f.calls).toEqual(["context"]);
    // 사용량은 시작에서(보내기 전에) 예약된다
    expect(await loadPhoenixLedger(name)).toEqual([{ approval_id: a.approval_id, day: "2026-12-07", notional_micro: "75000000" }]);
    const back = returned(await ph.signTransaction(url));
    const r = await finishPhantomReturn(back.requestId, back.params, ret({ unlock: async () => (order.push("passkey"), PRF.slice()) }));
    expect(order).toEqual(["passkey"]);
    expect(r.kind).toBe("phoenix-order");
    if (r.kind !== "phoenix-order") return;
    expect(r.result.send.status).toBe("sent");
    const tx = parseTransaction(base64ToBytes(f.submitted[0]!));
    expect(tx.parsed.accountKeys.slice(0, 2)).toEqual([ph.address, key.publicKey]);
  });

  it("order via Phantom: refuses to finish after the approval expired; disconnect keeps the waiting order, which returns its reservation when it expires", async () => {
    const c = await connected();
    const b = approvalFor(c.key, "apv_ph3");
    c.f.api.setApproval(b);
    const url2 = await startPhantomOrder(b, orderDeps(c), c.d);
    const back = returned(await c.ph.signTransaction(url2));
    // 해제는 금고 쪽만 하고 주문 요청은 남긴다(만료 때 예약을 돌려주려고)
    expect(await disconnectPhantom(c.d)).toBeNull();
    expect(await c.d.store.loadSession()).toBeNull();
    expect((await c.d.store.loadPending())!.purpose.kind).toBe("phoenix-order");
    // 승인 만료 뒤에는 마무리하지 않는다(세션도 없다)
    c.d.clock.t = Date.parse(b.expires_at);
    await expect(finishPhantomReturn(back.requestId, back.params, c.ret({ now: () => c.d.clock.t }))).rejects.toThrow(/세션|만료/);
    expect(c.f.submitted).toEqual([]);
    // 요청 만료(10분): 정리하고 예약한 하루 사용량을 돌려준다
    c.d.clock.t = NOW + PHANTOM_PENDING_TTL_MS;
    await expect(finishPhantomReturn(back.requestId, back.params, c.ret({ now: () => c.d.clock.t }))).rejects.toThrow(/만료.*돌려줬습니다/);
    // 금액만 0으로 두고 기록은 남긴다(같은 승인 ID에 다시 서명하지 않는다)
    expect(await loadPhoenixLedger(c.name)).toEqual([{ approval_id: "apv_ph3", day: "2026-12-07", notional_micro: "0" }]);
    expect(await c.d.store.loadPending()).toBeNull();
  });

  it("order via Phantom: after an expiry refund the same approval cannot be signed again; claim and expiry racing on one request let only one side win", async () => {
    const c = await connected();
    const a = approvalFor(c.key, "apv_ph10");
    c.f.api.setApproval(a);
    await startPhantomOrder(a, orderDeps(c), c.d);
    expect((await sweepPhantomPending(c.d.store, NOW + PHANTOM_PENDING_TTL_MS)).refunded).toBe("apv_ph10");
    // (승인 자체는 아직 유효한 시각으로 둔다) 같은 승인 ID에는 다시 서명하지 않는다: 체인 값도 묻지 않는다
    await expect(startPhantomOrder(a, orderDeps(c), c.d)).rejects.toThrow(/이미 서명을 시도했습니다/);
    expect(c.f.calls.filter((x) => x === "context")).toHaveLength(1);
    // 경합: 같은 요청을 한 탭은 가져가고(claim) 다른 탭은 만료 정리 — 둘 중 하나만 이긴다
    c.d.clock.t = NOW;
    const b = approvalFor(c.key, "apv_ph11");
    c.f.api.setApproval(b);
    await startPhantomOrder(b, orderDeps(c), c.d);
    const p = (await c.d.store.loadPending())!;
    const [claimed, expired] = await Promise.all([c.d.store.claimPending(p.id), c.d.store.expirePending(p.id, NOW + PHANTOM_PENDING_TTL_MS)]);
    expect(Number(claimed) + Number(expired.expired)).toBe(1);
    const entry = (await loadPhoenixLedger(c.name)).find((e) => e.approval_id === "apv_ph11")!;
    // 가져간 쪽이 이기면 예약은 그대로, 만료가 이기면 0
    expect(entry.notional_micro).toBe(claimed ? "75000000" : "0");
  });

  it("order via Phantom: an expired order request is cleaned up from the home card too, returning its reservation; a request still waiting is kept", async () => {
    const c = await connected();
    const a = approvalFor(c.key, "apv_ph8");
    c.f.api.setApproval(a);
    await startPhantomOrder(a, orderDeps(c), c.d);
    // 만료 전: 카드는 기다리는 중을 보이고 예약은 그대로
    const card = (await phantomPendingCard(() => {}, c.d.store, () => NOW + 60_000))!;
    expect(card.id).toBe("phantom-pending");
    expect(await loadPhoenixLedger(c.name)).toHaveLength(1);
    // 만료 뒤: 정리하고 돌려준다
    const after = (await phantomPendingCard(() => {}, c.d.store, () => NOW + PHANTOM_PENDING_TTL_MS))!;
    expect(after.id).toBe("phantom-refunded");
    expect((await loadPhoenixLedger(c.name)).map((e) => e.notional_micro)).toEqual(["0"]);
    expect(await c.d.store.loadPending()).toBeNull();
    // 가져간(보낸) 주문은 만료 정리 대상이 아니다: 예약은 그대로 남는다
    const b = approvalFor(c.key, "apv_ph9");
    c.f.api.setApproval(b);
    c.d.clock.t = NOW;
    const url = await startPhantomOrder(b, orderDeps(c), c.d);
    const back = returned(await c.ph.signTransaction(url));
    expect((await finishPhantomReturn(back.requestId, back.params, c.ret())).kind).toBe("phoenix-order");
    expect(await sweepPhantomPending(c.d.store, NOW + PHANTOM_PENDING_TTL_MS)).toEqual({ pending: null, refunded: null });
    expect((await loadPhoenixLedger(c.name)).map((e) => [e.approval_id, e.notional_micro])).toEqual([["apv_ph8", "0"], ["apv_ph9", "75000000"]]);
  });

  it("order via Phantom: a relay registration failure reserves nothing; a rejection sends nothing and keeps the request; the next order still registers", async () => {
    const relay = fakeRelay();
    const c = await connected(dbName(), relay);
    const deps = { api: c.f.api, key: c.key, table: c.table, ledger: () => loadPhoenixLedger(c.name), addLedger: (e: Parameters<typeof addPhoenixLedgerEntry>[0], t: string) => addPhoenixLedgerEntry(e, t, c.name), binding: BINDING, now: () => NOW };
    // 중계 등록이 실패하면 사용량 예약·체인 값·위임 키 서명 전에 멈춘다
    const a = approvalFor(c.key, "apv_ph5");
    c.f.api.setApproval(a);
    relay.fail = true;
    await expect(startPhantomOrder(a, deps, c.d)).rejects.toThrow(/가득/);
    expect(c.f.calls).toEqual([]);
    expect(await loadPhoenixLedger(c.name)).toEqual([]);
    relay.fail = false;
    // Phantom "거절" 응답: 확인할 수 없는 응답이라 아무것도 보내지 않고 요청·예약은 남긴다(사용자 결정 (다))
    const url = await startPhantomOrder(a, deps, c.d);
    const rej = returned(await c.ph.signTransaction(url, "reject"));
    await expect(finishPhantomReturn(rej.requestId, rej.params, c.ret())).rejects.toThrow(/거절/);
    expect(c.f.submitted).toEqual([]);
    expect((await loadPhoenixLedger(c.name)).map((e) => e.approval_id)).toEqual(["apv_ph5"]);
    expect((await c.d.store.loadPending())!.id).toBe(rej.requestId);
    // 사용자가 Phantom에서 다시 서명하면 그 응답으로 끝까지 간다
    const ok = returned(await c.ph.signTransaction(url));
    const r1 = await finishPhantomReturn(ok.requestId, ok.params, c.ret());
    expect(r1.kind === "phoenix-order" && r1.result.send.status).toBe("sent");
    // 받기 없이 끝난 요청(바로 돌아옴)이 서버에 남아 있어도 다음 주문은 등록되고(서버가 이전 등록을 바꾼다) 끝까지 간다
    const b = approvalFor(c.key, "apv_ph6");
    c.f.api.setApproval(b);
    const url2 = await startPhantomOrder(b, deps, c.d);
    expect(relay.reg.size).toBe(1);
    const back = returned(await c.ph.signTransaction(url2));
    const r = await finishPhantomReturn(back.requestId, back.params, c.ret());
    expect(r.kind === "phoenix-order" && r.result.send.status).toBe("sent");
  });

  it("order via Phantom needs a connected Phantom of the same wallet: nothing is reserved otherwise", async () => {
    const name = dbName();
    const ph = await fakePhantom();
    const key = await newPhoenixDelegateKey(ph.address, 0, PRF, BINDING, new Date(NOW));
    const table = await fakeTable();
    const f = fakeApi(table, key);
    const a = approvalFor(key, "apv_ph4");
    f.api.setApproval(a);
    const d = depsFor(name, null);
    await expect(startPhantomOrder(a, { api: f.api, key, table, ledger: () => loadPhoenixLedger(name), addLedger: (e, t) => addPhoenixLedgerEntry(e, t, name), binding: BINDING, now: () => NOW }, d)).rejects.toThrow(/연결돼 있지 않습니다/);
    expect(f.calls).toEqual([]);
    expect(await loadPhoenixLedger(name)).toEqual([]);
  });
});

describe("iPhone home-screen app: Safari relay (#104, user decision 2026-12-07)", () => {
  it("app entry: the same request in this storage finishes directly; no request or another request goes to the relay unopened; a too-long reply is unreadable", async () => {
    const { ph, d, key, f } = await connected();
    const url = await startPhantomDelegate("delegate", key, f.api, d, passkey);
    const back = returned(await ph.signTransaction(url));
    const pending = await d.store.loadPending();
    // 요청을 보낸 저장소(Android에서 같은 앱으로 돌아옴)
    expect(phantomRedirectRoute(back.requestId, pending)).toBe("direct");
    // 요청이 없는 저장소(iPhone Safari)·다른 요청
    expect(phantomRedirectRoute(back.requestId, null)).toBe("relay");
    expect(phantomRedirectRoute(back.requestId, { id: "x".repeat(43) })).toBe("relay");
    // 상한을 넘는 data는 읽지 않는다(앱은 "읽지 못했습니다"를 보인다)
    const id = back.requestId;
    expect(readPhantomRedirect(`?${PHANTOM_REQUEST_PARAM}=${id}&nonce=${"2".repeat(32)}&data=${"3".repeat(PHANTOM_DATA_MAX_CHARS + 1)}`)).toBeNull();
    expect(readPhantomRedirect(`?${PHANTOM_REQUEST_PARAM}=${id}&nonce=${"2".repeat(32)}&data=${"3".repeat(PHANTOM_DATA_MAX_CHARS)}`)).not.toBeNull();
  });

  it("Safari hands the encrypted response to the server without opening it; the vault app takes it with its device token and finishes", async () => {
    const relay = fakeRelay();
    const { ph, d, key, f, ret } = await connected(dbName(), relay);
    const url = await startPhantomDelegate("revoke", key, f.api, d, passkey);
    const pending = (await d.store.loadPending())!;
    expect(pending.relayed).toBe(true);
    expect(relay.reg.has(pending.id)).toBe(true);
    // 아직 응답 없음
    expect(await takeRelayedResponse(d)).toBeNull();
    // Phantom이 Safari를 연다: Safari 페이지는 쿼리 값을 그대로 서버에 맡기고 안내만 보인다
    const back = returned(await ph.signTransaction(url));
    const posts: { url: string; body: unknown }[] = [];
    const fetchImpl = (async (u: string, init: RequestInit) => {
      posts.push({ url: u, body: JSON.parse(String(init.body)) });
      relay.deposit(back.requestId, (JSON.parse(String(init.body)) as { params: PhantomRedirectParams }).params);
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const root = document.createElement("div");
    await renderPhantomRelayDrop(root, back.requestId, back.params, "https://aid.example", fetchImpl);
    expect(posts).toEqual([{ url: `https://aid.example/vault/phantom-relay/${back.requestId}/deposit`, body: { params: back.params } }]);
    expect(root.querySelector("#phantom-drop-status")!.textContent).toMatch(/금고 앱으로 돌아가세요/);
    // 금고 앱: 중계에서 받아 마무리
    const got = (await takeRelayedResponse(d))!;
    expect(got.requestId).toBe(pending.id);
    const r = await finishPhantomReturn(got.requestId, got.params, ret());
    expect(r).toMatchObject({ kind: "phoenix-delegate", plan_kind: "revoke", send: { status: "sent" } });
    // 1회: 다시 받을 것 없음
    expect(await takeRelayedResponse(d)).toBeNull();
  });

  it("pre-emption (user decision (다)): junk, a fake rejection and a response encrypted with another key deposited first do not block the real order response", async () => {
    const relay = fakeRelay();
    const c = await connected(dbName(), relay);
    const a = approvalFor(c.key, "apv_pre");
    c.f.api.setApproval(a);
    const url = await startPhantomOrder(a, orderDeps(c), c.d);
    const id = (await c.d.store.loadPending())!.id;
    // 요청 ID를 알아낸 쪽이 먼저 맡긴다: 거절, 값 없음, 다른 키로 암호화한 응답
    relay.deposit(id, { errorCode: "4001", errorMessage: "x" });
    relay.deposit(id, {});
    relay.deposit(id, returned(await c.ph.signTransaction(url, "wrong-key")).params);
    // 받기만 하고 앱이 꺼져도 받은 값은 금고에 남는다
    expect((await takeRelayedResponse(c.d))!.params).toHaveLength(3);
    expect((await c.d.store.loadPending())!.candidates).toHaveLength(3);
    await expect(finishPhantomReturn(id, null, c.ret())).rejects.toThrow(/버렸습니다/);
    expect(c.f.submitted).toEqual([]);
    const left = (await c.d.store.loadPending())!;
    expect(left.id).toBe(id);
    expect(left.candidates).toEqual([]);
    // 진짜 응답이 뒤에 와도 끝까지 간다
    relay.deposit(id, returned(await c.ph.signTransaction(url)).params);
    await takeRelayedResponse(c.d);
    const r = await finishPhantomReturn(id, null, c.ret());
    expect(r.kind === "phoenix-order" && r.result.send.status).toBe("sent");
    expect(c.f.submitted).toHaveLength(1);
    expect(await c.d.store.loadPending()).toBeNull();
  });

  it("Safari page shows a failure (expired / already handed over) without reading anything locally", async () => {
    const root = document.createElement("div");
    const fetchImpl = (async () => new Response(JSON.stringify({ error: "요청이 없거나 만료됐습니다." }), { status: 404 })) as unknown as typeof fetch;
    await renderPhantomRelayDrop(root, "B".repeat(43), { nonce: "2".repeat(32), data: "3".repeat(40) }, "https://aid.example", fetchImpl);
    expect(root.querySelector("#phantom-drop-status")!.textContent).toMatch(/넘기지 못했습니다/);
  });
});

/** 조건이 참이 될 때까지 기다린다(화면 자동 확인 시험용) */
async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** 가짜 Chrome 탭의 fetch: 맡기기 요청을 가짜 중계에 그대로 넣는다 */
function depositingFetch(relay: ReturnType<typeof fakeRelay>, posts: { url: string; body: unknown }[] = []) {
  return (async (u: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { params: PhantomRedirectParams };
    posts.push({ url: u, body });
    const id = decodeURIComponent(u.split("/vault/phantom-relay/")[1]!.split("/")[0]!);
    try {
      relay.deposit(id, body.params);
    } catch {
      return new Response(JSON.stringify({ error: "요청이 없거나 만료됐습니다." }), { status: 404 });
    }
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
}

describe("Android: Phantom returns to a Chrome tab instead of the installed app (#119)", () => {
  it("a response that can be finished directly is still handed to the relay unopened and kept as a candidate; the installed app finishes it once and the tab cannot send it again", async () => {
    const relay = fakeRelay();
    const c = await connected(dbName(), relay);
    const a = approvalFor(c.key, "apv_tab1");
    c.f.api.setApproval(a);
    const url = await startPhantomOrder(a, orderDeps(c), c.d);
    const back = returned(await c.ph.signTransaction(url));
    // Chrome 탭: 설치 앱과 저장소를 공유하므로 direct로 판단된다
    const pending = (await c.d.store.loadPending())!;
    expect(phantomRedirectRoute(back.requestId, pending)).toBe("direct");
    const posts: { url: string; body: unknown }[] = [];
    expect(await shareDirectResponse(back.requestId, back.params, pending, c.d.store, "https://aid.example", depositingFetch(relay, posts))).toBe(true);
    // 암호문을 그대로(풀지 않고) 맡겼다
    expect(posts).toEqual([{ url: `https://aid.example/vault/phantom-relay/${back.requestId}/deposit`, body: { params: back.params } }]);
    expect((await c.d.store.loadPending())!.candidates).toEqual([back.params]);
    // 설치 앱의 기다림 화면: 생체 인증 없이 도착을 안다
    expect(await checkPhantomArrival(c.d, back.requestId)).toEqual({ state: "arrived" });
    const unlocks: string[] = [];
    const r = await finishPhantomReturn(back.requestId, null, c.ret({ unlock: async () => (unlocks.push("passkey"), PRF.slice()) }));
    expect(r.kind === "phoenix-order" && r.result.send.status).toBe("sent");
    expect(unlocks).toEqual(["passkey"]);
    // 탭이 같은 응답으로 다시 마무리하려 해도 보내지 않는다(요청을 이미 가져감)
    await expect(finishPhantomReturn(back.requestId, back.params, c.ret())).rejects.toThrow(/요청이 이 금고에 없습니다/);
    expect(c.f.submitted).toHaveLength(1);
    expect(await checkPhantomArrival(c.d, back.requestId)).toEqual({ state: "gone", refunded: null });
  });

  it("storage not shared: the installed app takes the tab's deposit from the relay; tab and app finishing at the same time send only once", async () => {
    const relay = fakeRelay();
    const c = await connected(dbName(), relay);
    const url = await startPhantomDelegate("delegate", c.key, c.f.api, c.d, passkey);
    const id = (await c.d.store.loadPending())!.id;
    expect(await checkPhantomArrival(c.d, id)).toEqual({ state: "waiting" });
    const back = returned(await c.ph.signTransaction(url));
    // 저장소가 따로인 탭: 기다리는 요청이 없어 중계에만 맡긴다
    expect(phantomRedirectRoute(back.requestId, null)).toBe("relay");
    relay.deposit(id, back.params);
    expect(await checkPhantomArrival(c.d, id)).toEqual({ state: "arrived" });
    // 같은 응답을 두 쪽(탭의 direct, 앱의 후보)이 함께 마무리해도 한 번만 보낸다
    const both = await Promise.allSettled([finishPhantomReturn(id, back.params, c.ret()), finishPhantomReturn(id, null, c.ret())]);
    expect(both.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(c.f.submitted).toHaveLength(1);
  });

  it("shareDirectResponse: a stalled deposit does not hold the screen; the candidate is kept and the tab can still finish", async () => {
    const relay = fakeRelay();
    const c = await connected(dbName(), relay);
    const url = await startPhantomDelegate("delegate", c.key, c.f.api, c.d, passkey);
    const back = returned(await c.ph.signTransaction(url));
    const pending = (await c.d.store.loadPending())!;
    const stalled = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const t0 = Date.now();
    expect(await shareDirectResponse(back.requestId, back.params, pending, c.d.store, "https://aid.example", stalled, 20)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect((await c.d.store.loadPending())!.candidates).toEqual([back.params]);
    expect(await finishPhantomReturn(back.requestId, back.params, c.ret())).toMatchObject({ kind: "phoenix-delegate", send: { status: "sent" } });
  });

  it("shareDirectResponse: no relay registration (disconnect) means no deposit; a failed deposit still lets the tab finish; another request is not touched", async () => {
    const relay = fakeRelay();
    const c = await connected(dbName(), relay);
    const url = await startPhantomDelegate("delegate", c.key, c.f.api, c.d, passkey);
    const back = returned(await c.ph.signTransaction(url));
    const pending = (await c.d.store.loadPending())!;
    const failing = (async () => new Response(JSON.stringify({ error: "이 요청에는 더 맡길 수 없습니다." }), { status: 409 })) as unknown as typeof fetch;
    expect(await shareDirectResponse(back.requestId, back.params, pending, c.d.store, "https://aid.example", failing)).toBe(false);
    expect(await shareDirectResponse(back.requestId, back.params, { id: "x".repeat(43), relayed: true }, c.d.store, "https://aid.example", failing)).toBe(false);
    expect(await finishPhantomReturn(back.requestId, back.params, c.ret())).toMatchObject({ kind: "phoenix-delegate", send: { status: "sent" } });
    // 해제는 중계에 등록하지 않으므로 맡기지 않는다
    const du = (await disconnectPhantom(c.d))!;
    const dback = returned(new URL(new URL(du).searchParams.get("redirect_link")!).toString());
    const never = (async () => expect.fail("no deposit for an unregistered request")) as unknown as typeof fetch;
    expect(await shareDirectResponse(dback.requestId, dback.params, (await c.d.store.loadPending())!, c.d.store, "https://aid.example", never)).toBeNull();
  });
});

describe("a new request replaces the previous one; the user can discard a waiting request (#119)", () => {
  it("a new order replaces a waiting order: its reservation is returned before the new one is reserved, its response is no longer used, and the same approval is not signed again", async () => {
    const c = await connected();
    const a = approvalFor(c.key, "apv_rep1");
    c.f.api.setApproval(a);
    const url = await startPhantomOrder(a, orderDeps(c), c.d);
    const oldBack = returned(await c.ph.signTransaction(url));
    // 같은 주문을 다시 누르면 막는다(기다리던 요청을 잃지 않게)
    await expect(startPhantomOrder(a, orderDeps(c), c.d)).rejects.toThrow(/이미 Phantom 서명을 기다리고/);
    expect((await c.d.store.loadPending())!.id).toBe(oldBack.requestId);
    // Phantom 세션을 풀지 못하면(이 기기의 봉인 키가 아님) 이전 요청과 예약은 그대로다
    const b = approvalFor(c.key, "apv_rep2");
    const otherKey = await newPhantomSealKey();
    await expect(startPhantomOrder(b, orderDeps(c), { ...c.d, store: { ...c.d.store, sealKey: async () => otherKey } })).rejects.toThrow(/풀지 못했습니다/);
    expect((await c.d.store.loadPending())!.id).toBe(oldBack.requestId);
    expect((await loadPhoenixLedger(c.name)).map((e) => [e.approval_id, e.notional_micro])).toEqual([["apv_rep1", "75000000"]]);
    // 새 주문: 이전 주문 요청을 버리고 예약을 돌려준 뒤 새로 예약한다
    c.f.api.setApproval(b);
    const url2 = await startPhantomOrder(b, orderDeps(c), c.d);
    expect((await loadPhoenixLedger(c.name)).map((e) => [e.approval_id, e.notional_micro])).toEqual([["apv_rep1", "0"], ["apv_rep2", "75000000"]]);
    // 이전 응답은 더 쓰지 않는다
    await expect(finishPhantomReturn(oldBack.requestId, oldBack.params, c.ret())).rejects.toThrow(/요청이 이 금고에 없습니다/);
    expect(c.f.submitted).toEqual([]);
    // 돌려받은 승인에는 다시 서명하지 않는다(새 승인 요청을 받아야 한다)
    c.f.api.setApproval(a);
    await expect(startPhantomOrder(a, orderDeps(c), c.d)).rejects.toThrow(/이미 서명을 시도했습니다/);
    // 위임·연결 요청도 기다리던 주문을 대체하고 예약을 돌려준다
    await startPhantomDelegate("revoke", c.key, c.f.api, c.d, passkey);
    expect((await c.d.store.loadPending())!.purpose.kind).toBe("phoenix-delegate");
    expect((await loadPhoenixLedger(c.name)).find((e) => e.approval_id === "apv_rep2")!.notional_micro).toBe("0");
    const cc = await connected();
    const o = approvalFor(cc.key, "apv_rep3");
    cc.f.api.setApproval(o);
    await startPhantomOrder(o, orderDeps(cc), cc.d);
    await startPhantomConnect(cc.d);
    expect((await cc.d.store.loadPending())!.method).toBe("connect");
    expect((await loadPhoenixLedger(cc.name)).map((e) => e.notional_micro)).toEqual(["0"]);
    void url2;
  });

  it("discard: an order request is dropped and its reservation returned in one step; a request another window already took is neither dropped nor refunded; discard and claim racing let only one side win", async () => {
    const c = await connected();
    const a = approvalFor(c.key, "apv_dis1");
    c.f.api.setApproval(a);
    const url = await startPhantomOrder(a, orderDeps(c), c.d);
    const back = returned(await c.ph.signTransaction(url));
    const id = (await c.d.store.loadPending())!.id;
    expect(await discardPhantomRequest(c.d.store, id)).toEqual({ discarded: true, refunded: "apv_dis1" });
    expect(await c.d.store.loadPending()).toBeNull();
    expect((await loadPhoenixLedger(c.name)).map((e) => e.notional_micro)).toEqual(["0"]);
    await expect(finishPhantomReturn(back.requestId, back.params, c.ret())).rejects.toThrow(/요청이 이 금고에 없습니다/);
    expect(c.f.submitted).toEqual([]);
    // 다른 창이 먼저 가져가(보내는 중) 버리지도 돌려주지도 않는다
    const b = approvalFor(c.key, "apv_dis2");
    c.f.api.setApproval(b);
    await startPhantomOrder(b, orderDeps(c), c.d);
    const idB = (await c.d.store.loadPending())!.id;
    expect(await c.d.store.claimPending(idB)).toBe(true);
    expect(await discardPhantomRequest(c.d.store, idB)).toEqual({ discarded: false, refunded: null });
    expect((await loadPhoenixLedger(c.name)).find((e) => e.approval_id === "apv_dis2")!.notional_micro).toBe("75000000");
    // 경합: 가져가기와 버리기 중 하나만 이긴다
    const e2 = approvalFor(c.key, "apv_dis3");
    c.f.api.setApproval(e2);
    await startPhantomOrder(e2, orderDeps(c), c.d);
    const idE = (await c.d.store.loadPending())!.id;
    const [claimed, dropped] = await Promise.all([c.d.store.claimPending(idE), discardPhantomRequest(c.d.store, idE)]);
    expect(Number(claimed) + Number(dropped.discarded)).toBe(1);
    expect((await loadPhoenixLedger(c.name)).find((e) => e.approval_id === "apv_dis3")!.notional_micro).toBe(claimed ? "75000000" : "0");
  });

  it("daily cap (300 USDC): a new order fits only because the replaced order's reservation is returned; one that still exceeds the cap is refused before anything changes and the waiting order stays", async () => {
    const c = await connected();
    // 다른 승인으로 오늘 225 USDC를 이미 썼다
    for (const id of ["apv_x1", "apv_x2", "apv_x3"]) await addPhoenixLedgerEntry({ approval_id: id, day: "2026-12-07", notional_micro: "75000000" }, "2026-12-07", c.name);
    const a = approvalFor(c.key, "apv_cap1");
    c.f.api.setApproval(a);
    await startPhantomOrder(a, orderDeps(c), c.d); // 225 + 75 = 300 (상한 그대로)
    // 새 주문 b: 이전 예약을 돌려받지 않으면 375로 넘는다. 대체하면 300으로 들어간다
    const b = approvalFor(c.key, "apv_cap2");
    c.f.api.setApproval(b);
    await startPhantomOrder(b, orderDeps(c), c.d);
    expect((await loadPhoenixLedger(c.name)).filter((e) => e.approval_id.startsWith("apv_cap")).map((e) => [e.approval_id, e.notional_micro])).toEqual([["apv_cap1", "0"], ["apv_cap2", "75000000"]]);
    // 다른 승인으로 75를 더 쓰면(300 + b 75) 대체해도 넘는다: 세션을 풀기 전에 막고 b는 그대로
    await addPhoenixLedgerEntry({ approval_id: "apv_x4", day: "2026-12-07", notional_micro: "75000000" }, "2026-12-07", c.name);
    const idB = (await c.d.store.loadPending())!.id;
    const e = approvalFor(c.key, "apv_cap3");
    c.f.api.setApproval(e);
    await expect(startPhantomOrder(e, orderDeps(c), { ...c.d, store: { ...c.d.store, sealKey: async () => expect.fail("no session opening over the cap") } })).rejects.toThrow(/하루/);
    expect((await c.d.store.loadPending())!.id).toBe(idB);
    expect((await loadPhoenixLedger(c.name)).find((x) => x.approval_id === "apv_cap2")!.notional_micro).toBe("75000000");
  });

  it("another window takes (sends) the waiting order between the review and the replacement: nothing is refunded and the cap is checked on the real ledger", async () => {
    const c = await connected();
    for (const id of ["apv_y1", "apv_y2", "apv_y3"]) await addPhoenixLedgerEntry({ approval_id: id, day: "2026-12-07", notional_micro: "75000000" }, "2026-12-07", c.name);
    const a = approvalFor(c.key, "apv_race1");
    c.f.api.setApproval(a);
    await startPhantomOrder(a, orderDeps(c), c.d); // 300 USDC
    const idA = (await c.d.store.loadPending())!.id;
    const b = approvalFor(c.key, "apv_race2");
    c.f.api.setApproval(b);
    // 검토 뒤 세션을 푸는 동안 다른 창이 a를 가져간다(보내는 중)
    const sealKey = async () => {
      expect(await c.d.store.claimPending(idA)).toBe(true);
      return c.d.store.sealKey();
    };
    await expect(startPhantomOrder(b, orderDeps(c), { ...c.d, store: { ...c.d.store, sealKey } })).rejects.toThrow(/하루/);
    const ledger = await loadPhoenixLedger(c.name);
    expect(ledger.find((e) => e.approval_id === "apv_race1")!.notional_micro).toBe("75000000");
    expect(ledger.find((e) => e.approval_id === "apv_race2")).toBeUndefined();
    expect(c.f.submitted).toEqual([]);
  });

  it("if the new request fails after replacing, the error says the previous request was dropped (its reservation returned)", async () => {
    const relay = fakeRelay();
    const c = await connected(dbName(), relay);
    const a = approvalFor(c.key, "apv_note1");
    c.f.api.setApproval(a);
    await startPhantomOrder(a, orderDeps(c), c.d);
    relay.fail = true;
    const b = approvalFor(c.key, "apv_note2");
    c.f.api.setApproval(b);
    await expect(startPhantomOrder(b, orderDeps(c), c.d)).rejects.toThrow(/가득.*이전 Phantom 요청은 새 요청으로 대체돼 버려졌습니다.*돌려줬고/);
    expect(await c.d.store.loadPending()).toBeNull();
    expect((await loadPhoenixLedger(c.name)).map((e) => [e.approval_id, e.notional_micro])).toEqual([["apv_note1", "0"]]);
    // 연결 시작도 같다
    relay.fail = false;
    const cc = await connected(dbName(), relay);
    const o = approvalFor(cc.key, "apv_note3");
    cc.f.api.setApproval(o);
    await startPhantomOrder(o, orderDeps(cc), cc.d);
    relay.fail = true;
    await expect(startPhantomConnect(cc.d)).rejects.toThrow(/가득.*이전 Phantom 요청은 새 요청으로 대체돼 버려졌습니다/);
  });

  it("checkPhantomArrival: a rejection alone is not an arrival (polling goes on); a replayed nonce is not an arrival; the real response is", async () => {
    const relay = fakeRelay();
    const c = await connected(dbName(), relay);
    const url = await startPhantomDelegate("delegate", c.key, c.f.api, c.d, passkey);
    const id = (await c.d.store.loadPending())!.id;
    relay.deposit(id, returned(await c.ph.signTransaction(url, "reject")).params);
    expect(await checkPhantomArrival(c.d, id)).toEqual({ state: "rejected", code: "4001" });
    // 이미 쓴 nonce의 응답은 도착으로 보지 않는다
    const real = returned(await c.ph.signTransaction(url));
    if (!("nonce" in real.params)) throw new Error("unexpected");
    await c.d.store.addSeenNonce(real.params.nonce as string);
    relay.deposit(id, real.params);
    expect((await checkPhantomArrival(c.d, id)).state).toBe("rejected");
    relay.deposit(id, returned(await c.ph.signTransaction(url)).params);
    expect(await checkPhantomArrival(c.d, id)).toEqual({ state: "arrived" });
  });

  it("checkPhantomArrival: an expired order request is cleaned up with its reservation returned", async () => {
    const c = await connected();
    const a = approvalFor(c.key, "apv_arr1");
    c.f.api.setApproval(a);
    await startPhantomOrder(a, orderDeps(c), c.d);
    const id = (await c.d.store.loadPending())!.id;
    c.d.clock.t = NOW + PHANTOM_PENDING_TTL_MS;
    expect(await checkPhantomArrival(c.d, id)).toEqual({ state: "gone", refunded: "apv_arr1" });
  });
});

describe("waiting screen checks the relay by itself (#119)", () => {
  const record = BINDING as unknown as VaultRecord;

  it("polls without a passkey; once the response arrived one tap finishes the connection, still without a passkey (#123)", async () => {
    const name = dbName();
    const relay = fakeRelay();
    const ph = await fakePhantom();
    const d = depsFor(name, relay);
    const url = await startPhantomConnect(d);
    const id = (await d.store.loadPending())!.id;
    const root = document.createElement("div");
    const unlocks: string[] = [];
    await renderPhantomReturn(root, () => {}, record, {} as PhoenixApi, relay, null, { store: d.store, unlock: async () => (unlocks.push("passkey"), PRF.slice()), table: null, now: d.now, base: BASE, pollMs: 5 });
    const status = () => root.querySelector("#phantom-wait-status")!.textContent ?? "";
    expect(status()).toMatch(/자동으로 확인/);
    // Phantom이 Chrome 탭(또는 Safari)으로 돌아가 그 탭이 중계에 맡긴다. 사용자는 아무것도 누르지 않는다
    relay.deposit(id, returned(ph.connect(url)).params);
    await waitFor(() => /도착했습니다/.test(status()));
    expect(unlocks).toEqual([]);
    (root.querySelector("#phantom-finish") as HTMLButtonElement).click();
    await waitFor(() => /Phantom을 연결했습니다/.test(root.textContent ?? ""));
    expect(unlocks).toEqual([]);
  });

  it("stops when another window finished the request; stops when the user left the screen", async () => {
    const name = dbName();
    const relay = fakeRelay();
    const d = depsFor(name, relay);
    await startPhantomConnect(d);
    const id = (await d.store.loadPending())!.id;
    const root = document.createElement("div");
    const opts = { store: d.store, unlock: async () => expect.fail("no passkey while polling"), table: null, now: d.now, base: BASE, pollMs: 5 };
    await renderPhantomReturn(root, () => {}, record, {} as PhoenixApi, relay, null, opts);
    expect(await d.store.claimPending(id)).toBe(true);
    await waitFor(() => !!root.querySelector("#phantom-gone"));
    // 다른 화면으로 가면 확인을 멈춘다(맡겨진 값을 받아 가지 않는다)
    await startPhantomConnect(d);
    const id2 = (await d.store.loadPending())!.id;
    const root2 = document.createElement("div");
    await renderPhantomReturn(root2, () => {}, record, {} as PhoenixApi, relay, null, opts);
    root2.replaceChildren(document.createElement("p"));
    await new Promise((r) => setTimeout(r, 30));
    relay.deposit(id2, { errorCode: "4001", errorMessage: "x" });
    await new Promise((r) => setTimeout(r, 30));
    expect(relay.reg.get(id2)).toHaveLength(1);
  });

  it("stops checking when the server no longer has the request (404, e.g. restarted) and tells the user to start again", async () => {
    const name = dbName();
    const relay = fakeRelay();
    const d = depsFor(name, relay);
    await startPhantomConnect(d);
    let takes = 0;
    const gone: PhantomRelayApi = {
      register: async () => {},
      take: async () => {
        takes += 1;
        throw new PhantomRelayError(404, "요청이 없거나 만료됐습니다.");
      },
    };
    const root = document.createElement("div");
    await renderPhantomReturn(root, () => {}, record, {} as PhoenixApi, gone, null, { store: d.store, unlock: async () => expect.fail("no passkey"), table: null, now: d.now, base: BASE, pollMs: 5 });
    expect(root.querySelector("#phantom-wait-status")!.textContent).toMatch(/처음부터 다시/);
    await new Promise((r) => setTimeout(r, 40));
    expect(takes).toBe(1);
  });

  it("a response returned to a browser tab says it was also handed to the vault app and can be finished here; the installed app says it came back to the app", async () => {
    const c = await connected();
    const url = await startPhantomDelegate("delegate", c.key, c.f.api, c.d, passkey);
    const back = returned(await c.ph.signTransaction(url));
    const base = { store: c.d.store, unlock: async () => PRF.slice(), table: c.table, now: c.d.now, base: BASE, pollMs: 0 };
    const where = async (o: { shared: boolean | null; inBrowserTab: boolean }) => {
      const root = document.createElement("div");
      await renderPhantomReturn(root, () => {}, record, c.f.api, null, back, { ...base, ...o });
      expect(root.querySelector("#phantom-wait-status")!.textContent).toMatch(/도착했습니다/);
      return root.querySelector("#phantom-return-where")!.textContent ?? "";
    };
    expect(await where({ shared: true, inBrowserTab: true })).toMatch(/금고 앱에도 넘겼으니.*이 탭에서 바로 마무리해도 됩니다.*먼저 마무리한 쪽만/);
    expect(await where({ shared: false, inBrowserTab: true })).toMatch(/넘기지 못했습니다/);
    expect(await where({ shared: true, inBrowserTab: false })).toBe("Phantom이 이 앱으로 돌려보낸 응답입니다.");
  });

  it("the discard button drops a waiting order and returns its reservation", async () => {
    const c = await connected();
    const a = approvalFor(c.key, "apv_ui1");
    c.f.api.setApproval(a);
    await startPhantomOrder(a, orderDeps(c), c.d);
    const root = document.createElement("div");
    await renderPhantomReturn(root, () => {}, record, c.f.api, null, null, { store: c.d.store, unlock: async () => expect.fail("no passkey to discard"), table: c.table, now: c.d.now, base: BASE, pollMs: 0 });
    const btn = root.querySelector("#phantom-discard") as HTMLButtonElement;
    expect(btn.textContent).toMatch(/예약한 하루 사용량/);
    btn.click();
    await waitFor(() => !!root.querySelector("#phantom-discarded"));
    expect(root.querySelector("#phantom-discarded")!.textContent).toMatch(/돌려줬습니다/);
    expect(await c.d.store.loadPending()).toBeNull();
    expect((await loadPhoenixLedger(c.name)).map((e) => e.notional_micro)).toEqual(["0"]);
  });

  it("the order finish screen shows what will be sent (real mode, market, side, size, limit price) above the single-passkey button (#123 review)", async () => {
    const c = await connected();
    const a = approvalFor(c.key, "apv_ui2");
    c.f.api.setApproval(a);
    await startPhantomOrder(a, orderDeps(c), c.d);
    const root = document.createElement("div");
    await renderPhantomReturn(root, () => {}, record, c.f.api, null, null, { store: c.d.store, unlock: async () => expect.fail("no passkey to show"), table: c.table, now: c.d.now, base: BASE, pollMs: 0 });
    const text = root.textContent ?? "";
    expect(text).toMatch(/실제 모드 · 메인넷 · 실제 자금/);
    const summary = root.querySelector("#phantom-order-summary")!.textContent ?? "";
    expect(summary).toContain(`${a.params.market}-PERP`);
    expect(summary).toContain(`${a.params.size} ${a.params.market}`);
    expect(summary).toContain(`${a.params.limit_price} USDC`);
    expect(summary).toMatch(a.params.side === "buy" ? /매수/ : /매도/);
    // 내용이 마무리 버튼보다 먼저 나온다
    const finish = root.querySelector("#phantom-finish")!;
    expect(root.querySelector("#phantom-order-summary")!.compareDocumentPosition(finish) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(finish.textContent).toBe("응답 확인 후 지문 한 번으로 보내기");
  });
});

describe("Android opens Phantom with an intent (#119, feedback 9)", () => {
  it("wraps only Phantom deep-link URLs on Android, keeping the same https URL and query; other devices and other URLs are unchanged", () => {
    const url = "https://phantom.com/ul/v1/signTransaction?dapp_encryption_public_key=abc&nonce=def&redirect_link=https%3A%2F%2Fvault.example%2Fapp%2F%3Fphantom_req%3Dxyz&payload=ghi";
    const intent = phantomLaunchUrl(url, "android");
    expect(intent).toBe(`intent://phantom.com/ul/v1/signTransaction?dapp_encryption_public_key=abc&nonce=def&redirect_link=https%3A%2F%2Fvault.example%2Fapp%2F%3Fphantom_req%3Dxyz&payload=ghi#Intent;scheme=https;package=${PHANTOM_ANDROID_PACKAGE};end`);
    expect(PHANTOM_ANDROID_PACKAGE).toBe("app.phantom");
    // intent 안의 주소는 원래 https 주소와 같다
    expect(`https://${intent.slice("intent://".length, intent.indexOf("#Intent;"))}`).toBe(url);
    expect(phantomLaunchUrl(url, "ios")).toBe(url);
    expect(phantomLaunchUrl(url, "desktop")).toBe(url);
    for (const other of ["https://phantom.com.evil.example/ul/v1/connect?x=1", "http://phantom.com/ul/v1/connect?x=1", "https://phantom.com/download", "https://phantom.com/ul/v1/connect?x=1#frag", "not a url"]) {
      expect(phantomLaunchUrl(other, "android")).toBe(other);
    }
  });
});
