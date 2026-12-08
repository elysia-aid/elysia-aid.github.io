import {
  ARB_PAIR_EXAMPLE_MOVE_BPS,
  ARB_PAIR_MAX_LEG_CAP_USDC,
  ArbPairApproval,
  bytesToBase64,
  checkArbPair,
  microToUsdc,
  serializeTransaction,
  signPacificaMessage,
  signPacificaTrade,
  signSolanaMessage,
  utcDay,
  verifyPacificaTradeSubmission,
  verifySignedTransaction,
  type ArbPairFigures,
  type ArbPairProblemCode,
  type ArbPairSendResponse,
  type ArbPairVenue,
  type PacificaMainnetTable,
  type PhoenixMainnetTable,
} from "@elysia-aid/shared";
import { t, type MsgKey } from "../i18n/index.js";
import { reviewPacifica, withPacificaApprovalLock, type PacificaReview } from "../pacifica/trade-flow.js";
import { openPacificaPrivateKey } from "../pacifica/sealed-agent-key.js";
import type { PhoenixApi } from "../phoenix/api.js";
import { reserveOrder, reviewOrder, withApprovalLock, type OrderReview } from "../phoenix/flow.js";
import { openPhoenixPrivateKey, type PhoenixKeyBinding } from "../phoenix/sealed-key.js";
import type { PhoenixLedgerEntry, StoredPacificaMainnetKey, StoredPhoenixDelegateKey } from "../store.js";
import type { ArbPairApi } from "./api.js";

/**
 * Pacifica ↔ Phoenix 수동 아비트리지 — 금고 쪽 흐름(#153).
 *
 * 한 번 승인(생체 인증 1회)으로 두 다리를 서명한다. 두 키(Pacifica agent 키, Phoenix 위임 키)는 같은 금고 패스키 봉투(같은 PRF·binding)로 봉인돼 있어
 * PRF 한 번으로 둘 다 푼다. 각 다리는 기존 흐름의 검토·예약·메시지 만들기(reviewPacifica·reviewOrder·reserveOrder, signPacificaTrade,
 * buildPhoenixOrderMessage)를 그대로 쓴다(규칙 3: 금고가 params에서 스스로 만든다). 새로 하는 일은 셋이다.
 * - checkArbPair(shared, 서버와 같은 함수)로 두 다리와 실행 범위(run)가 서로 맞는지 본다.
 * - Phoenix 다리는 위임 키(나)만 수수료를 낸다(메인 지갑 왕복이 Pacifica 서명 유효 5초 안에 들어가지 않음).
 * - Pacifica 다리는 맨 마지막에 서명한다(서명 유효 5초. Phoenix 체인 값 받기·서명이 끝난 뒤).
 * 사용량은 두 거래소 기록에 각각 서명 전에 예약하고 실패해도 되돌리지 않는다(막는 쪽).
 */

export interface ArbPairTablesInput {
  pacifica: PacificaMainnetTable | null;
  phoenix: PhoenixMainnetTable | null;
}

/**
 * 계획 승인 화면(G4)이 보여 주는 값. 자동 아비트리지(E5 #131)의 계획 승인 화면이 같은 모양을 이어받는다.
 * 수동 1회 실행은 start = "now", duration = 승인 유효 시간, entries = 1이다.
 */
