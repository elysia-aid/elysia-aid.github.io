import { z } from "zod";
import { ApprovalId } from "./approval.js";
import { PHOENIX_TRADER_PDA_INDEX, PhoenixOrderApproval, phoenixTraderAccount } from "./phoenix.js";
import { bytesToBase64, isSolanaPubkey } from "./solana-tx.js";
import { AccountFlowId, AccountOptionsResponse, AuthenticationResponseBody } from "./vault-api.js";

/**
 * 금고 ↔ 서버 Phoenix 수동 주문 API(이슈 #100). 인증은 다른 금고 API와 같이 Bearer 기기 토큰이다.
 * 서버는 트랜잭션을 만들지 않는다. blockhash·슬롯·트레이더 계정 데이터(공개 데이터)를 RPC에서 받아 전달하고,
 * 금고가 서명한 트랜잭션을 다시 만들어 비교한 뒤 보낸다.
 */
export const PHOENIX_VAULT_API = {
  /** 열림 여부와 이유, 연결(위임) 정보, 상한과 오늘 쓴 양 */
  info: "/vault/phoenix/info",
  /** 읽기 탐침: 트레이더 계정 데이터 앞부분(공개 데이터) */
  probe: "/vault/phoenix/probe",
  /** 위임 설정·해지: blockhash를 받고(서버가 기록), 메인 지갑이 서명한 트랜잭션을 보낸다 */
  delegatePrepare: "/vault/phoenix/delegate/prepare",
  delegateSubmit: "/vault/phoenix/delegate/submit",
  /**
   * PC에서 위임하기(사용자 결정 2026-12-07): 폰 금고가 위임 내용을 정해 1회용 코드를 받는다. PC는 코드로만 지갑 서명을 붙인다.
   * 코드는 기기 토큰만으로 받지 못한다(리뷰 3회차, 사용자 결정 (가)): options에서 위임 내용을 묶은 challenge를 받고,
   * 이 계정 패스키 assertion(서명 origin = 금고, UV 필수)을 서버가 확인한 뒤에만 delegateHandoff가 코드를 준다.
   */
  delegateHandoffOptions: "/vault/phoenix/delegate/handoff/options",
  delegateHandoff: "/vault/phoenix/delegate/handoff",
  pending: "/vault/phoenix/orders/pending",
  /**
   * 홈 거래소 목록의 잔고(#143). 서버가 위임 기록의 메인 지갑 주소로 기존 공개 조회(솔라나 DEX 공개 조회의 Phoenix 트레이더 상태)를 부른다.
   * 표시용 읽기만 한다. 새 외부 호스트·경로는 없다(규칙 11 공개 조회 예외의 허용 표 그대로).
   */
  balance: "/vault/phoenix/balance",
  context: (id: string) => `/vault/phoenix/orders/${encodeURIComponent(id)}/context`,
  submit: (id: string) => `/vault/phoenix/orders/${encodeURIComponent(id)}/submit`,
  reject: (id: string) => `/vault/phoenix/orders/${encodeURIComponent(id)}/reject`,
  /**
   * 위임 키에 남은 수수료 SOL 돌려받기(#170 낮음 6, 규칙 1 "Phoenix 위임 키의 예외"의 건별 금고 승인 반환).
   * prepare: 서버가 위임 기록(메인 지갑·위임 키), 위임 키 잔고, blockhash를 준다(blockhash는 서버가 기록). submit: 금고가 위임 키로 서명한 이체.
   * 받는 쪽은 요청 값이 아니라 위임 기록의 메인 지갑으로 고정이다(규칙 4: 임의 주소를 받지 않는다)
   */
  solReturnPrepare: "/vault/phoenix/sol-return/prepare",
  solReturnSubmit: "/vault/phoenix/sol-return/submit",
} as const;

const Pubkey = z.string().refine(isSolanaPubkey, "solana public key");
/** 서버 기록(예전에 만든 연결)을 읽을 때만 쓴다 */
const AnyPdaIndex = z.number().int().min(0).max(255);
/** 새 요청(탐침·위임·PC 위임)은 0번 계정만 받는다(#123, PHOENIX_TRADER_PDA_INDEX). 타입은 number로 두고 값만 막는다 */
const PdaIndex = z
  .number()
  .int()
  // 반환 타입을 적어 둔다(추론된 타입 술어로 타입이 0으로 좁아지지 않게)
  .refine((v): boolean => v === PHOENIX_TRADER_PDA_INDEX, "Phoenix는 지금 지갑당 트레이더 계정 0번만 지원합니다");
