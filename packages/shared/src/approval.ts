import { z } from "zod";

/**
 * 승인 요청 모델 (서버 → 금고).
 * 서버가 만들고 금고가 해석·표시·서명한다. 서명 대상은 항상 params에서 직접 만든다.
 */

/** 10진수 문자열. 지수 표기, 부호, 앞자리 0, 끝의 점을 허용하지 않는다. */
export const Decimal = z.string().regex(/^(0|[1-9]\d*)(\.\d+)?$/, "decimal string");

/**
 * withdrawOrderId / newClientOrderId. 재사용 방지용 고유 ID.
 * 영숫자만, 32자 이하: MEXC 실측(2026-11-13)에서 "-"·"_"가 든 값이 33333으로 거부됐다(오류 메시지의 허용 범위와 다름).
 */
export const ClientId = z.string().regex(/^[A-Za-z0-9]{1,32}$/, "client id");

/** 승인 ID로 거래소 주문·출금 ID를 만든다: "aid" + 승인 ID의 영숫자(ClientId 규칙) */
export function clientOrderId(approvalId: string): string {
  return `aid${approvalId.replace(/[^A-Za-z0-9]/g, "")}`.slice(0, 32);
}

export const ApprovalId = z.string().regex(/^apv_[A-Za-z0-9_-]{1,64}$/, "approval id");

export const WithdrawParams = z.strictObject({
  coin: z.string().regex(/^[A-Z0-9]{1,20}$/),
  netWork: z.string().min(1).max(32),
  /** 표시용(주소록 라벨). 거래소로 보내지 않는다. */
  to_label: z.string().min(1).max(64),
  address: z.string().min(1).max(128),
  amount: Decimal,
  withdrawOrderId: ClientId,
});
export type WithdrawParams = z.infer<typeof WithdrawParams>;

export const SpotOrderParams = z
  .strictObject({
    symbol: z.string().regex(/^[A-Z0-9]{2,30}$/),
    side: z.enum(["BUY", "SELL"]),
    type: z.enum(["MARKET", "LIMIT"]),
    quantity: Decimal.optional(),
    quoteOrderQty: Decimal.optional(),
    price: Decimal.optional(),
    newClientOrderId: ClientId,
  })
  .superRefine((p, ctx) => {
    if (p.type === "MARKET") {
      if ((p.quantity === undefined) === (p.quoteOrderQty === undefined)) {
        ctx.addIssue({ code: "custom", message: "MARKET order needs exactly one of quantity / quoteOrderQty" });
      }
      if (p.price !== undefined) ctx.addIssue({ code: "custom", message: "MARKET order must not have price" });
    } else {
      if (p.quantity === undefined || p.price === undefined) {
        ctx.addIssue({ code: "custom", message: "LIMIT order needs quantity and price" });
      }
      if (p.quoteOrderQty !== undefined) ctx.addIssue({ code: "custom", message: "LIMIT order must not have quoteOrderQty" });
    }
  });
export type SpotOrderParams = z.infer<typeof SpotOrderParams>;

/** 참고용 표시값. 금고는 서명할 값을 여기서 가져오지 않는다. */
export const ApprovalDisplay = z
  .object({
    fee: z.string().max(64).optional(),
    net_amount: z.string().max(64).optional(),
    first_time_address: z.boolean().optional(),
  })
  .optional();

const base = {
  approval_id: ApprovalId,
  exchange: z.literal("mexc"),
  created_at: z.iso.datetime(),
  expires_at: z.iso.datetime(),
  display: ApprovalDisplay,
  intent_text: z.string().max(500).optional(),
};

export const WithdrawApproval = z.strictObject({ ...base, kind: z.literal("withdraw"), params: WithdrawParams });
export const SpotOrderApproval = z.strictObject({ ...base, kind: z.literal("spot_order"), params: SpotOrderParams });

const expiresAfterCreated = <T extends { created_at: string; expires_at: string }>(r: T) => Date.parse(r.expires_at) > Date.parse(r.created_at);
const expiresMsg = { message: "expires_at must be after created_at", path: ["expires_at"] };

/**
 * MEXC(및 MEXC형 모의 거래소) 승인 요청. 기존 이름을 그대로 쓴다.
 * 서버·금고는 아직 이 스키마로만 받으므로 업비트 요청은 거기서 거부된다(실패 시 닫힘). 연결은 서버 어댑터·금고 단계에서 한다.
 */
export const ApprovalRequest = z.discriminatedUnion("kind", [WithdrawApproval, SpotOrderApproval]).refine(expiresAfterCreated, expiresMsg);
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;
export const MexcApprovalRequest = ApprovalRequest;
export type MexcApprovalRequest = ApprovalRequest;

// ── 업비트 ─────────────────────────────────────────────────────────────
// 업비트 query_hash는 바디를 인코딩 없이 key=value&...로 이어 붙인 문자열의 해시다.
// 그래서 값에 &, =, %, +, 공백, 비ASCII가 들어갈 수 없게 문자 집합을 좁힌다(같은 문자열이 다른 바디로 읽히지 않게).

/** 업비트 자산 코드 (예 BTC, KRW) */
const UpbitCurrency = z.string().regex(/^[A-Z0-9]{1,20}$/);
/** 업비트 출금 주소. 영숫자와 : . _ - 만 */
const UpbitAddress = z.string().regex(/^[A-Za-z0-9:._-]{1,128}$/, "upbit address");

