import { PHANTOM_SESSION_MAX_CHARS, PhantomRedirectParams, PhantomRequestId, base58Decode, base58Encode, isSolanaPubkey } from "@elysia-aid/shared";
import { base58DecodeLong, decryptPhantomPayload, encryptPhantomPayload, phantomSharedKey } from "./phantom-crypto.js";
import { t } from "../i18n/index.js";

/**
 * Phantom 딥링크 규약(이슈 #104). 문서: https://docs.phantom.com/phantom-deeplinks (2026-12-07에 읽음)
 *
 * - 주소: https://phantom.com/ul/v1/<method> (phantom.app은 예전 주소, 문서가 phantom.com으로 바꾸라고 함)
 * - connect: app_url, dapp_encryption_public_key, redirect_link, cluster → 응답 phantom_encryption_public_key, nonce, data{public_key, session}
 * - signTransaction: dapp_encryption_public_key, nonce, redirect_link, payload{transaction, session} → 응답 nonce, data{transaction}
 * - disconnect: dapp_encryption_public_key, nonce, redirect_link, payload{session} → 응답 값 없음
 * - 오류: errorCode, errorMessage
 * - Phantom 세션은 Phantom 쪽에서 만료되지 않는다. 금고가 따로 만료를 둔다(phantom-session.ts).
 *
 * 이 모듈은 URL과 응답만 다룬다. 비밀키·세션 보관(패스키 봉투), 요청 기록, 트랜잭션 비교는 phantom-session.ts·phantom-flow.ts가 한다.
 * - signMessage(#152 Pacifica agent 키 등록·해지): dapp_encryption_public_key, nonce, redirect_link, payload{message(base58), session, display}
 *   → 응답 nonce, data{signature(base58)}. 문서: https://docs.phantom.com/phantom-deeplinks/provider-methods/signmessage (2026-12-08에 읽음).
 *   문서는 서명 대상 바이트를 밝히지 않는다. 금고는 보낸 UTF-8 바이트 그대로에 대한 Ed25519 서명인지 계정 공개키로 검증하고, 아니면 쓰지 않는다.
 * signAllTransactions는 지금 쓰는 곳이 없어 만들지 않았다.
 */

export const PHANTOM_UL_BASE = "https://phantom.com/ul/v1/";
export const PHANTOM_CLUSTER = "mainnet-beta";
/** redirect_link에 붙이는 요청 ID 쿼리 이름(Phantom은 이 뒤에 응답 쿼리를 덧붙인다) */
export const PHANTOM_REQUEST_PARAM = "phantom_req";

export type PhantomMethod = "connect" | "signTransaction" | "signMessage" | "disconnect";

