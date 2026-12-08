import { bytesEqual } from "./bytes.js";
import { DER, type DerNode, DerError, derBitString, derBoolean, derChildren, derOne, derSmallInteger, derTime, derUnsignedInteger, expectTag } from "./der.js";

/**
 * Nitro 증명 문서의 X.509 인증서 사슬 검증(이슈 #156, 자동 실행 E4). 외부 라이브러리 없이 WebCrypto(ECDSA P-384)만 쓴다.
 *
 * 받는 인증서는 AWS Nitro 사슬 모양만이다(그 밖은 거부, 막는 쪽):
 * - X.509 v3, 서명 알고리즘 ecdsa-with-SHA384(매개변수 없음), 공개키 id-ecPublicKey + secp384r1(비압축 점 97바이트).
 * - 확장: basicConstraints·keyUsage는 해석해 검사한다. 모르는 확장이 critical이면 거부한다(RFC 5280 4.2). 같은 확장 두 번은 거부.
 *
 * 사슬 검사(`verifyCertChain`):
 * - 사슬 = [루트, 중간…, 리프]. 루트는 코드에 고정한 바이트와 **정확히 같아야** 한다(이름·키만 같은 다른 인증서 거부).
 * - 모든 인증서가 검사 시각에 유효 기간 안이어야 한다.
 * - 각 인증서의 발급자 이름(DER 바이트) = 위 인증서의 주체 이름, 서명은 위 인증서 공개키로 검증된다.
 * - 위 인증서는 CA(basicConstraints cA=TRUE)이고 keyUsage에 keyCertSign이 있어야 하며, pathLenConstraint를 지킨다.
 * - 리프는 CA가 아니어야 하고, keyUsage가 있으면 digitalSignature가 있어야 한다.
 * 인증서 폐기 목록(CRL)은 보지 않는다(금고는 외부에 연결하지 않는다). Nitro 리프는 수 시간짜리라 유효 기간으로 대신한다.
 */

export class X509Error extends Error {
  constructor(
    readonly code: "malformed" | "unsupported",
    message: string,
  ) {
    super(`x509: ${message}`);
    this.name = "X509Error";
  }
}

const OID_ECDSA_SHA384 = Uint8Array.of(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x03);
const OID_EC_PUBLIC_KEY = Uint8Array.of(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01);
const OID_SECP384R1 = Uint8Array.of(0x2b, 0x81, 0x04, 0x00, 0x22);
const OID_BASIC_CONSTRAINTS = Uint8Array.of(0x55, 0x1d, 0x13);
const OID_KEY_USAGE = Uint8Array.of(0x55, 0x1d, 0x0f);

/** keyUsage 비트(첫 바이트 기준): digitalSignature(0)=0x80, keyCertSign(5)=0x04 */
const KU_DIGITAL_SIGNATURE = 0x80;
const KU_KEY_CERT_SIGN = 0x04;

/** 사슬 길이 상한(루트 포함). AWS Nitro 사슬은 루트·지역·영역·인스턴스·리프 다섯 장 안팎이다 */
export const MAX_CHAIN_LENGTH = 8;

export interface X509Certificate {
  der: Uint8Array;
  /** 서명 대상(tbsCertificate TLV 전체) */
  tbs: Uint8Array;
  /** 발급자·주체 이름(DER TLV 그대로, 바이트 비교) */
  issuer: Uint8Array;
  subject: Uint8Array;
  notBeforeMs: number;
  notAfterMs: number;
  /** P-384 공개키(SEC1 비압축 97바이트) */
  publicKey: Uint8Array;
  isCa: boolean;
  pathLen: number | null;
  /** keyUsage 첫 바이트(없으면 null) */
  keyUsage: number | null;
  /** ECDSA 서명 raw(r‖s, 96바이트) */
  signature: Uint8Array;
}

const malformed = (m: string): never => {
  throw new X509Error("malformed", m);
};
const unsupported = (m: string): never => {
  throw new X509Error("unsupported", m);
};

/** AlgorithmIdentifier가 ecdsa-with-SHA384(매개변수 없음)인지 */
function expectEcdsaSha384(node: DerNode | undefined, what: string): void {
  const alg = derChildren(expectTag(node, DER.SEQUENCE, what));
  if (alg.length !== 1 || alg[0]!.tag !== DER.OID || !bytesEqual(alg[0]!.value, OID_ECDSA_SHA384)) unsupported(`${what} must be ecdsa-with-SHA384`);
}

/** DER ECDSA-Sig-Value(SEQUENCE{r, s}) → raw r‖s(각 48바이트) */
function ecdsaDerToRaw(sig: Uint8Array): Uint8Array {
  const parts = derChildren(expectTag(derOne(sig), DER.SEQUENCE, "signature value"));
  if (parts.length !== 2) malformed("signature value must have r and s");
  const out = new Uint8Array(96);
  parts.forEach((p, i) => {
    const v = derUnsignedInteger(p, i === 0 ? "r" : "s");
    if (v.length > 48) malformed("signature integer too large");
    out.set(v, i * 48 + (48 - v.length));
  });
  return out;
}

