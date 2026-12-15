import { z } from "zod";
import { CanonicalDecimal, UsdcAmount, decimalToUnits, unitsToDecimal } from "./arb-decimal.js";
import { ArbRunParams, arbParamsPhase, checkArbParams, type ArbCheckContext, type ArbFailure, type ArbSigningPhase } from "./arb-params.js";
import { ARB_POLICY, PHOENIX_VENUES, type ArbPolicy } from "./arb-policy.js";
import { toHex } from "./query.js";
import { compareDecimal } from "./vault-policy.js";

/**
 * 실행 위임장(design-arb-cex D-ARB-12·18, 2차 개정 "enclave 검사", 절대 규칙 1 예외 1·2·3).
 * 금고가 승인된 params로 만들고, 거래 전용 키와 한 묶음으로 enclave의 이번 부팅 공개키에 봉인한다.
 * 이 파일은 형식과 정규 직렬화만 정한다(봉인·서명은 다음 이슈).
 *
 * 정규 직렬화(ARB_MANDATE_CANONICAL): 금고(브라우저)와 enclave가 같은 바이트를 만든다.
 * - 값은 ArbMandate.parse를 통과한 뒤 직렬화한다(재진입 기본값 등이 항상 채워진다).
 * - JSON, 공백 없음, UTF-8.
 * - 객체 키는 [a-z][a-z0-9_]* 만 쓰고, 코드 단위 오름차순(ASCII 순)으로 정렬한다.
 * - 숫자는 안전 정수만(소수·지수·NaN 없음). 금액은 정규 10진수 문자열(arb-decimal.ts).
 * - 문자열은 JSON.stringify 이스케이프(ES2019 well-formed). 짝 없는 서로게이트는 거부한다.
 * - 배열은 순서를 지킨다. undefined는 허용하지 않는다(없는 값은 null).
 */

export const ARB_MANDATE_FORMAT = "elysia-aid.arb-mandate";
export const ARB_MANDATE_VERSION = 1;

const Serial = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const ArbMandate = z.strictObject({
  format: z.literal(ARB_MANDATE_FORMAT),
  version: z.literal(ARB_MANDATE_VERSION),
  /** 배포 모드. enclave는 자기 빌드 모드와 다르면 거부한다 */
  mode: z.enum(["test", "real"]),
  /** 위임장 일련번호. 단조 증가, 재봉인·교체 때 증가한다. enclave는 이미 본 값 이하를 거부한다 */
  serial: Serial,
  /** 대체하는 위임장의 일련번호. 첫 위임장이면 null */
  previous_serial: Serial.nullable(),
  /** 실행 ID. 금고가 무작위로 만든다(서버가 고르지 못하게) */
  run_id: z.string().regex(/^run_[A-Za-z0-9]{16,64}$/, "run id"),
  /** 금고가 만든(사용자가 승인한) 시각(유닉스 초). 새 예산 위임장은 이 시각부터 진입할 수 있다 */
  issued_at_s: z.number().int().min(1).max(4_102_444_800),
  /**
   * enabled: 진입·탈출(새 예산 위임장, previous_serial null). exit_only: 재봉인(previous_serial 있음, 남은 진입 예산 0, 탈출만).
   * 사용자 결정(2026-12-06, 사용자 결정 21 구체화): 재봉인은 exit_only만, 새 예산은 previous_serial null인 새 위임장
   * (새 run_id, 새 거래 전용 키)으로만 받는다.
   */
  entry: z.enum(["enabled", "exit_only"]),
  /**
   * exit_only일 때 다리별 탈출 허용 수량(기준 자산). 금고가 거래소 현재 포지션(금고가 만든 조회)과 마지막 사용량 영수증을 비교해
   * 정하고 사용자가 확인한 값이다(사용자 결정 2026-12-06): 전용 계정 다리는 거래소 포지션 수량 이하,
   * 공유 계정 다리는 min(영수증의 보낸 진입 수량 누적, 거래소 포지션 수량) 이하.
   * enabled이면 null(enclave가 센 "보낸 진입 수량 누적"이 탈출 상한이다).
   */
  exit_qty_allowance: z.tuple([CanonicalDecimal, CanonicalDecimal]).nullable(),
  params: ArbRunParams,
});
export type ArbMandate = z.infer<typeof ArbMandate>;
export type ArbMandateInput = z.input<typeof ArbMandate>;

export type ArbMandateFailure =
  | ArbFailure
  | "mode_mismatch"
  | "serial_not_increasing"
  | "reseal_must_be_exit_only"
  | "exit_allowance_mismatch"
  | "exit_allowance_over_receipt"
  | "exit_allowance_over_position"
  | "exit_window_extended"
  | "reseal_run_mismatch"
  | "account_scope_changed"
  | "reseal_receipt_required"
  | "active_run_exists"
  | "run_id_reused"
  | "issued_after_exit"
  | "issued_in_future"
  | "entry_start_not_issued_at"
  | "expired";

