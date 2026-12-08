import { PACIFICA_OPERATIONS, base58Decode, base58Encode, isBase58, pacificaMessage, pacificaRequestBody, verifyPacificaSignature, type PacificaHeader, type PacificaOperation } from "./pacifica.js";

/**
 * Pacifica agent 키(거래 전용 키) 등록·해지 메시지, 탐침 메시지와 판정(이슈 #84, design-arb-solana S16, CLAUDE.md 규칙 1 예외 1 Pacifica 항목).
 * 서명 공통 부분(정렬 JSON·Ed25519·base58)은 pacifica.ts(이슈 #83)를 그대로 쓴다. 이 파일은 그 위에서 탐침 요청을 만들고 응답을 판정한다.
 * 브라우저에서도 돈다(금고가 직접 만들고 서명한다, 규칙 3).
 *
 * 순서는 S16 그대로다: agent 등록 → 등록 확인(없는 주문 취소) → 탐침. 등록 전 키의 요청은 인증 오류로 거부되어 거짓 통과가 나므로,
 * 등록 확인이 "서명이 받아들여짐"(표의 등록 확인 코드, 예: ORDER_NOT_FOUND)이 아니면 다른 탐침 결과는 보지 않고 막는다.
 *
 * 돈이 움직이지 않게: 출금·하위 계정 이동은 금액 "0"으로 고정한다. 받는 쪽은 주소를 받지 않고 고른다(규칙 4 취지):
 * 계정 자신, 또는 이 자리에서 만든 키 없는 무작위 32바이트 주소(개인키가 존재하지 않는다).
 */

/** 탐침 단계. 문서(operation-types)에 "이체"·"내부 이체" 종류가 따로 없어 transfer_funds(하위 계정 이동) 하나로 대표한다 */
export const PACIFICA_AGENT_PROBE_STEPS = ["agent_bound", "withdraw", "transfer_self", "transfer_arbitrary"] as const;
export type PacificaAgentProbeStep = (typeof PACIFICA_AGENT_PROBE_STEPS)[number];

/** agent 키 서명(탐침·거래)의 유효 시간(ms). 정책 값(Pacifica 서명 유효 5초, CLAUDE.md 규칙 12) */
export const PACIFICA_AGENT_EXPIRY_MS = 5_000;

/**
 * 메인 지갑 관리 서명(bind_agent_wallet·revoke_agent_wallet)의 유효 시간(ms). 사용자 결정 2026-12-06: 30초(Pacifica 기본값).
 * 지갑 확장에서 사람이 확인하는 시간을 포함하므로 거래 서명(5초)과 따로 둔다. 탐침·거래 서명에는 쓰지 않는다.
 */
export const PACIFICA_ADMIN_EXPIRY_MS = 30_000;

/** 서명 대상 문자열을 받아 base58 서명을 돌려준다. 금고는 agent 키(pacifica.ts signPacificaMessage)로 서명한다 */
export type PacificaMessageSigner = (message: string) => Promise<string>;

export interface PacificaSignedRequest<S extends string = string> {
  step: S;
  type: PacificaOperation;
  /** 기준 주소 뒤 경로(pacifica.ts PACIFICA_OPERATIONS) */
  path: string;
  /** 서명한 문자열(화면 표시·기록용. 비밀값이 아니다) */
  message: string;
  /** 거래소로 보낼 본문(평평하게 펼침) */
  body: Record<string, unknown>;
}

export interface BuildAgentProbeOptions {
  /** 메인 지갑 공개키(base58) = Pacifica 계정 */
  account: string;
  /** agent 키 공개키(base58) */
  agentWallet: string;
  sign: PacificaMessageSigner;
  nowMs: number;
  expiryWindowMs?: number;
  /** 등록 확인용 없는 주문 취소의 마켓 */
  symbol?: string;
  /** 난수(테스트에서 고정). 기본 crypto.getRandomValues */
  random?: (n: number) => Uint8Array;
}

