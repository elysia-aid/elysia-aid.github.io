import { z } from "zod";
import type { ExchangeVenue } from "./exchange-name.js";
import type { KeyPermissions, PermissionState } from "./key-composition.js";
import { buildQuery, buildUpbitQuery } from "./query.js";
import { base64UrlDecode, type MexcSigner, type UpbitSigner } from "./signer.js";
import { CEX_PROBE_TABLE, CEX_PROBE_VENUES, venueCapabilities, type CexProbeStep, type CexProbeTable, type CexProbeVenue } from "./venues.js";
import { MOCK_KEY_PREFIX } from "./vault-api.js";

/**
 * 키 권한 탐침(설계 v2 D39 1절, 이슈 #44). 금고·서버·(이후) enclave·로컬 서명기가 같은 코드를 쓴다(D35).
 * - 탐침 목록은 기능표(VENUE_CAPABILITIES.permissionProbes)에 고정한다. 금고는 목록대로 쿼리를 스스로 만들고 서명한다(규칙 3).
 * - 서버는 묶음의 요청마다 목록 항목과 정확히 같은 모양인지 검사한 뒤(checkProbeBundle, 탐침용 parseAndCompare) 그대로 전송하고
 *   거래소의 상태 코드와 본문을 해석 없이 돌려준다.
 * - 판정(judgeProbeResults)은 금고가 자기 표로 한다. 쓰기 권한은 "권한 오류일 때만 없음", 나머지는 있음 또는 결론 없음(있는 것으로 봄).
 * - 서버를 거친 결과는 화면 안내용이고, 더 엄격한 쪽(막는 쪽)으로만 쓴다(D39 2절). 이 파일은 허용 판단을 하지 않는다.
 * 브라우저에서도 돌아야 하므로 Node 전용 API를 쓰지 않는다.
 */

export const PROBE_STEP_IDS = ["account", "withdrawHistory", "tradeWrite", "withdrawWrite"] as const;
export const ProbeStepId = z.enum(PROBE_STEP_IDS);
export type ProbeStepId = z.infer<typeof ProbeStepId>;

/** 탐침 한 단계(기능표 항목) */
export interface ProbeStep {
  id: ProbeStepId;
  /** 이 단계가 확인하는 권한 */
  permission: "read" | "trade" | "withdraw";
  method: "GET" | "DELETE";
  path: string;
  /** 고정 인자(이 순서로 쿼리에 넣는다) */
  fixed: Readonly<Record<string, string>>;
  /** 존재하지 않는 대상 ID를 넣는 인자. 값은 PROBE_ID_PREFIX + 무작위. 없으면 null */
  target: string | null;
}

/** 거래소별 탐침 목록과 응답 판정표 */
export interface VenueProbes {
  steps: readonly ProbeStep[];
  /** 오류 본문 모양: mexc = {code, msg}, upbit = {error: {name, message}} */
  errorShape: "mexc" | "upbit";
  /** 권한 오류 코드(이 코드일 때만 "권한 없음") */
  noPermission: readonly (string | number)[];
  /** 대상 없음 코드(권한이 있어 거래소가 대상을 찾아본 것) */
  recordNotFound: readonly (string | number)[];
  /** 출처·실측 여부 */
  notes: readonly string[];
}

/**
 * 예약 접두어(D39 1절). 탐침의 "존재하지 않는 대상" ID는 이 접두어 + 무작위 hex다.
 * 주문·출금의 사용자 지정 ID(ClientId)는 영숫자만 받으므로 이 접두어(하이픈 포함)로 시작할 수 없다.
 */
export const PROBE_ID_PREFIX = "aid-probe-";
export const PROBE_ID = /^aid-probe-[0-9a-f]{32}$/;
/** 탐침의 짧은 유효 시간(ms). MEXC recvWindow. 서버는 이보다 긴 값을 거부한다 */
export const PROBE_RECV_WINDOW = 5_000;
/** 묶음 하나의 요청 수 상한 */
export const MAX_PROBE_REQUESTS = PROBE_STEP_IDS.length;

/** 새 대상 ID: 접두어 + 16바이트 무작위 hex */
export function newProbeId(): string {
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return PROBE_ID_PREFIX + s;
}

export function venueProbes(venue: ExchangeVenue): VenueProbes {
  return venueCapabilities(venue).permissionProbes;
}

/** 이 단계의 인자(고정 인자 + 대상 ID). 순서는 고정 인자 → 대상 */
export function probeParams(step: ProbeStep, probeId: string): Record<string, string> {
  return { ...step.fixed, ...(step.target ? { [step.target]: probeId } : {}) };
}

// ── 묶음 계약(금고 → 서버) ─────────────────────────────────────────────

