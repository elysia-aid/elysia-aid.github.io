import { isSolanaPubkey, PHOENIX_FEE_SOL_MAX_LAMPORTS, usdcToMicro, type ArbMode, type ArbRunParamsInput } from "@elysia-aid/shared";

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
 * - 메인넷 전송은 위임장 모드가 real이고 빌드 고정 실행 스위치가 켜졌을 때만 열린다(mainnetFeeSolAllowed, plan/live-switch.ts).
 *   스위치는 꺼져 있다(#180). 열리면 금고가 System Program 이체(메인 지갑 → 이번 계획의 실행 키)를 직접 만들고 Phantom 서명을 받는다
 *   (phoenix/phantom-flow.ts startPhantomPlanFeeSol). 돌아온 트랜잭션은 금고가 다시 만든 메시지와 같거나, 지갑이 덧붙인 것이
 *   검증된 Lighthouse 보호 명령뿐일 때만 보낸다(shared checkWalletAdditions, #117과 같은 규칙, 사용자 결정 2026-12-09).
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

/** 메인넷 수수료 SOL 전송 경로를 여는 조건: 위임장 모드가 real이고 빌드 고정 실행 스위치가 켜졌을 때만(둘 다 아니면 닫힘) */
export function mainnetFeeSolAllowed(env: { mode: ArbMode; liveSwitch: boolean }): boolean {
  return env.mode === "real" && env.liveSwitch === true;
}

export type FeeSolResult =
  /** 보냈다(가짜 Phantom 응답이면 시험용 서명) */
  | { ok: true; signature: string }
  /** 체인에 보내지 않아도 되는 다리(가상 Phoenix) */
  | { ok: true; signature: null; skipped: "virtual" }
  /**
   * 지갑(Phantom)에 서명을 요청했다: 페이지를 떠나 Phantom으로 간다(url). 돌아오면 Phantom 마무리 화면이 금고가 만든 이체와 대조(검증된 Lighthouse 추가만 허용)해 보낸 뒤
   * 계획을 이어 간다(flow.ts completePlanFeeSol). request_id는 그 기다리는 요청의 ID
   */
  | { ok: "wallet"; url: string; request_id: string }
  /** 사용자가 Phantom에서 거절했거나 지갑이 실패했다 */
  | { ok: false; reason: "cancelled" | "failed" | "not_available" };

export interface FeeSolRequest {
  /** 받는 쪽 = 이번 계획의 Phoenix 실행 키(위임장 fee_payer) */
  to: string;
  lamports: bigint;
  virtual: boolean;
  /** 보내는 쪽 = 위임장의 메인 지갑(금고 위임 키 기록에서 온 값) */
  from: string;
  plan_id: string;
  run_id: string;
}

/** 메인 지갑에 "실행 키로 SOL 보내기" 서명을 한 번 요청한다(Phantom). 받는 쪽·금액은 금고가 정한다 */
export interface FeeSolSender {
  send(req: FeeSolRequest): Promise<FeeSolResult>;
}

/** 메인넷 이체 서명을 지갑에 요청하는 함수(앱: Phantom 딥링크 startPhantomPlanFeeSol). 이체 메시지는 이 함수가 금고에서 만든다 */
export type FeeSolWalletStart = (req: { from: string; to: string; lamports: bigint; plan_id: string; run_id: string }) => Promise<{ url: string; request_id: string }>;

/**
 * 금고 빌드의 기본 전송기. 가상 Phoenix는 체인에 보내지 않는다.
 * 메인넷은 mainnetFeeSolAllowed(위임장 모드 real + 빌드 고정 스위치)일 때만 지갑에 요청한다. 스위치가 꺼져 있으면(지금 빌드)
 * 서버가 무엇을 알리든 not_available이고 지갑·서버를 부르지 않는다. 금액이 상한 밖이어도 부르지 않는다.
 */
export function defaultFeeSolSender(env: { mode: ArbMode; liveSwitch: boolean }, wallet: FeeSolWalletStart | null = null): FeeSolSender {
  return {
    async send(req) {
      if (req.virtual) return { ok: true, signature: null, skipped: "virtual" };
      if (!mainnetFeeSolAllowed(env) || wallet === null) return { ok: false, reason: "not_available" };
      if (req.lamports <= 0n || req.lamports > PHOENIX_FEE_SOL_MAX_LAMPORTS) return { ok: false, reason: "not_available" };
      // 보내는 쪽(위임장의 메인 지갑)·받는 쪽(실행 키)이 Solana 공개키가 아니면 지갑을 부르지 않는다
      if (!isSolanaPubkey(req.from) || !isSolanaPubkey(req.to) || req.from === req.to) return { ok: false, reason: "not_available" };
      try {
        const w = await wallet({ from: req.from, to: req.to, lamports: req.lamports, plan_id: req.plan_id, run_id: req.run_id });
        return { ok: "wallet", url: w.url, request_id: w.request_id };
      } catch {
        // 지갑에 가기 전에 실패했다(세션 없음·다른 지갑·중계 등록·blockhash). 지갑이 서명한 것이 없으므로 보낸 것으로 남기지 않는다
        // (failed로 두면 반환 화면에 보내지 않은 SOL이 "보냄"으로 보인다, #180 리뷰)
        return { ok: false, reason: "not_available" };
      }
    },
  };
}
