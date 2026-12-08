import { type CborInput, bytesToHex, encodeCbor, enclaveAttestUserData, type EnclaveBootInfo } from "../src/enclave/index.js";

/**
 * 시험용 가짜 Nitro 인증서 사슬과 증명 문서(이슈 #156). WebCrypto만 쓴다(Node 시험과 금고 브라우저 시험이 함께 쓴다).
 * 진짜 AWS 루트가 아니므로 검증 함수에 trustRoot로 이 루트를 넘길 때만 통과한다(금고 코드는 trustRoot를 넘기지 않는다).
 * 시험에 필요한 고장(만료, CA 아님, 끊긴 사슬, 모르는 critical 확장 등)을 옵션으로 만든다.
 */

const P384 = { name: "ECDSA", namedCurve: "P-384" } as const;
const SHA384 = { name: "ECDSA", hash: "SHA-384" } as const;
const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();

function len(n: number): number[] {
  if (n < 0x80) return [n];
  const out: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) out.unshift(v & 0xff);
  return [0x80 | out.length, ...out];
}
function tlv(tag: number, ...parts: Uint8Array[]): Uint8Array {
  const body = parts.reduce((n, p) => n + p.length, 0);
  const head = [tag, ...len(body)];
  const out = new Uint8Array(head.length + body);
  out.set(head, 0);
  let o = head.length;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
const seq = (...p: Uint8Array[]) => tlv(0x30, ...p);
const set = (...p: Uint8Array[]) => tlv(0x31, ...p);
const oid = (...b: number[]) => tlv(0x06, Uint8Array.from(b));
function int(bytes: Uint8Array): Uint8Array {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0 && (bytes[i + 1]! & 0x80) === 0) i++;
  const v = bytes.subarray(i);
  return tlv(0x02, v[0]! & 0x80 ? Uint8Array.of(0, ...v) : v);
}
const small = (n: number) => int(Uint8Array.of(n));
const bits = (unused: number, b: Uint8Array) => tlv(0x03, Uint8Array.of(unused, ...b));
const bool = (v: boolean) => tlv(0x01, Uint8Array.of(v ? 0xff : 0));
const octets = (b: Uint8Array) => tlv(0x04, b);

const OID_ECDSA_SHA384 = oid(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x03);
const ALG = seq(OID_ECDSA_SHA384);