/**
 * 탐침 묶음의 키는 가상거래소 더미 키(mock- 접두어)만 받는다(D39 1절·5절). MEXC 서명은 쿼리만 덮어 다른 엔드포인트에 재사용될 수 있는지
 * 실측 전이므로, 실제 키로 만든 탐침 서명이 서버 손에 들어가지 않게 한다. 실측이 끝나 실제 거래소에 열 때 이 제한을 함께 고친다.
 */
const AccessKey = z.string().max(128).regex(/^mock-[A-Za-z0-9_-]{3,123}$/);

export const MexcProbeRequest = z.strictObject({
  step: ProbeStepId,
  method: z.enum(["GET", "DELETE"]),
  path: z.string().max(128),
  /** signature를 뺀 쿼리 문자열 */
  query: z.string().max(512),
  signature: z.string().regex(/^[0-9a-f]{64}$/),
});
export type MexcProbeRequest = z.infer<typeof MexcProbeRequest>;

export const UpbitProbeRequest = z.strictObject({
  step: ProbeStepId,
  method: z.enum(["GET", "DELETE"]),
  path: z.string().max(128),
  /** 쿼리 인자(인코딩 전) */
  params: z.record(z.string().max(32), z.string().max(128)),
  /** JWT(HS512). "Bearer " 없이 */
  authorization: z.string().max(2048).regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
});
export type UpbitProbeRequest = z.infer<typeof UpbitProbeRequest>;

export const KeyProbeBody = z.discriminatedUnion("venue", [
  z.strictObject({ venue: z.literal("mexc"), access_key: AccessKey, requests: z.array(MexcProbeRequest).min(1).max(MAX_PROBE_REQUESTS) }),
  z.strictObject({ venue: z.literal("upbit"), access_key: AccessKey, requests: z.array(UpbitProbeRequest).min(1).max(MAX_PROBE_REQUESTS) }),
]);
export type KeyProbeBody = z.infer<typeof KeyProbeBody>;

/** 서버 응답: 거래소의 상태 코드와 본문을 그대로 담는다(해석 없음) */
export const KeyProbeResult = z.strictObject({
  step: ProbeStepId,
  status: z.number().int().min(0).max(999),
  body: z.unknown(),
});
export type KeyProbeResult = z.infer<typeof KeyProbeResult>;
export const KeyProbeResponse = z.strictObject({ results: z.array(KeyProbeResult).max(MAX_PROBE_REQUESTS) });
export type KeyProbeResponse = z.infer<typeof KeyProbeResponse>;

// ── 묶음 만들기(서명하는 쪽: 금고, 이후 enclave·로컬 서명기) ──────────────────

export type ProbeSigner = { venue: "mexc"; signer: MexcSigner } | { venue: "upbit"; signer: UpbitSigner };

/**
 * 기능표의 탐침 목록대로 쿼리를 스스로 만들고 서명한다(규칙 3). 서버가 보낸 항목·인자·문자열을 받는 인자는 일부러 두지 않는다.
 * 대상 ID는 묶음마다 새로 만든다(newProbeId). now는 서명 시각(ms).
 */
export async function buildProbeBundle(s: ProbeSigner, accessKey: string, now: number): Promise<KeyProbeBody> {
  // 서명하기 전에 막는다: 서버가 /vault/info로 "가상거래소"라고 답해도 실제 키로는 탐침에 서명하지 않는다(서버를 믿지 않는다, D39)
  if (!accessKey.startsWith(MOCK_KEY_PREFIX)) throw new Error("가상거래소 테스트 키(mock-)만 권한을 확인할 수 있습니다. 실제 거래소 키는 아직 확인하지 않습니다.");
  const table = venueProbes(s.venue);
  const probeId = newProbeId();
  if (s.venue === "mexc") {
    const requests: MexcProbeRequest[] = [];
    for (const step of table.steps) {
      const query = buildQuery(probeParams(step, probeId), { timestamp: now, recvWindow: PROBE_RECV_WINDOW });
      requests.push({ step: step.id, method: step.method, path: step.path, query, signature: await s.signer.sign(query) });
    }
    return KeyProbeBody.parse({ venue: "mexc", access_key: accessKey, requests });
  }
  const requests: UpbitProbeRequest[] = [];
  for (const step of table.steps) {
    const params = probeParams(step, probeId);
    const authorization = Object.keys(params).length ? await s.signer.token(accessKey, buildUpbitQuery(params)) : await s.signer.tokenWithoutQuery(accessKey);
    requests.push({ step: step.id, method: step.method, path: step.path, params, authorization });
  }
  return KeyProbeBody.parse({ venue: "upbit", access_key: accessKey, requests });
}

// ── 서버의 탐침 전달 검사(탐침용 parseAndCompare, D39 1절) ──────────────────

export type ProbeCheck = { ok: true } | { ok: false; reason: string };

const bad = (reason: string): ProbeCheck => ({ ok: false, reason });

function sameKeys(got: string[], want: string[]): boolean {
  return got.length === want.length && got.every((k, i) => k === want[i]);
}