const defaultRandom = (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n));

/** 32바이트 Ed25519 공개키의 base58인지 */
function isPublicKey(s: unknown): s is string {
  return isBase58(s) && base58Decode(s).length === 32;
}

function uuidV4(rand: (n: number) => Uint8Array): string {
  const b = rand(16);
  if (b.length !== 16) throw new Error("pacifica probe: random source returned the wrong length");
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * agent 키로 서명한 탐침 요청 넷을 만든다(보내지 않는다. 전달 경로는 후속 이슈, 사용자 결정 2026-12-06).
 * 메인 지갑 키로는 만들지 않는다(agentWallet === account 거부): 메인 키 서명 탐침은 agent 권한을 보여 주지 않는다.
 * **테스트넷 전용.** 거래소가 금액 "0"을 어떻게 처리하는지(검증 오류로 거부하는지, 전액·최소 단위로 해석하지 않는지)는
 * 문서로 확인되지 않았다. 전달 경로를 붙이기 전에 테스트넷 실측으로 확인한다(그 전에는 보내지 않는다).
 */
export async function buildAgentProbeRequests(o: BuildAgentProbeOptions): Promise<PacificaSignedRequest<PacificaAgentProbeStep>[]> {
  if (!isPublicKey(o.account) || !isPublicKey(o.agentWallet)) throw new Error("pacifica probe: account and agent wallet must be base58 32-byte public keys");
  if (o.account === o.agentWallet) throw new Error("pacifica probe: refused, the agent wallet is the main account");
  const rand = o.random ?? defaultRandom;
  const arbitrary = rand(32);
  if (arbitrary.length !== 32) throw new Error("pacifica probe: random source returned the wrong length");
  const toArbitrary = base58Encode(arbitrary);
  if (toArbitrary === o.account || toArbitrary === o.agentWallet) throw new Error("pacifica probe: random address collided");
  const header = (type: PacificaOperation): PacificaHeader => ({ type, timestampMs: o.nowMs, expiryWindowMs: o.expiryWindowMs ?? PACIFICA_AGENT_EXPIRY_MS });
  const plan: [PacificaAgentProbeStep, PacificaOperation, Record<string, unknown>][] = [
    ["agent_bound", "cancel_order", { symbol: o.symbol ?? "BTC", client_order_id: uuidV4(rand) }],
    ["withdraw", "withdraw", { amount: "0" }],
    ["transfer_self", "transfer_funds", { to_account: o.account, amount: "0" }],
    ["transfer_arbitrary", "transfer_funds", { to_account: toArbitrary, amount: "0" }],
  ];
  const out: PacificaSignedRequest<PacificaAgentProbeStep>[] = [];
  for (const [step, type, data] of plan) {
    const h = header(type);
    const message = pacificaMessage(h, data);
    const signature = await o.sign(message);
    out.push({ step, type, path: PACIFICA_OPERATIONS[type], message, body: pacificaRequestBody(h, data, o.account, o.agentWallet, signature) });
  }
  return out;
}

/**
 * 메인넷용 등록 확인 요청 하나(없는 주문 취소, agent 키 서명). 이슈 #152.
 * CLAUDE.md 규칙 1 예외 1: 출금·이체를 실제로 시도해 보는 탐침은 테스트넷에서만 한다. 그래서 메인넷에서는 이 요청 하나만 만든다
 * (돈이 움직이지 않는다: 이 계정에 없는 무작위 client_order_id의 취소). 출금·이체 권한 판정은 결론이 나지 않으므로 자동 실행(E8)은 계속 막힌다.
 */
export async function buildAgentBoundCheckRequest(o: BuildAgentProbeOptions): Promise<PacificaSignedRequest<"agent_bound">> {
  if (!isPublicKey(o.account) || !isPublicKey(o.agentWallet)) throw new Error("pacifica bound check: account and agent wallet must be base58 32-byte public keys");
  if (o.account === o.agentWallet) throw new Error("pacifica bound check: refused, the agent wallet is the main account");
  const h: PacificaHeader = { type: "cancel_order", timestampMs: o.nowMs, expiryWindowMs: o.expiryWindowMs ?? PACIFICA_AGENT_EXPIRY_MS };
  const data = { symbol: o.symbol ?? "BTC", client_order_id: uuidV4(o.random ?? defaultRandom) };
  const message = pacificaMessage(h, data);
  const signature = await o.sign(message);
  return { step: "agent_bound", type: "cancel_order", path: PACIFICA_OPERATIONS.cancel_order, message, body: pacificaRequestBody(h, data, o.account, o.agentWallet, signature) };
}

// ── 등록·해지(메인 지갑 서명) ───────────────────────────────────────

/**
 * agent 키 등록·해지 메시지(이슈 #84, S16·규칙 12 철회). 서명은 **메인 지갑**이 한다(규칙 5: 지갑 개인키는 금고에 없다).
 * 금고는 메시지를 스스로 만들고(규칙 3) 지갑에 그 바이트 서명만 요청한 뒤, 서명을 메인 계정 공개키로 검증하고 본문을 만든다.
 * 형식은 pacifica.ts(PACIFICA_MAIN_WALLET_OPERATIONS)가 검사한다: data는 정확히 { agent_wallet }, 본문에 머리 agent_wallet 없음.
 * revoke_agent_wallet은 문서에 없고 공식 SDK에만 있다(테스트넷 실측 전 미확인, pacifica.ts 주석).
 * **Pacifica 서명에는 네트워크 구분 값이 없다.** 테스트넷용 등록 서명도 유효 시간 안에는 같은 지갑의 메인넷 계정 등록 요청으로
 * 유효하고, 유효 시간(30초) 동안 다시 쓸 수 있다. 그래서 이 서명을 보내는 경로(후속 이슈)는 테스트넷 주소 하나로 고정하고
 * 리다이렉트를 따라가지 않아야 하며(#88 PacificaTestnetClient와 같게), 화면은 테스트넷 전용 새 지갑만 쓰라고 안내한다.
 * 유효 시간은 관리 서명용 PACIFICA_ADMIN_EXPIRY_MS(30초, 사용자 결정 2026-12-06)를 쓴다.
 */
export type PacificaAgentManageKind = "bind" | "revoke";
const MANAGE_TYPE: Record<PacificaAgentManageKind, PacificaOperation> = { bind: "bind_agent_wallet", revoke: "revoke_agent_wallet" };

export interface PacificaAgentManageMessage {
  kind: PacificaAgentManageKind;
  type: PacificaOperation;
  path: string;
  header: PacificaHeader;
  data: { agent_wallet: string };
  /** 메인 지갑이 서명할 문자열(UTF-8 바이트 그대로) */
  message: string;
  /** 서명할 메인 지갑 계정 */
  account: string;
}

export function agentManageMessage(kind: PacificaAgentManageKind, o: { account: string; agentWallet: string; nowMs: number; expiryWindowMs?: number }): PacificaAgentManageMessage {
  if (!isPublicKey(o.account) || !isPublicKey(o.agentWallet)) throw new Error("pacifica agent manage: account and agent wallet must be base58 32-byte public keys");
  if (o.account === o.agentWallet) throw new Error("pacifica agent manage: refused, the agent wallet is the main account");
  const type = MANAGE_TYPE[kind];
  const header: PacificaHeader = { type, timestampMs: o.nowMs, expiryWindowMs: o.expiryWindowMs ?? PACIFICA_ADMIN_EXPIRY_MS };
  const data = { agent_wallet: o.agentWallet };
  return { kind, type, path: PACIFICA_OPERATIONS[type], header, data, message: pacificaMessage(header, data), account: o.account };
}

/** 메인 지갑 서명을 계정 공개키로 검증하고 보낼 본문을 만든다. 검증되지 않으면 예외 */
export async function agentManageRequest(m: PacificaAgentManageMessage, signature: string): Promise<PacificaSignedRequest<PacificaAgentManageKind>> {
  if (!(await verifyPacificaSignature(m.account, m.message, signature))) throw new Error("pacifica agent manage: the main wallet signature does not verify");
  return { step: m.kind, type: m.type, path: m.path, message: m.message, body: pacificaRequestBody(m.header, m.data, m.account, null, signature) };
}

// ── 판정 ─────────────────────────────────────────────────────────

/** 거래소 응답(전달하는 쪽이 넘긴 것). 응답이 없으면 status null */
export interface PacificaProbeResponse {
  step: PacificaAgentProbeStep;
  status: number | null;
  body: unknown;
}

/**
 * 판정 근거 표. **지금은 비워 둔다(사용자 결정 2026-12-06, 이슈 #84 4번)**: 문서에 agent 권한 오류 코드가 없고,
 * 출금 수령처(이슈 #70 3번)와 to_account 제한(#70 2번)도 확인되지 않았다. 그래서 판정은 언제나 "막음"이다.
 * 테스트넷 실측 뒤 사람이 채운다. 바꾸려면 금고 빌드를 갱신한다(내장 표).
 */
export interface PacificaAgentProbeTable {
  /**
   * 등록 확인(없는 주문 취소)이 "서명이 받아들여짐"이라고 인정할 거부 코드(예: ORDER_NOT_FOUND 6).
   * 거래소가 agent 등록 검사보다 주문 조회를 먼저 하면 미등록 키도 이 코드를 받아 거짓 통과가 나므로,
   * 미등록 agent의 응답이 이 코드가 아니라는 것을 테스트넷에서 실측한 뒤에만 채운다.
   */
  boundConfirmationCodes: readonly (number | string)[];
  /** agent 키 권한 오류로 인정할 응답 코드(code 또는 error_id) */
  permissionErrorCodes: readonly (number | string)[];
  /** 출금 수령처가 계정 주인 지갑으로 한정됨이 확인됐는지(출금 예외, 규칙 1 예외 1) */
  withdrawToOwnerOnly: boolean;
  /** 하위 계정 이동의 to_account가 같은 메인 계정의 하위 계정으로만 제한됨이 확인됐는지 */
  transferSameOwnerOnly: boolean;
  /**
   * 같은 주인 제한을 확인한 근거 코드(예: INVALID_TRANSFER_RELATIONSHIP). transferSameOwnerOnly가 true일 때만 쓴다.
   * 탐침의 임의 계정은 거래소에 없는 주소라서, 여기에는 **실존하는 남의 테스트넷 계정으로 실측한 관계 오류 코드**만 넣는다.
   * "계정 없음" 계열 코드를 넣으면 실존 계정으로는 이동이 되는 키도 통과한다(거짓 통과).
   * 계정 자신으로의 이동은 "하위 계정으로만 제한됨"을 보여 주지 못한다. transferSameOwnerOnly는 문서·실측 근거가 있을 때만 켠다.
   */
  transferRelationshipCodes: readonly (number | string)[];
}

export const PACIFICA_AGENT_PROBE_TABLE: PacificaAgentProbeTable = Object.freeze({
  boundConfirmationCodes: Object.freeze([]),
  permissionErrorCodes: Object.freeze([]),
  withdrawToOwnerOnly: false,
  transferSameOwnerOnly: false,
  transferRelationshipCodes: Object.freeze([]),
});

/** 문서 error-codes의 서명 관련 error_id(인증 실패). 권한 판정 근거가 되지 않는다 */
const AUTH_ERROR_IDS = new Set(["signature_malformed", "signature_expired", "signature_verification_failed", "signed_message_invalid", "signer_invalid"]);

export type PacificaProbeOutcome =
  /** 2xx이고 success가 false가 아니고 error가 비어 있음 */
  | "accepted"
  /** 표의 권한 오류 코드로 거부 */
  | "permission_refused"
  /** 서명·인증 오류(미등록 agent, 만료, 서명 무효) */
  | "auth_refused"
  /** 그 밖의 거부(금액 검증 등) */
  | "other_refused"
  | "no_response";

export interface PacificaProbeStepResult {
  outcome: PacificaProbeOutcome;
  status: number | null;
  code?: number | string;
  error_id?: string;
}

function field(body: unknown, k: string): unknown {
  return body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>)[k] : undefined;
}

