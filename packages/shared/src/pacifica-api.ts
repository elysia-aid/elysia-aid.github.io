import { z } from "zod";
import { ApprovalId } from "./approval.js";
import { PacificaApproval, isPacificaPubkey } from "./pacifica-trade.js";

/**
 * 금고 ↔ 서버 Pacifica 수동 거래 API(이슈 #152). 인증은 다른 금고 API와 같이 Bearer 기기 토큰이다.
 * 서버는 서명 메시지를 만들지 않는다. 금고(agent 키)·메인 지갑이 서명한 본문을 다시 만들어 비교·검증한 뒤 Pacifica로 보낸다.
 */
export const PACIFICA_VAULT_API = {
  /** 열림 여부와 이유, 연결(agent 키 등록) 정보, 상한과 오늘 쓴 양 */
  info: "/vault/pacifica/info",
  /** agent 키 등록·해지: 메인 지갑이 서명한 bind_agent_wallet·revoke_agent_wallet */
  agent: "/vault/pacifica/agent",
  /** 등록 확인(없는 주문 취소, agent 키 서명). 메인넷에서는 이 탐침만 보낸다(규칙 1: 출금·이체 시도는 테스트넷만) */
  agentCheck: "/vault/pacifica/agent/check",
  pending: "/vault/pacifica/orders/pending",
  /** 홈 표시용 잔고·포지션(공개 조회, 등록된 계정 주소로만) */
  account: "/vault/pacifica/account",
  submit: (id: string) => `/vault/pacifica/orders/${encodeURIComponent(id)}/submit`,
  reject: (id: string) => `/vault/pacifica/orders/${encodeURIComponent(id)}/reject`,
} as const;

const Pubkey = z.string().refine(isPacificaPubkey, "base58 32-byte public key");

/** 등록 직후 탐침 결과(표시용). 메인넷은 등록 확인만 하므로 출금·이체 권한 판정은 늘 결론 없음(자동 실행 E8은 막힘) */
export const PacificaProbeSummary = z.strictObject({
  checked_at: z.string().max(40),
  /** 등록 확인 응답 분류(shared classifyPacificaProbe) */
  agent_bound: z.enum(["accepted", "permission_refused", "auth_refused", "other_refused", "no_response"]),
  /** 자동 실행(E8)용 판정. 메인넷에서는 출금·이체 탐침을 하지 않으므로 늘 blocked */
  verdict: z.enum(["open", "blocked"]),
  reasons: z.array(z.string().max(300)).max(10),
});
export type PacificaProbeSummary = z.infer<typeof PacificaProbeSummary>;

export const PacificaLink = z.strictObject({
  account: Pubkey,
  agent_wallet: Pubkey,
  bound_at: z.string().max(40),
  probe: PacificaProbeSummary.nullable(),
});
export type PacificaLink = z.infer<typeof PacificaLink>;

export const PacificaInfoResponse = z.strictObject({
  enabled: z.boolean(),
  /** real = 실제 모드(AID_MODE=production). 금고 승인 화면은 이 값과 상관없이 메인넷·실제 자금으로 표시한다(서버가 표시를 낮추지 못하게) */
  mode: z.enum(["real", "test"]),
  reasons: z.array(z.string().max(200)).max(10),
  link: PacificaLink.nullable(),
  max_order_usdc: z.string(),
  max_daily_usdc: z.string(),
  used_today_usdc: z.string(),
});
export type PacificaInfoResponse = z.infer<typeof PacificaInfoResponse>;

export const PacificaAgentCheckRequest = z.strictObject({ body: z.record(z.string(), z.unknown()) });
export type PacificaAgentCheckRequest = z.infer<typeof PacificaAgentCheckRequest>;

/** 등록·해지·확인 결과. delivery: 서버가 거래소에 보낸 결과(not_sent = 재검증에서 막힘) */
export const PacificaAgentResponse = z.strictObject({
  delivery: z.enum(["accepted", "refused", "failed", "not_sent"]),
  status: z.number().int().nullable(),
  detail: z.string().max(300).optional(),
  link: PacificaLink.nullable(),
});
export type PacificaAgentResponse = z.infer<typeof PacificaAgentResponse>;

export const PacificaPendingResponse = z.strictObject({ approvals: z.array(PacificaApproval).max(20) });
export type PacificaPendingResponse = z.infer<typeof PacificaPendingResponse>;

/** 금고가 서명한 본문(평평하게 펼친 Pacifica 요청 본문 그대로) */
export const PacificaSubmitRequest = z.strictObject({ approval_id: ApprovalId, body: z.record(z.string(), z.unknown()) });
export type PacificaSubmitRequest = z.infer<typeof PacificaSubmitRequest>;

export const PacificaSendResponse = z.strictObject({
  status: z.enum(["sent", "rejected_by_server", "exchange_error"]),
  /** 거래소 주문 번호(주문이 받아들여졌을 때) */
  order_id: z.string().regex(/^\d{1,20}$/).optional(),
  detail: z.string().max(500).optional(),
});
export type PacificaSendResponse = z.infer<typeof PacificaSendResponse>;

export const PacificaRejectRequest = z.strictObject({
  reason: z.enum(["user_rejected", "limit_exceeded", "invalid_request", "probe_failed"]),
  detail: z.string().max(200).optional(),
});
export type PacificaRejectRequest = z.infer<typeof PacificaRejectRequest>;

const Dec = z.string().regex(/^-?\d{1,30}(\.\d{1,30})?$/);
/** 홈 표시용(공개 조회 요약). 계정이 없으면 balance null */
export const PacificaAccountResponse = z.strictObject({
  balance_usdc: Dec.nullable(),
  equity_usdc: Dec.nullable(),
  positions: z
    .array(z.strictObject({ symbol: z.string().max(20), side: z.enum(["long", "short"]), amount: Dec, entry_price: Dec }))
    .max(50),
  fetched_at: z.string().max(40),
});
export type PacificaAccountResponse = z.infer<typeof PacificaAccountResponse>;
