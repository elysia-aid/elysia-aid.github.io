import { COMPUTE_BUDGET_PROGRAM_ID } from "../src/solana-tx.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { base58Encode } from "../src/pacifica.js";
import {
  PHOENIX_DISCRIMINATORS,
  PHOENIX_GLOBAL_CONFIGURATION,
  PHOENIX_LOG_AUTHORITY,
  PHOENIX_MAINNET_TABLE,
  PHOENIX_PROGRAM_ID,
  PhoenixOrderApproval,
  buildPhoenixDelegateMessage,
  buildPhoenixOrderMessage,
  checkPhoenixLimits,
  decodePhoenixTraderAccount,
  encodePhoenixIocOrder,
  fillSponsorSignature,
  phoenixClientOrderId,
  phoenixFeePayerMode,
  phoenixOrderAmounts,
  phoenixReadProbe,
  phoenixTableProblems,
  phoenixTraderAccount,
  verifyPhoenixOrderSubmission,
  verifySignedTransaction,
} from "../src/phoenix.js";
import {
  bytesToBase64,
  compileLegacyMessage,
  emptySignature,
  encodeCompactU16,
  findProgramAddress,
  parseLegacyMessage,
  parseTransaction,
  pubkeyBytes,
  serializeTransaction,
  signSolanaMessage,
  verifySolanaSignature,
} from "../src/solana-tx.js";
import { FAKE_PHOENIX_TABLE, fakeApproval, fakeKey } from "./phoenix-fixtures.js";