function checkMexc(step: ProbeStep, r: MexcProbeRequest): ProbeCheck {
  const q = new URLSearchParams(r.query);
  const keys = [...q.keys()];
  const want = [...Object.keys(step.fixed), ...(step.target ? [step.target] : []), "recvWindow", "timestamp"];
  if (!sameKeys(keys, want)) return bad(`${r.step}: query keys`);
  for (const [k, v] of Object.entries(step.fixed)) if (q.get(k) !== v) return bad(`${r.step}: fixed value ${k}`);
  const id = step.target ? q.get(step.target)! : "";
  if (step.target && !PROBE_ID.test(id)) return bad(`${r.step}: target id`);
  const rw = q.get("recvWindow")!;
  const ts = q.get("timestamp")!;
  if (!/^[1-9]\d{0,4}$/.test(rw) || Number(rw) > PROBE_RECV_WINDOW) return bad(`${r.step}: recvWindow`);
  if (!/^[1-9]\d{0,15}$/.test(ts)) return bad(`${r.step}: timestamp`);
  // 같은 값을 정규 규칙(buildQuery)으로 다시 만들어 글자 그대로 같아야 한다(인코딩 꼼수 차단)
  const canonical = buildQuery(probeParams(step, id), { timestamp: Number(ts), recvWindow: Number(rw) });
  if (canonical !== r.query) return bad(`${r.step}: query not canonical`);
  return { ok: true };
}

function jwtAccessKey(jwt: string): string | null {
  try {
    const seg = jwt.split(".")[1]!;
    const v = JSON.parse(new TextDecoder().decode(base64UrlDecode(seg))) as unknown;
    return v && typeof v === "object" && typeof (v as { access_key?: unknown }).access_key === "string" ? (v as { access_key: string }).access_key : null;
  } catch {
    return null;
  }
}

function checkUpbit(step: ProbeStep, r: UpbitProbeRequest, accessKey: string): ProbeCheck {
  const keys = Object.keys(r.params);
  const want = [...Object.keys(step.fixed), ...(step.target ? [step.target] : [])];
  if (!sameKeys(keys, want)) return bad(`${r.step}: params keys`);
  for (const [k, v] of Object.entries(step.fixed)) if (r.params[k] !== v) return bad(`${r.step}: fixed value ${k}`);
  if (step.target && !PROBE_ID.test(r.params[step.target] ?? "")) return bad(`${r.step}: target id`);
  if (keys.length) {
    try {
      buildUpbitQuery(r.params);
    } catch {
      return bad(`${r.step}: params`);
    }
  }
  if (jwtAccessKey(r.authorization) !== accessKey) return bad(`${r.step}: jwt access key`);
  return { ok: true };
}

/**
 * 서버가 탐침 묶음을 전달하기 전에 하는 검사. 하나라도 어긋나면 묶음 전체를 전달하지 않는다.
 * - 거래소가 서버의 거래소와 같고, 단계마다 기능표 항목과 메서드·경로가 같다
 * - 인자 키 집합·순서가 정확히 같고 고정 인자 값이 같다. 대상 ID는 PROBE_ID 형식이다
 * - MEXC: recvWindow ≤ PROBE_RECV_WINDOW, 쿼리가 정규 형태다. 업비트: JWT의 access_key가 묶음의 키다
 * - 같은 단계를 두 번 넣지 않는다
 * 이 경로가 주문용 검사(parseAndCompare)를 우회하는 범용 "서명된 요청 전달" 통로가 되지 않게 한다.
 */
export function checkProbeBundle(serverVenue: ExchangeVenue, b: KeyProbeBody): ProbeCheck {
  if (b.venue !== serverVenue) return bad("venue mismatch");
  const table = venueProbes(b.venue);
  const seen = new Set<string>();
  for (const r of b.requests) {
    if (seen.has(r.step)) return bad(`${r.step}: duplicate step`);
    seen.add(r.step);
    const step = table.steps.find((s) => s.id === r.step);
    if (!step) return bad(`${r.step}: not in probe list`);
    if (r.method !== step.method || r.path !== step.path) return bad(`${r.step}: method/path`);
    const c = b.venue === "mexc" ? checkMexc(step, r as MexcProbeRequest) : checkUpbit(step, r as UpbitProbeRequest, b.access_key);
    if (!c.ok) return c;
  }
  return { ok: true };
}

// ── 판정(금고) ───────────────────────────────────────────────────────

export type ProbeResponseClass = "success" | "noPermission" | "recordNotFound" | "other";

function errorCode(shape: VenueProbes["errorShape"], body: unknown): string | number | null {
  if (!body || typeof body !== "object") return null;
  if (shape === "mexc") {
    const c = (body as { code?: unknown }).code;
    return typeof c === "number" || typeof c === "string" ? c : null;
  }
  const e = (body as { error?: unknown }).error;
  const n = e && typeof e === "object" ? (e as { name?: unknown }).name : undefined;
  return typeof n === "string" ? n : null;
}