export const ARB_MANDATE_FAILURE_TEXT: Record<Exclude<ArbMandateFailure, ArbFailure>, string> = {
  mode_mismatch: "위임장의 모드가 이 배포 모드와 다릅니다",
  serial_not_increasing: "위임장 일련번호가 이전 위임장보다 크지 않거나 이어지지 않습니다",
  reseal_must_be_exit_only: "재봉인 위임장은 탈출 전용만 됩니다. 새 예산은 새 위임장(새 실행·새 키)으로 승인합니다",
  exit_allowance_mismatch: "탈출 전용 위임장에만 탈출 허용 수량이 있어야 합니다",
  exit_allowance_over_receipt:
    "공유 계정 다리의 탈출 허용 수량이 같은 실행의 마지막 사용량 영수증(진입 누적 − 탈출 누적 − 손절 예약 − 직전에 승인한 탈출 허용)보다 크거나, 직전 탈출 허용 기록을 확인하지 못했습니다",
  exit_allowance_over_position: "탈출 허용 수량이 거래소 현재 포지션 수량보다 크거나 거래소 포지션을 확인하지 못했습니다",
  exit_window_extended: "재봉인 위임장이 원래 탈출 최종 만료를 늘립니다(연장 불가)",
  reseal_run_mismatch: "재봉인 위임장의 실행 ID가 대체하는 위임장과 다르거나 확인하지 못했습니다",
  account_scope_changed: "공유 계정이던 다리를 재봉인에서 전용 계정으로 바꿀 수 없습니다",
  reseal_receipt_required: "탈출 전용 재봉인에는 같은 실행의 사용량 영수증(모든 다리)이 필요합니다",
  active_run_exists: "아직 끝나지 않은 실행이 있어 새 예산을 승인할 수 없습니다. 먼저 탈출하거나 정리하세요",
  run_id_reused: "이미 쓴 실행 ID입니다. 새 예산은 새 실행으로만 승인합니다",
  issued_after_exit: "위임장 발급 시각이 탈출 최종 만료 뒤입니다",
  issued_in_future: "위임장 발급 시각이 현재 시각보다 허용 오차 이상 미래입니다",
  entry_start_not_issued_at: "진입 시작 시각이 발급(승인) 시각과 다릅니다",
  expired: "위임장의 탈출 최종 만료가 지났거나 현재 시각을 확인할 수 없습니다",
};

/**
 * 사용량 영수증(enclave가 이번 부팅 키로 서명, 서명 검증은 호출자 몫).
 * 주기 전송 없이 누적값이 바뀌는 서명(진입·탈출. 진입과 한 쌍인 손절의 예약은 진입 영수증에 들어 있다)마다 서명 결과와 함께 돌려준다(사용자 결정 2026-12-06, 탈출 누적 추가 B).
 * 값은 실행(run) 단위 누적이다.
 */
export interface ArbUsageReceiptLeg {
  /** 이 값이 어느 다리 것인지(enclave가 봉인된 위임장에서 그대로 옮긴다). 재봉인 검사는 순서가 아니라 이 값으로 짝짓는다 */
  venue: string;
  market: string;
  side: "long" | "short";
  account_scope: "dedicated" | "shared";
  /** "보낸 진입 수량 누적"(기준 자산, 정규 10진수) */
  entry_qty: string;
  /** 서명한 탈출 수량 누적(체결과 상관없이 서명한 순간 센다, 사용자 결정 B 2026-12-06) */
  exit_qty: string;
  /**
   * 따로 보내는 손절이 잡아 둔 감소 예산: 이 실행에서 서명한 손절들의 남은 예약 합(손절 ID마다 한 번, 진입마다 새 손절 ID,
   * 사용자 결정 A·3 2026-12-06). 공유 계정 다리는 손절과 탈출이 한 감소 예산을 함께 쓴다. 공유 다리의 탈출은 같은 손절 ID의
   * 축소 교체 손절과 한 쌍으로 서명하므로, 그 탈출 수량만큼 그 ID의 예약이 탈출 누적으로 옮겨 간다(이슈 #81, 합은 그대로).
   * 재부팅 전 손절은 거래소에 남아 체결될 수 있으므로 재봉인 탈출 허용 수량에서 이 값도 뺀다(사용자 결정 2 2026-12-06). 붙인 손절 다리는 0
   */
  stop_reserved_qty: string;
  /**
   * 살아 있을 수 있는 손절 ID 목록(진입마다의 ID, 이슈 #81). 남은 예약이 0이고 마지막 서명 수량도 0인 ID는 뺀다.
   * 재봉인 다리는 이 ID로 같은 ID의 손절을 다시 서명하고(트리거는 기준 손절보다 멀지 않게, 수량은 처음 수량 − 청산 쌍 누적,
   * 감소 예산을 새로 잡지 않음), 공유 다리는 이 ID의 남은 예약 안에서 탈출 쌍을 서명한다. 남은 예약 합은 stop_reserved_qty 이하다.
   * 이 목록이 없는 예전 영수증(#81 전)도 받는다: 그때는 이어받는 ID가 없어 재봉인 다리가 예전 손절을 다시 서명하지 못한다(막는 쪽)
   */
  stop_orders?: ArbReceiptStop[];
  /**
   * 다리별 기준 손절: 이 실행에서 처음 서명한 손절 트리거(정규 10진수). 손절을 서명한 적 없으면 null.
   * 재봉인 때 enclave가 이어받아 손절을 이보다 느슨하게 옮기지 못하게 한다. 이어받기 전에는 재봉인 다리의 손절을 서명하지 않는다
   * (사용자 결정 2026-12-06 2차 2)
   */
  baseline_trigger: string | null;
  /** 쓴 명목 예산 누적(USDC). 재봉인 화면의 "옛 위임의 남은 진입 예산" 표시용 */
  spent_notional_usdc: string;
  /**
   * 이 실행에서 서명한 수수료 SOL 반환 누적(lamports, 정규 10진수, Phoenix 다리만, 이슈 #170 중간 2).
   * 반환을 서명한 적 없으면 칸이 없다. 재부팅 뒤 재봉인 때 enclave가 이어받아 "누적 + 이번 ≤ 승인 때 보낸 양"을 처음부터 다시 세지 않게 한다
   */
  fee_returned_lamports?: string;
}

