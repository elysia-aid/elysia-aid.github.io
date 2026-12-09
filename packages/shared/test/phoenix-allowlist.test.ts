import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { base58Encode } from "../src/pacifica.js";
import { PHOENIX_DISCRIMINATORS, buildPhoenixIocMessage } from "../src/phoenix.js";
import { PHOENIX_MOCK_DEPLOYMENT, PHOENIX_MOCK_DISCRIMINATORS, PHOENIX_MOCK_FEE_RETURN_DISCRIMINATOR, PHOENIX_MOCK_PROGRAM_ID, PHOENIX_MOCK_TABLE } from "../src/phoenix-mock.js";
import {
  PHOENIX_FLIGHT_PROGRAM_ID,
  PHOENIX_NEVER_SIGNED,
  phoenixInstructionDiscriminator,
  phoenixMessageProblems,
  phoenixNeverSignedDiscriminators,
  type PhoenixMessageRule,
} from "../src/phoenix-allowlist.js";
import { COMPUTE_BUDGET_PROGRAM_ID, SYSTEM_PROGRAM_ID, compileLegacyMessage, computeBudgetInstructions, systemTransferInstruction, type SolanaInstruction } from "../src/solana-tx.js";

/** enclave Phoenix 명령 허용 목록 검사(이슈 #190). 키·주소는 시험 상수다(실제 지갑이 아니다) */
const key32 = (label: string) => base58Encode(new Uint8Array(createHash("sha256").update(label).digest()));
const A = key32("test authority");
const D = key32("test delegate");
const P = key32("test payer");
const X = key32("test other wallet");
const TRADER = key32("test trader account");
const BH = key32("test blockhash");

/** 판별자를 이 시험에서 따로 계산한다(구현의 계산을 그대로 믿지 않게) */
const anchorDisc = (name: string) => new Uint8Array(createHash("sha256").update(`global:${name}`).digest()).slice(0, 8);
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

const orderRule: PhoenixMessageRule = { programId: PHOENIX_MOCK_PROGRAM_ID, allowed: [PHOENIX_DISCRIMINATORS.placeMarketOrder], computeBudget: true, maxUnitPriceMicroLamports: 10_000n, feePayer: D, delegate: D };

function phoenixIx(disc: Uint8Array, programId = PHOENIX_MOCK_PROGRAM_ID, signer = D): SolanaInstruction {
  return {
    programId,
    accounts: [
      { pubkey: signer, isSigner: true, isWritable: false },
      { pubkey: TRADER, isSigner: false, isWritable: true },
    ],
    data: Uint8Array.from([...disc, ...new Uint8Array(24)]),
  };
}
const withBudget = (...ixs: SolanaInstruction[]) => compileLegacyMessage(D, [...computeBudgetInstructions(1_000_000, 10_000n), ...ixs], BH);

test("phoenix never-signed list: SDK names map to Anchor discriminators, none collides with an allowed instruction", () => {
  const all = phoenixNeverSignedDiscriminators();
  // 이슈 #190이 묻는 경로가 모두 목록에 있다
  for (const name of ["create_escrow_request", "transfer_spot", "swap_native", "swap_spot_with_usdc", "authorized_transfer_collateral", "transfer_native_sol", "set_permission_delegated", "delegate_trader"]) {
    assert.ok(all.some((n) => n.name === name), name);
  }
  for (const n of all) assert.equal(hex(n.disc), hex(anchorDisc(n.name)), n.name);
  assert.equal(hex(phoenixInstructionDiscriminator("place_market_order")), hex(PHOENIX_DISCRIMINATORS.placeMarketOrder));
  const allowed = [PHOENIX_DISCRIMINATORS.placeMarketOrder, ...Object.values(PHOENIX_MOCK_DISCRIMINATORS), PHOENIX_MOCK_FEE_RETURN_DISCRIMINATOR].map(hex);
  for (const n of all) assert.equal(allowed.includes(hex(n.disc)), false, n.name);
  // 이름이 겹치지 않는다(범주를 옮길 때 실수 방지)
  const names = Object.values(PHOENIX_NEVER_SIGNED).flat();
  assert.equal(new Set(names).size, names.length);
});

