/**
 * 작은 CBOR(RFC 8949) 부호기·해독기(이슈 #136). Nitro NSM 요청·응답과 증명 문서(COSE_Sign1)만 다룬다.
 * - 무한 길이는 배열·맵만 받는다(실제 NSM 증명 문서의 payload가 무한 길이 맵이다). 무한 길이 바이트·텍스트 문자열은 거부한다.
 * - 부동소수점·2^53 이상 정수는 거부한다.
 * - 맵 키는 텍스트·정수만, 중복 키는 거부한다. 중첩 깊이는 16까지.
 * - 브라우저(금고, E4)에서도 돌아야 하므로 Node 전용 API를 쓰지 않는다.
 */

export interface CborTag {
  tag: number;
  value: CborValue;
}
export type CborMap = Map<string | number, CborValue>;
export type CborValue = number | string | boolean | null | undefined | Uint8Array | CborValue[] | CborMap | CborTag;

export class CborError extends Error {
  constructor(message: string) {
    super(`cbor: ${message}`);
    this.name = "CborError";
  }
}

const MAX_DEPTH = 16;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

class Reader {
  pos = 0;
  constructor(private readonly b: Uint8Array) {}

  private need(n: number): void {
    if (n > this.b.length - this.pos) throw new CborError("truncated");
  }

  private u8(): number {
    this.need(1);
    return this.b[this.pos++]!;
  }

  private u32(): number {
    this.need(4);
    const p = this.pos;
    this.pos += 4;
    return this.b[p]! * 0x1000000 + ((this.b[p + 1]! << 16) | (this.b[p + 2]! << 8) | this.b[p + 3]!);
  }

  private arg(info: number): number {
    if (info < 24) return info;
    if (info === 24) return this.u8();
    if (info === 25) {
      this.need(2);
      const v = (this.b[this.pos]! << 8) | this.b[this.pos + 1]!;
      this.pos += 2;
      return v;
    }
    if (info === 26) return this.u32();
    if (info === 27) {
      const hi = this.u32();
      const lo = this.u32();
      if (hi > 0x1fffff) throw new CborError("integer above 2^53");
      return hi * 0x100000000 + lo;
    }
    throw new CborError(info === 31 ? "indefinite length not supported" : "reserved additional info");
  }

  private bytes(n: number): Uint8Array {
    this.need(n);
    const v = this.b.slice(this.pos, this.pos + n);
    this.pos += n;
    return v;
  }

  /** 무한 길이 배열·맵의 끝(break, 0xff)이면 소비하고 true */
  private atBreak(): boolean {
    this.need(1);
    if (this.b[this.pos] !== 0xff) return false;
    this.pos++;
    return true;
  }

  private mapEntry(out: CborMap, depth: number): void {
    const k = this.item(depth + 1);
    if (typeof k !== "string" && typeof k !== "number") throw new CborError("map key must be text or integer");
    if (out.has(k)) throw new CborError("duplicate map key");
    out.set(k, this.item(depth + 1));
  }

  item(depth: number): CborValue {
    if (depth > MAX_DEPTH) throw new CborError("nested too deep");
    const ib = this.u8();
    if (ib === 0xff) throw new CborError("unexpected break");
    const major = ib >> 5;
    const info = ib & 31;
    if (info === 31 && major === 4) {
      const out: CborValue[] = [];
      while (!this.atBreak()) out.push(this.item(depth + 1));
      return out;
    }
    if (info === 31 && major === 5) {
      const out: CborMap = new Map();
      while (!this.atBreak()) this.mapEntry(out, depth);
      return out;
    }
    switch (major) {
      case 0:
        return this.arg(info);
      case 1:
        return -1 - this.arg(info);
      case 2:
        return this.bytes(this.arg(info));
      case 3:
        try {
          return UTF8.decode(this.bytes(this.arg(info)));
        } catch (e) {
          if (e instanceof CborError) throw e;
          throw new CborError("invalid utf-8 text");
        }
      case 4: {
        const n = this.arg(info);
        // 항목 하나는 적어도 1바이트다: 남은 바이트보다 많은 항목 수는 잘린 입력이다
        if (n > this.b.length - this.pos) throw new CborError("truncated");
        const out: CborValue[] = [];
        for (let i = 0; i < n; i++) out.push(this.item(depth + 1));
        return out;
      }
      case 5: {
        const n = this.arg(info);
        if (n * 2 > this.b.length - this.pos) throw new CborError("truncated");
        const out: CborMap = new Map();
        for (let i = 0; i < n; i++) this.mapEntry(out, depth);
        return out;
      }
      case 6:
        return { tag: this.arg(info), value: this.item(depth + 1) };
      default:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        if (info === 23) return undefined;
        throw new CborError("float or simple value not supported");
    }
  }
}

/** CBOR 항목 하나를 해독한다. 뒤에 남는 바이트가 있으면 거부한다 */
export function decodeCbor(bytes: Uint8Array): CborValue {
  const r = new Reader(bytes);
  const v = r.item(0);
  if (r.pos !== bytes.length) throw new CborError("trailing bytes");
  return v;
}

export type CborInput =
  | number
  | string
  | boolean
  | null
  | Uint8Array
  | readonly CborInput[]
  | ReadonlyMap<string | number, CborInput>
  | { readonly [key: string]: CborInput };

const UTF8_ENC = new TextEncoder();

function head(out: number[], major: number, n: number): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new CborError("length or integer out of range");
  const m = major << 5;
  if (n < 24) out.push(m | n);
  else if (n < 0x100) out.push(m | 24, n);
  else if (n < 0x10000) out.push(m | 25, n >> 8, n & 0xff);
  else if (n < 0x100000000) out.push(m | 26, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
  else {
    const hi = Math.floor(n / 0x100000000);
    const lo = n >>> 0;
    out.push(m | 27, (hi >>> 24) & 0xff, (hi >>> 16) & 0xff, (hi >>> 8) & 0xff, hi & 0xff, (lo >>> 24) & 0xff, (lo >>> 16) & 0xff, (lo >>> 8) & 0xff, lo & 0xff);
  }
}

function put(out: number[], v: CborInput, depth: number): void {
  if (depth > MAX_DEPTH) throw new CborError("nested too deep");
  if (v === null) out.push(0xf6);
  else if (v === true) out.push(0xf5);
  else if (v === false) out.push(0xf4);
  else if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new CborError("only safe integers are supported");
    if (v >= 0) head(out, 0, v);
    else head(out, 1, -1 - v);
  } else if (typeof v === "string") {
    const b = UTF8_ENC.encode(v);
    head(out, 3, b.length);
    for (const x of b) out.push(x);
  } else if (v instanceof Uint8Array) {
    head(out, 2, v.length);
    for (const x of v) out.push(x);
  } else if (Array.isArray(v)) {
    head(out, 4, v.length);
    for (const x of v as readonly CborInput[]) put(out, x, depth + 1);
  } else if (v instanceof Map) {
    head(out, 5, v.size);
    for (const [k, x] of v) {
      put(out, k, depth + 1);
      put(out, x, depth + 1);
    }
  } else {
    const entries = Object.entries(v as { readonly [key: string]: CborInput });
    head(out, 5, entries.length);
    for (const [k, x] of entries) {
      put(out, k, depth + 1);
      put(out, x, depth + 1);
    }
  }
}

/** CBOR로 부호화한다. 일반 객체의 키는 넣은 순서대로 쓴다(NSM 요청은 serde 필드 순서를 따른다) */
export function encodeCbor(v: CborInput): Uint8Array {
  const out: number[] = [];
  put(out, v, 0);
  return Uint8Array.from(out);
}
