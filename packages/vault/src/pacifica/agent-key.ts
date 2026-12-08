import { base58Encode, isBase58, signPacificaMessage } from "@elysia-aid/shared";
import { b64u, randomBytes } from "../b64.js";
import type { StoredPacificaAgentKey } from "../store.js";
import { t } from "../i18n/index.js";

/**
 * Pacifica agent 키(거래 전용 키) 만들기(이슈 #84, design-arb-solana S16, 규칙 1 예외 1·규칙 5).
 *
 * - 금고가 WebCrypto Ed25519로 만든다. 개인키는 처음부터 **추출 불가**로 만들어 평문이 JS에 한 번도 나타나지 않는다.
 *   공개키만 내보낸다(agent_wallet).
 * - WebCrypto Ed25519를 지원하지 않는 기기에서는 만들지 않는다(막음). 번들 구현을 넣으면 개인키가 JS 바이트로 존재해야 해서
 *   추출 불가 보관을 지킬 수 없고, 새 암호 의존성은 사람이 정할 일이라 후속으로 둔다(인계서).
 * - enclave 봉인(평문을 enclave 공개키로 봉인)은 이번 범위 밖이다. 봉인하려면 금고가 평문을 갖고 있어야 하므로(S20),
 *   그때는 키 보관 방식(패스키 봉투에 평문 봉인)을 함께 정해야 한다(인계서 후속).
 */

const ED25519 = { name: "Ed25519" } as const;

/** 이 브라우저가 WebCrypto Ed25519 키 생성·서명을 하는지(실제로 만들어 서명해 본다. 만든 키는 버린다) */
export async function ed25519Supported(subtle: SubtleCrypto | undefined = globalThis.crypto?.subtle): Promise<boolean> {
  if (!subtle) return false;
  try {
    const kp = (await subtle.generateKey(ED25519, false, ["sign", "verify"])) as CryptoKeyPair;
    const msg = new TextEncoder().encode("ed25519 support check");
    const sig = await subtle.sign(ED25519, kp.privateKey, msg);
    return sig.byteLength === 64 && (await subtle.verify(ED25519, kp.publicKey, sig, msg));
  } catch {
    return false;
  }
}

/**
 * 새 agent 키를 만든다. account는 등록하려는 메인 지갑 계정(base58)이다. 메인 지갑과 같은 키가 나올 수는 없지만 확인한다.
 * 돌려준 값은 저장 전이다(savePacificaAgentKey로 저장).
 */
export async function newPacificaAgentKey(account: string, now = new Date(), subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<StoredPacificaAgentKey> {
  if (!isBase58(account)) throw new Error(t("set.pac.err.badAddress"));
  if (!(await ed25519Supported(subtle))) throw new Error(t("set.pac.noEd25519"));
  const kp = (await subtle.generateKey(ED25519, false, ["sign"])) as CryptoKeyPair;
  if (kp.privateKey.extractable) throw new Error(t("set.pac.err.notExtractable"));
  const raw = new Uint8Array(await subtle.exportKey("raw", kp.publicKey));
  if (raw.length !== 32) throw new Error(t("set.pac.err.pubLen"));
  const publicKey = base58Encode(raw);
  if (publicKey === account) throw new Error(t("set.pac.err.sameAsMain"));
  return { id: b64u(randomBytes(16)), privateKey: kp.privateKey, publicKey, account, network: "testnet", created_at: now.toISOString() };
}

/** agent 키로 서명 대상 문자열에 서명한다(base58). shared 탐침 생성기에 넘기는 서명 함수 */
export function agentSigner(k: Pick<StoredPacificaAgentKey, "privateKey">): (message: string) => Promise<string> {
  return (message) => signPacificaMessage({ privateKey: k.privateKey }, message);
}
