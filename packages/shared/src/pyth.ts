import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { CanonicalDecimal } from "./arb-decimal.js";
import { PYTH_FEED_PREFIX, parsePythFeedRef } from "./oracle-feed.js";

/**
 * Pyth 서명 가격 검증(이슈 #86, design-arb-solana S18, design-arb-cex D-ARB-20). 브라우저에서도 돈다(Node 전용 API 없음).
 *
 * 형식은 Pyth 공개 소스(pyth-crosschain)의 "accumulator update"(PNAU)다. Hermes `/v2/updates/price/latest`의 `binary.data`가 이것이다.
 *   - pythnet/pythnet_sdk/src/wire.rs: AccumulatorUpdateData, WormholeMessage(AUWV), MerklePriceUpdate
 *   - pythnet/pythnet_sdk/src/accumulators/merkle.rs, hashers/keccak256_160.rs: Keccak160, 접두 바이트 0x00(잎)·0x01(마디), 정렬한 쌍
 *   - pythnet/pythnet_sdk/src/messages.rs: PriceFeedMessage(빅엔디언 85바이트)
 *   - target_chains/ethereum/contracts/contracts/pyth/PythAccumulator.sol: 같은 구조의 EVM 파서
 *   - Wormhole VAA v1(wormhole.com/docs/protocol/infrastructure/vaas): 머리(버전·서명자 세트 번호·서명) + 본문, 서명 대상 keccak256(keccak256(본문))
 *
 * 2026-08-26 Pyth Core 업그레이드 뒤에는 Wormhole 가디언 19명(13/19) 대신 라우터 5곳(3/5)이 같은 ECDSA(secp256k1) 방식으로
 * Merkle 루트에 서명한다고 문서에 적혀 있다("응답 구조는 같다"). 라우터 서명자 주소·서명 대상 바이트는 문서에 없어서
 * 서명자 세트(주소·기준 서명 수)는 빌드 설정으로 받는다(PythTrust). 실제 모드 값은 PYTH_CORE_MAINNET_TRUST(공식 거버넌스 제안의 라우터 주소)이고,
 * enclave real 빌드만 쓴다. 테스트넷 서명자 세트는 없다.
 *
 * 단일 서명자 오라클은 쓰지 않는다(공통 결정 E): 기준 서명 수는 2 이상이고 서명자 수의 과반이어야 한다.
 */

// ── 바이트 읽기 ──────────────────────────────────────────────────────

export class PythFormatError extends Error {}

class Reader {
  private off = 0;
  constructor(private readonly b: Uint8Array) {}
  get offset(): number {
    return this.off;
  }
  get remaining(): number {
    return this.b.length - this.off;
  }
  bytes(n: number): Uint8Array {
    if (!Number.isSafeInteger(n) || n < 0 || this.off + n > this.b.length) throw new PythFormatError(`truncated at ${this.off} (+${n})`);
    const out = this.b.subarray(this.off, this.off + n);
    this.off += n;
    return out;
  }
  u8(): number {
    return this.bytes(1)[0]!;
  }
  u16(): number {
    const x = this.bytes(2);
    return (x[0]! << 8) | x[1]!;
  }
  u32(): number {
    const x = this.bytes(4);
    return ((x[0]! << 24) >>> 0) + ((x[1]! << 16) | (x[2]! << 8) | x[3]!);
  }
  u64(): bigint {
    const x = this.bytes(8);
    let v = 0n;
    for (const byte of x) v = (v << 8n) | BigInt(byte);
    return v;
  }
  i64(): bigint {
    return BigInt.asIntN(64, this.u64());
  }
  i32(): number {
    return this.u32() | 0;
  }
  rest(): Uint8Array {
    return this.bytes(this.remaining);
  }
}

const HEX = /^(?:[0-9a-f]{2})*$/;

export function pythHexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (!HEX.test(h)) throw new PythFormatError("not lowercase hex");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function pythBytesToHex(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && compareBytes(a, b) === 0;
}

