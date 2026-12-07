import { z } from "zod";

/**
 * Phantom 딥링크 응답 중계(이슈 #104, 사용자 결정 2026-12-07: iPhone 홈 화면 앱 돌아오기는 Safari 중계).
 *
 * iPhone 홈 화면 앱에서 Phantom으로 갔다 오면 응답(redirect)이 홈 화면 앱이 아니라 Safari로 열린다. 둘은 저장소가 달라
 * Safari에는 금고·Phantom 세션이 없다. 그래서:
 *   1. 금고(홈 화면 앱)가 요청을 보내기 전에 추측할 수 없는 요청 ID(32바이트 무작위)를 **기기 토큰으로** 서버에 등록한다.
 *   2. Safari 페이지는 Phantom 응답(금고·Phantom 공유 키로 암호화된 값)을 **풀지 않고** 요청 ID와 함께 서버에 맡긴다(토큰 없음, 요청당 최대 5회).
 *   3. 금고가 돌아와 기기 토큰으로 받아(받은 값은 지운다) 직접 푼 뒤 nonce·요청 ID·트랜잭션 일치를 검사한다.
 *      검사에서 떨어진 값은 버리고 요청은 남겨 진짜 응답을 계속 받는다(사용자 결정 (다) 2026-12-07).
 * 서버와 Safari는 공유 키가 없어 내용을 볼 수 없다. 서버가 바꿔치기하면 금고의 복호화·트랜잭션 비교에서 거부된다(막을 수 있는 것은 전달뿐).
 * Android에서 앱으로 바로 돌아오면 중계 없이 처리한다(등록은 만료로 사라진다).
 */
export const PHANTOM_RELAY_API = {
  /** 요청 ID 등록(기기 토큰) */
  register: "/vault/phantom-relay",
  /** Safari 페이지가 응답을 맡긴다(토큰 없음, 금고 출처만, 요청당 최대 PHANTOM_RELAY_MAX_DEPOSITS회) */
  deposit: (id: string) => `/vault/phantom-relay/${encodeURIComponent(id)}/deposit`,
  /** 금고가 응답을 받는다(등록한 기기 토큰만, 받은 값은 지운다) */
  take: (id: string) => `/vault/phantom-relay/${encodeURIComponent(id)}/take`,
} as const;

/** 등록부터 받기까지 유효 시간 */
export const PHANTOM_RELAY_TTL_MS = 10 * 60_000;
/**
 * 요청 하나에 맡길 수 있는 횟수(사용자 결정 (다) 2026-12-07). 맡기기는 인증이 없어 먼저 맡긴 값이 진짜라는 보장이 없으므로,
 * 여러 번 맡길 수 있게 하고 금고가 풀리는(같은 공유 키로 인증되는) 값만 쓴다. 상한을 넘으면 거부한다.
 */
export const PHANTOM_RELAY_MAX_DEPOSITS = 5;
/** 기기 하나가 동시에 열어 둘 수 있는 요청 수. 금고는 기다리는 요청을 하나만 두므로 1이고, 새 등록이 이전 것을 바꾼다 */
export const PHANTOM_RELAY_MAX_PER_DEVICE = 1;
/** 세션 값 최대 길이(금고가 connect 응답에서 받는 값) */
export const PHANTOM_SESSION_MAX_CHARS = 3000;
/**
 * 응답 data(base58 암호문) 최대 길이. 가장 긴 경우는 connect 응답: {public_key(44자), session(최대 3000자)} JSON ≈ 3.1천 바이트
 * + 태그 16바이트 → base58로 약 4.3천 자. 서명 응답(레거시 트랜잭션 최대 1232바이트 → base58 약 1.7천 자를 담은 JSON)은 약 2.4천 자.
 * 여유를 두어 6000자(세션 상한과 맞춘 값)
 */
export const PHANTOM_DATA_MAX_CHARS = 6000;

/** 요청 ID: 32바이트 무작위 base64url(43자) */
export const PhantomRequestId = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const B58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
const b58 = (min: number, max: number) => z.string().min(min).max(max).regex(B58);

/**
 * Phantom이 redirect_link에 붙여 주는 쿼리(필요한 것만). 셋 중 하나다.
 * - 성공: nonce, data(암호문). connect는 phantom_encryption_public_key도 있다.
 * - 오류: errorCode, errorMessage
 * - 값 없음: disconnect 성공
 * data 상한은 PHANTOM_DATA_MAX_CHARS.
 */
export const PhantomRedirectParams = z.union([
  z.strictObject({ phantom_encryption_public_key: b58(32, 44).optional(), nonce: b58(24, 36), data: b58(20, PHANTOM_DATA_MAX_CHARS) }),
  z.strictObject({ errorCode: z.string().regex(/^-?\d{1,6}$/), errorMessage: z.string().max(200) }),
  z.strictObject({}),
]);
export type PhantomRedirectParams = z.infer<typeof PhantomRedirectParams>;

export const PhantomRelayRegisterRequest = z.strictObject({ request_id: PhantomRequestId });
export type PhantomRelayRegisterRequest = z.infer<typeof PhantomRelayRegisterRequest>;

export const PhantomRelayDepositRequest = z.strictObject({ params: PhantomRedirectParams });
export type PhantomRelayDepositRequest = z.infer<typeof PhantomRelayDepositRequest>;

/** 받기: 아직 받지 않은 맡긴 값 모두(맡긴 순서). 받은 값은 서버에서 지우고, 요청은 만료까지 남아 더 맡길 수 있다 */
export const PhantomRelayTakeResponse = z.union([
  z.strictObject({ status: z.literal("waiting") }),
  z.strictObject({ status: z.literal("ready"), params: z.array(PhantomRedirectParams).min(1).max(PHANTOM_RELAY_MAX_DEPOSITS) }),
]);
export type PhantomRelayTakeResponse = z.infer<typeof PhantomRelayTakeResponse>;
