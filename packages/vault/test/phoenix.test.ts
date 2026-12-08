import { describe, expect, it } from "vitest";
import {
  COMPUTE_BUDGET_PROGRAM_ID,
  LIGHTHOUSE_PROGRAM_ID,
  PHOENIX_DISCRIMINATORS,
  base58Decode,
  base58Encode,
  base64ToBytes,
  buildPhoenixDelegateMessage,
  bytesToBase64,
  compileLegacyMessage,
  decompileLegacyMessage,
  importPacificaSecret,
  parseLegacyMessage,
  parseTransaction,
  verifySignedTransaction,
  verifySolanaSignature,
  phoenixClientOrderId,
  phoenixHandoffChallenge,
  pubkeyBytes,
  serializeTransaction,
  verifyPhoenixOrderSubmission,
  type PhoenixMainnetTable,
  type PhoenixOrderApproval,
  type PhoenixSendResponse,
} from "@elysia-aid/shared";
import { discoverWalletStandard, signMainWalletTransaction, type MainWallet } from "../src/solana/wallet-standard.js";
import { describeChange, walletTransactionRequest, walletTransactionSignature } from "../src/solana/main-wallet.js";
import {
  approveOrder,
  createDelegateHandoff,
  describeHandoff,
  handoffMismatch,
  handoffUrl,
  parseHandoffHash,
  ledgerUsedToday,
  newPhoenixDelegateKey,
  planDelegate,
  reviewOrder,
  runDelegate,
  runHandoff,
  runReadProbe,
} from "../src/phoenix/flow.js";
import type { PhoenixApi, PhoenixHandoffApi } from "../src/phoenix/api.js";
import { openPhoenixPrivateKey, type PhoenixKeyBinding } from "../src/phoenix/sealed-key.js";
import { b64u } from "../src/b64.js";
import { memoryCleanupRecords, normalizeSizeInput } from "../src/arb-pair/cleanup-record.js";
import { addPhoenixLedgerEntry, loadPhoenixDelegateKey, loadPhoenixLedger, savePhoenixDelegateKey, type StoredPhoenixDelegateKey } from "../src/store.js";

/**
 * 이슈 #100: Phoenix 메인넷 소액 수동 주문 — 금고 쪽(지갑 트랜잭션 서명 재검증, 위임 키, 승인 검토, 승인 흐름).
 * 메인 지갑은 RFC 8032 7.1 공개 시험 벡터 키로 흉내 낸다(비밀값 아님). 서버·체인은 가짜다(메인넷을 부르지 않는다).
 */
const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
const MAIN_SECRET = "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb";
const dbName = () => `aid-vault-phoenix-test-${Math.random()}`;
const NOW = Date.parse("2026-12-07T03:00:00Z");
/** 시험용 패스키 PRF 출력과 금고 레코드 헤더(가짜 값, 비밀값 아님) */
const PRF = new Uint8Array(32).fill(7);
const BINDING: PhoenixKeyBinding = { user_id: "usr_test", credential_id: "cred_test_AAAA", prf_salt: b64u(new Uint8Array(32).fill(1)) };
const newKey = (authority: string, pda: number) => newPhoenixDelegateKey(authority, pda, PRF, BINDING);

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

/**
 * Phantom처럼 Lighthouse 명령을 덧붙인다(#117). ok: Assert 2개(실측 명령 3 → 5와 같은 모양).
 * writable: 두 번째 계정(주문이면 위임 키)을 쓰기 가능으로 참조(규칙 밖), new-writable: 쓰기 가능한 새 계정을 참조(규칙 밖)
 */
function addLighthouse(msg: Uint8Array, kind: "ok" | "writable" | "new-writable"): Uint8Array {
  const d = decompileLegacyMessage(msg);
  const keys = parseLegacyMessage(msg).accountKeys;
  const assertOn = (pubkey: string, isWritable: boolean) => ({ programId: LIGHTHOUSE_PROGRAM_ID, accounts: [{ pubkey, isSigner: false, isWritable }], data: Uint8Array.of(5, 0, 1, 2) });
  const extra =
    kind === "ok"
      ? [assertOn(d.feePayer, false), { programId: LIGHTHOUSE_PROGRAM_ID, accounts: [], data: Uint8Array.of(15, 0, 1) }]
      : kind === "writable"
        ? [assertOn(keys[1]!, true)]
        : [assertOn("SysvarC1ock11111111111111111111111111111111", true)];
  return compileLegacyMessage(d.feePayer, [...d.instructions, ...extra], d.recentBlockhash);
}