function name(cn: string): Uint8Array {
  return seq(set(seq(oid(0x55, 0x04, 0x03), tlv(0x0c, enc.encode(cn)))));
}
function time(ms: number): Uint8Array {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  const rest = `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  const y = d.getUTCFullYear();
  return y < 2050 ? tlv(0x17, enc.encode(`${p(y % 100)}${rest}`)) : tlv(0x18, enc.encode(`${y}${rest}`));
}
function spki(pub: Uint8Array): Uint8Array {
  return seq(seq(oid(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01), oid(0x2b, 0x81, 0x04, 0x00, 0x22)), bits(0, pub));
}
function rawToDerSig(raw: Uint8Array): Uint8Array {
  return seq(int(raw.subarray(0, 48)), int(raw.subarray(48)));
}

export interface CertOptions {
  subject: string;
  issuer: string;
  publicKey: Uint8Array;
  signer: CryptoKey;
  notBeforeMs: number;
  notAfterMs: number;
  ca: boolean;
  pathLen?: number;
  /** keyUsage 첫 바이트와 남는 비트 수. null이면 확장을 넣지 않는다 */
  keyUsage?: { byte: number; unused: number } | null;
  /** 모르는 critical 확장을 넣는다 */
  unknownCritical?: boolean;
}

export async function makeCert(o: CertOptions): Promise<Uint8Array> {
  const bc = o.ca ? seq(bool(true), ...(o.pathLen === undefined ? [] : [small(o.pathLen)])) : seq();
  const ku = o.keyUsage === undefined ? (o.ca ? { byte: 0x06, unused: 1 } : { byte: 0x80, unused: 7 }) : o.keyUsage;
  const exts = [seq(oid(0x55, 0x1d, 0x13), bool(true), octets(bc))];
  if (ku) exts.push(seq(oid(0x55, 0x1d, 0x0f), bool(true), octets(bits(ku.unused, Uint8Array.of(ku.byte)))));
  if (o.unknownCritical) exts.push(seq(oid(0x2a, 0x03, 0x04), bool(true), octets(tlv(0x05, new Uint8Array(0)))));
  const serial = globalThis.crypto.getRandomValues(new Uint8Array(16));
  serial[0] = serial[0]! & 0x7f;
  const tbs = seq(
    tlv(0xa0, small(2)),
    int(serial),
    ALG,
    name(o.issuer),
    seq(time(o.notBeforeMs), time(o.notAfterMs)),
    name(o.subject),
    spki(o.publicKey),
    tlv(0xa3, seq(...exts)),
  );
  const raw = new Uint8Array(await subtle.sign(SHA384, o.signer, new Uint8Array(tbs)));
  return seq(tbs, ALG, bits(0, rawToDerSig(raw)));
}

export interface KeyPair {
  privateKey: CryptoKey;
  publicKey: Uint8Array;
}

export async function p384(): Promise<KeyPair> {
  const kp = (await subtle.generateKey(P384, true, ["sign", "verify"])) as CryptoKeyPair;
  return { privateKey: kp.privateKey, publicKey: new Uint8Array(await subtle.exportKey("raw", kp.publicKey)) };
}

const HOUR = 3_600_000;

export interface TestChain {
  root: Uint8Array;
  /** 증명 문서 cabundle(루트 → 중간) */
  cabundle: Uint8Array[];
  /** 리프 인증서 */
  certificate: Uint8Array;
  leaf: KeyPair;
}

/** 루트 → 중간 → 리프 사슬. 리프는 nowMs 기준 ±3시간 유효(Nitro 리프처럼 짧다) */
export async function makeTestChain(nowMs: number, o: { leafNotAfterMs?: number; leafCa?: boolean; interCa?: boolean; interKeyUsage?: { byte: number; unused: number } | null; rootPathLen?: number; leafUnknownCritical?: boolean } = {}): Promise<TestChain> {
  const root = await p384();
  const inter = await p384();
  const leaf = await p384();
  const rootCert = await makeCert({ subject: "test-nitro-root", issuer: "test-nitro-root", publicKey: root.publicKey, signer: root.privateKey, notBeforeMs: nowMs - 1000 * HOUR, notAfterMs: nowMs + 1000 * HOUR, ca: true, ...(o.rootPathLen === undefined ? {} : { pathLen: o.rootPathLen }) });
  const interCert = await makeCert({
    subject: "test-nitro-zonal",
    issuer: "test-nitro-root",
    publicKey: inter.publicKey,
    signer: root.privateKey,
    notBeforeMs: nowMs - 24 * HOUR,
    notAfterMs: nowMs + 24 * HOUR,
    ca: o.interCa ?? true,
    pathLen: 0,
    ...(o.interKeyUsage === undefined ? {} : { keyUsage: o.interKeyUsage }),
  });
  const leafCert = await makeCert({
    subject: "test-nitro-enclave",
    issuer: "test-nitro-zonal",
    publicKey: leaf.publicKey,
    signer: inter.privateKey,
    notBeforeMs: nowMs - 3 * HOUR,
    notAfterMs: o.leafNotAfterMs ?? nowMs + 3 * HOUR,
    ca: o.leafCa ?? false,
    ...(o.leafUnknownCritical ? { unknownCritical: true } : {}),
  });
  return { root: rootCert, cabundle: [rootCert, interCert], certificate: leafCert, leaf };
}

export const TEST_PCRS = { pcr0: "a1".repeat(48), pcr1: "b2".repeat(48), pcr2: "c3".repeat(48) };
const fromHex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));

export interface DocOptions {
  chain: TestChain;
  timestampMs: number;
  publicKey: Uint8Array | null;
  userData: Uint8Array | null;
  nonce: Uint8Array | null;
  pcrs?: { pcr0: string; pcr1: string; pcr2: string };
  /** 문서에 넣을 cabundle(기본: 사슬의 cabundle) */
  cabundle?: Uint8Array[];
  /** 서명할 리프 키(기본: 사슬의 리프) */
  signer?: CryptoKey;
}

/** COSE_Sign1 증명 문서(NSM과 같은 모양, 서명은 리프 키로 진짜 ES384) */
export async function makeAttestationDoc(o: DocOptions): Promise<Uint8Array> {
  const pcrs = o.pcrs ?? TEST_PCRS;
  const pcrMap = new Map<number, Uint8Array>([
    [0, fromHex(pcrs.pcr0)],
    [1, fromHex(pcrs.pcr1)],
    [2, fromHex(pcrs.pcr2)],
    [3, new Uint8Array(48)],
    [4, new Uint8Array(48).fill(0x44)],
  ]);
  const payload = encodeCbor(
    new Map<string, CborInput>([
      ["module_id", "i-0123456789abcdef0-enc0123456789abcd"],
      ["digest", "SHA384"],
      ["timestamp", o.timestampMs],
      ["pcrs", pcrMap],
      ["certificate", o.chain.certificate],
      ["cabundle", o.cabundle ?? o.chain.cabundle],
      ["public_key", o.publicKey],
      ["user_data", o.userData],
      ["nonce", o.nonce],
    ]),
  );
  const prot = encodeCbor(new Map([[1, -35]]));
  const tbs = encodeCbor(["Signature1", prot, new Uint8Array(0), payload]);
  const sig = new Uint8Array(await subtle.sign(SHA384, o.signer ?? o.chain.leaf.privateKey, new Uint8Array(tbs)));
  return encodeCbor([prot, new Map(), payload, sig]);
}

/** 가짜 enclave 부팅: 봉인 키(ECDH)·서명 키(ECDSA) P-256과 boot_info. 개인키는 시험에서 봉인 열기·확인 응답 서명에 쓴다 */
export interface TestEnclaveBoot {
  boot: EnclaveBootInfo;
  sealPrivate: CryptoKey;
  signPrivate: CryptoKey;
  sealSec1: Uint8Array;
  /** 이 부팅 키를 묶은 user_data */
  userData: Uint8Array;
}

export async function makeTestEnclaveBoot(): Promise<TestEnclaveBoot> {
  const seal = (await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"])) as CryptoKeyPair;
  const sign = (await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign"])) as CryptoKeyPair;
  const jwk = async (k: CryptoKey) => {
    const { kty, crv, x, y } = await subtle.exportKey("jwk", k);
    return { kty: kty as "EC", crv: crv as "P-256", x: x!, y: y! };
  };
  const boot: EnclaveBootInfo = {
    format: "elysia-aid.enclave-boot",
    version: 1,
    boot_id: bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(16))),
    signing: "enabled",
    mode: "test",
    seal_public_key: await jwk(seal.publicKey),
    sign_public_key: await jwk(sign.publicKey),
  };
  return {
    boot,
    sealPrivate: seal.privateKey,
    signPrivate: sign.privateKey,
    sealSec1: new Uint8Array(await subtle.exportKey("raw", seal.publicKey)),
    userData: enclaveAttestUserData(boot),
  };
}