/** 거래소 응답 하나를 분류한다. 2xx이고 오류 코드가 없을 때만 성공이다 */
export function classifyProbeResponse(table: VenueProbes, status: number, body: unknown): ProbeResponseClass {
  const code = errorCode(table.errorShape, body);
  const has = (list: readonly (string | number)[]) => code !== null && list.some((x) => String(x) === String(code));
  if (has(table.noPermission)) return "noPermission";
  if (has(table.recordNotFound)) return "recordNotFound";
  // 오류 코드가 붙은 응답은 상태 코드가 2xx여도 성공으로 보지 않는다(결론 없음 쪽)
  if (status >= 200 && status < 300 && code === null) return "success";
  return "other";
}

/**
 * 단계 판정표: 권한 오류일 때만 "no"(실패 시 닫힘).
 * - 조회 단계: 성공 → yes, 권한 오류 → no, 그 밖 → unknown
 * - 쓰기 단계(없는 대상 취소): 권한 오류 → no, 대상 없음·성공 → yes, 그 밖 → unknown
 */
export function judgeStep(step: ProbeStep, cls: ProbeResponseClass): PermissionState {
  if (cls === "noPermission") return "no";
  if (step.permission === "read") return cls === "success" ? "yes" : "unknown";
  return cls === "recordNotFound" || cls === "success" ? "yes" : "unknown";
}

export interface ProbeJudgement {
  permissions: KeyPermissions;
  /** 단계별 판정. 응답이 없거나 모양이 틀린 단계는 unknown */
  steps: Record<ProbeStepId, PermissionState>;
}

/**
 * 응답 묶음 → 권한 판정. 같은 권한을 보는 단계가 여럿이면 하나라도 yes면 yes, 모두 no일 때만 no, 그 밖은 unknown.
 * sent에 없는 단계의 응답, 같은 단계의 두 번째 응답은 무시한다(서버가 끼워 넣은 응답을 쓰지 않는다).
 * 보낸 단계에 응답이 없으면 그 단계는 unknown이다.
 */
export function judgeProbeResults(venue: ExchangeVenue, sent: readonly ProbeStepId[], results: readonly KeyProbeResult[]): ProbeJudgement {
  const table = venueProbes(venue);
  const steps = Object.fromEntries(PROBE_STEP_IDS.map((id) => [id, "unknown"])) as Record<ProbeStepId, PermissionState>;
  const answered = new Set<ProbeStepId>();
  for (const r of results) {
    if (!sent.includes(r.step) || answered.has(r.step)) continue;
    answered.add(r.step);
    const step = table.steps.find((s) => s.id === r.step);
    if (step) steps[r.step] = judgeStep(step, classifyProbeResponse(table, r.status, r.body));
  }
  const combine = (perm: ProbeStep["permission"]): PermissionState => {
    const states = table.steps.filter((s) => s.permission === perm && sent.includes(s.id)).map((s) => steps[s.id]);
    if (states.length === 0) return "unknown";
    if (states.includes("yes")) return "yes";
    return states.every((s) => s === "no") ? "no" : "unknown";
  };
  return { permissions: { read: combine("read"), trade: combine("trade"), withdraw: combine("withdraw") }, steps };
}

// ── 실제 CEX 선물 키 탐침(D39 수준, docs/cex-live-contract.md §6) ────────────────────────────
//
// 금고가 사용자가 넣은 거래 전용 키(CexTradeKey)로 표(CEX_PROBE_TABLE)대로 요청을 만들어 서명하고(규칙 3), 서버가 BAS로 넘겨
// BAS가 자기 출구 IP에서 보낸다(POST CEX_PROBE_PATH). 응답은 서버를 거친 글자라 꾸밀 수 있다(사용자가 받아들인 남는 위험, 결정 24).
// 판정은 막는 쪽: 출금·이체 권한이 보이거나 결론이 나지 않으면 봉인하지 않는다.

/** 금고 → 서버 탐침 전달 경로(서버가 BAS로 넘긴다) */
export const CEX_PROBE_PATH = "/vault/arb-plans/probe";

/** CEX 탐침의 "없는 대상" 주문 ID: 예약 접두어 + 22 hex(32자. MEXC externalOid 최대 32자) */
export const CEX_PROBE_ID = /^aid-probe-[0-9a-f]{22}$/;

export function newCexProbeId(): string {
  const b = new Uint8Array(11);
  globalThis.crypto.getRandomValues(b);
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return PROBE_ID_PREFIX + s;
}

/** CexTradeKey와 같은 형식(enclave-bundle.ts). 키 값은 응답·로그에 넣지 않는다 */
const CexApiKey = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/);

/**
 * 금고가 만든 탐침 요청 하나. body는 서명한 JSON 문자열 그대로(GET은 빈 문자열 ""), query는 서명한 쿼리 문자열("?" 없음).
 * 모양은 서버·BAS의 EnclaveHttpRequest(body는 언제나 문자열)와 같다
 */