/** 트랜잭션 서명을 하는 Wallet Standard 지갑 흉내. tamper: 메시지를 바꿔 서명 / 서명을 깨뜨림 / Lighthouse 덧붙임(규칙 안·밖) */
async function fakeTxWallet(opts: { tamper?: "message" | "signature" | "lighthouse" | "lighthouse-writable" | "lighthouse-new-writable"; noTx?: boolean } = {}) {
  const s = await importPacificaSecret(hex(MAIN_SECRET));
  const account = { address: s.publicKey, publicKey: base58Decode(s.publicKey), chains: ["solana:mainnet"], features: ["solana:signMessage", ...(opts.noTx ? [] : ["solana:signTransaction"])] };
  const seen: Uint8Array[] = [];
  const features: Record<string, unknown> = {
    "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
    "solana:signMessage": { version: "1.0.0", signMessage: async () => [] },
  };
  if (!opts.noTx) {
    features["solana:signTransaction"] = {
      version: "1.0.0",
      signTransaction: async ({ transaction, chain }: { transaction: Uint8Array; chain?: string }) => {
        expect(chain).toBe("solana:mainnet");
        seen.push(transaction);
        const t = parseTransaction(transaction);
        // 지갑에는 서명 칸이 빈 트랜잭션만 간다(금고 위임 키 서명을 넘기지 않음)
        expect(t.signatures.every((x) => x.every((b) => b === 0))).toBe(true);
        let msg = t.message;
        if (opts.tamper === "message") msg = compileLegacyMessage(s.publicKey, [{ programId: "ComputeBudget111111111111111111111111111111", accounts: [], data: Uint8Array.of(3, 1, 0, 0, 0, 0, 0, 0, 0) }], t.parsed.recentBlockhash);
        if (opts.tamper === "lighthouse") msg = addLighthouse(msg, "ok");
        if (opts.tamper === "lighthouse-writable") msg = addLighthouse(msg, "writable");
        if (opts.tamper === "lighthouse-new-writable") msg = addLighthouse(msg, "new-writable");
        const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, s.privateKey, new Uint8Array(msg)));
        if (opts.tamper === "signature") sig[0]! ^= 1;
        const keys = parseLegacyMessage(msg).accountKeys;
        const sigs = opts.tamper === "message" ? [sig] : t.signatures.map((x, i) => (keys[i] === s.publicKey ? sig : x));
        return [{ signedTransaction: serializeTransaction(sigs, msg) }];
      },
    };
  }
  const wallet = { version: "1.0.0", name: "테스트 지갑", icon: "data:image/svg+xml;base64,AAAA", chains: ["solana:mainnet"], accounts: [], features };
  const d = discoverWalletStandard(window, () => {});
  window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: ({ register }: { register: (w: unknown) => void }) => register(wallet) }));
  const w: MainWallet = await d.connectors().at(-1)!.connect();
  d.stop();
  return { w, address: s.publicKey, seen };
}

function traderData(authority: string, positionAuthority: string, pda: number, bits = 2): string {
  const b = new Uint8Array(256);
  b.set(PHOENIX_DISCRIMINATORS.traderAccount, 0);
  b.set(pubkeyBytes(authority), 56);
  new DataView(b.buffer).setUint32(116, bits, true);
  b.set(pubkeyBytes(positionAuthority), 120);
  b[154] = pda;
  return bytesToBase64(b);
}

function approvalFor(key: StoredPhoenixDelegateKey, over: Partial<PhoenixOrderApproval["params"]> = {}, id = "apv_phx1"): PhoenixOrderApproval {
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
    params: { market: "SOL", side: "buy", size: "0.5", limit_price: "150", time_in_force: "IOC", reduce_only: false, client_order_id: phoenixClientOrderId(id), ...over },
  };
}

/** 가짜 서버: 체인 값을 기록하고, 받은 트랜잭션을 서버와 같은 shared 함수로 재검증한다 */
function fakeApi(table: PhoenixMainnetTable, account: () => string | null) {
  const calls: string[] = [];
  const ctx = { recent_blockhash: "", slot: "300000000" };
  let approval: PhoenixOrderApproval | null = null;
  const api: PhoenixApi & { setApproval(a: PhoenixOrderApproval): void; submitted: string[]; handoffSwap?: string } = {
    submitted: [],
    setApproval(a) {
      approval = a;
    },
    async info() {
      throw new Error("unused");
    },
    async probe() {
      calls.push("probe");
      return { trader_account: account() };
    },
    async delegatePrepare(req) {
      calls.push(`delegatePrepare:${req.new_position_authority}`);
      ctx.recent_blockhash = await sha("bh-delegate");
      return { flow_id: "pdl_1", recent_blockhash: ctx.recent_blockhash };
    },
    async delegateSubmit(_flow, tx) {
      calls.push("delegateSubmit");
      api.submitted.push(tx);
      return { status: "sent" };
    },
    // 서버 역할: 위임 내용을 묶은 challenge. handoffSwap이 있으면 탈취된 서버처럼 다른 위임 키로 challenge를 만든다
    async delegateHandoffOptions(req) {
      calls.push(`delegateHandoffOptions:${req.new_position_authority}`);
      const nonce = "n".repeat(43);
      const bound = api.handoffSwap ? { ...req, new_position_authority: api.handoffSwap } : req;
      return { flow_id: "f".repeat(43), nonce, options: { challenge: await phoenixHandoffChallenge(nonce, bound) } };
    },
    async delegateHandoff(req) {
      calls.push(`delegateHandoff:${req.response.id}`);
      return { code: "c".repeat(43), expires_at: "2026-12-07T03:10:00.000Z" };
    },
    async pending() {
      return approval ? [approval] : [];
    },
    async context() {
      calls.push("context");
      ctx.recent_blockhash = await sha("bh-order");
      return { ...ctx, trader_account: account() };
    },
    async submit(id, tx): Promise<PhoenixSendResponse> {
      calls.push("submit");
      api.submitted.push(tx);
      const v = await verifyPhoenixOrderSubmission(tx, approval!, ctx, table);
      expect(id).toBe(approval!.approval_id);
      return v.ok ? { status: "sent", tx_signature: v.txSignature } : { status: "rejected_by_server", detail: v.reason };
    },
    async reject() {},
  };
  return { api, calls };
}

