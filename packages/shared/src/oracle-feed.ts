/**
 * 오라클 피드 참조 형식(이슈 #86). 마켓↔피드 대응표(서버 oracleFeedFor)와 위임장 oracle_feed_id가 같은 형식을 쓴다.
 * - "pyth:<64 hex>": Pyth 피드 ID(소문자, 0x 없음). enclave는 빌드에 고정한 Pyth 신뢰 설정으로 검증한 Pyth 서명 가격으로만 받는다.
 * - "test:<이름>": 테스트 오라클(#72·#73, 시험용). enclave는 테스트 오라클 서명자 세트로만 검증한다.
 * 이 밖의 값은 받지 않는다(막는 쪽 기본값). 출처가 접두로 정해지므로 형식이 틀린 "pyth:" 값이 테스트 오라클 경로로 빠지지 않는다.
 * 브라우저에서도 돈다.
 */

export const PYTH_FEED_PREFIX = "pyth:";
export const TEST_FEED_PREFIX = "test:";

const FEED_ID = /^[0-9a-f]{64}$/;
const TEST_NAME = /^[A-Za-z0-9._-]{1,64}$/;

export function pythFeedRef(feedIdHex: string): string {
  const h = feedIdHex.startsWith("0x") ? feedIdHex.slice(2) : feedIdHex;
  if (!FEED_ID.test(h)) throw new Error("feed id must be 64 lowercase hex");
  return `${PYTH_FEED_PREFIX}${h}`;
}

/** "pyth:<64 hex>"이면 피드 ID hex, 아니면 null */
export function parsePythFeedRef(ref: string): string | null {
  if (!ref.startsWith(PYTH_FEED_PREFIX)) return null;
  const h = ref.slice(PYTH_FEED_PREFIX.length);
  return FEED_ID.test(h) ? h : null;
}

/** "test:<이름>"이면 true */
export function isTestFeedRef(ref: string): boolean {
  return ref.startsWith(TEST_FEED_PREFIX) && TEST_NAME.test(ref.slice(TEST_FEED_PREFIX.length));
}

/** 대응표·위임장 값 형식 검사: pyth 참조 또는 test 참조만 */
export function isOracleFeedRef(ref: string): boolean {
  return parsePythFeedRef(ref) !== null || isTestFeedRef(ref);
}