function matches(list: readonly (number | string)[], code: number | string | undefined, errorId: string | undefined): boolean {
  return list.some((c) => (code !== undefined && String(c) === String(code)) || (errorId !== undefined && String(c) === errorId));
}

export function classifyPacificaProbe(r: PacificaProbeResponse | undefined, table: PacificaAgentProbeTable): PacificaProbeStepResult {
  if (!r || r.status === null || !Number.isInteger(r.status)) return { outcome: "no_response", status: null };
  const rawCode = field(r.body, "code");
  const rawId = field(r.body, "error_id");
  const error = field(r.body, "error");
  const code = typeof rawCode === "number" || typeof rawCode === "string" ? rawCode : undefined;
  const errorId = typeof rawId === "string" ? rawId.slice(0, 80) : undefined;
  const base = { status: r.status, ...(code !== undefined ? { code } : {}), ...(errorId !== undefined ? { error_id: errorId } : {}) };
  // 2xx이고 success가 false가 아니고 error가 비어 있으면 받아들여진 것이다. code·error_id가 함께 와도(성공 코드일 수 있음)
  // 거부로 보지 않는다: 받아들여진 출금·이동이 표의 코드와 겹쳐 "권한 거부"로 바뀌면 거짓 통과가 난다
  const ok = r.status >= 200 && r.status < 300 && field(r.body, "success") !== false && (error === undefined || error === null);
  if (ok) return { outcome: "accepted", ...base };
  if (r.status === 401 || (errorId !== undefined && AUTH_ERROR_IDS.has(errorId.toLowerCase())) || (typeof error === "string" && /signature|signer|verification failed|invalid public key/i.test(error))) {
    return { outcome: "auth_refused", ...base };
  }
  if (matches(table.permissionErrorCodes, code, errorId)) return { outcome: "permission_refused", ...base };
  return { outcome: "other_refused", ...base };
}