export const UpbitWithdrawParams = z.strictObject({
  currency: UpbitCurrency,
  net_type: z.string().regex(/^[A-Z0-9_-]{1,32}$/),
  /** 표시용(주소록 라벨). 거래소로 보내지 않는다. */
  to_label: z.string().min(1).max(64),
  amount: Decimal,
  address: UpbitAddress,
  /** Destination Tag·Memo. 주소록 항목과 정확히 같아야 한다 */
  secondary_address: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/, "upbit secondary address").optional(),
  /** 바로출금(internal)은 쓰지 않는다 */
  transaction_type: z.literal("default"),
});
export type UpbitWithdrawParams = z.infer<typeof UpbitWithdrawParams>;

/** 시장가만. 매수(bid)는 ord_type=price + price(총액, quote 자산), 매도(ask)는 ord_type=market + volume(수량, base 자산) */
export const UpbitOrderParams = z
  .strictObject({
    market: z.string().regex(/^[A-Z0-9]{1,10}-[A-Z0-9]{1,20}$/, "upbit market"),
    side: z.enum(["bid", "ask"]),
    ord_type: z.enum(["price", "market"]),
    price: Decimal.optional(),
    volume: Decimal.optional(),
    identifier: ClientId,
  })
  .superRefine((p, ctx) => {
    if (p.side === "bid") {
      if (p.ord_type !== "price") ctx.addIssue({ code: "custom", message: "market buy (bid) must use ord_type=price" });
      if (p.price === undefined || p.volume !== undefined) ctx.addIssue({ code: "custom", message: "market buy needs price (total) and no volume" });
    } else {
      if (p.ord_type !== "market") ctx.addIssue({ code: "custom", message: "market sell (ask) must use ord_type=market" });
      if (p.volume === undefined || p.price !== undefined) ctx.addIssue({ code: "custom", message: "market sell needs volume and no price" });
    }
  });
export type UpbitOrderParams = z.infer<typeof UpbitOrderParams>;

const upbitBase = { ...base, exchange: z.literal("upbit") };
export const UpbitWithdrawApproval = z.strictObject({ ...upbitBase, kind: z.literal("withdraw"), params: UpbitWithdrawParams });
export const UpbitOrderApproval = z.strictObject({ ...upbitBase, kind: z.literal("spot_order"), params: UpbitOrderParams });

/**
 * 업비트 승인 유효 시간 상한(초). 업비트 JWT에는 유효 시간이 없어(nonce 1회만 본다) 서명된 JWT는 승인 만료까지 쓸 수 있다.
 * 그래서 MEXC recvWindow(최대 60초)에 가깝게 짧게 둔다(관리자 결정 2026-11-27: "수 분").
 * 서버는 업비트 승인을 이 값보다 길게 만들지 않고, 스키마도 더 긴 승인을 거부한다.
 */
export const UPBIT_MAX_APPROVAL_TTL_SEC = 180;
const upbitTtlWithinCap = <T extends { created_at: string; expires_at: string }>(r: T) => Date.parse(r.expires_at) - Date.parse(r.created_at) <= UPBIT_MAX_APPROVAL_TTL_SEC * 1000;

export const UpbitApprovalRequest = z
  .discriminatedUnion("kind", [UpbitWithdrawApproval, UpbitOrderApproval])
  .refine(expiresAfterCreated, expiresMsg)
  .refine(upbitTtlWithinCap, { message: `upbit approval must expire within ${UPBIT_MAX_APPROVAL_TTL_SEC}s of created_at`, path: ["expires_at"] });
export type UpbitApprovalRequest = z.infer<typeof UpbitApprovalRequest>;

/** 거래소별 승인 요청 (exchange 판별 유니온) */
export const ExchangeApprovalRequest = z.union([ApprovalRequest, UpbitApprovalRequest]);
export type ExchangeApprovalRequest = z.infer<typeof ExchangeApprovalRequest>;

/** 금고 → 서버 (MEXC). access_key는 서버가 저장하지 않는다. */
export const SignedSubmission = z.strictObject({
  approval_id: ApprovalId,
  access_key: z.string().min(1).max(128),
  query: z.string().min(1).max(2048),
  signature: z.string().regex(/^[0-9a-f]{64}$/, "lowercase hex HMAC-SHA256"),
  /**
   * 사람이 어떻게 승인했는지(금고가 알린 값, journey 기록용). 서버는 검증할 수 없으므로 전송 판정에 쓰지 않는다.
   * passkey = 이번 승인에서 생체 인증, session = 승인 세션 안에서 탭(현물만, D13). 없으면 passkey로 본다.
   */
  auth: z.enum(["passkey", "session"]).optional(),
});
export type SignedSubmission = z.infer<typeof SignedSubmission>;

/** JWT 모양: base64url 세 조각. HS512 서명은 64바이트 = base64url 86자 */
export const UpbitJwt = z.string().max(2048).regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{86}$/, "HS512 JWT");

/**
 * 금고 → 서버 (업비트). 서명은 authorization(JWT)에 들어 있다. 서버는 바디를 승인된 params에서 다시 만든다.
 * access_key는 서버가 저장하지 않으며, 재검증에서 JWT 안의 access_key와 같은지 본다.
 */
export const UpbitSignedSubmission = z.strictObject({
  exchange: z.literal("upbit"),
  approval_id: ApprovalId,
  access_key: z.string().min(1).max(128),
  authorization: UpbitJwt,
  auth: z.enum(["passkey", "session"]).optional(),
});
export type UpbitSignedSubmission = z.infer<typeof UpbitSignedSubmission>;

/** 거래소별 제출. MEXC 제출에는 exchange 키가 없다(기존 형식 유지) */
export const ExchangeSubmission = z.union([UpbitSignedSubmission, SignedSubmission]);
export type ExchangeSubmission = z.infer<typeof ExchangeSubmission>;
