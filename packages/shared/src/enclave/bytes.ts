/**
 * enclave 묶음 전용 바이트 변환(이슈 #136). enclave 이미지는 shared/src/enclave만 컴파일하므로 다른 shared 파일에 기대지 않는다.
 * 브라우저에서도 돌아야 하므로 Node 전용 API(Buffer)를 쓰지 않는다.
 */

const HEX_RE = /^(?:[0-9a-f]{2})*$/;

export function bytesToHex(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}

/** 소문자 hex만 받는다(같은 값이 두 가지로 쓰이지 않게) */
export function hexToBytes(hex: string): Uint8Array {
  if (!HEX_RE.test(hex)) throw new Error("hex: expected lowercase hex with even length");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const B64URL_RE = /^[A-Za-z0-9_-]*$/;

export function bytesToBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 3) {
    const n = (b[i]! << 16) | ((b[i + 1] ?? 0) << 8) | (b[i + 2] ?? 0);
    s += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]!;
    s += i + 1 < b.length ? B64[(n >> 6) & 63]! : "=";
    s += i + 2 < b.length ? B64[n & 63]! : "=";
  }
  return s;
}

function decode64(s: string): Uint8Array {
  const clean = s.replace(/=+$/, "");
  if (clean.length % 4 === 1) throw new Error("base64: invalid length");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let bits = 0;
  let acc = 0;
  let o = 0;
  for (const ch of clean) {
    const v = B64.indexOf(ch);
    if (v < 0) throw new Error("base64: invalid character");
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  // 남는 비트는 0이어야 한다(같은 바이트가 여러 문자열로 쓰이지 않게)
  if (bits > 0 && (acc & ((1 << bits) - 1)) !== 0) throw new Error("base64: non-canonical trailing bits");
  return out;
}

/** 표준 base64(패딩 필수, 정규형만) */
export function base64ToBytes(s: string): Uint8Array {
  if (!B64_RE.test(s)) throw new Error("base64: invalid encoding");
  return decode64(s);
}

/** base64url(패딩 없음, 정규형만). JWK 좌표용 */
export function base64UrlToBytes(s: string): Uint8Array {
  if (!B64URL_RE.test(s)) throw new Error("base64url: invalid encoding");
  return decode64(s.replace(/-/g, "+").replace(/_/g, "/"));
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}
