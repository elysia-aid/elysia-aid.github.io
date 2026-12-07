import { test } from "node:test";
import assert from "node:assert/strict";
import { base58Encode } from "../src/pacifica.js";
import { buildPhoenixDelegateMessage, buildPhoenixOrderMessage, verifyPhoenixOrderSubmission, verifySignedTransaction } from "../src/phoenix.js";
import {
  COMPUTE_BUDGET_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  bytesToBase64,
  compileLegacyMessage,
  parseLegacyMessage,
  serializeTransaction,
  signSolanaMessage,
  type AccountMeta,
  type SolanaInstruction,
} from "../src/solana-tx.js";
import { LIGHTHOUSE_ALLOWED_INSTRUCTIONS, LIGHTHOUSE_MAX_ADDED, LIGHTHOUSE_PROGRAM_ID, checkWalletAdditions, decompileLegacyMessage, lighthouseMemoryAddress } from "../src/solana-wallet-additions.js";
import { FAKE_PHOENIX_TABLE, fakeApproval, fakeKey } from "./phoenix-fixtures.js";

/**
 * 이슈 #117: 지갑(Phantom)이 덧붙인 Lighthouse 보호 명령만 허용하는 규칙(checkWalletAdditions)과 서버 재검증.
 * 키는 시험 중에 새로 만든 Ed25519 키(비밀값 아님), 계정은 가짜 주소다. 메인넷을 부르지 않는다.
 */

const subtle = globalThis.crypto.subtle;
async function newKey(): Promise<{ priv: CryptoKey; pub: string }> {
  const kp = (await subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
  return { priv: kp.privateKey, pub: base58Encode(new Uint8Array(await subtle.exportKey("raw", kp.publicKey))) };
}
const CTX = { recent_blockhash: fakeKey("blockhash-117"), slot: "300000000" };

const ro = (pubkey: string): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });
const rw = (pubkey: string): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });
const lh = (disc: number, accounts: AccountMeta[], rest: number[] = [0, 1, 2, 3]): SolanaInstruction => ({ programId: LIGHTHOUSE_PROGRAM_ID, accounts, data: Uint8Array.of(disc, ...rest) });

/** 지갑 흉내: M을 풀어 명령을 끼운 M'를 다시 만든다(계정 순서는 compileLegacyMessage 규칙대로 다시 정해질 수 있다) */
function withAdded(message: Uint8Array, add: SolanaInstruction[], at: "end" | "start" = "end", over: { feePayer?: string; blockhash?: string } = {}): Uint8Array {
  const d = decompileLegacyMessage(message);
  const ixs = at === "end" ? [...d.instructions, ...add] : [...add, ...d.instructions];
  return compileLegacyMessage(over.feePayer ?? d.feePayer, ixs, over.blockhash ?? d.recentBlockhash);
}

async function order() {
  const wallet = await newKey();
  const delegate = await newKey();
  const approval = fakeApproval({ authority: wallet.pub, delegate: delegate.pub });
  const built = buildPhoenixOrderMessage(approval, CTX, FAKE_PHOENIX_TABLE);
  return { wallet, delegate, approval, built, M: built.message };
}

/** Phantom 실측과 같은 모양: 명령 3 → 5(Lighthouse Assert 2개를 뒤에 붙임) */
function phantomLike(M: Uint8Array, feePayer: string, traderAccount: string): Uint8Array {
  return withAdded(M, [lh(5, [ro(feePayer)]), lh(2, [ro(traderAccount)])]);
}

test("wallet additions: 같은 메시지는 추가 0으로 통과", async () => {
  const { M } = await order();
  assert.deepEqual(checkWalletAdditions(M, M), { ok: true, added: 0, addedNames: [] });
});

test("wallet additions: Phantom처럼 Lighthouse Assert 2개를 뒤(또는 앞)에 붙이면 통과한다", async () => {
  const { M, wallet, built } = await order();
  const M2 = phantomLike(M, wallet.pub, built.traderAccount);
  assert.equal(parseLegacyMessage(M2).instructions.length, 5);
  assert.deepEqual(checkWalletAdditions(M, M2), { ok: true, added: 2, addedNames: ["AssertAccountInfo", "AssertAccountData"] });
  const front = withAdded(M, [lh(15, [])], "start");
  assert.deepEqual(checkWalletAdditions(M, front), { ok: true, added: 1, addedNames: ["AssertSysvarClock"] });
});

