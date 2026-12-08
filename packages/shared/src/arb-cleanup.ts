import { z } from "zod";
import { CanonicalDecimal, decimalToUnits } from "./arb-decimal.js";

/**
 * 아비트리지 "남은 다리 정리" 단일 주문 승인에 붙는 정리 정보(이슈 #170 운영 리뷰 중간).
 * IOC 다리는 일부만 체결될 수 있으므로 정리 수량은 다리 수량이 아니라 **사람이 거래소 화면에서 확인한 체결 수량**이다.
 * 이 칸은 서명 값(params)이 아니라 금고 승인 화면 표시와 대조용이고, 서버가 주장하는 값이다. 금고는 이것만 믿지 않고
 * 정리를 요청할 때 사람이 넣은 수량을 이 기기에 남겨 params 수량과 대조한다(vault arb-pair/cleanup-record.ts).
 * arbCleanupMismatch는 params 수량이 filled_size와 같고 reduce-only이며 다리 수량 이하인지 본다. 서버도 만들기 전에 같은 함수로 검사한다.
 */
export const ArbCleanupInfo = z.strictObject({
  arb_id: z.string().min(1).max(80),
  /** 진입 쌍(open: 체결된 다리 정리)인지 닫기 쌍(close: 아직 닫히지 않은 수량만큼 닫기 다리를 다시 냄)인지. 화면 문구용 */
  pair_kind: z.enum(["open", "close"]),
  /** 그 쌍 다리의 원래 수량(기준 자산) */
  leg_size: CanonicalDecimal,
  /** 사람이 거래소에서 확인한 수량(진입 쌍: 체결 수량, 닫기 쌍: 아직 닫히지 않은 수량) = 정리 주문 수량 */
  filled_size: CanonicalDecimal,
});
export type ArbCleanupInfo = z.infer<typeof ArbCleanupInfo>;

export type ArbCleanupMismatch = "not_reduce_only" | "size_differs" | "zero" | "over_leg";

/** 정리 정보와 주문 값이 맞지 않는 이유(맞으면 null). 금고는 이유가 있으면 서명하지 않는다 */
export function arbCleanupMismatch(info: ArbCleanupInfo, order: { size: string; reduce_only: boolean }): ArbCleanupMismatch | null {
  if (!order.reduce_only) return "not_reduce_only";
  const filled = decimalToUnits(info.filled_size);
  if (filled <= 0n) return "zero";
  if (filled > decimalToUnits(info.leg_size)) return "over_leg";
  if (decimalToUnits(order.size) !== filled) return "size_differs";
  return null;
}