function parseSpki(node: DerNode | undefined): Uint8Array {
  const spki = derChildren(expectTag(node, DER.SEQUENCE, "subjectPublicKeyInfo"));
  if (spki.length !== 2) malformed("subjectPublicKeyInfo shape");
  const alg = derChildren(expectTag(spki[0], DER.SEQUENCE, "spki algorithm"));
  if (alg.length !== 2 || alg[0]!.tag !== DER.OID || alg[1]!.tag !== DER.OID) unsupported("public key must be id-ecPublicKey with a named curve");
  if (!bytesEqual(alg[0]!.value, OID_EC_PUBLIC_KEY) || !bytesEqual(alg[1]!.value, OID_SECP384R1)) unsupported("public key must be P-384");
  const { unused, bytes } = derBitString(spki[1]!, "subjectPublicKey");
  if (unused !== 0 || bytes.length !== 97 || bytes[0] !== 0x04) unsupported("P-384 public key must be an uncompressed point");
  return bytes;
}

function parseExtensions(node: DerNode | undefined): { isCa: boolean; pathLen: number | null; keyUsage: number | null } {
  const out = { isCa: false, pathLen: null as number | null, keyUsage: null as number | null };
  if (!node) return out;
  const wrapped = derChildren(node);
  if (wrapped.length !== 1) malformed("extensions wrapper");
  const exts = derChildren(expectTag(wrapped[0], DER.SEQUENCE, "extensions"));
  if (exts.length === 0) malformed("empty extensions");
  const seen: Uint8Array[] = [];
  for (const ext of exts) {
    const f = derChildren(expectTag(ext, DER.SEQUENCE, "extension"));
    if (f.length < 2 || f.length > 3) malformed("extension shape");
    const oid = expectTag(f[0], DER.OID, "extension id").value;
    if (seen.some((s) => bytesEqual(s, oid))) malformed("duplicate extension");
    seen.push(oid);
    const critical = f.length === 3 ? derBoolean(f[1]!, "extension critical") : false;
    const value = expectTag(f[f.length - 1], DER.OCTET_STRING, "extension value").value;
    if (bytesEqual(oid, OID_BASIC_CONSTRAINTS)) {
      const bc = derChildren(expectTag(derOne(value), DER.SEQUENCE, "basicConstraints"));
      let i = 0;
      if (bc[i]?.tag === DER.BOOLEAN) out.isCa = derBoolean(bc[i++]!, "cA");
      if (bc[i]?.tag === DER.INTEGER) out.pathLen = derSmallInteger(bc[i++]!, "pathLenConstraint");
      if (i !== bc.length) malformed("basicConstraints shape");
      if (out.pathLen !== null && !out.isCa) malformed("pathLenConstraint without cA");
    } else if (bytesEqual(oid, OID_KEY_USAGE)) {
      const { bytes } = derBitString(derOne(value), "keyUsage");
      out.keyUsage = bytes[0] ?? 0;
    } else if (critical) {
      unsupported("unknown critical extension");
    }
  }
  return out;
}

/** DER 인증서 한 장을 읽는다. AWS Nitro 사슬 모양이 아니면 X509Error */
export function parseX509(der: Uint8Array): X509Certificate {
  try {
    const cert = derChildren(expectTag(derOne(der), DER.SEQUENCE, "certificate"));
    if (cert.length !== 3) malformed("certificate must have 3 parts");
    const [tbsNode, sigAlg, sigVal] = cert as [DerNode, DerNode, DerNode];
    const tbs = derChildren(expectTag(tbsNode, DER.SEQUENCE, "tbsCertificate"));
    let i = 0;
    // version [0] EXPLICIT: v3(2)만
    const ver = tbs[i++];
    if (!ver || ver.tag !== 0xa0) unsupported("only X.509 v3 certificates are accepted");
    const verInner = derChildren(ver!);
    if (verInner.length !== 1 || derSmallInteger(verInner[0]!, "version") !== 2) unsupported("only X.509 v3 certificates are accepted");
    derUnsignedInteger(tbs[i++]!, "serialNumber");
    expectEcdsaSha384(tbs[i++], "tbs signature algorithm");
    const issuer = expectTag(tbs[i++], DER.SEQUENCE, "issuer").tlv;
    const validity = derChildren(expectTag(tbs[i++], DER.SEQUENCE, "validity"));
    if (validity.length !== 2) malformed("validity shape");
    const notBeforeMs = derTime(validity[0]!, "notBefore");
    const notAfterMs = derTime(validity[1]!, "notAfter");
    if (notAfterMs < notBeforeMs) malformed("notAfter before notBefore");
    const subject = expectTag(tbs[i++], DER.SEQUENCE, "subject").tlv;
    const publicKey = parseSpki(tbs[i++]);
    // issuerUniqueID [1]·subjectUniqueID [2]는 쓰지 않는다(있으면 거부, AWS 인증서에 없다)
    const extNode = tbs[i]?.tag === 0xa3 ? tbs[i++] : undefined;
    if (i !== tbs.length) unsupported("unexpected tbsCertificate fields");
    const ext = parseExtensions(extNode);
    expectEcdsaSha384(sigAlg, "certificate signature algorithm");
    const { unused, bytes } = derBitString(sigVal, "signatureValue");
    if (unused !== 0) malformed("signature bit string");
    return { der, tbs: tbsNode.tlv, issuer, subject, notBeforeMs, notAfterMs, publicKey, ...ext, signature: ecdsaDerToRaw(bytes) };
  } catch (e) {
    if (e instanceof X509Error) throw e;
    if (e instanceof DerError) throw new X509Error("malformed", e.message);
    throw e;
  }
}