test("wallet additions: MemoryWrite/MemoryClose는 payer가 수수료 지불자이고 memory가 payer 메모리 PDA일 때 받는다(사용자 결정 2026-12-07 정정)", async () => {
  const { M, wallet, delegate, built } = await order();
  const problemsOf = (r: ReturnType<typeof checkWalletAdditions>) => (!r.ok ? r.problems.join(", ") : "");
  // 허용 목록은 소스의 명령 전부(판별자 0~17)
  assert.deepEqual(Object.keys(LIGHTHOUSE_ALLOWED_INSTRUCTIONS).map(Number), Array.from({ length: 18 }, (_, i) => i));
  // 메모리 PDA ["memory", payer, [memory_id]], 데이터는 판별자 + memory_id + bump + …
  const mem = lighthouseMemoryAddress(wallet.pub, 3);
  const memory = mem.address;
  const memData = [3, mem.bump, 0, 0];
  const payer: AccountMeta = { pubkey: wallet.pub, isSigner: true, isWritable: true };
  const write = lh(0, [ro(LIGHTHOUSE_PROGRAM_ID), ro(SYSTEM_PROGRAM_ID), payer, rw(memory), ro(built.traderAccount)], memData);
  const close = lh(1, [ro(LIGHTHOUSE_PROGRAM_ID), payer, rw(memory)], memData);
  assert.deepEqual(checkWalletAdditions(M, withAdded(M, [write, lh(4, [ro(memory), ro(built.traderAccount)]), close])), { ok: true, added: 3, addedNames: ["MemoryWrite", "AssertAccountDelta", "MemoryClose"] });
  // MemoryWrite만 있고 MemoryClose가 없어도 받는다(rent는 메인 지갑이 맡겼다 돌려받는 소액, 상한 없음)
  assert.deepEqual(checkWalletAdditions(M, withAdded(M, [write])), { ok: true, added: 1, addedNames: ["MemoryWrite"] });
  // memory가 메모리 PDA가 아님(아무 새 계정), 또는 memory_id·bump가 주소와 맞지 않음
  const notPda = lh(0, [ro(LIGHTHOUSE_PROGRAM_ID), ro(SYSTEM_PROGRAM_ID), payer, rw(fakeKey("any-new-account")), ro(built.traderAccount)], memData);
  assert.match(problemsOf(checkWalletAdditions(M, withAdded(M, [notPda]))), /메모리 PDA가 아님/);
  const wrongId = lh(1, [ro(LIGHTHOUSE_PROGRAM_ID), payer, rw(memory)], [4, mem.bump]);
  assert.match(problemsOf(checkWalletAdditions(M, withAdded(M, [wrongId]))), /MemoryClose의 memory가 메모리 PDA가 아님/);

  // payer가 위임 키: 위임 키가 쓰기 가능이 되고, 위임 키를 참조하며, payer도 수수료 지불자가 아니다
  const byDelegate = lh(0, [ro(LIGHTHOUSE_PROGRAM_ID), ro(SYSTEM_PROGRAM_ID), { pubkey: delegate.pub, isSigner: true, isWritable: true }, rw(memory), ro(built.traderAccount)], memData);
  const r1 = checkWalletAdditions(M, withAdded(M, [byDelegate]));
  assert.equal(r1.ok, false);
  assert.match(problemsOf(r1), /계정 권한 바뀜/);
  assert.match(problemsOf(r1), /수수료 지불자가 아닌 서명자/);
  assert.match(problemsOf(r1), /payer가 수수료 지불자가 아님/);
  // memory 자리에 Phoenix 트레이더 계정(금고 메시지의 계정)
  const onTrader = lh(0, [ro(LIGHTHOUSE_PROGRAM_ID), ro(SYSTEM_PROGRAM_ID), payer, rw(built.traderAccount), ro(built.traderAccount)], memData);
  assert.match(problemsOf(checkWalletAdditions(M, withAdded(M, [onTrader]))), /memory가 금고 메시지의 계정/);
  // 계정 자리가 소스와 다름(system program 자리에 다른 프로그램)
  const wrongSlot = lh(0, [ro(LIGHTHOUSE_PROGRAM_ID), ro(fakeKey("not-system")), payer, rw(memory), ro(built.traderAccount)], memData);
  assert.match(problemsOf(checkWalletAdditions(M, withAdded(M, [wrongSlot]))), /계정 자리가 소스와 다름/);
});

