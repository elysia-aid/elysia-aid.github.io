import { z } from "zod";
import type { ExchangeVenue } from "./exchange-name.js";
import type { KeyPermissions, PermissionState } from "./key-composition.js";
import { buildQuery, buildUpbitQuery } from "./query.js";
import { base64UrlDecode, type MexcSigner, type UpbitSigner } from "./signer.js";
import { venueCapabilities } from "./venues.js";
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