/** base64 트랜잭션(레거시 트랜잭션 최대 1232바이트 → base64 1644자) */
const TxBase64 = z.string().min(4).max(1700).regex(/^[A-Za-z0-9+/]+={0,2}$/);
/** 트레이더 계정 데이터 앞부분(서버가 256바이트까지만 보낸다) */
const AccountBase64 = z.string().max(400).regex(/^[A-Za-z0-9+/]*={0,2}$/);
const Slot = z.string().regex(/^(0|[1-9]\d{0,18})$/);
const Blockhash = Pubkey;

export const PhoenixLink = z.strictObject({
  authority: Pubkey,
  delegate: Pubkey,
  // 예전 기록(0이 아닌 번호)도 읽는다. 그 연결로는 주문 요청을 만들지 않는다(서버 create가 거부)
  trader_pda_index: AnyPdaIndex,
  delegated_at: z.string(),
});
export type PhoenixLink = z.infer<typeof PhoenixLink>;

export const PhoenixInfoResponse = z.strictObject({
  enabled: z.boolean(),
  /** real = 실제 모드(AID_MODE=production). 금고는 이 값과 상관없이 메인넷·실제 자금으로 표시한다 */
  mode: z.enum(["real", "test"]),
  /** 닫혀 있는 이유(운영자 설정). 표시용 */
  reasons: z.array(z.string().max(200)).max(10),
  link: PhoenixLink.nullable(),
  /** 이 서버가 승인 요청에 넣는 수수료 방식. 금고는 표시용으로만 쓰고 실제 판단은 승인 요청의 fee_payer로 한다 */
  fee_payer_mode: z.enum(["main_wallet", "delegate", "sponsor"]),
  max_order_usdc: z.string(),
  max_daily_usdc: z.string(),
  used_today_usdc: z.string(),
});
export type PhoenixInfoResponse = z.infer<typeof PhoenixInfoResponse>;

/**
 * 홈 잔고(#143, 표시용). balance_usdc: 트레이더 0번 서브계정의 유효 담보(없으면 담보) USDC 소수 문자열. 계정이 없으면 null.
 * fetched_at: 서버가 공개 조회로 받아 온 시각(ISO, 캐시면 처음 받은 시각).
 */
export const PhoenixBalanceResponse = z.strictObject({
  balance_usdc: z.string().regex(/^-?\d{1,30}(\.\d{1,30})?$/).nullable(),
  fetched_at: z.string().max(40),
});
export type PhoenixBalanceResponse = z.infer<typeof PhoenixBalanceResponse>;

export const PhoenixProbeRequest = z.strictObject({ authority: Pubkey, trader_pda_index: PdaIndex });
export type PhoenixProbeRequest = z.infer<typeof PhoenixProbeRequest>;
export const PhoenixProbeResponse = z.strictObject({ trader_account: AccountBase64.nullable() });
export type PhoenixProbeResponse = z.infer<typeof PhoenixProbeResponse>;

export const PhoenixDelegatePrepareRequest = z.strictObject({
  authority: Pubkey,
  trader_pda_index: PdaIndex,
  /** 새 위임 키. 해지는 authority 자신 */
  new_position_authority: Pubkey,
});
export type PhoenixDelegatePrepareRequest = z.infer<typeof PhoenixDelegatePrepareRequest>;
export const PhoenixDelegatePrepareResponse = z.strictObject({ flow_id: z.string().regex(/^pdl_[A-Za-z0-9]{1,40}$/), recent_blockhash: Blockhash });
export type PhoenixDelegatePrepareResponse = z.infer<typeof PhoenixDelegatePrepareResponse>;
export const PhoenixDelegateSubmitRequest = z.strictObject({ flow_id: z.string().regex(/^pdl_[A-Za-z0-9]{1,40}$/), transaction: TxBase64 });
export type PhoenixDelegateSubmitRequest = z.infer<typeof PhoenixDelegateSubmitRequest>;

