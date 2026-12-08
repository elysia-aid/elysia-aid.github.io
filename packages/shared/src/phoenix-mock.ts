import { sha256 } from "@noble/hashes/sha256";
import { base58Encode } from "./pacifica.js";
import {
  PHOENIX_CU_PRICE_MICRO_LAMPORTS,
  PHOENIX_ORDER_CU_LIMIT,
  PHOENIX_SUBACCOUNT_INDEX,
  phoenixBaseLots,
  phoenixPriceTicks,
  phoenixTraderAccount,
  phoenixU128le,
  phoenixU64le,
  type PhoenixDeployment,
  type PhoenixMainnetTable,
  type PhoenixMarket,
} from "./phoenix.js";
import { compileLegacyMessage, computeBudgetInstructions, findProgramAddress, type SolanaInstruction } from "./solana-tx.js";

/**
 * 가상 Phoenix(mock-phoenix, 이슈 #157). 개발·테스트 모드에서 enclave의 Phoenix 다리를 시험하는 가상 거래소 명세다(이 파일이 기준).
 *
 * - 진입·탈출(IOC)은 메인넷 Phoenix와 같은 명령 바이트(phoenix.ts buildPhoenixIocMessage 한 벌)를 쓰고, 프로그램 ID·계정만 가짜다.
 *   가짜 프로그램 ID는 메인넷에 배포된 프로그램이 아니므로, 여기서 만든 메시지는 메인넷에서 실행될 수 없다(규칙 11).
 * - 손절(TP/SL)과 개별 취소는 가상 거래소 명령이다. 메인넷 Phoenix의 조건부 주문(PlacePositionConditionalOrder)·취소 명령 바이트는
 *   이 저장소에서 아직 확인하지 않았다. 메인넷 Phoenix 다리를 열 때(규칙 1 개정 뒤, 사용자 결정 2026-12-08) 그 명령으로 바꾸고
 *   이 가상 명령은 시험에만 남긴다. 손절 방식은 (나) 따로 보내는 손절 + 작은 한도(사용자 결정 2026-12-08, #157 질문 3).
 * - 서명 유효 시간: 가상 체인 슬롯은 시각에서 정해진다(phoenixMockSlotAt). enclave는 검증한 오라클 시각 + 서명 유효 시간(5초)의
 *   슬롯을 lastValidSlot으로 넣는다. 가상 거래소는 그 슬롯이 지난 메시지를 받지 않는다. BAS가 주는 값은 recent blockhash뿐이다.
 * - 수수료 지불자는 위임장 다리의 고정 주소(phoenix_account.fee_payer)다. 지금 결정은 실행 키(위임 키) 자신이 내는 것이고(메인 지갑이
 *   승인 때 소액 SOL을 보냄), 남은 SOL은 금고가 건마다 서명한 반환 요청으로만 메인 지갑에 돌려보낸다(CLAUDE.md 규칙 1 "Phoenix 위임 키의
 *   예외", 사용자 결정 2026-12-08). 가상 거래소의 반환은 가상 이체 명령(buildPhoenixMockFeeReturnMessage)이고, 진짜 System Program 이체
 *   (phoenix.ts buildPhoenixFeeReturnMessage)는 메인넷 칸을 열 때 쓴다. 대납 키로 나누면(추후 보완) 그 칸은 BAS 쪽 지불자가 enclave 서명 뒤에 채운다.
 */

const utf8 = (s: string) => new TextEncoder().encode(s);
/** 가짜 주소: sha256("elysia-aid mock-phoenix: " + 이름). 개인키가 없는 32바이트 값이다 */
const mockKey = (label: string): string => base58Encode(sha256(utf8(`elysia-aid mock-phoenix: ${label}`)));

export const PHOENIX_MOCK_PROGRAM_ID = mockKey("program");

export const PHOENIX_MOCK_DEPLOYMENT: PhoenixDeployment = Object.freeze({
  programId: PHOENIX_MOCK_PROGRAM_ID,
  logAuthority: findProgramAddress(["log"], PHOENIX_MOCK_PROGRAM_ID).address,
  globalConfiguration: findProgramAddress(["global"], PHOENIX_MOCK_PROGRAM_ID).address,
});

