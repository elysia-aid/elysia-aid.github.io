import { canonicalJson } from "./arb-mandate.js";

/**
 * Pacifica(계정형 perp DEX) 서명 메시지 생성과 Ed25519 서명(이슈 #83, design-arb-solana S16·S17·S18).
 * 브라우저에서도 돈다: WebCrypto(Ed25519)와 TextEncoder만 쓴다(Node 전용 API 없음). 금고·가짜 enclave·테스트넷 어댑터가 함께 쓴다.
 *
 * 근거(공개 문서, 2026-12-06 확인):
 * - https://docs.pacifica.fi/api-documentation/api/signing/implementation
 *   메시지 = { type, timestamp(ms), expiry_window(ms), data }. 모든 단계의 키를 알파벳순으로 재귀 정렬하고, 공백 없는 JSON을
 *   UTF-8 바이트로 만들어 Ed25519로 서명한다. 서명은 base58. 요청 본문은 평평하게 펼친다(account·agent_wallet·signature·
 *   timestamp·expiry_window와 data 필드가 같은 단계). account·agent_wallet은 서명 대상이 아니다.
 * - https://docs.pacifica.fi/api-documentation/api/signing/operation-types (type 문자열과 경로)
 * - 공식 Python SDK(pacifica-fi/python-sdk common/utils.py)는 json.dumps(separators=(",", ":"))를 쓴다. 이 기본값은
 *   ASCII 밖 문자를 \uXXXX로 바꾸므로, 여기서는 문자열을 출력 가능한 ASCII로 제한해 두 구현의 바이트가 같게 한다.
 *
 * 메인넷 주소는 이 파일에 없다. 테스트넷 주소만 둔다(절대 규칙 11).
 */

/** 테스트넷 REST 기준 주소(문서 rest-api, SDK common/constants.py) */
export const PACIFICA_TESTNET_REST = "https://test-api.pacifica.fi/api/v1";
/** 테스트넷 WebSocket 주소(문서 websocket) */
export const PACIFICA_TESTNET_WS = "wss://test-ws.pacifica.fi/ws";

/** 서명하는 요청 종류와 REST 경로(기준 주소 뒤). 엔드포인트 표(무엇을 서명하는지)는 금고·enclave가 따로 정한다 */
export const PACIFICA_OPERATIONS = Object.freeze({
  create_order: "/orders/create",
  create_stop_order: "/orders/stop/create",
  cancel_order: "/orders/cancel",
  cancel_stop_order: "/orders/stop/cancel",
  withdraw: "/account/withdraw",
  transfer_funds: "/account/subaccount/transfer",
  // agent 키 등록·해지(이슈 #84가 쓴다, 사용자 결정 2026-12-06). 메인 지갑이 서명하고 data는 { agent_wallet } 하나다.
  // - bind_agent_wallet: 문서 operation-types 표("bind_agent_wallet" | /api/v1/agent/bind)와 SDK rest/api_agent_keys.py
  // - revoke_agent_wallet: 문서 표에는 없고 공식 SDK에만 있다(type "revoke_agent_wallet", POST /agent/revoke, data { agent_wallet }).
  //   https://github.com/pacifica-fi/python-sdk/blob/126ad9195369a2d1eaaa15cdecd577ca62c0f9c9/rest/api_agent_keys.py
  //   테스트넷 실측 전 미확인: #84에서 쓰기 전에 테스트넷에서 형식을 확정한다
  // 금고·enclave 엔드포인트 표에는 넣지 않는다: enclave는 등록·해지에 서명하지 않는다(메인 지갑 서명, 규칙 5)
  bind_agent_wallet: "/agent/bind",
  revoke_agent_wallet: "/agent/revoke",
} as const);
export type PacificaOperation = keyof typeof PACIFICA_OPERATIONS;

/**
 * 메인 지갑만 서명하는 종류(agent 키 등록·해지). data는 정확히 { agent_wallet: 32바이트 base58 공개키 }이고,
 * 본문에 머리 필드 agent_wallet(agent 서명 표시)를 따로 두지 않는다(SDK: 펼친 data의 agent_wallet이 곧 등록·해지 대상)
 */
export const PACIFICA_MAIN_WALLET_OPERATIONS: ReadonlySet<PacificaOperation> = new Set<PacificaOperation>(["bind_agent_wallet", "revoke_agent_wallet"]);

export interface PacificaHeader {
  type: PacificaOperation;
  /** 서명 시각(ms) */
  timestampMs: number;
  /** 서명 유효 시간(ms). 거래소는 timestamp + expiry_window가 지나면 거부한다(문서 error-codes "signature_expired") */
  expiryWindowMs: number;
}

