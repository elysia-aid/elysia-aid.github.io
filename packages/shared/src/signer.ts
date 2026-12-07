import { toHex, upbitQueryHash } from "./query.js";

/**
 * 거래소 서명. 금고(브라우저)와 테스트(Node)에서 같은 WebCrypto API로 동작한다.
 * 거래소마다 ExchangeSigner를 따로 구현한다(MEXC: HMAC-SHA256 hex, 업비트: HS512 JWT).
 */
export interface ExchangeSigner {
  readonly exchange: string;
  /** 서명 대상 문자열 → 거래소가 요구하는 서명 문자열 */
  sign(payload: string): Promise<string>;
}

const enc = new TextEncoder();

/** MEXC Spot API v3: signature = 소문자 hex(HMAC-SHA256(secretKey, totalParams)). legacy signQuery()와 같다. */
export class MexcSigner implements ExchangeSigner {
  readonly exchange = "mexc";

  private constructor(
    private readonly key: CryptoKey,
    private readonly subtle: SubtleCrypto,
  ) {}

  /** 시크릿으로 추출 불가(non-extractable) HMAC 키를 만든다. 호출자는 이후 시크릿 문자열을 들고 있지 않는 것이 좋다. */
  static async fromSecret(secret: string, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<MexcSigner> {
    if (!secret) throw new Error("MexcSigner: empty secret");
    const key = await subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return new MexcSigner(key, subtle);
  }

  /**
   * 저장해 둔 추출 불가 HMAC-SHA256 키로 만든다(금고 #2: 시크릿 원본은 입력 순간 이후 다시 나오지 않는다).
   * 추출 가능한 키나 다른 알고리즘은 거부한다.
   */
  static fromKey(key: CryptoKey, subtle: SubtleCrypto = globalThis.crypto.subtle): MexcSigner {
    const alg = key.algorithm as { name?: string; hash?: { name?: string } };
    if (key.type !== "secret" || alg.name !== "HMAC" || alg.hash?.name !== "SHA-256") throw new Error("MexcSigner: not an HMAC-SHA256 key");
    if (key.extractable) throw new Error("MexcSigner: key must be non-extractable");
    if (!key.usages.includes("sign")) throw new Error("MexcSigner: key cannot sign");
    return new MexcSigner(key, subtle);
  }

  async sign(query: string): Promise<string> {
    return toHex(await this.subtle.sign("HMAC", this.key, enc.encode(query)));
  }

  toJSON(): { exchange: string } {
    return { exchange: this.exchange };
  }
}

// ── 업비트 JWT ─────────────────────────────────────────────────────────

/** base64url (패딩 없음). 브라우저에도 있는 btoa/atob만 쓴다 */
export function base64UrlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) throw new Error("base64url: invalid");
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const UPBIT_JWT_HEADER = { alg: "HS512", typ: "JWT" } as const;

export interface UpbitJwtPayload {
  access_key: string;
  nonce: string;
  query_hash: string;
  query_hash_alg: "SHA512";
}

/** UUID v4 (소문자) */
export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** JWT의 앞 두 조각. 키 순서가 고정된 JSON을 base64url로 만든다(서버 재검증이 같은 방식으로 다시 만들어 비교한다) */
export function upbitSigningInput(payload: UpbitJwtPayload): string {
  const p: UpbitJwtPayload = { access_key: payload.access_key, nonce: payload.nonce, query_hash: payload.query_hash, query_hash_alg: payload.query_hash_alg };
  return `${base64UrlEncode(enc.encode(JSON.stringify(UPBIT_JWT_HEADER)))}.${base64UrlEncode(enc.encode(JSON.stringify(p)))}`;
}

/**
 * 업비트: Authorization 값은 "Bearer " + JWT(HS512). JWT 서명 = HMAC-SHA512(secretKey, base64url(header) + "." + base64url(payload)).
 * 시크릿은 Base64 디코딩하지 않고 문자열 그대로 키로 쓴다(업비트 문서).
 */
export class UpbitSigner implements ExchangeSigner {
  readonly exchange = "upbit";

  private constructor(
    private readonly key: CryptoKey,
    private readonly subtle: SubtleCrypto,
  ) {}

  static async fromSecret(secret: string, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<UpbitSigner> {
    if (!secret) throw new Error("UpbitSigner: empty secret");
    const key = await subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
    return new UpbitSigner(key, subtle);
  }

  /** 저장해 둔 추출 불가 HMAC-SHA512 키로 만든다. 추출 가능한 키나 다른 알고리즘은 거부한다. */
  static fromKey(key: CryptoKey, subtle: SubtleCrypto = globalThis.crypto.subtle): UpbitSigner {
    const alg = key.algorithm as { name?: string; hash?: { name?: string } };
    if (key.type !== "secret" || alg.name !== "HMAC" || alg.hash?.name !== "SHA-512") throw new Error("UpbitSigner: not an HMAC-SHA512 key");
    if (key.extractable) throw new Error("UpbitSigner: key must be non-extractable");
    if (!key.usages.includes("sign")) throw new Error("UpbitSigner: key cannot sign");
    return new UpbitSigner(key, subtle);
  }

  /** JWT 서명 조각(base64url). payload는 upbitSigningInput()의 결과다 */
  async sign(signingInput: string): Promise<string> {
    return base64UrlEncode(new Uint8Array(await this.subtle.sign("HMAC", this.key, enc.encode(signingInput))));
  }

  /**
   * 정규 쿼리(buildUpbitQuery)로 JWT를 만든다. nonce는 요청마다 새 UUID v4.
   * Authorization 헤더에는 "Bearer " + 이 값을 쓴다(헤더 조립은 서버 어댑터가 한다).
   */
  async token(accessKey: string, query: string, nonce: string = globalThis.crypto.randomUUID()): Promise<string> {
    if (!accessKey) throw new Error("UpbitSigner: empty access key");
    if (!UUID_V4.test(nonce)) throw new Error("UpbitSigner: nonce must be a UUID v4");
    const input = upbitSigningInput({ access_key: accessKey, nonce, query_hash: await upbitQueryHash(query, this.subtle), query_hash_alg: "SHA512" });
    return `${input}.${await this.sign(input)}`;
  }

  /**
   * 파라미터가 없는 요청(예: 권한 탐침의 자산 조회 GET /v1/accounts)의 JWT. 업비트 규칙대로 query_hash를 넣지 않는다.
   * 주문·출금은 언제나 파라미터가 있으므로 token()을 쓴다.
   */
  async tokenWithoutQuery(accessKey: string, nonce: string = globalThis.crypto.randomUUID()): Promise<string> {
    if (!accessKey) throw new Error("UpbitSigner: empty access key");
    if (!UUID_V4.test(nonce)) throw new Error("UpbitSigner: nonce must be a UUID v4");
    const input = `${base64UrlEncode(enc.encode(JSON.stringify(UPBIT_JWT_HEADER)))}.${base64UrlEncode(enc.encode(JSON.stringify({ access_key: accessKey, nonce })))}`;
    return `${input}.${await this.sign(input)}`;
  }

  toJSON(): { exchange: string } {
    return { exchange: this.exchange };
  }
}
