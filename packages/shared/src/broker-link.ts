import { z } from "zod";
import { PositiveUsdc, microToUsdc, mulBpsCeil, usdcToMicro } from "./arb-decimal.js";
import { isBasLinkNonce, parseBasLinkSecret, sameBasLinkMac } from "./bas-link.js";
import { base64UrlDecode, base64UrlEncode } from "./signer.js";

/**
 * AID ↔ broker-api 연결(브로커 보관 방식, docs/broker-link-contract.md). 금고·서버·broker-api가 같은 바이트를 만들도록 한 곳에 둔다.
 *
 * - 금고 승인 키: WebCrypto ECDSA P-256 / SHA-256. 개인키는 금고 밖으로 꺼낼 수 없게(extractable:false) 만든다.
 *   서명은 WebCrypto 출력 그대로(IEEE P1363 r‖s 64바이트)를 base64url(패딩 없음)로 쓴다.
 * - 서명 대상 = 메시지 객체의 정규 JSON(brokerCanonicalJson, UTF-8). 모든 메시지는 type과 v:1을 가져 다른 메시지로 서명을 돌려 쓰지 못한다.
 * - 서버 간 인증(AID 서버 ↔ broker-api)은 bas-link.ts와 같은 방식이고 도메인 문자열·머리글 이름만 다르다(비밀 형식·nonce·MAC 비교는 그대로 쓴다).
 * - 이 파일은 브라우저에서도 돌아야 하므로 WebCrypto만 쓴다(Node 전용 API 없음). 비밀·개인키를 로그·응답에 남기지 않는다(규칙 9).
 */

// ── 정규 JSON(§1) ───────────────────────────────────────────────

/**
 * 정규 JSON 문자열(§1).
 * - 객체 키는 UTF-16 코드 단위 사전순(Array.prototype.sort 기본 비교), 공백 없음, 배열 순서 유지.
 * - 값은 문자열·정수·불리언·null·배열·객체만. 정수는 안전 정수(±2^53−1)만 받는다(그보다 크면 JSON.stringify가 지수 표기를 쓸 수 있다).
 *   정수가 아닌 number(소수·NaN·Infinity)는 거부한다: 소수는 문자열로 쓴다(예: "0.3"). -0은 0으로 쓴다(JSON.stringify와 같다).
 * - 문자열(키 포함)은 JSON.stringify 이스케이프 그대로다.
 * - 객체는 보통 객체(프로토타입 Object 또는 null)만, 배열은 빈칸 없는 배열만. undefined·함수·bigint·심볼은 거부한다.
 * broker-api는 같은 규칙으로 구현하고 test/fixtures/broker-link-vectors.json으로 맞춰 본다(§9).
 */
export function brokerCanonicalJson(v: unknown): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error(`broker canonical json: only safe integers (${String(v)})`);
    return JSON.stringify(v);
  }
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) {
    if (Object.keys(v).length !== v.length) throw new Error("broker canonical json: sparse array or extra array keys");
    return `[${v.map(brokerCanonicalJson).join(",")}]`;
  }
  if (typeof v === "object") {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) throw new Error("broker canonical json: plain objects only");
    const keys = Object.keys(v).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${brokerCanonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  throw new Error(`broker canonical json: unsupported ${typeof v}`);
}

/** 서명 대상 바이트 = 정규 JSON의 UTF-8 */
export function brokerCanonicalBytes(v: unknown): Uint8Array {
  return new TextEncoder().encode(brokerCanonicalJson(v));
}

// ── 값 형식 ─────────────────────────────────────────────────────

/** Date.toISOString() 모양 그대로(밀리초 3자리, Z). 같은 시각은 한 표기만 */
export const BrokerIsoTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, "ISO time like 2026-12-14T09:00:00.000Z")
  .refine((s) => Number.isFinite(Date.parse(s)) && new Date(Date.parse(s)).toISOString() === s, "canonical ISO time");

/** 연결 코드(§3): Crockford base32 8자, 가운데 `-`. 알파벳에 I·L·O·U가 없다 */
export const BROKER_LINK_CODE_RE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
export const BrokerLinkCode = z.string().regex(BROKER_LINK_CODE_RE, "link code like ABCD-EFGH");

/**
 * 사람이 친 연결 코드를 정규 모양(ABCD-EFGH)으로. 공백·`-`를 빼고 대문자로 바꾼 뒤 Crockford 규칙대로 O→0, I·L→1로 읽는다.
 * 8자가 아니거나 알파벳 밖 글자(U 등)가 있으면 null
 */
