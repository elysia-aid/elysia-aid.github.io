import { bytesEqual, bytesToHex } from "./bytes.js";
import { type CborMap, type CborValue, decodeCbor } from "./cbor.js";

/**
 * Nitro 증명 문서(COSE_Sign1, ES384) 구조 해석(이슈 #136).
 *
 * **이 파일은 서명과 인증서 사슬을 검증하지 않는다.** 결과는 개발 인스턴스 시험(PCR·공개키·nonce 대조)용이고,
 * 금고가 봉인을 결정하는 근거로 쓰면 안 된다. 서명·AWS Nitro 루트 인증서 사슬·시각 검증은 E4(금고 증명 검증)에서 한다.
 * 형식은 AWS "Nitro Enclaves attestation document" 명세를 따른다.
 */

export interface NitroAttestation {
  moduleId: string;
  digest: "SHA384";
  /** NSM 시각(ms) */
  timestampMs: number;
  /** PCR 번호 → 값 */
  pcrs: Map<number, Uint8Array>;
  certificate: Uint8Array;
  cabundle: Uint8Array[];
  publicKey: Uint8Array | null;
  userData: Uint8Array | null;
  nonce: Uint8Array | null;
  /** COSE_Sign1 원문 조각(E4 서명 검증용) */
  cose: { protected: Uint8Array; payload: Uint8Array; signature: Uint8Array };
}

export class AttestationFormatError extends Error {
  constructor(message: string) {
    super(`attestation: ${message}`);
    this.name = "AttestationFormatError";
  }
}

const fail = (m: string): never => {
  throw new AttestationFormatError(m);
};

const isMap = (v: CborValue): v is CborMap => v instanceof Map;
const isBytes = (v: CborValue): v is Uint8Array => v instanceof Uint8Array;

function bytesField(m: CborMap, key: string, min: number, max: number): Uint8Array {
  const v = m.get(key);
  if (!isBytes(v)) return fail(`${key} must be a byte string`);
  if (v.length < min || v.length > max) return fail(`${key} length out of range`);
  return v;
}

function optionalBytes(m: CborMap, key: string, min: number, max: number): Uint8Array | null {
  const v = m.get(key);
  if (v === null || v === undefined) return null;
  if (!isBytes(v)) return fail(`${key} must be a byte string or null`);
  if (v.length < min || v.length > max) return fail(`${key} length out of range`);
  return v;
}

/** ES384(-35) */
const COSE_ALG_ES384 = -35;
const PAYLOAD_KEYS = new Set(["module_id", "digest", "timestamp", "pcrs", "certificate", "cabundle", "public_key", "user_data", "nonce"]);

