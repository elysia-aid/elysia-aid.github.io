/**
 * 작은 DER(ASN.1) 해독기(이슈 #156, 자동 실행 E4). Nitro 증명 문서의 X.509 인증서만 읽는다.
 *
 * - 엄격하게 읽는다: 정한 길이만(무한 길이 거부), 길이는 최소 바이트로만, 한 바이트 태그만(태그 번호 31 이상 거부),
 *   뒤에 남는 바이트 거부. 같은 인증서가 두 가지 바이트로 쓰이지 않게 하려는 것이다.
 * - 값 해석(정수·시각·비트 문자열)은 x509.ts가 필요한 만큼만 한다.
 * - 브라우저(금고)에서도 돌아야 하므로 Node 전용 API를 쓰지 않는다. 외부 라이브러리 없음(감사 대상, 규칙 7).
 */

export class DerError extends Error {
  constructor(message: string) {
    super(`der: ${message}`);
    this.name = "DerError";
  }
}

export interface DerNode {
  /** 태그 바이트(예: 0x30 SEQUENCE) */
  tag: number;
  /** 태그·길이·값 전체(서명 대상·이름 비교에 그대로 쓴다) */
  tlv: Uint8Array;
  /** 값 부분 */
  value: Uint8Array;
}

export const DER = {
  BOOLEAN: 0x01,
  INTEGER: 0x02,
  BIT_STRING: 0x03,
  OCTET_STRING: 0x04,
  NULL: 0x05,
  OID: 0x06,
  UTC_TIME: 0x17,
  GENERALIZED_TIME: 0x18,
  SEQUENCE: 0x30,
  SET: 0x31,
} as const;

/** 인증서 하나의 상한(증명 문서 형식 상한과 같은 자릿수) */
const MAX_LENGTH = 0x10000;
const MAX_DEPTH = 16;

/** buf[pos]에서 시작하는 TLV 하나를 읽는다. 돌려준 end는 다음 TLV의 시작 */
function readAt(buf: Uint8Array, pos: number): { node: DerNode; end: number } {
  if (pos >= buf.length) throw new DerError("truncated");
  const tag = buf[pos]!;
  if ((tag & 0x1f) === 0x1f) throw new DerError("multi-byte tags are not supported");
  let p = pos + 1;
  if (p >= buf.length) throw new DerError("truncated");
  const first = buf[p++]!;
  let len: number;
  if (first < 0x80) len = first;
  else if (first === 0x80) throw new DerError("indefinite length is not DER");
  else {
    const n = first & 0x7f;
    if (n > 3) throw new DerError("length too large");
    if (p + n > buf.length) throw new DerError("truncated");
    if (buf[p] === 0) throw new DerError("non-minimal length");
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[p + i]!;
    p += n;
    if (len < 0x80) throw new DerError("non-minimal length");
  }
  if (len > MAX_LENGTH) throw new DerError("length too large");
  if (len > buf.length - p) throw new DerError("truncated");
  const end = p + len;
  return { node: { tag, tlv: buf.subarray(pos, end), value: buf.subarray(p, end) }, end };
}

/** 바이트 전체가 TLV 정확히 하나여야 한다 */
export function derOne(buf: Uint8Array): DerNode {
  const { node, end } = readAt(buf, 0);
  if (end !== buf.length) throw new DerError("trailing bytes");
  return node;
}

/** 구성형(SEQUENCE·SET·문맥 태그) 값 안의 TLV 목록. 값 전체를 빈틈없이 덮어야 한다 */
export function derChildren(node: DerNode, depth = 0): DerNode[] {
  if (depth > MAX_DEPTH) throw new DerError("nested too deep");
  if ((node.tag & 0x20) === 0) throw new DerError("not a constructed value");
  const out: DerNode[] = [];
  let p = 0;
  while (p < node.value.length) {
    const { node: child, end } = readAt(node.value, p);
    out.push(child);
    p = end;
  }
  return out;
}

