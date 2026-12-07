import { describe, expect, it } from "vitest";
import { encodeQr, qrSvg, type QrCode } from "../src/qr.js";
import { handoffShare, shortHandoffUrl } from "../src/ui/handoff-share.js";
import { handoffUrl } from "../src/phoenix/flow.js";

/**
 * QR이 올바른 주소를 담는지(#124). 생성기(src/qr.ts)와 따로 만든 아주 작은 해석기로 다시 읽는다:
 * 형식 정보(BCH)·버전 정보 확인 → 마스크 풀기 → 지그재그 순서로 코드워드 읽기 → 블록 풀기 →
 * 리드-솔로몬 신드롬이 모두 0인지 확인(오류 정정 코드가 맞는지) → 바이트 모드 해석.
 * 표(정렬 패턴 위치, 블록 구성)는 ISO/IEC 18004 표에서 버전 1~10, 오류 정정 M만 옮겼다.
 */

const ALIGN: Record<number, number[]> = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50] };
/** 버전별 오류 정정 M: [블록당 ECC 코드워드, [블록 수, 블록당 데이터 코드워드][]] */
const BLOCKS_M: Record<number, [number, [number, number][]]> = {
  1: [10, [[1, 16]]],
  2: [16, [[1, 28]]],
  3: [26, [[1, 44]]],
  4: [18, [[2, 32]]],
  5: [24, [[2, 43]]],
  6: [16, [[4, 27]]],
  7: [18, [[4, 31]]],
  8: [22, [[2, 38], [2, 39]]],
  9: [22, [[3, 36], [2, 37]]],
  10: [26, [[4, 43], [1, 44]]],
};

// GF(256) 지수·로그 표(해석기 쪽 별도 구현)
const EXP: number[] = [];
const LOG: number[] = new Array(256).fill(0);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = x;
  LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
const mul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : EXP[(LOG[a]! + LOG[b]!) % 255]!);

function isFunction(ver: number, size: number, x: number, y: number): boolean {
  if ((x < 9 && y < 9) || (x >= size - 8 && y < 9) || (x < 9 && y >= size - 8)) return true; // 파인더 + 구분선 + 형식 정보
  if (x === 6 || y === 6) return true; // 타이밍
  if (ver >= 7 && ((x >= size - 11 && x < size - 8 && y < 6) || (y >= size - 11 && y < size - 8 && x < 6))) return true; // 버전 정보
  const a = ALIGN[ver]!;
  for (const cx of a)
    for (const cy of a) {
      if ((cx === 6 && cy === 6) || (cx === 6 && cy === a.at(-1)) || (cx === a.at(-1) && cy === 6)) continue;
      if (Math.abs(x - cx) <= 2 && Math.abs(y - cy) <= 2) return true;
    }
  return false;
}

function maskAt(mask: number, x: number, y: number): boolean {
  return [
    (x + y) % 2 === 0,
    y % 2 === 0,
    x % 3 === 0,
    (x + y) % 3 === 0,
    (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
    ((x * y) % 2) + ((x * y) % 3) === 0,
    (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ][mask]!;
}

function bchOk(value: number, total: number, gen: number): boolean {
  let rem = value;
  for (let i = total - 1; i >= Math.floor(Math.log2(gen)); i--) if ((rem >>> i) & 1) rem ^= gen << (i - Math.floor(Math.log2(gen)));
  return rem === 0;
}

function decode(qr: QrCode): string {
  const m = qr.modules;
  const size = m.length;
  const ver = (size - 17) / 4;
  expect(Number.isInteger(ver) && ALIGN[ver]).toBeTruthy();
  // 파인더 패턴(왼쪽 위 7×7 테두리와 가운데 3×3)
  for (let i = 0; i < 7; i++) expect(m[0]![i] && m[6]![i] && m[i]![0] && m[i]![6]).toBe(true);
  expect(m[1]![1]).toBe(false);
  expect(m[3]![3]).toBe(true);
  // 형식 정보: 첫 번째 사본(왼쪽 위)과 두 번째 사본이 같고 BCH가 맞아야 한다
  const p1: [number, number][] = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  const p2: [number, number][] = [...Array.from({ length: 8 }, (_, i) => [size - 1 - i, 8] as [number, number]), ...Array.from({ length: 7 }, (_, i) => [8, size - 7 + i] as [number, number])];
  const read = (ps: [number, number][]) => ps.reduce((acc, [x, y], i) => acc | ((m[y]![x] ? 1 : 0) << i), 0);
  const f1 = read(p1);
  expect(read(p2)).toBe(f1);
  const fmt = f1 ^ 0x5412;
  expect(bchOk(fmt, 15, 0x537)).toBe(true);
  expect(fmt >>> 13).toBe(0); // 오류 정정 M
  const mask = (fmt >>> 10) & 7;
  expect(m[size - 8]![8]).toBe(true); // 어두운 칸
  if (ver >= 7) {
    let v = 0;
    for (let i = 0; i < 18; i++) v |= (m[Math.floor(i / 3)]![size - 11 + (i % 3)] ? 1 : 0) << i;
    expect(v >>> 12).toBe(ver);
    expect(bchOk(v, 18, 0x1f25)).toBe(true);
  }
  // 지그재그로 비트 읽기
  const bits: number[] = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let v = 0; v < size; v++)
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = upward ? size - 1 - v : v;
        if (!isFunction(ver, size, x, y)) bits.push((m[y]![x] ? 1 : 0) ^ (maskAt(mask, x, y) ? 1 : 0));
      }
  }
  const codewords: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) codewords.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  // 블록 풀기: 데이터는 블록을 돌아가며, 그다음 ECC도 돌아가며 놓인다
  const [ecc, groups] = BLOCKS_M[ver]!;
  const lens = groups.flatMap(([n, d]) => new Array<number>(n).fill(d));
  const blocks = lens.map(() => [] as number[]);
  let k = 0;
  for (let i = 0; i < Math.max(...lens); i++) lens.forEach((len, b) => i < len && blocks[b]!.push(codewords[k++]!));
  const eccs = lens.map(() => [] as number[]);
  for (let i = 0; i < ecc; i++) lens.forEach((_, b) => eccs[b]!.push(codewords[k++]!));
  // 리드-솔로몬: 코드워드 다항식이 α^0..α^(ecc-1)에서 0이어야 한다
  blocks.forEach((dat, b) => {
    const cw = [...dat, ...eccs[b]!];
    for (let i = 0; i < ecc; i++) {
      let s = 0;
      for (const c of cw) s = mul(s, EXP[i]!) ^ c;
      expect(s, `block ${b} syndrome ${i}`).toBe(0);
    }
  });
  // 바이트 모드 해석
  const data = blocks.flat();
  const bitAt = (i: number) => (data[i >>> 3]! >>> (7 - (i & 7))) & 1;
  const take = (start: number, n: number) => Array.from({ length: n }, (_, i) => bitAt(start + i)).reduce((a, b) => (a << 1) | b, 0);
  expect(take(0, 4)).toBe(0b0100);
  const ccBits = ver <= 9 ? 8 : 16;
  const len = take(4, ccBits);
  const bytes = Uint8Array.from({ length: len }, (_, i) => take(4 + ccBits + i * 8, 8));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