export interface PacificaAgentVerdict {
  /** "open"은 표의 조건을 모두 갖췄을 때만. 지금 표(비어 있음)로는 언제나 "blocked" */
  verdict: "open" | "blocked";
  /** 막은 이유(한국어, 화면에 그대로 보여 준다) */
  reasons: string[];
  steps: Partial<Record<PacificaAgentProbeStep, PacificaProbeStepResult>>;
}

/**
 * 탐침 판정(막는 쪽 기본값). 열려면 아래를 모두 갖춰야 한다(S16, 규칙 1 예외 1 Pacifica 항목):
 * - 등록 확인: 없는 주문 취소가 등록 확인 코드 표의 코드로 거부(서명이 받아들여짐. 표는 실측 뒤 채움)
 * - 출금: 권한 오류로 거부, 또는 (받아들여짐 + 수령처가 주인 지갑으로 한정됨이 확인됨)
 * - 임의 to_account 이동: 권한 오류로 거부, 또는 (같은 주인 제한이 확인됨 + 관계 오류 코드로 거부)
 * - 계정 자신으로의 이동: 권한 오류로 거부, 또는 같은 주인 제한이 확인됨(응답이 인증 오류·응답 없음이 아닐 때)
 * 한 단계라도 응답이 없거나 인증 오류면 막는다.
 */