/** 영수증의 반환 누적 칸 모양(u64 정규 10진수) */
export const isFeeReturnedLamports = (s: unknown): s is string => typeof s === "string" && /^(0|[1-9]\d{0,19})$/.test(s) && BigInt(s) <= (1n << 64n) - 1n;

/**
 * 영수증의 손절 ID 하나(이슈 #81). 같은 ID 손절은 거래소가 "살아 있으면 교체, 끝났으면 거부, 처음이면 새로 걸기"로 다룬다는
 * 보장(기능표 replayProtection, Pacifica 레그는 D4) 아래에서만 ID별로 세는 것이 맞다.
 */
export interface ArbReceiptStop {
  client_order_id: string;
  /** 처음 수량: 그 손절을 진입과 한 쌍으로(또는 재봉인 새 손절로) 처음 서명한 수량 */
  qty: string;
  /**
   * 남은 예약(처음 수량 − 청산 쌍 누적). 공유 다리 탈출 쌍마다 그 탈출 수량만큼 준다. 0이어도 마지막으로 서명한 수량이 0보다 크면
   * 목록에 남는다(탈출 쌍 뒤 탈출이 일부만 체결돼 다시 키운 교체본이 거래소에 있을 수 있다). 그 ID로 탈출 쌍은 더 서명하지 않는다
   */
  reserved_qty: string;
  /**
   * 청산 쌍 누적: 이 ID를 탈출과 한 쌍으로 줄인 수량의 합(사용자 결정 2026-12-06, 이슈 #81). 같은 ID 교체·재봉인 뒤 재서명의
   * 수량은 언제나 "처음 수량 − 이 값"이다(진입 일부 체결 축소는 BAS 신고에만 기대므로 빼지 않는다). 없으면(예전 영수증)
   * 재봉인 다리는 그 ID를 다시 서명하지 않는다
   */
  paired_qty?: string;
  /**
   * 그 ID에 마지막으로 서명한 트리거(이슈 #81 리뷰). 재봉인 다리는 같은 ID 재서명을 이보다 느슨하게 하지 않는다
   * (나중 진입의 조여진 손절을 다리 기준 손절까지 되돌리지 않게). 없으면(예전 영수증) 다리 기준 손절을 쓴다
   */
  trigger?: string;
}

/** 영수증 다리 하나의 손절 ID 목록 길이 상한. enclave는 이보다 많아질 진입을 서명하지 않는다 */
export const MAX_RECEIPT_STOPS = 64;

/**
 * 금고가 탈출 전용 위임장에서 승인한 다리별 탈출 허용 수량(금고 자기 기록). 다리는 (거래소, 마켓, 방향)으로 짝짓는다.
 * serial은 그 허용을 담은 위임장의 일련번호다
 */
export interface ArbExitGrant {
  serial: number;
  venue: string;
  market: string;
  side: "long" | "short";
  qty: string;
}

export interface ArbUsageReceipt {
  run_id: string;
  /** 영수증을 낸 위임장의 일련번호 */
  serial: number;
  legs: readonly [ArbUsageReceiptLeg, ArbUsageReceiptLeg];
}

/** 금고가 아는 실행 상태. 활성 여부 판정(포지션 정리·만료·포기 승인)은 금고 몫이다 */
export interface ArbRunRegistry {
  /** 아직 끝나지 않은 실행의 run_id */
  active: readonly string[];
  /** 지금까지 쓴 모든 run_id(활성 포함) */
  used: readonly string[];
}

/** 다리 하나의 거래소 현재 포지션(금고가 그 다리의 거래소·마켓으로 직접 만든 조회의 결과). 포지션이 없으면 flat, qty "0" */
export interface ArbExchangePosition {
  side: "long" | "short" | "flat";
  qty: string;
}

/**
 * 위임장 검사 입력. **아래 실행·재봉인 입력(runs, exchangePositions, previous*, lastReceipt)은 금고 쪽 값이다.**
 * 서버·BAS가 준 값을 그대로 넣지 않는다(서버가 꾸밀 수 있다). 재부팅한 enclave는 이 값을 스스로 갖지 못하므로,
 * 이 검사는 금고가 발급 전에 하고, enclave는 금고가 봉인한 묶음 안의 값만 쓴다(enclave 이슈 조건).
 */