test("wallet additions: 다른 프로그램 추가·우선 수수료 추가·명령 변경·명령 삭제는 거부하고 무엇이 다른지 보여 준다", async () => {
  const { M, wallet } = await order();
  const other = checkWalletAdditions(M, withAdded(M, [{ programId: fakeKey("evil-program"), accounts: [], data: Uint8Array.of(1) }]));
  assert.equal(other.ok, false);
  assert.match(!other.ok ? other.problems.join() : "", /허용하지 않는 프로그램 추가/);
  assert.match(!other.ok ? other.problems.join() : "", /명령 수 3 → 4/);

  const cb = checkWalletAdditions(M, withAdded(M, [{ programId: COMPUTE_BUDGET_PROGRAM_ID, accounts: [], data: Uint8Array.of(3, 9, 0, 0, 0, 0, 0, 0, 0) }]));
  assert.match(!cb.ok ? cb.problems.join() : "", /명령 내용·순서 바뀜\(ComputeBudget/);

  // Phoenix 주문 데이터 1바이트 변경(Lighthouse를 함께 붙여도 거부)
  const d = decompileLegacyMessage(M);
  const changed = d.instructions.map((ix, i) => (i === 2 ? { ...ix, data: Uint8Array.from(ix.data, (b, j) => (j === ix.data.length - 1 ? b ^ 1 : b)) } : ix));
  const M2 = compileLegacyMessage(d.feePayer, [...changed, lh(5, [ro(wallet.pub)])], d.recentBlockhash);
  const r = checkWalletAdditions(M, M2);
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.problems.join() : "", /금고 명령 1개가 빠지거나 바뀜/);

  // 우선 수수료 명령 하나를 빼고 Lighthouse로 채움
  const dropped = compileLegacyMessage(d.feePayer, [d.instructions[1]!, d.instructions[2]!, lh(5, [ro(wallet.pub)])], d.recentBlockhash);
  assert.equal(checkWalletAdditions(M, dropped).ok, false);
  // 순서 바꿈
  const swapped = compileLegacyMessage(d.feePayer, [d.instructions[1]!, d.instructions[0]!, d.instructions[2]!], d.recentBlockhash);
  assert.equal(checkWalletAdditions(M, swapped).ok, false);
});

