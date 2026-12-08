import { sha256 } from "@noble/hashes/sha256";
import { bytesEqual, bytesToHex, hexToBytes } from "./bytes.js";
import { type CborMap, type CborValue, CborError, decodeCbor, encodeCbor } from "./cbor.js";
import { awsNitroRootG1 } from "./nitro-root.js";
import { EnclaveBootInfo, type EnclavePublicJwk, p256JwkSec1 } from "./wire.js";
import { type ChainFailure, verifyCertChain, verifyP384 } from "./x509.js";

/**
 * Nitro 증명 문서(COSE_Sign1, ES384) 해석(이슈 #136)과 금고 쪽 검증(이슈 #156, 자동 실행 E4).
 *
 * - `parseNitroAttestation`은 구조만 읽는다(서명 검증 없음). 그 결과만으로 봉인을 결정하면 안 된다.
 * - `verifyNitroDocument`: COSE_Sign1 서명(ES384)을 리프 인증서 키로 검증하고, 인증서 사슬을 코드에 고정한
 *   AWS Nitro 루트(nitro-root.ts)까지 검증한다(각 인증서 유효 기간 포함, x509.ts).
 * - `verifyEnclaveAttestation`: 금고가 봉인 직전에 부르는 관문. 위 검증 + 금고가 만든 nonce, 타임스탬프 범위(금고 시각 ±5분),
 *   public_key = boot_info 봉인 공개키, user_data = enclave가 스스로 채운 부팅 키 묶음 해시(`enclaveAttestUserData`).
 *   PCR을 받을지는 이 함수가 정하지 않는다: 금고가 허용 목록 관문(allowlist.ts `canSealTo`)으로만 정한다.
 * - payload에 모르는 키가 있으면 거부한다(막는 쪽, E4 결정). AWS가 필드를 더하면 봉인이 멈추고 금고 갱신이 필요하다.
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

/**
 * 디버그 모드 enclave는 PCR0·1·2가 모두 0이다. **표시·개발 시험용**이다: 금고가 받을지는 허용 목록 관문(`canSealTo`,
 * PCR0/1/2 정확 일치)만으로 정한다(허용 목록 형식이 0으로만 된 PCR을 거부하므로 디버그 문서는 거기서 막힌다).
 */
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

/**
 * 개발 인스턴스 시험용 대조(서명 검증 없음, 봉인 판단에 쓰지 않는다). 문제 목록이 비면 기대와 같다.
 * userData에는 `enclaveAttestUserData(boot_info)`를 넣는다(E4부터 enclave가 스스로 채운다).
 */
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
  if (!bytesEqual(got, ud)) out.push("user_data differs from the expected value");
  return out;
}

// ── enclave가 스스로 채우는 user_data(E4) ─────────────────────────────

/** user_data 해시의 도메인 문자열. 바꾸면 enclave PCR과 금고 검증이 함께 바뀐다 */
export const ATTEST_BINDING_DOMAIN = "elysia-aid.enclave-attest-binding v1";
/** user_data 길이(SHA-256) */
export const ATTEST_USER_DATA_BYTES = 32;

/**
 * 증명 문서 user_data: SHA-256(도메인 ‖ 0x00 ‖ 부팅 ID 16바이트 ‖ 봉인 공개키 SEC1 65바이트 ‖ 서명 공개키 SEC1 65바이트).
 * enclave는 요청에서 user_data를 받지 않고 이 값을 스스로 넣는다(이슈 #156 할 일 1). 금고는 boot_info로 같은 값을 계산해
 * 문서와 같은지 본다. 같으면 boot_info의 서명 공개키(영수증·철회 확인 응답 서명 키)가 이 증명에 묶인다.
 * 필드 길이가 모두 고정이라 이어 붙인 값이 두 가지로 읽히지 않는다.
 * **boot_info의 `signing`·`mode`는 묶지 않는다**: 호스트가 바꿀 수 있으므로 금고는 모드·실제 여부를 boot_info로 판단하거나
 * 표시하지 않는다. 판단은 PCR(허용 목록 항목의 build)로만 한다(다음 PCR 변경 때 묶음에 넣을지 사람이 정한다).
 */
