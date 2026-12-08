import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ArbRunParams, checkArbParams, type ArbRunParamsInput } from "../src/arb-params.js";
import { ARB_VENUE_CAPABILITIES, PHOENIX_FEE_SOL_MAX_LAMPORTS, isPhoenixVenue, resolveStopMode } from "../src/arb-policy.js";
import { base58Encode, pacificaClientOrderId } from "../src/pacifica.js";
import { buildPhoenixFeeReturnMessage, parsePhoenixRunClientOrderId, phoenixRunClientOrderId } from "../src/phoenix.js";
import { PHOENIX_MOCK_GENESIS_MS, PHOENIX_MOCK_PROGRAM_ID, phoenixMockSlotAt } from "../src/phoenix-mock.js";
import { PHOENIX_PROGRAM_ID } from "../src/phoenix.js";
import { SYSTEM_PROGRAM_ID, parseLegacyMessage, systemTransferInstruction } from "../src/solana-tx.js";
import { EnclaveFeeReturnAuth, feeReturnMacMessage } from "../src/enclave/index.js";
import { DAY, T0 } from "./arb-fixtures.js";

/** Phoenix enclave 다리(이슈 #157) 공유 부품. 키·주소는 시험 상수 */
const key32 = (label: string) => base58Encode(new Uint8Array(createHash("sha256").update(label).digest()));
const A = key32("test authority");
const D = key32("test delegate");
const P = key32("test payer");

test("phoenix run order id: the Pacifica UUID layout as a u128 decimal, round trip; anything else is not a run id", () => {
  const f = { runHash: "0123456789abcd", serial: 7, kind: "stop" as const, generation: 1, tail: "00002a" };
  const id = phoenixRunClientOrderId(f);
  assert.match(id, /^[1-9]\d*$/);
  assert.equal(BigInt(id), BigInt("0x" + pacificaClientOrderId(f).replace(/-/g, "")));
  assert.deepEqual(parsePhoenixRunClientOrderId(id), { ...f });
  for (const bad of ["0", "01", "-1", "1.5", "abc", (1n << 128n).toString(), "1".repeat(40), ""]) assert.equal(parsePhoenixRunClientOrderId(bad), null, bad);
});

test("system transfer: instruction 2 with u64 LE lamports, from signs and both are writable; zero, overflow and self transfer are refused", () => {
  const ix = systemTransferInstruction(D, A, 1_234_567n);
  assert.equal(ix.programId, SYSTEM_PROGRAM_ID);
  assert.deepEqual(Array.from(ix.data), [2, 0, 0, 0, 0x87, 0xd6, 0x12, 0, 0, 0, 0, 0]);
  assert.deepEqual(ix.accounts, [
    { pubkey: D, isSigner: true, isWritable: true },
    { pubkey: A, isSigner: false, isWritable: true },
  ]);
  assert.throws(() => systemTransferInstruction(D, A, 0n));
  assert.throws(() => systemTransferInstruction(D, A, 1n << 64n));
  assert.throws(() => systemTransferInstruction(D, D, 1n));
});

test("fee return message: one transfer, the delegate pays and is the only signer, the main wallet receives; nothing else", () => {
  const bh = key32("test blockhash");
  const m = parseLegacyMessage(buildPhoenixFeeReturnMessage({ delegate: D, authority: A, lamports: 5000n, recentBlockhash: bh }));
  assert.equal(m.numSigners, 1);
  assert.deepEqual(m.accountKeys, [D, A, SYSTEM_PROGRAM_ID]);
  assert.equal(m.recentBlockhash, bh);
  assert.equal(m.instructions.length, 1);
  assert.equal(m.instructions[0]!.programId, SYSTEM_PROGRAM_ID);
  assert.throws(() => buildPhoenixFeeReturnMessage({ delegate: A, authority: A, lamports: 5000n, recentBlockhash: bh }));
});

test("fee return mac message: fixed domain and field order; line breaks and malformed auth are refused", () => {
  const f = { run_id: "run_1", serial: 2, venue: "mock-phoenix", market: "SOL", recipient: A, lamports: "1000", nonce: "ab".repeat(32) };
  assert.equal(feeReturnMacMessage(f), ["elysia-aid.enclave-fee-return v1", "run_1", "2", "mock-phoenix", "SOL", A, "1000", "ab".repeat(32)].join("\n"));
  assert.throws(() => feeReturnMacMessage({ ...f, market: "SOL\nBTC" }));
  assert.equal(EnclaveFeeReturnAuth.safeParse({ lamports: "1000", nonce: "ab".repeat(32), mac: "cd".repeat(32) }).success, true);
  for (const lamports of ["0", "01", "-1", "1.5", "18446744073709551616"]) {
    assert.equal(EnclaveFeeReturnAuth.safeParse({ lamports, nonce: "ab".repeat(32), mac: "cd".repeat(32) }).success, false, lamports);
  }
  assert.equal(EnclaveFeeReturnAuth.safeParse({ lamports: "1", nonce: "AB".repeat(32), mac: "cd".repeat(32) }).success, false);
});