/** 태그가 맞는지 확인하고 그대로 돌려준다 */
export function expectTag(node: DerNode | undefined, tag: number, what: string): DerNode {
  if (!node || node.tag !== tag) throw new DerError(`${what}: unexpected tag`);
  return node;
}

/** 양의 정수(DER INTEGER)의 크기 바이트(앞의 부호 0 제거). 최소 부호화가 아니거나 음수면 거부 */
export function derUnsignedInteger(node: DerNode, what: string): Uint8Array {
  expectTag(node, DER.INTEGER, what);
  const v = node.value;
  if (v.length === 0) throw new DerError(`${what}: empty integer`);
  if (v[0]! & 0x80) throw new DerError(`${what}: negative integer`);
  if (v.length > 1 && v[0] === 0 && (v[1]! & 0x80) === 0) throw new DerError(`${what}: non-minimal integer`);
  return v[0] === 0 && v.length > 1 ? v.subarray(1) : v;
}

/** 작은 양의 정수(버전·경로 길이 등) */
export function derSmallInteger(node: DerNode, what: string): number {
  const v = derUnsignedInteger(node, what);
  if (v.length > 4) throw new DerError(`${what}: integer too large`);
  let n = 0;
  for (const b of v) n = n * 256 + b;
  return n;
}

/** BIT STRING: 남는 비트 수(0..7)와 바이트. 남는 비트는 0이어야 한다 */
export function derBitString(node: DerNode, what: string): { unused: number; bytes: Uint8Array } {
  expectTag(node, DER.BIT_STRING, what);
  const v = node.value;
  if (v.length === 0) throw new DerError(`${what}: empty bit string`);
  const unused = v[0]!;
  if (unused > 7 || (unused > 0 && v.length === 1)) throw new DerError(`${what}: bad unused bits`);
  const bytes = v.subarray(1);
  if (unused > 0 && (bytes[bytes.length - 1]! & ((1 << unused) - 1)) !== 0) throw new DerError(`${what}: non-zero padding bits`);
  return { unused, bytes };
}

/** BOOLEAN(DER: 0x00 또는 0xff만) */
export function derBoolean(node: DerNode, what: string): boolean {
  expectTag(node, DER.BOOLEAN, what);
  if (node.value.length !== 1 || (node.value[0] !== 0 && node.value[0] !== 0xff)) throw new DerError(`${what}: bad boolean`);
  return node.value[0] === 0xff;
}

const two = (s: string, i: number) => Number(s.slice(i, i + 2));

/** UTCTime(YYMMDDHHMMSSZ, 50 이상은 19xx) 또는 GeneralizedTime(YYYYMMDDHHMMSSZ) → 유닉스 ms */
export function derTime(node: DerNode, what: string): number {
  const s = String.fromCharCode(...node.value);
  let year: number;
  let rest: string;
  if (node.tag === DER.UTC_TIME) {
    if (!/^\d{12}Z$/.test(s)) throw new DerError(`${what}: UTCTime must be YYMMDDHHMMSSZ`);
    const yy = two(s, 0);
    year = yy >= 50 ? 1900 + yy : 2000 + yy;
    rest = s.slice(2);
  } else if (node.tag === DER.GENERALIZED_TIME) {
    if (!/^\d{14}Z$/.test(s)) throw new DerError(`${what}: GeneralizedTime must be YYYYMMDDHHMMSSZ`);
    year = Number(s.slice(0, 4));
    rest = s.slice(4);
  } else throw new DerError(`${what}: not a time`);
  const [mo, d, h, mi, se] = [two(rest, 0), two(rest, 2), two(rest, 4), two(rest, 6), two(rest, 8)];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 59) throw new DerError(`${what}: time out of range`);
  const ms = Date.UTC(year, mo - 1, d, h, mi, se);
  // 2월 30일 같은 값은 Date가 다음 달로 넘긴다: 되돌려 맞는지 본다
  if (new Date(ms).getUTCDate() !== d) throw new DerError(`${what}: invalid date`);
  return ms;
}