export function enclaveAttestUserData(boot: { boot_id: string; seal_public_key: EnclavePublicJwk; sign_public_key: EnclavePublicJwk }): Uint8Array {
  const id = hexToBytes(boot.boot_id);
  if (id.length !== 16) throw new Error("boot_id must be 16 bytes");
  const parts = [new TextEncoder().encode(ATTEST_BINDING_DOMAIN), Uint8Array.of(0), id, p256JwkSec1(boot.seal_public_key), p256JwkSec1(boot.sign_public_key)];
  const msg = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    msg.set(p, o);
    o += p.length;
  }
  return sha256(msg);
}

// ── 증명 문서 검증(E4) ────────────────────────────────────────────

/** COSE_Sign1 서명 대상(RFC 9052 4.4): ["Signature1", protected, external_aad(빈 바이트), payload] */
export function coseSign1ToBeSigned(att: NitroAttestation): Uint8Array {
  return encodeCbor(["Signature1", att.cose.protected, new Uint8Array(0), att.cose.payload]);
}

export type NitroDocumentFailure =
  /** CBOR·COSE·payload 모양이 틀림 */
  | "malformed"
  | ChainFailure
  /** COSE_Sign1 서명이 리프 인증서 키로 검증되지 않는다(문서 변조) */
  | "signature_invalid";

export interface NitroVerifyOptions {
  /** 인증서 유효 기간을 볼 시각(금고 시각, 유닉스 ms) */
  nowMs: number;
  /**
   * 믿는 루트 인증서 DER. **시험에서만 넘긴다.** 금고 코드는 넘기지 않고 고정한 AWS Nitro 루트(nitro-root.ts)를 쓴다.
   */
  trustRoot?: Uint8Array;
  subtle?: SubtleCrypto;
}

export type NitroDocumentResult = { ok: true; att: NitroAttestation } | { ok: false; code: NitroDocumentFailure; detail: string };

/** 증명 문서의 서명·인증서 사슬을 검증한다. 통과하면 해석 결과를 돌려준다 */
export async function verifyNitroDocument(document: Uint8Array, opts: NitroVerifyOptions): Promise<NitroDocumentResult> {
  const subtle = opts.subtle ?? globalThis.crypto.subtle;
  let att: NitroAttestation;
  try {
    att = parseNitroAttestation(document);
  } catch (e) {
    if (e instanceof AttestationFormatError || e instanceof CborError) return { ok: false, code: "malformed", detail: e.message.slice(0, 200) };
    throw e;
  }
  const chain = await verifyCertChain([...att.cabundle, att.certificate], opts.trustRoot ?? awsNitroRootG1(), opts.nowMs, subtle);
  if (!chain.ok) return chain;
  if (!(await verifyP384(chain.leaf.publicKey, att.cose.signature, coseSign1ToBeSigned(att), subtle))) {
    return { ok: false, code: "signature_invalid", detail: "COSE_Sign1 signature does not verify with the leaf certificate" };
  }
  return { ok: true, att };
}

/** 증명 문서 timestamp와 금고 시각의 허용 차이(앞뒤 모두). 넘으면 거부 */
export const ATTESTATION_MAX_SKEW_MS = 5 * 60 * 1000;

export type EnclaveAttestationFailure =
  | NitroDocumentFailure
  /** boot_info 형식이 틀리거나 attest 응답의 부팅 ID와 다르다 */
  | "boot_mismatch"
  /** 문서 nonce가 금고가 이번에 만든 nonce가 아니다 */
  | "nonce_mismatch"
  /** 문서 timestamp가 금고 시각 ±5분 밖이다 */
  | "timestamp_out_of_range"
  /** 문서 public_key가 boot_info 봉인 공개키가 아니다 */
  | "public_key_mismatch"
  /** 문서 user_data가 boot_info 키 묶음 해시가 아니다(서명 공개키가 증명에 묶이지 않음) */
  | "user_data_mismatch"
  /** PCR0/1/2가 없거나 SHA-384 길이가 아니다 */
  | "pcr_missing";

