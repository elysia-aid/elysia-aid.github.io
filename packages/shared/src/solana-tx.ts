import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha256";
import { base58Decode, base58Encode, isBase58 } from "./pacifica.js";

/**
 * Solana 레거시 트랜잭션의 최소 구현(이슈 #100). 금고(브라우저)와 서버가 같은 코드로 같은 바이트를 만든다.
 * 외부 Solana 라이브러리를 쓰지 않는다(금고 의존성을 늘리지 않음, 사용자 결정 2026-12-07 4번).
 *
 * - 메시지 형식: https://solana.com/docs/core/transactions (header 3바이트, compact-u16 길이, 계정 키, recent blockhash, instruction)
 * - PDA: sha256(seeds ‖ [bump] ‖ program id ‖ "ProgramDerivedAddress")가 ed25519 곡선 밖이 될 때까지 bump를 255부터 줄인다.
 * - 버전 있는 트랜잭션(v0, 주소 조회 테이블)은 만들지도 받지도 않는다. 받는 쪽이 계정 목록을 모두 볼 수 있게 하려는 것이다.
 */

export const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
export const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";

/** 32바이트 공개키(base58)인지 */
export function isSolanaPubkey(s: unknown): s is string {
  if (!isBase58(s) || s.length < 32 || s.length > 44) return false;
  try {
    return base58Decode(s).length === 32;
  } catch {
    return false;
  }
}

export function pubkeyBytes(s: string): Uint8Array {
  if (!isSolanaPubkey(s)) throw new Error("solana: not a 32-byte base58 public key");
  return base58Decode(s);
}

/** 32바이트가 ed25519 곡선 위의 점인지(PDA는 곡선 밖이어야 한다) */
export function isOnCurve(bytes: Uint8Array): boolean {
  try {
    ed25519.ExtendedPoint.fromHex(bytes);
    return true;
  } catch {
    return false;
  }
}

const PDA_MARKER = new TextEncoder().encode("ProgramDerivedAddress");

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** findProgramAddress. seed는 각각 32바이트 이하, 16개 이하 */
export function findProgramAddress(seeds: readonly (Uint8Array | string)[], programId: string): { address: string; bump: number } {
  const bytes = seeds.map((s) => (typeof s === "string" ? new TextEncoder().encode(s) : s));
  if (bytes.length > 16 || bytes.some((s) => s.length > 32)) throw new Error("solana: PDA seeds too long");
  const program = pubkeyBytes(programId);
  for (let bump = 255; bump >= 0; bump--) {
    const h = sha256(concat([...bytes, Uint8Array.of(bump), program, PDA_MARKER]));
    if (!isOnCurve(h)) return { address: base58Encode(h), bump };
  }
  throw new Error("solana: no viable PDA bump");
}

// ── compact-u16 ──────────────────────────────────────────────────────

export function encodeCompactU16(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error("solana: compact-u16 out of range");
  const out: number[] = [];
  let v = n;
  for (;;) {
    const b = v & 0x7f;
    v >>= 7;
    if (v === 0) {
      out.push(b);
      return Uint8Array.from(out);
    }
    out.push(b | 0x80);
  }
}

function decodeCompactU16(buf: Uint8Array, offset: number): { value: number; next: number } {
  let value = 0;
  for (let i = 0; i < 3; i++) {
    const b = buf[offset + i];
    if (b === undefined) throw new Error("solana: truncated compact-u16");
    value |= (b & 0x7f) << (7 * i);
    if ((b & 0x80) === 0) {
      // 같은 값의 다른 표기(불필요한 0 바이트)를 받지 않는다
      if (i > 0 && b === 0) throw new Error("solana: non-canonical compact-u16");
      if (value > 0xffff) throw new Error("solana: compact-u16 out of range");
      return { value, next: offset + i + 1 };
    }
  }
  throw new Error("solana: compact-u16 too long");
}

// ── 메시지 ───────────────────────────────────────────────────────────

export interface AccountMeta {
  pubkey: string;
  isSigner: boolean;
  isWritable: boolean;
}

export interface SolanaInstruction {
  programId: string;
  accounts: readonly AccountMeta[];
  data: Uint8Array;
}

/**
 * Compute Budget 명령(우선 수수료). 지갑(Phantom 등)은 이 명령이 없는 트랜잭션에 우선 수수료 명령을 스스로 덧붙여 서명한다.
 * 그러면 금고가 만든 메시지와 바이트가 달라져 서명을 쓸 수 없다(실거래 시험 2026-12-07). 그래서 금고가 처음부터 넣는다.
 * SetComputeUnitLimit = [2, u32 LE], SetComputeUnitPrice = [3, u64 LE](CU당 micro-lamports). 계정 없음.
 */
