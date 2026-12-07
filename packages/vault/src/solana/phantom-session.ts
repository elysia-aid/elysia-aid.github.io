import { base58Decode, base58Encode, isSolanaPubkey } from "@elysia-aid/shared";
import { b64u, randomBytes, unb64u } from "../b64.js";
import type { PhoenixKeyBinding } from "../phoenix/sealed-key.js";
import { dappPublicKey, newDappKeyPair, phantomSharedKey } from "./phantom-crypto.js";

/**
 * Phantom 딥링크 세션을 **이 기기에만 있는 추출 불가 WebCrypto 키**로 봉인해 둔다(이슈 #104, #123에서 바꿈).
 *
 *   기기 봉인 키(AES-GCM 256, extractable=false, IndexedDB에 CryptoKey 그대로 보관, 생체 인증 없음)
 *   비밀 부분 { 딥링크 암호화용 X25519 비밀키, Phantom 암호화 공개키, Phantom session } → 암호문
 *
 * 예전(#104)에는 패스키 PRF 봉투에 넣어 Phantom 요청마다 생체 인증이 필요했다. 주문 하나에 지문이 여러 번 들어
 * (실거래 피드백 2026-12-08) 세션은 기기 키로 옮기고, 생체 인증은 **위임 키를 풀 때만** 한다. 이렇게 해도 되는 이유:
 * - 세션 비밀로 할 수 있는 일은 Phantom에 서명을 "요청"하는 것과 Phantom 응답을 여는 것뿐이다. 서명은 Phantom 앱에서 사람이 다시
 *   승인해야 되고, 메인 지갑 서명은 세션 비밀로 위조할 수 없다.
 * - 세션 비밀을 가진 쪽이 가짜 응답을 만들어도, 위임 키 서명 전에 금고가 다시 만든 메시지와의 비교(checkWalletAdditions)와
 *   메인 지갑 서명 검증에서 걸러진다. 서버도 같은 규칙으로 다시 검증한다.
 * - 봉인 키는 추출 불가라 저장소를 통째로 복사해 가도 다른 기기에서 풀 수 없다(이 기기의 이 출처 안에서만 쓸 수 있다).
 *
 * 그 밖의 규칙은 그대로다:
 * - 저장소에는 암호문과 공개 정보(지갑 주소, 우리 X25519 공개키, 상태, 만료)만 둔다. 공개 정보와 금고 레코드 헤더는 AAD로 묶어 바꾸면 풀리지 않는다.
 * - Phantom 세션은 Phantom 쪽에서 만료되지 않는다(문서). 금고가 따로 만료를 둔다: 연결 중 10분, 연결 뒤 7일.
 *   만료된 세션은 풀지 않는다(다시 연결). 해제(disconnect)하면 금고 기록을 먼저 지운다.
 * - 예전 형식(v1, 패스키 봉투)은 읽지 않는다: 다시 연결해야 한다.
 */

export const PHANTOM_SESSION_AAD_INFO = "elysia-aid/vault/phantom-session/v2";
export const PHANTOM_CONNECTING_TTL_MS = 10 * 60_000;
export const PHANTOM_SESSION_TTL_MS = 7 * 24 * 3_600_000;

const enc = new TextEncoder();
const dec = new TextDecoder();

export interface PhantomSessionPublic {
  id: string;
  /** connecting: connect 요청을 보낸 뒤 응답을 기다림. connected: 세션 있음 */
  state: "connecting" | "connected";
  /** 우리 X25519 공개키(base58) */
  dapp_public_key: string;
  /** 연결된 지갑 주소(base58). connecting이면 null */
  address: string | null;
  created_at: string;
  expires_at: string;
}

export interface SealedPhantomSecret {
  /** 2: 기기 봉인 키(#123). 1(패스키 봉투)은 더 읽지 않는다 */
  v: 2;
  iv: string;
  ct: string;
}

export interface StoredPhantomSession extends PhantomSessionPublic {
  sealed: SealedPhantomSecret;
}

interface Secret {
  dapp_secret_key: string;
  phantom_public_key?: string;
  session?: string;
}

/** 풀린 세션(서명 요청 한 번에 쓰고 버린다) */
export interface OpenedPhantomSession {
  pub: PhantomSessionPublic;
  dappSecretKey: Uint8Array;
  dappPublicKey: Uint8Array;
  /** connected일 때만 */
  sharedKey: Uint8Array | null;
  session: string | null;
}

/** 기기 봉인 키를 새로 만든다(추출 불가, 암호화·복호화만). 저장은 store.ts가 한다 */
export async function newPhantomSealKey(subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<CryptoKey> {
  return subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]) as Promise<CryptoKey>;
}

/** 봉인 키가 이 용도로 쓸 수 있는 모양인지(추출 불가 AES-GCM). 아니면 쓰지 않는다 */
export function checkPhantomSealKey(key: CryptoKey): void {
  if (key.extractable) throw new Error("Phantom 세션 봉인 키가 추출 불가가 아닙니다. 쓰지 않습니다.");
  if (key.algorithm.name !== "AES-GCM" || !key.usages.includes("encrypt") || !key.usages.includes("decrypt")) throw new Error("Phantom 세션 봉인 키 모양이 올바르지 않습니다.");
}

function aad(b: PhoenixKeyBinding, p: PhantomSessionPublic): Uint8Array<ArrayBuffer> {
  return enc.encode(JSON.stringify([PHANTOM_SESSION_AAD_INFO, b.user_id, b.credential_id, b.prf_salt, p.id, p.state, p.dapp_public_key, p.address, p.created_at, p.expires_at]));
}

