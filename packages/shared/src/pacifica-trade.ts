import { z } from "zod";
import { sha256 } from "@noble/hashes/sha256";
import { ApprovalId } from "./approval.js";
import { CanonicalDecimal, decimalToUnits } from "./arb-decimal.js";
import { ArbCleanupInfo } from "./arb-cleanup.js";
import { canonicalJson } from "./arb-mandate.js";
import {
  PACIFICA_OPERATIONS,
  base58Decode,
  isBase58,
  pacificaMessage,
  pacificaRequestBody,
  parsePacificaClientOrderId,
  verifyPacificaSignature,
  type PacificaHeader,
} from "./pacifica.js";
import { PACIFICA_ADMIN_EXPIRY_MS, PACIFICA_AGENT_EXPIRY_MS, agentManageMessage, agentManageRequest, type PacificaAgentManageKind, type PacificaMessageSigner } from "./pacifica-agent.js";
import { PHOENIX_MAX_DAILY_NOTIONAL_USDC, PHOENIX_MAX_ORDER_NOTIONAL_USDC, checkPhoenixLimits, type PhoenixLimitFailure } from "./phoenix.js";

/**
 * Pacifica 메인넷 소액 수동 거래 — 주문마다 금고 승인(이슈 #152, Phoenix 수동 주문 #100과 같은 방식).
 *
 * 금고와 서버가 같은 함수로 같은 요청을 만든다(규칙 2·3).
 * - 금고는 승인 `params`와 금고가 아는 값(메인 계정, agent 키)으로 Pacifica 서명 메시지를 스스로 만들고 agent 키로 서명한다.
 *   밖에서 받는 값은 없다(서명 시각은 금고 시계).
 * - 서버는 받은 본문을 같은 함수로 다시 만든 본문과 정규 JSON으로 비교하고, agent 키 서명을 검증한 뒤에만 보낸다
 *   (Pacifica판 parseAndCompare, verifyPacificaTradeSubmission).
 * - **만드는 요청은 둘뿐이다**: IOC 지정가 주문(create_order)과, 이 상품으로 보낸 주문의 취소(cancel_order).
 *   출금·이체·하위 계정 이동·빌더 코드 승인·TP/SL·레버리지 변경은 만들지 않는다.
 *
 * 형식 근거(공개 문서, 2026-12-08 확인):
 * - https://docs.pacifica.fi/api-documentation/api/rest-api/orders/create-limit-order
 *   POST /orders/create, 필드 symbol·price(문자열)·amount(문자열)·side("bid"|"ask")·tif("IOC")·reduce_only·client_order_id(UUID)
 * - https://docs.pacifica.fi/api-documentation/api/rest-api/orders/cancel-order
 *   POST /orders/cancel, 필드 symbol과 order_id 또는 client_order_id
 * - 서명 형식은 pacifica.ts(문서 signing/implementation)
 * 메인넷 주소·실제 동작은 사람이 첫 소액 주문으로 확인한다(docs/pacifica-live-checklist.md). 개발 에이전트는 메인넷을 부르지 않는다.
 */

// ── 소액 상한(서버와 금고가 같은 값을 쓴다. 이슈 #152: Phoenix와 같은 값) ──
/** 주문당 상한(USDC). 매수 = 수량 × 지정가, 매도 = 수량 × 표의 기준가 상한 */
export const PACIFICA_MAX_ORDER_NOTIONAL_USDC = PHOENIX_MAX_ORDER_NOTIONAL_USDC;
/** 하루(UTC) 상한(USDC). Phoenix 하루 사용량과 따로 센다(거래소마다) */
export const PACIFICA_MAX_DAILY_NOTIONAL_USDC = PHOENIX_MAX_DAILY_NOTIONAL_USDC;

/** 상한 검사(Phoenix와 같은 규칙·같은 값). 금액은 pacificaOrderAmounts의 capMicro */
export function checkPacificaLimits(capMicro: bigint, dailyUsedMicro: bigint): PhoenixLimitFailure | null {
  return checkPhoenixLimits(capMicro, dailyUsedMicro);
}

