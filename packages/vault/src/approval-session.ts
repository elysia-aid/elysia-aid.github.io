import type { ApprovalRequest } from "@elysia-aid/shared";
import type { Opened, OpenedKey } from "./session.js";
import { batchApprovalAllowed, selectKey } from "./key-select.js";
import { t } from "./i18n/index.js";

/**
 * 승인 세션 (design-v1 D13).
 * 생체 인증으로 금고를 연 뒤 정한 시간 동안, 현물 주문은 생체 인증 없이 "승인" 탭으로 서명한다.
 * - 기본 꺼짐. 사용자가 설정에서 5분 또는 10분으로 켠다.
 * - 출금은 세션과 관계없이 매번 생체 인증한다(되돌릴 수 없음).
 * - 시작 시각 기준 절대 만료(연장 없음), 세션당 최대 SESSION_MAX_USES건, "지금 잠그기"로 즉시 종료.
 * - 디스크에 아무것도 쓰지 않는다. 메모리에 두는 것은 Opened(추출 불가 HMAC 키, access key, 주소록, 정책)뿐이고,
 *   페이지가 다시 로드되면(OS가 앱을 정리한 경우 포함) 세션은 사라진다.
 * - 요청 내용 표시, 금고 정책 검사(checkApproval), 서버 재검증은 세션 안에서도 그대로다.
 * - D38(#43): 그 주문에 쓸 키(key-select.ts)에 출금 권한이 있거나 확인할 수 없으면 세션으로 승인하지 않는다(건별 승인만).
 *   그런 키뿐이면 세션을 시작하지도 않는다. 저장된 "출금 권한 없음"은 아직 믿지 않으므로(vaultKeyPermissions)
 *   검증된 근거가 생기기 전까지는 사실상 모든 금고에서 세션이 시작되지 않는다.
 */
export const SESSION_MAX_USES = 10;
export const SESSION_CHOICES = [0, 5, 10] as const;
export type SessionMinutes = (typeof SESSION_CHOICES)[number];

const PREF_KEY = "aid.approvalSessionMinutes";

interface State {
  opened: Opened;
  /** 어느 금고 레코드로 연 세션인지. 금고가 바뀌면 세션을 쓰지 않는다. */
  credentialId: string;
  endsAt: number;
  used: number;
}

let state: State | null = null;

/** 기기 설정(보안 경계가 아니다: 켜도 세션은 매번 생체 인증으로 시작한다). 저장소를 못 쓰면 꺼짐. */
export function sessionMinutes(): SessionMinutes {
  try {
    const v = Number(localStorage.getItem(PREF_KEY));
    return (SESSION_CHOICES as readonly number[]).includes(v) ? (v as SessionMinutes) : 0;
  } catch {
    return 0;
  }
}

export function setSessionMinutes(m: SessionMinutes): void {
  try {
    localStorage.setItem(PREF_KEY, String(m));
  } catch {
    /* 저장 못 하면 꺼진 상태로 남는다 */
  }
  if (m === 0) lockSession();
}

/**
 * 생체 인증으로 연 직후 호출한다. 설정이 꺼져 있으면 아무것도 하지 않는다.
 * 업비트 금고는 세션을 시작하지 않는다(쓰지 않을 복호화 상태를 메모리에 남기지 않고, 잘못된 안내도 띄우지 않는다).
 */
export function startSession(opened: Opened, credentialId: string, now = Date.now(), minutes: SessionMinutes = sessionMinutes()): boolean {
  if (minutes === 0 || opened.exchange !== "mexc") return false;
  // 세션으로 승인할 수 있는 요청(현물 주문)의 키가 묶음 승인 불가(D38)면 시작하지 않는다(쓰지 않을 복호화 상태를 남기지 않음)
  if (!batchKeyFor("spot_order", opened)) return false;
  // 세션에는 주문에 쓸 키 하나만 남긴다(출금 키 등 다른 키의 서명기를 세션 동안 메모리에 두지 않는다)
  const orderKey = selectKey("spot_order", opened.keys)!;
  state = { opened: { ...opened, keys: [orderKey] }, credentialId, endsAt: now + minutes * 60_000, used: 0 };
  return true;
}

export interface SessionView {
  remainingMs: number;
  used: number;
  max: number;
}

/** 살아 있는 세션. 만료됐거나 다 썼으면 잠그고 null. */
export function activeSession(now = Date.now()): SessionView | null {
  if (!state) return null;
  if (now >= state.endsAt || state.used >= SESSION_MAX_USES) {
    lockSession();
    return null;
  }
  return { remainingMs: state.endsAt - now, used: state.used, max: SESSION_MAX_USES };
}

/**
 * 이 요청을 세션으로 승인할 수 있는가: MEXC 현물 주문 + 같은 금고 + 살아 있는 세션.
 * 업비트 주문은 세션을 쓰지 않는다(매번 생체 인증): 업비트에 세션을 넓힐지는 따로 정한다(이슈 #9 PR 결정 필요 항목).
 */
export function sessionCovers(kind: ApprovalRequest["kind"], credentialId: string, now = Date.now(), exchange: "mexc" | "upbit" = "mexc"): boolean {
  return exchange === "mexc" && kind === "spot_order" && !!activeSession(now) && state!.credentialId === credentialId && batchKeyFor(kind, state!.opened);
}

/** 이 요청 종류에 쓸 키가 있고, 그 키가 묶음 승인을 허용하는가(D38) */
function batchKeyFor(kind: ApprovalRequest["kind"], opened: Opened): boolean {
  const keys: readonly OpenedKey[] = opened.keys;
  const key = selectKey(kind, keys);
  return !!key && batchApprovalAllowed(key);
}

/** 세션으로 서명할 Opened를 꺼낸다(1건 사용). 쓸 수 없으면 null. */
export function takeSession(kind: ApprovalRequest["kind"], credentialId: string, now = Date.now(), exchange: "mexc" | "upbit" = "mexc"): Opened | null {
  if (!sessionCovers(kind, credentialId, now, exchange)) return null;
  state!.used += 1;
  return state!.opened;
}

export function lockSession(): void {
  state = null;
}

export function fmtSession(v: SessionView): string {
  const s = Math.ceil(v.remainingMs / 1000);
  return t("home.session.remaining", { time: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`, used: v.used, max: v.max });
}