const subtle = globalThis.crypto.subtle;
async function newKey(): Promise<{ priv: CryptoKey; pub: string }> {
  const kp = (await subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
  return { priv: kp.privateKey, pub: base58Encode(new Uint8Array(await subtle.exportKey("raw", kp.publicKey))) };
}
const CTX = { recent_blockhash: fakeKey("blockhash-1"), slot: "300000000" };

async function signedOrder(over: Record<string, unknown> = {}) {
  const wallet = await newKey();
  const delegate = await newKey();
  const approval = fakeApproval({ authority: wallet.pub, delegate: delegate.pub, ...over });
  const built = buildPhoenixOrderMessage(approval, CTX, FAKE_PHOENIX_TABLE);
  const sigs = [await signSolanaMessage(wallet.priv, built.message), await signSolanaMessage(delegate.priv, built.message)];
  return { wallet, delegate, approval, built, sigs, tx: bytesToBase64(serializeTransaction(sigs, built.message)) };
}

test("solana: PDA 유도가 Phoenix SDK가 고정한 log authority·global configuration 주소와 같다", () => {
  assert.equal(findProgramAddress(["log"], PHOENIX_PROGRAM_ID).address, PHOENIX_LOG_AUTHORITY);
  assert.equal(findProgramAddress(["global"], PHOENIX_PROGRAM_ID).address, PHOENIX_GLOBAL_CONFIGURATION);
});

test("solana: compact-u16 인코딩(공식 문서 예: 0x7f, 0x80, 0x3fff, 0x4000, 0xffff)", () => {
  assert.deepEqual([...encodeCompactU16(0)], [0]);
  assert.deepEqual([...encodeCompactU16(0x7f)], [0x7f]);
  assert.deepEqual([...encodeCompactU16(0x80)], [0x80, 0x01]);
  assert.deepEqual([...encodeCompactU16(0x3fff)], [0xff, 0x7f]);
  assert.deepEqual([...encodeCompactU16(0x4000)], [0x80, 0x80, 0x01]);
  assert.deepEqual([...encodeCompactU16(0xffff)], [0xff, 0xff, 0x03]);
});

test("solana: 레거시 메시지 계정 순서·header가 규칙대로이고 다시 읽으면 같은 내용", () => {
  const payer = fakeKey("payer"), signer = fakeKey("signer"), w = fakeKey("w"), r = fakeKey("r"), prog = fakeKey("prog");
  const msg = compileLegacyMessage(payer, [{ programId: prog, accounts: [{ pubkey: r, isSigner: false, isWritable: false }, { pubkey: w, isSigner: false, isWritable: true }, { pubkey: signer, isSigner: true, isWritable: false }], data: Uint8Array.of(9, 8) }], CTX.recent_blockhash);
  const p = parseLegacyMessage(msg);
  assert.deepEqual(p.accountKeys, [payer, signer, w, r, prog]);
  assert.deepEqual([p.numSigners, p.numReadonlySigned, p.numReadonlyUnsigned], [2, 1, 2]);
  assert.equal(p.recentBlockhash, CTX.recent_blockhash);
  assert.deepEqual(p.instructions[0]!.accounts, [3, 2, 1]);
  assert.deepEqual([...p.instructions[0]!.data], [9, 8]);
  assert.throws(() => parseLegacyMessage(Uint8Array.of(...msg, 0)), /trailing/);
  assert.throws(() => parseLegacyMessage(Uint8Array.of(0x80, ...msg.subarray(1))), /versioned/);
});

test("phoenix: 판별자는 sha256(global:이름) 앞 8바이트", () => {
  const d = (s: string) => createHash("sha256").update(s).digest().subarray(0, 8);
  assert.deepEqual(Buffer.from(PHOENIX_DISCRIMINATORS.placeMarketOrder), d("global:place_market_order"));
  assert.deepEqual(Buffer.from(PHOENIX_DISCRIMINATORS.delegateTrader), d("global:delegate_trader"));
  assert.deepEqual(Buffer.from(PHOENIX_DISCRIMINATORS.traderAccount), d("account:trader"));
});

test("phoenix: IOC 주문 데이터는 판별자+[2]+패킷 73바이트, 지정가·만료 슬롯·reduce-only가 정해진 자리에 들어간다", () => {
  const data = encodePhoenixIocOrder({ side: "sell", priceInTicks: 150123n, numBaseLots: 50n, clientOrderId: 7n, lastValidSlot: 300000150n, reduceOnly: true });
  assert.equal(data.length, 73);
  const v = new DataView(data.buffer);
  assert.equal(data[8], 2); // IOC
  assert.equal(data[9], 1); // Ask
  assert.equal(data[10], 1); // 지정가 Some
  assert.equal(v.getBigUint64(11, true), 150123n);
  assert.equal(v.getBigUint64(19, true), 50n);
  assert.equal(data[27], 0); // numQuoteLots None
  assert.equal(v.getBigUint64(28, true), 0n);
  assert.equal(v.getBigUint64(36, true), 0n);
  assert.equal(data[44], 0); // Abort
  assert.equal(data[45], 0); // matchLimit None
  assert.equal(v.getBigUint64(46, true), 7n);
  assert.equal(v.getBigUint64(54, true), 0n);
  assert.equal(data[62], 1); // lastValidSlot Some
  assert.equal(v.getBigUint64(63, true), 300000150n);
  assert.equal(data[71], 128); // reduce-only
  assert.equal(data[72], 0); // cancelExisting
});

test("phoenix: 표가 비어 있으면(null) 주문 메시지를 만들지 않는다(메인넷 표는 2026-12-07 채움)", () => {
  assert.ok(PHOENIX_MAINNET_TABLE);
  const a = fakeApproval({ authority: fakeKey("wallet"), delegate: fakeKey("delegate") });
  assert.throws(() => buildPhoenixOrderMessage(a, CTX, null), /비어 있어/);
  assert.deepEqual(phoenixTableProblems(FAKE_PHOENIX_TABLE), []);
  assert.ok(phoenixTableProblems({ ...FAKE_PHOENIX_TABLE, markets: [{ ...FAKE_PHOENIX_TABLE.markets[0]!, tick_size_usdc: "0" }] }).length > 0);
});

test("phoenix: 수량·지정가는 틱·lot 배수만 받고, 명목가는 올림한 마이크로 USDC", () => {
  const m = FAKE_PHOENIX_TABLE.markets[0]!;
  const a = phoenixOrderAmounts({ side: "buy", size: "0.5", limit_price: "150.123" }, m);
  assert.equal(a.priceInTicks, 150123n);
  assert.equal(a.numBaseLots, 50n);
  assert.equal(a.notionalMicro, 75_061_500n);
  assert.equal(a.capMicro, 75_061_500n, "매수는 수량×지정가로 센다");
  assert.throws(() => phoenixOrderAmounts({ side: "buy", size: "0.505", limit_price: "150" }, m), /lot/);
  assert.throws(() => phoenixOrderAmounts({ side: "buy", size: "0.5", limit_price: "150.1234" }, m), /틱/);
  // 매도 지정가를 아주 낮게 둬 명목가가 작아 보여도 수량 상한에서 막힌다(리뷰 1회차)
  assert.throws(() => phoenixOrderAmounts({ side: "sell", size: "10000", limit_price: "0.01" }, m), /수량 상한/);
  assert.throws(() => phoenixOrderAmounts({ side: "buy", size: "1.01", limit_price: "1" }, m), /수량 상한/);
  assert.equal(phoenixOrderAmounts({ side: "buy", size: "1", limit_price: "1" }, m).numBaseLots, 100n);
  assert.ok(phoenixTableProblems({ ...FAKE_PHOENIX_TABLE, markets: [{ ...m, max_base_size: "0" }] }).length > 0);
  // 매도는 지정가와 상관없이 수량 × 표의 기준가 상한(200)으로 센다(리뷰 2회차: 1틱 매도로 하루 상한을 피하지 못하게)
  const sell = phoenixOrderAmounts({ side: "sell", size: "0.5", limit_price: "0.001" }, m);
  assert.equal(sell.notionalMicro, 500n);
  assert.equal(sell.capMicro, 100_000_000n);
  assert.equal(checkPhoenixLimits(sell.capMicro, 250_000_000n)?.reason, "daily_cap");
  // 매수 지정가가 기준가 상한을 넘으면 거부(표가 낡았다는 신호)
  assert.throws(() => phoenixOrderAmounts({ side: "buy", size: "0.1", limit_price: "200.001" }, m), /기준가 상한/);
  assert.ok(phoenixTableProblems({ ...FAKE_PHOENIX_TABLE, markets: [{ ...m, max_price_usdc: "0" }] }).length > 0);
});

test("phoenix: 소액 상한 주문당 100, 하루 300 USDC", () => {
  assert.equal(checkPhoenixLimits(100_000_000n, 0n), null);
  assert.equal(checkPhoenixLimits(100_000_001n, 0n)?.reason, "order_cap");
  assert.equal(checkPhoenixLimits(100_000_000n, 200_000_000n), null);
  assert.equal(checkPhoenixLimits(1n, 300_000_000n)?.reason, "daily_cap");
});

test("phoenix: client order id는 승인 ID에서 결정적으로 나오고 다르면 메시지를 만들지 않는다", () => {
  assert.equal(phoenixClientOrderId("apv_a"), phoenixClientOrderId("apv_a"));
  assert.notEqual(phoenixClientOrderId("apv_a"), phoenixClientOrderId("apv_b"));
  assert.ok(BigInt(phoenixClientOrderId("apv_a")) < 1n << 120n);
  const a = fakeApproval({ authority: fakeKey("wallet"), delegate: fakeKey("delegate") }, { client_order_id: "12345" });
  assert.throws(() => buildPhoenixOrderMessage(a, CTX, FAKE_PHOENIX_TABLE), /client order id/);
});

test("phoenix: 주문 메시지는 수수료 지불자=메인 지갑, 서명자=지갑·위임 키, Phoenix 명령 하나뿐이고 계정 순서가 SDK와 같다", async () => {
  const { approval, built } = await signedOrder();
  const p = parseLegacyMessage(built.message);
  assert.equal(p.numSigners, 2);
  assert.deepEqual(p.accountKeys.slice(0, 2), [approval.authority, approval.delegate]);
  // 앞의 두 명령은 우선 수수료(Compute Budget, 지갑이 스스로 덧붙이지 않게), 그다음 Phoenix 명령 하나
  assert.equal(p.instructions.length, 3);
  assert.deepEqual(p.instructions.slice(0, 2).map((i) => [i.programId, i.accounts.length, i.data[0]]), [[COMPUTE_BUDGET_PROGRAM_ID, 0, 2], [COMPUTE_BUDGET_PROGRAM_ID, 0, 3]]);
  const ix = p.instructions[2]!;
  assert.equal(ix.programId, PHOENIX_PROGRAM_ID);
  const keys = ix.accounts.map((i) => p.accountKeys[i]);
  const t = FAKE_PHOENIX_TABLE;
  assert.deepEqual(keys, [
    PHOENIX_PROGRAM_ID,
    PHOENIX_LOG_AUTHORITY,
    PHOENIX_GLOBAL_CONFIGURATION,
    approval.delegate,
    phoenixTraderAccount(approval.authority, 1),
    t.perp_asset_map,
    ...t.global_trader_index,
    ...t.active_trader_buffer,
    t.markets[0]!.orderbook,
    findProgramAddress(["spline", pubkeyBytes(t.markets[0]!.orderbook)], PHOENIX_PROGRAM_ID).address,
  ]);
  assert.equal(built.lastValidSlot, "300000150");
});

test("phoenix: 수수료 지불자가 메인 지갑이 아니거나 위임 키가 지갑과 같으면 만들지 않는다", () => {
  const w = fakeKey("wallet");
  assert.throws(() => buildPhoenixOrderMessage(fakeApproval({ authority: w, delegate: fakeKey("d"), fee_payer: fakeKey("x") }), CTX, FAKE_PHOENIX_TABLE), /수수료 지불자/);
  assert.throws(() => buildPhoenixOrderMessage(fakeApproval({ authority: w, delegate: w }), CTX, FAKE_PHOENIX_TABLE), /위임 키/);
  assert.throws(() => buildPhoenixOrderMessage(fakeApproval({ authority: w, delegate: fakeKey("d") }, { market: "BTC" }), CTX, FAKE_PHOENIX_TABLE), /없는 마켓/);
  assert.equal(PhoenixOrderApproval.safeParse({ ...fakeApproval({ authority: w, delegate: fakeKey("d") }), params: { ...fakeApproval({ authority: w, delegate: fakeKey("d") }).params, time_in_force: "GTC" } }).success, false);
});

test("phoenix: 서버 재검증은 같은 메시지·두 서명이 맞을 때만 통과한다", async () => {
  const { approval, built, sigs, tx, wallet } = await signedOrder();
  const ok = await verifyPhoenixOrderSubmission(tx, approval, CTX, FAKE_PHOENIX_TABLE);
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && ok.txSignature, base58Encode(sigs[0]!));
  assert.equal(ok.lastValidSlot, "300000150");

  // 다른 슬롯(서버 기록과 다름) → 메시지 불일치(메인 지갑 수수료라 #117 규칙으로 보고, 무엇이 다른지 함께 돌려준다)
  const slotMismatch = await verifyPhoenixOrderSubmission(tx, approval, { ...CTX, slot: "300000001" }, FAKE_PHOENIX_TABLE);
  assert.equal(slotMismatch.ok, false);
  assert.equal(!slotMismatch.ok && slotMismatch.reason, "message_mismatch");
  assert.match((!slotMismatch.ok && slotMismatch.detail) || "", /금고 명령 1개가 빠지거나 바뀜/);
  // 수량을 바꾼 승인 → 불일치
  assert.equal((await verifyPhoenixOrderSubmission(tx, { ...approval, params: { ...approval.params, size: "0.6" } }, CTX, FAKE_PHOENIX_TABLE)).ok, false);
  // 위임 키 서명 없음
  const missing = bytesToBase64(serializeTransaction([sigs[0]!, emptySignature()], built.message));
  assert.deepEqual(await verifySignedTransaction(missing, built), { ok: false, reason: "bad_signature" });
  // 지갑 서명 자리에 위임 키 서명
  const swapped = bytesToBase64(serializeTransaction([sigs[1]!, sigs[0]!], built.message));
  assert.deepEqual(await verifySignedTransaction(swapped, built), { ok: false, reason: "bad_signature" });
  // 서명 하나만(header와 맞지 않음)
  const one = bytesToBase64(Uint8Array.of(1, ...sigs[0]!, ...built.message));
  assert.deepEqual(await verifySignedTransaction(one, built), { ok: false, reason: "malformed" });
  assert.deepEqual(await verifySignedTransaction("@@", built), { ok: false, reason: "malformed" });
  // 다른 명령을 덧붙인 메시지(지갑이 바꿔 서명) → 불일치
  const other = compileLegacyMessage(wallet.pub, [{ programId: fakeKey("p"), accounts: [], data: new Uint8Array() }], CTX.recent_blockhash);
  const otherTx = bytesToBase64(serializeTransaction([await signSolanaMessage(wallet.priv, other)], other));
  assert.deepEqual(await verifySignedTransaction(otherTx, built), { ok: false, reason: "message_mismatch" });
  assert.ok(await verifySolanaSignature(wallet.pub, built.message, sigs[0]!));
  assert.equal(parseTransaction(Uint8Array.from(Buffer.from(tx, "base64"))).signatures.length, 2);
});