/**
 * 빌더 코드(브로커 태그, 규칙 8). Pacifica는 서명 대상(data)에 builder_code를 넣고, 사용자가 미리 approve_builder_code에 서명해야 한다
 * (https://docs.pacifica.fi/programs/builder-program). 코드도 사용자 승인 흐름도 아직 없으므로 비워 둔다(태그 없이 보내고 journey에 사유를 남긴다).
 * 넣으려면 사람이 코드를 정하고, 금고에 승인 흐름을 만든 뒤 이 값을 채운다(금고·서버가 같은 값을 써야 서명이 맞는다).
 */
export const PACIFICA_BUILDER_CODE: string | null = null;
export const PACIFICA_BROKER_TAG_NOTE = "Pacifica 빌더 코드는 아직 정하지 않았고 사용자 승인(approve_builder_code) 흐름도 없어 붙이지 않았습니다.";

// ── 메인넷 마켓 표(사람이 채운다) ─────────────────────────────────────

export interface PacificaMarket {
  /** 마켓 기호(예: "BTC"). 승인 요청의 symbol 값 */
  symbol: string;
  /** 가격 단위(USD, 정규 10진수). 지정가는 이 값의 배수여야 한다(GET /info tick_size) */
  tick_size: string;
  /** 수량 단위(기초자산, 정규 10진수). 수량은 이 값의 배수여야 한다(GET /info lot_size) */
  lot_size: string;
  /**
   * 주문당 수량 절대 상한(기초자산). IOC 매도의 지정가는 최저가라 명목가 상한만으로는 수량이 묶이지 않는다(Phoenix와 같은 이유).
   * 사람이 "상한 × 현재가 ≈ 주문당 상한" 정도로 정한다.
   */
  max_amount: string;
  /**
   * 기준가 상한(USD). 매수 지정가가 이 값을 넘으면 거부하고, 매도는 수량 × 이 값으로 상한에 넣는다.
   * 사람이 현재가보다 넉넉히 높게 정하고 시세가 다가가면 표를 갱신한다.
   */
  max_price_usdc: string;
}

export interface PacificaMainnetTable {
  markets: readonly PacificaMarket[];
  /** 어디서 언제 확인했는지(사람이 적는다) */
  source: string;
}

/**
 * Pacifica 메인넷 마켓 표. 개발 에이전트는 메인넷을 부르지 않으므로 사람이 공개 GET /info로 tick·lot을 읽고,
 * 다른 사람이 대조한 뒤 채운다(docs/pacifica-live-checklist.md). 비어 있으면(null) 서버는 주문 요청을 만들지 않고 금고도 서명하지 않는다.
 * 금고는 서버를 믿지 않고 이 표로 수량·가격 단위와 상한을 검사하므로, 틀리면 다른 크기의 주문이 승인될 수 있다. 사람이 리뷰한다.
 */
export const PACIFICA_MAINNET_TABLE: PacificaMainnetTable | null = {
  markets: [
    {
      symbol: "SOL",
      tick_size: "0.01",
      lot_size: "0.01",
      // 사용자 결정 2026-12-09(SOL ≈ 59 USDC, Phoenix 표와 같은 값): 주문당 1.5 SOL(≈89 USDC), 기준가 상한 100 USDC(매도는 주문당 1.0 SOL까지). 시세가 100에 다가가면 갱신한다
      max_amount: "1.5",
      max_price_usdc: "100",
    },
    {
      symbol: "BTC",
      tick_size: "1",
      lot_size: "0.00001",
      // 사용자 결정 2026-12-09(BTC ≈ 46,841 USDC): 주문당 0.0015 BTC(≈70 USDC), 기준가 상한 60,000 USDC(매도 0.0015 BTC = 90 USDC). 시세가 60,000에 다가가면 갱신한다
      max_amount: "0.0015",
      max_price_usdc: "60000",
    },
  ],
  source:
    "Pacifica 공개 GET https://api.pacifica.fi/api/v1/info (키 없음) at 2026-12-08T15:19Z via 운영 세션: " +
    "SOL tick_size 0.01·lot_size 0.01, BTC tick_size 1·lot_size 0.00001 (둘 다 min_order_size 10 USD). " +
    "현재가는 GET /info/prices mark(SOL 59.05, BTC 46,841). 상한 값은 사용자 결정 2026-12-09. 대조: 사용자(Pacifica 화면). 이슈 #152",
};