const handoff = handoffUrl(
  "https://elysia-aid.github.io/",
  "A".repeat(20) + "b-c_d".repeat(4) + "xyz",
  { newPositionAuthority: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" },
  255,
);

describe("QR code (#124 1회용 주소 옮기기)", () => {
  it("PC 위임 1회용 주소를 그대로 담는다(다시 읽은 값이 전체 주소와 같다)", () => {
    expect(handoff.length).toBeGreaterThan(120);
    const qr = encodeQr(handoff);
    expect(decode(qr)).toBe(handoff);
  });

  it("길이·버전이 달라도 읽힌다(버전 1~10, 버전 정보가 붙는 7 이상 포함)", () => {
    const seen = new Set<number>();
    for (const n of [1, 10, 14, 30, 50, 70, 100, 130, 160, 200, 213]) {
      const text = `https://v.example/#/${"x".repeat(Math.max(0, n - 21))}`.slice(0, Math.max(n, 1));
      const qr = encodeQr(text);
      seen.add(qr.version);
      expect(decode(qr), `length ${n}`).toBe(text);
    }
    expect([...seen].some((v) => v >= 7)).toBe(true);
    expect(Math.max(...seen)).toBe(10);
  });

  it("한국어(UTF-8)도 바이트 그대로 담는다", () => {
    expect(decode(encodeQr("금고 주소 https://예.example/#/a"))).toBe("금고 주소 https://예.example/#/a");
  });

  it("마스크 8개 중 무엇이 골라져도 읽힌다", () => {
    const masks = new Set<number>();
    for (let i = 0; i < 60 && masks.size < 8; i++) {
      const text = `${handoff}?n=${i}`;
      const qr = encodeQr(text);
      masks.add(qr.mask);
      expect(decode(qr)).toBe(text);
    }
    expect(masks.size).toBeGreaterThan(2);
  });

  it("SVG는 DOM으로만 만들고(스크립트·외부 참조 없음) 칸 수가 맞다", () => {
    const svg = qrSvg(handoff, "QR");
    const qr = encodeQr(handoff);
    expect(svg.getAttribute("viewBox")).toBe(`0 0 ${qr.size + 8} ${qr.size + 8}`);
    const dark = qr.modules.flat().filter(Boolean).length;
    expect((svg.querySelector("path")!.getAttribute("d")!.match(/M/g) ?? []).length).toBe(dark);
    expect(svg.outerHTML).not.toMatch(/script|href|url\(/i);
  });
});

describe("1회용 주소 표시 (#124)", () => {
  it("화면에는 줄여 보이고, 복사·QR에는 전체 주소가 들어간다", async () => {
    const el = handoffShare(handoff);
    const shown = el.querySelector("#phoenix-handoff-url")!;
    expect(shown.textContent).toBe(shortHandoffUrl(handoff));
    expect(shown.textContent!.length).toBeLessThan(handoff.length);
    // 주소 끝(새 위임 키·계정 번호)은 남는다
    expect(shown.textContent!.endsWith(handoff.slice(-10))).toBe(true);
    expect(shown.getAttribute("title")).toBe(handoff);
    // 펼치면 전체 주소를 그대로 볼 수 있다
    expect(el.querySelector("details #phoenix-handoff-url-full")!.textContent).toBe(handoff);
    // 복사 버튼은 전체 주소
    let copied = "";
    const orig = navigator.clipboard.writeText.bind(navigator.clipboard);
    Object.defineProperty(navigator.clipboard, "writeText", { configurable: true, value: async (t: string) => void (copied = t) });
    try {
      el.querySelector<HTMLButtonElement>(".copy button")!.click();
      await new Promise((r) => setTimeout(r, 0));
      expect(copied).toBe(handoff);
    } finally {
      Object.defineProperty(navigator.clipboard, "writeText", { configurable: true, value: orig });
    }
    // QR은 전체 주소
    expect(el.querySelector("svg.qr")).not.toBeNull();
    expect(el.querySelector("svg.qr")!.getAttribute("aria-label")).toContain("QR");
  });

  it("짧은 주소는 줄이지 않는다", () => {
    expect(shortHandoffUrl("https://a.b/#/x")).toBe("https://a.b/#/x");
  });
});