export const CexProbeRequest = z.strictObject({
  method: z.enum(["GET", "POST"]),
  path: z.string().max(128),
  query: z.string().max(512),
  body: z.string().max(1024),
  headers: z.record(z.string().max(32), z.string().max(256)),
});
export type CexProbeRequest = z.infer<typeof CexProbeRequest>;

export const CexProbeBody = z.strictObject({
  venue: z.enum(CEX_PROBE_VENUES),
  requests: z.array(CexProbeRequest).min(1).max(4),
});
export type CexProbeBody = z.infer<typeof CexProbeBody>;

/** 서버 응답: 요청 순서대로 거래소의 상태 코드와 본문을 해석 없이 */
export const CexProbeResponse = z.object({
  results: z.array(z.object({ status: z.number().int().min(0).max(999), body: z.unknown() })).max(4),
});
export type CexProbeResponse = z.infer<typeof CexProbeResponse>;

const utf8 = new TextEncoder();

async function hmacSha256Hex(secret: string, message: string, subtle: SubtleCrypto): Promise<string> {
  const raw = utf8.encode(secret);
  try {
    const key = await subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = new Uint8Array(await subtle.sign("HMAC", key, utf8.encode(message)));
    let out = "";
    for (const x of sig) out += x.toString(16).padStart(2, "0");
    return out;
  } finally {
    raw.fill(0);
  }
}

/** 고정 쿼리 인자 → 서명하는 쿼리 문자열. MEXC는 사전순(문서), Bybit는 표 순서. 지금 표에는 쿼리 인자가 없어 "" */
function cexQuery(t: CexProbeTable, step: CexProbeStep): string {
  const entries = Object.entries(step.query);
  if (t.family === "mexc") entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
}

/** POST 본문(서명 대상 그대로): 고정 인자 → 대상 ID 순서의 JSON. GET은 본문 없음("") */
function cexBody(step: CexProbeStep, probeId: string): string {
  if (step.method === "GET") return "";
  return JSON.stringify({ ...(step.body ?? {}), ...(step.target ? { [step.target]: probeId } : {}) });
}

/** 서명하는 문자열(계약 §3): Bybit = timestamp + apiKey + recvWindow + payload, MEXC = apiKey + Request-Time + payload */
export function cexSignPayload(family: CexProbeTable["family"], apiKey: string, timestamp: string, recvWindow: string, payload: string): string {
  return family === "bybit" ? timestamp + apiKey + recvWindow + payload : apiKey + timestamp + payload;
}

/**
 * 표의 탐침 목록대로 요청을 만들고 사용자가 넣은 시크릿으로 서명한다(WebCrypto). 서버가 보낸 항목·인자·문자열을 받는 인자는 없다(규칙 3).
 * 대상 ID는 묶음마다 새로 만든다. nowMs는 서명 시각.
 */
export async function buildCexProbeBundle(
  venue: CexProbeVenue,
  key: { api_key: string; secret: string },
  nowMs: number,
  subtle: SubtleCrypto = globalThis.crypto.subtle,
): Promise<CexProbeBody> {
  if (!CexApiKey.safeParse(key.api_key).success) throw new Error("cex probe: api key format");
  if (!/^[\x21-\x7e]{8,256}$/.test(key.secret)) throw new Error("cex probe: api secret format");
  const t = CEX_PROBE_TABLE[venue];
  const probeId = newCexProbeId();
  const ts = String(Math.floor(nowMs));
  const requests: CexProbeRequest[] = [];
  for (const step of t.steps) {
    const query = cexQuery(t, step);
    const body = cexBody(step, probeId);
    const payload = step.method === "GET" ? query : body;
    const sig = await hmacSha256Hex(key.secret, cexSignPayload(t.family, key.api_key, ts, t.recvWindow, payload), subtle);
    const headers: Record<string, string> =
      t.family === "bybit"
        ? { "X-BAPI-API-KEY": key.api_key, "X-BAPI-TIMESTAMP": ts, "X-BAPI-RECV-WINDOW": t.recvWindow, "X-BAPI-SIGN": sig }
        : { ApiKey: key.api_key, "Request-Time": ts, "Recv-Window": t.recvWindow, Signature: sig, "Content-Type": "application/json" };
    requests.push({ method: step.method, path: step.path, query, body, headers });
  }
  return CexProbeBody.parse({ venue, requests });
}

/**
 * 서버(·BAS)가 탐침 묶음을 전달하기 전에 하는 검사(탐침용 parseAndCompare, D39 1절). 하나라도 어긋나면 묶음 전체를 전달하지 않는다.
 * - 요청 수·순서가 표와 같고, 단계마다 메서드·경로·쿼리가 같다
 * - POST 본문은 고정 인자 → 대상 ID 순서의 정규 JSON이고 대상 ID는 CEX_PROBE_ID 형식이다
 * - 헤더 이름 집합이 표와 정확히 같고, 유효 시간 값이 표와 같고, API 키는 모든 요청에서 같다. 서명은 64 hex
 * - nowMs를 주면 서명 시각이 그 앞뒤 60초 안이다
 * 이 경로가 주문용 검사를 우회하는 범용 "서명된 요청 전달" 통로가 되지 않게 한다.
 */