test("phoenix 수수료 (나) 위임 키: 위임 키가 수수료 지불자이자 유일한 서명자이고, 지갑 서명 없이 재검증을 통과한다", async () => {
  const wallet = await newKey();
  const delegate = await newKey();
  const approval = fakeApproval({ authority: wallet.pub, delegate: delegate.pub, fee_payer: delegate.pub });
  assert.equal(phoenixFeePayerMode(approval, FAKE_PHOENIX_TABLE), "delegate");
  const built = buildPhoenixOrderMessage(approval, CTX, FAKE_PHOENIX_TABLE);
  assert.equal(built.feePayerMode, "delegate");
  assert.deepEqual(built.signers, [delegate.pub]);
  const p = parseLegacyMessage(built.message);
  assert.deepEqual([p.numSigners, p.numReadonlySigned], [1, 0]); // 위임 키는 수수료를 내므로 쓰기 가능 서명자
  assert.equal(p.accountKeys[0], delegate.pub);
  assert.ok(!p.accountKeys.slice(0, p.numSigners).includes(wallet.pub), "메인 지갑은 서명자가 아니다");
  const tx = bytesToBase64(serializeTransaction([await signSolanaMessage(delegate.priv, built.message)], built.message));
  assert.equal((await verifyPhoenixOrderSubmission(tx, approval, CTX, FAKE_PHOENIX_TABLE)).ok, true);
});