/** 요청 본문 머리 필드. data에 같은 이름이 있으면 펼칠 때 덮어쓰므로 받지 않는다 */
const HEADER_KEYS = new Set(["type", "account", "agent_wallet", "signature", "timestamp", "expiry_window"]);
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

function checkValue(v: unknown, path: string): void {
  if (typeof v === "string") {
    if (!PRINTABLE_ASCII.test(v)) throw new Error(`pacifica message: ${path} must be printable ASCII`);
    return;
  }
  if (Array.isArray(v)) {
    v.forEach((x, i) => checkValue(x, `${path}[${i}]`));
    return;
  }
  if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      if (x === undefined) throw new Error(`pacifica message: ${path}.${k} is undefined (omit the key instead)`);
      checkValue(x, `${path}.${k}`);
    }
  }
  // 숫자·불리언·null은 canonicalJson이 검사한다(안전한 정수만)
}

function checkHeader(h: PacificaHeader): void {
  if (!Object.prototype.hasOwnProperty.call(PACIFICA_OPERATIONS, h.type)) throw new Error(`pacifica message: unknown type ${String(h.type)}`);
  if (!Number.isSafeInteger(h.timestampMs) || h.timestampMs <= 0) throw new Error("pacifica message: timestamp must be a positive integer (ms)");
  if (!Number.isSafeInteger(h.expiryWindowMs) || h.expiryWindowMs <= 0) throw new Error("pacifica message: expiry_window must be a positive integer (ms)");
}

/** 서명 대상 문자열(정렬·공백 없는 JSON). 규칙 밖 값은 예외를 던진다 */
export function pacificaMessage(h: PacificaHeader, data: Record<string, unknown>): string {
  checkHeader(h);
  if (PACIFICA_MAIN_WALLET_OPERATIONS.has(h.type)) {
    const keys = Object.keys(data);
    const aw = data.agent_wallet;
    if (keys.length !== 1 || keys[0] !== "agent_wallet" || typeof aw !== "string" || !isBase58(aw) || base58Decode(aw).length !== 32) {
      throw new Error(`pacifica message: ${h.type} data must be exactly { agent_wallet: 32-byte base58 public key }`);
    }
  } else {
    for (const k of Object.keys(data)) if (HEADER_KEYS.has(k)) throw new Error(`pacifica message: data key ${k} collides with a header field`);
  }
  checkValue(data, "data");
  return canonicalJson({ type: h.type, timestamp: h.timestampMs, expiry_window: h.expiryWindowMs, data });
}

/**
 * 거래소로 보내는 요청 본문(평평하게 펼침). agentWallet은 agent 키로 서명했을 때 그 공개키(base58), 메인 지갑 서명이면 null.
 * type은 본문에 넣지 않는다(경로가 정한다, 문서 예시와 같음).
 */
export function pacificaRequestBody(h: PacificaHeader, data: Record<string, unknown>, account: string, agentWallet: string | null, signature: string): Record<string, unknown> {
  pacificaMessage(h, data); // 같은 검사
  if (PACIFICA_MAIN_WALLET_OPERATIONS.has(h.type) && agentWallet !== null) throw new Error(`pacifica body: ${h.type} is signed by the main wallet only (agentWallet must be null)`);
  if (!isBase58(account) || (agentWallet !== null && !isBase58(agentWallet)) || !isBase58(signature)) throw new Error("pacifica body: account, agent_wallet and signature must be base58");
  const body: Record<string, unknown> = { account, signature, timestamp: h.timestampMs, expiry_window: h.expiryWindowMs, ...data };
  if (agentWallet !== null) body.agent_wallet = agentWallet;
  return body;
}

/** 서명 대상 문자열을 다시 읽어 머리와 data로 나눈다(테스트넷 어댑터가 enclave 결과를 본문으로 펼칠 때) */
export function parsePacificaMessage(message: string): { header: PacificaHeader; data: Record<string, unknown> } {
  const v = JSON.parse(message) as Record<string, unknown>;
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("pacifica message: not an object");
  const keys = Object.keys(v).sort().join(",");
  if (keys !== "data,expiry_window,timestamp,type") throw new Error("pacifica message: unexpected fields");
  const header: PacificaHeader = { type: v.type as PacificaOperation, timestampMs: v.timestamp as number, expiryWindowMs: v.expiry_window as number };
  const data = v.data as Record<string, unknown>;
  if (data === null || typeof data !== "object" || Array.isArray(data)) throw new Error("pacifica message: data is not an object");
  // 다시 만들어 같은 문자열인지 본다(정렬·공백·이스케이프가 다른 문자열은 받지 않는다)
  if (pacificaMessage(header, data) !== message) throw new Error("pacifica message: not in canonical form");
  return { header, data };
}

