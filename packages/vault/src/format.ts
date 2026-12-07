import { b64u, randomBytes } from "./b64.js";

/**
 * 사람이 입력하는 코드 자동 정리: 영숫자만 남기고 대문자로 바꾼 뒤 묶음 사이에 "-"를 넣는다.
 * 하이픈·공백·소문자·붙여 넣기 모두 같은 결과가 된다. 서버도 하이픈과 대소문자를 무시한다.
 */
export function formatGroupedCode(raw: string, groups: number[]): string {
  const total = groups.reduce((a, b) => a + b, 0);
  const chars = raw.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, total);
  const parts: string[] = [];
  let i = 0;
  for (const g of groups) {
    if (i >= chars.length) break;
    parts.push(chars.slice(i, i + g));
    i += g;
  }
  return parts.join("-");
}

export const formatInvite = (raw: string) => formatGroupedCode(raw, [5, 5]);
export const formatPairCode = (raw: string) => formatGroupedCode(raw, [4, 4]);

/** 입력칸에 자동 정리를 건다. */
export function autoFormat(input: HTMLInputElement, fmt: (s: string) => string): HTMLInputElement {
  input.addEventListener("input", () => {
    const v = fmt(input.value);
    if (v !== input.value) input.value = v;
  });
  return input;
}

/** 테스트용 무작위 EVM 주소(모의 거래소 전용, 실제 지갑이 아니다) */
export function randomEvmAddress(): string {
  return `0x${[...randomBytes(20)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** 모의 거래소용 더미 실행 키. 이 기기에서 만들고 서버의 모의 거래소에만 등록한다. */
export function newMockKey(): { accessKey: string; secret: string } {
  return { accessKey: `mock-${b64u(randomBytes(15))}`, secret: b64u(randomBytes(32)) };
}

/** 화면에 보여 줄 Access Key 힌트(앞 4자 … 뒤 4자). 시크릿이 아니다. 짧은 키는 가린다 */
export function hint(accessKey: string): string {
  return accessKey.length <= 8 ? "…" : `${accessKey.slice(0, 4)}…${accessKey.slice(-4)}`;
}

/**
 * 초대 링크(#/join/<코드>)로 받은 코드를 잠시 보관한다(7일). 저장소를 못 쓰면 조용히 넘어간다.
 * iPhone은 링크가 Safari로 열려 홈 화면 앱과 저장소가 다를 수 있다 → join 화면에 코드를 크게 보여 준다.
 */
const INVITE_KEY = "aid.pendingInvite";
const INVITE_TTL_MS = 7 * 86_400_000;

export function savePendingInvite(code: string, now = Date.now()): void {
  try {
    localStorage.setItem(INVITE_KEY, JSON.stringify({ code: formatInvite(code), until: now + INVITE_TTL_MS }));
  } catch {
    /* 저장소 없음: 코드를 화면에서 보여 주는 것으로 충분하다 */
  }
}

export function loadPendingInvite(now = Date.now()): string | null {
  try {
    const v = JSON.parse(localStorage.getItem(INVITE_KEY) ?? "null") as { code?: unknown; until?: unknown } | null;
    if (!v || typeof v.code !== "string" || typeof v.until !== "number" || v.until < now) return null;
    return v.code;
  } catch {
    return null;
  }
}

export function clearPendingInvite(): void {
  try {
    localStorage.removeItem(INVITE_KEY);
  } catch {
    /* 무시 */
  }
}