export interface ArbMandateCheckContext extends ArbCheckContext {
  /** 이 거래 전용 키(운용 계정)로 이미 본 최신 일련번호. 처음이면 null. 빠뜨리면 거부 */
  lastSerial: number | null;
  /** 지금 시각(유닉스 초). 금고는 기기 시각, enclave는 검증한 오라클 서명 시각 중 이미 본 최신 값 */
  nowS: number;
  /** enabled(새 예산)일 때 필수: 금고의 실행 목록. 빠뜨리면 거부 */
  runs?: ArbRunRegistry | null;
  /** exit_only(재봉인)일 때 필수: 다리 순서대로 거래소 현재 포지션 */
  exchangePositions?: readonly [ArbExchangePosition, ArbExchangePosition] | null;
  /** exit_only(재봉인)일 때 필수: 대체하는 위임장의 run_id. 재봉인은 같은 실행이어야 한다 */
  previousRunId?: string | null;
  /** exit_only(재봉인)일 때 필수: 대체하는 위임장의 탈출 최종 만료. 재봉인은 이보다 늘릴 수 없다 */
  previousExitExpiresS?: number | null;
  /** exit_only(재봉인)일 때 필수: 같은 run_id의 마지막 사용량 영수증(사용자 결정 2026-12-06 2차 5, 다리 종류와 상관없이) */
  lastReceipt?: ArbUsageReceipt | null;
  /**
   * exit_only(재봉인)일 때 필수: 같은 실행에서 금고가 승인한 탈출 전용 위임장들의 다리별 탈출 허용 수량(일련번호 포함).
   * 탈출 전용 위임장을 승인한 적이 없으면 null(빈 목록과 같다). 빠뜨리면(undefined) 거부한다.
   * 공유 계정 다리는 영수증 일련번호 이상인 허용을 모두 이미 쓴 것으로 보고 뺀다(BAS가 탈출 영수증을 넘기지 않은 경우 대비,
   * 사용자 결정 2026-12-06 2차 4). 영수증 뒤부터 대체하는 위임장까지의 일련번호는 모두 탈출 전용이므로 공유 다리 허용이 하나씩 있어야 한다
   * (재봉인이 여러 번 이어져도 허용이 합쳐서 빠지게)
   */
  previousExitAllowance?: readonly ArbExitGrant[] | null;
}

export type ArbMandateCheckResult = { ok: true } | { ok: false; reasons: { code: ArbMandateFailure; detail: string }[] };

/**
 * 위임장 자체 검사(params 검사 포함). **승인·봉인 시점** 검사다(탈출 최종 만료가 지난 위임장은 새로 봉인하지 않는다).
 * 서명마다 어떤 종류를 서명할 수 있는지(진입·탈출·취소만)는 arbSigningPhase(위임장 단위)로 따로 판단한다.
 *
 * 위임장 두 종류(사용자 결정 2026-12-06):
 * - 새 예산: previous_serial null, entry enabled. 새 run_id·새 거래 전용 키라서 그 키의 일련번호는 처음(lastSerial null)이다.
 *   진입 가능 구간은 발급(승인) 시각부터 진입 만료(최대 7일)까지다. params.window.entry_start_s는 발급 시각과 같아야 한다(허용 오차 정책 값).
 *   금고의 실행 목록(runs)이 필수다: 활성 실행이 정책 한도(maxActiveRuns) 이상이거나 run_id를 이미 썼으면 거부한다.
 * - 재봉인(enclave 비정상 종료 뒤): previous_serial 있음, entry exit_only만. 대체하는 위임장과 run_id가 같아야 하고,
 *   거래소 현재 포지션과 같은 실행의 영수증(모든 다리)이 필수다(사용자 결정 2026-12-06 2차 5). 탈출 허용 수량은 전용 계정 다리는
 *   같은 방향 거래소 수량 이하, 공유 계정 다리는 min(영수증의 같은 (거래소, 마켓, 방향) 다리 진입 누적 − 탈출 누적 − 손절 예약
 *   − 영수증 일련번호 이상에서 금고가 승인한 탈출 허용 합, 같은 방향 거래소 수량) 이하다(사용자 결정 B·A, 2차 2·4).
 *   영수증에서 공유이던 다리를 전용으로 바꾸면 거부한다. 탈출 최종 만료는 대체하는 위임장보다 늘릴 수 없다.
 *   다리 구성은 원래 위임장과 대조하지 않는다(사용자 결정 2026-12-06: 금고가 거래소 포지션을 보고 새로 정한다).
 *
 * 일련번호: lastSerial은 이 거래 전용 키(운용 계정)로 이미 본 최신 값이다(재부팅 뒤 null). 빠뜨리면 거부한다.
 * lastSerial이 있으면 새 위임장은 그것을 대체한다고 밝혀야 한다(previous_serial === lastSerial).
 * 발급 시각이 nowS보다 허용 오차를 넘어 미래인 위임장은 거부한다.
 */