export function computeBudgetInstructions(unitLimit: number, microLamportsPerUnit: bigint): SolanaInstruction[] {
  if (!Number.isInteger(unitLimit) || unitLimit <= 0 || unitLimit > 1_400_000) throw new Error("compute unit limit out of range");
  if (microLamportsPerUnit < 0n || microLamportsPerUnit > 100_000_000n) throw new Error("compute unit price out of range");
  const limit = new Uint8Array(5);
  limit[0] = 2;
  new DataView(limit.buffer).setUint32(1, unitLimit, true);
  const price = new Uint8Array(9);
  price[0] = 3;
  new DataView(price.buffer).setBigUint64(1, microLamportsPerUnit, true);
  return [
    { programId: COMPUTE_BUDGET_PROGRAM_ID, accounts: [], data: limit },
    { programId: COMPUTE_BUDGET_PROGRAM_ID, accounts: [], data: price },
  ];
}

/**
 * 레거시 메시지를 만든다. 계정 순서는 결정적이다: 수수료 지불자 → 쓰기 서명자 → 읽기 서명자 → 쓰기 → 읽기,
 * 각 묶음 안에서는 처음 나온 순서. 같은 입력이면 금고와 서버가 같은 바이트를 만든다.
 */
export function compileLegacyMessage(feePayer: string, instructions: readonly SolanaInstruction[], recentBlockhash: string): Uint8Array {
  pubkeyBytes(feePayer);
  const blockhash = pubkeyBytes(recentBlockhash);
  const order: string[] = [];
  const flags = new Map<string, { signer: boolean; writable: boolean }>();
  const add = (k: string, signer: boolean, writable: boolean) => {
    pubkeyBytes(k);
    const f = flags.get(k);
    if (f) {
      f.signer ||= signer;
      f.writable ||= writable;
    } else {
      flags.set(k, { signer, writable });
      order.push(k);
    }
  };
  add(feePayer, true, true);
  for (const ix of instructions) {
    for (const a of ix.accounts) add(a.pubkey, a.isSigner, a.isWritable);
    add(ix.programId, false, false);
  }
  const group = (signer: boolean, writable: boolean) => order.filter((k) => k !== feePayer && flags.get(k)!.signer === signer && flags.get(k)!.writable === writable);
  const keys = [feePayer, ...group(true, true), ...group(true, false), ...group(false, true), ...group(false, false)];
  if (keys.length > 256) throw new Error("solana: too many accounts");
  const index = new Map(keys.map((k, i) => [k, i]));
  const numSigners = keys.filter((k) => flags.get(k)!.signer).length;
  const numReadonlySigned = keys.filter((k) => flags.get(k)!.signer && !flags.get(k)!.writable).length;
  const numReadonlyUnsigned = keys.filter((k) => !flags.get(k)!.signer && !flags.get(k)!.writable).length;

  const parts: Uint8Array[] = [Uint8Array.of(numSigners, numReadonlySigned, numReadonlyUnsigned), encodeCompactU16(keys.length), ...keys.map(pubkeyBytes), blockhash, encodeCompactU16(instructions.length)];
  for (const ix of instructions) {
    parts.push(Uint8Array.of(index.get(ix.programId)!), encodeCompactU16(ix.accounts.length), Uint8Array.from(ix.accounts.map((a) => index.get(a.pubkey)!)), encodeCompactU16(ix.data.length), ix.data);
  }
  return concat(parts);
}

export interface ParsedMessage {
  numSigners: number;
  numReadonlySigned: number;
  numReadonlyUnsigned: number;
  accountKeys: string[];
  recentBlockhash: string;
  instructions: { programId: string; accounts: number[]; data: Uint8Array }[];
}

/** 레거시 메시지 읽기. 버전 있는 메시지(첫 바이트 최상위 비트)와 남는 바이트는 거부한다 */
export function parseLegacyMessage(msg: Uint8Array): ParsedMessage {
  if (msg.length < 3) throw new Error("solana: message too short");
  if ((msg[0]! & 0x80) !== 0) throw new Error("solana: versioned messages are not accepted");
  const [numSigners, numReadonlySigned, numReadonlyUnsigned] = [msg[0]!, msg[1]!, msg[2]!];
  let o = 3;
  const nk = decodeCompactU16(msg, o);
  o = nk.next;
  const keys: string[] = [];
  for (let i = 0; i < nk.value; i++) {
    if (o + 32 > msg.length) throw new Error("solana: truncated account keys");
    keys.push(base58Encode(msg.subarray(o, o + 32)));
    o += 32;
  }
  if (o + 32 > msg.length) throw new Error("solana: truncated blockhash");
  const recentBlockhash = base58Encode(msg.subarray(o, o + 32));
  o += 32;
  const ni = decodeCompactU16(msg, o);
  o = ni.next;
  const instructions: ParsedMessage["instructions"] = [];
  for (let i = 0; i < ni.value; i++) {
    const p = msg[o];
    if (p === undefined || p >= keys.length) throw new Error("solana: bad program index");
    o += 1;
    const na = decodeCompactU16(msg, o);
    o = na.next;
    if (o + na.value > msg.length) throw new Error("solana: truncated accounts");
    const accounts = [...msg.subarray(o, o + na.value)];
    if (accounts.some((a) => a >= keys.length)) throw new Error("solana: bad account index");
    o += na.value;
    const nd = decodeCompactU16(msg, o);
    o = nd.next;
    if (o + nd.value > msg.length) throw new Error("solana: truncated data");
    instructions.push({ programId: keys[p]!, accounts, data: msg.slice(o, o + nd.value) });
    o += nd.value;
  }
  if (o !== msg.length) throw new Error("solana: trailing bytes in message");
  if (numSigners > keys.length || numReadonlySigned > numSigners || numReadonlyUnsigned > keys.length - numSigners) throw new Error("solana: bad message header");
  return { numSigners, numReadonlySigned, numReadonlyUnsigned, accountKeys: keys, recentBlockhash, instructions };
}

