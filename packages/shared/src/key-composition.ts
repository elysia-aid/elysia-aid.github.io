/**
 * 거래소 키 권한 분류와 쓰임 규칙(설계 v2 D18, D19, D38).
 * - 키 3개(조회 / 거래 / 출금) 분리를 권장하고, 합친 키도 허용한다.
 * - 거래·출금 권한이 하나라도 있는 키는 서버가 풀 수 있는 형태로 보관하지 않는다(D19).
 * - 출금 권한이 있는 키는 그 키로 하는 모든 실행(거래 포함)을 폰 지갑에서 승인받는다. 위임·로컬 서명기 불가(D38).
 * - 권한을 확인할 수 없으면 그 권한이 있는 것으로 본다(실패 시 닫힘).
 * 브라우저에서도 돌아야 하므로 Node 전용 API를 쓰지 않는다.
 */

/** 권한 확인 결과. unknown은 거래소가 알려 주지 않았거나 탐침이 결론을 내지 못한 경우 */
export type PermissionState = "yes" | "no" | "unknown";

export interface KeyPermissions {
  read: PermissionState;
  trade: PermissionState;
  withdraw: PermissionState;
}

/** 실제로 적용하는 권한: unknown은 있는 것으로 본다 */
export interface EffectivePermissions {
  read: boolean;
  trade: boolean;
  withdraw: boolean;
}

/** 이 키로 할 수 있는 일과 보관·서명 위치 */
export interface KeyUsage {
  effective: EffectivePermissions;
  /** 서버에 조회 키로 보관 가능(D7, D19): 읽기 권한만 있어야 한다 */
  serverStore: boolean;
  /** enclave 위임 가능(D20): 거래 권한이 있고 출금 권한이 없어야 한다 */
  delegate: boolean;
  /** PC 로컬 서명기 사용 가능(D34): 위임과 같은 조건 */
  localSigner: boolean;
  /** 이 키로 하는 모든 실행에 폰 지갑 승인이 필요(D38) */
  approvalEveryUse: boolean;
  /** 확인하지 못해 있는 것으로 본 권한 */
  assumed: ("read" | "trade" | "withdraw")[];
}

const effective = (p: PermissionState): boolean => p !== "no";

export function keyUsage(p: KeyPermissions): KeyUsage {
  const e: EffectivePermissions = { read: effective(p.read), trade: effective(p.trade), withdraw: effective(p.withdraw) };
  const assumed = (["read", "trade", "withdraw"] as const).filter((k) => p[k] === "unknown");
  const tradeOnlyOrReadTrade = e.trade && !e.withdraw;
  return {
    effective: e,
    serverStore: e.read && !e.trade && !e.withdraw,
    delegate: tradeOnlyOrReadTrade,
    localSigner: tradeOnlyOrReadTrade,
    approvalEveryUse: e.withdraw,
    assumed,
  };
}

/**
 * 사용자가 만든 키들의 구성(설계 v2 "키 구성 선택지").
 * A: 3개 분리(권장), B: 조회+거래 / 출금, C: 조회 / 거래+출금, D: 모든 권한 1개, other: 그 밖의 조합
 * 단계형 온보딩(D31)의 중간 단계: stage1 = 조회 키만, stage2 = 조회 키 + 거래 키(출금 키는 아직 없음)
 * 분류 이름일 뿐 권한을 바꾸지 않는다. 권한 판단은 keyUsage가 키마다 한다.
 */
export type KeyComposition = "A" | "B" | "C" | "D" | "stage1" | "stage2" | "other";

export function keyComposition(keys: readonly KeyPermissions[]): KeyComposition {
  const sig = keys
    .map((k) => {
      const e = keyUsage(k).effective;
      return `${e.read ? "r" : ""}${e.trade ? "t" : ""}${e.withdraw ? "w" : ""}`;
    })
    .sort()
    .join(",");
  // 출금 키·거래 키에 읽기 권한이 함께 있는 경우가 흔하다(거래소가 기본으로 켬). 읽기는 구성 판단에서 무시하되
  // 읽기 "전용" 키는 조회 키로 본다.
  const norm = sig
    .split(",")
    .map((s) => (s === "r" ? "r" : s.replace("r", "")))
    .sort()
    .join(",");
  switch (norm) {
    case "r,t,w":
      return "A";
    case "t,w":
      // 조회 전용 키 없이 거래 키 + 출금 키: 거래 키에 읽기가 있으면 B
      return sig.split(",").some((s) => s === "rt") ? "B" : "other";
    case "r,tw":
      return "C";
    case "tw":
      return sig === "rtw" ? "D" : "other";
    case "r":
      // D31 1단계: 읽기 전용 키 하나
      return "stage1";
    case "r,t":
      // D31 2단계: 읽기 전용 키 + 출금 권한 없는 거래 키(읽기 포함 여부 무관)
      return "stage2";
    default:
      return "other";
  }
}

/** 금고에서 사용자가 고르는 키 용도(금고 envelope의 KeyPurpose와 같은 값). 권한 근거가 아니라 표시·정리용이다 */
export type KeyPurposeName = "trade" | "withdraw" | "combined";