test("wallet additions: 수수료 지불자·블록해시·서명자가 바뀌거나 위임 키가 쓰기 가능이 되면 거부", async () => {
  const { M, wallet, delegate, built } = await order();
  const bh = checkWalletAdditions(M, withAdded(M, [lh(5, [ro(wallet.pub)])], "end", { blockhash: fakeKey("other-bh") }));
  assert.match(!bh.ok ? bh.problems.join() : "", /블록해시 바뀜/);

  const fp = checkWalletAdditions(M, withAdded(M, [], "end", { feePayer: delegate.pub }));
  assert.match(!fp.ok ? fp.problems.join() : "", /수수료 지불자 바뀜/);

  // Lighthouse 명령에 새 서명자를 넣음
  const stranger = fakeKey("new-signer");
  const ns = checkWalletAdditions(M, withAdded(M, [lh(5, [{ pubkey: stranger, isSigner: true, isWritable: false }])]));
  assert.match(!ns.ok ? ns.problems.join() : "", /서명자 바뀜/);
  assert.match(!ns.ok ? ns.problems.join() : "", /새 서명자/);

  // Lighthouse 명령이 위임 키를 쓰기 가능으로 참조
  const dw = checkWalletAdditions(M, withAdded(M, [lh(5, [{ pubkey: delegate.pub, isSigner: false, isWritable: true }])]));
  assert.match(!dw.ok ? dw.problems.join() : "", /계정 권한 바뀜/);
  // 위임 키를 읽기 전용으로만 참조해도 거부(서명 권한이 Lighthouse로 넘어가므로, 리뷰 1회차)
  const dr = checkWalletAdditions(M, withAdded(M, [lh(5, [ro(delegate.pub)])]));
  assert.equal(dr.ok, false);
  assert.match(!dr.ok ? dr.problems.join() : "", /수수료 지불자가 아닌 서명자/);
  const dr2 = checkWalletAdditions(M, withAdded(M, [lh(4, [ro(built.traderAccount), ro(delegate.pub)])]));
  assert.match(!dr2.ok ? dr2.problems.join() : "", /수수료 지불자가 아닌 서명자/);
  // 쓰기 가능한 새 계정(memory 자리가 아님)
  const nw = checkWalletAdditions(M, withAdded(M, [lh(5, [rw(fakeKey("new-writable"))])]));
  assert.match(!nw.ok ? nw.problems.join() : "", /쓰기 가능한 새 계정/);
  // Phoenix 계정의 쓰기 권한을 읽기로 바꾸는 것도(금고 메시지 계정 권한 유지) — 참조만으로는 못 낮추지만, 헤더를 직접 고치면 거부
  const raw = phantomLike(M, wallet.pub, built.traderAccount).slice();
  raw[2] = raw[2]! + 1; // numReadonlyUnsigned + 1 → 마지막 쓰기 계정이 읽기로
  assert.equal(checkWalletAdditions(M, raw).ok, false);
});

test("wallet additions: 허용 목록 밖 종류·계정 수 다름·개수 상한·크기 상한·버전 있는 메시지는 거부", async () => {
  const { M, wallet } = await order();
  assert.equal(Object.keys(LIGHTHOUSE_ALLOWED_INSTRUCTIONS).length, 18);
  const unknown = checkWalletAdditions(M, withAdded(M, [lh(18, [ro(wallet.pub)])]));
  assert.match(!unknown.ok ? unknown.problems.join() : "", /허용하지 않는 Lighthouse 명령 종류: 알 수 없음\(18\)/);
  const empty = checkWalletAdditions(M, withAdded(M, [{ programId: LIGHTHOUSE_PROGRAM_ID, accounts: [ro(wallet.pub)], data: new Uint8Array() }]));
  assert.match(!empty.ok ? empty.problems.join() : "", /빈 데이터/);
  const count = checkWalletAdditions(M, withAdded(M, [lh(5, [ro(wallet.pub), ro(fakeKey("extra"))])]));
  assert.match(!count.ok ? count.problems.join() : "", /계정 수가 다름/);

  const max = Array.from({ length: LIGHTHOUSE_MAX_ADDED }, () => lh(5, [ro(wallet.pub)]));
  assert.equal(checkWalletAdditions(M, withAdded(M, max)).ok, true);
  const tooMany = checkWalletAdditions(M, withAdded(M, [...max, lh(5, [ro(wallet.pub)])]));
  assert.match(!tooMany.ok ? tooMany.problems.join() : "", /너무 많음/);

  const big = checkWalletAdditions(M, withAdded(M, [lh(2, [ro(wallet.pub)], Array.from({ length: 900 }, () => 1))]));
  assert.match(!big.ok ? big.problems.join() : "", /트랜잭션 크기/);

  // 같은 계정 키가 두 번(마지막 키 자리에 수수료 지불자를 복사)
  const dup = withAdded(M, [lh(5, [ro(wallet.pub)])]).slice();
  const n = parseLegacyMessage(dup).accountKeys.length;
  dup.set(dup.subarray(4, 36), 4 + 32 * (n - 1));
  assert.deepEqual(checkWalletAdditions(M, dup), { ok: false, problems: ["중복 계정 키"] });

  const versioned = Uint8Array.of(0x80, ...M);
  assert.deepEqual(checkWalletAdditions(M, versioned), { ok: false, problems: ["버전 있는 트랜잭션 등 형식 바뀜"] });
});

