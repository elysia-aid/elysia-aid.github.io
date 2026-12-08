import { CanonicalDecimal, arbCleanupMismatch, decimalToUnits, type ArbCleanupInfo, type ArbCleanupMismatch } from "@elysia-aid/shared";
import { t } from "../i18n/index.js";

/**
 * 아비트리지 "남은 다리 정리"에서 사람이 이 금고에 넣은 체결 수량 기록(이슈 #170 운영 리뷰 중간, 리뷰 반영).
 * 서버가 승인 요청에 붙인 정리 정보(arb_cleanup)는 서버가 주장하는 값일 뿐이므로, 금고는 정리를 요청할 때 넣은 수량을
 * 서버가 돌려준 승인 ID로 이 기기에 남기고, 승인 검토에서 그 기록과 주문 수량(params)을 대조한다.
 * - 기록이 있는 승인: 정리 정보가 있어야 하고, 주문 수량 = 정보의 확인 수량 = 이 기기에 넣은 수량이어야 서명한다.
 * - 기록이 없는데 정리 정보가 붙은 승인: 이 기기에서 요청한 정리가 아니므로 서명하지 않는다(막는 쪽).
 * 비밀값이 아니다(승인 ID·거래소·수량). 하루가 지난 기록은 지운다. 저장소를 못 쓰면 기록이 없으므로 정리 승인이 막힌다(막는 쪽).
 */
export interface CleanupRecord {
  approval_id: string;
  venue: "pacifica" | "phoenix";
  filled_size: string;
  at_ms: number;
}

export interface CleanupRecords {
  get(approvalId: string): CleanupRecord | null;
  put(r: CleanupRecord): void;
}

const KEY = "aid.arbCleanupRecords";
const TTL_MS = 24 * 3600_000;
const MAX = 50;

function load(): CleanupRecord[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? (v.filter((x) => x && typeof x === "object" && typeof (x as CleanupRecord).approval_id === "string") as CleanupRecord[]) : [];
  } catch {
    return [];
  }
}

export function localCleanupRecords(now: () => number = Date.now): CleanupRecords {
  return {
    get(id) {
      const r = load().find((x) => x.approval_id === id);
      return r && now() - r.at_ms < TTL_MS && CanonicalDecimal.safeParse(r.filled_size).success ? r : null;
    },
    put(r) {
      try {
        const keep = load().filter((x) => x.approval_id !== r.approval_id && now() - x.at_ms < TTL_MS);
        localStorage.setItem(KEY, JSON.stringify([...keep, r].slice(-MAX)));
      } catch {
        /* 저장 못 하면 승인 검토에서 막힌다(막는 쪽) */
      }
    },
  };
}

/** 메모리 기록(시험·미리보기용) */
export function memoryCleanupRecords(): CleanupRecords & { all: CleanupRecord[] } {
  const all: CleanupRecord[] = [];
  return {
    all,
    get: (id) => all.find((x) => x.approval_id === id) ?? null,
    put: (r) => void all.push(r),
  };
}

export type CleanupCheck = ArbCleanupMismatch | "no_record" | "info_missing" | "differs_from_input";

/**
 * 승인 검토용 대조. 정리와 상관없는 보통 주문(기록도 정보도 없음)은 null.
 * size·reduceOnly는 서명할 params 값이다.
 */
export function checkCleanup(
  approvalId: string,
  info: ArbCleanupInfo | undefined,
  order: { size: string; reduce_only: boolean },
  records: CleanupRecords,
): CleanupCheck | null {
  const rec = records.get(approvalId);
  if (!rec && !info) return null;
  if (!rec) return "no_record";
  if (!info) return "info_missing";
  const mm = arbCleanupMismatch(info, order);
  if (mm) return mm;
  if (decimalToUnits(rec.filled_size) !== decimalToUnits(order.size)) return "differs_from_input";
  return null;
}

/**
 * 승인 화면 줄: 진입 쌍이면 "정리 수량 = 이 금고에 넣은 체결 수량 X (다리 수량 Y 중)",
 * 닫기 쌍이면 "다시 낼 닫기 수량 = 이 금고에 넣은 남은 수량 X (다리 수량 Y 중)". 정리 정보가 없으면 줄이 없다.
 * X는 이 기기의 기록 값(없으면 서버 값, 그때는 검토가 막는다), Y는 서버가 붙인 다리 수량이다
 */
export function cleanupLines(approvalId: string, info: ArbCleanupInfo | undefined, unit: string, records: CleanupRecords): [string, string][] {
  if (!info) return [];
  const filled = records.get(approvalId)?.filled_size ?? info.filled_size;
  const vars = { filled, leg: info.leg_size, unit };
  return info.pair_kind === "close"
    ? [[t("arbp.cleanupLine.labelClose"), t("arbp.cleanupLine.valueClose", vars)]]
    : [[t("arbp.cleanupLine.label"), t("arbp.cleanupLine.value", vars)]];
}

/**
 * 사람이 넣은 수량을 정규 10진수로(앞뒤 공백, 끝자리 0, ".5"·"1." 표기). 숫자 모양이 아니면 null.
 * 예: " 0.20 " → "0.2", ".5" → "0.5", "1." → "1", "007" → "7"
 */
export function normalizeSizeInput(s: string): string | null {
  const v = s.trim();
  if (!/^\d*\.?\d*$/.test(v) || !/\d/.test(v)) return null;
  let [int = "", frac = ""] = v.split(".");
  int = int.replace(/^0+(?=\d)/, "") || "0";
  frac = frac.replace(/0+$/, "");
  const out = frac ? `${int}.${frac}` : int;
  return CanonicalDecimal.safeParse(out).success ? out : null;
}
