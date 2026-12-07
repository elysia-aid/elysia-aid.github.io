import type { ApprovalRequest, UpbitApprovalRequest } from "./approval.js";

/**
 * 금고와 서버가 같은 쿼리 문자열을 만들기 위한 규칙.
 * 순서·인코딩은 legacy MexcClient.signedRequest와 같다(URLSearchParams, params → recvWindow → timestamp).
 */

export const DEFAULT_RECV_WINDOW = 30_000;
/** MEXC가 허용하는 recvWindow 최댓값 */
export const MAX_RECV_WINDOW = 60_000;

/** 쿼리에서 정해진 위치에만 오는 키. params에 들어 있으면 거부한다. */
export const RESERVED_KEYS = ["recvWindow", "timestamp", "signature"] as const;

/** 거래소로 보내는 키와 그 순서. 여기에 없는 params 키(to_label 등)는 표시용이다. */
export const EXCHANGE_KEYS = {
  withdraw: ["coin", "netWork", "address", "amount", "withdrawOrderId"],
  spot_order: ["symbol", "side", "type", "quantity", "quoteOrderQty", "price", "newClientOrderId"],
} as const satisfies Record<ApprovalRequest["kind"], readonly string[]>;

export type ExchangeParams = Record<string, string>;

type KindAndParams = Pick<ApprovalRequest, "kind" | "params">;

/** 승인 요청의 params를 거래소 파라미터로 바꾼다. 키 순서는 EXCHANGE_KEYS를 따르고, 값이 없는 선택 키는 뺀다. */
export function exchangeParams(req: KindAndParams): ExchangeParams {
  const src = req.params as Record<string, string | undefined>;
  const out: ExchangeParams = {};
  for (const k of EXCHANGE_KEYS[req.kind]) {
    const v = src[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export interface QueryOptions {
  /** ms epoch. 서명 직전 시각 */
  timestamp: number;
  recvWindow?: number;
}

export function buildQuery(params: ExchangeParams, opts: QueryOptions): string {
  const recvWindow = opts.recvWindow ?? DEFAULT_RECV_WINDOW;
  if (!Number.isSafeInteger(opts.timestamp) || opts.timestamp <= 0) throw new Error("buildQuery: invalid timestamp");
  if (!Number.isInteger(recvWindow) || recvWindow < 1 || recvWindow > MAX_RECV_WINDOW) {
    throw new Error(`buildQuery: recvWindow must be 1..${MAX_RECV_WINDOW}`);
  }
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if ((RESERVED_KEYS as readonly string[]).includes(k)) throw new Error(`buildQuery: reserved key ${k} in params`);
    qs.append(k, v);
  }
  qs.append("recvWindow", String(recvWindow));
  qs.append("timestamp", String(opts.timestamp));
  return qs.toString();
}

// ── 업비트 ─────────────────────────────────────────────────────────────
/**
 * 업비트 바디 키와 그 순서. 서버는 이 순서의 JSON 바디를 보내고, query_hash는 같은 순서의 key=value&... 문자열로 만든다.
 * 순서는 업비트 문서 예시 바디(market, side, volume, price, ord_type)를 따르고 identifier를 끝에 둔다.
 * to_label은 표시용이라 빠진다.
 */
export const UPBIT_BODY_KEYS = {
  withdraw: ["currency", "net_type", "amount", "address", "secondary_address", "transaction_type"],
  spot_order: ["market", "side", "volume", "price", "ord_type", "identifier"],
} as const satisfies Record<UpbitApprovalRequest["kind"], readonly string[]>;

/** 업비트 정규 쿼리에 들어갈 수 있는 값(인코딩 없이 이어 붙여도 모호하지 않은 문자만) */
const UPBIT_SAFE_VALUE = /^[A-Za-z0-9:._-]+$/;

/** 승인 요청의 params를 업비트 바디로 바꾼다. 키 순서는 UPBIT_BODY_KEYS를 따르고, 값이 없는 선택 키는 뺀다. */
export function upbitBody(req: Pick<UpbitApprovalRequest, "kind" | "params">): ExchangeParams {
  const src = req.params as Record<string, string | undefined>;
  const out: ExchangeParams = {};
  for (const k of UPBIT_BODY_KEYS[req.kind]) {
    const v = src[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** 업비트 query_hash 대상 문자열: key=value&... (순서 그대로, URL 인코딩 없음). 모호해질 수 있는 값은 거부한다. */
export function buildUpbitQuery(body: ExchangeParams): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(body)) {
    if (!/^[a-z_]+$/.test(k)) throw new Error(`buildUpbitQuery: bad key ${k}`);
    if (!UPBIT_SAFE_VALUE.test(v)) throw new Error(`buildUpbitQuery: unsafe value for ${k}`);
    parts.push(`${k}=${v}`);
  }
  if (parts.length === 0) throw new Error("buildUpbitQuery: empty body");
  return parts.join("&");
}

const enc = new TextEncoder();

export function toHex(buf: ArrayBuffer): string {
  let s = "";
  for (const b of new Uint8Array(buf)) s += b.toString(16).padStart(2, "0");
  return s;
}

/** query_hash = 소문자 hex(SHA-512(UTF-8 쿼리)). 금고(브라우저)와 서버(Node)가 같은 WebCrypto로 계산한다. */
export async function upbitQueryHash(query: string, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<string> {
  return toHex(await subtle.digest("SHA-512", enc.encode(query)));
}
