import { PHOENIX_FEE_SOL_MAX_LAMPORTS, usdcToMicro, type ArbRunParamsInput } from "@elysia-aid/shared";

/**
 * 계획 승인 때 메인 지갑(Phantom)에서 실행 키로 한 번 보내는 수수료 SOL(사용자 결정 E-2, 이슈 #131 할 일 1).
 *
 * 금액(막는 쪽으로 넉넉히, 상한 PHOENIX_FEE_SOL_MAX_LAMPORTS):
 *   다리 주문 수 = ⌈명목 예산 ÷ 1회 주문 상한⌉ (Phoenix 다리마다)
 *   트랜잭션 수 = 주문 수 × 4 (진입·손절·탈출·취소) + 1 (남은 SOL 반환)
 *   트랜잭션 하나 = 서명 수수료 5,000 + 우선 수수료 상한 10,000 lamports
 *   보낼 양 = max(트랜잭션 수 × 15,000 × 2, 0.001 SOL), 상한 0.05 SOL
 * 이 식은 사용자가 정한 값이 아니라 막는 쪽 기본값이다. 바꾸는 PR은 사람이 리뷰한다.
 *
 * 전송 경로:
 * - 개발·테스트 모드(가상 Phoenix)에서는 체인에 보내지 않는다(가상 거래소는 SOL이 필요 없다). 시험은 가짜 Phantom 응답으로 한다.
 * - 메인넷 전송은 실제 모드(AID_MODE=production)이고 실행 스위치가 켜졌을 때만 열린다(mainnetFeeSolAllowed). 지금 금고 빌드에는
 *   메인넷 이체를 만드는 코드가 없다(Phoenix 위임 키 등록과 함께 E6에서 붙인다).
 */

export const FEE_SOL_TX_LAMPORTS = 15_000n;
export const FEE_SOL_MIN_LAMPORTS = 1_000_000n;

export function feeSolLamportsFor(p: Pick<ArbRunParamsInput, "legs">): bigint {
  let txs = 1n;
  for (const l of p.legs) {
    if (l.venue !== "phoenix" && l.venue !== "mock-phoenix") continue;
    const n = usdcToMicro(l.notional_budget_usdc);
    const o = usdcToMicro(l.max_order_notional_usdc);
    const orders = o > 0n ? (n + o - 1n) / o : 1n;
    txs += orders * 4n;
  }
  const want = txs * FEE_SOL_TX_LAMPORTS * 2n;
  const atLeast = want < FEE_SOL_MIN_LAMPORTS ? FEE_SOL_MIN_LAMPORTS : want;
  return atLeast > PHOENIX_FEE_SOL_MAX_LAMPORTS ? PHOENIX_FEE_SOL_MAX_LAMPORTS : atLeast;
}

/** 메인넷 수수료 SOL 전송 경로를 여는 조건: 서버가 실제 모드(production)이고 실행 스위치가 켜졌을 때만 */
export function mainnetFeeSolAllowed(env: { aidMode: "production" | "development" | "test" | null; liveSwitch: boolean }): boolean {
  return env.aidMode === "production" && env.liveSwitch === true;
}

export type FeeSolResult =
  /** 보냈다(가짜 Phantom 응답이면 시험용 서명) */
  | { ok: true; signature: string }
  /** 체인에 보내지 않아도 되는 다리(가상 Phoenix) */
  | { ok: true; signature: null; skipped: "virtual" }
  /** 사용자가 Phantom에서 거절했거나 지갑이 실패했다 */
  | { ok: false; reason: "cancelled" | "failed" | "not_available" };

/** 메인 지갑에 "실행 키로 SOL 보내기" 서명을 한 번 요청한다(Phantom). 받는 쪽·금액은 금고가 정한다 */
export interface FeeSolSender {
  send(req: { to: string; lamports: bigint; virtual: boolean }): Promise<FeeSolResult>;
}

/**
 * 금고 빌드의 기본 전송기. 가상 Phoenix는 체인에 보내지 않는다. 메인넷은 조건(mainnetFeeSolAllowed)을 만족해도
 * 아직 이체 코드가 없어 not_available로 막는다(E6).
 */
export function defaultFeeSolSender(env: { aidMode: "production" | "development" | "test" | null; liveSwitch: boolean }): FeeSolSender {
  return {
    async send(req) {
      if (req.virtual) return { ok: true, signature: null, skipped: "virtual" };
      if (!mainnetFeeSolAllowed(env)) return { ok: false, reason: "not_available" };
      return { ok: false, reason: "not_available" };
    },
  };
}