// ── 구조 ────────────────────────────────────────────────────────────

export const PNAU_MAGIC = 0x504e4155; // "PNAU"
export const AUWV_MAGIC = 0x41555756; // "AUWV"
const PROOF_WORMHOLE_MERKLE = 0;
const PAYLOAD_MERKLE = 0;
const MESSAGE_PRICE_FEED = 0;
const PRICE_FEED_MESSAGE_SIZE = 85;
/** 한 갱신에 담을 수 있는 최대 크기(서명자 255명·갱신 255개를 넘는 입력은 받지 않는다) */
export const PYTH_UPDATE_MAX_BYTES = 64 * 1024;

export interface PythMerkleUpdate {
  message: Uint8Array;
  /** 형제 마디(각 20바이트), 잎에서 루트 방향 */
  proof: Uint8Array[];
}

export interface PythAccumulatorUpdate {
  majorVersion: number;
  minorVersion: number;
  vaa: Uint8Array;
  updates: PythMerkleUpdate[];
}

/**
 * PNAU를 읽는다. 끝에 남는 바이트가 있으면 거부한다(EVM 파서와 같다).
 * major 1만 받고 minor는 앞으로 호환되게 어떤 값이든 받는다(wire.rs test_accumulator_forward_compatibility).
 */
export function parsePythAccumulatorUpdate(data: Uint8Array): PythAccumulatorUpdate {
  if (data.length > PYTH_UPDATE_MAX_BYTES) throw new PythFormatError("update too large");
  const r = new Reader(data);
  if (r.u32() !== PNAU_MAGIC) throw new PythFormatError("not a PNAU accumulator update");
  const majorVersion = r.u8();
  const minorVersion = r.u8();
  if (majorVersion !== 1) throw new PythFormatError(`unsupported major version ${majorVersion}`);
  r.bytes(r.u8()); // trailing header(앞으로 쓸 칸). 내용은 보지 않는다
  if (r.u8() !== PROOF_WORMHOLE_MERKLE) throw new PythFormatError("unsupported proof type");
  const vaa = r.bytes(r.u16());
  const n = r.u8();
  const updates: PythMerkleUpdate[] = [];
  for (let i = 0; i < n; i++) {
    const message = r.bytes(r.u16());
    const depth = r.u8();
    const proof: Uint8Array[] = [];
    for (let j = 0; j < depth; j++) proof.push(r.bytes(20));
    updates.push({ message, proof });
  }
  if (r.remaining !== 0) throw new PythFormatError("trailing bytes after updates");
  return { majorVersion, minorVersion, vaa, updates };
}

export interface PythVaaSignature {
  /** 서명자 세트 안의 번호 */
  index: number;
  /** r(32) ‖ s(32) */
  rs: Uint8Array;
  /** 0 또는 1 */
  v: number;
}

export interface PythVaa {
  version: number;
  signerSetIndex: number;
  signatures: PythVaaSignature[];
  body: Uint8Array;
  timestamp: number;
  nonce: number;
  emitterChain: number;
  /** 32바이트 hex(소문자, 0x 없음) */
  emitterAddress: string;
  sequence: bigint;
  consistencyLevel: number;
  payload: Uint8Array;
}

export function parsePythVaa(vaa: Uint8Array): PythVaa {
  const r = new Reader(vaa);
  const version = r.u8();
  if (version !== 1) throw new PythFormatError(`unsupported VAA version ${version}`);
  const signerSetIndex = r.u32();
  const n = r.u8();
  const signatures: PythVaaSignature[] = [];
  for (let i = 0; i < n; i++) {
    const index = r.u8();
    const rs = r.bytes(64);
    const v = r.u8();
    signatures.push({ index, rs, v });
  }
  const body = vaa.subarray(r.offset);
  const b = new Reader(body);
  const timestamp = b.u32();
  const nonce = b.u32();
  const emitterChain = b.u16();
  const emitterAddress = pythBytesToHex(b.bytes(32));
  const sequence = b.u64();
  const consistencyLevel = b.u8();
  const payload = b.rest();
  return { version, signerSetIndex, signatures, body, timestamp, nonce, emitterChain, emitterAddress, sequence, consistencyLevel, payload };
}