test("phoenix allowlist: the enclave-shaped IOC order passes", () => {
  const built = buildPhoenixIocMessage({
    deployment: PHOENIX_MOCK_DEPLOYMENT,
    table: PHOENIX_MOCK_TABLE,
    market: PHOENIX_MOCK_TABLE.markets[0]!,
    authority: A,
    traderPdaIndex: 0,
    delegate: D,
    feePayer: P,
    side: "buy",
    size: "0.5",
    limitPrice: "200",
    clientOrderId: 7n,
    reduceOnly: false,
    lastValidSlot: 100n,
    recentBlockhash: BH,
  });
  assert.deepEqual(phoenixMessageProblems(built.message, { ...orderRule, feePayer: P }), []);
  // 같은 메시지를 다른 서명 종류(취소) 규칙으로 보면 막힌다
  assert.notDeepEqual(phoenixMessageProblems(built.message, { ...orderRule, feePayer: P, allowed: [PHOENIX_MOCK_DISCRIMINATORS.cancel] }), []);
});

test("phoenix allowlist: escrow, TransferSpot, swap, collateral moves, withdraw and authority changes are refused even under the right program", () => {
  for (const { name, disc } of phoenixNeverSignedDiscriminators()) {
    const problems = phoenixMessageProblems(withBudget(phoenixIx(disc)), orderRule);
    assert.ok(problems.some((p) => p.includes(`${name} is never signed`)), `${name}: ${problems.join("; ")}`);
  }
  // 알 수 없는 판별자도 허용 목록 밖
  assert.ok(phoenixMessageProblems(withBudget(phoenixIx(anchorDisc("something_new"))), orderRule).some((p) => p.includes("not in the allowlist")));
  assert.ok(phoenixMessageProblems(withBudget({ ...phoenixIx(new Uint8Array(0)), data: Uint8Array.of(1, 2, 3) }), orderRule).some((p) => p.includes("not in the allowlist")));
});

test("phoenix allowlist: Flight (builder fee), System Program (transfer, durable nonce advance) and other programs are refused", () => {
  const order = phoenixIx(PHOENIX_DISCRIMINATORS.placeMarketOrder);
  // Flight 경유 주문: 프로그램이 Flight
  const flight = phoenixMessageProblems(withBudget(phoenixIx(PHOENIX_DISCRIMINATORS.placeMarketOrder, PHOENIX_FLIGHT_PROGRAM_ID)), orderRule);
  assert.ok(flight.some((p) => p.includes(`program ${PHOENIX_FLIGHT_PROGRAM_ID} is not allowed`)), flight.join("; "));
  // 주문 옆에 붙인 이체
  const transfer = phoenixMessageProblems(withBudget(order, systemTransferInstruction(D, X, 1n)), orderRule);
  assert.ok(transfer.some((p) => p.includes(`program ${SYSTEM_PROGRAM_ID} is not allowed`)), transfer.join("; "));
  // durable nonce advance(System Program 명령 4)를 앞에 둔 메시지
  const advance: SolanaInstruction = { programId: SYSTEM_PROGRAM_ID, accounts: [{ pubkey: X, isSigner: false, isWritable: true }, { pubkey: D, isSigner: true, isWritable: false }], data: Uint8Array.of(4, 0, 0, 0) };
  const nonce = phoenixMessageProblems(compileLegacyMessage(D, [advance, order], BH), orderRule);
  assert.ok(nonce.some((p) => p.includes("is not allowed")), nonce.join("; "));
  // 메인넷 Phoenix 프로그램 ID도 가상 다리 규칙에서는 다른 프로그램이다
  assert.ok(phoenixMessageProblems(withBudget(phoenixIx(PHOENIX_DISCRIMINATORS.placeMarketOrder, "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih")), orderRule).length > 0);
});

