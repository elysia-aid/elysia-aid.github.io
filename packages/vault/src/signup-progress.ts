/**
 * 가입 진행 단계(#142). 03(지갑과 거래소)에서 Phantom 앱으로 갔다가 돌아와도 가입을 이어 가도록 지금 단계를 이 기기에 적어 둔다.
 * - 값은 화면 단계 이름과 금고 user_id뿐이다(비밀값 아님). localStorage에만 두고 서버로 보내지 않는다.
 * - user_id가 지금 금고와 다르면(다른 금고·재등록 전 기록) 없는 것으로 본다. 그래서 예전 금고(이 기록이 없는 금고)는 가입 화면으로 빠지지 않는다.
 * - 가입을 마치거나 "나중에 하기"를 누르면 지운다.
 */
export type SignupStage = "wallet" | "limits" | "done";

const KEY = "aid.signup";

interface Stored {
  user_id: string;
  stage: SignupStage;
}

const STAGES: readonly SignupStage[] = ["wallet", "limits", "done"];

function read(): Stored | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<Stored>;
    if (typeof v.user_id !== "string" || !STAGES.includes(v.stage as SignupStage)) return null;
    return { user_id: v.user_id, stage: v.stage as SignupStage };
  } catch {
    return null;
  }
}

/** 이 금고(user_id)의 가입 진행 단계. 없거나 다른 금고의 기록이면 null */
export function signupStage(userId: string | null | undefined): SignupStage | null {
  if (!userId) return null;
  const v = read();
  return v && v.user_id === userId ? v.stage : null;
}

export function setSignupStage(userId: string, stage: SignupStage): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ user_id: userId, stage } satisfies Stored));
  } catch {
    /* 저장소 없음: 이번 화면에서만 이어 간다 */
  }
}

export function clearSignupStage(): void {
  try {
    localStorage.removeItem(KEY);
    localStorage.removeItem(WALLET_KEY);
  } catch {
    /* 저장소 없음 */
  }
}

/**
 * 03에서 주소록에 저장한 지갑(표시용, #142). 주소록은 봉인돼 있어 생체 인증 없이 읽을 수 없으므로,
 * Phantom에서 돌아와 다시 그릴 때 "저장됨"을 보이려고 공개 주소와 라벨만 적어 둔다. 이 값은 저장 여부 판단에만 쓰고
 * 출금·서명에는 쓰지 않는다(출금 대상은 언제나 봉인된 주소록이다).
 */
const WALLET_KEY = "aid.signup.wallet";

export function noteSavedWallet(userId: string, address: string, label: string): void {
  try {
    localStorage.setItem(WALLET_KEY, JSON.stringify({ user_id: userId, address, label }));
  } catch {
    /* 저장소 없음 */
  }
}

/**
 * 가입 이어 가기 경로 판단(main.ts). stage는 이 금고(user_id)의 진행 기록(없으면 null = 예전 금고·가입 끝).
 * - "#/signup": 기록이 있으면 resume, 없으면 home(예전 금고는 가입으로 가지 않는다)
 * - "#/": 금고를 만든 뒤 아직 끝나지 않은 단계(wallet·limits)면 signup. 완료(done) 단계는 홈을 막지 않는다
 */
export function signupRoute(route: string, stage: SignupStage | null): "resume" | "home" | "signup" | null {
  if (route === "#/signup") return stage ? "resume" : "home";
  if (route === "#/" && stage && stage !== "done") return "signup";
  return null;
}

/** 이 금고에서 이 주소를 저장했으면 그 라벨, 아니면 null */
export function savedWallet(userId: string, address: string): string | null {
  try {
    const raw = localStorage.getItem(WALLET_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { user_id?: unknown; address?: unknown; label?: unknown };
    return v.user_id === userId && v.address === address && typeof v.label === "string" ? v.label : null;
  } catch {
    return null;
  }
}
