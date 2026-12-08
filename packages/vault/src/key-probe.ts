import { buildProbeBundle, judgeProbeResults, MexcSigner, UpbitSigner, type KeyProbeBody, type KeyProbeResponse, type ProbeSigner } from "@elysia-aid/shared";
import type { KeyCheck, KeyedVaultPayload, VaultKey } from "./envelope.js";
import { loadExtraSigningKey, loadSigningKey } from "./store.js";
import { keyKind, SIGNING_ALG } from "./signing-key.js";
import { t } from "./i18n/index.js";

/**
 * 금고의 키 권한 탐침(#44, 설계 v2 D31·D39).
 * 금고가 기능표의 탐침 목록대로 쿼리를 스스로 만들어 서명하고(buildProbeBundle, 규칙 3), 서버가 전송한 거래소 응답을 자기 표로 판정한다.
 * 결과는 서버를 거쳐 온 글자라 **화면 안내용**이다(출처 wallet_probe_via_server). 저장된 "no"는 쓰임 판단에서 unknown으로 바뀐다
 * (envelope.ts vaultKeyPermissions). 확인하지 못한 권한은 unknown(= 있는 것으로 봄, D38).
 */

/** 서버 전달 경로(VaultApi.keyProbe). 테스트는 가짜를 넣는다 */
export type SendProbe = (b: KeyProbeBody) => Promise<KeyProbeResponse>;

/** 서명기 하나로 탐침 묶음을 만들고 보내고 판정한다 */
export async function probeWithSigner(s: ProbeSigner, accessKey: string, send: SendProbe, now = new Date()): Promise<KeyCheck> {
  const bundle = await buildProbeBundle(s, accessKey, now.getTime());
  const res = await send(bundle);
  const j = judgeProbeResults(s.venue, bundle.requests.map((r) => r.step), res.results);
  return { permissions: j.permissions, checked_at: now.toISOString(), source: "wallet_probe_via_server" };
}

/** 방금 만든(아직 저장 전) 추출 불가 키로 탐침 서명기를 만든다(온보딩·키 추가·교체, #45). 키는 이 금고 거래소의 알고리즘으로 만든 것이어야 한다 */
export function probeSignerFor(venue: KeyedVaultPayload["exchange"], key: CryptoKey): ProbeSigner {
  return venue === "upbit" ? { venue: "upbit", signer: UpbitSigner.fromKey(key) } : { venue: "mexc", signer: MexcSigner.fromKey(key) };
}

/**
 * 금고 키 목록의 한 항목으로 서명기를 만든다. 주 키는 주 키 자리, 추가 키는 그 키 id 자리에서 읽는다.
 * session.ts의 주 키처럼 저장 키의 거래소·알고리즘이 금고와 같은지 확인한다(#42 인계: 추가 키는 서명 전 keyKind 검사 필요).
 */
export async function signerForVaultKey(payload: Pick<KeyedVaultPayload, "exchange" | "signing_key_id">, key: VaultKey, dbName?: string): Promise<ProbeSigner> {
  const stored = key.signing_key_id === payload.signing_key_id ? await loadSigningKey(dbName) : await loadExtraSigningKey(key.signing_key_id, dbName);
  if (!stored || stored.id !== key.signing_key_id) throw new Error(t("onb.err.noSigningKey"));
  const kind = keyKind(stored);
  if (kind.exchange !== payload.exchange || kind.alg !== SIGNING_ALG[payload.exchange]) throw new Error(t("onb.err.keyExchangeMismatch"));
  return payload.exchange === "upbit" ? { venue: "upbit", signer: UpbitSigner.fromKey(stored.key) } : { venue: "mexc", signer: MexcSigner.fromKey(stored.key) };
}
