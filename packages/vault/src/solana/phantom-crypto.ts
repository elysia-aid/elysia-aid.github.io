import { x25519 } from "@noble/curves/ed25519";
import { hsalsa, xsalsa20poly1305 } from "@noble/ciphers/salsa.js";
import { PHANTOM_DATA_MAX_CHARS, base58Encode } from "@elysia-aid/shared";

/**
 * Phantom 딥링크 암호화(이슈 #104). Phantom 문서(docs.phantom.com/phantom-deeplinks/encryption)는 "x25519 키쌍의 Diffie-Hellman으로 만든
 * 대칭 키"라고만 적고, 공식 예제는 TweetNaCl `box`를 쓴다. 그래서 TweetNaCl과 같은 바이트를 만든다:
 *
 *   공유 키 = box.before(상대 공개키, 내 비밀키) = HSalsa20(key = X25519(내 비밀키, 상대 공개키), nonce = 0×16, 상수 "expand 32-byte k")
 *   암호문   = box.after(평문, nonce 24바이트, 공유 키) = XSalsa20-Poly1305 (= secretbox, 출력 = 태그 16바이트 ‖ 암호문)
 *
 * - X25519는 금고가 이미 쓰는 @noble/curves(1.2.0), XSalsa20-Poly1305·HSalsa20은 새로 넣은 @noble/ciphers(2.4.0, 의존성 0)다.
 * - nonce는 요청마다 새 24바이트 무작위다(XSalsa20은 무작위 nonce가 안전하다).
 * - 모든 값은 base58로 주고받는다(Phantom 규약).
 * - 공유 키·비밀키는 이 모듈이 저장하지 않는다. 저장은 패스키 봉투 안에만 한다(phantom-session.ts).
 */

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_INDEX = new Map([...B58_ALPHABET].map((c, i) => [c, i]));

/**
 * 긴 base58 해독(Phantom 암호문·서명된 트랜잭션, 수천 자). shared base58Decode는 키·서명용으로 128자까지만 받으므로 따로 둔다.
 * maxLen을 넘거나 base58 글자가 아니면 예외.
 */
export function base58DecodeLong(s: string, maxLen = PHANTOM_DATA_MAX_CHARS): Uint8Array {
  if (typeof s !== "string" || s.length === 0 || s.length > maxLen) throw new Error("base58: invalid length");
  let zeros = 0;
  while (zeros < s.length && s[zeros] === "1") zeros++;
  const bytes: number[] = [];
  for (let i = zeros; i < s.length; i++) {
    const v = B58_INDEX.get(s[i]!);
    if (v === undefined) throw new Error("base58: invalid character");
    let carry = v;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j]! * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = new Uint8Array(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[zeros + i] = bytes[bytes.length - 1 - i]!;
  return out;
}

const SIGMA = Uint32Array.of(0x61707865, 0x3320646e, 0x79622d32, 0x6b206574);
const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

function toWords(b: Uint8Array): Uint32Array {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return Uint32Array.from({ length: b.length / 4 }, (_, i) => v.getUint32(i * 4, true));
}

function fromWords(w: Uint32Array): Uint8Array {
  const out = new Uint8Array(w.length * 4);
  const v = new DataView(out.buffer);
  w.forEach((x, i) => v.setUint32(i * 4, x, true));
  return out;
}

export interface DappKeyPair {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
}

/** 새 X25519 키쌍(connect마다 새로 만든다 — Phantom 권장) */
export function newDappKeyPair(): DappKeyPair {
  const secretKey = crypto.getRandomValues(new Uint8Array(32));
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
}

export function dappPublicKey(secretKey: Uint8Array): Uint8Array {
  return x25519.getPublicKey(secretKey);
}

/** TweetNaCl box.before와 같은 공유 키. 상대 공개키가 이상해서 공유 비밀이 0이면 거부한다 */
export function phantomSharedKey(theirPublicKey: Uint8Array, mySecretKey: Uint8Array): Uint8Array {
  if (theirPublicKey.length !== 32 || mySecretKey.length !== 32) throw new Error("Phantom 암호 키 길이가 올바르지 않습니다.");
  let shared: Uint8Array;
  try {
    shared = x25519.getSharedSecret(mySecretKey, theirPublicKey);
  } catch {
    throw new Error("Phantom 공개키가 올바르지 않습니다.");
  }
  if (shared.every((b) => b === 0)) throw new Error("Phantom 공개키가 올바르지 않습니다.");
  const out = new Uint32Array(8);
  hsalsa(SIGMA, toWords(shared), new Uint32Array(4), out);
  return fromWords(out);
}

/** JSON 값을 공유 키로 암호화한다. 돌려준 nonce·payload는 base58 */
export function encryptPhantomPayload(value: unknown, sharedKey: Uint8Array, nonce: Uint8Array = crypto.getRandomValues(new Uint8Array(24))): { nonce: string; payload: string } {
  if (nonce.length !== 24) throw new Error("nonce는 24바이트입니다.");
  const ct = xsalsa20poly1305(sharedKey, nonce).encrypt(enc.encode(JSON.stringify(value)));
  return { nonce: base58Encode(nonce), payload: base58Encode(ct) };
}

/**
 * Phantom 응답(base58 data·nonce)을 공유 키로 풀어 JSON으로 읽는다.
 * 태그가 맞지 않으면(다른 키, 바뀐 암호문) 예외. 돌려준 값은 모양 검사 전이다.
 */
export function decryptPhantomPayload(data: string, nonce: string, sharedKey: Uint8Array): unknown {
  let n: Uint8Array;
  let ct: Uint8Array;
  try {
    n = base58DecodeLong(nonce, 64);
    ct = base58DecodeLong(data);
  } catch {
    throw new Error("Phantom 응답 형식이 올바르지 않습니다.");
  }
  if (n.length !== 24) throw new Error("Phantom 응답 nonce 길이가 올바르지 않습니다.");
  let pt: Uint8Array;
  try {
    pt = xsalsa20poly1305(sharedKey, n).decrypt(ct);
  } catch {
    throw new Error("Phantom 응답을 풀지 못했습니다(다른 세션의 응답이거나 바뀐 값입니다). 쓰지 않습니다.");
  }
  try {
    return JSON.parse(dec.decode(pt)) as unknown;
  } catch {
    throw new Error("Phantom 응답 내용이 JSON이 아닙니다.");
  }
}