test("phoenix 수수료 (다) 대납: 표에 있는 대납 키만, 금고는 그 칸을 비워 보내고 대납 서명을 넣은 뒤에만 완성된다", async () => {
  const wallet = await newKey();
  const delegate = await newKey();
  const sponsor = await newKey();
  const table = { ...FAKE_PHOENIX_TABLE, sponsor_fee_payers: [sponsor.pub] };
  const approval = fakeApproval({ authority: wallet.pub, delegate: delegate.pub, fee_payer: sponsor.pub });
  // 표에 없는 대납 키는 받지 않는다(서버가 아무 키나 넣지 못하게)
  assert.equal(phoenixFeePayerMode(approval, FAKE_PHOENIX_TABLE), null);
  assert.throws(() => buildPhoenixOrderMessage(approval, CTX, FAKE_PHOENIX_TABLE), /수수료 지불자/);
  const built = buildPhoenixOrderMessage(approval, CTX, table);
  assert.equal(built.feePayerMode, "sponsor");
  assert.deepEqual(built.signers, [sponsor.pub, delegate.pub]);
  const delegateSig = await signSolanaMessage(delegate.priv, built.message);
  const unsigned = bytesToBase64(serializeTransaction([emptySignature(), delegateSig], built.message));
  const v = await verifyPhoenixOrderSubmission(unsigned, approval, CTX, table);
  assert.equal(v.ok, true);
  // 금고가 대납 칸에 아무 값이나 넣으면 거부(빈 칸이어야 한다)
  const junk = bytesToBase64(serializeTransaction([delegateSig, delegateSig], built.message));
  assert.deepEqual(await verifyPhoenixOrderSubmission(junk, approval, CTX, table), { ok: false, reason: "bad_signature" });
  if (!v.ok || !v.built) throw new Error("unreachable");
  const filled = await fillSponsorSignature(v.bytes, v.built, await signSolanaMessage(sponsor.priv, built.message));
  assert.equal(filled.ok, true);
  assert.deepEqual(await fillSponsorSignature(v.bytes, v.built, await signSolanaMessage(wallet.priv, built.message)), { ok: false, reason: "bad_signature" });
  // 완성 전 트랜잭션은 빈 칸 허용 없이 검증하면 실패한다
  assert.deepEqual(await verifySignedTransaction(unsigned, built), { ok: false, reason: "bad_signature" });
});

