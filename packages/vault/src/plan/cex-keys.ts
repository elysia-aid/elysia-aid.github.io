import {
  ARB_VENUE_CAPABILITIES,
  buildCexProbeBundle,
  CEX_PROBE_TABLE,
  CexProbeResponse,
  CexTradeKey,
  judgeCexProbe,
  type CexProbeBody,
  type CexProbeJudgement,
  type CexProbeVenue,
} from "@elysia-aid/shared";
import { markProbeVerdict, tradeKeyId } from "../enclave/index.js";

/**
 * 실제 CEX 다리(Bybit·MEXC)의 거래 전용 키 입력과 D39 탐침(docs/cex-live-contract.md §2·§6, 규칙 1 예외 1 "CEX").
 *
 * - 사용자가 거래소에서 만든 키(읽기 + 선물 거래, 출금·이체 없음, BAS 출구 IP에 묶음)를 승인 화면에 붙여 넣는다.
 *   키는 서버·AI로 보내지 않는다: 금고 화면 상태 → 탐침 서명(이 기기) → PRF로 암호화한 PlanSecrets와 enclave 봉인 묶음에만 둔다.
 *   서버로 가는 것은 탐침 요청(API 키 이름·서명값, 시크릿 없음)뿐이다.
 * - 탐침은 금고가 shared 표(CEX_PROBE_TABLE)대로 만들고 입력한 시크릿으로 서명한다(WebCrypto). 서버가 BAS로 넘기고 BAS가 출구 IP에서 보낸다.
 *   응답은 서버를 거친 글자라 꾸밀 수 있다(사용자가 받아들인 남는 위험, design-arb-cex 사용자 결정 24).
 * - 판정은 막는 쪽: 출금·이체 권한, BAS 출구 IP 밖의 IP·IP 없음, 통합계정·격리 마진 아님(Bybit), 읽기 전용, 결론 없음이면 봉인하지 않는다.
 *   MEXC 선물 API에는 출금·IP 조회가 없어 사용자의 거래소 화면 확인을 근거로 쓴다(계약 §6).
 * - 판정은 봉인 관문(enclave/seal.ts)이 받는 표시를 붙여 돌려준다. 봉인은 같은 키·같은 거래소·10분 안의 통과 판정만 받는다.
 * - 서브 계정은 권장이다(D-ARB-14). 아니면 "피해 범위가 이 거래소 계정 전체일 수 있음(출금은 불가)"을 보이고 한 번 더 확인받는다.
 * - 전용 서브계정(사용자 결정 2026-12-14): 사용자가 "이 실행만 쓰는 전용 서브계정의 키"라고 표시한 다리는 위임장 account_scope "dedicated"다.
 *   MEXC(손절 트리거 주문에 주문 ID가 없음)는 이 표시가 필수이고, Bybit은 선택이다(기본 공유). 전용 다리는 실행이 그 계정의 위임장 마켓 포지션
 *   전체를 닫을 수 있고, MEXC는 그 마켓의 트리거 주문을 모두 취소할 수 있다. 거래소 조회가 주 계정 키라고 답하면 전용 표시를 받지 않는다.
 *   거래소 조회가 서브계정이라고 답하면 받고, 답하지 못하면(MEXC 선물 API에는 그런 조회가 없다) 사용자의 다시 확인 체크가 있어야 받는다
 *   (PR #206 리뷰 3: MEXC 손절 취소 planorder/cancel_all {symbol}은 이 표시에만 기댄다. 사용자 결정 2026-12-15: 느슨하되 명시적으로).
 */