/** Phantom이 오류로 돌려보낸 경우 */
export class PhantomError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** 요청 ID: 32바이트 무작위 base64url(추측 불가, 서버 중계의 열쇠) */
export function newPhantomRequestId(): string {
  const b = crypto.getRandomValues(new Uint8Array(32));
  let s = "";
  for (const c of b) s += String.fromCharCode(c);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Phantom이 돌려보낼 금고 주소. base는 금고 출처+경로(조각·쿼리 없이) */
export function phantomRedirectLink(base: string, requestId: string): string {
  if (!PhantomRequestId.safeParse(requestId).success) throw new Error(t("phx.dl.badRequestId"));
  const u = new URL(base);
  if (u.protocol !== "https:" && u.hostname !== "localhost" && u.hostname !== "127.0.0.1") throw new Error(t("phx.dl.https"));
  u.search = "";
  u.hash = "";
  u.searchParams.set(PHANTOM_REQUEST_PARAM, requestId);
  return u.toString();
}

/** Android Phantom 앱 패키지 이름(Play 스토어 주소 id=app.phantom) */
export const PHANTOM_ANDROID_PACKAGE = "app.phantom";

/**
 * Phantom 앱을 여는 주소(#119, 피드백 9). Android에서는 https 유니버설 링크를 페이지 이동으로 열면 앱이 아니라 Phantom 웹 페이지(→ Play 스토어)로
 * 빠질 수 있어, 같은 https 주소를 Chrome intent(`intent://…#Intent;scheme=https;package=app.phantom;end`)로 연다.
 * 앱이 있으면 앱이 그 https 주소를 받고, 없을 때만 Chrome이 Play 스토어를 연다(fallback 주소를 두지 않는다).
 * 내용(쿼리)은 그대로다: 암호화된 payload·공개키·redirect_link만 들어 있다. Android가 아니거나 Phantom 딥링크 주소가 아니면 그대로 돌려준다.
 * kind는 안내용 기기 판별(guide.ts deviceKind)이다. 잘못 판별해도 열리는 앱이 바뀔 뿐 서명 검사는 같다.
 */
export function phantomLaunchUrl(url: string, kind: "ios" | "android" | "desktop"): string {
  if (kind !== "android") return url;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  if (u.protocol !== "https:" || u.host !== new URL(PHANTOM_UL_BASE).host || !u.pathname.startsWith(new URL(PHANTOM_UL_BASE).pathname) || u.hash) return url;
  return `intent://${u.host}${u.pathname}${u.search}#Intent;scheme=https;package=${PHANTOM_ANDROID_PACKAGE};end`;
}

export function phantomConnectUrl(o: { dappPublicKey: Uint8Array; appUrl: string; redirectLink: string }): string {
  const q = new URLSearchParams({
    app_url: o.appUrl,
    dapp_encryption_public_key: base58Encode(o.dappPublicKey),
    redirect_link: o.redirectLink,
    cluster: PHANTOM_CLUSTER,
  });
  return `${PHANTOM_UL_BASE}connect?${q}`;
}

/** 암호화된 payload를 담은 요청 URL. 돌려준 nonce는 이 요청의 nonce(응답 nonce와 같으면 거부하려고 기록한다) */
export function phantomEncryptedUrl(
  method: "signTransaction" | "signMessage" | "disconnect",
  o: { dappPublicKey: Uint8Array; sharedKey: Uint8Array; redirectLink: string; payload: Record<string, unknown> },
): { url: string; nonce: string } {
  const { nonce, payload } = encryptPhantomPayload(o.payload, o.sharedKey);
  const q = new URLSearchParams({ dapp_encryption_public_key: base58Encode(o.dappPublicKey), nonce, redirect_link: o.redirectLink, payload });
  return { url: `${PHANTOM_UL_BASE}${method}?${q}`, nonce };
}

/** 서명 칸이 빈 트랜잭션을 Phantom signTransaction 요청으로 */
export function phantomSignTransactionUrl(o: { dappPublicKey: Uint8Array; sharedKey: Uint8Array; session: string; redirectLink: string; transaction: Uint8Array }) {
  return phantomEncryptedUrl("signTransaction", { ...o, payload: { transaction: base58Encode(o.transaction), session: o.session } });
}

/** 금고가 만든 문자열(UTF-8)을 Phantom signMessage 요청으로(#152). 문자열 그대로 보이게 display=utf8 */
export function phantomSignMessageUrl(o: { dappPublicKey: Uint8Array; sharedKey: Uint8Array; session: string; redirectLink: string; message: string }) {
  return phantomEncryptedUrl("signMessage", { ...o, payload: { message: base58Encode(new TextEncoder().encode(o.message)), session: o.session, display: "utf8" } });
}

export function phantomDisconnectUrl(o: { dappPublicKey: Uint8Array; sharedKey: Uint8Array; session: string; redirectLink: string }) {
  return phantomEncryptedUrl("disconnect", { ...o, payload: { session: o.session } });
}

const KNOWN = ["phantom_encryption_public_key", "nonce", "data", "errorCode", "errorMessage"] as const;

/**
 * 돌아온 주소의 쿼리에서 요청 ID와 Phantom 응답 값을 읽는다. 요청 ID가 없거나 모양이 다르면 null.
 * 아는 이름만 꺼내고(다른 쿼리는 버린다) shared 스키마로 길이·글자를 검사한다. 오류 문구는 제어 문자를 지운다.
 */
export function readPhantomRedirect(search: string): { requestId: string; params: PhantomRedirectParams } | null {
  const q = new URLSearchParams(search);
  const id = PhantomRequestId.safeParse(q.get(PHANTOM_REQUEST_PARAM));
  if (!id.success) return null;
  const raw: Record<string, string> = {};
  for (const k of KNOWN) {
    const v = q.get(k);
    if (v !== null) raw[k] = k === "errorMessage" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200) : v;
  }
  const p = PhantomRedirectParams.safeParse(raw);
  return p.success ? { requestId: id.data, params: p.data } : null;
}

function throwIfError(params: PhantomRedirectParams): void {
  if ("errorCode" in params) {
    // 오류 문구(errorMessage)는 보여 주지 않는다: 중계 맡기기로 누구나 넣을 수 있는 값이라 금고 화면에 그대로 띄우지 않는다(코드만)
    const why = params.errorCode === "4001" ? t("phx.dl.declined") : t("phx.dl.errCode", { code: params.errorCode });
    throw new PhantomError(params.errorCode, why);
  }
}

