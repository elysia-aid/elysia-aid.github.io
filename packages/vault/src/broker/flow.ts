import {
  BROKER_SIGNATURE_TTL_MS,
  BrokerPlanApproval,
  brokerPlanFromParams,
  brokerPlanMismatch,
  brokerPubkeyJwk,
  brokerWithdrawUnknown,
  brokerWorstLossUsdt,
  generateBrokerApprovalKey,
  normalizeBrokerLinkCode,
  signBrokerMessage,
  type AidBrokerPlanMessage,
  type AidBrokerPlanRequest,
  type AidBrokerStopMessage,
  type AidBrokerStopRequest,
  type AidLinkMessage,
  type AidLinkRequest,
  type AidUnlinkMessage,
  type AidUnlinkRequest,
} from "@elysia-aid/shared";
import { b64u, randomBytes } from "../b64.js";
import { t } from "../i18n/index.js";
import type { StoredBrokerApprovalKey } from "../store.js";

/**
 * 브로커 보관 방식 — 금고 쪽(docs/broker-link-contract.md §1·§3·§4).
 * - 승인 키: 추출 불가 ECDSA P-256(shared generateBrokerApprovalKey). 첫 연결 때 만들고 금고 저장소에 둔다.
 * - 서명할 메시지는 금고가 직접 만든다(규칙 3): 링크는 사람이 친 코드와 서버 계정 ID, 계획은 승인 요청 params에서 만든 범위와
 *   승인 시각(starts_at = 승인 시각, ends_at = 승인 시각 + 기간)이다. 서버가 보낸 문자열을 그대로 서명하지 않는다.
 * - 지금 청산하고 멈추기(aid-broker-stop, close_runs: true)는 그 계획의 링크·broker 계획 ID에만 서명한다(서명 유효 10분).
 * - 서명 전 생체 인증은 화면(ui/broker.ts)이 한다. 이 파일의 함수는 그 뒤에만 부른다.
 */

export interface BrokerKeyIo {
  load: () => Promise<StoredBrokerApprovalKey | null>;
  save: (k: StoredBrokerApprovalKey) => Promise<void>;
}

export async function newBrokerApprovalKey(now = new Date(), subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<StoredBrokerApprovalKey> {
  const kp = await generateBrokerApprovalKey(subtle);
  return { id: b64u(randomBytes(16)), privateKey: kp.privateKey, publicJwk: await brokerPubkeyJwk(kp.publicKey, subtle), created_at: now.toISOString() };
}

/** 승인 키가 없으면 만든다(§3 2단계). 두 탭이 동시에 만들면 나중에 저장한 쪽이 남는다(연결도 그 키로 다시 해야 한다) */
export async function ensureBrokerApprovalKey(io: BrokerKeyIo, now = new Date()): Promise<{ key: StoredBrokerApprovalKey; created: boolean }> {
  const have = await io.load();
  if (have) return { key: have, created: false };
  const key = await newBrokerApprovalKey(now);
  await io.save(key);
  return { key, created: true };
}

const hexNonce = () => Array.from(randomBytes(32), (b) => b.toString(16).padStart(2, "0")).join("");
const iso = (ms: number) => new Date(ms).toISOString();

/** aid-link: 코드(사람이 친 값을 정규 모양으로) + 서버 계정 ID + 공개키 + 지금 */
export async function signLink(key: StoredBrokerApprovalKey, rawCode: string, aidAccount: string, nowMs: number): Promise<AidLinkRequest> {
  const code = normalizeBrokerLinkCode(rawCode);
  if (!code) throw new Error(t("brk.code.invalid"));
  const message: AidLinkMessage = { type: "aid-link", v: 1, code, aid_account: aidAccount, pubkey: key.publicJwk, issued_at: iso(nowMs) };
  return { message, signature: await signBrokerMessage(key.privateKey, message) };
}

export async function signUnlink(key: StoredBrokerApprovalKey, linkId: string, aidAccount: string, nowMs: number): Promise<AidUnlinkRequest> {
  const message: AidUnlinkMessage = { type: "aid-unlink", v: 1, link_id: linkId, aid_account: aidAccount, nonce: hexNonce(), issued_at: iso(nowMs) };
  return { message, signature: await signBrokerMessage(key.privateKey, message) };
}

export interface BrokerPlanReview {
  approval: BrokerPlanApproval;
  /** 최악 손실 안내(예산 × 손절 폭 × 레버리지, USDT) */
  worstUsdt: string;
  hours: number;
  expired: boolean;
  /** 출금 차단이 확인되지 않은 계획 거래소(있으면 승인 전에 따로 확인받는다) */
  withdrawUnknown: string[];
  /** 서명할 수 없는 이유(있으면 승인 버튼을 막는다) */
  problems: string[];
}

/** 승인 요청 검토: 모양(shared BrokerPlanParams: AID 상한·진입 > 청산·손절 > 0) → 만료. 값은 모두 params에서 금고가 계산한다 */
export function reviewBrokerPlan(raw: unknown, nowMs: number): BrokerPlanReview | null {
  const p = BrokerPlanApproval.safeParse(raw);
  if (!p.success) return null;
  const a = p.data;
  const expired = !(Date.parse(a.expires_at) > nowMs);
  return {
    approval: a,
    worstUsdt: brokerWorstLossUsdt(a.params),
    hours: Math.round(a.params.duration_s / 360) / 10,
    expired,
    withdrawUnknown: brokerWithdrawUnknown(a.params.exchanges, a.link_exchanges),
    problems: expired ? [t("brk.plan.expired")] : [],
  };
}

/**
 * aid-broker-plan(§4): params로 계획을 만들고(승인 시각 = 지금), 서명 유효 10분. 서명 전에 서버와 같은 대조(brokerPlanMismatch)로
 * 스스로 확인한다(틀리면 서명하지 않는다)
 */
export async function signPlan(key: StoredBrokerApprovalKey, raw: unknown, nowMs: number): Promise<AidBrokerPlanRequest> {
  const rev = reviewBrokerPlan(raw, nowMs);
  if (!rev) throw new Error(t("brk.plan.malformed"));
  if (rev.problems.length) throw new Error(rev.problems.join(" "));
  const a = rev.approval;
  const message: AidBrokerPlanMessage = {
    type: "aid-broker-plan",
    v: 1,
    link_id: a.link_id,
    approval_id: a.approval_id,
    nonce: hexNonce(),
    issued_at: iso(nowMs),
    expires_at: iso(nowMs + BROKER_SIGNATURE_TTL_MS),
    plan: brokerPlanFromParams(a.params, nowMs),
  };
  const mismatch = brokerPlanMismatch(message, { approval_id: a.approval_id, link_id: a.link_id, params: a.params });
  if (mismatch) throw new Error(t("brk.plan.selfCheck", { reason: mismatch }));
  return { message, signature: await signBrokerMessage(key.privateKey, message) };
}

/** aid-broker-stop(§5): 지금 청산하고 멈추기. 생체 인증 뒤에만 부른다 */
export async function signStop(key: StoredBrokerApprovalKey, target: { linkId: string; planId: string }, nowMs: number): Promise<AidBrokerStopRequest> {
  const message: AidBrokerStopMessage = {
    type: "aid-broker-stop",
    v: 1,
    link_id: target.linkId,
    plan_id: target.planId,
    close_runs: true,
    nonce: hexNonce(),
    issued_at: iso(nowMs),
    expires_at: iso(nowMs + BROKER_SIGNATURE_TTL_MS),
  };
  return { message, signature: await signBrokerMessage(key.privateKey, message) };
}
