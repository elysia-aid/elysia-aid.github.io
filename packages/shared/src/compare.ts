import { clientOrderId, UpbitJwt, type ApprovalRequest, type UpbitApprovalRequest } from "./approval.js";
import { buildQuery, buildUpbitQuery, exchangeParams, MAX_RECV_WINDOW, upbitBody, upbitQueryHash } from "./query.js";
import { base64UrlDecode, UPBIT_JWT_HEADER, upbitSigningInput, UUID_V4, type UpbitJwtPayload } from "./signer.js";

/**
 * 서버 쪽 재검증 (CLAUDE.md 규칙 2). 금고가 보낸 query가 승인된 params와 정확히 같은 요청인지 확인한다.
 * 통과하지 못하면 서버는 거래소로 전송하지 않는다.
 */

export type CompareFailure =
  | "empty_query"
  | "duplicate_key"
  | "signature_in_query"
  | "missing_key"
  | "unexpected_key"
  | "value_mismatch"
  | "invalid_recv_window"
  | "invalid_timestamp"
  | "expired"
  | "timestamp_in_future"
  | "non_canonical";

export type CompareResult =
  | { ok: true; timestamp: number; recvWindow: number }
  | { ok: false; reason: CompareFailure; key?: string };

export interface CompareOptions {
  /** 서버 현재 시각(ms epoch) */
  now: number;
  /** 금고 시계가 앞서도 허용하는 폭. 기본 1000ms (MEXC와 같은 기준) */
  maxFutureMs?: number;
}

const fail = (reason: CompareFailure, key?: string): CompareResult => (key === undefined ? { ok: false, reason } : { ok: false, reason, key });

export function parseAndCompare(
  query: string,
  approval: Pick<ApprovalRequest, "kind" | "params">,
  opts: CompareOptions,
): CompareResult {
  if (!query) return fail("empty_query");
  const expected = exchangeParams(approval);
  const entries = [...new URLSearchParams(query)];

  const seen = new Map<string, string>();
  for (const [k, v] of entries) {
    if (seen.has(k)) return fail("duplicate_key", k);
    seen.set(k, v);
  }
  if (seen.has("signature")) return fail("signature_in_query");

  for (const k of Object.keys(expected)) {
    if (!seen.has(k)) return fail("missing_key", k);
  }
  for (const k of ["recvWindow", "timestamp"]) {
    if (!seen.has(k)) return fail("missing_key", k);
  }
  for (const k of seen.keys()) {
    if (!(k in expected) && k !== "recvWindow" && k !== "timestamp") return fail("unexpected_key", k);
  }
  for (const [k, v] of Object.entries(expected)) {
    if (seen.get(k) !== v) return fail("value_mismatch", k);
  }

  const rw = seen.get("recvWindow")!;
  const recvWindow = Number(rw);
  if (!/^[1-9]\d*$/.test(rw) || recvWindow > MAX_RECV_WINDOW) return fail("invalid_recv_window");

  const ts = seen.get("timestamp")!;
  const timestamp = Number(ts);
  if (!/^[1-9]\d*$/.test(ts) || !Number.isSafeInteger(timestamp)) return fail("invalid_timestamp");
  if (timestamp < opts.now - recvWindow) return fail("expired");
  if (timestamp > opts.now + (opts.maxFutureMs ?? 1000)) return fail("timestamp_in_future");

  // 같은 값이라도 순서·인코딩이 다르면 거부한다. 서명 대상 문자열은 하나뿐이어야 한다.
  if (buildQuery(expected, { timestamp, recvWindow }) !== query) return fail("non_canonical");

  return { ok: true, timestamp, recvWindow };
}

// ── 업비트 ─────────────────────────────────────────────────────────────

export type UpbitCompareFailure =
  | "wrong_exchange"
  | "identifier_mismatch"
  | "expired"
  | "malformed_jwt"
  | "bad_header"
  | "bad_payload"
  | "access_key_mismatch"
  | "invalid_nonce"
  | "bad_query_hash_alg"
  | "query_hash_mismatch"
  | "non_canonical";

export type UpbitCompareResult = { ok: true; nonce: string } | { ok: false; reason: UpbitCompareFailure };

export interface UpbitCompareOptions {
  /** 이 제출이 쓰려는 access_key. JWT 안의 값과 같아야 한다 */
  accessKey: string;
  /** 서버 현재 시각(ms epoch). JWT에 유효 시간이 없으므로 승인 만료를 여기서 확인한다 */
  now: number;
  subtle?: SubtleCrypto;
}