export interface PurposeFit {
  /** ok: 맞음, warn: 고를 수 있지만 확인이 필요, block: 고를 수 없음 */
  level: "ok" | "warn" | "block";
  messages: string[];
}

/**
 * 고른 용도가 권한 판정과 맞는지(#44 완료 기준: 권한에 맞지 않는 용도를 고르면 막거나 경고).
 * 실패 시 닫힘: 판정이 unknown이면 그 권한이 있는 것으로 보고, 위험한 쪽(출금 권한 있는 키를 거래 키로)은 막는다.
 * 주의: 입력의 "no"가 풀어 주는 쪽으로 작용한다(예: withdraw "no"면 거래 키를 허용). 서버를 거친 판정(꾸밀 수 있음)을 그대로 넣으면
 * 막아야 할 것이 풀릴 수 있다. 호출자는 "출금 없음"처럼 풀어 주는 근거에는 검증된 판정(금고 vaultKeyPermissions)을 넣는다(D39).
 * - trade(거래 키): 출금 권한이 있거나(yes) 확인되지 않으면(unknown) 막는다. 거래 권한이 없으면(no) 막고, 확인되지 않으면 경고
 * - withdraw(출금 키): 출금 권한이 없으면(no) 막고, 확인되지 않으면 경고. 거래 권한도 있으면 경고(합친 키처럼 다뤄짐)
 * - combined(합친 키): 거래·출금이 모두 없으면 막고, 하나만 없으면 경고
 */
export function purposeFit(purpose: KeyPurposeName, p: KeyPermissions): PurposeFit {
  const block: string[] = [];
  const warn: string[] = [];
  if (purpose === "trade") {
    if (p.withdraw === "yes") block.push("이 키에는 출금 권한이 있어 거래 키로 둘 수 없습니다. \"합친 키\"로 두거나, 거래소에서 출금 권한이 없는 키를 새로 만드세요.");
    else if (p.withdraw === "unknown")
      block.push("출금 권한이 없다는 확실한 근거가 없어 거래 키로 둘 수 없습니다. 서버를 거쳐 확인한 결과만으로는 출금 권한이 없다고 보지 않습니다(확인되지 않은 권한은 있는 것으로 봅니다).");
    if (p.trade === "no") block.push("이 키에는 거래 권한이 없습니다.");
    else if (p.trade === "unknown") warn.push("거래 권한이 있는지 확인되지 않았습니다.");
  } else if (purpose === "withdraw") {
    if (p.withdraw === "no") block.push("이 키에는 출금 권한이 없습니다.");
    else if (p.withdraw === "unknown") warn.push("출금 권한이 있는지 확인되지 않았습니다.");
    if (p.trade !== "no") warn.push("이 키에는 거래 권한도 있어(또는 확인되지 않아) 거래도 매번 폰 승인이 필요한 합친 키처럼 다뤄집니다.");
  } else {
    if (p.trade === "no" && p.withdraw === "no") block.push("이 키에는 거래·출금 권한이 모두 없습니다.");
    else if (p.trade === "no") warn.push("이 키에는 거래 권한이 없습니다. 출금 키로 두는 것이 맞습니다.");
    else if (p.withdraw === "no") warn.push("이 키에는 출금 권한이 없습니다. 거래 키로 두는 것이 맞습니다.");
  }
  return block.length ? { level: "block", messages: [...block, ...warn] } : warn.length ? { level: "warn", messages: warn } : { level: "ok", messages: [] };
}

/** 지갑이 키 등록 화면에 보여 줄 "할 수 있는 일 / 할 수 없는 일"(D31) */
export function describeKeyUsage(u: KeyUsage): { can: string[]; cannot: string[]; notes: string[] } {
  const can: string[] = [];
  const cannot: string[] = [];
  const notes: string[] = [];
  if (u.effective.read) can.push("잔고·체결 조회");
  if (u.effective.trade) can.push(u.approvalEveryUse ? "사고팔기(매번 폰 승인)" : "사고팔기(건별 승인 또는 위임)");
  else cannot.push("사고팔기");
  if (u.effective.withdraw) can.push("거래소 밖으로 출금(항상 폰 승인, 등록한 주소로만)");
  else cannot.push("거래소 밖으로 출금");
  if (u.serverStore) notes.push("조회 전용 키라 서버에 암호화해 보관합니다. 털려도 돈은 움직일 수 없습니다.");
  else notes.push("돈을 움직일 수 있는 키라 서버에 보관하지 않고 이 지갑에만 둡니다.");
  if (u.effective.trade && !u.delegate) notes.push("출금 권한이 있어 자동 주문(위임)과 PC 로컬 서명기를 쓸 수 없습니다. 거래 키를 따로 만들면 쓸 수 있습니다.");
  if (u.assumed.length) notes.push(`거래소가 확인해 주지 않은 권한(${u.assumed.map((k) => ({ read: "조회", trade: "거래", withdraw: "출금" })[k]).join(", ")})은 있는 것으로 보고 다룹니다.`);
  return { can, cannot, notes };
}