test("mock-phoenix: test mode only, separate stop, not the mainnet program; the mock slot clock is deterministic", () => {
  const c = ARB_VENUE_CAPABILITIES["mock-phoenix"];
  assert.deepEqual([...c.openIn], ["test"]);
  assert.equal(resolveStopMode("mock-phoenix"), "separate");
  assert.ok(isPhoenixVenue("mock-phoenix") && isPhoenixVenue("phoenix") && !isPhoenixVenue("mock-dex"));
  assert.notEqual(PHOENIX_MOCK_PROGRAM_ID, PHOENIX_PROGRAM_ID);
  assert.equal(phoenixMockSlotAt(PHOENIX_MOCK_GENESIS_MS), 0n);
  assert.equal(phoenixMockSlotAt(PHOENIX_MOCK_GENESIS_MS + 4_000), 10n);
});

function phxParams(account: Record<string, unknown> | undefined, venue = "mock-phoenix"): ArbRunParamsInput {
  return {
    legs: [
      {
        venue,
        market: "SOL",
        instrument: "perp",
        side: "short",
        oracle_feed_id: "test:SOL-USD",
        margin_budget_usdc: "200",
        notional_budget_usdc: "600",
        max_order_notional_usdc: "150",
        stop_mode: "separate",
        account_scope: "shared",
        personal_reduction_accepted: true,
        ...(account ? { phoenix_account: account } : {}),
      },
      {
        venue: "mock-cex-a",
        market: "SOLUSDT",
        instrument: "perp",
        side: "long",
        oracle_feed_id: "test:SOL-USD",
        margin_budget_usdc: "200",
        notional_budget_usdc: "600",
        max_order_notional_usdc: "150",
        stop_mode: "attached",
        account_scope: "dedicated",
        personal_reduction_accepted: false,
      },
    ],
    leverage: 3,
    price_tolerance_bps: { entry: 30, exit: 100 },
    stop: { price_bps: 300, limit_tolerance_bps: 100, run_loss_limit_usdc: "40" },
    window: { entry_start_s: T0, entry_expires_s: T0 + DAY, exit_expires_s: T0 + 2 * DAY },
    one_leg_wait_s: 30,
    limit_class: "small",
  } as ArbRunParamsInput;
}
const codes = (p: ArbRunParamsInput) => {
  const parsed = ArbRunParams.safeParse(p);
  if (!parsed.success) return ["parse_error"];
  const r = checkArbParams(parsed.data, { mode: "test" });
  return r.ok ? ["ok"] : [...new Set(r.reasons.map((x) => x.code))];
};

test("phoenix account in the mandate: required on Phoenix legs only; the payer is not the main wallet; the fee SOL sent is capped", () => {
  const acc = { authority: A, trader_pda_index: 0, fee_payer: D, fee_sol_sent_lamports: "2000000" };
  assert.deepEqual(codes(phxParams(acc)), ["ok"]);
  assert.deepEqual(codes(phxParams({ ...acc, fee_payer: P })), ["ok"]);
  assert.deepEqual(codes(phxParams({ authority: A, trader_pda_index: 0, fee_payer: D })), ["ok"], "no fee SOL sent: no return possible, still opens");
  assert.deepEqual(codes(phxParams(undefined)), ["venue_account_invalid"]);
  assert.deepEqual(codes(phxParams({ ...acc, fee_payer: A })), ["venue_account_invalid"]);
  assert.deepEqual(codes(phxParams({ ...acc, fee_sol_sent_lamports: (PHOENIX_FEE_SOL_MAX_LAMPORTS + 1n).toString() })), ["venue_account_invalid"]);
  assert.deepEqual(codes(phxParams({ ...acc, fee_sol_sent_lamports: PHOENIX_FEE_SOL_MAX_LAMPORTS.toString() })), ["ok"]);
  assert.deepEqual(codes(phxParams({ ...acc, trader_pda_index: 1 })), ["parse_error"]);
  assert.deepEqual(codes(phxParams({ ...acc, fee_sol_sent_lamports: "0" })), ["parse_error"]);
  assert.deepEqual(codes(phxParams({ ...acc, extra: 1 })), ["parse_error"]);
  // 다른 거래소 다리에 Phoenix 계정 값이 있으면 거부
  const p = phxParams(acc);
  const stray = { ...p, legs: [p.legs[0], { ...p.legs[1], phoenix_account: acc }] } as ArbRunParamsInput;
  assert.deepEqual(codes(stray), ["venue_account_invalid"]);
  // 메인넷 phoenix는 test 모드에서 열리지 않는다
  assert.ok(codes(phxParams(acc, "phoenix")).includes("venue_closed"));
});