test("phoenix: 위임 설정 메시지는 지갑이 유일한 서명자이고 DelegateTrader 하나", () => {
  const w = fakeKey("wallet"), d = fakeKey("delegate");
  const { message, traderAccount } = buildPhoenixDelegateMessage({ authority: w, trader_pda_index: 3, new_position_authority: d, recent_blockhash: CTX.recent_blockhash });
  const p = parseLegacyMessage(message);
  assert.equal(p.numSigners, 1);
  assert.equal(p.accountKeys[0], w);
  // 앞의 두 명령은 우선 수수료(Compute Budget, 지갑이 스스로 덧붙이지 않게), 그다음 Phoenix 명령 하나
  assert.equal(p.instructions.length, 3);
  assert.deepEqual(p.instructions.slice(0, 2).map((i) => [i.programId, i.accounts.length, i.data[0]]), [[COMPUTE_BUDGET_PROGRAM_ID, 0, 2], [COMPUTE_BUDGET_PROGRAM_ID, 0, 3]]);
  assert.deepEqual([...p.instructions[2]!.data], [...PHOENIX_DISCRIMINATORS.delegateTrader]);
  assert.deepEqual(p.instructions[2]!.accounts.map((i) => p.accountKeys[i]), [PHOENIX_PROGRAM_ID, PHOENIX_LOG_AUTHORITY, PHOENIX_GLOBAL_CONFIGURATION, w, traderAccount, d]);
});