// ── base58(비트코인 알파벳) ─────────────────────────────────────────

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_MAP: Record<string, number> = Object.fromEntries([...B58].map((c, i) => [c, i]));

export function isBase58(s: unknown): s is string {
  return typeof s === "string" && s.length > 0 && s.length <= 128 && [...s].every((c) => c in B58_MAP);
}

export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits: number[] = [];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i]!;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j]! << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  return "1".repeat(zeros) + digits.reverse().map((d) => B58[d]).join("");
}

export function base58Decode(s: string): Uint8Array<ArrayBuffer> {
  if (!isBase58(s)) throw new Error("base58: invalid string");
  let zeros = 0;
  while (zeros < s.length && s[zeros] === "1") zeros++;
  const bytes: number[] = [];
  for (let i = zeros; i < s.length; i++) {
    let carry = B58_MAP[s[i]!]!;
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
  bytes.reverse().forEach((b, i) => (out[zeros + i] = b));
  return out;
}

// ── Ed25519 ───────────────────────────────────────────────────────

const ED25519 = { name: "Ed25519" } as const;
/** RFC 8410 PKCS#8 머리(Ed25519 개인키 32바이트 앞) */
const PKCS8_PREFIX = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);
const enc = new TextEncoder();

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export interface PacificaSigner {
  /** 서명 전용(내보낼 수 없는) 개인키 */
  readonly privateKey: CryptoKey;
  /** 공개키(base58) = Pacifica 계정 주소 또는 agent_wallet */
  readonly publicKey: string;
}

/**
 * Ed25519 비밀값을 서명 키로 가져온다. 32바이트(seed) 또는 64바이트(seed ‖ 공개키, Solana Keypair 형식)를 받는다.
 * 64바이트면 뒤 32바이트가 seed에서 나온 공개키와 같아야 한다. 돌려주는 개인키는 내보낼 수 없다.
 * 호출한 쪽은 넘긴 바이트를 다 쓴 뒤 0으로 지운다(이 함수는 복사본을 지운다).
 */