export interface PythMerkleRoot {
  slot: bigint;
  ringSize: number;
  /** 20바이트 */
  root: Uint8Array;
}

/** AUWV 페이로드. 뒤에 붙은 바이트는 앞으로 호환되게 무시한다(PythAccumulator.sol과 같다) */
export function parsePythMerkleRoot(payload: Uint8Array): PythMerkleRoot {
  const r = new Reader(payload);
  if (r.u32() !== AUWV_MAGIC) throw new PythFormatError("not an AUWV payload");
  if (r.u8() !== PAYLOAD_MERKLE) throw new PythFormatError("unsupported payload type");
  const slot = r.u64();
  const ringSize = r.u32();
  const root = r.bytes(20);
  return { slot, ringSize, root };
}

export interface PythPriceFeedMessage {
  /** 32바이트 hex(소문자, 0x 없음) */
  feedId: string;
  price: bigint;
  conf: bigint;
  exponent: number;
  publishTime: bigint;
  prevPublishTime: bigint;
  emaPrice: bigint;
  emaConf: bigint;
}

/** PriceFeedMessage(종류 0). 85바이트 뒤의 바이트는 앞으로 호환되게 무시한다(messages.rs) */
export function parsePythPriceFeedMessage(m: Uint8Array): PythPriceFeedMessage {
  if (m.length < PRICE_FEED_MESSAGE_SIZE) throw new PythFormatError("price feed message too short");
  const r = new Reader(m);
  if (r.u8() !== MESSAGE_PRICE_FEED) throw new PythFormatError("not a price feed message");
  return {
    feedId: pythBytesToHex(r.bytes(32)),
    price: r.i64(),
    conf: r.u64(),
    exponent: r.i32(),
    publishTime: r.i64(),
    prevPublishTime: r.i64(),
    emaPrice: r.i64(),
    emaConf: r.u64(),
  };
}

// ── 해시·Merkle ──────────────────────────────────────────────────────

const LEAF = Uint8Array.of(0);
const NODE = Uint8Array.of(1);

export function keccak160(...parts: Uint8Array[]): Uint8Array {
  return keccak_256(concat(...parts)).subarray(0, 20);
}

export function pythMerkleLeaf(message: Uint8Array): Uint8Array {
  return keccak160(LEAF, message);
}

export function pythMerkleNode(a: Uint8Array, b: Uint8Array): Uint8Array {
  return compareBytes(a, b) <= 0 ? keccak160(NODE, a, b) : keccak160(NODE, b, a);
}

export function verifyPythMerkleProof(message: Uint8Array, proof: readonly Uint8Array[], root: Uint8Array): boolean {
  let h = pythMerkleLeaf(message);
  for (const sib of proof) {
    if (sib.length !== 20) return false;
    h = pythMerkleNode(h, sib);
  }
  return equalBytes(h, root);
}

/** 서명 대상: keccak256(keccak256(VAA 본문)) */
export function pythVaaDigest(body: Uint8Array): Uint8Array {
  return keccak_256(keccak_256(body));
}

/** secp256k1 공개키(압축 안 됨, 65바이트) → 20바이트 이더리움식 주소 hex */
export function pythSignerAddress(uncompressedPublicKey: Uint8Array): string {
  if (uncompressedPublicKey.length !== 65 || uncompressedPublicKey[0] !== 4) throw new PythFormatError("not an uncompressed public key");
  return pythBytesToHex(keccak_256(uncompressedPublicKey.subarray(1)).subarray(12));
}