export function checkCexProbeBundle(b: CexProbeBody, ctx: { nowMs?: number } = {}): ProbeCheck {
  const parsed = CexProbeBody.safeParse(b);
  if (!parsed.success) return bad("shape");
  const t = CEX_PROBE_TABLE[parsed.data.venue];
  const reqs = parsed.data.requests;
  if (reqs.length !== t.steps.length) return bad("request count");
  let apiKey: string | null = null;
  for (let i = 0; i < reqs.length; i++) {
    const r = reqs[i]!;
    const step = t.steps[i]!;
    if (r.method !== step.method || r.path !== step.path) return bad(`${step.id}: method/path`);
    if (r.query !== cexQuery(t, step)) return bad(`${step.id}: query`);
    if (step.method === "GET") {
      if (r.body !== "") return bad(`${step.id}: body on GET`);
    } else {
      let obj: unknown;
      try {
        obj = JSON.parse(r.body);
      } catch {
        return bad(`${step.id}: body json`);
      }
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return bad(`${step.id}: body`);
      const o = obj as Record<string, unknown>;
      const want = [...Object.keys(step.body ?? {}), ...(step.target ? [step.target] : [])];
      if (!sameKeys(Object.keys(o), want)) return bad(`${step.id}: body keys`);
      for (const [k, v] of Object.entries(step.body ?? {})) if (o[k] !== v) return bad(`${step.id}: fixed value ${k}`);
      const id = step.target ? o[step.target] : "";
      if (step.target && (typeof id !== "string" || !CEX_PROBE_ID.test(id))) return bad(`${step.id}: target id`);
      if (cexBody(step, id as string) !== r.body) return bad(`${step.id}: body not canonical`);
    }
    const names = Object.keys(r.headers);
    if (names.length !== t.headers.length || !t.headers.every((h) => names.includes(h))) return bad(`${step.id}: headers`);
    const h = (n: string) => r.headers[n]!;
    const [keyH, tsH, rwH, sigH] = t.family === "bybit" ? ["X-BAPI-API-KEY", "X-BAPI-TIMESTAMP", "X-BAPI-RECV-WINDOW", "X-BAPI-SIGN"] : ["ApiKey", "Request-Time", "Recv-Window", "Signature"];
    if (!CexApiKey.safeParse(h(keyH!)).success) return bad(`${step.id}: api key`);
    if (apiKey !== null && h(keyH!) !== apiKey) return bad(`${step.id}: api key differs`);
    apiKey = h(keyH!);
    if (h(rwH!) !== t.recvWindow) return bad(`${step.id}: recv window`);
    if (!/^[1-9]\d{12}$/.test(h(tsH!))) return bad(`${step.id}: timestamp`);
    if (ctx.nowMs !== undefined && Math.abs(Number(h(tsH!)) - ctx.nowMs) > 60_000) return bad(`${step.id}: timestamp not fresh`);
    if (!/^[0-9a-f]{64}$/.test(h(sigH!))) return bad(`${step.id}: signature`);
    if (t.family === "mexc" && h("Content-Type") !== "application/json") return bad(`${step.id}: content type`);
  }
  return { ok: true };
}

// ── 판정(금고) ──

export type CexProbeFailure =
  /** 응답이 없거나 요청 수와 다르다 */
  | "no_response"
  /** 키·서명 오류(키나 시크릿이 틀렸거나 만료) */
  | "auth_failed"
  /** 거래소가 BAS 출구 IP를 거부했다(키가 다른 IP에 묶임) */
  | "ip_mismatch"
  /** BAS 출구 IP를 모른다(서버가 알려 주지 않음) */
  | "egress_unknown"
  /** 키에 IP가 묶여 있지 않다 */
  | "ip_not_bound"
  /** 키에 묶인 IP 중 BAS 출구 IP가 아닌 것이 있다 */
  | "ip_not_bas"
  /** 출금·이체 권한이 있다 */
  | "withdraw_transfer"
  /** 선물 주문·포지션 밖의 권한이 있다 */
  | "extra_permission"
  /** 선물 주문·포지션 권한이 없다 */
  | "trade_missing"
  /** 조회 권한이 없다 */
  | "read_missing"
  /** 읽기 전용 키 */
  | "read_only"
  /** 외부 앱에 연결된 키(사용자가 직접 만든 키가 아님) */
  | "third_party_key"
  /** 통합계정이 아니다 */
  | "not_unified"
  /** 격리 마진이 아니다 */
  | "not_isolated"
  /** (MEXC) 출금·이체 권한 없음·BAS IP 묶음을 사용자가 거래소 화면에서 확인하지 않았다 */
  | "withdraw_unverified"
  /** 그 밖의 응답(결론 없음 = 막는다) */
  | "inconclusive";