test("서버 재검증(주문, 메인 지갑 수수료): 지갑이 먼저 M'에 서명하고 위임 키가 M'에 서명하면 통과, 규칙 밖이면 무엇이 다른지와 함께 거부", async () => {
  const { M, wallet, delegate, approval, built } = await order();
  const M2 = phantomLike(M, wallet.pub, built.traderAccount);
  const sigs = [await signSolanaMessage(wallet.priv, M2), await signSolanaMessage(delegate.priv, M2)];
  const v = await verifyPhoenixOrderSubmission(bytesToBase64(serializeTransaction(sigs, M2)), approval, CTX, FAKE_PHOENIX_TABLE);
  assert.equal(v.ok, true);
  assert.equal(v.ok && v.walletAdded, 2);
  assert.equal(v.ok && v.txSignature, base58Encode(sigs[0]!));

  // 위임 키가 원래 M에 서명(예전 순서)하면 M'에서 무효
  const oldOrder = [sigs[0]!, await signSolanaMessage(delegate.priv, M)];
  assert.deepEqual(await verifyPhoenixOrderSubmission(bytesToBase64(serializeTransaction(oldOrder, M2)), approval, CTX, FAKE_PHOENIX_TABLE), { ok: false, reason: "bad_signature" });

  // 다른 프로그램을 덧붙인 메시지는 두 서명이 맞아도 거부
  const evil = withAdded(M, [{ programId: fakeKey("evil-program"), accounts: [], data: Uint8Array.of(1) }]);
  const evilSigs = [await signSolanaMessage(wallet.priv, evil), await signSolanaMessage(delegate.priv, evil)];
  const r = await verifyPhoenixOrderSubmission(bytesToBase64(serializeTransaction(evilSigs, evil)), approval, CTX, FAKE_PHOENIX_TABLE);
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.reason, "message_mismatch");
  assert.match((!r.ok && r.detail) || "", /허용하지 않는 프로그램 추가/);
});

test("서버 재검증: 위임 키 수수료(나)는 지갑 서명이 없으므로 Lighthouse 추가도 받지 않는다(바이트 완전 일치)", async () => {
  const wallet = await newKey();
  const delegate = await newKey();
  const approval = fakeApproval({ authority: wallet.pub, delegate: delegate.pub, fee_payer: delegate.pub });
  const built = buildPhoenixOrderMessage(approval, CTX, FAKE_PHOENIX_TABLE);
  const M2 = withAdded(built.message, [lh(5, [ro(delegate.pub)])]);
  const tx = bytesToBase64(serializeTransaction([await signSolanaMessage(delegate.priv, M2)], M2));
  assert.deepEqual(await verifyPhoenixOrderSubmission(tx, approval, CTX, FAKE_PHOENIX_TABLE), { ok: false, reason: "message_mismatch" });
});

test("서버 재검증(위임 설정, signTransaction 폴백): 같은 규칙으로 Lighthouse 추가를 받고, 규칙 밖은 거부", async () => {
  const wallet = await newKey();
  const { message } = buildPhoenixDelegateMessage({ authority: wallet.pub, trader_pda_index: 1, new_position_authority: fakeKey("delegate"), recent_blockhash: CTX.recent_blockhash });
  const expected = { message, signers: [wallet.pub] };
  const M2 = withAdded(message, [lh(5, [ro(wallet.pub)])]);
  const tx = bytesToBase64(serializeTransaction([await signSolanaMessage(wallet.priv, M2)], M2));
  const ok = await verifySignedTransaction(tx, expected, [], { allowWalletAdditions: true });
  assert.equal(ok.ok && ok.walletAdded, 1);
  // 옵션 없이는(바이트 완전 일치) 거부
  assert.deepEqual(await verifySignedTransaction(tx, expected), { ok: false, reason: "message_mismatch" });
  // 새 위임 키를 바꿔 끼운 메시지는 거부
  const { message: swapped } = buildPhoenixDelegateMessage({ authority: wallet.pub, trader_pda_index: 1, new_position_authority: fakeKey("attacker"), recent_blockhash: CTX.recent_blockhash });
  const tx2 = bytesToBase64(serializeTransaction([await signSolanaMessage(wallet.priv, swapped)], swapped));
  assert.equal((await verifySignedTransaction(tx2, expected, [], { allowWalletAdditions: true })).ok, false);
});