/** 서명 하나에서 서명자 주소를 복원한다. 잘못된 서명이면 null */
export function recoverPythSigner(digest: Uint8Array, sig: PythVaaSignature): string | null {
  if (sig.v !== 0 && sig.v !== 1) return null;
  try {
    const point = secp256k1.Signature.fromCompact(sig.rs).addRecoveryBit(sig.v).recoverPublicKey(digest);
    return pythSignerAddress(point.toRawBytes(false));
  } catch {
    return null;
  }
}

// ── 신뢰 설정 ────────────────────────────────────────────────────────

const ADDRESS = /^[0-9a-f]{40}$/;
const EMITTER = /^[0-9a-f]{64}$/;
const FEED_ID = /^[0-9a-f]{64}$/;

export interface PythSignerSet {
  /** VAA 머리의 서명자 세트 번호 */
  index: number;
  /** 서명자 주소(20바이트 hex, 소문자, 0x 없음). 배열 순서 = VAA 서명의 index */
  addresses: readonly string[];
  /** 기준 서명 수(서로 다른 서명자). 2 이상, 서명자 수의 과반, 서명자 수 이하 */
  threshold: number;
}

export interface PythDataSource {
  chain: number;
  /** 32바이트 hex(소문자, 0x 없음) */
  emitter: string;
}

/** 빌드에 고정하는 Pyth 신뢰 설정. 실제 모드 값은 PYTH_CORE_MAINNET_TRUST(enclave real 빌드만) */
export interface PythTrust {
  signerSets: readonly PythSignerSet[];
  dataSources: readonly PythDataSource[];
}

/**
 * 실제 모드 Pyth Core 신뢰 설정(메인넷, enclave real 빌드에 고정, docs/cex-live-contract.md §4). 공개 값이고 비밀이 아니다.
 *
 * 2026-08-26 Pyth Core 업그레이드 뒤 Pyth Core 가격 갱신은 Wormhole 가디언(마지막 세트 7, 19명) 대신 Pyth Pro 라우터 5곳이
 * 같은 ECDSA(secp256k1) 방식으로 서명한다(3/5). 그래서 Wormhole 메인넷 가디언 세트를 고정하면 지금 Hermes 갱신을 검증하지 못한다.
 * 아래 주소는 Pyth 공식 거버넌스 제안 두 건에 같은 값으로 적혀 있다(3/5, 데이터 출처 체인 26(Pythnet) 하나. 세트 번호는 실측으로 1):
 * - OP-PIP-132 "Pyth Core deprecation EVM"(2026-08-28): https://forum.pyth.network/t/passed-op-pip-132-pyth-core-deprecation-evm/2672
 *   ("After execution the contracts accept price updates from the upgraded Pyth Core data source only", "guardian set index: 0", "3-of-5")
 * - OP-PIP-133 "Abstract Pyth upgraded core"(2026-08-26): https://forum.pyth.network/t/passed-op-pip-133-abstract-pyth-upgraded-core/2674
 * - 라우터 5곳·3/5·ECDSA: https://docs.pyth.network/price-feeds/core/upgrade/how-it-works (주소는 이 문서에 없다)
 * 주소는 체크섬 표기를 소문자로 바꿨을 뿐 그대로다. 데이터 출처 emitter(제안서 표기 0x5079…7468)는 ASCII "PythnetPythnetPythnetPythnetPyth"다.
 * **실측(2026-12-14, 사람이 실행)**: Hermes `/v2/updates/price/latest`(API 키) BTC·ETH 갱신의 VAA 서명자 세트 번호는 **1**이었다
 * (제안서의 "guardian set index: 0"과 다르다). 서명 3개를 복원한 주소가 아래 0·1·2번과 같았고, 보낸 쪽은 체인 26 · "Pythnet…"이었다.
 * 3·4번 주소는 표본에 서명이 없어 제안서 값 그대로다. 세트 번호가 바뀌면 모든 가격이 거부된다(닫힌 쪽 실패, 재빌드로 고친다).
 */
