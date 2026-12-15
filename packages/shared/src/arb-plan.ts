import { z } from "zod";
import { PositiveUsdc, UsdcAmount } from "./arb-decimal.js";
import { ArbMandate } from "./arb-mandate.js";
import { Sealed } from "./enclave-bundle.js";
import { isSolanaPubkey } from "./solana-tx.js";

/**
 * 자동 아비트리지 계획의 금고 API 형식(자동 실행 E5, 이슈 #131. #82 후속).
 *
 * 흐름: 서버·AI가 계획 초안(ArbPlanDraft)을 금고에 올린다 → 금고가 초안에서 **위임장 범위(params)를 직접 만들어** 보여 주고(규칙 3),
 * 사용자가 생체 인증으로 승인하면 금고가 위임장 + 거래 전용 키를 한 묶음으로 enclave에 봉인한다(규칙 1 예외 1, 규칙 2).
 * 봉인 묶음·철회 요청은 실행 서버(BAS)가 enclave에 그대로 전달한다(BAS·서버는 본문을 바꾸지 못한다).
 *
 * - 초안은 실행 근거가 아니다. 서버의 승인 기록도 실행 근거가 아니다: 실행 근거는 금고가 봉인한 위임장뿐이고, enclave가 강제한다.
 * - 초안의 빈칸은 금고가 정책 값(ARB_POLICY)의 기본값으로 채우거나(기본값이 정해진 칸만), 채울 수 없으면 승인 버튼을 열지 않는다(규칙 12).
 * - 초안의 personal_reduction_accepted는 받기만 하고 쓰지 않는다: 공유 계정 다리 수락은 금고 화면의 체크로만 한다.
 * - 상태(ArbPlanStatus)는 BAS가 보고하는 값이다. 금액·거래 수는 참고 표시이고, 사용량 영수증만 금고가 enclave 서명으로 검증해 쓴다.
 */

/** 계획에서 고르는 거래소(사용자가 연결한 거래소 이름). 위임장 다리 거래소(ArbVenue)로의 대응은 금고가 모드에 따라 정한다 */
export const ARB_PLAN_VENUES = ["phoenix", "pacifica", "virtual", "bybit", "mexc"] as const;
export type ArbPlanVenue = (typeof ARB_PLAN_VENUES)[number];

const Iso = z.iso.datetime();
const Bps = z.number().int().min(1).max(10_000);

export const ArbPlanDraftLeg = z.strictObject({
  venue: z.enum(ARB_PLAN_VENUES),
  /** 거래소 마켓 기호(예: SOL-PERP, SOLUSDT) */
  market: z.string().regex(/^[A-Z0-9][A-Z0-9_\-/]{0,39}$/, "market"),
  side: z.enum(["long", "short"]),
});
export type ArbPlanDraftLeg = z.infer<typeof ArbPlanDraftLeg>;

export const ArbPlanDraft = z.strictObject({
  plan_id: z.string().regex(/^plan_[A-Za-z0-9]{16,64}$/, "plan id"),
  created_at: Iso,
  /** 이 초안을 승인할 수 있는 마지막 시각 */
  expires_at: Iso,
  /** 기준 자산(오라클 피드를 고르는 데 쓴다). 두 다리는 같은 자산이어야 한다 */
  asset: z.string().regex(/^[A-Z0-9]{1,16}$/, "asset").optional(),
  /** 연결된 거래소 사이의 두 다리(롱 하나, 숏 하나) */
  legs: z.tuple([ArbPlanDraftLeg, ArbPlanDraftLeg]).optional(),
  /** 진입하는 최소 가격 차이(bp, 수수료 전). 실행 서버(BAS)의 판단이고 enclave가 강제하지 않는다 */
  min_gap_bps: Bps.optional(),
  /**
   * 열린 실행을 정리하는 가격 차이(bp, 청산 방향 체결 가능 차이). 이 값 이하로 줄면 BAS가 두 다리를 reduce-only로 청산한다
   * (docs/cex-live-contract.md §5). BAS의 판단이고 enclave가 강제하지 않는다. 0이면 차이가 완전히 닫힐 때
   */
  exit_gap_bps: z.number().int().min(0).max(10_000).optional(),
  /** 진입 기간(초): 승인 시각부터 진입 만료까지 */
  duration_s: z.number().int().min(60).max(7 * 86_400).optional(),
  /** 다리별 증거금 예산(USDC) */
  margin_budget_usdc: PositiveUsdc.optional(),
  leverage: z.number().int().min(1).max(125).optional(),
  /** 손절 가격 폭(서명 시점 오라클 대비 불리한 방향, bp) */
  stop_bps: Bps.optional(),
  /** 실행 손실 상한(USDC). BAS가 손절 판단에 쓰는 값이고 강제 아님 */
  max_loss_usdc: PositiveUsdc.optional(),
  // ── 아래는 빠지면 금고가 정책 값으로 채운다 ──
  max_order_notional_usdc: PositiveUsdc.optional(),
  price_tolerance_bps: z.strictObject({ entry: Bps, exit: Bps }).optional(),
  stop_limit_tolerance_bps: Bps.optional(),
  one_leg_wait_s: z.number().int().min(1).max(3600).optional(),
  /** 진입 만료 뒤 탈출만 받는 시간(초) */
  exit_grace_s: z.number().int().min(60).max(86_400).optional(),
  /** 받기만 하고 쓰지 않는다(공유 계정 수락은 금고 화면 체크로만, 이슈 #131) */
  personal_reduction_accepted: z.boolean().optional(),
});
export type ArbPlanDraft = z.infer<typeof ArbPlanDraft>;