function traderData(o: { authority: string; positionAuthority: string; bits: number; pda: number; sub?: number }): Uint8Array {
  const b = new Uint8Array(200);
  b.set(PHOENIX_DISCRIMINATORS.traderAccount, 0);
  b.set(pubkeyBytes(o.authority), 56);
  new DataView(b.buffer).setUint32(116, o.bits, true);
  b.set(pubkeyBytes(o.positionAuthority), 120);
  b[154] = o.pda;
  b[155] = o.sub ?? 0;
  return b;
}

test("phoenix: 읽기 탐침 R1(주인·위임 키)·R2(스왑 차단 비트)", () => {
  const w = fakeKey("wallet"), d = fakeKey("delegate");
  const exp = { authority: w, delegate: d, traderPdaIndex: 1 };
  const good = phoenixReadProbe(traderData({ authority: w, positionAuthority: d, bits: 2, pda: 1 }), exp);
  assert.equal(good.r1.ok, true);
  assert.equal(good.r2.ok, true);
  assert.equal(phoenixReadProbe(traderData({ authority: w, positionAuthority: d, bits: 1, pda: 1 }), exp).r2.ok, false);
  assert.match(phoenixReadProbe(traderData({ authority: w, positionAuthority: w, bits: 2, pda: 1 }), exp).r1.detail, /걸려 있지 않습니다/);
  assert.match(phoenixReadProbe(traderData({ authority: w, positionAuthority: fakeKey("x"), bits: 2, pda: 1 }), exp).r1.detail, /다른 키/);
  assert.match(phoenixReadProbe(traderData({ authority: fakeKey("x"), positionAuthority: d, bits: 2, pda: 1 }), exp).r1.detail, /주인/);
  assert.equal(phoenixReadProbe(traderData({ authority: w, positionAuthority: d, bits: 2, pda: 2 }), exp).r1.ok, false);
  assert.equal(phoenixReadProbe(null, exp).r1.ok, false);
  const wrongDisc = traderData({ authority: w, positionAuthority: d, bits: 2, pda: 1 });
  wrongDisc[0] ^= 1;
  assert.equal(phoenixReadProbe(wrongDisc, exp).r1.ok, false);
  assert.equal(decodePhoenixTraderAccount(traderData({ authority: w, positionAuthority: d, bits: 2, pda: 1 })).positionAuthority, d);
});