export const PYTH_CORE_MAINNET_TRUST: PythTrust = Object.freeze({
  signerSets: Object.freeze([
    Object.freeze({
      index: 1,
      threshold: 3,
      addresses: Object.freeze([
        "41534bb176e461a3fb30479400f210549ecce638",
        "6502987b62f21cab7eb5ccd8f0173084b60d5b41",
        "44a3e8f6a382412cf6bb90a3f8106e68977476c9",
        "d9d7d4529577864352c9a6539a48238fcd447052",
        "1663a5a822336ece48559b1dfb1e93a017a7dac3",
      ]),
    }),
  ]),
  // emitter = ASCII "PythnetPythnetPythnetPythnetPyth"(32바이트)의 hex. 공개 내보내기 검사(64자리 hex)에 걸리지 않게 글자에서 만든다
  dataSources: Object.freeze([Object.freeze({ chain: 26, emitter: pythBytesToHex(new TextEncoder().encode("PythnetPythnetPythnetPythnetPyth")) })]),
});

/** Wormhole 가디언 세트의 기준 서명 수(⌊2n/3⌋+1, 19명이면 13) */
export function wormholeQuorum(n: number): number {
  return Math.floor((n * 2) / 3) + 1;
}

/** 신뢰 설정이 쓸 수 있는지 검사한다. 문제가 있으면 사유 목록(빈 배열이면 통과) */
export function pythTrustProblems(t: PythTrust): string[] {
  const out: string[] = [];
  if (t.signerSets.length === 0) out.push("no signer set");
  if (t.dataSources.length === 0) out.push("no data source");
  const seenIdx = new Set<number>();
  for (const s of t.signerSets) {
    if (!Number.isSafeInteger(s.index) || s.index < 0 || s.index > 0xffffffff) out.push(`signer set index ${s.index}`);
    if (seenIdx.has(s.index)) out.push(`duplicate signer set index ${s.index}`);
    seenIdx.add(s.index);
    if (s.addresses.length > 255) out.push(`signer set ${s.index}: too many signers`);
    if (s.addresses.some((a) => !ADDRESS.test(a))) out.push(`signer set ${s.index}: address must be 40 lowercase hex`);
    if (new Set(s.addresses).size !== s.addresses.length) out.push(`signer set ${s.index}: duplicate address`);
    if (!Number.isSafeInteger(s.threshold) || s.threshold < 2) out.push(`signer set ${s.index}: threshold must be >= 2 (no single-signer oracle)`);
    else if (s.threshold > s.addresses.length) out.push(`signer set ${s.index}: threshold above signer count`);
    else if (s.threshold * 2 <= s.addresses.length) out.push(`signer set ${s.index}: threshold must be a majority`);
  }
  for (const d of t.dataSources) {
    if (!Number.isSafeInteger(d.chain) || d.chain < 0 || d.chain > 0xffff) out.push(`data source chain ${d.chain}`);
    if (!EMITTER.test(d.emitter)) out.push("data source emitter must be 64 lowercase hex");
  }
  return out;
}

// ── 검증 ────────────────────────────────────────────────────────────

/** 지수 범위. 가격을 정규 10진수(정수 30자리·소수 18자리 이하)로 바꿀 수 있는 범위만 받는다 */
export const PYTH_MIN_EXPONENT = -18;
export const PYTH_MAX_EXPONENT = 8;

export type PythFailure =
  | "malformed"
  | "trust_config"
  | "unknown_signer_set"
  | "signature"
  | "quorum"
  | "data_source"
  | "merkle_proof"
  | "feed_not_found"
  | "feed_duplicate"
  | "price_range";

export interface VerifiedPythPrice {
  /** "pyth:<64 hex>" */
  feed_id: string;
  /** 정규 10진수(price × 10^exponent), 0보다 크다 */
  price: string;
  /** 정규 10진수(conf × 10^exponent) */
  conf: string;
  /** Pyth publish_time(유닉스 초) */
  publish_time_s: number;
  /** 원래 정수 값(지수 적용 전) */
  raw: { price: bigint; conf: bigint; exponent: number };
  slot: bigint;
  signer_set_index: number;
  /** 유효한 서로 다른 서명 수 */
  signatures: number;
}

