import { afterEach, describe, expect, it } from "vitest";
import {
  SESSION_MAX_USES,
  activeSession,
  lockSession,
  sessionCovers,
  sessionMinutes,
  setSessionMinutes,
  startSession,
  takeSession,
} from "../src/approval-session.js";
import type { Opened } from "../src/session.js";

/** 출금 권한이 없다고 검증된(가정) 거래 키: 세션을 쓸 수 있는 키(D38) */
const tradeKey = { purpose: "trade", accessKey: "mx0-dummy", signingKeyId: "dummy-signing-key-id-0001", primary: true, signer: {}, permissions: { read: "yes", trade: "yes", withdraw: "no" } };
const opened = { exchange: "mexc", keys: [tradeKey], addressBook: [], policy: { limits: {}, symbols: [] } } as unknown as Opened;
const openedUpbit = { ...opened, exchange: "upbit", keys: [{ ...tradeKey, accessKey: "mock-upbit-dummy" }] } as unknown as Opened;
/** 기존 금고(합친 키, 권한 확인 없음) */
const openedCombined = { ...opened, keys: [{ ...tradeKey, purpose: "combined", permissions: { read: "unknown", trade: "unknown", withdraw: "unknown" } }] } as unknown as Opened;
const CRED = "cred-a";
const T0 = 1_000_000;

afterEach(() => {
  lockSession();
  setSessionMinutes(0);
});

describe("approval session (D13)", () => {
  it("is off by default and does not start", () => {
    expect(sessionMinutes()).toBe(0);
    expect(startSession(opened, CRED, T0)).toBe(false);
    expect(activeSession(T0)).toBeNull();
  });

  it("covers spot orders only, never withdrawals", () => {
    setSessionMinutes(10);
    expect(startSession(opened, CRED, T0)).toBe(true);
    expect(sessionCovers("spot_order", CRED, T0 + 1000)).toBe(true);
    expect(sessionCovers("withdraw", CRED, T0 + 1000)).toBe(false);
    expect(takeSession("withdraw", CRED, T0 + 1000)).toBeNull();
  });

  it("expires at an absolute time without extension", () => {
    setSessionMinutes(5);
    startSession(opened, CRED, T0);
    expect(takeSession("spot_order", CRED, T0 + 4 * 60_000)).toEqual(opened);
    expect(activeSession(T0 + 5 * 60_000)).toBeNull();
    expect(takeSession("spot_order", CRED, T0 + 5 * 60_000 - 1)).toBeNull();
  });

  it(`allows at most ${SESSION_MAX_USES} approvals`, () => {
    setSessionMinutes(10);
    startSession(opened, CRED, T0);
    // 세션은 주문 키만 담은 사본을 둔다(이 픽스처는 주문 키 하나뿐이라 내용이 같다)
    for (let i = 0; i < SESSION_MAX_USES; i++) expect(takeSession("spot_order", CRED, T0 + i)).toEqual(opened);
    expect(takeSession("spot_order", CRED, T0 + 100)).toBeNull();
  });

  it("does not cover upbit orders (every upbit approval needs biometrics)", () => {
    setSessionMinutes(10);
    startSession(opened, CRED, T0);
    expect(sessionCovers("spot_order", CRED, T0 + 1000, "upbit")).toBe(false);
    expect(takeSession("spot_order", CRED, T0 + 1000, "upbit")).toBeNull();
    expect(activeSession(T0 + 1000)?.used).toBe(0);
    expect(sessionCovers("spot_order", CRED, T0 + 1000, "mexc")).toBe(true);
  });

  it("does not start after an upbit approval (nothing kept in memory)", () => {
    setSessionMinutes(10);
    expect(startSession(openedUpbit, CRED, T0)).toBe(false);
    expect(activeSession(T0)).toBeNull();
    expect(takeSession("spot_order", CRED, T0 + 1000, "upbit")).toBeNull();
  });

  it("D38: does not start when the order key has (or may have) withdraw permission", () => {
    setSessionMinutes(10);
    expect(startSession(openedCombined, CRED, T0)).toBe(false);
    expect(activeSession(T0)).toBeNull();
    expect(sessionCovers("spot_order", CRED, T0 + 1000)).toBe(false);
    const withdrawYes = { ...opened, keys: [{ ...tradeKey, permissions: { read: "yes", trade: "yes", withdraw: "yes" } }] } as unknown as Opened;
    expect(startSession(withdrawYes, CRED, T0)).toBe(false);
  });

  it("does not apply to a different vault record", () => {
    setSessionMinutes(10);
    startSession(opened, CRED, T0);
    expect(sessionCovers("spot_order", "cred-other", T0)).toBe(false);
  });

  it("locks now, and turning the setting off locks", () => {
    setSessionMinutes(10);
    startSession(opened, CRED, T0);
    lockSession();
    expect(activeSession(T0)).toBeNull();
    startSession(opened, CRED, T0);
    setSessionMinutes(0);
    expect(activeSession(T0)).toBeNull();
  });
});
