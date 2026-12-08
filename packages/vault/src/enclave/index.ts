/**
 * 금고의 enclave 봉인 모듈(이슈 #156, 자동 실행 E4). 화면은 없다: 화면(E5, #131)이 이 함수들을 부른다.
 *
 *   1) allowlistState(builtInAllowlist(), 승인 기록)        → ready가 아니면 재승인 화면(approveAllowlist)
 *   2) createAttestChallenge() → BAS로 boot_info·attest 요청 → verifyEnclaveForSeal(...) → SealTarget
 *   3) sealRunBundle(SealTarget, {위임장, 거래 전용 키 둘, 검사 입력}, 실행 기록) → 봉인 + 새 실행 기록(철회 비밀, 봉투에 저장)
 *   4) 철회: startRevoke → (BAS로 전달) → handleRevokeResponse(…) → confirmed / retry / unconfirmed
 */
export * from "./allowlist-approval.js";
export * from "./attest.js";
export * from "./ledger.js";
export * from "./seal.js";
export * from "./revoke.js";