async function seal(pub: PhantomSessionPublic, secret: Secret, key: CryptoKey, b: PhoenixKeyBinding, subtle: SubtleCrypto): Promise<StoredPhantomSession> {
  checkPhantomSealKey(key);
  const iv = randomBytes(12);
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(b, pub) }, key, enc.encode(JSON.stringify(secret)));
  return { ...pub, sealed: { v: 2, iv: b64u(iv), ct: b64u(ct) } };
}

/** connect 시작: 새 X25519 키쌍을 만들어 바로 봉인한다(비밀키는 봉인 밖에 저장하지 않는다) */
export async function newConnectingSession(key: CryptoKey, b: PhoenixKeyBinding, now: number, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<{ stored: StoredPhantomSession; dappPublicKey: Uint8Array }> {
  const kp = newDappKeyPair();
  const pub: PhantomSessionPublic = {
    id: b64u(randomBytes(16)),
    state: "connecting",
    dapp_public_key: base58Encode(kp.publicKey),
    address: null,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + PHANTOM_CONNECTING_TTL_MS).toISOString(),
  };
  const stored = await seal(pub, { dapp_secret_key: base58Encode(kp.secretKey) }, key, b, subtle);
  kp.secretKey.fill(0);
  return { stored, dappPublicKey: kp.publicKey };
}

/** connect 응답을 받은 뒤: 같은 X25519 키에 Phantom 공개키·세션을 더해 다시 봉인한다(만료 7일) */
export async function connectedSession(
  opened: OpenedPhantomSession,
  r: { address: string; session: string; phantomPublicKey: string },
  key: CryptoKey,
  b: PhoenixKeyBinding,
  now: number,
  subtle: SubtleCrypto = globalThis.crypto.subtle,
): Promise<StoredPhantomSession> {
  if (opened.pub.state !== "connecting") throw new Error("연결 중인 Phantom 세션이 아닙니다.");
  if (!isSolanaPubkey(r.address)) throw new Error("지갑 주소가 올바르지 않습니다.");
  const pub: PhantomSessionPublic = {
    ...opened.pub,
    state: "connected",
    address: r.address,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + PHANTOM_SESSION_TTL_MS).toISOString(),
  };
  return seal(pub, { dapp_secret_key: base58Encode(opened.dappSecretKey), phantom_public_key: r.phantomPublicKey, session: r.session }, key, b, subtle);
}

export function phantomSessionExpired(s: Pick<PhantomSessionPublic, "expires_at">, now: number): boolean {
  const t = Date.parse(s.expires_at);
  return !Number.isFinite(t) || t <= now;
}

/**
 * 봉인된 세션을 푼다. 만료됐거나, 다른 기기 봉인 키·다른 금고 레코드이거나, 공개 정보가 바뀌었으면 예외.
 * 풀린 X25519 비밀키가 저장된 공개키와 맞는지도 확인한다.
 */
export async function openPhantomSession(stored: StoredPhantomSession, key: CryptoKey, b: PhoenixKeyBinding, now: number, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<OpenedPhantomSession> {
  if (phantomSessionExpired(stored, now)) throw new Error(stored.state === "connecting" ? "Phantom 연결 요청이 만료됐습니다. 다시 연결하세요." : "Phantom 연결이 만료됐습니다. 다시 연결하세요.");
  if (stored.sealed.v !== 2) throw new Error("예전 방식으로 저장한 Phantom 연결입니다. 다시 연결하세요.");
  checkPhantomSealKey(key);
  const pub: PhantomSessionPublic = { id: stored.id, state: stored.state, dapp_public_key: stored.dapp_public_key, address: stored.address, created_at: stored.created_at, expires_at: stored.expires_at };
  let secret: Secret;
  try {
    const pt = await subtle.decrypt({ name: "AES-GCM", iv: unb64u(stored.sealed.iv), additionalData: aad(b, pub) }, key, unb64u(stored.sealed.ct));
    secret = JSON.parse(dec.decode(pt)) as Secret;
  } catch {
    throw new Error("Phantom 세션을 풀지 못했습니다(이 기기의 봉인 키가 다르거나 기록이 바뀌었습니다). 다시 연결하세요.");
  }
  const dappSecretKey = base58Decode(secret.dapp_secret_key);
  const dappPub = dappPublicKey(dappSecretKey);
  if (base58Encode(dappPub) !== pub.dapp_public_key) throw new Error("Phantom 세션 키가 기록과 다릅니다.");
  if (pub.state === "connected") {
    if (!secret.phantom_public_key || !secret.session || !pub.address) throw new Error("Phantom 세션 기록이 올바르지 않습니다.");
    return { pub, dappSecretKey, dappPublicKey: dappPub, sharedKey: phantomSharedKey(base58Decode(secret.phantom_public_key), dappSecretKey), session: secret.session };
  }
  return { pub, dappSecretKey, dappPublicKey: dappPub, sharedKey: null, session: null };
}

const B64U = /^[A-Za-z0-9_-]+$/;
/** 저장소에서 읽은 값 모양 검사(복호화 전). 예전 형식(v1, 패스키 봉투)은 없는 것으로 본다(다시 연결) */
export function isStoredPhantomSession(raw: unknown): raw is StoredPhantomSession {
  if (!raw || typeof raw !== "object") return false;
  const o = raw as Record<string, unknown>;
  const s = o.sealed as Record<string, unknown> | undefined;
  return (
    typeof o.id === "string" &&
    (o.state === "connecting" || o.state === "connected") &&
    typeof o.dapp_public_key === "string" &&
    (o.address === null || isSolanaPubkey(o.address)) &&
    (o.state === "connecting") === (o.address === null) &&
    typeof o.created_at === "string" &&
    typeof o.expires_at === "string" &&
    !!s &&
    s.v === 2 &&
    typeof s.iv === "string" &&
    B64U.test(s.iv) &&
    typeof s.ct === "string" &&
    B64U.test(s.ct)
  );
}