const MARKET_SYMBOL = /^[A-Za-z0-9]{1,20}$/;
const PositiveDecimal = CanonicalDecimal.refine((s) => /[1-9]/.test(s), "must be > 0");

export function pacificaTableProblems(t: PacificaMainnetTable): string[] {
  const out: string[] = [];
  if (!t.markets.length) out.push("markets: empty");
  const seen = new Set<string>();
  for (const m of t.markets) {
    if (!MARKET_SYMBOL.test(m.symbol)) out.push(`market ${m.symbol}: bad symbol`);
    if (seen.has(m.symbol)) out.push(`market ${m.symbol}: duplicate`);
    seen.add(m.symbol);
    for (const k of ["tick_size", "lot_size", "max_amount", "max_price_usdc"] as const) {
      if (!PositiveDecimal.safeParse(m[k]).success) out.push(`market ${m.symbol}: bad ${k}`);
    }
  }
  if (!t.source.trim()) out.push("source: empty");
  return out;
}

export function pacificaMarket(t: PacificaMainnetTable | null, symbol: string): PacificaMarket | null {
  return t?.markets.find((m) => m.symbol === symbol) ?? null;
}

// ── 승인 요청 ─────────────────────────────────────────────────────────

/** 32바이트 Ed25519 공개키의 base58 */
export function isPacificaPubkey(s: unknown): s is string {
  return isBase58(s) && base58Decode(s).length === 32;
}
const Pubkey = z.string().refine(isPacificaPubkey, "base58 32-byte public key");
const Uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "lowercase UUID");
const MarketSymbol = z.string().regex(MARKET_SYMBOL);

export const PacificaOrderParams = z.strictObject({
  symbol: MarketSymbol,
  side: z.enum(["buy", "sell"]),
  /** 수량(기초자산 개수) */
  amount: PositiveDecimal,
  /** 지정가(USD). IOC 한도: 매수는 이 값 이하, 매도는 이 값 이상에서만 체결 */
  price: PositiveDecimal,
  tif: z.literal("IOC"),
  reduce_only: z.boolean(),
  /** 승인 ID에서 만든 UUID(pacificaManualClientOrderId) */
  client_order_id: Uuid,
});
export type PacificaOrderParams = z.infer<typeof PacificaOrderParams>;

export const PacificaCancelParams = z.strictObject({
  symbol: MarketSymbol,
  /** 취소할 주문의 승인 ID(이 상품으로 보낸 주문만) */
  target_approval_id: ApprovalId,
  /** = pacificaManualClientOrderId(target_approval_id) */
  client_order_id: Uuid,
});
export type PacificaCancelParams = z.infer<typeof PacificaCancelParams>;

const approvalBase = {
  approval_id: ApprovalId,
  exchange: z.literal("pacifica"),
  network: z.literal("mainnet"),
  created_at: z.iso.datetime(),
  expires_at: z.iso.datetime(),
  intent_text: z.string().max(500).optional(),
  /** 메인 지갑 공개키 = Pacifica 계정 */
  account: Pubkey,
  /** 금고가 만든 agent 키 공개키(등록된 것) */
  agent_wallet: Pubkey,
  /** 아비트리지 "남은 다리 정리" 주문이면 정리 정보(서명 값 아님, 금고 표시·대조용, 이슈 #170) */
  arb_cleanup: ArbCleanupInfo.optional(),
};