export function checkArbMandate(m: ArbMandate, ctx: ArbMandateCheckContext): ArbMandateCheckResult {
  const policy = ctx.policy ?? ARB_POLICY;
  const reasons: { code: ArbMandateFailure; detail: string }[] = [];
  const fail = (code: ArbMandateFailure, detail: string) => reasons.push({ code, detail });

  if (m.mode !== ctx.mode) fail("mode_mismatch", `${m.mode} ≠ ${ctx.mode}`);

  // 일련번호
  if (m.previous_serial !== null && m.previous_serial >= m.serial) fail("serial_not_increasing", `${m.previous_serial} → ${m.serial}`);
  // 재봉인은 대체하는 위임장의 바로 다음 일련번호만(같은 실행의 위임장 사슬에 빈 번호가 없어야 탈출 허용 기록 누락을 가린다)
  else if (m.previous_serial !== null && m.serial !== m.previous_serial + 1) fail("serial_not_increasing", `${m.previous_serial} → ${m.serial} (not consecutive)`);
  if (ctx.lastSerial === undefined) fail("serial_not_increasing", "last serial not given");
  else if (ctx.lastSerial !== null) {
    if (m.serial <= ctx.lastSerial) fail("serial_not_increasing", `${m.serial} ≤ ${ctx.lastSerial}`);
    if (m.previous_serial !== ctx.lastSerial) fail("serial_not_increasing", `previous ${m.previous_serial} ≠ last ${ctx.lastSerial}`);
  }

  // 종류: 재봉인은 탈출 전용만, 새 예산은 previous_serial null만
  if (m.previous_serial !== null && m.entry !== "exit_only") fail("reseal_must_be_exit_only", `previous ${m.previous_serial}, entry ${m.entry}`);
  if (m.previous_serial === null && m.entry === "exit_only") fail("exit_allowance_mismatch", "exit_only without previous serial");
  if ((m.entry === "exit_only") !== (m.exit_qty_allowance !== null)) fail("exit_allowance_mismatch", m.entry);
  else if (m.exit_qty_allowance !== null) checkExitAllowance(m, m.exit_qty_allowance, ctx, fail);

  // 새 예산: 활성 실행이 없고(정책 한도 미만) run_id가 처음이어야 한다
  if (m.entry === "enabled") {
    const runs = ctx.runs;
    if (!runs || !Array.isArray(runs.active) || !Array.isArray(runs.used)) fail("active_run_exists", "run registry not given");
    else {
      if (runs.active.length >= policy.maxActiveRuns) fail("active_run_exists", `${runs.active.length} active ≥ ${policy.maxActiveRuns}`);
      if (runs.used.includes(m.run_id) || runs.active.includes(m.run_id)) fail("run_id_reused", m.run_id);
    }
  }

  // 시각
  const w = m.params.window;
  if (typeof ctx.nowS !== "number" || !Number.isSafeInteger(ctx.nowS)) fail("expired", "now not given");
  else {
    if (ctx.nowS >= w.exit_expires_s) fail("expired", `${ctx.nowS} ≥ ${w.exit_expires_s}`);
    if (m.issued_at_s > ctx.nowS + policy.clockSkewSec) fail("issued_in_future", `${m.issued_at_s} > ${ctx.nowS} + ${policy.clockSkewSec}`);
  }
  if (m.issued_at_s >= w.exit_expires_s) fail("issued_after_exit", `${m.issued_at_s}`);
  // 진입 시작을 늦추는 필드는 두지 않는다: 새 예산 위임장의 진입 시작은 발급 시각이다(재봉인은 진입하지 않으므로 보지 않는다)
  if (m.entry === "enabled" && Math.abs(w.entry_start_s - m.issued_at_s) > policy.clockSkewSec) {
    fail("entry_start_not_issued_at", `${w.entry_start_s} vs ${m.issued_at_s}`);
  }

  const p = checkArbParams(m.params, ctx);
  if (!p.ok) reasons.push(...p.reasons);
  return reasons.length ? { ok: false, reasons } : { ok: true };
}

const isCanonical = (q: unknown): q is string => CanonicalDecimal.safeParse(q).success;

const isPosition = (p: unknown): p is ArbExchangePosition => {
  if (!p || typeof p !== "object") return false;
  const { side, qty } = p as ArbExchangePosition;
  if (!isCanonical(qty)) return false;
  if (side === "flat") return qty === "0";
  return side === "long" || side === "short";
};

const isReceiptLeg = (l: unknown): l is ArbUsageReceiptLeg => {
  if (!l || typeof l !== "object") return false;
  const x = l as ArbUsageReceiptLeg;
  return (
    typeof x.venue === "string" &&
    typeof x.market === "string" &&
    (x.side === "long" || x.side === "short") &&
    (x.account_scope === "dedicated" || x.account_scope === "shared") &&
    isCanonical(x.entry_qty) &&
    isCanonical(x.exit_qty) &&
    isCanonical(x.stop_reserved_qty) &&
    (x.baseline_trigger === null || (isCanonical(x.baseline_trigger) && /[1-9]/.test(x.baseline_trigger))) &&
    UsdcAmount.safeParse(x.spent_notional_usdc).success &&
    // 반환 누적은 Phoenix 다리에만 있다(다른 거래소 다리에 있으면 받지 않는다, 리뷰 2회차)
    (x.fee_returned_lamports === undefined ||
      (isFeeReturnedLamports(x.fee_returned_lamports) && (PHOENIX_VENUES as readonly string[]).includes(String(x.venue)))) &&
    receiptStopsUsable(x.stop_orders, x.stop_reserved_qty, x.account_scope === "shared" ? x.entry_qty : null)
  );
};

