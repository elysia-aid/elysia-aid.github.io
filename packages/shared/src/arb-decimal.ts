import { z } from "zod";

/**
 * 조건부 실행의 정확한 금액 계산. 부동소수점을 쓰지 않는다(BigInt). 브라우저에서도 돈다.
 *
 * 정규 10진수: 금고(브라우저)와 enclave가 같은 바이트를 만들도록 한 값에 한 표기만 허용한다.
 * 앞자리 0·소수부 끝 0·지수 표기·부호를 쓰지 않는다("1.10" ✗, "1.1" ✓, "1.0" ✗, "1" ✓).
 */
export const CanonicalDecimal = z.string().regex(/^(0|[1-9]\d{0,29})(\.\d{0,17}[1-9])?$/, "canonical decimal string");

/** USDC 금액(소수 6자리 이하, 정규 표기) */
export const UsdcAmount = CanonicalDecimal.refine((s) => (s.split(".")[1] ?? "").length <= 6, "USDC has at most 6 decimals");

/** 0보다 큰 USDC 금액 */
export const PositiveUsdc = UsdcAmount.refine((s) => /[1-9]/.test(s), "must be > 0");

const MICRO = 1_000_000n;
const BPS = 10_000n;

/** "12.5" → 12_500_000n (마이크로 USDC). UsdcAmount로 검증된 값만 넣는다 */
export function usdcToMicro(s: string): bigint {
  const parsed = UsdcAmount.safeParse(s);
  if (!parsed.success) throw new Error(`not a canonical USDC amount: ${s}`);
  const [i, f = ""] = s.split(".");
  return BigInt(i) * MICRO + BigInt(f.padEnd(6, "0"));
}

/** 12_500_000n → "12.5" (정규 표기) */
export function microToUsdc(m: bigint): string {
  if (m < 0n) throw new Error("negative amount");
  const i = m / MICRO;
  const f = (m % MICRO).toString().padStart(6, "0").replace(/0+$/, "");
  return f ? `${i}.${f}` : `${i}`;
}

const UNIT = 10n ** 18n;

/** 정규 10진수 → 10^-18 단위 정수(수량 덧셈·뺄셈용). CanonicalDecimal로 검증된 값만 넣는다 */
export function decimalToUnits(s: string): bigint {
  if (!CanonicalDecimal.safeParse(s).success) throw new Error(`not a canonical decimal: ${s}`);
  const [i, f = ""] = s.split(".");
  return BigInt(i) * UNIT + BigInt(f.padEnd(18, "0"));
}

/** 10^-18 단위 정수 → 정규 10진수 */
export function unitsToDecimal(u: bigint): string {
  if (u < 0n) throw new Error("negative quantity");
  const i = u / UNIT;
  const f = (u % UNIT).toString().padStart(18, "0").replace(/0+$/, "");
  return f ? `${i}.${f}` : `${i}`;
}

/** amount × bps / 10000, 올림(손실·한도 계산에서 작게 틀리지 않게) */
export function mulBpsCeil(micro: bigint, bps: number | bigint): bigint {
  const b = BigInt(bps);
  if (micro < 0n || b < 0n) throw new Error("negative input");
  return (micro * b + BPS - 1n) / BPS;
}

/** amount × bps / 10000, 내림(한도 상한 계산에서 크게 틀리지 않게) */
export function mulBpsFloor(micro: bigint, bps: number | bigint): bigint {
  const b = BigInt(bps);
  if (micro < 0n || b < 0n) throw new Error("negative input");
  return (micro * b) / BPS;
}
