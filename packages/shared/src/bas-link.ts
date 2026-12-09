import { ENCLAVE_MAX_REQUEST_BYTES, ENCLAVE_MAX_RESPONSE_BYTES } from "./enclave/wire.js";

/**
 * 서버 ↔ 실행 서버(BAS) 계획 연결의 경로와 호출자 인증(이슈 #183, 자동 실행 E10).
 *
 * 서버(Railway)는 BAS만 부르고, BAS가 부모 인스턴스의 루프백 enclave 중계(packages/enclave-host)를 부른다.
 * 서버와 BAS는 같은 32바이트 비밀(환경 변수로만 받는다)로 서로를 확인한다. enclave 중계의 토큰·응답 MAC과 같은 생각이다.
 *
 * - 요청: `x-bas-ts`(ms), `x-bas-nonce`(32바이트 hex), `x-bas-mac` = HMAC-SHA256(비밀, 요청 문자열)
 *   요청 문자열 = "elysia-aid.bas-link-request v1\n" + 메서드 + "\n" + 경로 + "\n" + ts + "\n" + nonce + "\n" + SHA-256(본문) hex
 *   BAS는 MAC·시각 허용 폭(BAS_LINK_MAX_SKEW_MS)·nonce 재사용을 확인하고, 하나라도 틀리면 401(MAC 없음)으로 답한다.
 * - 응답: `x-bas-mac` = HMAC-SHA256(비밀, "elysia-aid.bas-link-response v1\n" + 요청 nonce + "\n" + 상태 코드 + "\n" + SHA-256(본문) hex)
 *   서버는 응답 MAC이 맞아야 상태 코드·본문을 믿는다(같은 주소를 가로챈 다른 서버의 응답을 받지 않는다).
 * - TLS 종단 방식(인바운드 포트·터널 등)은 운영 단계(2단계)에서 정한다. 이 인증은 전송 방식과 상관없이 같다.
 * - 이것은 BAS 호출자 확인이다. enclave는 호출자를 믿지 않고 봉인 묶음의 위임장 범위로만 판단한다(규칙 1·2).
 *   비밀은 로그·응답에 남기지 않는다(규칙 9). 이 파일은 브라우저에서도 돌 수 있게 WebCrypto만 쓴다.
 */

export const BAS_LINK_PATHS = {
  drafts: "/v1/plan/drafts",
  decline: "/v1/plan/decline",
  open: "/v1/plan/open",
  status: "/v1/plan/status",
  end: "/v1/plan/end",
  feeReturn: "/v1/plan/fee-return",
  /** 서버 EnclaveLink용 enclave 중계 통과 경로(boot_info·attest·receipt·revoke만) */
  enclave: "/v1/enclave",
} as const;

export const BAS_LINK_HEADERS = { ts: "x-bas-ts", nonce: "x-bas-nonce", mac: "x-bas-mac" } as const;

/** 공유 비밀 길이(바이트). 환경 변수에는 64자리 소문자 hex로 넣는다 */
export const BAS_LINK_SECRET_BYTES = 32;
/** 요청 시각 허용 폭(ms). 이 폭 안의 nonce는 다시 받지 않는다 */
export const BAS_LINK_MAX_SKEW_MS = 60_000;
/** 요청 본문 상한: open(봉인 묶음 1 MiB) + JSON 겉봉 여유 */
export const BAS_LINK_MAX_REQUEST_BYTES = ENCLAVE_MAX_REQUEST_BYTES + 16 * 1024;
/** 응답 본문 상한: enclave 응답(256 KiB) + 상태 사본 여유 */
export const BAS_LINK_MAX_RESPONSE_BYTES = ENCLAVE_MAX_RESPONSE_BYTES + 64 * 1024;

const REQUEST_DOMAIN = "elysia-aid.bas-link-request v1";
const RESPONSE_DOMAIN = "elysia-aid.bas-link-response v1";
const HEX64 = /^[0-9a-f]{64}$/;

const enc = new TextEncoder();
const toHex = (b: ArrayBuffer | Uint8Array) => Array.from(b instanceof Uint8Array ? b : new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");

/** 비밀 hex(64자리 소문자) → 바이트. 형식이 틀리면 null(값은 문구에 넣지 않는다) */
export function parseBasLinkSecret(hex: string | undefined): Uint8Array | null {
  if (hex === undefined || !HEX64.test(hex)) return null;
  const out = new Uint8Array(BAS_LINK_SECRET_BYTES);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  // 모두 같은 바이트(예: 0으로 채운 자리표시)는 비밀로 받지 않는다
  if (out.every((b) => b === out[0])) return null;
  return out;
}

export function isBasLinkNonce(v: unknown): v is string {
  return typeof v === "string" && HEX64.test(v);
}

async function hmacHex(secret: Uint8Array, message: string, subtle: SubtleCrypto): Promise<string> {
  const key = await subtle.importKey("raw", Uint8Array.from(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await subtle.sign("HMAC", key, enc.encode(message)));
}

async function sha256Hex(body: Uint8Array, subtle: SubtleCrypto): Promise<string> {
  return toHex(await subtle.digest("SHA-256", Uint8Array.from(body)));
}

export interface BasLinkRequestFields {
  method: string;
  /** 쿼리 없는 경로(BAS_LINK_PATHS 값) */
  path: string;
  ts: number;
  nonce: string;
  body: Uint8Array;
}

export async function basLinkRequestMac(secret: Uint8Array, f: BasLinkRequestFields, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<string> {
  if (!Number.isSafeInteger(f.ts) || f.ts < 0) throw new Error("bas link ts must be a non-negative integer");
  if (!isBasLinkNonce(f.nonce)) throw new Error("bas link nonce must be 32 bytes hex");
  if (/[\r\n]/.test(f.method + f.path)) throw new Error("bas link method and path must not contain line breaks");
  return hmacHex(secret, [REQUEST_DOMAIN, f.method.toUpperCase(), f.path, String(f.ts), f.nonce, await sha256Hex(f.body, subtle)].join("\n"), subtle);
}

export async function basLinkResponseMac(secret: Uint8Array, f: { nonce: string; status: number; body: Uint8Array }, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<string> {
  if (!isBasLinkNonce(f.nonce)) throw new Error("bas link nonce must be 32 bytes hex");
  if (!Number.isInteger(f.status) || f.status < 100 || f.status > 599) throw new Error("bas link status must be an HTTP status");
  return hmacHex(secret, [RESPONSE_DOMAIN, f.nonce, String(f.status), await sha256Hex(f.body, subtle)].join("\n"), subtle);
}

/** MAC hex 비교(길이가 같으면 내용과 상관없이 같은 시간). 형식이 틀리면 false */
export function sameBasLinkMac(got: unknown, want: string): boolean {
  if (typeof got !== "string" || !HEX64.test(got) || !HEX64.test(want)) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= got.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}