export const PacificaOrderApproval = z.strictObject({ ...approvalBase, kind: z.literal("order"), params: PacificaOrderParams });
export type PacificaOrderApproval = z.infer<typeof PacificaOrderApproval>;
export const PacificaCancelApproval = z.strictObject({ ...approvalBase, kind: z.literal("cancel"), params: PacificaCancelParams });
export type PacificaCancelApproval = z.infer<typeof PacificaCancelApproval>;

export const PacificaApproval = z
  .discriminatedUnion("kind", [PacificaOrderApproval, PacificaCancelApproval])
  .refine((r) => Date.parse(r.expires_at) > Date.parse(r.created_at), { message: "expires_at must be after created_at", path: ["expires_at"] });
export type PacificaApproval = z.infer<typeof PacificaApproval>;

const utf8 = (s: string) => new TextEncoder().encode(s);
const CID_DOMAIN = "elysia-aid/pacifica-manual-order/v1";

/**
 * 승인 ID → Pacifica client_order_id(UUID). sha256(도메인 ‖ 승인 ID) 앞 16바이트에 버전 8·변형 8을 넣고,
 * 조건부 실행 주문 ID(pacifica.ts pacificaClientOrderId, 종류 자리 1·2)와 섞이지 않게 종류 자리(16진 15번째)를 0으로 둔다.
 */
