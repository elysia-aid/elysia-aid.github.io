import { canonicalJson, type ArbUsageReceiptLeg } from "@elysia-aid/shared";
import { hexToBytes } from "@elysia-aid/shared/enclave";

/**
 * 사용량 영수증 검증(이슈 #131 할 일 2). enclave가 이번 부팅 서명 키(증명에 묶인 키)로 canonicalJson(receipt)에 서명한 것만 받는다.
 * 서명 공개키는 봉인할 때 증명 관문을 통과한 SealTarget에서 저장해 둔 값만 쓴다(BAS·서버가 준 키를 쓰지 않는다).
 * 철회 확인 응답도 같은 키로 서명하므로 형식(format)을 먼저 본다.
 */

export const RECEIPT_FORMAT = "elysia-aid.arb-usage-receipt";

export interface VerifiedReceipt {
  run_id: string;
  serial: number;
  boot_id: string;
  seq: number;
  issued_at_s: number;
  legs: [ArbUsageReceiptLeg, ArbUsageReceiptLeg];
}

const ECDSA_KEY = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;
const enc = new TextEncoder();

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const DEC = /^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$/;
const isDec = (v: unknown): v is string => typeof v === "string" && v.length <= 64 && DEC.test(v);

/**
 * 화면·재봉인 계산이 쓰는 칸만 모양을 본다(정규 10진수·방향·계정 범위). 세부 규칙(손절 ID 목록 등)은
 * 재봉인 때 checkArbMandate가 다시 검사한다.
 */
export function isReceiptLegShape(v: unknown): v is ArbUsageReceiptLeg {
  if (!isObj(v)) return false;
  return (
    typeof v.venue === "string" &&
    v.venue.length <= 64 &&
    typeof v.market === "string" &&
    v.market.length <= 64 &&
    (v.side === "long" || v.side === "short") &&
    (v.account_scope === "dedicated" || v.account_scope === "shared") &&
    isDec(v.entry_qty) &&
    isDec(v.exit_qty) &&
    isDec(v.stop_reserved_qty) &&
    (v.baseline_trigger === null || isDec(v.baseline_trigger)) &&
    typeof v.spent_notional_usdc === "string" &&
    (v.fee_returned_lamports === undefined || (typeof v.fee_returned_lamports === "string" && /^(0|[1-9][0-9]{0,19})$/.test(v.fee_returned_lamports))) &&
    (v.stop_orders === undefined || (Array.isArray(v.stop_orders) && v.stop_orders.length <= 64 && v.stop_orders.every(isObj)))
  );
}

/** 서명·형식·실행·부팅이 맞는 영수증만 돌려준다. 아니면 null */
export async function verifyUsageReceipt(
  signPublicJwk: JsonWebKey,
  signed: unknown,
  expected: { run_id: string; boot_id: string },
): Promise<VerifiedReceipt | null> {
  if (!isObj(signed) || !isObj(signed.receipt) || typeof signed.signature !== "string" || !/^[0-9a-f]{128}$/.test(signed.signature)) return null;
  const r = signed.receipt;
  if (r.format !== RECEIPT_FORMAT || r.version !== 1) return null;
  if (r.run_id !== expected.run_id || r.boot_id !== expected.boot_id) return null;
  if (!Number.isSafeInteger(r.serial) || !Number.isSafeInteger(r.seq) || !Number.isSafeInteger(r.issued_at_s)) return null;
  const legs = r.legs;
  if (!Array.isArray(legs) || legs.length !== 2) return null;
  const [l0, l1] = legs as unknown[];
  if (!isReceiptLegShape(l0) || !isReceiptLegShape(l1)) return null;
  try {
    const key = await crypto.subtle.importKey("jwk", signPublicJwk, ECDSA_KEY, false, ["verify"]);
    const ok = await crypto.subtle.verify(SIGN, key, new Uint8Array(hexToBytes(signed.signature)), enc.encode(canonicalJson(r)));
    if (!ok) return null;
  } catch {
    return null;
  }
  return {
    run_id: r.run_id as string,
    serial: r.serial as number,
    boot_id: r.boot_id as string,
    seq: r.seq as number,
    issued_at_s: r.issued_at_s as number,
    legs: [l0, l1],
  };
}

/** 봉인 묶음 check.last_receipt 모양(SealedBundle의 엄격한 다리 형식에 맞춰 칸만 옮긴다) */
export function receiptForCheck(r: VerifiedReceipt): { run_id: string; serial: number; legs: [ArbUsageReceiptLeg, ArbUsageReceiptLeg] } {
  const leg = (l: ArbUsageReceiptLeg): ArbUsageReceiptLeg => ({
    venue: l.venue,
    market: l.market,
    side: l.side,
    account_scope: l.account_scope,
    entry_qty: l.entry_qty,
    exit_qty: l.exit_qty,
    stop_reserved_qty: l.stop_reserved_qty,
    ...(l.stop_orders !== undefined ? { stop_orders: l.stop_orders.map((s) => ({ ...s })) } : {}),
    baseline_trigger: l.baseline_trigger,
    spent_notional_usdc: l.spent_notional_usdc,
    ...(l.fee_returned_lamports !== undefined ? { fee_returned_lamports: l.fee_returned_lamports } : {}),
  });
  return { run_id: r.run_id, serial: r.serial, legs: [leg(r.legs[0]), leg(r.legs[1])] };
}