export interface CexProbeFacts {
  read: PermissionState;
  trade: PermissionState;
  /** 출금·이체 권한(Bybit Wallet 권한, MEXC는 사용자 확인) */
  withdraw: PermissionState;
  /** 출금·이체·IP 판단 근거: probe(거래소 권한 조회) | user_confirmed(MEXC: 문서 + 사용자의 거래소 화면 확인, 계약 §6) | none */
  basis: "probe" | "user_confirmed" | "none";
  /** Bybit: 키에 묶인 IP 목록 */
  ips: string[] | null;
  /** Bybit: "그룹:값" 권한 목록 */
  permissions: string[] | null;
  unified: boolean | null;
  marginMode: string | null;
  /** Bybit: 주 계정 키인지(false면 서브 계정) */
  master: boolean | null;
}

export interface CexProbeJudgement {
  venue: CexProbeVenue;
  ok: boolean;
  reasons: { code: CexProbeFailure; detail: string }[];
  facts: CexProbeFacts;
}

export interface CexProbeContext {
  /** 서버가 알려 준 BAS 출구 IP(GET /vault/arb-plans의 bas_egress_ips) */
  egressIps: readonly string[];
  /** MEXC: 사용자가 거래소 화면에서 출금·이체 권한이 꺼져 있고 IP가 BAS 출구 IP로 묶인 것을 확인했다고 체크함 */
  screenConfirmed?: boolean;
}

/** Bybit 선물 거래에 필요한 권한(그 밖은 막는다) */
const BYBIT_ALLOWED: Readonly<Record<string, readonly string[]>> = Object.freeze({ ContractTrade: Object.freeze(["Order", "Position"]), Derivatives: Object.freeze(["DerivativesTrade"]) });

const normIp = (ip: string) => ip.trim().toLowerCase();

function code(body: unknown, field: "retCode" | "code"): number | null {
  if (!body || typeof body !== "object") return null;
  const c = (body as Record<string, unknown>)[field];
  return typeof c === "number" && Number.isSafeInteger(c) ? c : null;
}

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** 실패 응답을 사유로(권한 오류는 단계마다 다르게 쓰므로 부르는 쪽이 정한다) */
function failureOf(t: CexProbeTable, status: number, c: number | null): CexProbeFailure {
  if (c !== null && t.ipMismatch.includes(c)) return "ip_mismatch";
  if ((c !== null && t.authFailed.includes(c)) || status === 401) return "auth_failed";
  return "inconclusive";
}

/**
 * 응답 묶음 → 판정. ok는 사유가 하나도 없을 때만 true(막는 쪽). 응답 수가 요청 수와 다르면 판정하지 않는다(no_response).
 * Bybit: 권한 목록(Wallet 출금·이체 없음, 선물 주문·포지션 밖 없음, 읽기 전용 아님, 사용자 키), IP 목록 ⊆ BAS 출구 IP(묶음 필수),
 *        통합계정(uta·unifiedMarginStatus), 격리 마진(ISOLATED_MARGIN).
 * MEXC: 잔고 조회 성공(조회), 없는 주문 취소의 "주문 없음"(거래), 출금·이체 없음과 IP 묶음은 사용자의 거래소 화면 확인(계약 §6).
 */