export type ChainFailure =
  /** 인증서를 읽을 수 없거나 받지 않는 모양 */
  | "cert_invalid"
  /** 사슬 첫 장이 고정한 루트가 아니다 */
  | "root_mismatch"
  /** 발급자·주체가 이어지지 않거나 서명이 위 인증서 키로 검증되지 않는다 */
  | "chain_broken"
  /** CA 제약(cA·keyCertSign·경로 길이)·리프 제약 위반 */
  | "chain_constraint"
  /** 검사 시각이 어느 인증서의 유효 기간 밖이다 */
  | "cert_expired";

export type ChainResult = { ok: true; leaf: X509Certificate } | { ok: false; code: ChainFailure; detail: string };

const P384 = { name: "ECDSA", namedCurve: "P-384" } as const;
const SHA384 = { name: "ECDSA", hash: "SHA-384" } as const;
/** WebCrypto가 받는 ArrayBuffer 바탕 사본 */
const ab = (u: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(u);

/** P-384 공개키(SEC1 비압축)로 raw ECDSA-SHA384 서명을 검증한다. 키·서명 모양이 틀리면 false */
export async function verifyP384(publicKey: Uint8Array, signature: Uint8Array, data: Uint8Array, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<boolean> {
  try {
    const key = await subtle.importKey("raw", ab(publicKey), P384, false, ["verify"]);
    return await subtle.verify(SHA384, key, ab(signature), ab(data));
  } catch {
    return false;
  }
}

/**
 * 사슬 검증. chain = [루트, 중간…, 리프](Nitro 증명 문서의 cabundle 뒤에 certificate를 붙인 순서).
 * root는 고정 루트 인증서 DER, nowMs는 검사 시각(금고 시각).
 */
export async function verifyCertChain(chain: readonly Uint8Array[], root: Uint8Array, nowMs: number, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<ChainResult> {
  if (chain.length < 2 || chain.length > MAX_CHAIN_LENGTH) return { ok: false, code: "cert_invalid", detail: `chain length ${chain.length}` };
  if (!bytesEqual(chain[0]!, root)) return { ok: false, code: "root_mismatch", detail: "first certificate is not the pinned AWS Nitro root" };
  let certs: X509Certificate[];
  try {
    certs = chain.map((c) => parseX509(c));
  } catch (e) {
    return { ok: false, code: "cert_invalid", detail: e instanceof Error ? e.message : "unreadable certificate" };
  }
  const n = certs.length;
  for (let i = 0; i < n; i++) {
    const c = certs[i]!;
    if (nowMs < c.notBeforeMs || nowMs > c.notAfterMs) return { ok: false, code: "cert_expired", detail: `certificate ${i} is outside its validity period` };
    if (i === 0) continue;
    const parent = certs[i - 1]!;
    if (!bytesEqual(c.issuer, parent.subject)) return { ok: false, code: "chain_broken", detail: `certificate ${i} issuer is not certificate ${i - 1} subject` };
    if (!parent.isCa || parent.keyUsage === null || (parent.keyUsage & KU_KEY_CERT_SIGN) === 0) {
      return { ok: false, code: "chain_constraint", detail: `certificate ${i - 1} is not a signing CA` };
    }
    // 이 CA 아래(리프 제외)에 오는 CA 수가 pathLenConstraint를 넘지 않아야 한다
    if (parent.pathLen !== null && n - i - 1 > parent.pathLen) return { ok: false, code: "chain_constraint", detail: `certificate ${i - 1} path length exceeded` };
    if (!(await verifyP384(parent.publicKey, c.signature, c.tbs, subtle))) return { ok: false, code: "chain_broken", detail: `certificate ${i} signature does not verify` };
  }
  const leaf = certs[n - 1]!;
  if (leaf.isCa) return { ok: false, code: "chain_constraint", detail: "leaf certificate is a CA" };
  if (leaf.keyUsage !== null && (leaf.keyUsage & KU_DIGITAL_SIGNATURE) === 0) return { ok: false, code: "chain_constraint", detail: "leaf certificate cannot sign" };
  return { ok: true, leaf };
}