const PAYLOAD_KEYS = ["access_key", "nonce", "query_hash", "query_hash_alg"] as const;

function decodeJson(seg: string): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(base64UrlDecode(seg)));
  } catch {
    return undefined;
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * 서버 쪽 업비트 재검증 (CLAUDE.md 규칙 2). 서버에는 시크릿이 없어 JWT 서명은 검증할 수 없다(업비트가 검증한다).
 * 대신 JWT가 승인된 params의 정규 쿼리에만 묶여 있는지 확인한다: query_hash == SHA-512(정규 쿼리), access_key 일치, nonce 형식.
 * 서버는 바디를 이 승인의 params에서 다시 만들어 보내야 한다(upbitBody). nonce 재사용 방지는 서버가 반환된 nonce로 한다.
 *
 * 한계: 업비트 JWT에는 MEXC의 timestamp·recvWindow 같은 유효 시간이 없다(거래소는 nonce 1회 사용만 본다).
 * 그래서 이 함수가 승인 만료(expires_at)를 직접 확인하고, 서버 어댑터는 전송 직전에 상태(승인당 전송 1회)를 다시 확인해야 하고,
 * 업비트 출금에는 withdrawOrderId 같은 멱등 키가 없으므로 같은 승인에 대한 두 번째 제출을 서버가 막아야 한다.
 */
export async function parseAndCompareUpbit(
  jwt: string,
  approval: Pick<UpbitApprovalRequest, "approval_id" | "exchange" | "kind" | "params" | "expires_at">,
  opts: UpbitCompareOptions,
): Promise<UpbitCompareResult> {
  const no = (reason: UpbitCompareFailure): UpbitCompareResult => ({ ok: false, reason });
  if ((approval.exchange as string) !== "upbit") return no("wrong_exchange");
  // 주문은 identifier로 이 승인에 묶는다(MEXC newClientOrderId와 같은 규칙). 출금에는 이런 칸이 없다(인계서 결정 A).
  if (approval.kind === "spot_order") {
    const id = (approval.params as { identifier?: unknown }).identifier;
    if (id !== clientOrderId(approval.approval_id)) return no("identifier_mismatch");
  }
  const exp = Date.parse(approval.expires_at);
  if (!Number.isFinite(opts.now) || !Number.isFinite(exp) || exp <= opts.now) return no("expired");
  if (!UpbitJwt.safeParse(jwt).success) return no("malformed_jwt");
  const [h, p, sig] = jwt.split(".") as [string, string, string];
  let sigBytes: Uint8Array;
  try {
    sigBytes = base64UrlDecode(sig);
  } catch {
    return no("malformed_jwt");
  }
  if (sigBytes.length !== 64) return no("malformed_jwt");

  const header = decodeJson(h);
  if (!isPlainObject(header) || Object.keys(header).length !== 2 || header.alg !== UPBIT_JWT_HEADER.alg || header.typ !== UPBIT_JWT_HEADER.typ) {
    return no("bad_header");
  }

  const payload = decodeJson(p);
  if (!isPlainObject(payload)) return no("bad_payload");
  const keys = Object.keys(payload);
  if (keys.length !== PAYLOAD_KEYS.length || !PAYLOAD_KEYS.every((k) => typeof payload[k] === "string")) return no("bad_payload");
  const pl = payload as unknown as UpbitJwtPayload;

  if (!opts.accessKey || pl.access_key !== opts.accessKey) return no("access_key_mismatch");
  if (!UUID_V4.test(pl.nonce)) return no("invalid_nonce");
  if (pl.query_hash_alg !== "SHA512") return no("bad_query_hash_alg");

  let expected: string;
  try {
    expected = await upbitQueryHash(buildUpbitQuery(upbitBody(approval)), opts.subtle);
  } catch {
    // 승인된 params로 정규 쿼리를 만들 수 없으면 보내지 않는다
    return no("query_hash_mismatch");
  }
  if (pl.query_hash !== expected) return no("query_hash_mismatch");

  // 같은 값이라도 JSON 키 순서·공백·중복 키가 다르면 거부한다. 서명 대상 문자열은 하나뿐이어야 한다.
  if (`${h}.${p}` !== upbitSigningInput(pl)) return no("non_canonical");

  return { ok: true, nonce: pl.nonce };
}