test("phoenix: 탐침·상한 결과는 금고가 화면 언어로 쓸 코드와 숫자를 함께 준다(#134)", () => {
  const w = fakeKey("wallet"), d = fakeKey("delegate");
  const exp = { authority: w, delegate: d, traderPdaIndex: 1 };
  const code = (o: Parameters<typeof traderData>[0]) => phoenixReadProbe(traderData(o), exp);
  assert.deepEqual([code({ authority: w, positionAuthority: d, bits: 2, pda: 1 }).r1.code, code({ authority: w, positionAuthority: d, bits: 2, pda: 1 }).r2.code], ["ok", "swap_disabled"]);
  assert.equal(code({ authority: w, positionAuthority: d, bits: 1, pda: 1 }).r2.code, "swap_enabled");
  assert.equal(code({ authority: w, positionAuthority: w, bits: 2, pda: 1 }).r1.code, "no_delegate");
  assert.equal(code({ authority: w, positionAuthority: fakeKey("x"), bits: 2, pda: 1 }).r1.code, "other_delegate");
  assert.equal(code({ authority: fakeKey("x"), positionAuthority: d, bits: 2, pda: 1 }).r1.code, "wrong_authority");
  assert.equal(code({ authority: w, positionAuthority: d, bits: 2, pda: 2 }).r1.code, "wrong_index");
  assert.deepEqual([phoenixReadProbe(null, exp).r1.code, phoenixReadProbe(null, exp).r2.code], ["no_account", "no_account"]);
  const bad = traderData({ authority: w, positionAuthority: d, bits: 2, pda: 1 });
  bad[0] ^= 1;
  assert.deepEqual([phoenixReadProbe(bad, exp).r1.code, phoenixReadProbe(bad, exp).r2.code], ["unreadable", "unreadable"]);
  // ok와 코드가 어긋나지 않는다
  for (const p of [code({ authority: w, positionAuthority: d, bits: 2, pda: 1 }), code({ authority: w, positionAuthority: w, bits: 1, pda: 1 })]) {
    assert.equal(p.r1.ok, p.r1.code === "ok");
    assert.equal(p.r2.ok, p.r2.code === "swap_disabled");
  }
  assert.deepEqual(checkPhoenixLimits(100_000_001n, 0n), { reason: "order_cap", detail: checkPhoenixLimits(100_000_001n, 0n)!.detail, limit_usdc: "100", notional_usdc: "100.000001" });
  const daily = checkPhoenixLimits(60_000_000n, 250_000_000n)!;
  assert.deepEqual([daily.reason, daily.limit_usdc, daily.used_usdc, daily.notional_usdc], ["daily_cap", "300", "250", "60"]);
});