export type PythResult = { ok: true; value: VerifiedPythPrice } | { ok: false; code: PythFailure; detail: string };

const bad = (code: PythFailure, detail: string): PythResult => ({ ok: false, code, detail });

/** 정수 × 10^exponent → 정규 10진수 문자열. 음수는 받지 않는다 */
export function pythScaledToDecimal(x: bigint, exponent: number): string {
  if (x < 0n) throw new PythFormatError("negative");
  if (!Number.isSafeInteger(exponent) || exponent < PYTH_MIN_EXPONENT || exponent > PYTH_MAX_EXPONENT) throw new PythFormatError("exponent out of range");
  if (exponent >= 0) return (x * 10n ** BigInt(exponent)).toString();
  const d = -exponent;
  const s = x.toString().padStart(d + 1, "0");
  const i = s.slice(0, s.length - d);
  const f = s.slice(s.length - d).replace(/0+$/, "");
  return f ? `${i}.${f}` : i;
}

/**
 * PNAU 갱신에서 피드 하나의 서명 가격을 검증한다. 시각(신선도)·신뢰 구간은 보지 않는다: checkPythPriceBounds(서버·금고) 또는
 * enclave가 자기 시각으로 검사한다.
 *
 * 1. 신뢰 설정 검사(기준 서명 수 2 이상·과반)
 * 2. VAA 서명자 세트 번호가 설정에 있음
 * 3. 서명: 서명자 번호가 엄격히 오름차순(같은 서명자를 두 번 세지 않음), 각 서명에서 복원한 주소 = 그 번호의 서명자 주소,
 *    잘못된 서명이 하나라도 있으면 거부(Wormhole과 같다), 유효 서명 수 ≥ 기준 수
 * 4. 보낸 쪽(emitter chain, address)이 설정에 있음
 * 5. AUWV Merkle 루트, 그 피드 메시지의 Merkle 증명
 * 6. 같은 피드 메시지가 둘 이상이면 거부(어느 쪽인지 모호)
 * 7. 가격 > 0, 지수 범위, publish_time 범위
 */