/** 기한 종료 때 남은 공유 다리 실행 몫을 어떻게 할지(사용자가 생체 인증으로 고른다. 고르기 전까지 손절 유지) */
export const ARB_PLAN_END_CHOICES = ["close", "cancel_stop", "keep"] as const;
export type ArbPlanEndChoice = (typeof ARB_PLAN_END_CHOICES)[number];

/**
 * BAS가 보고하는 실행 상태(참고 표시). receipt는 enclave가 서명한 사용량 영수증 원본이고 금고가 서명을 검증한 뒤에만 쓴다.
 * boot_id는 BAS가 본 enclave의 지금 부팅 ID다(재부팅 감지 신호일 뿐: 재봉인은 탈출 전용·생체 인증이라 꾸며도 진입이 열리지 않는다).
 */
export const ArbPlanStatus = z.strictObject({
  plan_id: z.string().max(80),
  run_id: z.string().max(80),
  boot_id: z.string().regex(/^[0-9a-f]{32}$/),
  /** 지금 가격 차이(%, 수수료 전, 10진수 문자열). 모르면 null */
  gap_pct_now: z.string().regex(/^-?\d{1,4}(\.\d{1,4})?$/).nullable(),
  /** 지금까지 낸 수수료(USDC) */
  fees_usdc: UsdcAmount,
  /** 체결된 거래 수(진입·탈출 쌍) */
  trades: z.number().int().min(0).max(1_000_000),
  /** 잡은 가격 차이(USDC, 수수료 전). 음수면 비용 */
  gap_captured_usdc: z.string().regex(/^-?(0|[1-9]\d{0,15})(\.\d{1,6})?$/),
  /** 실행의 포지션이 모두 닫혔는지(BAS 보고) */
  positions_closed: z.boolean(),
  /** enclave가 서명한 최신 사용량 영수증(SignedReceipt 모양, 금고가 검증) */
  receipt: z.unknown().nullable(),
  /** 실행 키로 보낸 수수료 SOL 잔고(lamports, BAS 조회). 모르면 null */
  fee_sol_balance_lamports: z.string().regex(/^(0|[1-9]\d{0,19})$/).nullable(),
});
export type ArbPlanStatus = z.infer<typeof ArbPlanStatus>;

/**
 * 서버 중계의 모드 정보(자동 실행 E9, 이슈 #158, 규칙 11·12). 금고 승인 화면에 보여 줄 값이다(표시용, 판단은 서버·enclave가 한다).
 * - server_mode: 서버 배포 모드(AID_MODE가 정확히 production이면 real)
 * - mandate_mode: 이 서버가 중계하는 위임장 모드. real은 실제 모드 + 실행 스위치(ENCLAVE_LIVE=1)일 때만, null이면 중계를 닫았다
 * - relay: open(중계함) | closed(모드 관문이 닫음) | not_configured(BAS·enclave 연결이 없는 서버)
 * 같은 값을 계획 경로의 모든 응답 머리글(ARB_RELAY_MODE_HEADER)에도 붙인다(본문 형식은 금고 스키마 그대로 둔다).
 */
export const ArbRelayModeInfo = z.strictObject({
  server_mode: z.enum(["real", "test"]),
  mandate_mode: z.enum(["real", "test"]).nullable(),
  relay: z.enum(["open", "closed", "not_configured"]),
});
export type ArbRelayModeInfo = z.infer<typeof ArbRelayModeInfo>;

/** 계획 경로 응답 머리글: 이 서버가 중계하는 위임장 모드(real | test | none) */
export const ARB_RELAY_MODE_HEADER = "X-AID-Mandate-Mode";