const STOP_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * 손절 ID 목록: 길이 상한, ID 모양·중복 없음, 처음 수량 > 0, 남은 예약 ≤ 처음 수량, 남은 예약 합 ≤ stop_reserved_qty.
 * 청산 쌍 누적이 있으면 남은 예약 = 처음 수량 − 청산 쌍 누적이어야 한다(예약은 탈출 쌍에서만 줄고 준 만큼 그 ID의 청산 쌍 누적이 는다).
 * 공유 계정 다리는 처음 수량 합 ≤ 진입 누적도 본다(목록이 부풀면 재서명 수량이 커져 개인 포지션 감소가 고지값을 넘을 수 있다).
 * 공유 다리 손절은 진입마다 그 진입 수량이고, 탈출 쌍은 예약만 옮기므로 처음 수량 합은 진입 누적을 넘지 않는다.
 * 전용 계정 다리의 손절 수량은 보낸 진입 누적이라 이 검사를 하지 않는다. 목록이 없으면(예전 영수증) 이어받을 ID가 없다
 */
function receiptStopsUsable(stops: unknown, reserved: string, entryCap: string | null): boolean {
  if (stops === undefined) return true;
  if (!Array.isArray(stops) || stops.length > MAX_RECEIPT_STOPS) return false;
  const ids = new Set<string>();
  let sum = 0n;
  let firsts = 0n;
  for (const s of stops) {
    if (!s || typeof s !== "object") return false;
    const { client_order_id: id, qty, reserved_qty: r, paired_qty: p, trigger } = s as ArbReceiptStop;
    if (trigger !== undefined && (!isCanonical(trigger) || !/[1-9]/.test(trigger))) return false;
    if (typeof id !== "string" || !STOP_ID.test(id) || ids.has(id)) return false;
    if (!isCanonical(qty) || !/[1-9]/.test(qty) || !isCanonical(r) || compareDecimal(r, qty) > 0) return false;
    if (p !== undefined && (!isCanonical(p) || decimalToUnits(qty) - decimalToUnits(p) !== decimalToUnits(r))) return false;
    ids.add(id);
    sum += decimalToUnits(r);
    firsts += decimalToUnits(qty);
  }
  if (entryCap !== null && firsts > decimalToUnits(entryCap)) return false;
  return sum <= decimalToUnits(reserved);
}

/** 한 손절 ID는 한 다리에만 있다(이슈 #81 리뷰: 다른 다리의 주문 ID를 이 다리 키로 다시 서명하지 않게) */
function stopIdsDisjoint(legs: readonly ArbUsageReceiptLeg[]): boolean {
  const seen = new Set<string>();
  for (const l of legs) {
    for (const s of l.stop_orders ?? []) {
      if (seen.has(s.client_order_id)) return false;
      seen.add(s.client_order_id);
    }
  }
  return true;
}

const isGrant = (g: unknown): g is ArbExitGrant => {
  if (!g || typeof g !== "object") return false;
  const x = g as ArbExitGrant;
  return (
    Number.isSafeInteger(x.serial) &&
    x.serial >= 0 &&
    typeof x.venue === "string" &&
    typeof x.market === "string" &&
    (x.side === "long" || x.side === "short") &&
    isCanonical(x.qty)
  );
};
/** 금고 기록 탈출 허용 목록 길이 상한(재봉인 연쇄가 이보다 길면 거부) */
const MAX_EXIT_GRANTS = 64;