export function pacificaManualClientOrderId(approvalId: string): string {
  const h = [...sha256(utf8(`${CID_DOMAIN}|${approvalId}`)).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("").split("");
  h[12] = "8";
  h[15] = "0";
  h[16] = "8";
  const s = h.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

// ── 금액 ─────────────────────────────────────────────────────────────

export interface PacificaOrderAmounts {
  /** 명목가(마이크로 USDC, 올림) = 수량 × 지정가. 표시용 */
  notionalMicro: bigint;
  /** 상한에 넣는 금액(마이크로 USDC, 올림). 매수 = 수량 × 지정가, 매도 = 수량 × 표의 기준가 상한 */
  capMicro: bigint;
}

const SCALE = 10n ** 18n;
const toMicroCeil = (priceUnits: bigint, sizeUnits: bigint): bigint => {
  const div = (SCALE * SCALE) / 1_000_000n;
  return (priceUnits * sizeUnits + div - 1n) / div;
};

/** 수량·지정가 검사와 상한 금액. 단위의 배수가 아니면 거부한다(반올림해서 다른 값에 서명하지 않게) */
export function pacificaOrderAmounts(p: Pick<PacificaOrderParams, "side" | "amount" | "price">, m: PacificaMarket): PacificaOrderAmounts {
  const price = decimalToUnits(p.price);
  const amount = decimalToUnits(p.amount);
  const tick = decimalToUnits(m.tick_size);
  const lot = decimalToUnits(m.lot_size);
  if (tick <= 0n || lot <= 0n) throw new Error("pacifica: market table has a zero tick or lot size");
  if (price <= 0n || amount <= 0n) throw new Error("pacifica: price and amount must be > 0");
  if (price % tick !== 0n) throw new Error(`지정가가 가격 단위(${m.tick_size})의 배수가 아닙니다.`);
  if (amount % lot !== 0n) throw new Error(`수량이 수량 단위(${m.lot_size})의 배수가 아닙니다.`);
  if (amount > decimalToUnits(m.max_amount)) throw new Error(`주문당 수량 상한 ${m.max_amount} ${m.symbol}를 넘습니다.`);
  const maxPrice = decimalToUnits(m.max_price_usdc);
  // 매도도 막는다: 시세가 기준가 상한을 넘은 상태(표가 오래됨)에서 더 높은 지정가로 매도하면 상한에 넣은 금액보다 크게 체결될 수 있다
  if (price > maxPrice) throw new Error(`지정가가 표의 기준가 상한(${m.max_price_usdc} USD)을 넘습니다. 표를 갱신해야 합니다.`);
  const notionalMicro = toMicroCeil(price, amount);
  // 매도는 지정가가 최저가라 실제 체결 금액을 묶지 못한다 → 기준가 상한으로 센다
  const capMicro = p.side === "buy" ? notionalMicro : toMicroCeil(maxPrice, amount);
  return { notionalMicro, capMicro };
}

// ── 메시지 ───────────────────────────────────────────────────────────

export interface BuiltPacificaTrade {
  approval: PacificaApproval;
  header: PacificaHeader;
  data: Record<string, unknown>;
  /** agent 키가 서명할 문자열 */
  message: string;
  /** 기준 주소 뒤 REST 경로 */
  path: string;
  /** 주문이면 금액, 취소면 null */
  amounts: PacificaOrderAmounts | null;
}

/**
 * 승인 요청과 서명 시각으로 Pacifica 서명 메시지를 만든다(금고·서버 공통). 표에 없는 마켓, 단위 배수가 아닌 값,
 * 이 승인 ID에서 나오지 않은 client_order_id, 메인 계정과 같은 agent 키는 예외를 던진다.
 * 유효 시간은 PACIFICA_AGENT_EXPIRY_MS(5초) 고정이다.
 */
export function buildPacificaTradeMessage(approval: unknown, timestampMs: number, table: PacificaMainnetTable | null): BuiltPacificaTrade {
  const a = PacificaApproval.parse(approval);
  if (!table) throw new Error("Pacifica 메인넷 표가 비어 있어 요청을 만들지 않습니다.");
  if (a.agent_wallet === a.account) throw new Error("agent 키가 메인 계정과 같습니다.");
  const market = pacificaMarket(table, a.params.symbol);
  if (!market) throw new Error(`Pacifica 표에 없는 마켓입니다: ${a.params.symbol}`);
  // 조건부 실행 주문 ID 형식은 받지 않는다(수동 주문과 섞이지 않게)
  if (parsePacificaClientOrderId(a.params.client_order_id) !== null) throw new Error("client order id가 조건부 실행 형식입니다.");
  let data: Record<string, unknown>;
  let amounts: PacificaOrderAmounts | null = null;
  if (a.kind === "order") {
    if (a.params.client_order_id !== pacificaManualClientOrderId(a.approval_id)) throw new Error("client order id가 이 승인 ID에서 나온 값이 아닙니다.");
    amounts = pacificaOrderAmounts(a.params, market);
    data = {
      symbol: a.params.symbol,
      price: a.params.price,
      amount: a.params.amount,
      side: a.params.side === "buy" ? "bid" : "ask",
      tif: "IOC",
      reduce_only: a.params.reduce_only,
      client_order_id: a.params.client_order_id,
      ...(PACIFICA_BUILDER_CODE ? { builder_code: PACIFICA_BUILDER_CODE } : {}),
    };
  } else {
    if (a.params.client_order_id !== pacificaManualClientOrderId(a.params.target_approval_id)) throw new Error("취소할 client order id가 대상 승인 ID에서 나온 값이 아닙니다.");
    data = { symbol: a.params.symbol, client_order_id: a.params.client_order_id };
  }
  const type = a.kind === "order" ? "create_order" : "cancel_order";
  const header: PacificaHeader = { type, timestampMs, expiryWindowMs: PACIFICA_AGENT_EXPIRY_MS };
  return { approval: a, header, data, message: pacificaMessage(header, data), path: PACIFICA_OPERATIONS[type], amounts };
}

export interface PacificaSignedTrade {
  built: BuiltPacificaTrade;
  /** 거래소로 보낼 본문(평평하게 펼침). 금고가 서버에 그대로 보낸다 */
  body: Record<string, unknown>;
}

/** 금고: 메시지를 만들고 agent 키로 서명해 본문을 만든다 */
export async function signPacificaTrade(approval: unknown, timestampMs: number, table: PacificaMainnetTable | null, sign: PacificaMessageSigner): Promise<PacificaSignedTrade> {
  const built = buildPacificaTradeMessage(approval, timestampMs, table);
  const signature = await sign(built.message);
  return { built, body: pacificaRequestBody(built.header, built.data, built.approval.account, built.approval.agent_wallet, signature) };
}

// ── 서버 재검증(Pacifica판 parseAndCompare) ─────────────────────────

/** 서명 시각이 서버 시계보다 이만큼까지 앞서도 받는다(기기 시계 차이) */
export const PACIFICA_MAX_CLOCK_SKEW_MS = 2_000;

export type PacificaVerifyFailure = "malformed" | "cannot_rebuild" | "message_mismatch" | "bad_signature" | "stale";
export type PacificaVerifyResult = { ok: true; built: BuiltPacificaTrade; body: Record<string, unknown> } | { ok: false; reason: PacificaVerifyFailure; detail?: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** 서명 시각 검사: 미래로 너무 앞서거나, 이미 유효 시간이 지난 서명은 받지 않는다 */
function freshness(timestampMs: number, expiryWindowMs: number, nowMs: number): string | null {
  if (timestampMs > nowMs + PACIFICA_MAX_CLOCK_SKEW_MS) return "timestamp is in the future";
  if (timestampMs + expiryWindowMs <= nowMs) return "signature already expired";
  return null;
}

/**
 * 금고가 보낸 본문을 승인된 params로 다시 만든 본문과 정규 JSON으로 비교하고(필드 하나라도 다르면 거부),
 * agent 키 서명을 검증한다. 유효 시간은 5초 고정, 서명 시각은 서버 시계 기준으로 아직 유효해야 한다.
 */
export async function verifyPacificaTradeSubmission(body: unknown, approval: unknown, table: PacificaMainnetTable | null, nowMs: number): Promise<PacificaVerifyResult> {
  if (!isPlainObject(body)) return { ok: false, reason: "malformed" };
  const ts = body.timestamp;
  const sig = body.signature;
  if (typeof ts !== "number" || !Number.isSafeInteger(ts) || ts <= 0 || typeof sig !== "string" || !isBase58(sig)) return { ok: false, reason: "malformed" };
  if (body.expiry_window !== PACIFICA_AGENT_EXPIRY_MS) return { ok: false, reason: "message_mismatch", detail: "expiry_window" };
  const stale = freshness(ts, PACIFICA_AGENT_EXPIRY_MS, nowMs);
  if (stale) return { ok: false, reason: "stale", detail: stale };
  let built: BuiltPacificaTrade;
  try {
    built = buildPacificaTradeMessage(approval, ts, table);
  } catch (e) {
    return { ok: false, reason: "cannot_rebuild", detail: e instanceof Error ? e.message.slice(0, 200) : undefined };
  }
  let same = false;
  try {
    const expected = pacificaRequestBody(built.header, built.data, built.approval.account, built.approval.agent_wallet, sig);
    same = canonicalJson(expected) === canonicalJson(body);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!same) return { ok: false, reason: "message_mismatch" };
  if (!(await verifyPacificaSignature(built.approval.agent_wallet, built.message, sig))) return { ok: false, reason: "bad_signature" };
  return { ok: true, built, body };
}

// ── agent 키 등록·해지(메인 지갑 서명) ───────────────────────────────

/** 금고가 서버에 보내는 등록·해지 요청. 서버는 메시지를 다시 만들어 메인 계정 공개키로 서명을 검증한 뒤에만 전달한다 */
export const PacificaAgentManageRequest = z.strictObject({
  kind: z.enum(["bind", "revoke"]),
  account: Pubkey,
  agent_wallet: Pubkey,
  timestamp: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  signature: z.string().refine(isBase58, "base58").refine((s) => s.length <= 100),
});
export type PacificaAgentManageRequest = z.infer<typeof PacificaAgentManageRequest>;

export type PacificaManageVerifyResult = { ok: true; kind: PacificaAgentManageKind; path: string; body: Record<string, unknown> } | { ok: false; reason: "malformed" | "stale" | "bad_signature"; detail?: string };

/** 서버: 등록·해지 요청 재검증(메인 지갑 서명, 유효 시간 30초 고정) */
export async function verifyPacificaAgentManage(raw: unknown, nowMs: number): Promise<PacificaManageVerifyResult> {
  const p = PacificaAgentManageRequest.safeParse(raw);
  if (!p.success) return { ok: false, reason: "malformed" };
  const r = p.data;
  const stale = freshness(r.timestamp, PACIFICA_ADMIN_EXPIRY_MS, nowMs);
  if (stale) return { ok: false, reason: "stale", detail: stale };
  let m;
  try {
    m = agentManageMessage(r.kind, { account: r.account, agentWallet: r.agent_wallet, nowMs: r.timestamp });
  } catch (e) {
    return { ok: false, reason: "malformed", detail: e instanceof Error ? e.message.slice(0, 200) : undefined };
  }
  try {
    const req = await agentManageRequest(m, r.signature);
    return { ok: true, kind: r.kind, path: req.path, body: req.body };
  } catch {
    return { ok: false, reason: "bad_signature" };
  }
}

// ── 등록 확인(없는 주문 취소) 재검증 ─────────────────────────────────

/**
 * 서버: 금고가 보낸 등록 확인 요청(buildAgentBoundCheckRequest)이 정말 "없는 주문 취소" 하나인지 본다.
 * 본문 필드는 정확히 account·agent_wallet·signature·timestamp·expiry_window·symbol·client_order_id이고,
 * 계정·agent 키는 서버가 기록한 연결과 같아야 하며, agent 키 서명이 맞아야 한다. 이 상품 주문의 client_order_id는 받지 않는다(조건부 실행 형식도).
 */
export async function verifyPacificaBoundCheck(body: unknown, expect: { account: string; agentWallet: string }, nowMs: number): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; reason: PacificaVerifyFailure; detail?: string }> {
  if (!isPlainObject(body)) return { ok: false, reason: "malformed" };
  const keys = Object.keys(body).sort().join(",");
  if (keys !== "account,agent_wallet,client_order_id,expiry_window,signature,symbol,timestamp") return { ok: false, reason: "message_mismatch", detail: "fields" };
  const { account, agent_wallet, client_order_id, expiry_window, signature, symbol, timestamp } = body;
  if (account !== expect.account || agent_wallet !== expect.agentWallet) return { ok: false, reason: "message_mismatch", detail: "account or agent" };
  if (typeof symbol !== "string" || !MARKET_SYMBOL.test(symbol) || typeof client_order_id !== "string" || !Uuid.safeParse(client_order_id).success) return { ok: false, reason: "malformed" };
  // 무작위 UUID v4만(buildAgentBoundCheckRequest). 이 상품 주문 ID(버전 8)·조건부 실행 ID로 실제 주문을 취소하는 통로가 되지 않게 한다
  if (client_order_id[14] !== "4" || parsePacificaClientOrderId(client_order_id) !== null) return { ok: false, reason: "message_mismatch", detail: "client order id" };
  if (expiry_window !== PACIFICA_AGENT_EXPIRY_MS || typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || typeof signature !== "string" || !isBase58(signature)) return { ok: false, reason: "malformed" };
  const stale = freshness(timestamp, PACIFICA_AGENT_EXPIRY_MS, nowMs);
  if (stale) return { ok: false, reason: "stale", detail: stale };
  const message = pacificaMessage({ type: "cancel_order", timestampMs: timestamp, expiryWindowMs: PACIFICA_AGENT_EXPIRY_MS }, { symbol, client_order_id });
  if (!(await verifyPacificaSignature(expect.agentWallet, message, signature))) return { ok: false, reason: "bad_signature" };
  return { ok: true, body };
}