describe("main wallet transaction signing (#100)", () => {
  it("takes only the wallet's own signature over the exact message; a changed message or bad signature is refused", async () => {
    const { w, address, seen } = await fakeTxWallet();
    const msg = compileLegacyMessage(address, [{ programId: await sha("prog"), accounts: [], data: Uint8Array.of(1) }], await sha("bh"));
    const signed = await signMainWalletTransaction(w, msg);
    expect(signed.signature.length).toBe(64);
    expect(signed.message).toEqual(msg);
    expect(signed.added).toBe(0);
    expect(seen.length).toBe(1);
    for (const [tamper, err] of [["message", /내용을 바꿔/], ["signature", /검증되지 않습니다/]] as const) {
      const t = await fakeTxWallet({ tamper });
      await expect(signMainWalletTransaction(t.w, msg)).rejects.toThrow(err);
    }
    const noTx = await fakeTxWallet({ noTx: true });
    expect(noTx.w.signTransaction).toBeUndefined();
    await expect(signMainWalletTransaction(noTx.w, msg)).rejects.toThrow(/지원하지 않습니다/);
    // 지갑이 서명자가 아닌 메시지
    const other = compileLegacyMessage(await sha("someone"), [], await sha("bh"));
    await expect(signMainWalletTransaction(w, other)).rejects.toThrow(/서명자가 아닙니다/);
  });

  it("two-step form for wallets that leave the page (deep link, #104): request bytes out, signed tx back, same checks", async () => {
    const { w, address } = await fakeTxWallet();
    const msg = compileLegacyMessage(address, [{ programId: await sha("prog"), accounts: [], data: Uint8Array.of(1) }], await sha("bh"));
    const req = walletTransactionRequest(msg, address);
    expect(parseTransaction(req).signatures.every((s) => s.every((b) => b === 0))).toBe(true);
    // 페이지를 떠났다 돌아왔다고 치고, 지갑이 서명한 트랜잭션만 받아 검증한다
    const signed = await w.signTransaction!(req);
    const sig = await walletTransactionSignature(msg, address, signed);
    expect(sig).toEqual(await signMainWalletTransaction(w, msg));
    const tampering = await fakeTxWallet({ tamper: "message" });
    await expect(walletTransactionSignature(msg, address, await tampering.w.signTransaction!(req))).rejects.toThrow(/내용을 바꿔/);
    const stranger = await sha("not-a-signer");
    expect(() => walletTransactionRequest(msg, stranger)).toThrow(/서명자가 아닙니다/);
  });

  it("Lighthouse added by the wallet (#117): accepted within the shared rule, signature checked over the wallet's message; anything else is refused with what changed", async () => {
    const { address } = await fakeTxWallet();
    const msg = compileLegacyMessage(address, [{ programId: await sha("prog"), accounts: [{ pubkey: await sha("acct"), isSigner: false, isWritable: true }], data: Uint8Array.of(1) }], await sha("bh"));
    const lh = await fakeTxWallet({ tamper: "lighthouse" });
    // 허용은 호출하는 쪽이 명시한다(기본은 바이트 완전 일치)
    await expect(signMainWalletTransaction(lh.w, msg)).rejects.toThrow(/바뀐 메시지를 받지 않음: 허용된 Lighthouse 추가 2개: AssertAccountInfo, AssertSysvarClock/);
    // 추가 0개라도 바이트가 다르면(계정 순서만 바꿈) 기본은 거부, 허용 옵션이면 같은 의미라 통과
    const ours = compileLegacyMessage(address, [{ programId: await sha("prog"), accounts: [{ pubkey: await sha("a1"), isSigner: false, isWritable: true }, { pubkey: await sha("a2"), isSigner: false, isWritable: true }], data: Uint8Array.of(1) }], await sha("bh"));
    const p = parseLegacyMessage(ours);
    const reordered = ours.slice();
    // 계정 키 두 개(1번·2번)의 자리를 바꾸고 명령의 계정 번호도 맞춘다(같은 의미, 다른 바이트)
    const keyAt = (i: number) => 4 + 32 * i;
    reordered.set(ours.subarray(keyAt(2), keyAt(3)), keyAt(1));
    reordered.set(ours.subarray(keyAt(1), keyAt(2)), keyAt(2));
    const ixAccounts = keyAt(p.accountKeys.length) + 32 + 1 + 1 + 1;
    reordered[ixAccounts] = 2;
    reordered[ixAccounts + 1] = 1;
    const swapSigner = async (m: Uint8Array) => {
      const s = await importPacificaSecret(hex(MAIN_SECRET));
      const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, s.privateKey, new Uint8Array(m)));
      return serializeTransaction([sig], m);
    };
    expect(parseLegacyMessage(reordered).instructions[0]!.accounts.map((i) => parseLegacyMessage(reordered).accountKeys[i])).toEqual(p.instructions[0]!.accounts.map((i) => p.accountKeys[i]));
    await expect(walletTransactionSignature(ours, address, await swapSigner(reordered))).rejects.toThrow(/바뀐 메시지를 받지 않음: 계정 순서·인코딩 바뀜/);
    expect((await walletTransactionSignature(ours, address, await swapSigner(reordered), { allowWalletAdditions: true })).added).toBe(0);
    const signed = await signMainWalletTransaction(lh.w, msg, { allowWalletAdditions: true });
    expect(signed.added).toBe(2);
    expect(signed.message).not.toEqual(msg);
    expect(parseLegacyMessage(signed.message).instructions.map((i) => i.programId).slice(-2)).toEqual([LIGHTHOUSE_PROGRAM_ID, LIGHTHOUSE_PROGRAM_ID]);
    expect(await verifySolanaSignature(address, signed.message, signed.signature)).toBe(true);
    expect(describeChange(msg, signed.message)).toMatch(/허용된 Lighthouse 추가 2개: AssertAccountInfo, AssertSysvarClock/);
    // 쓰기 가능한 새 계정을 참조하는 Lighthouse(규칙 밖)는 거부하고 이유를 보여 준다
    const bad = await fakeTxWallet({ tamper: "lighthouse-new-writable" });
    await expect(signMainWalletTransaction(bad.w, msg, { allowWalletAdditions: true })).rejects.toThrow(/내용을 바꿔.*쓰기 가능한 새 계정/);
    // 우선 수수료 명령으로 바꾼 메시지: 무엇이 다른지 보여 준다
    const tampering = await fakeTxWallet({ tamper: "message" });
    await expect(signMainWalletTransaction(tampering.w, msg)).rejects.toThrow(/내용을 바꿔.*명령 내용·순서 바뀜|내용을 바꿔.*ComputeBudget/);
  });
});