/**
 * PC 위임 화면 API(기기 토큰 없음, 1회용 코드가 인증). 코드로 할 수 있는 일은 폰 금고가 정한 위임 설정·해지 하나에
 * 메인 지갑 서명을 붙여 보내는 것뿐이다(메시지는 서버가 다시 만들어 비교하고, 지갑 서명 없이는 아무것도 바뀌지 않는다).
 */
export const PHOENIX_HANDOFF_API = {
  view: (code: string) => `/vault/phoenix-pc/${encodeURIComponent(code)}`,
  prepare: (code: string) => `/vault/phoenix-pc/${encodeURIComponent(code)}/prepare`,
  submit: (code: string) => `/vault/phoenix-pc/${encodeURIComponent(code)}/submit`,
  /** 지갑이 직접 보낸 뒤 트랜잭션 서명만 알린다(signAndSend, Lighthouse 대응 2026-12-07) */
  reported: (code: string) => `/vault/phoenix-pc/${encodeURIComponent(code)}/reported`,
} as const;

/** 1회용 코드: 32바이트 무작위 base64url */
export const PhoenixHandoffCode = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** 코드 발급 1단계: 위임 내용(PhoenixDelegatePrepareRequest와 같은 모양) */
export const PhoenixHandoffOptionsRequest = PhoenixDelegatePrepareRequest;
export type PhoenixHandoffOptionsRequest = PhoenixDelegatePrepareRequest;
/** nonce: 서버가 고른 32바이트 무작위(base64url). challenge = phoenixHandoffChallenge(nonce, 위임 내용) */
export const PhoenixHandoffOptionsResponse = z.strictObject({
  flow_id: AccountFlowId,
  options: AccountOptionsResponse.shape.options,
  nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export type PhoenixHandoffOptionsResponse = z.infer<typeof PhoenixHandoffOptionsResponse>;
/** 코드 발급 2단계: 패스키 assertion */
export const PhoenixHandoffVerifyRequest = z.strictObject({ flow_id: AccountFlowId, response: AuthenticationResponseBody });
export type PhoenixHandoffVerifyRequest = z.infer<typeof PhoenixHandoffVerifyRequest>;

export const PHOENIX_HANDOFF_CHALLENGE_DOMAIN = "elysia-aid/phoenix-handoff/v1";

/**
 * 위임 내용을 묶은 패스키 challenge(base64url SHA-256).
 * 입력: 도메인 문자열, 서버 nonce, 메인 지갑, 트레이더 계정 주소, 계정(portfolio) 번호, 새 위임 키.
 * 서버는 flow에 이 값을 두고 assertion을 검증하고, 금고는 패스키를 부르기 전에 자기 위임 내용으로 다시 계산해 서버가 준 challenge와 같은지 본다
 * (서버가 다른 위임 내용에 사용자 서명을 받아 가지 못하게).
 */
export async function phoenixHandoffChallenge(nonce: string, c: PhoenixHandoffOptionsRequest, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<string> {
  const content = PhoenixHandoffOptionsRequest.parse(c);
  const traderAccount = phoenixTraderAccount(content.authority, content.trader_pda_index);
  const input = new TextEncoder().encode(
    JSON.stringify([PHOENIX_HANDOFF_CHALLENGE_DOMAIN, nonce, content.authority, traderAccount, content.trader_pda_index, content.new_position_authority]),
  );
  const digest = new Uint8Array(await subtle.digest("SHA-256", input));
  return bytesToBase64(digest).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export const PhoenixHandoffResponse = z.strictObject({ code: PhoenixHandoffCode, expires_at: z.string() });
export type PhoenixHandoffResponse = z.infer<typeof PhoenixHandoffResponse>;
export const PhoenixHandoffView = z.strictObject({
  kind: z.enum(["delegate", "revoke"]),
  authority: Pubkey,
  trader_pda_index: PdaIndex,
  new_position_authority: Pubkey,
  expires_at: z.string(),
});
export type PhoenixHandoffView = z.infer<typeof PhoenixHandoffView>;
export const PhoenixHandoffPrepareResponse = z.strictObject({ recent_blockhash: Blockhash });
export type PhoenixHandoffPrepareResponse = z.infer<typeof PhoenixHandoffPrepareResponse>;
export const PhoenixHandoffSubmitRequest = z.strictObject({ transaction: TxBase64 });
export type PhoenixHandoffSubmitRequest = z.infer<typeof PhoenixHandoffSubmitRequest>;

/** 지갑이 서명하고 직접 보낸 위임 트랜잭션의 서명(base58, 64바이트) */
export const PhoenixHandoffReportedRequest = z.strictObject({ tx_signature: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/) });
export type PhoenixHandoffReportedRequest = z.infer<typeof PhoenixHandoffReportedRequest>;

export const PhoenixSendResponse = z.strictObject({
  status: z.enum(["sent", "rejected_by_server", "exchange_error"]),
  tx_signature: z.string().max(100).optional(),
  detail: z.string().max(500).optional(),
});
export type PhoenixSendResponse = z.infer<typeof PhoenixSendResponse>;

/** 반환 흐름 ID(서버가 2분 동안 blockhash·메인 지갑·위임 키·잔고를 기억한다, 한 번만 쓴다) */
const SolReturnFlowId = z.string().regex(/^psr_[A-Za-z0-9]{1,40}$/);
const LamportsString = z.string().regex(/^(0|[1-9]\d{0,19})$/);

/**
 * 반환 준비 응답. returnable_lamports = 잔고 − 이체 수수료(5,000 lamports, 서명 1개). 0이면 돌려받을 것이 없다.
 * 금고는 authority·delegate를 자기 위임 키 기록과 대조하고, 다르면 서명하지 않는다(서버가 다른 수령처를 끼우지 못하게).
 * 잔고는 서버가 RPC에서 받은 값이라 꾸밀 수 있다: 꾸며도 수령처는 메인 지갑이고, 실제 잔고보다 많으면 체인에서 실패한다
 */
export const PhoenixSolReturnPrepareResponse = z.strictObject({
  flow_id: SolReturnFlowId,
  recent_blockhash: Blockhash,
  authority: Pubkey,
  delegate: Pubkey,
  balance_lamports: LamportsString,
  returnable_lamports: LamportsString,
});
export type PhoenixSolReturnPrepareResponse = z.infer<typeof PhoenixSolReturnPrepareResponse>;

/** 반환 제출: 금고가 위임 키로 서명한 이체(위임 키 → 메인 지갑, lamports). 서버는 같은 메시지를 다시 만들어 바이트로 비교한다 */
export const PhoenixSolReturnSubmitRequest = z.strictObject({
  flow_id: SolReturnFlowId,
  lamports: z.string().regex(/^[1-9]\d{0,19}$/),
  transaction: TxBase64,
});
export type PhoenixSolReturnSubmitRequest = z.infer<typeof PhoenixSolReturnSubmitRequest>;

/** 이체 수수료(서명 1개, 우선 수수료 없음). 반환할 수 있는 양 = 잔고 − 이 값 */
export const PHOENIX_SOL_RETURN_FEE_LAMPORTS = 5_000n;

export const PhoenixPendingResponse = z.strictObject({ approvals: z.array(PhoenixOrderApproval).max(20) });
export type PhoenixPendingResponse = z.infer<typeof PhoenixPendingResponse>;

export const PhoenixOrderContextResponse = z.strictObject({
  recent_blockhash: Blockhash,
  slot: Slot,
  trader_account: AccountBase64.nullable(),
});
export type PhoenixOrderContextResponse = z.infer<typeof PhoenixOrderContextResponse>;

export const PhoenixOrderSubmitRequest = z.strictObject({ approval_id: ApprovalId, transaction: TxBase64 });
export type PhoenixOrderSubmitRequest = z.infer<typeof PhoenixOrderSubmitRequest>;

export const PhoenixRejectRequest = z.strictObject({
  reason: z.enum(["user_rejected", "limit_exceeded", "invalid_request", "probe_failed"]),
  detail: z.string().max(200).optional(),
});
export type PhoenixRejectRequest = z.infer<typeof PhoenixRejectRequest>;
