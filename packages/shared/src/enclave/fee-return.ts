import { z } from "zod";

/**
 * Phoenix 실행 키의 수수료 SOL 반환 요청 형식(이슈 #157, CLAUDE.md 규칙 1 "Phoenix 위임 키의 예외", 사용자 결정 2026-12-08).
 *
 * - 메인 지갑이 계획 승인 때 실행 키(위임 키)에 수수료용 SOL을 보낸다(금고·#131 쪽, 양은 위임장 phoenix_account.fee_sol_sent_lamports).
 * - 남은 SOL 반환은 자동 권한이 아니다(규칙 12). 금고가 그 건마다 생체 인증 뒤 이 요청을 만든다:
 *   mac = HMAC-SHA256(fee_return_secret, feeReturnMacMessage(…)). fee_return_secret은 금고가 실행마다 만들어 봉인 묶음에만 넣는다
 *   (BAS·호스트는 비밀을 모르므로 반환 요청을 꾸밀 수 없다). 철회 비밀(revoke_secret)과 따로 둔다(용도가 다른 비밀을 섞지 않음).
 * - enclave는 요청 하나에 이체 한 건만 서명한다(nonce 재사용 거부). 수령처는 요청 값이 아니라 위임장의 메인 지갑 주소이고,
 *   금액은 이 실행에서 반환한 누적 + 이번 ≤ 승인 때 보낸 양이다. MAC에 수령처를 넣어 금고가 본 수령처와 같은지도 확인한다.
 * 이 폴더는 enclave 이미지의 wire 형식이라 shared 바깥 모듈을 가져오지 않는다.
 */

const MAC_DOMAIN = "elysia-aid.enclave-fee-return v1";

const hex = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`), `${bytes} bytes lowercase hex`);

/** lamports(u64, 양의 정규 10진수) */
export const Lamports = z
  .string()
  .regex(/^[1-9]\d{0,19}$/, "lamports (positive integer)")
  // zod는 정규식이 실패해도 refine을 부르므로, 모양이 틀린 값에서 BigInt가 예외를 던지지 않게 다시 본다
  .refine((s) => /^[1-9]\d{0,19}$/.test(s) && BigInt(s) <= (1n << 64n) - 1n, "lamports out of u64 range");

/** 반환 요청 중 금고가 인증하는 값(enclave 서명 요청 transfer.fee_return에 그대로 들어간다) */
export const EnclaveFeeReturnAuth = z.strictObject({
  lamports: Lamports,
  /** 금고가 반환마다 새로 고르는 32바이트 */
  nonce: hex(32),
  mac: hex(32),
});
export type EnclaveFeeReturnAuth = z.infer<typeof EnclaveFeeReturnAuth>;

export interface FeeReturnMacFields {
  run_id: string;
  /** 지금 위임장의 일련번호 */
  serial: number;
  venue: string;
  market: string;
  /** 수령처(위임장의 메인 지갑 주소). 금고가 화면에 보여 준 값 */
  recipient: string;
  lamports: string;
  nonce: string;
}

/** HMAC 입력 문자열(UTF-8). 값에 줄바꿈이 있으면 예외(줄 단위로 나누므로) */
export function feeReturnMacMessage(f: FeeReturnMacFields): string {
  const parts = [f.run_id, String(f.serial), f.venue, f.market, f.recipient, f.lamports, f.nonce];
  if (parts.some((p) => /[\r\n]/.test(p))) throw new Error("fee return mac fields must not contain line breaks");
  return [MAC_DOMAIN, ...parts].join("\n");
}