export interface ArbPlanSummary {
  /** 예산(USDC). 다리 명목가 합. 서명 값은 USDC다 */
  budgetUsdc: string;
  /** 원화 환산 자리(환율 출처는 나중에 정한다). 지금은 늘 null */
  budgetKrw: string | null;
  /** 두 다리가 모두 지정가에 체결될 때의 가격 차이(USDC, 수수료 전). 음수면 비용 */
  gapUsdc: string;
  /** 한쪽만 체결될 때 헤지 없이 남는 최대 명목가(USDC) */
  oneLegExposureUsdc: string;
  /** 그 상태에서 가격이 exampleMoveBps만큼 불리하게 움직일 때의 손실 예시(USDC, 상한 아님) */
  oneLegExampleLossUsdc: string;
  exampleMoveBps: number;
  /** 시작: 수동은 "now". 자동에서는 { at: 초 } */
  start: "now" | { at: number };
  /** 진입 기간(초). 수동은 승인 유효 시간 */
  durationS: number;
  /** 진입 횟수(수동 1) */
  entries: number;
  market: string;
  leverage: number;
  legs: { venue: ArbPairVenue; side: "long" | "short"; action: "buy" | "sell"; size: string; limitPrice: string; notionalUsdc: string; reduceOnly: boolean }[];
}

export interface ArbPairReview {
  approval: ArbPairApproval;
  pac: PacificaReview | null;
  phx: OrderReview | null;
  figures: ArbPairFigures | null;
  plan: ArbPlanSummary | null;
  /** 서명할 수 없는 이유(있으면 승인 버튼을 막는다) */
  problems: string[];
}

const PROBLEM_KEY = {
  venues: "arbp.problem.venues",
  market: "arbp.problem.market",
  side: "arbp.problem.side",
  not_hedged: "arbp.problem.not_hedged",
  size_mismatch: "arbp.problem.size_mismatch",
  reduce_only: "arbp.problem.reduce_only",
  times: "arbp.problem.times",
  window: "arbp.problem.window",
  leverage: "arbp.problem.leverage",
  budget: "arbp.problem.budget",
  order_size: "arbp.problem.order_size",
  leg_cap: "arbp.problem.leg_cap",
  fee_payer: "arbp.problem.fee_payer",
  client_order_id: "arbp.problem.client_order_id",
  leg_ids: "arbp.problem.leg_ids",
  table: "arbp.problem.table",
} as const satisfies Record<ArbPairProblemCode, MsgKey>;

const signedUsdc = (m: bigint) => (m < 0n ? `-${microToUsdc(-m)}` : microToUsdc(m));

/**
 * 쌍 승인 요청 검토: 모양 → 두 다리 각각의 기존 검토(키·만료·표·상한, 금고가 센 사용량) → 쌍 검사(checkArbPair) → 계획 요약.
 * 값은 모두 금고가 params에서 계산한다(서버가 준 요약을 쓰지 않는다).
 */
export function reviewArbPair(
  raw: unknown,
  keys: { pacifica: StoredPacificaMainnetKey | null; phoenix: StoredPhoenixDelegateKey | null },
  tables: ArbPairTablesInput,
  ledgers: { pacifica: readonly PhoenixLedgerEntry[]; phoenix: readonly PhoenixLedgerEntry[] },
  now: number,
): ArbPairReview | null {
  const p = ArbPairApproval.safeParse(raw);
  if (!p.success) return null;
  const a = p.data;
  const pac = reviewPacifica(a.legs.pacifica, keys.pacifica, tables.pacifica, ledgers.pacifica, now);
  const phx = reviewOrder(a.legs.phoenix, keys.phoenix, tables.phoenix, ledgers.phoenix, now);
  const problems: string[] = [];
  if (!pac) problems.push(t("pact.flow.malformed"));
  else problems.push(...pac.problems.map((x) => `Pacifica: ${x}`));
  if (!phx) problems.push(t("phx.flow.malformed"));
  else problems.push(...phx.problems.map((x) => `Phoenix: ${x}`));
  const check = checkArbPair(a, tables);
  // 같은 코드는 한 번만 보인다. detail은 shared가 만든 값(숫자·거래소 이름)이라 번역하지 않고 괄호에 둔다
  const seen = new Set<ArbPairProblemCode>();
  for (const x of check.problems) {
    if (seen.has(x.code)) continue;
    seen.add(x.code);
    problems.push(t(PROBLEM_KEY[x.code], { cap: ARB_PAIR_MAX_LEG_CAP_USDC, detail: x.detail }));
  }
  let plan: ArbPlanSummary | null = null;
  const f = check.figures;
  if (f) {
    const legOf = (venue: ArbPairVenue) => {
      const fig = f.buy.venue === venue ? f.buy : f.sell;
      const run = a.run.legs.find((l) => l.venue === venue)!;
      const params = venue === "pacifica" ? a.legs.pacifica.params : a.legs.phoenix.params;
      return { venue, side: run.side, action: fig.side, size: fig.size, limitPrice: fig.limit_price, notionalUsdc: microToUsdc(fig.notionalMicro), reduceOnly: params.reduce_only };
    };
    const longLeg = a.run.legs.find((l) => l.side === "long")!;
    const shortLeg = a.run.legs.find((l) => l.side === "short")!;
    plan = {
      budgetUsdc: microToUsdc(f.buy.notionalMicro + f.sell.notionalMicro),
      budgetKrw: null,
      gapUsdc: signedUsdc(f.gapAtLimitsMicro),
      oneLegExposureUsdc: microToUsdc(f.oneLegExposureMicro),
      oneLegExampleLossUsdc: microToUsdc(f.oneLegExampleLossMicro),
      exampleMoveBps: ARB_PAIR_EXAMPLE_MOVE_BPS,
      start: "now",
      durationS: a.run.window.entry_expires_s - a.run.window.entry_start_s,
      entries: 1,
      market: f.symbol,
      leverage: a.run.leverage,
      legs: [legOf(longLeg.venue), legOf(shortLeg.venue)],
    };
  }
  return { approval: a, pac, phx, figures: f, plan, problems };
}