export function judgeCexProbe(venue: CexProbeVenue, results: readonly { status: number; body: unknown }[], ctx: CexProbeContext): CexProbeJudgement {
  const t = CEX_PROBE_TABLE[venue];
  const reasons: CexProbeJudgement["reasons"] = [];
  const fail = (c: CexProbeFailure, detail: string) => {
    if (!reasons.some((r) => r.code === c && r.detail === detail)) reasons.push({ code: c, detail });
  };
  const facts: CexProbeFacts = { read: "unknown", trade: "unknown", withdraw: "unknown", basis: "none", ips: null, permissions: null, unified: null, marginMode: null, master: null };
  const egress = new Set(ctx.egressIps.map(normIp).filter((x) => x.length > 0));
  if (egress.size === 0) fail("egress_unknown", "bas_egress_ips");
  if (results.length !== t.steps.length) {
    fail("no_response", `${results.length}/${t.steps.length}`);
    return { venue, ok: false, reasons, facts };
  }

  if (t.family === "bybit") {
    const [info, acct] = results as [{ status: number; body: unknown }, { status: number; body: unknown }];
    // 통합계정: query-api의 uta(있으면)와 account/info의 unifiedMarginStatus가 둘 다 통합계정이어야 한다
    let utaUnified: boolean | null = null;
    let statusUnified: boolean | null = null;
    const ic = code(info.body, "retCode");
    const r = obj(obj(info.body)?.result);
    if (info.status !== 200 || ic !== 0 || !r) fail(failureOf(t, info.status, ic), `query-api ${info.status}/${ic ?? "-"}`);
    else {
      facts.read = "yes";
      facts.basis = "probe";
      if (r.readOnly === 1) fail("read_only", "readOnly=1");
      else if (r.readOnly !== 0) fail("inconclusive", "readOnly");
      if (r.type === 2) fail("third_party_key", "type=2");
      else if (r.type !== 1) fail("inconclusive", "type");
      const perms = obj(r.permissions);
      if (!perms || !Object.values(perms).every((v) => Array.isArray(v) && v.every((x) => typeof x === "string"))) fail("inconclusive", "permissions");
      else {
        const list = Object.entries(perms).flatMap(([g, vs]) => (vs as string[]).map((v) => `${g}:${v}`));
        facts.permissions = list;
        const wallet = (perms.Wallet as string[] | undefined) ?? [];
        facts.withdraw = wallet.length > 0 ? "yes" : "no";
        if (wallet.length > 0) fail("withdraw_transfer", wallet.join(","));
        const extra = list.filter((p) => {
          const [g, v] = p.split(":") as [string, string];
          return g !== "Wallet" && !(BYBIT_ALLOWED[g]?.includes(v) ?? false);
        });
        if (extra.length > 0) fail("extra_permission", extra.join(","));
        const ct = (perms.ContractTrade as string[] | undefined) ?? [];
        facts.trade = ct.includes("Order") ? "yes" : "no";
        if (!ct.includes("Order") || !ct.includes("Position")) fail("trade_missing", "ContractTrade Order+Position");
      }
      const ips = Array.isArray(r.ips) && r.ips.every((x) => typeof x === "string") ? (r.ips as string[]) : null;
      if (ips === null) fail("inconclusive", "ips");
      else {
        facts.ips = ips;
        const n = ips.map(normIp);
        if (n.length === 0 || n.some((x) => x === "*" || x === "")) fail("ip_not_bound", ips.join(",") || "-");
        else if (egress.size > 0) {
          const outside = n.filter((x) => !egress.has(x));
          if (outside.length > 0) fail("ip_not_bas", outside.join(","));
        }
      }
      if (r.uta === 0) {
        utaUnified = false;
        fail("not_unified", "uta=0");
      } else if (r.uta === 1) utaUnified = true;
      else if (r.uta !== undefined) fail("inconclusive", "uta");
      if (typeof r.isMaster === "boolean") facts.master = r.isMaster;
    }
    const ac = code(acct.body, "retCode");
    const a = obj(obj(acct.body)?.result);
    if (acct.status !== 200 || ac !== 0 || !a) fail(failureOf(t, acct.status, ac), `account/info ${acct.status}/${ac ?? "-"}`);
    else {
      const ums = a.unifiedMarginStatus;
      if (ums === 3 || ums === 4 || ums === 5 || ums === 6) statusUnified = true;
      else if (ums === 1) {
        statusUnified = false;
        fail("not_unified", "unifiedMarginStatus=1");
      } else fail("inconclusive", "unifiedMarginStatus");
      if (typeof a.marginMode === "string") {
        facts.marginMode = a.marginMode;
        if (a.marginMode !== "ISOLATED_MARGIN") fail("not_isolated", a.marginMode);
      } else fail("inconclusive", "marginMode");
    }
    facts.unified = utaUnified === false || statusUnified === false ? false : statusUnified === true ? true : null;
  } else {
    const [assets, cancel] = results as [{ status: number; body: unknown }, { status: number; body: unknown }];
    const rc = code(assets.body, "code");
    if (assets.status === 200 && rc === 0 && obj(assets.body)?.success === true) facts.read = "yes";
    else if (rc !== null && [701, 703].includes(rc)) {
      facts.read = "no";
      fail("read_missing", `assets ${rc}`);
    } else fail(failureOf(t, assets.status, rc), `assets ${assets.status}/${rc ?? "-"}`);
    const cc = code(cancel.body, "code");
    if (cc !== null && t.recordNotFound.includes(cc)) facts.trade = "yes";
    else if (cancel.status === 200 && cc === 0 && obj(cancel.body)?.success === true) facts.trade = "yes";
    else if (cc !== null && [702, 704].includes(cc)) {
      facts.trade = "no";
      fail("trade_missing", `cancel ${cc}`);
    } else fail(failureOf(t, cancel.status, cc), `cancel ${cancel.status}/${cc ?? "-"}`);
    // 선물 API에는 출금·이체·IP 조회가 없다: 문서와 사용자의 거래소 화면 확인으로만(계약 §6). 확인이 없으면 결론 없음 = 막는다
    if (ctx.screenConfirmed === true) {
      facts.withdraw = "no";
      facts.basis = "user_confirmed";
    } else fail("withdraw_unverified", "screen confirmation");
  }
  return { venue, ok: reasons.length === 0, reasons, facts };
}