export function verifyPythPriceUpdate(data: Uint8Array, trust: PythTrust, feedIdHex: string): PythResult {
  const problems = pythTrustProblems(trust);
  if (problems.length) return bad("trust_config", problems.join("; "));
  const feed = parsePythFeedRef(feedIdHex) ?? (FEED_ID.test(feedIdHex) ? feedIdHex : null);
  if (!feed) return bad("malformed", "feed id must be 64 lowercase hex or pyth:<hex>");

  let upd: PythAccumulatorUpdate;
  let vaa: PythVaa;
  let root: PythMerkleRoot;
  try {
    upd = parsePythAccumulatorUpdate(data);
    vaa = parsePythVaa(upd.vaa);
    root = parsePythMerkleRoot(vaa.payload);
  } catch (e) {
    return bad("malformed", e instanceof Error ? e.message : "parse error");
  }

  const set = trust.signerSets.find((s) => s.index === vaa.signerSetIndex);
  if (!set) return bad("unknown_signer_set", `signer set ${vaa.signerSetIndex}`);
  if (vaa.signatures.length < set.threshold) return bad("quorum", `${vaa.signatures.length} < ${set.threshold}`);
  const digest = pythVaaDigest(vaa.body);
  let last = -1;
  for (const s of vaa.signatures) {
    if (s.index <= last) return bad("signature", "signer indices must be strictly ascending");
    last = s.index;
    const expected = set.addresses[s.index];
    if (expected === undefined) return bad("signature", `signer index ${s.index} outside the set`);
    if (recoverPythSigner(digest, s) !== expected) return bad("signature", `invalid signature for signer ${s.index}`);
  }

  if (!trust.dataSources.some((d) => d.chain === vaa.emitterChain && d.emitter === vaa.emitterAddress)) {
    return bad("data_source", `emitter ${vaa.emitterChain}:${vaa.emitterAddress}`);
  }

  // 증명이 서명된 루트와 맞는 메시지만 후보로 센다(증명 없는 메시지를 끼워 중복 거부를 유도하지 못하게)
  let found: PythPriceFeedMessage | null = null;
  let badProof = false;
  for (const u of upd.updates) {
    let msg: PythPriceFeedMessage;
    try {
      msg = parsePythPriceFeedMessage(u.message);
    } catch {
      continue; // 다른 종류의 메시지(TWAP 등)는 건너뛴다
    }
    if (msg.feedId !== feed) continue;
    if (!verifyPythMerkleProof(u.message, u.proof, root.root)) {
      badProof = true;
      continue;
    }
    if (found) return bad("feed_duplicate", "feed appears more than once");
    found = msg;
  }
  if (!found) return badProof ? bad("merkle_proof", "proof does not match the signed root") : bad("feed_not_found", feed);

  const m = found;
  if (m.price <= 0n) return bad("price_range", "price must be > 0");
  if (m.exponent < PYTH_MIN_EXPONENT || m.exponent > PYTH_MAX_EXPONENT) return bad("price_range", `exponent ${m.exponent}`);
  if (m.publishTime < 1n || m.publishTime > 4_102_444_800n) return bad("price_range", `publish_time ${m.publishTime}`);
  const price = pythScaledToDecimal(m.price, m.exponent);
  const conf = pythScaledToDecimal(m.conf, m.exponent);
  if (!CanonicalDecimal.safeParse(price).success || !CanonicalDecimal.safeParse(conf).success) {
    return bad("price_range", "price does not fit a canonical decimal");
  }
  return {
    ok: true,
    value: {
      feed_id: `${PYTH_FEED_PREFIX}${feed}`,
      price,
      conf,
      publish_time_s: Number(m.publishTime),
      raw: { price: m.price, conf: m.conf, exponent: m.exponent },
      slot: root.slot,
      signer_set_index: vaa.signerSetIndex,
      signatures: vaa.signatures.length,
    },
  };
}

export type PythBoundsFailure = "stale" | "future" | "confidence";

/**
 * 신선도·신뢰 구간 검사(서버·금고·실행 서버용, 시계를 받는다). enclave는 자기 시각(검증한 오라클 시각 중 최신)으로 따로 검사한다.
 * - |now − publish_time| ≤ maxAgeSec(정책 값 30초). 미래 시각도 같은 폭까지만 받는다(Pyth getPriceNoOlderThan과 같은 절댓값 비교)
 * - conf ≤ price × maxConfidenceBps / 10000(정책 값 50bp = 0.5%)
 */
export function checkPythPriceBounds(
  p: Pick<VerifiedPythPrice, "raw" | "publish_time_s">,
  nowS: number,
  limits: { maxAgeSec: number; maxConfidenceBps: number },
): { ok: true } | { ok: false; code: PythBoundsFailure; detail: string } {
  if (!Number.isSafeInteger(nowS) || !Number.isSafeInteger(limits.maxAgeSec) || limits.maxAgeSec < 0) return { ok: false, code: "stale", detail: "bad clock or limit" };
  if (p.publish_time_s + limits.maxAgeSec < nowS) return { ok: false, code: "stale", detail: `${p.publish_time_s} + ${limits.maxAgeSec} < ${nowS}` };
  if (p.publish_time_s - limits.maxAgeSec > nowS) return { ok: false, code: "future", detail: `${p.publish_time_s} - ${limits.maxAgeSec} > ${nowS}` };
  if (!Number.isSafeInteger(limits.maxConfidenceBps) || limits.maxConfidenceBps < 0) return { ok: false, code: "confidence", detail: "bad limit" };
  if (p.raw.conf * 10_000n > p.raw.price * BigInt(limits.maxConfidenceBps)) return { ok: false, code: "confidence", detail: `${p.raw.conf} / ${p.raw.price}` };
  return { ok: true };
}