export interface ArbPairApproveDeps {
  api: ArbPairApi;
  pacificaKey: StoredPacificaMainnetKey;
  phoenixKey: StoredPhoenixDelegateKey;
  tables: ArbPairTablesInput;
  pacificaLedger: () => Promise<PhoenixLedgerEntry[]>;
  addPacificaLedger: (e: PhoenixLedgerEntry, today: string) => Promise<void>;
  phoenixLedger: () => Promise<PhoenixLedgerEntry[]>;
  addPhoenixLedger: (e: PhoenixLedgerEntry, today: string) => Promise<void>;
  /** 생체 인증으로 이 금고 패스키의 PRF 출력을 받는다(두 키 봉투를 푼다). 실패하면 예외 */
  unlock: () => Promise<BufferSource>;
  binding: PhoenixKeyBinding;
  now: () => number;
}

/**
 * 쌍 승인: 검토 → 생체 인증 1회(PRF)로 두 키 풀기 → 기록을 다시 읽어 재검토·같은 승인 재서명 막기 → Pacifica 사용량 예약
 * → Phoenix 예약·체인 값·R1·트랜잭션 만들기(reserveOrder) → Phoenix 위임 키 서명·자체 재검증 → Pacifica 서명(맨 마지막, 유효 5초)·자체 재검증
 * → 서버로 두 다리 함께 전송. 어느 단계든 실패하면 아무것도 보내지 않는다(서버도 두 다리를 둘 다 재검증한 뒤에만 보낸다).
 * Phoenix 승인 잠금(withApprovalLock)과 Pacifica 승인 잠금(withPacificaApprovalLock)을 함께 잡아 두 거래소의 다른 승인과 겹치지 않는다
 * (하루 사용량 확인과 예약 사이에 다른 승인이 끼지 않게, 리뷰 1회차).
 */
export async function approveArbPair(raw: unknown, d: ArbPairApproveDeps): Promise<ArbPairSendResponse> {
  return withApprovalLock(() => withPacificaApprovalLock(() => approveArbPairLocked(raw, d)));
}

