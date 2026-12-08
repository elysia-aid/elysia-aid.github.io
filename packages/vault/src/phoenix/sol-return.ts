import {
  bytesToBase64,
  buildPhoenixFeeReturnMessage,
  serializeTransaction,
  signSolanaMessage,
  verifySignedTransaction,
  type PhoenixSendResponse,
  type PhoenixSolReturnPrepareResponse,
} from "@elysia-aid/shared";
import type { StoredPhoenixDelegateKey } from "../store.js";
import type { PhoenixApi } from "./api.js";
import { withApprovalLock } from "./flow.js";
import { openPhoenixPrivateKey, type PhoenixKeyBinding } from "./sealed-key.js";
import { t } from "../i18n/index.js";

/**
 * 위임 키에 남은 수수료 SOL을 메인 지갑으로 돌려받기(#170 낮음 6).
 *
 * 아비트리지 쌍의 Phoenix 다리는 수수료를 위임 키가 낸다. 사용자가 그 키로 보낸 SOL 중 남은 것을 돌려받는 경로다.
 * 규칙 1 "Phoenix 위임 키의 예외": 이 이체는 건마다 금고 승인(생체 인증) 뒤에만 서명한다. 자동 권한이 아니다(규칙 12).
 * - 받는 쪽은 이 금고의 위임 키 기록에 있는 메인 지갑(authority)뿐이다. 서버가 준 주소는 기록과 대조만 하고 쓰지 않는다(규칙 3·4).
 * - 이체 메시지는 금고가 shared buildPhoenixFeeReturnMessage로 직접 만든다(명령은 System Transfer 하나, 우선 수수료 없음).
 * - 금액은 서버가 알려 준 "잔고 − 수수료" 전부다. 잔고는 서버가 꾸밀 수 있으나, 받는 쪽은 메인 지갑으로 고정이고 실제보다 많으면 체인에서 실패한다.
 */

export const LAMPORTS_PER_SOL = 1_000_000_000n;

/** lamports → SOL 소수 문자열(뒤 0 제거) */
export function lamportsToSol(l: bigint): string {
  const neg = l < 0n;
  const v = neg ? -l : l;
  const whole = v / LAMPORTS_PER_SOL;
  const frac = (v % LAMPORTS_PER_SOL).toString().padStart(9, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** 서버 준비 응답이 이 금고의 위임 키 기록과 맞는지. 맞지 않으면 이유(서명하지 않는다) */
export function solReturnProblem(prep: PhoenixSolReturnPrepareResponse, key: StoredPhoenixDelegateKey): string | null {
  if (prep.authority !== key.authority) return t("phx.solret.authorityMismatch");
  if (prep.delegate !== key.publicKey) return t("phx.solret.delegateMismatch");
  if (BigInt(prep.returnable_lamports) <= 0n) return t("phx.solret.nothing");
  return null;
}

export interface SolReturnDeps {
  api: PhoenixApi;
  key: StoredPhoenixDelegateKey;
  /** 생체 인증으로 이 금고 패스키의 PRF 출력을 받는다(위임 키 봉투를 푼다) */
  unlock: () => Promise<BufferSource>;
  binding: PhoenixKeyBinding;
}

/**
 * 돌려받기: 대조 → 생체 인증(PRF)으로 위임 키 풀기 → 금고가 이체(위임 키 → 기록의 메인 지갑)를 만들어 서명 → 스스로 재검증 → 서버 전송.
 * 어느 단계든 실패하면 보내지 않는다. 다른 Phoenix 승인과 같은 잠금을 쓴다(한 번에 하나).
 */
export async function runSolReturn(prep: PhoenixSolReturnPrepareResponse, d: SolReturnDeps): Promise<PhoenixSendResponse> {
  return withApprovalLock(async () => {
    const problem = solReturnProblem(prep, d.key);
    if (problem) throw new Error(problem);
    const lamports = BigInt(prep.returnable_lamports);
    // 메시지는 금고 기록의 키로 만든다(서버 응답의 주소를 쓰지 않는다)
    const message = buildPhoenixFeeReturnMessage({ delegate: d.key.publicKey, authority: d.key.authority, lamports, recentBlockhash: prep.recent_blockhash });
    const signingKey = await openPhoenixPrivateKey(d.key, await d.unlock(), d.binding);
    const tx = bytesToBase64(serializeTransaction([await signSolanaMessage(signingKey, message)], message));
    const self = await verifySignedTransaction(tx, { message, signers: [d.key.publicKey] });
    if (!self.ok) throw new Error(t("phx.flow.selfCheck", { reason: self.reason }));
    if (!d.api.solReturnSubmit) throw new Error(t("phx.solret.unavailable"));
    return d.api.solReturnSubmit({ flow_id: prep.flow_id, lamports: lamports.toString(), transaction: tx });
  });
}