/** 서명 칸과 메시지로 트랜잭션 바이트를 만든다. 아직 없는 서명은 0 64바이트 */
export function serializeTransaction(signatures: readonly Uint8Array[], message: Uint8Array): Uint8Array {
  if (signatures.some((s) => s.length !== 64)) throw new Error("solana: signature must be 64 bytes");
  return concat([encodeCompactU16(signatures.length), ...signatures, message]);
}

/** 트랜잭션 바이트를 서명 칸과 메시지로 나눈다. 서명 수는 메시지 header의 서명자 수와 같아야 한다 */
export function parseTransaction(tx: Uint8Array): { signatures: Uint8Array[]; message: Uint8Array; parsed: ParsedMessage } {
  const ns = decodeCompactU16(tx, 0);
  let o = ns.next;
  const signatures: Uint8Array[] = [];
  for (let i = 0; i < ns.value; i++) {
    if (o + 64 > tx.length) throw new Error("solana: truncated signatures");
    signatures.push(tx.slice(o, o + 64));
    o += 64;
  }
  const message = tx.slice(o);
  const parsed = parseLegacyMessage(message);
  if (parsed.numSigners !== signatures.length) throw new Error("solana: signature count does not match the message header");
  return { signatures, message, parsed };
}

export const emptySignature = (): Uint8Array => new Uint8Array(64);

/**
 * System Program Transfer(명령 번호 2, u32 LE + lamports u64 LE). 계정: 보내는 쪽(서명·쓰기), 받는 쪽(쓰기).
 * 형식: https://docs.solana.com/developing/runtime-facilities/programs#system-program (SystemInstruction::Transfer).
 * 쓰는 곳: Phoenix 위임 키·실행 키의 수수료 SOL 반환(phoenix.ts buildPhoenixFeeReturnMessage: enclave 실행 키 #157, 금고 수동 반환 #170·#180,
 * 받는 쪽은 언제나 위임 기록·위임장의 메인 지갑)과 계획 승인 때 메인 지갑 → 실행 키 수수료 SOL 보내기(phoenix.ts buildPlanFeeSolMessage, #180)
 */
export function systemTransferInstruction(from: string, to: string, lamports: bigint): SolanaInstruction {
  if (lamports <= 0n || lamports > (1n << 64n) - 1n) throw new Error("solana: transfer lamports out of range");
  if (from === to) throw new Error("solana: transfer to self");
  const data = new Uint8Array(12);
  const v = new DataView(data.buffer);
  v.setUint32(0, 2, true);
  v.setBigUint64(4, lamports, true);
  return {
    programId: SYSTEM_PROGRAM_ID,
    accounts: [
      { pubkey: from, isSigner: true, isWritable: true },
      { pubkey: to, isSigner: false, isWritable: true },
    ],
    data,
  };
}

/** Ed25519 서명 검증(WebCrypto). 형식이 틀리면 false */
export async function verifySolanaSignature(pubkey: string, message: Uint8Array, signature: Uint8Array, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<boolean> {
  try {
    if (signature.length !== 64) return false;
    const key = await subtle.importKey("raw", pubkeyBytes(pubkey) as Uint8Array<ArrayBuffer>, { name: "Ed25519" }, false, ["verify"]);
    return await subtle.verify({ name: "Ed25519" }, key, signature as Uint8Array<ArrayBuffer>, message as Uint8Array<ArrayBuffer>);
  } catch {
    return false;
  }
}

/** Ed25519 개인키(추출 불가 CryptoKey)로 메시지에 서명한다 */
export async function signSolanaMessage(privateKey: CryptoKey, message: Uint8Array, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<Uint8Array> {
  return new Uint8Array(await subtle.sign({ name: "Ed25519" }, privateKey, message as Uint8Array<ArrayBuffer>));
}

export function bytesToBase64(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

export function base64ToBytes(s: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) throw new Error("not base64");
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}