/** 재봉인(exit_only)의 실행·기간·탈출 허용 수량 검사 */
function checkExitAllowance(
  m: ArbMandate,
  allowance: readonly [string, string],
  ctx: ArbMandateCheckContext,
  fail: (code: ArbMandateFailure, detail: string) => void,
): void {
  if (typeof ctx.previousRunId !== "string") fail("reseal_run_mismatch", "previous run id not given");
  else if (ctx.previousRunId !== m.run_id) fail("reseal_run_mismatch", `${m.run_id} ≠ ${ctx.previousRunId}`);

  const prevExit = ctx.previousExitExpiresS;
  if (typeof prevExit !== "number" || !Number.isSafeInteger(prevExit)) fail("exit_window_extended", "previous exit expiry not given");
  else if (m.params.window.exit_expires_s > prevExit) fail("exit_window_extended", `${m.params.window.exit_expires_s} > ${prevExit}`);

  const r = ctx.lastReceipt;
  const receiptUsable =
    !!r &&
    r.run_id === m.run_id &&
    Number.isSafeInteger(r.serial) &&
    m.previous_serial !== null &&
    r.serial <= m.previous_serial &&
    Array.isArray(r.legs) &&
    r.legs.length === 2 &&
    r.legs.every(isReceiptLeg) &&
    stopIdsDisjoint(r.legs);
  // 탈출 전용 재봉인은 다리 종류와 상관없이 같은 실행의 영수증이 필수다(빠지면 공유→전용 변경 검사를 건너뛰게 된다)
  if (!receiptUsable) fail("reseal_receipt_required", "no usable receipt of this run");
  const positions = ctx.exchangePositions;
  const positionsUsable = Array.isArray(positions) && positions.length === 2 && positions.every(isPosition);
  if (!positionsUsable) fail("exit_allowance_over_position", "no exchange position");
  // 승인한 탈출 허용(금고 기록). null = 탈출 전용 위임장을 승인한 적 없음. undefined·모양 오류·같은 (일련번호, 다리) 중복은 거부
  const rawGrants = ctx.previousExitAllowance;
  const grants: readonly ArbExitGrant[] = rawGrants === null ? [] : Array.isArray(rawGrants) ? rawGrants : [];
  const grantKey = (g: { serial: number; venue: string; market: string; side: string }) => `${g.serial}\u0000${g.venue}\u0000${g.market}\u0000${g.side}`;
  const grantsUsable =
    (rawGrants === null || (Array.isArray(rawGrants) && rawGrants.length <= MAX_EXIT_GRANTS && rawGrants.every(isGrant))) &&
    new Set(grants.map(grantKey)).size === grants.length;
  if (!grantsUsable) fail("exit_allowance_over_receipt", "exit allowance record not given or malformed");

  m.params.legs.forEach((leg, i) => {
    const q = allowance[i]!;
    if (positionsUsable) {
      const pos = positions[i]!;
      // 방향이 다른 포지션(공유 계정의 개인 포지션 등)은 이 다리의 탈출 근거가 되지 못한다
      const qty = pos.side === leg.side ? pos.qty : "0";
      if (compareDecimal(q, qty) > 0) fail("exit_allowance_over_position", `leg${i}: ${q} > ${qty} (${pos.side})`);
    }
    // 영수증은 순서가 아니라 (거래소, 마켓, 방향)으로 짝짓는다
    const rl = receiptUsable ? r.legs.find((x) => x.venue === leg.venue && x.market === leg.market && x.side === leg.side) : undefined;
    if (receiptUsable && !rl) fail("reseal_receipt_required", `leg${i}: no receipt leg of this run for ${leg.venue}/${leg.market}/${leg.side}`);
    // 원래 공유 계정이던 다리를 재봉인에서 전용으로 바꾸면 영수증 상한을 건너뛰게 되므로 거부한다
    if (rl && rl.account_scope === "shared" && leg.account_scope !== "shared") {
      fail("account_scope_changed", `leg${i}: shared → ${leg.account_scope}`);
    }
    if (leg.account_scope === "shared" && rl && grantsUsable && m.previous_serial !== null) {
      // 거래소는 실행 몫과 개인 몫을 구분하지 못하므로 공유 계정은 영수증 값도 넘지 못한다.
      // 남은 감소 예산 = 진입 누적 − 탈출 누적 − 손절 예약 − 영수증 일련번호 이상에서 승인한 탈출 허용 합(음수면 0).
      // 승인한 허용은 BAS가 탈출 영수증을 금고에 넘기지 않았을 수 있으므로 다 쓴 것으로 본다
      // (영수증 일련번호의 허용은 영수증 탈출 누적과 겹칠 수 있어 이중으로 빼는 막는 쪽)
      const mine = grants.filter((g) => g.venue === leg.venue && g.market === leg.market && g.side === leg.side && g.serial >= r!.serial && g.serial <= m.previous_serial!);
      // 영수증 뒤 ~ 대체하는 위임장의 일련번호는 모두 탈출 전용 위임장이다: 하나라도 기록이 빠지면 거부
      for (let s = r!.serial + 1; s <= m.previous_serial; s++) {
        if (!mine.some((g) => g.serial === s)) {
          fail("exit_allowance_over_receipt", `leg${i}: exit allowance of serial ${s} not given`);
          return;
        }
      }
      const granted = mine.reduce((a, g) => a + decimalToUnits(g.qty), 0n);
      const used = decimalToUnits(rl.exit_qty) + decimalToUnits(rl.stop_reserved_qty) + granted;
      const entry = decimalToUnits(rl.entry_qty);
      const room = entry > used ? entry - used : 0n;
      if (decimalToUnits(q) > room) {
        fail(
          "exit_allowance_over_receipt",
          `leg${i}: ${q} > ${unitsToDecimal(room)} (entry ${rl.entry_qty} − exit ${rl.exit_qty} − stop ${rl.stop_reserved_qty} − granted ${unitsToDecimal(granted)})`,
        );
      }
    }
  });
}

/**
 * 위임장 단위 서명 구간. params의 기간(arbParamsPhase)에 위임장 종류를 겹친다:
 * exit_only(재봉인) 위임장은 진입 기간 안이어도 진입을 서명하지 않는다("entry" → "exit_only").
 * enclave는 이 함수를 쓴다(params만 보는 arbParamsPhase를 직접 쓰지 않는다).
 */