/** 승인 화면에서 사용자가 한 다리에 넣은 값. 시크릿은 화면 상태와 봉인 전 메모리에만 있다 */
export interface CexKeyEntry {
  api_key: string;
  secret: string;
  /** 이 실행 전용 서브 계정의 키라고 사용자가 체크함(D-ARB-14 권장 구성) */
  subaccount: boolean;
  /** 서브 계정이 아닐 때 "피해 범위가 계정 전체일 수 있음(출금 불가)"을 받아들임 */
  mainAccountAccepted: boolean;
  /** MEXC: 거래소 화면에서 출금·이체 권한이 꺼져 있고 IP가 BAS 출구 IP로만 묶인 것을 확인함(계약 §6) */
  screenConfirmed: boolean;
  /**
   * 이 키가 이 실행만 쓰는 전용 서브계정의 키라고 사용자가 표시함(사용자 결정 2026-12-14). 표시한 다리는 위임장 account_scope "dedicated"다.
   * MEXC는 필수(dedicatedRequired), Bybit은 선택(기본 공유). 없으면 false로 본다
   */
  dedicated?: boolean;
  /**
   * 거래소가 서브계정인지 확인해 주지 않는 다리(dedicatedUnconfirmed)에서, 이 키가 이 실행만 쓰는 서브계정 키임을 사용자가 다시 확인함
   * (PR #206 리뷰 3). 없으면 false로 본다
   */
  dedicatedReconfirmed?: boolean;
}

export type CexKeyIssue =
  /** API 키·시크릿 형식이 틀렸다(CexTradeKey) */
  | "key_format"
  /** 서브 계정이 아닌데 계정 전체 위험을 받아들이지 않았다(D-ARB-14) */
  | "main_account_ack"
  /** MEXC: 거래소 화면 확인 체크가 없다 */
  | "screen_confirm"
  /** MEXC: "이 실행만 쓰는 전용 서브계정의 키" 체크가 없다(필수, 사용자 결정 2026-12-14) */
  | "dedicated_required"
  /** 전용 서브계정이라고 표시했는데 거래소 조회가 주 계정 키라고 답했다 */
  | "dedicated_master"
  /** 전용 서브계정이라고 표시했는데 거래소가 서브계정인지 확인해 주지 않았고, 다시 확인 체크가 없다(PR #206 리뷰 3) */
  | "dedicated_unconfirmed";

/** 금고가 만든 탐침 판정(봉인 관문 표시 포함). 시크릿은 들어 있지 않다 */
export interface VaultCexVerdict extends CexProbeJudgement {
  /** 이 판정을 낸 키의 요약값(enclave/seal.ts tradeKeyId) */
  key_id: string;
  checked_at_ms: number;
}

export type SendCexProbe = (body: CexProbeBody) => Promise<unknown>;

export function cexKeyOf(e: Pick<CexKeyEntry, "api_key" | "secret">): CexTradeKey | null {
  const p = CexTradeKey.safeParse({ kind: "cex", api_key: e.api_key.trim(), secret: e.secret.trim() });
  return p.success ? p.data : null;
}

/** 이 다리가 MEXC 실제 키 다리인지(출금·IP는 사용자 화면 확인이 근거) */
export const needsScreenConfirm = (venue: CexProbeVenue) => venue === "mexc";

/**
 * 전용 서브계정 표시가 필수인 거래소: 손절(트리거) 주문에 주문 ID가 없어 공유 계정에서 실행의 손절을 가려낼 수 없는 곳
 * (기능표 stopsWithoutClientId, MEXC. 사용자 결정 2026-12-14)
 */
export const dedicatedRequired = (venue: CexProbeVenue) => ARB_VENUE_CAPABILITIES[venue].stopsWithoutClientId === true;

/**
 * 키를 보내기 전·봉인 전 화면 값 검사. verdict를 주면 Bybit 탐침이 주 계정 키라고 본 경우(isMaster)에는 서브 계정 체크와 상관없이
 * 계정 전체 위험 확인을 요구한다(사용자 체크보다 거래소 조회를 엄격한 쪽으로 쓴다)
 */