export async function importPacificaSecret(secret: Uint8Array, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<PacificaSigner> {
  if (secret.length !== 32 && secret.length !== 64) throw new Error("pacifica key: expected 32 or 64 bytes");
  const pkcs8 = new Uint8Array(PKCS8_PREFIX.length + 32);
  pkcs8.set(PKCS8_PREFIX);
  pkcs8.set(secret.subarray(0, 32), PKCS8_PREFIX.length);
  try {
    // 공개키를 얻으려고 한 번만 내보낼 수 있게 가져오고, 서명용은 내보낼 수 없게 다시 가져온다
    const tmp = await subtle.importKey("pkcs8", pkcs8, ED25519, true, ["sign"]);
    // 한계: JWK의 d(시드 base64url)가 잠깐 JS 문자열로 생긴다. 문자열은 0으로 지울 수 없다(GC에 맡김).
    // 공개키(x)만 쓰고 d는 어디에도 넘기지 않는다. 순수 JS 공개키 계산으로 바꿀지는 금고·enclave 실제 구현 때 정한다
    const jwk = await subtle.exportKey("jwk", tmp);
    if (typeof jwk.x !== "string") throw new Error("pacifica key: cannot derive public key");
    const pub = b64urlToBytes(jwk.x);
    jwk.d = undefined;
    if (secret.length === 64) {
      const given = secret.subarray(32);
      if (given.length !== pub.length || given.some((b, i) => b !== pub[i])) throw new Error("pacifica key: public half does not match the seed");
    }
    const privateKey = await subtle.importKey("pkcs8", pkcs8, ED25519, false, ["sign"]);
    return { privateKey, publicKey: base58Encode(pub) };
  } finally {
    pkcs8.fill(0);
  }
}

/** 서명 대상 문자열에 Ed25519로 서명한다. 서명은 base58 */
export async function signPacificaMessage(signer: Pick<PacificaSigner, "privateKey">, message: string, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<string> {
  const sig = await subtle.sign(ED25519, signer.privateKey, enc.encode(message));
  return base58Encode(new Uint8Array(sig));
}

/** 서명 검증(가짜 거래소·테스트용). 형식이 틀리면 false */
export async function verifyPacificaSignature(publicKey: string, message: string, signature: string, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<boolean> {
  try {
    const pub = base58Decode(publicKey);
    const sig = base58Decode(signature);
    if (pub.length !== 32 || sig.length !== 64) return false;
    const key = await subtle.importKey("raw", pub, ED25519, false, ["verify"]);
    return await subtle.verify(ED25519, key, sig, enc.encode(message));
  } catch {
    return false;
  }
}

// ── 실행 주문 ID(client_order_id, UUID) ─────────────────────────────

/**
 * Pacifica client_order_id는 완전한 UUID 문자열이어야 한다(문서 create-limit-order). 실행 표시(이슈 #74 결정 D2,
 * 서버 arbOrderPrefix = "r" + sha256(run_id) 16진 앞 14자)를 UUID 안에 담는다(사용자 결정 2026-12-06, 이슈 #83).
 *
 * 32자리 16진(대시 뺀 위치):
 *   0–11  실행 해시 앞 12자     12  버전 "8"(RFC 9562 사용자 정의 UUID)   13–14  실행 해시 뒤 2자
 *   15    종류: "1" 주문(진입·탈출), "2" 손절                            16  변형 "8"(RFC 9562)
 *   17–22 위임장 일련번호(6자리, 최대 16,777,215)   23–25 손절 세대(3자리, 주문은 000)   26–31 꼬리(BAS가 고름, 6자리)
 * 감시는 실행 해시로 같은 실행을 골라낸다(일련번호와 무관: 재봉인 뒤에도 같은 실행으로 묶임).
 * 버전·변형 자리를 지키므로 실행 해시 14자가 연속으로 놓이지 않는다. 그래서 접두어 비교가 아니라 이 해석 함수로 비교한다.
 */
export type PacificaCidKind = "order" | "stop";

export interface PacificaCidFields {
  /** sha256(run_id) 16진 앞 14자(소문자) */
  runHash: string;
  serial: number;
  kind: PacificaCidKind;
  /** 손절 세대(0–4095). 주문은 0 */
  generation: number;
  /** BAS가 고른 꼬리(16진 6자, 소문자) */
  tail: string;
}

const HEX14 = /^[0-9a-f]{14}$/;
const HEX6 = /^[0-9a-f]{6}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KIND_NIBBLE: Record<PacificaCidKind, string> = { order: "1", stop: "2" };

export function pacificaClientOrderId(f: PacificaCidFields): string {
  if (!HEX14.test(f.runHash)) throw new Error("pacifica cid: runHash must be 14 lowercase hex digits");
  if (!Number.isSafeInteger(f.serial) || f.serial < 0 || f.serial > 0xffffff) throw new Error("pacifica cid: serial out of range");
  if (!Number.isSafeInteger(f.generation) || f.generation < 0 || f.generation > 0xfff) throw new Error("pacifica cid: generation out of range");
  if (f.kind === "order" && f.generation !== 0) throw new Error("pacifica cid: an order has generation 0");
  if (!HEX6.test(f.tail)) throw new Error("pacifica cid: tail must be 6 lowercase hex digits");
  const h =
    f.runHash.slice(0, 12) +
    "8" +
    f.runHash.slice(12, 14) +
    KIND_NIBBLE[f.kind] +
    "8" +
    f.serial.toString(16).padStart(6, "0") +
    f.generation.toString(16).padStart(3, "0") +
    f.tail;
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** 실행 주문 ID 해석. 이 형식이 아니면 null. 대문자 UUID는 소문자로 읽는다(거래소가 바꿔 돌려줄 수 있어서) */
export function parsePacificaClientOrderId(cid: unknown): PacificaCidFields | null {
  if (typeof cid !== "string") return null;
  const s = cid.toLowerCase();
  if (!UUID_RE.test(s)) return null;
  const h = s.replace(/-/g, "");
  if (h[12] !== "8" || h[16] !== "8") return null;
  const kind = h[15] === "1" ? "order" : h[15] === "2" ? "stop" : null;
  if (kind === null) return null;
  const generation = parseInt(h.slice(23, 26), 16);
  if (kind === "order" && generation !== 0) return null;
  return { runHash: h.slice(0, 12) + h.slice(13, 15), serial: parseInt(h.slice(17, 23), 16), kind, generation, tail: h.slice(26, 32) };
}

/** sha256(run_id) 16진 앞 14자(서버 arbOrderPrefix의 "r" 뒤와 같다) */
export async function arbRunHash(runId: string, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<string> {
  const d = new Uint8Array(await subtle.digest("SHA-256", enc.encode(runId)));
  return [...d.slice(0, 7)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * 감시용: 주문 ID가 이 실행(arbOrderPrefix 값, "r" + 14자)의 주문인지. 접두어로 시작하는 ID(가상 거래소)와
 * 실행 해시를 담은 Pacifica UUID를 함께 받는다. 접두어 모양이 틀리면 UUID 쪽은 보지 않는다.
 */
export function isArbRunClientOrderId(cid: string, prefix: string): boolean {
  if (cid.startsWith(prefix)) return true;
  if (!/^r[0-9a-f]{14}$/.test(prefix)) return false;
  const f = parsePacificaClientOrderId(cid);
  return f !== null && f.runHash === prefix.slice(1);
}