/** 검증을 통과한 enclave: 봉인 공개키·서명 공개키가 증명에 묶여 있다 */
export interface VerifiedEnclaveAttestation {
  boot: EnclaveBootInfo;
  pcrs: { pcr0: string; pcr1: string; pcr2: string };
  timestampMs: number;
  moduleId: string;
}

export type EnclaveAttestationResult = { ok: true; value: VerifiedEnclaveAttestation } | { ok: false; code: EnclaveAttestationFailure; detail: string };

export interface EnclaveAttestationInput {
  /** attest 응답의 증명 문서(base64를 푼 바이트) */
  document: Uint8Array;
  /** boot_info 응답의 boot(호스트를 거쳐 온 값. user_data 대조를 통과해야 믿는다) */
  boot: unknown;
  /** attest 응답의 boot_id */
  attestBootId: string;
  /** 금고가 이번 봉인 직전에 만든 nonce */
  nonce: Uint8Array;
}

/**
 * 금고 봉인 관문의 증명 부분(이슈 #156 할 일 2). 하나라도 어긋나면 거부한다.
 * 1회용 nonce(같은 nonce 재사용 거부)와 허용 목록 대조(`canSealTo`)는 금고(packages/vault/src/enclave)가 이 함수 앞뒤에서 한다.
 */
export async function verifyEnclaveAttestation(input: EnclaveAttestationInput, opts: NitroVerifyOptions): Promise<EnclaveAttestationResult> {
  const boot = EnclaveBootInfo.safeParse(input.boot);
  if (!boot.success) return { ok: false, code: "boot_mismatch", detail: "boot_info is malformed" };
  if (boot.data.boot_id !== input.attestBootId) return { ok: false, code: "boot_mismatch", detail: "attest boot_id differs from boot_info" };
  if (input.nonce.length < 16) return { ok: false, code: "nonce_mismatch", detail: "vault nonce must be at least 16 bytes" };

  const doc = await verifyNitroDocument(input.document, opts);
  if (!doc.ok) return doc;
  const att = doc.att;
  if (!Number.isFinite(opts.nowMs) || Math.abs(opts.nowMs - att.timestampMs) > ATTESTATION_MAX_SKEW_MS) {
    return { ok: false, code: "timestamp_out_of_range", detail: "attestation timestamp is too far from the vault clock" };
  }
  if (!att.nonce || !bytesEqual(att.nonce, input.nonce)) return { ok: false, code: "nonce_mismatch", detail: "document nonce is not this vault challenge" };
  if (!att.publicKey || !bytesEqual(att.publicKey, p256JwkSec1(boot.data.seal_public_key))) {
    return { ok: false, code: "public_key_mismatch", detail: "document public_key is not the boot seal key" };
  }
  if (!att.userData || !bytesEqual(att.userData, enclaveAttestUserData(boot.data))) {
    return { ok: false, code: "user_data_mismatch", detail: "document user_data does not bind the boot keys" };
  }
  const pcr = (i: number) => {
    const v = att.pcrs.get(i);
    return v && v.length === 48 ? bytesToHex(v) : null;
  };
  const [pcr0, pcr1, pcr2] = [pcr(0), pcr(1), pcr(2)];
  if (pcr0 === null || pcr1 === null || pcr2 === null) return { ok: false, code: "pcr_missing", detail: "PCR0/1/2 must be SHA-384 values" };
  return { ok: true, value: { boot: boot.data, pcrs: { pcr0, pcr1, pcr2 }, timestampMs: att.timestampMs, moduleId: att.moduleId } };
}
