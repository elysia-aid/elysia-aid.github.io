import { createAttestChallenge, verifyEnclaveForSeal, type SealTarget, type SealTargetResult } from "../enclave/index.js";

/**
 * 봉인 대상(enclave 이번 부팅 공개키)을 얻는 경계(이슈 #131 할 일 1).
 *
 * 화면·흐름은 이 인터페이스만 부른다. 지금 구현(attestedSealTarget)은 #171의 증명 관문(verifyEnclaveForSeal)을 그대로 쓴다:
 * 금고가 nonce를 새로 만들고 → BAS가 enclave에 boot_info·attest를 전달하고 → 금고가 증명 문서·허용 측정값·서명 키 묶음을 검증한다.
 * 진짜 enclave가 붙을 때 바뀌는 것은 허용 목록(금고 내장)과 증명 문서뿐이고, 이 경계 밖 코드는 그대로다.
 * 가짜 enclave는 시험 모드 경로(vitest MODE=test에서만 받는 시험 루트·시험 허용 목록)로 붙인다. 금고 빌드에서는 그 값을 넘기면 거부된다.
 */
export interface SealTargetSource {
  /** 이번 부팅 enclave를 증명받아 봉인 대상을 돌려준다. 실패하면 이유와 함께 ok:false */
  get(nowMs: number): Promise<SealTargetResult>;
}

/** BAS가 enclave에 전달하는 증명 요청 두 개(본문은 enclave wire 형식 그대로) */
export interface AttestRelay {
  enclave(req: { v: 1; id: string; type: "boot_info" } | { readonly v: 1; readonly id: string; readonly type: "attest"; readonly nonce: string }): Promise<unknown>;
}

export interface AttestedSealTargetOptions {
  relay: AttestRelay;
  /** 금고 봉투에 저장한 허용 목록 승인 기록 */
  loadApproval: () => Promise<unknown>;
  /** 시험 전용(MODE=test에서만 받는다): 허용 목록·믿는 루트 */
  testAllowlist?: unknown;
  testTrustRoot?: Uint8Array;
}

export function attestedSealTarget(o: AttestedSealTargetOptions): SealTargetSource {
  return {
    async get(nowMs) {
      const challenge = createAttestChallenge(nowMs);
      let bootInfo: unknown;
      let attest: unknown;
      try {
        bootInfo = await o.relay.enclave({ v: 1, id: `boot-${challenge.nonce.slice(0, 16)}`, type: "boot_info" });
        attest = await o.relay.enclave(challenge.request);
      } catch (e) {
        return { ok: false, code: "response_invalid", detail: e instanceof Error ? e.message.slice(0, 200) : "relay failed" };
      }
      return verifyEnclaveForSeal(challenge, { boot_info: bootInfo, attest }, {
        approval: await o.loadApproval(),
        nowMs,
        ...(o.testAllowlist !== undefined ? { allowlist: o.testAllowlist } : {}),
        ...(o.testTrustRoot ? { testTrustRoot: o.testTrustRoot } : {}),
      });
    },
  };
}

export type { SealTarget };