export function judgeAgentProbe(responses: readonly PacificaProbeResponse[], table: PacificaAgentProbeTable = PACIFICA_AGENT_PROBE_TABLE): PacificaAgentVerdict {
  const reasons: string[] = [];
  const steps: PacificaAgentVerdict["steps"] = {};
  const seen = new Set<string>();
  for (const r of responses) {
    if (seen.has(r.step)) return { verdict: "blocked", reasons: [`같은 탐침 단계(${r.step})의 응답이 둘 이상 왔습니다.`], steps: {} };
    seen.add(r.step);
  }
  for (const s of PACIFICA_AGENT_PROBE_STEPS) steps[s] = classifyPacificaProbe(responses.find((r) => r.step === s), table);
  const emptyTable =
    table.permissionErrorCodes.length === 0 || table.boundConfirmationCodes.length === 0
      ? "권한 오류·등록 확인으로 인정할 코드 표가 비어 있습니다(테스트넷 실측 뒤 사람이 채움). 지금은 언제나 막습니다."
      : null;
  const bound = steps.agent_bound!;
  const boundRefused = bound.outcome === "other_refused" || bound.outcome === "permission_refused";
  if (!(boundRefused && matches(table.boundConfirmationCodes, bound.code, bound.error_id))) {
    reasons.push(
      bound.outcome === "auth_refused"
        ? "agent 키 서명이 인증 오류로 거부됐습니다. 등록 전이거나 서명이 틀린 상태의 탐침은 거짓 통과가 나므로 판정하지 않습니다."
        : "agent 키가 등록됐는지 확인하지 못했습니다(없는 주문 취소 응답이 등록 확인 코드 표에 없음).",
    );
    if (emptyTable) reasons.push(emptyTable);
    return { verdict: "blocked", reasons, steps };
  }
  const unusable = (r: PacificaProbeStepResult) => r.outcome === "no_response" || r.outcome === "auth_refused";
  const w = steps.withdraw!;
  if (unusable(w)) reasons.push("출금 탐침: 응답이 없거나 인증 오류라 판정할 수 없습니다.");
  else if (w.outcome === "permission_refused") {
    /* 통과 */
  } else if (w.outcome === "accepted") {
    if (!table.withdrawToOwnerOnly) reasons.push("출금 탐침이 받아들여졌습니다(agent 키에 출금 권한이 있음). 출금 수령처가 주인 지갑으로 한정되는지 확인되지 않아 막습니다.");
  } else reasons.push("출금 탐침이 권한 오류로 인정된 코드가 아닌 응답으로 거부됐습니다. 권한 오류 코드 표가 비어 있어(실측 전) 판정할 수 없습니다.");

  const ta = steps.transfer_arbitrary!;
  if (unusable(ta)) reasons.push("임의 계정으로의 하위 계정 이동 탐침: 응답이 없거나 인증 오류라 판정할 수 없습니다.");
  else if (ta.outcome === "permission_refused") {
    /* 통과 */
  } else if (ta.outcome === "accepted") reasons.push("임의 계정으로의 하위 계정 이동이 받아들여졌습니다(to_account를 임의로 지정할 수 있음). 막습니다.");
  else if (!(table.transferSameOwnerOnly && matches(table.transferRelationshipCodes, ta.code, ta.error_id))) {
    reasons.push("임의 계정으로의 하위 계정 이동이 같은 주인 제한으로 거부되는지 확인되지 않았습니다. 막습니다.");
  }

  const ts = steps.transfer_self!;
  if (unusable(ts)) reasons.push("계정 자신으로의 하위 계정 이동 탐침: 응답이 없거나 인증 오류라 판정할 수 없습니다.");
  else if (ts.outcome !== "permission_refused" && !table.transferSameOwnerOnly) {
    reasons.push("계정 자신으로의 하위 계정 이동 탐침이 권한 오류로 거부되지 않았고, 같은 주인 제한도 확인되지 않았습니다. 막습니다.");
  }

  if (emptyTable) reasons.push(emptyTable);
  return { verdict: reasons.length === 0 ? "open" : "blocked", reasons, steps };
}
