import { bytesToHex } from "@elysia-aid/shared/enclave";
import { importPacificaSecret, isPhoenixVenue, type ArbVenue, type CexTradeKey } from "@elysia-aid/shared";
import { randomBytes } from "../b64.js";

/**
 * 다리별 거래 전용 키(이슈 #131 할 일 1, 규칙 1 예외 1). 계획 승인(생체 인증) 뒤에 금고가 새로 만든다.
 * - DEX 다리 키는 금고가 만든다: Phoenix 계열은 Ed25519 seed(위임 키, 공개키 = 수수료 지불자), 가상 거래소는 HMAC 비밀.
 * - 다리마다 다른 키, 실행마다 새 키다(같은 키를 두 실행에 봉인하지 않는다, enclave/ledger.ts).
 * - 평문 키는 봉인 묶음과 금고 봉투(패스키 암호화, plan/store.ts) 안에만 둔다. 화면·서버·로그로 내보내지 않는다.
 * 실제 거래소에 키를 등록하는 일(Phoenix 위임 등록·Pacifica agent 등록)은 E6·E8이다.
 * - CEX 다리(Bybit·MEXC)의 키는 금고가 만들지 않는다: 사용자가 거래소에서 만든 키를 승인 화면에 넣는다(plan/cex-keys.ts, legTradeKeys).
 */

export interface LegTradeKey {
  /** 32바이트 hex(봉인 묶음 trade_keys 형식) */
  hex: string;
  /** Ed25519 다리의 공개키(base58). HMAC 다리는 null */
  publicKey: string | null;
}

export async function newLegTradeKey(venue: ArbVenue): Promise<LegTradeKey> {
  const raw = randomBytes(32);
  try {
    const hex = bytesToHex(raw);
    if (isPhoenixVenue(venue)) {
      const s = await importPacificaSecret(raw);
      return { hex, publicKey: s.publicKey };
    }
    return { hex, publicKey: null };
  } finally {
    raw.fill(0);
  }
}

export async function newLegTradeKeys(venues: readonly [ArbVenue, ArbVenue]): Promise<[LegTradeKey, LegTradeKey]> {
  const a = await newLegTradeKey(venues[0]);
  let b = await newLegTradeKey(venues[1]);
  // 32바이트 난수라 사실상 없지만 두 다리가 같은 키가 되지 않게(막는 쪽)
  while (b.hex === a.hex) b = await newLegTradeKey(venues[1]);
  return [a, b];
}

/** 봉인 묶음에 넣는 다리 키: 금고가 만든 hex(DEX·가상 거래소) 또는 사용자가 넣은 CEX 키 */
export interface LegKey {
  key: string | CexTradeKey;
  /** Ed25519 다리의 공개키(base58). 그 밖은 null */
  publicKey: string | null;
}

/**
 * 다리 순서대로 키를 정한다: CEX 다리(cex[i]가 있음)는 사용자가 넣은 키를 그대로, 그 밖은 금고가 새로 만든다(newLegTradeKey, 예전과 같다).
 * 두 다리가 같은 키가 되지 않게 한다(CEX 키 두 개가 같은 API 키면 예외)
 */
export async function legTradeKeys(venues: readonly [ArbVenue, ArbVenue], cex: readonly [CexTradeKey | null, CexTradeKey | null]): Promise<[LegKey, LegKey]> {
  const make = async (i: 0 | 1): Promise<LegKey> => {
    const c = cex[i];
    if (c) return { key: c, publicKey: null };
    const k = await newLegTradeKey(venues[i]);
    return { key: k.hex, publicKey: k.publicKey };
  };
  const a = await make(0);
  let b = await make(1);
  if (typeof a.key !== "string" && typeof b.key !== "string" && a.key.api_key === b.key.api_key) throw new Error("each leg needs its own trade key");
  while (typeof b.key === "string" && b.key === a.key) b = await make(1);
  return [a, b];
}