/** 금고 ↔ 서버(BAS 중계) 경로. 서버 쪽 중계는 이슈 #158(E9), BAS 쪽은 자동 실행 E7 이슈다 */
export const ARB_PLAN_PATHS = {
  drafts: "/vault/arb-plans",
  /** 중계 모드 정보(ArbRelayModeInfo) */
  mode: "/vault/arb-plans/mode",
  decline: (planId: string) => `/vault/arb-plans/${encodeURIComponent(planId)}/decline`,
  /** enclave 요청 중계(boot_info, attest, revoke). 본문은 enclave wire 요청 그대로 */
  enclave: "/vault/arb-plans/enclave",
  /** 봉인 묶음 열기: BAS가 서명 가격(oracle)을 붙여 enclave open으로 보낸다 */
  open: (planId: string) => `/vault/arb-plans/${encodeURIComponent(planId)}/open`,
  /** 열기 실패 실행의 "열리지 않았음 확인"(금고 생체 인증 뒤). 본문 { run_id, at_ms }. 서버는 이 확인이 있어야 활성 자리를 푼다 */
  notOpened: (planId: string) => `/vault/arb-plans/${encodeURIComponent(planId)}/not-opened`,
  status: (runId: string) => `/vault/arb-runs/${encodeURIComponent(runId)}`,
  end: (runId: string) => `/vault/arb-runs/${encodeURIComponent(runId)}/end`,
  feeReturn: (runId: string) => `/vault/arb-runs/${encodeURIComponent(runId)}/fee-return`,
  /** 수수료 SOL 보내기(메인 지갑 → 실행 키, #180): blockhash 받기·Phantom이 서명한 이체 전송. 서버 쪽 구현은 #158 */
  feeSolPrepare: "/vault/arb-plans/fee-sol/prepare",
  feeSolSubmit: "/vault/arb-plans/fee-sol/submit",
  /** 지난 실행·전송 실패 실행의 수수료 SOL 반환(실행 키 → 메인 지갑, 금고가 생체 인증 뒤 서명, #180). 서버 쪽 구현은 #158 */
  feeSolReturnPrepare: (runId: string) => `/vault/arb-runs/${encodeURIComponent(runId)}/fee-sol-return/prepare`,
  feeSolReturnSubmit: (runId: string) => `/vault/arb-runs/${encodeURIComponent(runId)}/fee-sol-return/submit`,
} as const;

/**
 * 금고 → 서버 봉인 묶음 열기 본문(POST ARB_PLAN_PATHS.open). 서버는 같은 값을 BAS 링크 open 본문으로 넘긴다(user_id·plan_id를 붙여).
 * - sealed: 봉인 묶음(불투명 값, 서버·BAS는 열지 못한다).
 * - mandate: 봉인한 위임장의 평문(docs/cex-live-contract.md §5, 운영 결정 2026-12-09). 키·비밀이 없어 비밀이 아니다.
 *   BAS는 sha256(정규 바이트)이 enclave open 응답의 mandate_sha256과 같을 때만 이 위임장으로 실행 로직을 돌린다(평문이 봉인된 것과 다르면 쓰지 않는다).
 *   실제 모드 BAS는 위임장이 없는 open을 받지 않는다. 예전 금고와의 호환을 위해 스키마에서는 빠질 수 있다.
 */
export const ArbPlanOpenRequest = z.strictObject({
  sealed: Sealed,
  mandate: ArbMandate.optional(),
});
export type ArbPlanOpenRequest = z.infer<typeof ArbPlanOpenRequest>;

const SolPubkey = z.string().refine(isSolanaPubkey, "solana public key");
const Lamports = z.string().regex(/^(0|[1-9]\d{0,19})$/);
const SignedTxBase64 = z.string().min(1).max(4000).regex(/^[A-Za-z0-9+/]+={0,2}$/);

/** 수수료 SOL 보내기 준비 응답: 서명에 쓰는 서버 값은 blockhash뿐이다(받는 쪽·금액·보내는 쪽은 금고가 정한다) */
export const ArbFeeSolPrepareResponse = z.strictObject({ recent_blockhash: SolPubkey });
export type ArbFeeSolPrepareResponse = z.infer<typeof ArbFeeSolPrepareResponse>;

/**
 * 수수료 SOL 전송: 금고가 대조한 Phantom 서명 이체(메인 지갑 → 실행 키). 지갑이 덧붙인 것은 검증된 Lighthouse 추가뿐이다(checkWalletAdditions).
 * 서버도 같은 메시지를 다시 만들어 checkWalletAdditions로 대조한다(#158)
 */
export const ArbFeeSolSubmitRequest = z.strictObject({
  plan_id: z.string().max(80),
  run_id: z.string().max(80),
  transaction: SignedTxBase64,
});
export type ArbFeeSolSubmitRequest = z.infer<typeof ArbFeeSolSubmitRequest>;

/**
 * 수수료 SOL 반환 준비 응답(실행 키 하나). 금고는 execution_key를 자기 기록(보낸 실행 키)과 대조하고, 다르면 서명하지 않는다.
 * balance_lamports는 서버가 조회한 값이라 꾸밀 수 있다: 금액 상한은 금고 기록(보낸 양 − 돌려받은 양)이고 받는 쪽은 위임장의 메인 지갑이다.
 */
export const ArbFeeSolReturnPrepareResponse = z.strictObject({
  execution_key: SolPubkey,
  recent_blockhash: SolPubkey,
  balance_lamports: Lamports,
});
export type ArbFeeSolReturnPrepareResponse = z.infer<typeof ArbFeeSolReturnPrepareResponse>;

/** 수수료 SOL 반환 전송: 금고가 실행 키로 서명한 이체(실행 키 → 메인 지갑, lamports) */
export const ArbFeeSolReturnSubmitRequest = z.strictObject({
  execution_key: SolPubkey,
  lamports: Lamports,
  transaction: SignedTxBase64,
});
export type ArbFeeSolReturnSubmitRequest = z.infer<typeof ArbFeeSolReturnSubmitRequest>;