export function normalizeBrokerLinkCode(raw: string): string | null {
  const s = raw.replace(/[\s-]/g, "").toUpperCase().replace(/O/g, "0").replace(/[IL]/g, "1");
  if (!/^[0-9A-HJKMNP-TV-Z]{8}$/.test(s)) return null;
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** broker-api 링크 ID(예: lnk_…) */
export const BrokerLinkId = z.string().regex(/^lnk_[A-Za-z0-9_-]{1,64}$/, "link id like lnk_…");
/** AID 승인 요청 ID(서버가 만든다: bap_ + 16자) */
export const BrokerApprovalId = z.string().regex(/^bap_[A-Za-z0-9]{16}$/, "approval id like bap_…");
/** AID 계정 ID(서버 users.id) */
export const AidAccountId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
/** 32바이트 hex nonce(소문자 64자리) */
export const BrokerNonce = z.string().refine((s) => isBasLinkNonce(s), "nonce must be 32 bytes as 64 lowercase hex");
/** 서명: P1363 r‖s 64바이트의 base64url(패딩 없음) = 86자 */
export const BrokerSignature = z.string().regex(/^[A-Za-z0-9_-]{86}$/, "P-256 signature, 64 bytes base64url");

/** 공개키 JWK(§1): 이 네 칸만. x·y는 32바이트 base64url(43자) */
export const BrokerPubkeyJwk = z.strictObject({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  y: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export type BrokerPubkeyJwk = z.infer<typeof BrokerPubkeyJwk>;

/** 브로커 보관 방식 거래소(§0): broker-api에 연결된 Bybit·MEXC */
export const BROKER_EXCHANGES = ["bybit", "mexc"] as const;
export const BrokerExchange = z.enum(BROKER_EXCHANGES);
export type BrokerExchange = z.infer<typeof BrokerExchange>;

/** 퍼센트 값(정규 10진수 문자열, 0.01% 단위까지, 예: "0.3", "2") */
export const BrokerPct = z.string().regex(/^(0|[1-9]\d{0,3})(\.\d?[1-9])?$/, "percent like 0.3 (at most 2 decimals, canonical)");

/** "0.3" → 30(bp). BrokerPct로 검증된 값만 */
export function brokerPctToBps(s: string): number {
  if (!BrokerPct.safeParse(s).success) throw new Error(`not a broker percent: ${s}`);
  const [i, f = ""] = s.split(".");
  return Number(i) * 100 + Number(f.padEnd(2, "0"));
}

/** 30(bp) → "0.3" */
export function bpsToBrokerPct(bps: number): string {
  if (!Number.isSafeInteger(bps) || bps < 0) throw new Error(`bps must be a non-negative integer: ${bps}`);
  const i = Math.floor(bps / 100);
  const f = String(bps % 100).padStart(2, "0").replace(/0+$/, "");
  return f ? `${i}.${f}` : `${i}`;
}

/** 거래소 목록: 두 개 이상, 겹침 없음, 사전순(서명 바이트가 하나로 정해지게) */
const BrokerExchanges = z
  .array(BrokerExchange)
  .min(2)
  .max(BROKER_EXCHANGES.length)
  .refine((a) => a.every((x, i) => i === 0 || a[i - 1]! < x), "exchanges must be unique and sorted");

// ── 서명 메시지(§3·§4) ───────────────────────────────────────────

/** 계획 본문: broker-api POST /arbitrage/plans 본문과 같은 칸 + exchanges(§4) */
export const BrokerPlanBody = z.strictObject({
  exchanges: BrokerExchanges,
  budget: PositiveUsdc,
  leverage: z.number().int().min(1).max(125),
  entry_gap_pct: BrokerPct,
  close_at_gap_pct: BrokerPct,
  stop_loss_gap_pct: BrokerPct,
  starts_at: BrokerIsoTime,
  ends_at: BrokerIsoTime,
});
export type BrokerPlanBody = z.infer<typeof BrokerPlanBody>;

export const AidLinkMessage = z.strictObject({
  type: z.literal("aid-link"),
  v: z.literal(1),
  code: BrokerLinkCode,
  aid_account: AidAccountId,
  pubkey: BrokerPubkeyJwk,
  issued_at: BrokerIsoTime,
});
export type AidLinkMessage = z.infer<typeof AidLinkMessage>;

export const AidUnlinkMessage = z.strictObject({
  type: z.literal("aid-unlink"),
  v: z.literal(1),
  link_id: BrokerLinkId,
  aid_account: AidAccountId,
  nonce: BrokerNonce,
  issued_at: BrokerIsoTime,
});
export type AidUnlinkMessage = z.infer<typeof AidUnlinkMessage>;

export const AidBrokerPlanMessage = z.strictObject({
  type: z.literal("aid-broker-plan"),
  v: z.literal(1),
  link_id: BrokerLinkId,
  approval_id: BrokerApprovalId,
  nonce: BrokerNonce,
  issued_at: BrokerIsoTime,
  expires_at: BrokerIsoTime,
  plan: BrokerPlanBody,
});
export type AidBrokerPlanMessage = z.infer<typeof AidBrokerPlanMessage>;

/** broker-api 계획 ID(계획 DTO id와 같은 모양) */
export const BrokerPlanExternalId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "broker plan id");

/**
 * 계획 중지 + 열린 포지션 지금 청산(§5). 새 진입 중지는 서명 없이 되지만(안전 방향), 열린 포지션 청산은 손실을 확정할 수 있어
 * 금고 서명이 있어야 broker-api가 받는다. plan_id는 broker-api 계획 ID다. expires_at = issued_at + 10분
 */
export const AidBrokerStopMessage = z.strictObject({
  type: z.literal("aid-broker-stop"),
  v: z.literal(1),
  link_id: BrokerLinkId,
  plan_id: BrokerPlanExternalId,
  close_runs: z.boolean(),
  nonce: BrokerNonce,
  issued_at: BrokerIsoTime,
  expires_at: BrokerIsoTime,
});
export type AidBrokerStopMessage = z.infer<typeof AidBrokerStopMessage>;

export type BrokerSignedMessage = AidLinkMessage | AidUnlinkMessage | AidBrokerPlanMessage | AidBrokerStopMessage;

/** 금고 → 서버, 서버 → broker-api 본문 { message, signature } */
export const AidLinkRequest = z.strictObject({ message: AidLinkMessage, signature: BrokerSignature });
export const AidUnlinkRequest = z.strictObject({ message: AidUnlinkMessage, signature: BrokerSignature });
export const AidBrokerPlanRequest = z.strictObject({ message: AidBrokerPlanMessage, signature: BrokerSignature });
export const AidBrokerStopRequest = z.strictObject({ message: AidBrokerStopMessage, signature: BrokerSignature });
export type AidLinkRequest = z.infer<typeof AidLinkRequest>;
export type AidUnlinkRequest = z.infer<typeof AidUnlinkRequest>;
export type AidBrokerPlanRequest = z.infer<typeof AidBrokerPlanRequest>;
export type AidBrokerStopRequest = z.infer<typeof AidBrokerStopRequest>;

/** 서명 유효 시간(§4·§5: expires_at = issued_at + 10분)과 링크 issued_at 허용 폭(§3: 지금 ±10분) */
export const BROKER_SIGNATURE_TTL_MS = 10 * 60_000;
export const BROKER_LINK_ISSUED_SKEW_MS = 10 * 60_000;
/** broker-api가 받는 issued_at 미래 폭(§4·§5: 지금 +1분 이내) */
export const BROKER_PLAN_FUTURE_SKEW_MS = 60_000;

// ── 금고 승인 키·서명(§1) ────────────────────────────────────────

const ECDSA_KEY = { name: "ECDSA", namedCurve: "P-256" } as const;
const ECDSA_SIGN = { name: "ECDSA", hash: "SHA-256" } as const;

/** 새 금고 승인 키. 개인키는 꺼낼 수 없다(extractable:false, 서명만). 공개키는 WebCrypto 규칙상 언제나 내보낼 수 있다 */
export async function generateBrokerApprovalKey(subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<CryptoKeyPair> {
  const kp = (await subtle.generateKey(ECDSA_KEY, false, ["sign", "verify"])) as CryptoKeyPair;
  if (kp.privateKey.extractable) throw new Error("broker approval key must not be extractable");
  return kp;
}

/** 공개키 → JWK 네 칸(§1) */
export async function brokerPubkeyJwk(publicKey: CryptoKey, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<BrokerPubkeyJwk> {
  const j = (await subtle.exportKey("jwk", publicKey)) as JsonWebKey;
  return BrokerPubkeyJwk.parse({ kty: j.kty, crv: j.crv, x: j.x, y: j.y });
}

/** 메시지 type별 모양 검사(서명·검증 모두 이것을 지난 메시지만) */
export function parseBrokerMessage(message: unknown): BrokerSignedMessage | null {
  const type = (message as { type?: unknown } | null)?.type;
  const schema =
    type === "aid-link" ? AidLinkMessage : type === "aid-unlink" ? AidUnlinkMessage : type === "aid-broker-plan" ? AidBrokerPlanMessage : type === "aid-broker-stop" ? AidBrokerStopMessage : null;
  const r = schema?.safeParse(message);
  return r?.success ? (r.data as BrokerSignedMessage) : null;
}

/** 메시지에 서명한다(정규 JSON 바이트, P1363 → base64url). 모양이 틀린 메시지에는 서명하지 않는다 */
export async function signBrokerMessage(privateKey: CryptoKey, message: BrokerSignedMessage, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<string> {
  if (!parseBrokerMessage(message)) throw new Error("broker message shape is invalid");
  const sig = new Uint8Array(await subtle.sign(ECDSA_SIGN, privateKey, Uint8Array.from(brokerCanonicalBytes(message))));
  if (sig.length !== 64) throw new Error("unexpected P-256 signature length");
  return base64UrlEncode(sig);
}

/**
 * 서명 확인. 모양이 틀린 메시지·공개키·서명은 false(예외 없음).
 * Node에서는 crypto.verify("sha256", data, { key: jwk, format: "jwk", dsaEncoding: "ieee-p1363" }, sig)와 같다(§1)
 */
export async function verifyBrokerSignature(pubkey: unknown, message: unknown, signature: unknown, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<boolean> {
  const jwk = BrokerPubkeyJwk.safeParse(pubkey);
  const sig = BrokerSignature.safeParse(signature);
  const msg = parseBrokerMessage(message);
  if (!jwk.success || !sig.success || !msg) return false;
  try {
    const key = await subtle.importKey("jwk", { ...jwk.data, ext: true }, ECDSA_KEY, false, ["verify"]);
    const raw = base64UrlDecode(sig.data);
    if (raw.length !== 64) return false;
    return await subtle.verify(ECDSA_SIGN, key, Uint8Array.from(raw), Uint8Array.from(brokerCanonicalBytes(msg)));
  } catch {
    return false;
  }
}

// ── 계획 범위(승인 요청 params)와 서명 계획 ───────────────────────

/** AID 쪽 상한(§4 broker-api 기본값과 같다: AID_PLAN_MAX_BUDGET=400, AID_PLAN_MAX_LEVERAGE=3, AID_PLAN_MAX_HOURS=168). 넘으면 미리보기에서 거부한다 */
export const BROKER_PLAN_LIMITS = Object.freeze({ maxBudgetUsdt: "400", maxLeverage: 3, maxHours: 168 });

/**
 * 승인 요청 params(서버가 저장하고 금고가 화면을 직접 만드는 값, 규칙 3). 시작·종료 시각은 승인 시각에 금고가 정한다(§4).
 * 서버·금고 모두 이 범위를 다시 확인한다(broker-api가 최종 강제).
 */
export const BrokerPlanParams = z
  .strictObject({
    exchanges: BrokerExchanges,
    budget: PositiveUsdc.refine((s) => usdcToMicro(s) <= usdcToMicro(BROKER_PLAN_LIMITS.maxBudgetUsdt), "budget over the AID limit"),
    leverage: z.number().int().min(1).max(BROKER_PLAN_LIMITS.maxLeverage),
    entry_gap_pct: BrokerPct,
    close_at_gap_pct: BrokerPct,
    stop_loss_gap_pct: BrokerPct,
    /** 기간(초): 1분 ~ 168시간 */
    duration_s: z.number().int().min(60).max(BROKER_PLAN_LIMITS.maxHours * 3600),
  })
  .refine((p) => brokerPctToBps(p.entry_gap_pct) > brokerPctToBps(p.close_at_gap_pct), "entry gap must be above the close gap")
  .refine((p) => brokerPctToBps(p.stop_loss_gap_pct) > 0, "stop-loss must be above 0");
export type BrokerPlanParams = z.infer<typeof BrokerPlanParams>;

/** 승인 시각(ms)으로 서명할 계획을 만든다: starts_at = 승인 시각, ends_at = 승인 시각 + 기간(§4) */
export function brokerPlanFromParams(p: BrokerPlanParams, approvedAtMs: number): BrokerPlanBody {
  return {
    exchanges: [...p.exchanges],
    budget: p.budget,
    leverage: p.leverage,
    entry_gap_pct: p.entry_gap_pct,
    close_at_gap_pct: p.close_at_gap_pct,
    stop_loss_gap_pct: p.stop_loss_gap_pct,
    starts_at: new Date(approvedAtMs).toISOString(),
    ends_at: new Date(approvedAtMs + p.duration_s * 1000).toISOString(),
  };
}

/** 계획 메시지가 승인 요청과 맞는지(서버·금고가 같은 함수로 본다). 맞으면 null, 아니면 이유 코드 */
export type BrokerPlanMismatch = "approval_id" | "link_id" | "plan" | "starts_at" | "duration" | "expires_at";
export function brokerPlanMismatch(msg: AidBrokerPlanMessage, expected: { approval_id: string; link_id: string; params: BrokerPlanParams }): BrokerPlanMismatch | null {
  if (msg.approval_id !== expected.approval_id) return "approval_id";
  if (msg.link_id !== expected.link_id) return "link_id";
  const p = expected.params;
  const q = msg.plan;
  const same =
    q.exchanges.length === p.exchanges.length &&
    q.exchanges.every((x, i) => x === p.exchanges[i]) &&
    q.budget === p.budget &&
    q.leverage === p.leverage &&
    q.entry_gap_pct === p.entry_gap_pct &&
    q.close_at_gap_pct === p.close_at_gap_pct &&
    q.stop_loss_gap_pct === p.stop_loss_gap_pct;
  if (!same) return "plan";
  const issued = Date.parse(msg.issued_at);
  if (q.starts_at !== msg.issued_at) return "starts_at";
  if (Date.parse(q.ends_at) - Date.parse(q.starts_at) !== p.duration_s * 1000) return "duration";
  if (Date.parse(msg.expires_at) - issued !== BROKER_SIGNATURE_TTL_MS) return "expires_at";
  return null;
}

/**
 * 최악 손실 안내(§4: 예산 × 손절 폭 × 레버리지 기준, USDT, 올림). broker-api 계획기가 강제하는 값이 아니라 안내용이다.
 * 손절 폭은 진입 가격 차이에서 차이가 더 벌어지는 폭이라, 다리 명목(예산 ÷ 2 × 레버리지)마다 그만큼 손실 → 두 다리 합 기준으로 넉넉하게 잡는다
 */
export function brokerWorstLossUsdt(p: Pick<BrokerPlanParams, "budget" | "leverage" | "stop_loss_gap_pct">): string {
  return microToUsdc(mulBpsCeil(usdcToMicro(p.budget) * BigInt(p.leverage), brokerPctToBps(p.stop_loss_gap_pct)));
}

/**
 * 보관 방식의 쉬운 이름(§4·§6, 2026-12-15 사용자 결정). 금고 화면·AI 도구 설명·미리보기·서버 안내 문구는 이 이름을 쓴다.
 * 내부 값(`custody: "vault" | "broker"`, 경로·표 이름)은 그대로다. ask는 기본 보관 방식 설정의 "매번 묻기"
 */
export const CUSTODY_WORDING = Object.freeze({
  vault: Object.freeze({ ko: "폰에만 두기", en: "Keep keys on phone", explainKo: "키는 폰 금고와 enclave에만 있습니다", explainEn: "Your keys stay only in the phone vault and the enclave" }),
  broker: Object.freeze({
    ko: "키 맡기기",
    en: "Entrust keys to broker",
    explainKo: "키는 Elysia 브로커 서버에 저장돼 있고, 승인한 범위 안에서 브로커가 실행합니다",
    explainEn: "Your keys are stored on Elysia's broker server, and the broker executes within the scope you approve",
  }),
  ask: Object.freeze({ ko: "매번 묻기", en: "Ask every time", explainKo: "두 방식을 다 쓸 수 있으면 AI가 계획마다 묻습니다", explainEn: "When both ways are available, the AI asks for each plan" }),
});
export type CustodyWordingKey = keyof typeof CUSTODY_WORDING;

/** "폰에만 두기: 키는 폰 금고와 enclave에만 있습니다" 같은 한 줄 설명 */
export function custodyLine(c: CustodyWordingKey, lang: "ko" | "en" = "ko"): string {
  const w = CUSTODY_WORDING[c];
  return lang === "ko" ? `${w.ko}: ${w.explainKo}` : `${w.en}: ${w.explainEn}`;
}

/** 보관 방식 고지(§4, 금고 승인 화면·AI 미리보기에 그대로) */
export const BROKER_CUSTODY_NOTICE_KO = "거래소 키는 브로커(broker-api) 서버에 저장돼 있습니다. 승인하면 브로커가 종료 시각까지 이 범위 안에서 자동으로 진입·청산합니다.";

/**
 * 한쪽 다리 잔존 위험(§4, 금고 승인 화면·AI 미리보기의 최악 손실과 함께). broker-api 계획기는 두 번째 다리가 열리지 않은 실행(partial)을
 * 바로 정리(남은 다리 청산)하지만, 그 정리 주문이 거부되면 정리 실패로 남는다(강제 장치 없음)
 */
export const BROKER_ONE_LEG_RISK_KO =
  "한쪽 다리만 체결되면 broker-api가 즉시 정리하지만 보장되지 않습니다(강제 아님). 정리 주문이 거부되면 한쪽 포지션이 남아 손실이 최악 손실 안내보다 커질 수 있습니다.";

/**
 * 출금 차단 확인(§3): broker-api가 키 권한을 읽어 출금·이체 권한이 없다는 근거가 있을 때만 "verified"(연결·마지막 권한 확인 때 기준).
 * 그 밖(권한 목록을 못 읽은 키, 출금 권한이 있는 개발용 키, 권한을 읽지 않는 거래소, 값이 없는 이전 응답)은 모두 "unknown"
 */
export const BROKER_WITHDRAW_BLOCKED = ["verified", "unknown"] as const;
export const BrokerWithdrawBlocked = z.enum(BROKER_WITHDRAW_BLOCKED);
export type BrokerWithdrawBlocked = z.infer<typeof BrokerWithdrawBlocked>;

/** 계획 거래소 중 출금 차단이 확인되지 않은 것(링크 사본에 없거나 "unknown"). 서버 미리보기·금고 승인 화면이 같은 함수로 본다 */
export function brokerWithdrawUnknown(exchanges: readonly string[], linked: readonly { exchange: string; withdraw_blocked?: BrokerWithdrawBlocked }[] | undefined): string[] {
  return exchanges.filter((x) => linked?.find((e) => e.exchange === x)?.withdraw_blocked !== "verified");
}

// ── 서버 간 인증(§2) ─────────────────────────────────────────────

export const BROKER_LINK_HEADERS = { ts: "x-aid-ts", nonce: "x-aid-nonce", mac: "x-aid-mac" } as const;
/** broker-api 경로 접두어(§2) */
export const BROKER_API_PREFIX = "/api/v1/broker";
/** 요청 시각 허용 폭(ms). 이 폭 안의 nonce는 다시 받지 않는다 */
export const BROKER_LINK_MAX_SKEW_MS = 60_000;
/** broker-api 응답 본문 상한(계획 상태 + 실행 목록) */
export const BROKER_LINK_MAX_RESPONSE_BYTES = 512 * 1024;

const REQUEST_DOMAIN = "elysia-aid.broker-link-request v1";
const RESPONSE_DOMAIN = "elysia-aid.broker-link-response v1";

const enc = encodeURIComponent;
/** 서버 간 경로(접두어 BROKER_API_PREFIX 뒤). MAC은 접두어 포함 전체 경로 + 쿼리로 만든다 */
export const BROKER_S2S_PATHS = {
  links: "/aid/s2s/links",
  linkRevoke: (linkId: string) => `/aid/s2s/links/${enc(linkId)}/revoke`,
  linkPlans: (linkId: string) => `/aid/s2s/links/${enc(linkId)}/plans`,
  plans: "/aid/s2s/plans",
  plan: (planId: string, linkId: string) => `/aid/s2s/plans/${enc(planId)}?link_id=${enc(linkId)}`,
  planStop: (planId: string) => `/aid/s2s/plans/${enc(planId)}/stop`,
  /** GET: 링크가 아직 활성인지(§3, 새 링크 전에 이전 링크 확인) */
  link: (linkId: string) => `/aid/s2s/links/${enc(linkId)}`,
} as const;

/** 비밀 hex(64자리 소문자, 32바이트) → 바이트. bas-link와 같은 규칙(모두 같은 바이트면 거부). 틀리면 null */
export const parseBrokerLinkSecret = parseBasLinkSecret;
/** MAC hex 비교(bas-link와 같다) */
export const sameBrokerLinkMac = sameBasLinkMac;
export const isBrokerLinkNonce = isBasLinkNonce;

const toHex = (b: ArrayBuffer | Uint8Array) => Array.from(b instanceof Uint8Array ? b : new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");

async function hmacHex(secret: Uint8Array, message: string, subtle: SubtleCrypto): Promise<string> {
  const key = await subtle.importKey("raw", Uint8Array.from(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

async function sha256Hex(body: Uint8Array, subtle: SubtleCrypto): Promise<string> {
  return toHex(await subtle.digest("SHA-256", Uint8Array.from(body)));
}

export interface BrokerLinkRequestFields {
  method: string;
  /** 접두어 포함 전체 경로 + 쿼리(예: /api/v1/broker/aid/s2s/plans/12?link_id=lnk_x) */
  path: string;
  ts: number;
  nonce: string;
  body: Uint8Array;
}

/** 요청 MAC = HMAC-SHA256(비밀, 도메인\n메서드\n경로\nts\nnonce\nSHA-256(본문) hex) */
export async function brokerLinkRequestMac(secret: Uint8Array, f: BrokerLinkRequestFields, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<string> {
  if (!Number.isSafeInteger(f.ts) || f.ts < 0) throw new Error("broker link ts must be a non-negative integer");
  if (!isBasLinkNonce(f.nonce)) throw new Error("broker link nonce must be 32 bytes hex");
  if (/[\r\n]/.test(f.method + f.path)) throw new Error("broker link method and path must not contain line breaks");
  return hmacHex(secret, [REQUEST_DOMAIN, f.method.toUpperCase(), f.path, String(f.ts), f.nonce, await sha256Hex(f.body, subtle)].join("\n"), subtle);
}

/** 응답 MAC = HMAC-SHA256(비밀, 도메인\n요청 nonce\n상태 코드\nSHA-256(본문) hex) */
export async function brokerLinkResponseMac(secret: Uint8Array, f: { nonce: string; status: number; body: Uint8Array }, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<string> {
  if (!isBasLinkNonce(f.nonce)) throw new Error("broker link nonce must be 32 bytes hex");
  if (!Number.isInteger(f.status) || f.status < 100 || f.status > 599) throw new Error("broker link status must be an HTTP status");
  return hmacHex(secret, [RESPONSE_DOMAIN, f.nonce, String(f.status), await sha256Hex(f.body, subtle)].join("\n"), subtle);
}

// ── broker-api 응답(§3·§4·§5). 모르는 칸은 버린다(키 값이 섞여 들어와도 저장·전달하지 않게) ──

const LINKED_EXCHANGE = {
  exchange: z.string().regex(/^[a-z0-9_-]{1,32}$/),
  status: z.string().regex(/^[a-z_]{1,32}$/),
  can_trade_futures: z.boolean(),
  /** 없거나 모르는 값이면 "unknown"(근거 없이 확인됨으로 보지 않는다) */
  withdraw_blocked: BrokerWithdrawBlocked.catch("unknown"),
};
export const BrokerLinkedExchange = z.object(LINKED_EXCHANGE);
export type BrokerLinkedExchange = z.infer<typeof BrokerLinkedExchange>;

export const BrokerLinkResult = z.object({ link_id: BrokerLinkId, exchanges: z.array(BrokerLinkedExchange).max(20) });
export type BrokerLinkResult = z.infer<typeof BrokerLinkResult>;

/** GET 링크 상태(§3): revoked_at이 있으면 해제된 링크(웹 My Exchanges 해제 등) */
export const BrokerLinkStatusResult = z.object({ link_id: BrokerLinkId, revoked_at: z.string().max(40).nullable() });

/** broker-api 계획 DTO 중 AID가 읽는 칸(나머지는 버린다) */
export const BrokerPlanDto = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  status: z.string().regex(/^[a-z_]{1,32}$/),
  budget: z.string().max(40).optional(),
  budget_used: z.string().max(40).optional(),
  leverage: z.number().int().optional(),
  entry_gap_pct: z.string().max(40).optional(),
  close_at_gap_pct: z.string().max(40).optional(),
  stop_loss_gap_pct: z.string().max(40).optional(),
  starts_at: z.string().max(40).nullable().optional(),
  ends_at: z.string().max(40).nullable().optional(),
  entries: z.number().int().optional(),
  runs: z.object({ active: z.number().int(), closed: z.number().int(), stopped_out: z.number().int() }).optional(),
  status_reason: z.string().max(200).nullable().optional(),
  finished_at: z.string().max(40).nullable().optional(),
});
export type BrokerPlanDto = z.infer<typeof BrokerPlanDto>;
export const BrokerPlanResult = z.object({ plan: BrokerPlanDto });
export const BrokerPlanStatusResult = z.object({ plan: BrokerPlanDto, runs: z.array(z.unknown()).max(500).optional() });
export const BrokerLinkPlansResult = z.object({ plans: z.array(BrokerPlanDto).max(50) });

// ── 금고 ↔ AID 서버(기기 토큰 인증) ──────────────────────────────

export const BROKER_VAULT_API = {
  /** GET: 열림 여부·계정·링크 */
  info: "/vault/broker",
  /** POST { message: aid-link, signature } */
  link: "/vault/broker/link",
  /** POST { message: aid-unlink, signature } */
  unlink: "/vault/broker/unlink",
  /** GET: 금고 승인을 기다리는 계획 */
  pending: "/vault/broker/plans",
  /** GET: 승인 요청 하나의 상태 */
  plan: (approvalId: string) => `/vault/broker/plans/${enc(approvalId)}`,
  /** POST { message: aid-broker-plan, signature } */
  approve: (approvalId: string) => `/vault/broker/plans/${enc(approvalId)}/approve`,
  /** POST {} */
  reject: (approvalId: string) => `/vault/broker/plans/${enc(approvalId)}/reject`,
  /** POST { message: aid-broker-stop(close_runs: true), signature }: 지금 청산하고 멈추기 */
  stop: (approvalId: string) => `/vault/broker/plans/${enc(approvalId)}/stop`,
} as const;

export const BrokerLinkView = z.strictObject({ link_id: BrokerLinkId, linked_at: z.string().max(40), exchanges: z.array(z.strictObject(LINKED_EXCHANGE)).max(20) });
export type BrokerLinkView = z.infer<typeof BrokerLinkView>;

/** 진행 중인 브로커 계획 한 줄(금고 #/broker에서 계획 화면으로 가는 길) */
export const BrokerRunningPlan = z.strictObject({ approval_id: BrokerApprovalId, status: z.enum(["active", "stopping"]), external_id: z.string().max(80).nullable() });
export type BrokerRunningPlan = z.infer<typeof BrokerRunningPlan>;

export const BrokerInfoResponse = z.strictObject({
  enabled: z.boolean(),
  mode: z.enum(["real", "test"]),
  aid_account: AidAccountId,
  link: BrokerLinkView.nullable(),
  /** 진행 중인 브로커 계획(새 진입 중·정리 중) */
  plans: z.array(BrokerRunningPlan).max(10).optional(),
  /** 꺼진 이유(사람 말, 설정 값 없음) */
  reason: z.string().max(300).optional(),
});
export type BrokerInfoResponse = z.infer<typeof BrokerInfoResponse>;

export const BrokerPlanApproval = z.strictObject({
  approval_id: BrokerApprovalId,
  link_id: BrokerLinkId,
  mode: z.enum(["real", "test"]),
  params: BrokerPlanParams,
  created_at: z.string().max(40),
  expires_at: z.string().max(40),
  intent: z.string().max(500).optional(),
  /** 그 링크의 거래소 사본(출금 차단 확인 표시용). 없으면 금고는 모두 확인 안 됨으로 본다 */
  link_exchanges: z.array(z.strictObject(LINKED_EXCHANGE)).max(20).optional(),
});
export type BrokerPlanApproval = z.infer<typeof BrokerPlanApproval>;

export const BrokerPendingResponse = z.strictObject({ approvals: z.array(BrokerPlanApproval).max(20) });

/** 서버 기록(§7) 상태 */
export const CEX_ARB_PLAN_STATUSES = ["pending_approval", "active", "stopping", "finished", "declined", "failed"] as const;
export type CexArbPlanStatus = (typeof CEX_ARB_PLAN_STATUSES)[number];

export const BrokerPlanStatusView = z.strictObject({
  plan_id: z.string().max(80),
  approval_id: BrokerApprovalId,
  status: z.enum(CEX_ARB_PLAN_STATUSES),
  external_id: z.string().max(80).nullable(),
  /** 계획을 만든 링크(금고가 aid-broker-stop에 서명할 때 쓴다) */
  link_id: BrokerLinkId.nullable().optional(),
  detail: z.string().max(300).nullable(),
  broker: z
    .strictObject({
      status: z.string().max(32),
      budget_used: z.string().max(40).nullable(),
      runs: z.strictObject({ active: z.number().int(), closed: z.number().int(), stopped_out: z.number().int() }).nullable(),
      at: z.string().max(40),
    })
    .nullable(),
});
export type BrokerPlanStatusView = z.infer<typeof BrokerPlanStatusView>;