/** 가상 Phoenix 표(SOL 한 마켓). 틱·lot은 메인넷 SOL과 같게, 상한은 시험용으로 넉넉하게(enclave 위임장 한도가 실제 한도다) */
export const PHOENIX_MOCK_TABLE: PhoenixMainnetTable = Object.freeze({
  perp_asset_map: mockKey("perp_asset_map"),
  global_trader_index: Object.freeze([mockKey("global_trader_index")]),
  active_trader_buffer: Object.freeze([mockKey("active_trader_buffer")]),
  markets: Object.freeze([
    Object.freeze({ symbol: "SOL", orderbook: mockKey("orderbook:SOL"), tick_size_usdc: "0.01", base_lot_size: "0.01", max_base_size: "1000", max_price_usdc: "100000" }),
  ]),
  sponsor_fee_payers: Object.freeze([]),
  source: "가상 Phoenix 명세(packages/shared/src/phoenix-mock.ts, 이슈 #157). 메인넷 값이 아니다",
});

// ── 가상 체인 시각 ───────────────────────────────────────────────────

/** 가상 체인 슬롯 0의 시각(2026-01-01T00:00:00Z)과 슬롯 길이(메인넷 목표값과 같은 400ms) */
export const PHOENIX_MOCK_GENESIS_MS = 1_767_225_600_000;
export const PHOENIX_MOCK_SLOT_MS = 400;

/** 시각(유닉스 ms)의 가상 슬롯(내림). 슬롯 0 이전은 예외 */
export function phoenixMockSlotAt(ms: number): bigint {
  if (!Number.isSafeInteger(ms) || ms < PHOENIX_MOCK_GENESIS_MS) throw new Error("mock phoenix: time before the mock genesis");
  return BigInt(Math.floor((ms - PHOENIX_MOCK_GENESIS_MS) / PHOENIX_MOCK_SLOT_MS));
}

// ── 가상 손절·취소 명령 ──────────────────────────────────────────────

const mockDisc = (name: string) => sha256(utf8(`mock-phoenix:${name}`)).slice(0, 8);

/**
 * 손절: create(새 ID), replace(살아 있는 같은 ID에만, 체결·취소된 ID는 거부), upsert(살아 있으면 교체, 끝났으면 거부, 처음이면 새로).
 * 가상 거래소는 같은 ID의 create를 거부한다(재전송 방어, 결정 D4). 손절은 항상 reduce-only이고 트리거는 표시 가격 기준이다
 */
export const PHOENIX_MOCK_DISCRIMINATORS = Object.freeze({
  stopCreate: mockDisc("create_stop_order"),
  stopReplace: mockDisc("replace_stop_order"),
  stopUpsert: mockDisc("upsert_stop_order"),
  cancel: mockDisc("cancel_order_by_client_order_id"),
});

export type PhoenixMockStopKind = "create" | "replace" | "upsert";

export interface PhoenixMockStopPacket {
  kind: PhoenixMockStopKind;
  side: "buy" | "sell";
  triggerTicks: bigint;
  limitTicks: bigint;
  numBaseLots: bigint;
  clientOrderId: bigint;
  lastValidSlot: bigint;
}

/** 손절 명령 데이터: 판별자 + 방향 u8 + 트리거 틱 u64 + 지정가 틱 u64 + lot u64 + client order id u128 + lastValidSlot u64 + reduce-only(128) */
export function encodePhoenixMockStop(p: PhoenixMockStopPacket): Uint8Array {
  const disc = p.kind === "create" ? PHOENIX_MOCK_DISCRIMINATORS.stopCreate : p.kind === "replace" ? PHOENIX_MOCK_DISCRIMINATORS.stopReplace : PHOENIX_MOCK_DISCRIMINATORS.stopUpsert;
  return concat([
    disc,
    Uint8Array.of(p.side === "buy" ? 0 : 1),
    phoenixU64le(p.triggerTicks),
    phoenixU64le(p.limitTicks),
    phoenixU64le(p.numBaseLots),
    phoenixU128le(p.clientOrderId),
    phoenixU64le(p.lastValidSlot),
    Uint8Array.of(128),
  ]);
}

/** 개별 취소 명령 데이터: 판별자 + client order id u128 + lastValidSlot u64 */
export function encodePhoenixMockCancel(p: { clientOrderId: bigint; lastValidSlot: bigint }): Uint8Array {
  return concat([PHOENIX_MOCK_DISCRIMINATORS.cancel, phoenixU128le(p.clientOrderId), phoenixU64le(p.lastValidSlot)]);
}

/** 다리 계정 값: 위임장 phoenix_account와 봉인한 거래 전용 키(위임 키)의 공개키 */
export interface PhoenixLegAccounts {
  authority: string;
  traderPdaIndex: number;
  feePayer: string;
  delegate: string;
}