export function cexKeyIssues(venue: CexProbeVenue, e: CexKeyEntry | null, verdict: Pick<VaultCexVerdict, "facts"> | null = null): CexKeyIssue[] {
  if (!e) return ["key_format"];
  const out: CexKeyIssue[] = [];
  if (!cexKeyOf(e)) out.push("key_format");
  if (cexMainAccount(e, verdict) && !e.mainAccountAccepted) out.push("main_account_ack");
  if (needsScreenConfirm(venue) && !e.screenConfirmed) out.push("screen_confirm");
  if (dedicatedRequired(venue) && e.dedicated !== true) out.push("dedicated_required");
  if (e.dedicated === true && verdict?.facts.master === true) out.push("dedicated_master");
  if (dedicatedUnconfirmed(venue, e, verdict) && e.dedicatedReconfirmed !== true) out.push("dedicated_unconfirmed");
  return out;
}

/** 탐침이 주 계정·서브계정을 가려 주는 거래소인지(Bybit query-api isMaster). MEXC 선물 API에는 그런 조회가 없어 언제나 모른다 */
export const probeTellsSubaccount = (venue: CexProbeVenue) => CEX_PROBE_TABLE[venue].family === "bybit";

/**
 * 전용 서브계정 표시를 거래소가 확인해 주지 못하는지(PR #206 리뷰 3, 사용자 결정 2026-12-15).
 * - 탐침이 주 계정이라고 답함 → 표시를 받지 않는다(dedicated_master, 이 함수는 false).
 * - 탐침이 서브계정이라고 답함 → 받는다(false).
 * - 답이 없음(MEXC는 언제나, Bybit은 isMaster가 없는 응답) → true: 사용자의 다시 확인 체크(dedicatedReconfirmed)가 있어야 받는다.
 * 판정 전에는 거래소 표로 본다(MEXC는 탐침 전에도 모른다는 것이 정해져 있다. Bybit은 탐침 뒤에 다시 본다)
 */
export function dedicatedUnconfirmed(venue: CexProbeVenue, e: Pick<CexKeyEntry, "dedicated">, verdict: Pick<VaultCexVerdict, "facts"> | null): boolean {
  if (e.dedicated !== true) return false;
  if (verdict) return verdict.facts.master === null;
  return !probeTellsSubaccount(venue);
}

/** 계정 전체가 노출될 수 있는 구성인지: 서브 계정(전용 서브계정 포함) 체크가 없거나 거래소 조회가 주 계정이라고 답함 */
export function cexMainAccount(e: Pick<CexKeyEntry, "subaccount" | "dedicated">, verdict: Pick<VaultCexVerdict, "facts"> | null): boolean {
  return !(e.subaccount || e.dedicated === true) || verdict?.facts.master === true;
}

/**
 * 탐침 한 번: 묶음을 만들어 서명 → 서버로 보냄 → 응답 판정 → 봉인 관문 표시. 보내기 실패·응답 모양 오류는 no_response(막는 쪽).
 * egressIps는 화면에 보인(사용자가 키에 묶은) BAS 출구 IP다.
 */
export async function runCexProbe(
  venue: CexProbeVenue,
  key: CexTradeKey,
  ctx: { egressIps: readonly string[]; screenConfirmed: boolean },
  send: SendCexProbe | undefined,
  nowMs: number,
): Promise<VaultCexVerdict> {
  const keyId = await tradeKeyId(key);
  let results: { status: number; body: unknown }[] = [];
  if (send) {
    try {
      const body = await buildCexProbeBundle(venue, key, nowMs);
      const parsed = CexProbeResponse.safeParse(await send(body));
      if (parsed.success) results = parsed.data.results;
    } catch {
      results = [];
    }
  }
  const j = judgeCexProbe(venue, results, { egressIps: ctx.egressIps, screenConfirmed: ctx.screenConfirmed });
  return markProbeVerdict({ ...j, reasons: j.reasons.map((r) => ({ ...r })), key_id: keyId, checked_at_ms: Math.floor(nowMs) });
}

/** 판정 사유 코드 목록(오류 설명용, 키 값 없음) */
export const verdictCodes = (v: Pick<VaultCexVerdict, "reasons">) => [...new Set(v.reasons.map((r) => r.code))].join(", ");