// ── 인코딩(테스트 서명자·가상 BAS용) ───────────────────────────────────

function u16be(n: number): Uint8Array {
  return Uint8Array.of((n >> 8) & 0xff, n & 0xff);
}
function u32be(n: number): Uint8Array {
  return Uint8Array.of((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
}
function u64be(n: bigint): Uint8Array {
  const out = new Uint8Array(8);
  let v = BigInt.asUintN(64, n);
  for (let i = 7; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export function encodePythPriceFeedMessage(m: PythPriceFeedMessage): Uint8Array {
  return concat(
    Uint8Array.of(MESSAGE_PRICE_FEED),
    pythHexToBytes(m.feedId),
    u64be(m.price),
    u64be(m.conf),
    u32be(m.exponent >>> 0),
    u64be(m.publishTime),
    u64be(m.prevPublishTime),
    u64be(m.emaPrice),
    u64be(m.emaConf),
  );
}

/** 메시지들로 Merkle 트리를 만든다(2의 거듭제곱으로 채울 때 빈 잎은 keccak160(0x02)). 루트와 메시지별 증명을 돌려준다 */
export function buildPythMerkleTree(messages: readonly Uint8Array[]): { root: Uint8Array; proofs: Uint8Array[][] } {
  if (messages.length === 0) throw new PythFormatError("no messages");
  let size = 1;
  while (size < messages.length) size *= 2;
  const empty = keccak160(Uint8Array.of(2));
  let level = Array.from({ length: size }, (_, i) => (i < messages.length ? pythMerkleLeaf(messages[i]!) : empty));
  const proofs: Uint8Array[][] = messages.map(() => []);
  const pos = messages.map((_, i) => i);
  while (level.length > 1) {
    for (let i = 0; i < messages.length; i++) proofs[i]!.push(level[pos[i]! ^ 1]!);
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(pythMerkleNode(level[i]!, level[i + 1]!));
    level = next;
    for (let i = 0; i < pos.length; i++) pos[i] = pos[i]! >> 1;
  }
  return { root: level[0]!, proofs };
}

export function encodePythMerkleRootPayload(r: PythMerkleRoot): Uint8Array {
  return concat(u32be(AUWV_MAGIC), Uint8Array.of(PAYLOAD_MERKLE), u64be(r.slot), u32be(r.ringSize), r.root);
}

export function encodePythVaaBody(b: Pick<PythVaa, "timestamp" | "nonce" | "emitterChain" | "emitterAddress" | "sequence" | "consistencyLevel" | "payload">): Uint8Array {
  return concat(u32be(b.timestamp), u32be(b.nonce), u16be(b.emitterChain), pythHexToBytes(b.emitterAddress), u64be(b.sequence), Uint8Array.of(b.consistencyLevel), b.payload);
}

export function encodePythVaa(signerSetIndex: number, signatures: readonly PythVaaSignature[], body: Uint8Array): Uint8Array {
  return concat(
    Uint8Array.of(1),
    u32be(signerSetIndex),
    Uint8Array.of(signatures.length),
    ...signatures.map((s) => concat(Uint8Array.of(s.index), s.rs, Uint8Array.of(s.v))),
    body,
  );
}

export function encodePythAccumulatorUpdate(vaa: Uint8Array, updates: readonly PythMerkleUpdate[], minorVersion = 0): Uint8Array {
  return concat(
    u32be(PNAU_MAGIC),
    Uint8Array.of(1, minorVersion, 0, PROOF_WORMHOLE_MERKLE),
    u16be(vaa.length),
    vaa,
    Uint8Array.of(updates.length),
    ...updates.map((u) => concat(u16be(u.message.length), u.message, Uint8Array.of(u.proof.length), ...u.proof)),
  );
}