function encrypted(params: PhantomRedirectParams): { nonce: string; data: string; phantom_encryption_public_key?: string } {
  throwIfError(params);
  if (!("data" in params) || typeof params.data !== "string" || typeof params.nonce !== "string") throw new Error(t("phx.dl.noValue"));
  return { nonce: params.nonce, data: params.data, ...(params.phantom_encryption_public_key ? { phantom_encryption_public_key: params.phantom_encryption_public_key } : {}) };
}

/**
 * 응답 nonce 검사: 24바이트이고, 이 요청에 금고가 쓴 nonce와 다르고, 이미 받은 응답의 nonce가 아니어야 한다.
 * (같은 공유 키로 예전 응답을 다시 넣는 것을 막는다. 트랜잭션 비교가 최종 관문이고 이것은 앞단 검사다)
 */
export function checkResponseNonce(nonce: string, requestNonce: string | null, seen: readonly string[]): void {
  let n: Uint8Array;
  try {
    n = base58Decode(nonce);
  } catch {
    throw new Error(t("phx.dl.nonceBad"));
  }
  if (n.length !== 24) throw new Error(t("phx.dl.nonceLen"));
  if (nonce === requestNonce) throw new Error(t("phx.dl.nonceSame"));
  if (seen.includes(nonce)) throw new Error(t("phx.dl.seen"));
}

export interface ConnectResult {
  address: string;
  session: string;
  phantomPublicKey: string;
  sharedKey: Uint8Array;
}

/** connect 응답: Phantom 공개키로 공유 키를 만들고 풀어 지갑 주소·세션을 꺼낸다 */
export function decodeConnectResponse(params: PhantomRedirectParams, dappSecretKey: Uint8Array): ConnectResult {
  const p = encrypted(params);
  if (!p.phantom_encryption_public_key) throw new Error(t("phx.dl.noPubKey"));
  let pk: Uint8Array;
  try {
    pk = base58Decode(p.phantom_encryption_public_key);
  } catch {
    throw new Error(t("phx.dl.badPubKey"));
  }
  const sharedKey = phantomSharedKey(pk, dappSecretKey);
  const body = decryptPhantomPayload(p.data, p.nonce, sharedKey) as { public_key?: unknown; session?: unknown } | null;
  if (!body || typeof body !== "object" || !isSolanaPubkey(body.public_key)) throw new Error(t("phx.dl.noAddress"));
  if (typeof body.session !== "string" || body.session.length < 10 || body.session.length > PHANTOM_SESSION_MAX_CHARS ||!/^[1-9A-HJ-NP-Za-km-z]+$/.test(body.session)) {
    throw new Error(t("phx.dl.badSession"));
  }
  return { address: body.public_key, session: body.session, phantomPublicKey: p.phantom_encryption_public_key, sharedKey };
}

/** signTransaction 응답: 서명된 직렬화 트랜잭션 바이트(검증 전 — main-wallet.ts walletTransactionSignature로 검사한다) */
export function decodeSignTransactionResponse(params: PhantomRedirectParams, sharedKey: Uint8Array): Uint8Array {
  const p = encrypted(params);
  const body = decryptPhantomPayload(p.data, p.nonce, sharedKey) as { transaction?: unknown } | null;
  if (!body || typeof body !== "object" || typeof body.transaction !== "string" || body.transaction.length > 2000) throw new Error(t("phx.dl.noTx"));
  try {
    return base58DecodeLong(body.transaction, 2000);
  } catch {
    throw new Error(t("phx.dl.badTx"));
  }
}

/** signMessage 응답: 서명(base58, 64바이트). 검증 전이다 — 부르는 쪽이 금고가 만든 메시지와 계정 공개키로 검증한다 */
export function decodeSignMessageResponse(params: PhantomRedirectParams, sharedKey: Uint8Array): string {
  const p = encrypted(params);
  const body = decryptPhantomPayload(p.data, p.nonce, sharedKey) as { signature?: unknown } | null;
  if (!body || typeof body !== "object" || typeof body.signature !== "string" || body.signature.length > 100) throw new Error(t("phx.dl.noSig"));
  let sig: Uint8Array;
  try {
    sig = base58Decode(body.signature);
  } catch {
    throw new Error(t("phx.dl.noSig"));
  }
  if (sig.length !== 64) throw new Error(t("phx.dl.noSig"));
  return body.signature;
}

/** disconnect 응답: 값이 없으면 성공 */
export function checkDisconnectResponse(params: PhantomRedirectParams): void {
  throwIfError(params);
}