/** 증명 문서의 구조를 해석한다(서명 검증 없음, 파일 머리말 참고) */
export function parseNitroAttestation(document: Uint8Array): NitroAttestation {
  let top = decodeCbor(document);
  // COSE_Sign1 태그(18)는 있어도 되고 없어도 된다(NSM은 태그 없이 준다)
  if (top !== null && typeof top === "object" && !Array.isArray(top) && !isMap(top) && !isBytes(top)) {
    if (top.tag !== 18) fail("unexpected CBOR tag");
    top = top.value;
  }
  if (!Array.isArray(top) || top.length !== 4) return fail("COSE_Sign1 must be a 4-element array");
  const [prot, unprot, payload, signature] = top;
  if (!isBytes(prot) || !isMap(unprot) || !isBytes(payload) || !isBytes(signature)) return fail("COSE_Sign1 element types");
  const hdr = decodeCbor(prot);
  if (!isMap(hdr) || hdr.get(1) !== COSE_ALG_ES384) fail("protected header alg must be ES384");
  if (signature.length !== 96) fail("ES384 signature must be 96 bytes");

  const body = decodeCbor(payload);
  if (!isMap(body)) return fail("payload must be a map");
  for (const k of body.keys()) if (typeof k !== "string" || !PAYLOAD_KEYS.has(k)) fail(`unexpected payload key ${String(k)}`);

  const moduleId = body.get("module_id");
  if (typeof moduleId !== "string" || moduleId.length === 0) fail("module_id must be non-empty text");
  if (body.get("digest") !== "SHA384") fail("digest must be SHA384");
  const ts = body.get("timestamp");
  if (typeof ts !== "number" || !Number.isSafeInteger(ts) || ts <= 0) fail("timestamp must be a positive integer");

  const rawPcrs = body.get("pcrs");
  if (!isMap(rawPcrs) || rawPcrs.size < 1 || rawPcrs.size > 32) return fail("pcrs must be a map with 1..32 entries");
  const pcrs = new Map<number, Uint8Array>();
  for (const [k, v] of rawPcrs) {
    if (typeof k !== "number" || !Number.isInteger(k) || k < 0 || k > 31) fail("pcr index out of range");
    if (!isBytes(v) || ![32, 48, 64].includes(v.length)) fail("pcr value must be 32, 48 or 64 bytes");
    pcrs.set(k as number, v as Uint8Array);
  }

  const certificate = bytesField(body, "certificate", 1, 1024);
  const rawBundle = body.get("cabundle");
  if (!Array.isArray(rawBundle) || rawBundle.length < 1) return fail("cabundle must be a non-empty array");
  const cabundle = rawBundle.map((c) => (isBytes(c) && c.length >= 1 && c.length <= 1024 ? c : fail("cabundle entry must be 1..1024 bytes")));

  return {
    moduleId: moduleId as string,
    digest: "SHA384",
    timestampMs: ts as number,
    pcrs,
    certificate,
    cabundle,
    publicKey: optionalBytes(body, "public_key", 1, 1024),
    userData: optionalBytes(body, "user_data", 0, 512),
    nonce: optionalBytes(body, "nonce", 0, 512),
    cose: { protected: prot, payload, signature },
  };
}

/** PCR 값(hex). 없으면 null */
export function pcrHex(att: NitroAttestation, index: number): string | null {
  const v = att.pcrs.get(index);
  return v ? bytesToHex(v) : null;
}

/** 디버그 모드 enclave는 PCR0·1·2가 모두 0이다. 금고는 이런 문서를 받지 않는다 */
export function isDebugAttestation(att: NitroAttestation): boolean {
  return [0, 1, 2].every((i) => {
    const v = att.pcrs.get(i);
    return v !== undefined && v.every((b) => b === 0);
  });
}

export interface AttestationExpectation {
  /** 정상 모드면 빌드 PCR0/1/2(hex 96자), 디버그 모드면 "debug" */
  pcrs: { pcr0: string; pcr1: string; pcr2: string } | "debug";
  publicKey: Uint8Array;
  nonce: Uint8Array;
  userData?: Uint8Array;
}

/** 개발 시험용 대조(서명 검증 없음). 문제 목록이 비면 기대와 같다 */
export function attestationProblems(att: NitroAttestation, exp: AttestationExpectation): string[] {
  const out: string[] = [];
  if (exp.pcrs === "debug") {
    if (!isDebugAttestation(att)) out.push("expected debug-mode PCR0/1/2 (all zero)");
  } else {
    const want = [exp.pcrs.pcr0, exp.pcrs.pcr1, exp.pcrs.pcr2];
    if (isDebugAttestation(att)) out.push("debug-mode attestation (PCR0/1/2 all zero) is not accepted");
    want.forEach((w, i) => {
      if (pcrHex(att, i) !== w.toLowerCase()) out.push(`PCR${i} differs from the build measurement`);
    });
  }
  if (!att.publicKey || !bytesEqual(att.publicKey, exp.publicKey)) out.push("public_key differs from the boot seal key");
  if (!att.nonce || !bytesEqual(att.nonce, exp.nonce)) out.push("nonce differs from the request");
  const ud = exp.userData ?? new Uint8Array(0);
  const got = att.userData ?? new Uint8Array(0);
  if (!bytesEqual(got, ud)) out.push("user_data differs from the request");
  return out;
}
