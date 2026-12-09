import { sha256 } from "@noble/hashes/sha256";
import { COMPUTE_BUDGET_PROGRAM_ID, bytesEqual, parseLegacyMessage } from "./solana-tx.js";

/**
 * enclave가 Phoenix 다리에서 서명하는 Solana 메시지의 명령 허용 목록 검사(이슈 #190, docs/arb-solana-phoenix-delegate.md P1·P2, 8절).
 *
 * enclave는 메시지를 구조화된 값으로 스스로 만든다(규칙 3). 이 검사는 만든 메시지를 서명 직전에 다시 읽어, 만드는 코드가 바뀌거나
 * 잘못돼도 허용 목록 밖 명령이 위임 키 서명을 받지 못하게 하는 두 번째 관문이다. 막는 쪽 기본값이다: 아래를 모두 만족해야 통과한다.
 *
 * - 프로그램: 그 다리의 Phoenix 프로그램 하나와(필요하면) Compute Budget뿐. 그래서 System Program(이체·durable nonce advance),
 *   Flight(빌더 수수료 경유 주문), SPL Token, 그 밖의 프로그램이 든 메시지는 서명하지 않는다.
 * - Compute Budget: SetComputeUnitLimit(2)·SetComputeUnitPrice(3)만, 정해진 길이로.
 * - Phoenix 명령: 정확히 하나이고, 앞 8바이트 판별자가 그 서명 종류의 허용 판별자 중 하나이며, 아래 PHOENIX_NEVER_SIGNED 판별자가 아니다.
 * - 서명자: 수수료 지불자와 위임 키뿐(위임장 계정 값). 첫 계정은 수수료 지불자다.
 */

/**
 * enclave가 Phoenix에서 어떤 경우에도 서명하지 않는 명령 이름(Anchor 판별자 = sha256("global:" + 이름) 앞 8바이트).
 * 이름은 공개 npm `@ellipsis-labs/rise@0.14.1` `src/core/discriminants.ts`(2026-12-09 읽음)를 따랐다. 프로그램 소스·IDL은 공개되지 않았다.
 * 허용 판별자는 이 목록과 겹치면 안 된다(시험으로 확인). 목록은 서명 거부의 근거가 아니다(허용 목록 밖은 모두 거부). 거부를 분명히 하는 표다.
 */
export const PHOENIX_NEVER_SIGNED = Object.freeze({
  /** 다른 지갑의 계정으로 현금·잠긴 입금을 보내는 에스크로(P2-2). 위임 키 송신 불가는 상품 팀 로컬 시험 보고뿐이다 */
  escrow: Object.freeze(["create_escrow_account", "create_escrow_request", "accept_escrow_request", "cancel_escrow_request"]),
  /** 스팟 담보 이동(P2-7). 받는 쪽이 같은 지갑 계정으로 제한되는지 프로그램 기준 미확인 */
  spot_transfer: Object.freeze(["transfer_spot", "transfer_spot_from_child_to_parent", "transfer_native_sol", "transfer_native_sol_from_child_to_parent"]),
  /** 위임 키 스왑(P2-1). 계정 선호 비트가 꺼져 있으면 위임 키가 고른 장소로 담보를 돌릴 수 있다 */
  swap: Object.freeze(["swap_native", "swap_spot_with_usdc", "swap_spot_with_sol", "swap_spot_with_spot"]),
  /** 같은 지갑 계정 사이 담보 이동(규칙 1 "Phoenix 위임 키의 예외": 막지 않되 enclave는 서명하지 않는다). Flight 빌더 수수료 징수 경로 포함(P2-3) */
  collateral_transfer: Object.freeze(["transfer_collateral", "authorized_transfer_collateral", "transfer_collateral_child_to_parent", "withdraw_to_target_leverage"]),
  /** 출금·입금(지갑 전용이지만 표에 둔다) */
  withdraw_deposit: Object.freeze(["withdraw_funds", "withdraw_funds_with_fee", "withdraw_spot", "withdraw_spot_with_fee", "withdraw_native_sol", "deposit_funds"]),
  /** 위임·권한·계정 설정 변경 */
  authority: Object.freeze([
    "delegate_trader",
    "create_permission",
    "set_permission",
    "set_permission_delegated",
    "revoke_permission",
    "set_trader_capabilities_delegated",
    "update_trader_preference_bits",
    "register_trader",
    "sync_parent_to_child",
  ]),
  /** 실행 밖 주문까지 지울 수 있는 일괄 취소(P1). 손절 취소(cancel_conditional_order)는 P1에서 교체 쌍으로만 검토 중이라 여기 두지 않는다(허용 목록에도 없다) */
  bulk_cancel: Object.freeze(["cancel_all", "cancel_up_to"]),
});

