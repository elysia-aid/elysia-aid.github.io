import { b64u, randomBytes } from "./b64.js";
import type { StoredSigningKey } from "./store.js";
import { t } from "./i18n/index.js";

export type VaultExchange = NonNullable<StoredSigningKey["exchange"]>;

/** 거래소별 서명 알고리즘: MEXC = HMAC-SHA256(hex), 업비트 = HMAC-SHA512(JWT HS512) */
export const SIGNING_ALG = { mexc: "HMAC-SHA256", upbit: "HMAC-SHA512" } as const satisfies Record<VaultExchange, NonNullable<StoredSigningKey["alg"]>>;

/** 저장된 키의 거래소·알고리즘. 칸이 없는 기존 키는 MEXC(HMAC-SHA256)다 */
export function keyKind(k: Pick<StoredSigningKey, "exchange" | "alg">): { exchange: VaultExchange; alg: NonNullable<StoredSigningKey["alg"]> } {
  return { exchange: k.exchange ?? "mexc", alg: k.alg ?? "HMAC-SHA256" };
}

/**
 * 실행 키 시크릿 → 추출 불가 HMAC CryptoKey(#2). 시크릿 문자열이 JS에 나타나는 것은 입력(또는 v1 이전) 순간뿐이다.
 * 호출자는 이 함수를 부른 뒤 시크릿을 들고 있지 않는다. 거래소·알고리즘을 키와 함께 기록한다.
 */
export async function newSigningKey(secret: string, now = new Date(), exchange: VaultExchange = "mexc"): Promise<StoredSigningKey> {
  if (!secret) throw new Error(t("onb.err.emptySecret"));
  const alg = SIGNING_ALG[exchange];
  const hash = alg === "HMAC-SHA512" ? "SHA-512" : "SHA-256";
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash }, false, ["sign"]);
  return { id: b64u(randomBytes(16)), key, created_at: now.toISOString(), exchange, alg };
}