test("phoenix allowlist: one phoenix instruction only, compute budget limit/price only, signers are the payer and the delegate only", () => {
  const order = phoenixIx(PHOENIX_DISCRIMINATORS.placeMarketOrder);
  assert.deepEqual(phoenixMessageProblems(withBudget(order), orderRule), []);
  assert.ok(phoenixMessageProblems(withBudget(order, order), orderRule).some((p) => p.includes("exactly one phoenix instruction")));
  assert.ok(phoenixMessageProblems(compileLegacyMessage(D, computeBudgetInstructions(1_000_000, 0n), BH), orderRule).some((p) => p.includes("found 0")));
  // RequestHeapFrame(1) 등 다른 Compute Budget 명령
  const heap: SolanaInstruction = { programId: COMPUTE_BUDGET_PROGRAM_ID, accounts: [], data: Uint8Array.of(1, 0, 0, 4, 0) };
  assert.ok(phoenixMessageProblems(compileLegacyMessage(D, [heap, order], BH), orderRule).some((p) => p.includes("other than unit limit or price")));
  // 단위 가격은 상한까지, 단위 한도·가격 명령은 각각 한 번만(리뷰 2회차: 우선 수수료로 수수료 SOL을 쓰지 못하게)
  assert.ok(phoenixMessageProblems(compileLegacyMessage(D, [...computeBudgetInstructions(1_000_000, 10_001n), order], BH), orderRule).some((p) => p.includes("price above the cap")));
  const [lim, price] = computeBudgetInstructions(1_000_000, 10_000n) as [SolanaInstruction, SolanaInstruction];
  assert.ok(phoenixMessageProblems(compileLegacyMessage(D, [lim, price, price, order], BH), orderRule).some((p) => p.includes("more than one compute unit price")));
  assert.ok(phoenixMessageProblems(compileLegacyMessage(D, [lim, lim, price, order], BH), orderRule).some((p) => p.includes("more than one compute unit limit")));
  // 수수료 반환처럼 Compute Budget을 허용하지 않는 종류
  const feeRule = { ...orderRule, allowed: [PHOENIX_MOCK_FEE_RETURN_DISCRIMINATOR], computeBudget: false };
  assert.ok(phoenixMessageProblems(withBudget(phoenixIx(PHOENIX_MOCK_FEE_RETURN_DISCRIMINATOR)), feeRule).some((p) => p.includes("compute budget is not allowed")));
  assert.deepEqual(phoenixMessageProblems(compileLegacyMessage(D, [phoenixIx(PHOENIX_MOCK_FEE_RETURN_DISCRIMINATOR)], BH), feeRule), []);
  // 다른 서명자(예: 메인 지갑을 서명자로 끼움), 다른 수수료 지불자, 위임 키가 서명하지 않는 메시지
  assert.ok(phoenixMessageProblems(withBudget(order, phoenixIx(PHOENIX_DISCRIMINATORS.placeMarketOrder, PHOENIX_MOCK_PROGRAM_ID, A)), orderRule).some((p) => p.includes(`unexpected signer ${A}`)));
  assert.ok(phoenixMessageProblems(compileLegacyMessage(X, [order], BH), orderRule).some((p) => p.includes("fee payer")));
  assert.ok(phoenixMessageProblems(compileLegacyMessage(P, [phoenixIx(PHOENIX_DISCRIMINATORS.placeMarketOrder, PHOENIX_MOCK_PROGRAM_ID, P)], BH), { ...orderRule, feePayer: P }).some((p) => p.includes("does not sign")));
  // 읽을 수 없는 바이트
  assert.ok(phoenixMessageProblems(Uint8Array.of(1, 2), orderRule)[0]!.startsWith("unreadable message"));
});