/** Flight(빌더 수수료 경유 주문) 프로그램 ID. 같은 SDK `src/flight/core/constants.ts`. 허용 목록 밖이라 어차피 거부되지만 시험이 이 값으로 확인한다 */
export const PHOENIX_FLIGHT_PROGRAM_ID = "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W";

const utf8 = (s: string) => new TextEncoder().encode(s);
/** Phoenix(Anchor) 명령 판별자: sha256("global:" + 이름) 앞 8바이트 */
export const phoenixInstructionDiscriminator = (name: string): Uint8Array => sha256(utf8(`global:${name}`)).slice(0, 8);

/** PHOENIX_NEVER_SIGNED 전체의 (이름, 판별자) */
export function phoenixNeverSignedDiscriminators(): { name: string; disc: Uint8Array }[] {
  return Object.values(PHOENIX_NEVER_SIGNED)
    .flat()
    .map((name) => ({ name, disc: phoenixInstructionDiscriminator(name) }));
}

export interface PhoenixMessageRule {
  /** 그 다리의 Phoenix 프로그램 ID(가상 거래소는 가짜 ID) */
  programId: string;
  /** 이 서명 종류에서 허용하는 Phoenix 명령 판별자(8바이트) */
  allowed: readonly Uint8Array[];
  /** Compute Budget 명령을 허용하는지(주문·손절·취소는 허용, 수수료 반환은 불허). 단위 한도·단위 가격 명령은 각각 한 번까지 */
  computeBudget: boolean;
  /** 단위 가격(CU당 micro-lamports) 상한. 넘으면 우선 수수료로 수수료 지불자의 SOL을 쓸 수 있으므로 거부한다(리뷰 2회차) */
  maxUnitPriceMicroLamports: bigint;
  /** 위임장의 수수료 지불자 */
  feePayer: string;
  /** 봉인한 위임 키 공개키 */
  delegate: string;
}

/** 허용 목록 위반 목록(빈 배열이면 통과). 메시지를 읽을 수 없어도 위반으로 돌려준다 */
export function phoenixMessageProblems(message: Uint8Array, rule: PhoenixMessageRule): string[] {
  let m: ReturnType<typeof parseLegacyMessage>;
  try {
    m = parseLegacyMessage(message);
  } catch (e) {
    return [`unreadable message: ${e instanceof Error ? e.message : String(e)}`];
  }
  const problems: string[] = [];
  if (m.accountKeys[0] !== rule.feePayer) problems.push("the fee payer is not the mandate fee payer");
  const signers = new Set([rule.feePayer, rule.delegate]);
  for (const k of m.accountKeys.slice(0, m.numSigners)) if (!signers.has(k)) problems.push(`unexpected signer ${k}`);
  if (!m.accountKeys.slice(0, m.numSigners).includes(rule.delegate)) problems.push("the delegate key does not sign this message");
  const never = phoenixNeverSignedDiscriminators();
  let phoenixCount = 0;
  let limitCount = 0;
  let priceCount = 0;
  m.instructions.forEach((ix, i) => {
    if (ix.programId === COMPUTE_BUDGET_PROGRAM_ID) {
      const okLimit = ix.data.length === 5 && ix.data[0] === 2;
      const okPrice = ix.data.length === 9 && ix.data[0] === 3;
      if (!rule.computeBudget) problems.push(`instruction ${i}: compute budget is not allowed here`);
      else if (!okLimit && !okPrice) problems.push(`instruction ${i}: compute budget instruction other than unit limit or price`);
      else if (okLimit && ++limitCount > 1) problems.push(`instruction ${i}: more than one compute unit limit`);
      else if (okPrice && ++priceCount > 1) problems.push(`instruction ${i}: more than one compute unit price`);
      else if (okPrice && new DataView(ix.data.buffer, ix.data.byteOffset + 1, 8).getBigUint64(0, true) > rule.maxUnitPriceMicroLamports) {
        problems.push(`instruction ${i}: compute unit price above the cap`);
      }
      if (ix.accounts.length !== 0) problems.push(`instruction ${i}: compute budget with accounts`);
      return;
    }
    if (ix.programId !== rule.programId) {
      problems.push(`instruction ${i}: program ${ix.programId} is not allowed`);
      return;
    }
    phoenixCount += 1;
    const disc = ix.data.subarray(0, 8);
    const hit = never.find((n) => ix.data.length >= 8 && bytesEqual(disc, n.disc));
    if (hit) problems.push(`instruction ${i}: ${hit.name} is never signed`);
    else if (ix.data.length < 8 || !rule.allowed.some((a) => bytesEqual(disc, a))) problems.push(`instruction ${i}: phoenix instruction not in the allowlist`);
  });
  if (phoenixCount !== 1) problems.push(`expected exactly one phoenix instruction, found ${phoenixCount}`);
  return problems;
}