async function approveArbPairLocked(raw: unknown, d: ArbPairApproveDeps): Promise<ArbPairSendResponse> {
  // 본문 들여쓰기는 잠금 콜백이었던 때 그대로다
  {
    const keys = { pacifica: d.pacificaKey, phoenix: d.phoenixKey };
    const before = reviewArbPair(raw, keys, d.tables, { pacifica: await d.pacificaLedger(), phoenix: await d.phoenixLedger() }, d.now());
    if (!before) throw new Error(t("arbp.flow.malformed"));
    if (before.problems.length) throw new Error(before.problems.join(" "));
    const tried = async () => {
      const [pl, xl] = [await d.pacificaLedger(), await d.phoenixLedger()];
      if (pl.some((e) => e.approval_id === before.approval.legs.pacifica.approval_id) || xl.some((e) => e.approval_id === before.approval.legs.phoenix.approval_id)) {
        throw new Error(t("arbp.flow.alreadyTried"));
      }
      return { pl, xl };
    };
    await tried();
    // 생체 인증 1회로 두 키를 추출 불가로 푼다. 하나라도 풀리지 않으면 아무것도 예약·요청하지 않는다
    const prf = await d.unlock();
    const pacKey = await openPacificaPrivateKey(d.pacificaKey, prf, d.binding);
    const phxKey = await openPhoenixPrivateKey(d.phoenixKey, prf, d.binding);
    // 인증하는 동안 다른 탭에서 서명했을 수 있으니 기록을 다시 읽어 확인한다
    const { pl, xl } = await tried();
    const review = reviewArbPair(raw, keys, d.tables, { pacifica: pl, phoenix: xl }, d.now());
    if (!review || review.problems.length || !review.pac) throw new Error(review?.problems.join(" ") ?? t("arbp.flow.malformed"));
    const a = review.approval;
    const today = utcDay(d.now());
    await d.addPacificaLedger({ approval_id: a.legs.pacifica.approval_id, day: today, notional_micro: review.pac.capMicro.toString() }, today);

    // Phoenix: 기존 예약 단계(사용량 예약 → 체인 값(쌍 경로) → R1 → 트랜잭션 M). 체인 값만 쌍 경로로 받는다
    const phxApi = { context: () => d.api.context(a.arb_id) } as unknown as PhoenixApi;
    const prepared = await reserveOrder(a.legs.phoenix, { api: phxApi, key: d.phoenixKey, table: d.tables.phoenix, ledger: d.phoenixLedger, addLedger: d.addPhoenixLedger, binding: d.binding, now: d.now });
    const built = prepared.built;
    if (built.feePayerMode !== "delegate" || built.signers.length !== 1 || built.signers[0] !== d.phoenixKey.publicKey) throw new Error(t("arbp.flow.phoenixSigners"));
    const phxSig = await signSolanaMessage(phxKey, built.message);
    const tx = bytesToBase64(serializeTransaction([phxSig], built.message));
    const phxSelf = await verifySignedTransaction(tx, built, [], { allowWalletAdditions: false });
    if (!phxSelf.ok) throw new Error(t("arbp.flow.selfCheck", { venue: "Phoenix", reason: `${phxSelf.reason}${phxSelf.detail ? `: ${phxSelf.detail}` : ""}` }));

    // Pacifica: 맨 마지막(서명 유효 5초). 시각은 금고 시계
    const ts = d.now();
    const signed = await signPacificaTrade(a.legs.pacifica, ts, d.tables.pacifica, (msg) => signPacificaMessage({ privateKey: pacKey }, msg));
    if ((signed.built.amounts?.capMicro ?? 0n) !== review.pac.capMicro) throw new Error(t("pact.flow.capMismatch"));
    const pacSelf = await verifyPacificaTradeSubmission(signed.body, a.legs.pacifica, d.tables.pacifica, d.now());
    if (!pacSelf.ok) throw new Error(t("arbp.flow.selfCheck", { venue: "Pacifica", reason: `${pacSelf.reason}${pacSelf.detail ? `: ${pacSelf.detail}` : ""}` }));

    return d.api.submit(a.arb_id, { pacifica: signed.body, phoenix: tx });
  }
}