function mockInstruction(acc: PhoenixLegAccounts, market: PhoenixMarket, data: Uint8Array): SolanaInstruction {
  const d = PHOENIX_MOCK_DEPLOYMENT;
  return {
    programId: d.programId,
    accounts: [
      { pubkey: d.programId, isSigner: false, isWritable: false },
      { pubkey: d.logAuthority, isSigner: false, isWritable: false },
      { pubkey: d.globalConfiguration, isSigner: false, isWritable: true },
      { pubkey: acc.delegate, isSigner: true, isWritable: false },
      { pubkey: phoenixTraderAccount(acc.authority, acc.traderPdaIndex, PHOENIX_SUBACCOUNT_INDEX, d.programId), isSigner: false, isWritable: true },
      { pubkey: market.orderbook, isSigner: false, isWritable: true },
    ],
    data,
  };
}

function mockMessage(acc: PhoenixLegAccounts, ix: SolanaInstruction, recentBlockhash: string): { message: Uint8Array; signers: string[] } {
  if (acc.delegate === acc.authority) throw new Error("위임 키가 메인 지갑과 같습니다.");
  const message = compileLegacyMessage(acc.feePayer, [...computeBudgetInstructions(PHOENIX_ORDER_CU_LIMIT, PHOENIX_CU_PRICE_MICRO_LAMPORTS), ix], recentBlockhash);
  return { message, signers: acc.feePayer === acc.delegate ? [acc.feePayer] : [acc.feePayer, acc.delegate] };
}

export interface PhoenixMockStopArgs {
  kind: PhoenixMockStopKind;
  side: "buy" | "sell";
  size: string;
  trigger: string;
  limit: string;
  clientOrderId: bigint;
  lastValidSlot: bigint;
}

/** 가상 Phoenix 손절 메시지. 틱·lot 배수가 아니거나 수량 상한을 넘으면 예외 */
export function buildPhoenixMockStopMessage(acc: PhoenixLegAccounts, market: PhoenixMarket, s: PhoenixMockStopArgs, recentBlockhash: string): { message: Uint8Array; signers: string[] } {
  const data = encodePhoenixMockStop({
    kind: s.kind,
    side: s.side,
    triggerTicks: phoenixPriceTicks(s.trigger, market),
    limitTicks: phoenixPriceTicks(s.limit, market),
    numBaseLots: phoenixBaseLots(s.size, market),
    clientOrderId: s.clientOrderId,
    lastValidSlot: s.lastValidSlot,
  });
  return mockMessage(acc, mockInstruction(acc, market, data), recentBlockhash);
}

/** 가상 Phoenix 개별 취소 메시지(client order id 하나) */
export function buildPhoenixMockCancelMessage(
  acc: PhoenixLegAccounts,
  market: PhoenixMarket,
  c: { clientOrderId: bigint; lastValidSlot: bigint },
  recentBlockhash: string,
): { message: Uint8Array; signers: string[] } {
  return mockMessage(acc, mockInstruction(acc, market, encodePhoenixMockCancel(c)), recentBlockhash);
}

/** 가상 수수료 SOL 반환 명령 판별자 */
export const PHOENIX_MOCK_FEE_RETURN_DISCRIMINATOR = mockDisc("fee_return_transfer");

/** 가상 반환 명령 데이터: 판별자 8바이트 + lamports u64 LE */
export function encodePhoenixMockFeeReturn(lamports: bigint): Uint8Array {
  return concat([PHOENIX_MOCK_FEE_RETURN_DISCRIMINATOR, phoenixU64le(lamports)]);
}

/**
 * 가상 Phoenix의 수수료 SOL 반환(이슈 #157 리뷰 3차). 진짜 System Program 이체가 아니라 가짜 프로그램 ID로 보내는 가상 이체다.
 * 그래서 개발·테스트 모드에서 서명한 반환 메시지는 BAS가 메인넷 blockhash를 넣어도 메인넷에서 실행될 수 없다(규칙 11).
 * 계정·서명자 모양은 진짜 이체(phoenix.ts buildPhoenixFeeReturnMessage)와 같다: 위임 키(지불자·유일한 서명자) → 메인 지갑
 */
export function buildPhoenixMockFeeReturnMessage(a: { delegate: string; authority: string; lamports: bigint; recentBlockhash: string }): Uint8Array {
  if (a.delegate === a.authority) throw new Error("위임 키가 메인 지갑과 같습니다.");
  if (a.lamports <= 0n || a.lamports > (1n << 64n) - 1n) throw new Error("mock phoenix: fee return lamports out of range");
  const ix: SolanaInstruction = {
    programId: PHOENIX_MOCK_PROGRAM_ID,
    accounts: [
      { pubkey: a.delegate, isSigner: true, isWritable: true },
      { pubkey: a.authority, isSigner: false, isWritable: true },
    ],
    data: encodePhoenixMockFeeReturn(a.lamports),
  };
  return compileLegacyMessage(a.delegate, [ix], a.recentBlockhash);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