describe("Phoenix delegate key and order approval (#100)", () => {
  it("delegate key lives only inside the passkey envelope: stored sealed, opened non-extractable only with this vault's PRF", async () => {
    const { address } = await fakeTxWallet();
    const k = await newPhoenixDelegateKey(address, 0, PRF, BINDING, new Date(NOW));
    // 저장 형태에 개인키 CryptoKey가 없다(봉투 밖에 두지 않음)
    expect("privateKey" in k).toBe(false);
    expect(k.sealed).toMatchObject({ v: 1, credential_id: BINDING.credential_id });
    const name = dbName();
    await savePhoenixDelegateKey(k, name);
    const loaded = (await loadPhoenixDelegateKey(name))!;
    expect(loaded).toMatchObject({ publicKey: k.publicKey, authority: address, trader_pda_index: 0, network: "mainnet" });
    // 같은 PRF로 풀면 추출 불가 서명 키이고, 저장된 공개키로 검증된다
    const opened = await openPhoenixPrivateKey(loaded, PRF, BINDING);
    expect(opened.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("pkcs8", opened)).rejects.toThrow();
    // 다른 PRF(다른 패스키), 다른 금고 레코드, 바뀐 공개 정보, 다른 키의 암호문이면 풀리지 않는다
    await expect(openPhoenixPrivateKey(loaded, new Uint8Array(32).fill(8), BINDING)).rejects.toThrow(/풀지 못했습니다/);
    await expect(openPhoenixPrivateKey(loaded, PRF, { ...BINDING, user_id: "usr_other" })).rejects.toThrow(/풀지 못했습니다/);
    await expect(openPhoenixPrivateKey(loaded, PRF, { ...BINDING, credential_id: "cred_other" })).rejects.toThrow(/봉인되지 않았습니다/);
    await expect(openPhoenixPrivateKey({ ...loaded, trader_pda_index: 1 }, PRF, BINDING)).rejects.toThrow(/풀지 못했습니다/);
    const other = await newKey(address, 0);
    await expect(openPhoenixPrivateKey({ ...loaded, sealed: other.sealed }, PRF, BINDING)).rejects.toThrow(/풀지 못했습니다/);
    // 봉투 밖 키(예전 형태)는 저장하지 않고, 저장돼 있어도 읽지 않는다
    const plain = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign"])) as CryptoKeyPair;
    await expect(savePhoenixDelegateKey({ ...k, privateKey: plain.privateKey } as unknown as StoredPhoenixDelegateKey, name)).rejects.toThrow(/봉인한 형태로만/);
    // 트레이더 계정은 0번만(#123: Phoenix는 지갑당 계정 0번만 지원)
    for (const pda of [1, 2, 255, 256, -1]) await expect(newPhoenixDelegateKey(address, pda, PRF, BINDING)).rejects.toThrow(/0번/);
  });

  it("trader account other than 0 is refused (#123): review blocks the order, delegate and PC delegation do not start", async () => {
    const table = await fakeTable();
    const { w, address } = await fakeTxWallet();
    const key = await newKey(address, 0);
    // 예전에 1번으로 만든 키와 그 키의 요청(서로는 맞지만 0번이 아님)
    const oldKey = { ...key, trader_pda_index: 1 };
    const rev = reviewOrder(approvalFor(oldKey), oldKey, table, [], NOW)!;
    expect(rev.problems.join()).toMatch(/트레이더 계정 번호 1.*0번/);
    const { api, calls } = fakeApi(table, () => null);
    await expect(runDelegate(planDelegate("delegate", oldKey), oldKey, w, api)).rejects.toThrow(/0번/);
    await expect(createDelegateHandoff("delegate", oldKey, api, async () => expect.fail("no passkey"))).rejects.toThrow(/0번/);
    expect(calls).toEqual([]);
    // PC 주소 조각도 0번만 읽는다
    expect(parseHandoffHash(`#/phoenix-pc/${"A".repeat(43)}/${key.publicKey}/1`)).toBeNull();
    expect(parseHandoffHash(`#/phoenix-pc/${"A".repeat(43)}/${key.publicKey}/0`)).not.toBeNull();
  });

  it("review shows real mode · mainnet and refuses requests that do not match this vault's key, the table or the vault's own daily count", async () => {
    const table = await fakeTable();
    const { address } = await fakeTxWallet();
    const key = await newKey(address, 0);
    const a = approvalFor(key);
    const ok = reviewOrder(a, key, table, [], NOW)!;
    expect(ok.problems).toEqual([]);
    expect(ok.lines[0]![1]).toMatch(/실제 모드 · Solana 메인넷 · 실제 자금/);
    expect(ok.notionalMicro).toBe(75_000_000n);
    expect(reviewOrder({ ...a, delegate: address }, key, table, [], NOW)!.problems.join()).toMatch(/위임 키가 이 금고/);
    expect(reviewOrder(a, key, null, [], NOW)!.problems.join()).toMatch(/표가 비어/);
    expect(reviewOrder(approvalFor(key, { size: "1", limit_price: "100.001" }), key, table, [], NOW)!.problems.join()).toMatch(/주문당/);
    const used = [{ approval_id: "apv_x", day: "2026-12-07", notional_micro: "250000000" }, { approval_id: "apv_y", day: "2026-12-06", notional_micro: "100000000" }];
    expect(ledgerUsedToday(used, NOW)).toBe(250_000_000n);
    expect(reviewOrder(a, key, table, used, NOW)!.problems.join()).toMatch(/하루/);
    // 매도는 지정가가 1틱이어도 수량 × 표의 기준가 상한(200)으로 센다 → 0.5개 = 100 USDC, 오늘 250이면 막힌다
    const sell = reviewOrder(approvalFor(key, { side: "sell", size: "0.5", limit_price: "0.001" }), key, table, [], NOW)!;
    expect(sell.problems).toEqual([]);
    expect(sell.notionalMicro).toBe(100_000_000n);
    expect(sell.lines.find((l) => l[0] === "상한에 넣는 금액")![1]).toMatch(/기준가 상한/);
    expect(reviewOrder(approvalFor(key, { side: "sell", size: "0.5", limit_price: "0.001" }), key, table, used, NOW)!.problems.join()).toMatch(/하루/);
    expect(reviewOrder({ ...a, params: { ...a.params, time_in_force: "GTC" } }, key, table, [], NOW)).toBeNull();
  });

  it("arbitrage cleanup order (#170 ops review): shows 'cleanup size = confirmed filled size (of the leg size)' and refuses a size, reduce-only or leg size that does not match", async () => {
    const table = await fakeTable();
    const { address } = await fakeTxWallet();
    const key = await newKey(address, 0);
    const info = { arb_id: "arb_0000000000000001", pair_kind: "open" as const, leg_size: "0.5", filled_size: "0.2" };
    // 사람이 이 기기에서 0.2를 넣고 요청한 정리(승인 ID apv_phx1)
    const recs = memoryCleanupRecords();
    recs.put({ approval_id: "apv_phx1", venue: "phoenix", filled_size: "0.2", at_ms: NOW });
    const order = (over: Partial<PhoenixOrderApproval["params"]> = {}) => approvalFor(key, { side: "sell", size: "0.2", limit_price: "100", reduce_only: true, ...over });
    const ok = reviewOrder({ ...order(), arb_cleanup: info }, key, table, [], NOW, recs)!;
    expect(ok.problems).toEqual([]);
    expect(ok.lines.find((l) => l[0] === "아비트리지 정리 수량")![1]).toBe("정리 수량 = 이 금고에 넣은 체결 수량 0.2 SOL (다리 수량 0.5 SOL 중)");
    const bad = (over: Partial<PhoenixOrderApproval["params"]>, i: typeof info | null = info, r = recs) =>
      reviewOrder({ ...order(over), ...(i ? { arb_cleanup: i } : {}) }, key, table, [], NOW, r)!.problems.join();
    // 서버가 다리 수량 전체(0.5)로 만든 주문은 서명하지 않는다
    expect(bad({ size: "0.5" })).toMatch(/주문 수량이 확인한 체결 수량과 다릅니다/);
    expect(bad({ reduce_only: false })).toMatch(/reduce-only가 아닙니다/);
    expect(bad({}, { ...info, leg_size: "0.1" })).toMatch(/다리 수량보다 많습니다/);
    // 리뷰 중간: 탈취된 서버가 정보·주문을 다리 수량 전체로 맞춰 보내도 이 기기에 넣은 0.2와 달라 막힌다
    expect(bad({ size: "0.5" }, { ...info, filled_size: "0.5" })).toMatch(/이 금고에 넣은 수량과 다릅니다/);
    // 정리 정보를 빼고 보내도 기록이 있으므로 막힌다
    expect(bad({}, null)).toMatch(/정리 정보를 빼고/);
    // 이 기기에서 요청하지 않은 정리 정보는 막는다
    expect(bad({}, info, memoryCleanupRecords())).toMatch(/이 기기에서 요청한 정리가 아닙니다/);
    // 닫기 쌍의 닫기 다리 다시 내기는 문구가 다르다(리뷰 낮음)
    const close = reviewOrder({ ...order(), arb_cleanup: { ...info, pair_kind: "close" } }, key, table, [], NOW, recs)!;
    expect(close.lines.find((l) => l[0] === "아비트리지 닫기 다리 다시 내기")![1]).toBe("다시 낼 닫기 수량 = 이 금고에 넣은 남은 수량 0.2 SOL (다리 수량 0.5 SOL 중)");
    // 정리 정보도 기록도 없는 보통 주문에는 그 줄이 없다
    const plain = reviewOrder(approvalFor(key, {}, "apv_plain"), key, table, [], NOW, recs)!;
    expect(plain.problems).toEqual([]);
    expect(plain.lines.some((l) => l[0] === "아비트리지 정리 수량")).toBe(false);
    // 입력 정규화(리뷰 낮음): 표기만 다른 값은 받고, 숫자가 아니면 null
    expect([" 0.20 ", ".5", "1.", "007", "0.000"].map(normalizeSizeInput)).toEqual(["0.2", "0.5", "1", "7", "0"]);
    expect(["", ".", "abc", "-1", "1e3", "1.2.3"].map(normalizeSizeInput)).toEqual([null, null, null, null, null, null]);
  });

  it("approve: passkey first, then chain values, R1, vault-built tx signed by the delegate key and the main wallet → the server re-check passes", async () => {
    const table = await fakeTable();
    const { w, address } = await fakeTxWallet();
    const key = await newKey(address, 0);
    const { api, calls } = fakeApi(table, () => traderData(address, key.publicKey, 0));
    const a = approvalFor(key);
    api.setApproval(a);
    const name = dbName();
    const order: string[] = [];
    const r = await approveOrder(a, {
      api,
      wallet: w,
      key,
      table,
      ledger: () => loadPhoenixLedger(name),
      addLedger: (e, today) => addPhoenixLedgerEntry(e, today, name),
      unlock: async () => (order.push("passkey"), PRF.slice()),
      binding: BINDING,
      now: () => NOW,
    });
    expect(r.send.status).toBe("sent");
    expect(r.lastValidSlot).toBe("300000150");
    expect(order).toEqual(["passkey"]);
    expect(calls).toEqual(["context", "submit"]);
    const tx = parseTransaction(base64ToBytes(api.submitted[0]!));
    expect(tx.parsed.accountKeys.slice(0, 2)).toEqual([address, key.publicKey]);
    // 우선 수수료(Compute Budget) 2개 + Phoenix 주문 1개(#114)
    expect(tx.parsed.instructions.length).toBe(3);
    expect(tx.parsed.instructions.slice(0, 2).map((i) => i.programId)).toEqual([COMPUTE_BUDGET_PROGRAM_ID, COMPUTE_BUDGET_PROGRAM_ID]);
    expect(await loadPhoenixLedger(name)).toEqual([{ approval_id: "apv_phx1", day: "2026-12-07", notional_micro: "75000000" }]);
  });

  it("approve: one at a time, the daily count is reserved before signing, and the same request is not signed twice", async () => {
    const table = await fakeTable();
    const { w, address } = await fakeTxWallet();
    const key = await newKey(address, 0);
    const name = dbName();
    const deps = (api: PhoenixApi, wait: () => Promise<void> = async () => {}) => ({
      api,
      wallet: w,
      key,
      table,
      ledger: () => loadPhoenixLedger(name),
      addLedger: (e: Parameters<typeof addPhoenixLedgerEntry>[0], today: string) => addPhoenixLedgerEntry(e, today, name),
      unlock: async () => (await wait(), PRF.slice()),
      binding: BINDING,
      now: () => NOW,
    });
    // 첫 승인이 생체 인증에서 기다리는 동안 두 번째 승인은 거부된다
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const a1 = approvalFor(key, { size: "1", limit_price: "100" }, "apv_c1");
    const f1 = fakeApi(table, () => traderData(address, key.publicKey, 0));
    f1.api.setApproval(a1);
    const first = approveOrder(a1, deps(f1.api, () => gate));
    const a2 = approvalFor(key, { size: "1", limit_price: "100" }, "apv_c2");
    const f2 = fakeApi(table, () => traderData(address, key.publicKey, 0));
    f2.api.setApproval(a2);
    await expect(approveOrder(a2, deps(f2.api))).rejects.toThrow(/처리하고 있습니다/);
    release();
    expect((await first).send.status).toBe("sent");
    // 같은 요청을 다시 서명하지 않는다
    await expect(approveOrder(a1, deps(f1.api))).rejects.toThrow(/이미 서명을 시도/);
    // 서명 전 단계에서 실패해도(R1) 예약은 남는다 → 하루 300을 넘는 세 번째·네 번째는 막힌다
    const bad = fakeApi(table, () => traderData(address, address, 0));
    const a3 = approvalFor(key, { size: "1", limit_price: "100" }, "apv_c3");
    bad.api.setApproval(a3);
    await expect(approveOrder(a3, deps(bad.api))).rejects.toThrow(/R1/);
    const a4 = approvalFor(key, { size: "1", limit_price: "100" }, "apv_c4");
    f2.api.setApproval(a4);
    expect((await approveOrder(a4, deps(f2.api))).send.status).toBe("sent");
    const a5 = approvalFor(key, { size: "0.01", limit_price: "1" }, "apv_c5");
    f2.api.setApproval(a5);
    await expect(approveOrder(a5, deps(f2.api))).rejects.toThrow(/하루/);
    expect(ledgerUsedToday(await loadPhoenixLedger(name), NOW)).toBe(300_000_000n);
  });

  it("approve refuses without sending: passkey cancelled, R1 failed (other delegate), wallet changed the transaction", async () => {
    const table = await fakeTable();
    const { w, address } = await fakeTxWallet();
    const key = await newKey(address, 0);
    const a = approvalFor(key);
    const base = (api: PhoenixApi, wallet: MainWallet, unlock: () => Promise<BufferSource> = async () => PRF.slice()) => ({
      api,
      wallet,
      key,
      table,
      ledger: async () => [],
      addLedger: async () => {},
      unlock,
      binding: BINDING,
      now: () => NOW,
    });

    const f1 = fakeApi(table, () => traderData(address, key.publicKey, 0));
    f1.api.setApproval(a);
    await expect(approveOrder(a, base(f1.api, w, async () => { throw new DOMException("x", "NotAllowedError"); }))).rejects.toThrow();
    expect(f1.calls).toEqual([]);
    // 다른 패스키의 PRF로는 위임 키가 풀리지 않아 아무것도 부르지 않는다
    await expect(approveOrder(a, base(f1.api, w, async () => new Uint8Array(32).fill(9)))).rejects.toThrow(/풀지 못했습니다/);
    expect(f1.calls).toEqual([]);

    const f2 = fakeApi(table, () => traderData(address, address, 0));
    f2.api.setApproval(a);
    await expect(approveOrder(a, base(f2.api, w))).rejects.toThrow(/R1/);
    expect(f2.calls).toEqual(["context"]);

    const f3 = fakeApi(table, () => traderData(address, key.publicKey, 0));
    f3.api.setApproval(a);
    const tampering = await fakeTxWallet({ tamper: "message" });
    await expect(approveOrder(a, base(f3.api, tampering.w))).rejects.toThrow(/내용을 바꿔/);
    expect(f3.calls).toEqual(["context"]);
    expect(f3.api.submitted).toEqual([]);
  });

  it("approve with a wallet that adds Lighthouse (#117): the wallet signs first, the delegate key signs the wallet's message M', the server re-check passes", async () => {
    const table = await fakeTable();
    const { w, address, seen } = await fakeTxWallet({ tamper: "lighthouse" });
    const key = await newKey(address, 0);
    const { api, calls } = fakeApi(table, () => traderData(address, key.publicKey, 0));
    const a = approvalFor(key, {}, "apv_lh1");
    api.setApproval(a);
    const r = await approveOrder(a, { api, wallet: w, key, table, ledger: async () => [], addLedger: async () => {}, unlock: async () => PRF.slice(), binding: BINDING, now: () => NOW });
    expect(r.send.status).toBe("sent");
    expect(calls).toEqual(["context", "submit"]);
    // 지갑에는 서명 칸이 빈 M만 갔다(위임 키 서명은 지갑 뒤)
    expect(seen.length).toBe(1);
    const tx = parseTransaction(base64ToBytes(api.submitted[0]!));
    // 명령 3 → 5(Compute Budget 2 + Phoenix 1 + Lighthouse 2)
    expect(tx.parsed.instructions.map((i) => i.programId).slice(-2)).toEqual([LIGHTHOUSE_PROGRAM_ID, LIGHTHOUSE_PROGRAM_ID]);
    expect(tx.parsed.instructions.length).toBe(5);
    expect(tx.parsed.accountKeys.slice(0, 2)).toEqual([address, key.publicKey]);
    // 두 서명 모두 지갑이 서명한 메시지(M')에 대한 것이다
    expect(await verifySolanaSignature(address, tx.message, tx.signatures[0]!)).toBe(true);
    expect(await verifySolanaSignature(key.publicKey, tx.message, tx.signatures[1]!)).toBe(true);
    expect(await verifySolanaSignature(key.publicKey, parseTransaction(seen[0]!).message, tx.signatures[1]!)).toBe(false);
  });

  it("approve refuses a wallet whose Lighthouse makes the delegate key writable (#117): the delegate key does not sign, nothing is sent", async () => {
    const table = await fakeTable();
    const { w, address } = await fakeTxWallet({ tamper: "lighthouse-writable" });
    const key = await newKey(address, 0);
    const { api, calls } = fakeApi(table, () => traderData(address, key.publicKey, 0));
    const a = approvalFor(key, {}, "apv_lh2");
    api.setApproval(a);
    await expect(approveOrder(a, { api, wallet: w, key, table, ledger: async () => [], addLedger: async () => {}, unlock: async () => PRF.slice(), binding: BINDING, now: () => NOW })).rejects.toThrow(/내용을 바꿔.*계정 권한 바뀜/);
    expect(calls).toEqual(["context"]);
    expect(api.submitted).toEqual([]);
  });

  it("delegate with a wallet that adds Lighthouse (signTransaction fallback, #117): sent with the wallet's message, same rule as the server", async () => {
    const table = await fakeTable();
    const { w, address } = await fakeTxWallet({ tamper: "lighthouse" });
    const key = await newKey(address, 0);
    const { api } = fakeApi(table, () => null);
    expect((await runDelegate(planDelegate("delegate", key), key, w, api)).status).toBe("sent");
    const tx = parseTransaction(base64ToBytes(api.submitted[0]!));
    expect(tx.parsed.instructions.length).toBe(5);
    const { message } = buildPhoenixDelegateMessage({ authority: address, trader_pda_index: 0, new_position_authority: key.publicKey, recent_blockhash: await sha("bh-delegate") });
    const v = await verifySignedTransaction(api.submitted[0]!, { message, signers: [address] }, [], { allowWalletAdditions: true });
    expect(v.ok && v.walletAdded).toBe(2);
  });

  it("delegate and revoke: the vault builds DelegateTrader, the main wallet signs it; probe R1·R2 reads the trader account", async () => {
    const table = await fakeTable();
    const { w, address } = await fakeTxWallet();
    const key = await newKey(address, 0);
    let acct: string | null = null;
    const { api, calls } = fakeApi(table, () => acct);
    const plan = planDelegate("delegate", key);
    expect(plan.lines.map((l) => l[0])).toContain("새 위임 키");
    expect((await runDelegate(plan, key, w, api)).status).toBe("sent");
    const tx = parseTransaction(base64ToBytes(api.submitted[0]!));
    expect(tx.parsed.numSigners).toBe(1);
    expect(tx.parsed.accountKeys.at(-1) === key.publicKey || tx.parsed.accountKeys.includes(key.publicKey)).toBe(true);
    expect(planDelegate("revoke", key).newPositionAuthority).toBe(address);
    expect(calls[0]).toBe(`delegatePrepare:${key.publicKey}`);

    expect((await runReadProbe(key, api)).r1.ok).toBe(false);
    acct = traderData(address, key.publicKey, 0, 0);
    const p = await runReadProbe(key, api);
    expect(p.r1.ok).toBe(true);
    expect(p.r2.ok).toBe(false);
  });

  it("fee (나) delegate pays: approves with no wallet at all (phone), one signer; main-wallet-pays requests still need the wallet", async () => {
    const table = await fakeTable();
    const { address } = await fakeTxWallet();
    const key = await newKey(address, 0);
    const deps = (api: PhoenixApi) => ({ api, wallet: null, key, table, ledger: async () => [], addLedger: async () => {}, unlock: async () => PRF.slice(), binding: BINDING, now: () => NOW });
    const a = { ...approvalFor(key, {}, "apv_d1"), fee_payer: key.publicKey };
    const rev = reviewOrder(a, key, table, [], NOW)!;
    expect(rev.problems).toEqual([]);
    expect(rev.lines.find((l) => l[0] === "서명·수수료")![1]).toMatch(/위임 키만/);
    const f = fakeApi(table, () => traderData(address, key.publicKey, 0));
    f.api.setApproval(a);
    expect((await approveOrder(a, deps(f.api))).send.status).toBe("sent");
    const tx = parseTransaction(base64ToBytes(f.api.submitted[0]!));
    expect(tx.parsed.numSigners).toBe(1);
    expect(tx.parsed.accountKeys[0]).toBe(key.publicKey);

    // 메인 지갑이 내는 요청은 지갑 없이 승인하지 않는다(아무것도 부르지 않음)
    const m = approvalFor(key, {}, "apv_d2");
    const f2 = fakeApi(table, () => traderData(address, key.publicKey, 0));
    f2.api.setApproval(m);
    await expect(approveOrder(m, deps(f2.api))).rejects.toThrow(/지갑 연결이 필요/);
    expect(f2.calls).toEqual([]);
    // 표에 없는 대납 지불자는 검토에서 막는다
    expect(reviewOrder({ ...m, fee_payer: await sha("sponsor") }, key, table, [], NOW)!.problems.join()).toMatch(/수수료 지불자/);
  });

  it("PC delegation: the phone fixes the content and gets a one-time link; the PC only adds the main wallet signature, and only for that wallet", async () => {
    const { w, address } = await fakeTxWallet();
    const key = await newKey(address, 0);
    const table = await fakeTable();
    const { api, calls } = fakeApi(table, () => null);
    // 패스키 흉내: 받은 challenge를 기록하고 assertion 모양만 돌려준다(검증은 서버 테스트가 한다)
    const asked: string[] = [];
    const passkey = async (o: { challenge: string }) => {
      asked.push(o.challenge);
      return { id: "cred1", rawId: "cred1", type: "public-key" as const, clientExtensionResults: {}, response: { clientDataJSON: "e30", authenticatorData: "AA", signature: "AA" } };
    };
    // 탈취된 서버가 다른 위임 키로 challenge를 만들면 패스키를 부르지 않는다
    api.handoffSwap = await sha("attacker-key");
    await expect(createDelegateHandoff("delegate", key, api, passkey)).rejects.toThrow(/맞지 않습니다/);
    expect(asked).toEqual([]);
    api.handoffSwap = undefined;
    calls.length = 0;
    const h = await createDelegateHandoff("delegate", key, api, passkey);
    expect(calls).toEqual([`delegateHandoffOptions:${key.publicKey}`, "delegateHandoff:cred1"]);
    expect(asked).toEqual([await phoenixHandoffChallenge("n".repeat(43), { authority: address, trader_pda_index: 0, new_position_authority: key.publicKey })]);
    const url = handoffUrl("https://vault.example/", h.code, h.plan, key.trader_pda_index);
    expect(url).toBe(`https://vault.example/#/phoenix-pc/${h.code}/${key.publicKey}/0`);
    // PC는 주소 조각(서버로 가지 않음)에서 폰의 기대값을 읽는다
    const link = parseHandoffHash(url.slice(url.indexOf("#")))!;
    expect(link).toEqual({ code: h.code, expected: { new_position_authority: key.publicKey, trader_pda_index: 0 } });
    expect(parseHandoffHash(`#/phoenix-pc/${h.code}`)).toBeNull();
    expect(parseHandoffHash(`#/phoenix-pc/${h.code}/${key.publicKey}/256`)).toBeNull();
    const expected = link.expected;

    const view = { kind: "delegate" as const, authority: address, trader_pda_index: 0, new_position_authority: key.publicKey, expires_at: "2026-12-07T03:10:00.000Z" };
    expect(describeHandoff(view).find((l) => l[0] === "새 위임 키")![1]).toContain(key.publicKey);
    const submitted: string[] = [];
    const bh = await sha("bh-pc");
    const pcApi: PhoenixHandoffApi = {
      view: async () => view,
      prepare: async () => ({ recent_blockhash: bh }),
      submit: async (_c, tx) => {
        submitted.push(tx);
        return { status: "sent" };
      },
      reported: async () => {
        throw new Error("signAndSend 경로가 아님");
      },
    };
    expect((await runHandoff(h.code, view, expected, w, pcApi)).status).toBe("sent");

    // 지갑이 서명하고 직접 보낼 수 있으면(Phantom, Lighthouse 대응 2026-12-07) 서버로 트랜잭션을 보내지 않고 서명만 알린다
    const reported: string[] = [];
    const sentTx: Uint8Array[] = [];
    const sendingWallet = { ...w, signAndSendTransaction: async (tx: Uint8Array) => (sentTx.push(tx), new Uint8Array(64).fill(7)) };
    const pcApi2: PhoenixHandoffApi = { ...pcApi, reported: async (_c, sig) => (reported.push(sig), { status: "sent", tx_signature: sig }) };
    expect((await runHandoff(h.code, view, expected, sendingWallet, pcApi2)).status).toBe("sent");
    expect(reported).toEqual([base58Encode(new Uint8Array(64).fill(7))]);
    // 지갑에 넘긴 트랜잭션은 금고가 만든 위임 메시지(서명 칸 비움)
    const asked2 = parseTransaction(sentTx[0]!);
    expect(asked2.parsed.accountKeys[0]).toBe(address);
    expect(asked2.parsed.accountKeys).toContain(key.publicKey);
    expect(submitted.length).toBe(1);
    const tx = parseTransaction(base64ToBytes(submitted[0]!));
    expect(tx.parsed.numSigners).toBe(1);
    expect(tx.parsed.accountKeys[0]).toBe(address);
    expect(tx.parsed.accountKeys).toContain(key.publicKey);
    // 서버가 위임 키나 계정 번호를 바꿔 끼우면 사람 비교 없이 기계적으로 거부한다(지갑에 서명을 요청하지 않음)
    const attacker = await sha("attacker-key");
    await expect(runHandoff(h.code, { ...view, new_position_authority: attacker }, expected, w, pcApi)).rejects.toThrow(/바꿔 끼웠을/);
    await expect(runHandoff(h.code, { ...view, trader_pda_index: 1 }, expected, w, pcApi)).rejects.toThrow(/계정 번호/);
    expect(handoffMismatch({ ...view, kind: "revoke", new_position_authority: address }, expected)).toMatch(/다릅니다/);
    // 다른 지갑이면 서명을 요청하지 않는다. 해지인데 새 키가 지갑이 아니면 거부
    await expect(runHandoff(h.code, { ...view, authority: await sha("other-wallet") }, expected, w, pcApi)).rejects.toThrow(/다릅니다/);
    await expect(runHandoff(h.code, { ...view, kind: "revoke" }, expected, w, pcApi)).rejects.toThrow(/올바르지 않습니다/);
    expect(submitted.length).toBe(1);
  });
});