export function arbSigningPhase(m: Pick<ArbMandate, "entry" | "params">, nowS: number, policy: Readonly<ArbPolicy> = ARB_POLICY): ArbSigningPhase {
  const phase = arbParamsPhase(m.params, nowS, policy);
  if (m.entry !== "enabled" && (phase === "entry" || phase === "not_started")) return "exit_only";
  return phase;
}

const KEY = /^[a-z][a-z0-9_]*$/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** 정규 JSON 문자열. 규칙은 파일 머리말. 규칙 밖 값은 예외를 던진다 */
export function canonicalJson(v: unknown): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error(`canonical json: only safe integers (${v})`);
    return Object.is(v, -0) ? "0" : String(v);
  }
  if (typeof v === "string") {
    if (LONE_SURROGATE.test(v)) throw new Error("canonical json: lone surrogate");
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) {
    if (Object.keys(v).length !== v.length) throw new Error("canonical json: sparse array or extra array keys");
    return `[${v.map(canonicalJson).join(",")}]`;
  }
  if (typeof v === "object") {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) throw new Error("canonical json: plain objects only");
    const keys = Object.keys(v).sort();
    return `{${keys
      .map((k) => {
        if (!KEY.test(k)) throw new Error(`canonical json: key ${JSON.stringify(k)}`);
        return `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`;
      })
      .join(",")}}`;
  }
  throw new Error(`canonical json: unsupported ${typeof v}`);
}

// ── 실제 CEX 다리의 실행 주문 ID(docs/cex-live-contract.md, Bybit orderLinkId·MEXC externalOid) ─────────

/**
 * 실제 CEX 다리(bybit·bybit-testnet·mexc)의 실행 주문 ID. BAS가 만들고 enclave가 같은 해석으로 확인한다.
 *   "r" + 실행 해시 14자(sha256(run_id) 16진 앞 14자, 서버 arbOrderPrefix와 같은 접두어) + 종류("o" 주문, "s" 손절)
 *   + 위임장 일련번호(36진 소문자 4자리, 최대 1,679,615) + 꼬리(BAS가 고름, [0-9a-z] 1~12자)
 * 최대 32자, 소문자 영숫자뿐이다: MEXC externalOid 상한 32자(문서 오류 2030 "Max. 32"), Bybit orderLinkId 상한 36자·영숫자·"-"·"_" 안.
 * 서버 감시(arbOrderPrefix 접두어 비교)가 그대로 이 실행의 주문으로 고른다. 종류 자리가 있어 주문 ID를 손절 ID로(거꾸로도) 쓰지 못한다.
 */
export type CexRunCidKind = "order" | "stop";
export interface CexRunCidFields {
  /** sha256(run_id) 16진 앞 14자(소문자, shared arbRunHash) */
  runHash: string;
  serial: number;
  kind: CexRunCidKind;
  /** [0-9a-z] 1~12자 */
  tail: string;
}
export const CEX_RUN_CID_MAX_SERIAL = 36 ** 4 - 1;
const CEX_CID = /^r([0-9a-f]{14})([os])([0-9a-z]{4})([0-9a-z]{1,12})$/;

export function cexRunClientOrderId(f: CexRunCidFields): string {
  if (!/^[0-9a-f]{14}$/.test(f.runHash)) throw new Error("cex cid: runHash must be 14 lowercase hex digits");
  if (!Number.isSafeInteger(f.serial) || f.serial < 1 || f.serial > CEX_RUN_CID_MAX_SERIAL) throw new Error("cex cid: serial out of range");
  if (!/^[0-9a-z]{1,12}$/.test(f.tail)) throw new Error("cex cid: tail must be 1-12 of [0-9a-z]");
  return `r${f.runHash}${f.kind === "order" ? "o" : "s"}${f.serial.toString(36).padStart(4, "0")}${f.tail}`;
}

/** 실제 CEX 실행 주문 ID 해석. 형식이 아니면 null(대문자는 받지 않는다: enclave가 서명한 문자열이 거래소에 그대로 간다) */
export function parseCexRunClientOrderId(cid: unknown): CexRunCidFields | null {
  if (typeof cid !== "string") return null;
  const m = CEX_CID.exec(cid);
  if (!m) return null;
  const serial = parseInt(m[3]!, 36);
  if (serial < 1) return null;
  return { runHash: m[1]!, serial, kind: m[2] === "o" ? "order" : "stop", tail: m[4]! };
}

const enc = new TextEncoder();

/** 위임장을 검증(parse)한 뒤 정규 바이트로 만든다. 모양이 틀리면 예외 */
export function serializeArbMandate(m: ArbMandateInput): Uint8Array<ArrayBuffer> {
  return enc.encode(canonicalJson(ArbMandate.parse(m)));
}

/** 정규 바이트의 SHA-256(hex). 금고 화면·journey·enclave 영수증에서 위임장을 가리키는 값 */
export async function arbMandateDigestHex(m: ArbMandateInput, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<string> {
  const bytes = serializeArbMandate(m);
  return toHex(await subtle.digest("SHA-256", bytes));
}
