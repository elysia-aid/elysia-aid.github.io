import {
  PHOENIX_FEE_SOL_MAX_LAMPORTS,
  PhoenixChainContext,
  PhoenixOrderApproval,
  base58Encode,
  buildPlanFeeSolMessage,
  buildPhoenixDelegateMessage,
  buildPhoenixOrderMessage,
  bytesToBase64,
  parseLegacyMessage,
  phoenixFeePayerMode,
  serializeTransaction,
  PhantomRedirectParams,
  PACIFICA_ADMIN_EXPIRY_MS,
  agentManageMessage,
  verifyPacificaSignature,
  type PacificaAgentResponse,
  type PhoenixMainnetTable,
  type PhoenixSendResponse,
} from "@elysia-aid/shared";
import type { PacificaApi } from "../pacifica/api.js";
import type { PlanFeeSolPending } from "../plan/flow.js";
import type { PlanState } from "../plan/state.js";
import { openPacificaPrivateKey } from "../pacifica/sealed-agent-key.js";
import { walletTransactionRequest, walletTransactionSignature } from "../solana/main-wallet.js";
import {
  PhantomError,
  checkResponseNonce,
  decodeConnectResponse,
  decodeSignMessageResponse,
  decodeSignTransactionResponse,
  newPhantomRequestId,
  phantomConnectUrl,
  phantomDisconnectUrl,
  phantomRedirectLink,
  phantomSignMessageUrl,
  phantomSignTransactionUrl,
} from "../solana/phantom-deeplink.js";
import { connectedSession, newConnectingSession, newPhantomSealKey, openPhantomSession, phantomSessionExpired, type OpenedPhantomSession, type StoredPhantomSession } from "../solana/phantom-session.js";
import type { PhantomRelayApi } from "../solana/phantom-relay-api.js";
import {
  addPhantomCandidates,
  addPhantomSeenNonce,
  claimPhantomPending,
  deletePhantomPending,
  discardPhantomPending,
  dropPhantomCandidates,
  expirePhantomPending,
  deletePhantomSession,
  loadOrCreatePhantomSealKey,
  loadPhantomPending,
  loadPhantomSeenNonces,
  loadPhantomSession,
  savePhantomPending,
  savePhantomSession,
  type PhantomPendingPurpose,
  type PhantomPendingRequest,
  type StoredPacificaMainnetKey,
  type StoredPhoenixDelegateKey,
} from "../store.js";
import type { PhoenixApi } from "./api.js";
import { finishOrder, planDelegate, precheckOrder, reserveOrder, reviewOrder, traderPdaIndexProblem, withApprovalLock, type ApproveDeps, type ApproveResult } from "./flow.js";
import { openPhoenixPrivateKey, type PhoenixKeyBinding } from "./sealed-key.js";
import { t } from "../i18n/index.js";

/**
 * 폰 금고 ↔ Phantom 딥링크(이슈 #104). 사용자 결정 2026-12-07: 폰 지갑 연결은 Phantom 딥링크, 주문 수수료는 메인 지갑(Phantom)이 함께 서명.
 *
 * 흐름(페이지를 떠났다 돌아오므로 Promise가 이어지지 않는다 — main-wallet.ts의 두 단계 함수를 쓴다):
 *   1. 시작(생체 인증 없음, #123): 금고가 트랜잭션을 **스스로 만들고**, 서명 칸이 빈 트랜잭션을 Phantom 세션 키로 암호화해 Phantom으로 보낸다.
 *      돌아와서 다시 만들 값(공개 값)과 요청 nonce를 "기다리는 요청"으로 저장하고, 요청 ID를 서버 중계에 등록한다.
 *      Phantom 세션은 기기 봉인 키로 푼다(phantom-session.ts). 주문이면 사용량을 여기서 예약하지만 위임 키 봉투는 풀지 않는다(메시지에는 공개키만 든다).
 *   2. 돌아옴: (a) 같은 저장소로 돌아오면(Android 설치 앱, 또는 저장소를 공유하는 Android Chrome 탭) 주소의 쿼리에서 읽고, 그때도 서버 중계에
 *      암호문을 맡긴다(#119 — Chrome 탭으로 돌아와도 금고 앱이 받게), (b) iPhone 홈 화면 앱이면 Safari가 서버에 맡긴 것을 기기 토큰으로 받는다.
 *      기다리는 화면은 몇 초마다 중계를 자동 확인한다(checkPhantomArrival). 새 요청은 이전 요청을 대체한다(주문이면 예약 사용량을 돌려준다).
 *   3. 마무리: 세션을 풀어 응답을 복호화 → 요청 ID·nonce 확인 → 금고가 트랜잭션(M)을 **다시 만들어** 돌아온 메시지(M')와 비교
 *      (Lighthouse 보호 명령의 규칙 안 추가만 허용, 그 밖의 명령 추가·수수료 지불자 변경 등은 거부, #117) → 지갑 서명을 M'로 검증
 *      → (주문이면) **여기서 한 번만 생체 인증**해 위임 키를 풀어 M'에 서명 → 조립·자체 검증 → 서버 전송.
 *      연결·위임 설정/해지·해제의 마무리는 생체 인증이 없다(금고 키로 서명하는 것이 없다. 위임 키를 만들 때 생체 인증 1회는 남는다).
 * 돌아온 응답은 믿지 않는 후보다(사용자 결정 (다) 2026-12-07): 검사(nonce·복호화·바이트 비교·서명)에서 떨어진 후보는 버리고 요청은 남긴다.
 * 통과한 후보가 있을 때만 기다리는 요청을 원자적으로 가져가(1회) 전송한다. 쓴 응답 nonce는 기록해 다시 쓰지 않는다.
 * 요청이 만료되면 지우고, 주문이면 예약한 하루 사용량을 돌려준다(기록은 금액 0으로 남겨 같은 승인에 다시 서명하지 않는다).
 *
 * 쓰는 곳: Phoenix DelegateTrader(위임 설정·해지), Phoenix 주문의 수수료 지불자 서명. 트레이더 계정 만들기·입금은 #100이 만들지 않아 여기서도 만들지 않는다.
 */

/** 기다리는 요청 유효 시간(서버 중계와 같다) */
export const PHANTOM_PENDING_TTL_MS = 10 * 60_000;

export interface PhantomStore {
  /** Phantom 세션을 봉인하는 이 기기의 추출 불가 키(없으면 만든다, #123) */
  sealKey(): Promise<CryptoKey>;
  loadSession(): Promise<StoredPhantomSession | null>;
  saveSession(s: StoredPhantomSession): Promise<void>;
  deleteSession(): Promise<void>;
  loadPending(): Promise<PhantomPendingRequest | null>;
  savePending(p: PhantomPendingRequest): Promise<void>;
  deletePending(): Promise<void>;
  /** id가 같을 때만 원자적으로 지우고 true(1회만 가져가기, 탭 사이 경합 방지) */
  claimPending(id: string): Promise<boolean>;
  /** 받은 응답(검사 전)을 기다리는 요청에 붙인다. 요청이 없거나 다르면 null */
  addCandidates(id: string, add: readonly unknown[]): Promise<PhantomPendingRequest | null>;
  /** 검사에서 떨어진 응답을 뺀다(요청은 남긴다) */
  dropCandidates(id: string, drop: readonly unknown[]): Promise<void>;
  /** 만료된 요청을 지우고 주문이면 예약 사용량을 돌려준다(한 트랜잭션) */
  expirePending(id: string, now: number): Promise<{ expired: boolean; refunded: string | null }>;
  /** 사용자가 버리거나 새 요청이 대체할 때(#119): id가 같으면 지우고 주문이면 예약 사용량을 돌려준다(한 트랜잭션, 만료 정리와 같은 규칙) */
  discardPending(id: string): Promise<{ discarded: boolean; refunded: string | null }>;
  seenNonces(): Promise<string[]>;
  addSeenNonce(n: string): Promise<void>;
}

export function idbPhantomStore(dbName?: string): PhantomStore {
  return {
    sealKey: () => loadOrCreatePhantomSealKey(() => newPhantomSealKey(), dbName),
    loadSession: () => loadPhantomSession(dbName),
    saveSession: (s) => savePhantomSession(s, dbName),
    deleteSession: () => deletePhantomSession(dbName),
    loadPending: () => loadPhantomPending(dbName),
    savePending: (p) => savePhantomPending(p, dbName),
    deletePending: () => deletePhantomPending(dbName),
    claimPending: (id) => claimPhantomPending(id, dbName),
    addCandidates: (id, add) => addPhantomCandidates(id, add, dbName),
    dropCandidates: (id, drop) => dropPhantomCandidates(id, drop, dbName),
    expirePending: (id, now) => expirePhantomPending(id, now, dbName),
    discardPending: (id) => discardPhantomPending(id, dbName),
    seenNonces: () => loadPhantomSeenNonces(dbName),
    addSeenNonce: (n) => addPhantomSeenNonce(n, dbName),
  };
}

export interface PhantomDeps {
  store: PhantomStore;
  binding: PhoenixKeyBinding;
  /** 금고 출처+경로(돌아올 주소의 바탕, 예: https://elysia-aid.github.io/). Phantom app_url은 이 출처 */
  base: string;
  /** 서버 중계(iPhone 홈 화면 앱). 없으면 등록하지 않는다(바로 돌아오는 경우만 된다) */
  relay: PhantomRelayApi | null;
  now: () => number;
  /** 마무리 뒤 돌아갈 금고 경로(#144, 화면 이동만). 모양이 맞을 때만 기다리는 요청에 적는다(orderReturnRoute) */
  returnTo?: string;
}

/** 주문 화면 경로(#/phoenix/<승인 ID>, #/pacifica/<승인 ID>)만 돌아갈 곳으로 받는다(#144, #152). 다른 값은 null */
export function orderReturnRoute(route: unknown): string | null {
  return typeof route === "string" && /^#\/(phoenix|pacifica)\/apv_[A-Za-z0-9_-]{1,64}$/.test(route) ? route : null;
}

/** 기다리는 요청에 적을 돌아갈 곳(없으면 필드를 두지 않는다) */
function returnField(d: PhantomDeps): { return_to?: string } {
  const r = orderReturnRoute(d.returnTo);
  return r ? { return_to: r } : {};
}

/** 저장된 세션의 표시용 상태 */
export function phantomStatus(s: StoredPhantomSession | null, now: number): { state: "none" } | { state: "connecting" | "expired" } | { state: "connected"; address: string; expires_at: string } {
  if (!s) return { state: "none" };
  if (phantomSessionExpired(s, now)) return { state: "expired" };
  if (s.state === "connecting" || !s.address) return { state: "connecting" };
  return { state: "connected", address: s.address, expires_at: s.expires_at };
}

async function newPending(d: PhantomDeps, method: PhantomPendingRequest["method"], sessionId: string, requestNonce: string | null, purpose: PhantomPendingPurpose, relay: boolean): Promise<PhantomPendingRequest> {
  const id = relay ? await registerRequest(d) : newPhantomRequestId();
  const now = d.now();
  return {
    id,
    method,
    session_id: sessionId,
    request_nonce: requestNonce,
    relayed: relay && !!d.relay,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + PHANTOM_PENDING_TTL_MS).toISOString(),
    purpose,
    ...returnField(d),
  };
}

/**
 * 연결 시작: 새 X25519 키를 기기 봉인 키로 봉인해 두고 Phantom connect 주소를 돌려준다(호출자가 그 주소로 이동한다).
 * 생체 인증을 묻지 않는다(#123): 연결로 할 수 있는 일은 Phantom에 요청을 보내는 것뿐이고, 서명은 Phantom에서 사람이 승인한다.
 */
export async function startPhantomConnect(d: PhantomDeps): Promise<string> {
  const sealKey = await d.store.sealKey();
  // 새 요청은 이전 요청을 대체한다(#119). 서명을 기다리던 요청(위임·주문)은 버리고, 주문이면 예약한 사용량을 돌려준다
  // (다시 연결하면 세션이 바뀌어 그 응답은 어차피 쓸 수 없다)
  const replaced = await replacePreviousRequest(d);
  return noteReplaced(replaced, async () => {
    const { stored, dappPublicKey } = await newConnectingSession(sealKey, d.binding, d.now());
    const pending = await newPending(d, "connect", stored.id, null, { kind: "connect" }, true);
    const url = phantomConnectUrl({ dappPublicKey, appUrl: new URL(d.base).origin, redirectLink: phantomRedirectLink(d.base, pending.id) });
    // 이전 세션은 새 연결로 바꾼다(한 번에 하나)
    await d.store.saveSession(stored);
    await d.store.savePending(pending);
    return url;
  });
}

/** 연결된 세션을 기기 봉인 키로 푼다(생체 인증 없음, #123). 만료·없음·연결 중이면 예외 */
async function openConnected(d: PhantomDeps): Promise<OpenedPhantomSession & { sharedKey: Uint8Array; session: string; pub: { address: string } }> {
  const s = await d.store.loadSession();
  if (!s) throw new Error(t("phx.pflow.notConnected"));
  const o = await openPhantomSession(s, await d.store.sealKey(), d.binding, d.now());
  if (o.pub.state !== "connected" || !o.sharedKey || !o.session || !o.pub.address) throw new Error(t("phx.pflow.notFinished"));
  return o as OpenedPhantomSession & { sharedKey: Uint8Array; session: string; pub: { address: string } };
}

/**
 * 요청 ID를 만들고 서버 중계에 등록한다. 등록이 안 되면(서버 오류·가득 참) iPhone 홈 화면 앱에서는 응답을 받을 길이 없으므로
 * 그 뒤 단계(주문이면 사용량 예약·위임 키 서명)로 가지 않도록 **가장 먼저** 부른다. 서버는 같은 기기의 이전 등록을 이 것으로 바꾼다.
 */
async function registerRequest(d: PhantomDeps): Promise<string> {
  const id = newPhantomRequestId();
  if (d.relay) await d.relay.register(id);
  return id;
}

/** 금고가 만든 메시지에 대해 Phantom signTransaction 요청을 만들고 기다리는 요청으로 저장한다. id는 registerRequest로 미리 등록한 것 */
async function requestSignature(d: PhantomDeps, id: string, o: OpenedPhantomSession & { sharedKey: Uint8Array; session: string; pub: { address: string } }, message: Uint8Array, purpose: PhantomPendingPurpose): Promise<string> {
  // 지갑에는 서명 칸이 모두 빈 트랜잭션만 보낸다(금고 위임 키 서명은 넘기지 않는다). 지갑이 서명자가 아니면 여기서 예외
  const transaction = walletTransactionRequest(message, o.pub.address);
  const { url, nonce } = phantomSignTransactionUrl({ dappPublicKey: o.dappPublicKey, sharedKey: o.sharedKey, session: o.session, redirectLink: phantomRedirectLink(d.base, id), transaction });
  const now = d.now();
  await d.store.savePending({
    id,
    method: "signTransaction",
    session_id: o.pub.id,
    request_nonce: nonce,
    relayed: !!d.relay,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + PHANTOM_PENDING_TTL_MS).toISOString(),
    purpose,
    ...returnField(d),
  });
  return url;
}

/**
 * Phantom으로 Phoenix 위임 설정·해지: 금고가 DelegateTrader 트랜잭션을 만들고(메인 지갑 = 서명자·수수료 지불자) Phantom 서명을 요청한다.
 * 부르기 전에 화면이 위임 내용(planDelegate)을 보여 준다.
 * 생체 인증 1회는 남긴다(#123 리뷰): 위임은 거래 권한을 바꾸는 설정 변경이라 금고 화면에서 사람이 확인한 경우에만 이 함수가 시작한다.
 * 받은 PRF로 이 금고의 위임 키 봉투가 풀리는지 확인만 하고(이 금고의 패스키인지) 키는 버린다. 서버 journey의 "패스키(금고 보고)" 기록과도 맞는다.
 * 주의: 이것은 금고 화면 단계의 확인일 뿐 암호학적 관문이 아니다. Phantom 세션은 생체 인증 없이 기기 봉인 키로 풀리므로,
 * 같은 출처 스크립트(금고 배포 탈취·XSS)는 이 함수를 거치지 않고 임의 트랜잭션(위임 변경, 임의 주소 이체)을 Phantom에 요청할 수 있다.
 * 그때 남는 관문은 Phantom 승인 화면뿐이다(사용자 결정 2026-12-08로 받아들인 위험, docs/arb-solana-phoenix-delegate.md "6.").
 */
export async function startPhantomDelegate(kind: "delegate" | "revoke", key: StoredPhoenixDelegateKey, api: PhoenixApi, d: PhantomDeps, unlock: () => Promise<BufferSource>): Promise<string> {
  const pdaProblem = traderPdaIndexProblem(key.trader_pda_index);
  if (pdaProblem) throw new Error(t("phx.flow.recreate", { problem: pdaProblem }));
  // 만료된 요청은 먼저 정리한다(이전 요청 대체는 검사를 모두 통과한 뒤, 등록 직전에 한다)
  await sweepPhantomPending(d.store, d.now());
  const o = await openConnected(d);
  if (o.pub.address !== key.authority) throw new Error(t("phx.pflow.walletMismatch"));
  // 사람 확인(생체 인증). 취소하면 아무것도 바뀌지 않는다(이전 요청도 그대로)
  await openPhoenixPrivateKey(key, await unlock(), d.binding);
  const plan = planDelegate(kind, key);
  const prep = await api.delegatePrepare({ authority: key.authority, trader_pda_index: key.trader_pda_index, new_position_authority: plan.newPositionAuthority });
  const { message, traderAccount } = buildPhoenixDelegateMessage({ authority: key.authority, trader_pda_index: key.trader_pda_index, new_position_authority: plan.newPositionAuthority, recent_blockhash: prep.recent_blockhash });
  if (traderAccount !== plan.traderAccount) throw new Error(t("phx.flow.traderMismatch"));
  // 새 요청은 이전 요청을 대체한다(#119): 기다리던 요청은 버리고 주문이면 예약 사용량을 돌려준다
  const replaced = await replacePreviousRequest(d);
  return noteReplaced(replaced, async () => {
    const id = await registerRequest(d);
    return requestSignature(d, id, o, message, {
      kind: "phoenix-delegate",
      plan_kind: kind,
      flow_id: prep.flow_id,
      authority: key.authority,
      trader_pda_index: key.trader_pda_index,
      new_position_authority: plan.newPositionAuthority,
      recent_blockhash: prep.recent_blockhash,
    });
  });
}

/**
 * Phantom으로 Pacifica agent 키 등록·해지(#152): 금고가 bind_agent_wallet·revoke_agent_wallet 메시지를 만들고(agentManageMessage)
 * Phantom signMessage로 메인 지갑 서명만 받는다. 지갑 확장 경로(trade-flow.ts runAgentManage)와 같이, 지갑에 묻기 전에 생체 인증으로
 * 이 금고의 agent 키 봉투가 풀리는지 확인한다(푼 키로는 아무것도 서명하지 않는다).
 * 돌아오면 finishPhantomReturn이 같은 값으로 메시지를 다시 만들어 서명을 계정 공개키로 검증한 뒤에만 서버로 보낸다.
 * 주의: 메시지의 유효 시간은 30초(PACIFICA_ADMIN_EXPIRY_MS)다. Phantom에서 서명하고 돌아와 마무리하는 데 30초를 넘기면
 * 금고가 보내지 않고 다시 하라고 알린다(돈은 움직이지 않는다). 시각은 중계 등록 뒤, Phantom으로 가기 직전에 정한다.
 * startPhantomDelegate와 같이 이것은 금고 화면 단계의 확인이고, 같은 출처 스크립트가 Phantom 세션으로 임의 메시지 서명을 요청하는 것은 막지 못한다
 * (남는 관문은 Phantom 승인 화면, docs/arb-solana-phoenix-delegate.md "6."과 같은 받아들인 위험).
 */
export async function startPhantomAgentManage(kind: "bind" | "revoke", key: StoredPacificaMainnetKey, d: PhantomDeps, unlock: () => Promise<BufferSource>): Promise<string> {
  await sweepPhantomPending(d.store, d.now());
  const o = await openConnected(d);
  if (o.pub.address !== key.account) throw new Error(t("pact.flow.walletMismatch"));
  // 사람 확인(생체 인증). 취소하면 아무것도 바뀌지 않는다(이전 요청도 그대로)
  await openPacificaPrivateKey(key, await unlock(), d.binding);
  const replaced = await replacePreviousRequest(d);
  return noteReplaced(replaced, async () => {
    const id = await registerRequest(d);
    const timestamp = d.now();
    const m = agentManageMessage(kind, { account: key.account, agentWallet: key.publicKey, nowMs: timestamp });
    const { url, nonce } = phantomSignMessageUrl({ dappPublicKey: o.dappPublicKey, sharedKey: o.sharedKey, session: o.session, redirectLink: phantomRedirectLink(d.base, id), message: m.message });
    await d.store.savePending({
      id,
      method: "signMessage",
      session_id: o.pub.id,
      request_nonce: nonce,
      relayed: !!d.relay,
      created_at: new Date(timestamp).toISOString(),
      expires_at: new Date(timestamp + PHANTOM_PENDING_TTL_MS).toISOString(),
      purpose: { kind: "pacifica-agent", agent_kind: kind, account: key.account, agent_wallet: key.publicKey, timestamp },
      ...returnField(d),
    });
    return url;
  });
}

/**
 * 계획 승인의 메인넷 수수료 SOL 보내기(#180): 메인 지갑 → 이번 계획의 실행 키, System Program 이체 한 건을 금고가 만들어
 * Phantom signTransaction을 요청한다(기존 Phoenix Phantom 왕복과 같은 방식). 생체 인증은 계획 승인에서 이미 했다.
 * 받는 쪽·금액·보내는 쪽은 금고 값이고 서버 값은 blockhash뿐이다. 금액은 0보다 크고 상한(PHOENIX_FEE_SOL_MAX_LAMPORTS) 이하만.
 * 부르는 쪽(plan/fee-sol.ts defaultFeeSolSender)이 메인넷 스위치를 먼저 확인한다. 돌아오면 finishPhantomReturn이 바이트를 대조한다.
 */
export async function startPhantomPlanFeeSol(
  req: { from: string; to: string; lamports: bigint; plan_id: string; run_id: string },
  prepare: () => Promise<{ recent_blockhash: string }>,
  d: PhantomDeps,
): Promise<{ url: string; request_id: string }> {
  if (req.lamports <= 0n || req.lamports > PHOENIX_FEE_SOL_MAX_LAMPORTS) throw new Error(t("plan.flow.fee_sol_mismatch", { detail: "lamports" }));
  await sweepPhantomPending(d.store, d.now());
  const o = await openConnected(d);
  if (o.pub.address !== req.from) throw new Error(t("phx.pflow.walletMismatch"));
  const prep = await prepare();
  const message = buildPlanFeeSolMessage({ authority: req.from, executionKey: req.to, lamports: req.lamports, recentBlockhash: prep.recent_blockhash });
  // 주문 서명을 기다리는 요청은 대체하지 않는다(예약 사용량이 걸려 있다): 먼저 마무리하거나 버리게 한다
  const { pending } = await sweepPhantomPending(d.store, d.now());
  if (pending?.purpose.kind === "phoenix-order") throw new Error(t("phx.pflow.alreadyWaiting"));
  const replaced = await replacePreviousRequest(d);
  return noteReplaced(replaced, async () => {
    const id = await registerRequest(d);
    const url = await requestSignature(d, id, o, message, {
      kind: "plan-fee-sol",
      plan_id: req.plan_id,
      run_id: req.run_id,
      authority: req.from,
      to: req.to,
      lamports: req.lamports.toString(),
      recent_blockhash: prep.recent_blockhash,
    });
    return { url, request_id: id };
  });
}

/**
 * Phantom으로 Phoenix 주문 승인(수수료 = 메인 지갑). 시작 단계는 생체 인증이 없다(#123):
 * 검토 → 이전 요청 대체 → 중계 등록 → 사용량 예약 → 체인 값 → R1 → 메시지(M) 만들기 → Phantom 서명 요청.
 * 위임 키 봉투는 여기서 풀지 않는다(M에는 위임 키 공개키만 든다). 위임 키 서명은 돌아온 뒤 마무리에서 생체 인증 1회로 키를 풀어
 * 지갑이 서명한 메시지(M')를 검사한 다음에 한다(#117). 그래서 주문 하나에 사람이 하는 인증은 "Phantom 승인 1회 + 금고 지문 1회"다.
 * 주의: 체인 유효 시간(받은 슬롯 + 150, 약 1분) 안에 Phantom에서 서명하고 돌아와 마무리해야 한다. 늦으면 체인이 거부한다(돈은 움직이지 않는다).
 */
export async function startPhantomOrder(raw: unknown, deps: Omit<ApproveDeps, "wallet" | "unlock">, d: PhantomDeps): Promise<string> {
  return withApprovalLock(async () => {
    const parsed = PhoenixOrderApproval.safeParse(raw);
    if (!parsed.success) throw new Error(t("phx.flow.malformed"));
    if (phoenixFeePayerMode(parsed.data, deps.table) !== "main_wallet") throw new Error(t("phx.pflow.noWalletNeeded"));
    // 만료된 요청은 정리한다(주문이면 예약 사용량을 돌려준다)
    const { pending: previous } = await sweepPhantomPending(d.store, d.now());
    const prevApproval = pendingOrderApprovalId(previous);
    // 같은 주문을 다시 누르면 기다리던 요청을 버리지 않는다(버려도 같은 승인 ID에는 다시 서명하지 않으므로 잃기만 한다)
    if (prevApproval !== null && prevApproval === parsed.data.approval_id) {
      throw new Error(t("phx.pflow.alreadyWaiting"));
    }
    // 검토: 곧 대체될 이전 주문 요청의 예약은 빼고 본다(대체한 뒤 reserveOrder가 실제 기록으로 다시 검사한다)
    await precheckOrder(raw, prevApproval === null ? deps : { ...deps, ledger: async () => (await deps.ledger()).filter((e) => e.approval_id !== prevApproval) });
    // 세션을 먼저 확인한다(세션이 없거나 다른 지갑이면 이전 요청을 버리지도, 사용량을 예약하지도 않는다)
    const o = await openConnected(d);
    if (o.pub.address !== deps.key.authority) throw new Error(t("phx.pflow.walletMismatch"));
    // 새 요청은 이전 요청을 대체한다(#119): 기다리던 요청은 버리고 주문이면 예약 사용량을 돌려준다(예약 전)
    const replaced = await replacePreviousRequest(d);
    return noteReplaced(replaced, async () => {
      // 중계 등록을 사용량 예약보다 먼저 한다: 등록이 실패하면 아무것도 예약하지 않는다
      const id = await registerRequest(d);
      // 위임 키 봉투는 풀지 않는다(#123). 사용량 예약·체인 값·R1·메시지(M)만
      const p = await reserveOrder(raw, deps);
      if (p.built.feePayerMode !== "main_wallet") throw new Error(t("phx.flow.feeModeMismatch"));
      // 위임 키는 여기서 서명하지 않는다(#117): Phantom이 먼저 서명하고 Lighthouse 명령을 덧붙일 수 있으므로,
      // 돌아온 뒤 생체 인증으로 위임 키를 다시 풀어 지갑이 서명한 메시지(M')를 검사한 다음에 서명한다
      return requestSignature(d, id, o, p.built.message, {
        kind: "phoenix-order",
        approval: raw,
        recent_blockhash: p.ctx.recent_blockhash,
        slot: p.ctx.slot,
        // 돌아와서 다시 만든 메시지가 지금 검토·예약한 것과 같은지 고정한다
        message_sha256: await messageDigest(p.built.message),
      });
    });
  });
}

/**
 * 해제: 금고 기록을 먼저 지운다(그 뒤로 이 세션으로는 아무것도 요청하지 않는다). 세션이 살아 있고 풀리면
 * Phantom에도 disconnect를 보낼 주소를 돌려준다(없으면 null — 금고 쪽 해제만으로 충분하다). 생체 인증은 묻지 않는다(#123).
 */
export async function disconnectPhantom(d: PhantomDeps): Promise<string | null> {
  const s = await d.store.loadSession();
  // 주문 서명을 기다리는 요청은 덮어쓰지 않는다: 금고 쪽 해제만 하고, 그 요청은 만료되면 정리돼 예약 사용량을 돌려준다
  const { pending } = await sweepPhantomPending(d.store, d.now());
  if (pending?.purpose.kind === "phoenix-order") {
    await d.store.deleteSession();
    return null;
  }
  let url: string | null = null;
  if (s && s.state === "connected" && !phantomSessionExpired(s, d.now())) {
    try {
      const o = await openConnected(d);
      const id = newPhantomRequestId();
      url = phantomDisconnectUrl({ dappPublicKey: o.dappPublicKey, sharedKey: o.sharedKey, session: o.session, redirectLink: phantomRedirectLink(d.base, id) }).url;
      const now = d.now();
      await d.store.savePending({
        id,
        method: "disconnect",
        session_id: o.pub.id,
        request_nonce: null,
        relayed: false,
        created_at: new Date(now).toISOString(),
        expires_at: new Date(now + PHANTOM_PENDING_TTL_MS).toISOString(),
        purpose: { kind: "disconnect" },
      });
    } catch {
      url = null;
    }
  }
  await d.store.deleteSession();
  if (!url) await d.store.deletePending();
  return url;
}

/**
 * 중계로 온 응답 받기(iPhone 홈 화면 앱). 받은 값은 서버에서 지워지므로 바로 기다리는 요청에 붙여 둔다(마무리 전에 앱이 꺼져도 남게).
 * 기다리는 요청이 없거나 아직 새 응답이 없으면 null
 */
export async function takeRelayedResponse(d: PhantomDeps): Promise<{ requestId: string; params: PhantomRedirectParams[] } | null> {
  const p = await d.store.loadPending();
  if (!p || !p.relayed || !d.relay) return null;
  const r = await d.relay.take(p.id);
  if (r.status !== "ready") return null;
  await d.store.addCandidates(p.id, r.params);
  return { requestId: p.id, params: r.params };
}

/**
 * 만료된 기다리는 요청을 정리한다(주문이면 예약한 하루 사용량을 돌려준다, 사용자 결정 (다) 2026-12-07). 남은(만료 전) 요청과 돌려준 승인 ID
 */
export async function sweepPhantomPending(store: PhantomStore, now: number): Promise<{ pending: PhantomPendingRequest | null; refunded: string | null }> {
  const p = await store.loadPending();
  if (!p) return { pending: null, refunded: null };
  if (Date.parse(p.expires_at) > now) return { pending: p, refunded: null };
  const r = await store.expirePending(p.id, now);
  return { pending: r.expired ? null : await store.loadPending(), refunded: r.refunded };
}

/**
 * 새 요청을 시작하기 직전(#119: 새 요청은 이전 요청을 대체한다): 만료된 요청은 정리하고, 남은 요청은 버린다.
 * 주문 요청이면 만료 정리와 같은 규칙으로 예약한 하루 사용량을 같은 트랜잭션에서 돌려준다(덮어쓰기만 하면 예약만 남는다).
 * 다른 창이 그 요청을 먼저 가져갔으면(보내는 중) 버리지도 돌려주지도 않는다(discardPending이 id로 확인).
 */
async function replacePreviousRequest(d: PhantomDeps): Promise<{ discarded: boolean; refunded: string | null }> {
  const { pending } = await sweepPhantomPending(d.store, d.now());
  return pending ? d.store.discardPending(pending.id) : { discarded: false, refunded: null };
}

/**
 * 이전 요청을 대체한 뒤 새 요청이 실패하면(중계 등록, 체인 값, R1, 상한 재검사 등) 이전 요청도 이미 버려졌다는 것을 오류에 덧붙인다
 * (리뷰 1회차: 사용자가 이전 요청이 남아 있다고 오해하지 않게). 돈이 움직이는 방향이 아니다.
 */
async function noteReplaced<T>(replaced: { discarded: boolean; refunded: string | null }, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!replaced.discarded) throw e;
    const note = t("phx.pflow.replaced", { refund: replaced.refunded ? t("phx.pflow.replacedRefund") : "" });
    throw new Error(`${errorText(e)}${note}`);
  }
}

/** 기다리는 요청이 주문이면 그 승인 ID, 아니면 null */
function pendingOrderApprovalId(p: PhantomPendingRequest | null): string | null {
  if (p?.purpose.kind !== "phoenix-order" || !p.purpose.approval || typeof p.purpose.approval !== "object") return null;
  const id = (p.purpose.approval as { approval_id?: unknown }).approval_id;
  return typeof id === "string" ? id : null;
}

/**
 * "이 요청 버리기"(#119). 기다리는 요청이 id와 같을 때만 버린다. 주문이면 예약한 하루 사용량을 돌려준다(기록은 금액 0으로 남아
 * 같은 승인 ID에는 다시 서명하지 않는다 — 새 승인 요청을 받아야 한다). 다른 창이 먼저 가져갔으면 discarded=false.
 */
export async function discardPhantomRequest(store: PhantomStore, id: string): Promise<{ discarded: boolean; refunded: string | null }> {
  return store.discardPending(id);
}

export type PhantomArrival = { state: "waiting" } | { state: "arrived" } | { state: "rejected"; code: string } | { state: "gone"; refunded: string | null };

/**
 * 생체 인증 전에 할 수 있는 거르기만으로 본 후보 상태(리뷰 1회차): 모양이 맞고 nonce가 새로운(요청 nonce·이미 쓴 nonce가 아닌) 응답이 있으면 arrived.
 * 그런 응답 없이 Phantom 거절·오류 응답만 있으면 rejected(확인할 수 없는 값이라 자동 확인은 계속한다). 최종 검사는 finishPhantomReturn이 한다.
 */
function candidateState(p: PhantomPendingRequest, seen: readonly string[]): PhantomArrival {
  let code: string | null = null;
  for (const raw of p.candidates ?? []) {
    const r = PhantomRedirectParams.safeParse(raw);
    if (!r.success) continue;
    if ("errorCode" in r.data) {
      code = r.data.errorCode;
      continue;
    }
    if (!("nonce" in r.data) || typeof r.data.nonce !== "string") continue;
    try {
      checkResponseNonce(r.data.nonce, p.request_nonce, seen);
      return { state: "arrived" };
    } catch {
      // 쓸 수 없는 nonce: 도착으로 보지 않는다
    }
  }
  return code !== null ? { state: "rejected", code } : { state: "waiting" };
}

/**
 * "Phantom 응답" 기다림 화면의 자동 확인(#119). 생체 인증 없이 한다: 만료 정리 → (중계 등록 요청이면) 중계에서 받아 후보로 붙이기 →
 * 받은 후보가 있는지. 후보는 아직 검사 전이다(거절·쓰레기일 수 있음). 검사·생체 인증은 마무리(finishPhantomReturn)에서 한 번만 한다.
 * id의 요청이 이 저장소에 없으면(다른 창이 처리, 버림, 만료) gone. 중계 받기 오류는 그대로 던진다(화면이 다음 확인 때 다시 한다).
 */
export async function checkPhantomArrival(d: PhantomDeps, id: string): Promise<PhantomArrival> {
  const s = await sweepPhantomPending(d.store, d.now());
  if (!s.pending || s.pending.id !== id) return { state: "gone", refunded: s.refunded };
  const seen = await d.store.seenNonces();
  if (s.pending.relayed && d.relay && candidateState(s.pending, seen).state !== "arrived") await takeRelayedResponse(d);
  const cur = await d.store.loadPending();
  if (!cur || cur.id !== id) return { state: "gone", refunded: null };
  return candidateState(cur, seen);
}

export type PhantomReturnResult =
  | { kind: "connected"; address: string }
  | { kind: "disconnected" }
  | { kind: "phoenix-delegate"; plan_kind: "delegate" | "revoke"; send: PhoenixSendResponse }
  | { kind: "phoenix-order"; result: ApproveResult }
  | { kind: "pacifica-agent"; agent_kind: "bind" | "revoke"; response: PacificaAgentResponse }
  | { kind: "plan-fee-sol"; state: PlanState };

/**
 * 계획 수수료 SOL 마무리(#180)에 쓰는 계획 쪽 함수(plan/flow.ts). 없으면 그 요청은 마무리하지 않는다.
 * check는 지갑 서명 검사·1회 가져가기 전에, complete는 그 뒤에 부른다(complete가 다시 대조하고, 보낸 뒤 봉인 묶음을 BAS에 넘긴다)
 */
export interface PlanFeeSolReturn {
  check(p: PlanFeeSolPending): Promise<unknown>;
  complete(p: PlanFeeSolPending, send: () => Promise<{ ok: true; signature: string } | { ok: false; detail: string }>): Promise<PlanState>;
  /** Phantom이 서명하고 금고가 대조한 이체를 서버로 보낸다 */
  submit(body: { plan_id: string; run_id: string; transaction: string }): Promise<PhoenixSendResponse>;
}

export interface PhantomReturnDeps extends PhantomDeps {
  /** Pacifica agent 키 등록·해지 마무리(#152). 없으면 그 요청은 마무리하지 않는다 */
  pacifica?: { api: PacificaApi; key: StoredPacificaMainnetKey | null };
  /** 계획 수수료 SOL 마무리(#180) */
  plan?: PlanFeeSolReturn;
  /** 생체 인증 → 이 금고 패스키의 PRF(위임 키 봉투를 푼다). 주문 마무리에서만, 응답 검사를 통과한 뒤 한 번 부른다(#123) */
  unlock: () => Promise<BufferSource>;
  api: PhoenixApi;
  key: StoredPhoenixDelegateKey | null;
  table: PhoenixMainnetTable | null;
  ledger: ApproveDeps["ledger"];
}

function expectFeePayer(message: Uint8Array, feePayer: string): void {
  if (parseLegacyMessage(message).accountKeys[0] !== feePayer) throw new Error(t("phx.pflow.feePayer"));
}

/** 쓸 수 있는 응답이 아직 없다(요청은 남아 있다 — 진짜 응답을 기다리거나 Phantom에서 다시 서명한다) */
export class PhantomNoUsableResponse extends Error {}

/**
 * 돌아온 응답 마무리(사용자 결정 (다) 2026-12-07). requestId는 돌아온 주소(또는 중계)의 요청 ID, params는 새로 받은 응답(바로 돌아온 1개,
 * 중계에서 받은 여러 개, 또는 null — 이미 붙여 둔 응답만 다시 시도).
 * - 받은 응답은 먼저 기다리는 요청에 붙여 둔다. 기다리는 요청과 ID가 같아야 하고, 만료됐으면 정리한다(주문이면 예약 사용량을 돌려준다).
 * - 맡기기는 인증이 없으므로 받은 응답을 믿지 않는다. 모양·nonce(요청 nonce·이미 받은 nonce와 다름)·복호화(공유 키 인증)·
 *   금고가 다시 만든 메시지와의 바이트 비교(명령·계정·blockhash·수수료 지불자)·지갑 서명 검증을 모두 통과한 응답만 쓴다.
 *   떨어진 응답은 버리고 **요청은 남겨** 진짜 응답을 계속 받는다. Phantom "거절"·오류 응답도 확인할 수 없으므로 요청을 지우지 않는다.
 * - 통과한 응답이 있으면 그때 기다리는 요청을 원자적으로 가져가고(claim, 1회용) 보낸다.
 */
export async function finishPhantomReturn(requestId: string, params: PhantomRedirectParams | readonly PhantomRedirectParams[] | null, d: PhantomReturnDeps): Promise<PhantomReturnResult> {
  // 같은 페이지에서 두 번 눌러도 하나만 진행한다(둘 다 기다리는 요청을 읽은 뒤 각자 생체 인증하는 것을 막는다)
  if (returnBusy) throw new Error(t("phx.pflow.busy"));
  returnBusy = true;
  try {
    return await finishPhantomReturnOnce(requestId, params === null ? [] : Array.isArray(params) ? params : [params as PhantomRedirectParams], d);
  } finally {
    returnBusy = false;
  }
}

let returnBusy = false;

type Usable = { nonce: string; data: string; phantom_encryption_public_key?: string };

async function finishPhantomReturnOnce(requestId: string, incoming: readonly PhantomRedirectParams[], d: PhantomReturnDeps): Promise<PhantomReturnResult> {
  let pending = await d.store.loadPending();
  if (!pending || pending.id !== requestId) throw new Error(t("phx.pflow.noMatchingRequest"));
  if (incoming.length) pending = (await d.store.addCandidates(pending.id, incoming)) ?? pending;
  if (Date.parse(pending.expires_at) <= d.now()) {
    const r = await d.store.expirePending(pending.id, d.now());
    throw new Error(`${t("phx.pflow.expired")}${r.refunded ? t("phx.pflow.expiredRefund") : ""}`);
  }
  const purpose = pending.purpose;
  if (purpose.kind === "disconnect") {
    // 해제는 금고 쪽에서 이미 끝났다(세션 삭제). Phantom 응답은 알림일 뿐이라 무엇이 오든 요청만 정리한다
    await d.store.claimPending(pending.id);
    return { kind: "disconnected" };
  }
  const stored = await d.store.loadSession();
  if (!stored || stored.id !== pending.session_id) throw new Error(t("phx.pflow.noSession"));
  const key = d.key;
  const pacKey = d.pacifica?.key ?? null;
  if (purpose.kind === "pacifica-agent") {
    if (pending.method !== "signMessage" || !d.pacifica) throw new Error(t("phx.pflow.notSignRequest"));
    if (!pacKey) throw new Error(t("pact.review.noKey"));
    if (stored.address !== pacKey.account) throw new Error(t("pact.flow.walletMismatch"));
    // 기다리는 요청의 기록이 지금 이 금고의 agent 키와 같아야 한다(키를 바꿨으면 쓰지 않는다)
    if (purpose.account !== pacKey.account || purpose.agent_wallet !== pacKey.publicKey) throw new Error(t("pact.ret.record"));
    // 유효 시간(30초)이 지났으면 거래소가 받지 않는다: 요청을 버리고 다시 하라고 알린다(돈은 움직이지 않는다)
    if (d.now() - purpose.timestamp > PACIFICA_ADMIN_EXPIRY_MS) {
      await d.store.discardPending(pending.id);
      throw new Error(t("pact.ret.stale"));
    }
  } else if (purpose.kind === "plan-fee-sol") {
    if (pending.method !== "signTransaction" || !d.plan) throw new Error(t("phx.pflow.notSignRequest"));
    if (stored.address !== purpose.authority) throw new Error(t("phx.pflow.walletMismatch"));
    // 계획 기록과 먼저 대조한다(지갑 응답 검사·전송 전). 다르면 아무것도 보내지 않고 요청은 남는다(사용자가 버릴 수 있다)
    await d.plan.check(planFeeSolPending(pending.id, purpose));
  } else if (purpose.kind !== "connect") {
    if (pending.method !== "signTransaction") throw new Error(t("phx.pflow.notSignRequest"));
    if (!key) throw new Error(t("phx.review.noKey"));
    if (stored.address !== key.authority) throw new Error(t("phx.pflow.walletMismatch"));
  }
  if (purpose.kind === "phoenix-delegate") {
    const expectedNew = purpose.plan_kind === "delegate" ? key!.publicKey : key!.authority;
    if (purpose.authority !== key!.authority || purpose.trader_pda_index !== key!.trader_pda_index || purpose.new_position_authority !== expectedNew) {
      throw new Error(t("phx.pflow.delegateRecord"));
    }
  }

  // 생체 인증 전 거르기: 모양·nonce가 틀린 응답은 버린다. 오류(거절) 응답은 확인할 수 없으므로 알리기만 하고 버린다
  const seen = await d.store.seenNonces();
  const usable: Usable[] = [];
  const dropped: unknown[] = [];
  const reasons: string[] = [];
  let errorCode: string | null = null;
  for (const raw of pending.candidates ?? []) {
    const p = PhantomRedirectParams.safeParse(raw);
    if (!p.success || !("nonce" in p.data) && !("errorCode" in p.data)) {
      dropped.push(raw);
      reasons.push(t("phx.pflow.emptyResponse"));
      continue;
    }
    if ("errorCode" in p.data) {
      dropped.push(raw);
      errorCode = p.data.errorCode;
      continue;
    }
    if (!("nonce" in p.data)) continue;
    const u = p.data as Usable;
    try {
      checkResponseNonce(u.nonce, pending.request_nonce, seen);
      if (usable.some((x) => x.nonce === u.nonce)) throw new Error(t("phx.pflow.dupNonce"));
      usable.push(u);
    } catch (e) {
      dropped.push(raw);
      reasons.push(errorText(e));
    }
  }
  if (dropped.length) await d.store.dropCandidates(pending.id, dropped);
  if (!usable.length) {
    if (errorCode !== null) {
      const next = purpose.kind === "phoenix-order" ? t("phx.pflow.nextOrder") : t("phx.pflow.nextOther");
      throw new PhantomError(errorCode, errorCode === "4001" ? t("phx.pflow.errDeclined", { next }) : t("phx.pflow.errCode", { code: errorCode, next }));
    }
    throw new PhantomNoUsableResponse(t("phx.pflow.noUsable", { dropped: reasons.length ? t("phx.pflow.droppedReasons", { reasons: reasons.join(" / ") }) : "" }));
  }

  // 세션은 기기 봉인 키로 푼다(생체 인증 없음, #123). 생체 인증은 주문의 위임 키를 풀 때만 한다
  const sealKey = await d.store.sealKey();
  const opened = await openPhantomSession(stored, sealKey, d.binding, d.now());

  /** 응답 하나를 검사한다. 통과하면 보낼 일을 돌려준다(아직 보내지 않음). 떨어지면 예외 */
  const tryAll = async <T>(check: (c: Usable) => Promise<T>): Promise<{ c: Usable; out: T }> => {
    const failed: Usable[] = [];
    const why: string[] = [];
    for (const c of usable) {
      try {
        return { c, out: await check(c) };
      } catch (e) {
        failed.push(c);
        why.push(errorText(e));
      }
    }
    await d.store.dropCandidates(pending!.id, failed);
    throw new PhantomNoUsableResponse(t("phx.pflow.allMismatch", { n: failed.length, why: why.join(" / ") }));
  };
  /** 통과한 응답으로 기다리는 요청을 1회 가져간다. 다른 창이 먼저 가져갔으면 보내지 않는다 */
  const claim = async (c: Usable) => {
    if (!(await d.store.claimPending(pending!.id))) throw new Error(t("phx.pflow.claimed"));
    await d.store.addSeenNonce(c.nonce);
  };

  if (purpose.kind === "connect") {
    if (pending.method !== "connect" || opened.pub.state !== "connecting") throw new Error(t("phx.pflow.notConnect"));
    const { c, out: r } = await tryAll(async (c) => decodeConnectResponse(c, opened.dappSecretKey));
    await claim(c);
    await d.store.saveSession(await connectedSession(opened, r, sealKey, d.binding, d.now()));
    return { kind: "connected", address: r.address };
  }

  if (opened.pub.state !== "connected" || !opened.sharedKey || !opened.pub.address) throw new Error(t("phx.pflow.notSignRequest"));
  const sharedKey = opened.sharedKey;

  if (purpose.kind === "pacifica-agent") {
    const pk = pacKey!;
    // 금고가 시작할 때와 같은 값으로 메시지를 다시 만든다(돌아온 응답의 메시지를 믿지 않는다). 서명은 그 UTF-8 바이트에 대해 계정 공개키로 검증한다
    const m = agentManageMessage(purpose.agent_kind, { account: pk.account, agentWallet: pk.publicKey, nowMs: purpose.timestamp });
    const { c, out: signature } = await tryAll(async (c) => {
      const sig = decodeSignMessageResponse(c, sharedKey);
      if (!(await verifyPacificaSignature(pk.account, m.message, sig))) throw new Error(t("phx.mw.sigVerify"));
      return sig;
    });
    await claim(c);
    const response = await d.pacifica!.api.agent({ kind: purpose.agent_kind, account: pk.account, agent_wallet: pk.publicKey, timestamp: purpose.timestamp, signature });
    return { kind: "pacifica-agent", agent_kind: purpose.agent_kind, response };
  }

  if (purpose.kind === "plan-fee-sol") {
    const plan = d.plan!;
    const authority = purpose.authority;
    // 금고가 같은 값으로 이체 메시지를 다시 만든다(돌아온 응답의 메시지를 믿지 않는다)
    const message = buildPlanFeeSolMessage({ authority, executionKey: purpose.to, lamports: BigInt(purpose.lamports), recentBlockhash: purpose.recent_blockhash });
    expectFeePayer(message, authority);
    // Phoenix 주문(#117·#121)과 같은 규칙(사용자 결정 2026-12-09): Phantom이 덧붙인 Lighthouse 보호 명령은 shared checkWalletAdditions로
    // 검증된 추가만 받는다(상한 LIGHTHOUSE_MAX_ADDED 같음). 받는 쪽·금액·지불자·서명자·블록해시 변경과 Lighthouse 밖의 명령 추가는 거부한다.
    // 보내는 트랜잭션은 지갑이 서명한 M'이다(M의 이체 명령이 같은 순서·내용으로 들어 있음을 위 함수가 확인했다)
    const { c, out: signed } = await tryAll((c) => walletTransactionSignature(message, authority, decodeSignTransactionResponse(c, sharedKey), { allowWalletAdditions: true }));
    await claim(c);
    const p = planFeeSolPending(pending.id, purpose);
    const state = await plan.complete(p, async () => {
      const send = await plan.submit({ plan_id: p.plan_id, run_id: p.run_id, transaction: bytesToBase64(serializeTransaction([signed.signature], signed.message)) });
      // 보낸 이체의 서명은 지갑 서명 그 자체다(서명자 1명). 서버가 준 값이 아니라 금고가 검증한 값을 남긴다
      return send.status === "sent" ? { ok: true as const, signature: base58Encode(signed.signature) } : { ok: false as const, detail: send.detail ?? send.status };
    });
    return { kind: "plan-fee-sol", state };
  }

  const k = key!;
  /** 금고가 다시 만든 메시지와 같거나 Lighthouse만 규칙대로 덧붙였고(checkWalletAdditions, #117) 지갑 서명이 검증되는 응답만 */
  const walletSigFor = (message: Uint8Array) => (c: Usable) => walletTransactionSignature(message, k.authority, decodeSignTransactionResponse(c, sharedKey), { allowWalletAdditions: true });

  if (purpose.kind === "phoenix-delegate") {
    // 금고가 같은 값으로 메시지를 다시 만든다(돌아온 응답의 메시지를 믿지 않는다)
    const { message } = buildPhoenixDelegateMessage({ authority: k.authority, trader_pda_index: k.trader_pda_index, new_position_authority: purpose.new_position_authority, recent_blockhash: purpose.recent_blockhash });
    expectFeePayer(message, k.authority);
    const { c, out: signed } = await tryAll(walletSigFor(message));
    await claim(c);
    const send = await d.api.delegateSubmit(purpose.flow_id, bytesToBase64(serializeTransaction([signed.signature], signed.message)));
    return { kind: "phoenix-delegate", plan_kind: purpose.plan_kind, send };
  }

  // phoenix-order
  return withApprovalLock(async () => {
    const a = PhoenixOrderApproval.parse(purpose.approval);
    // 시작할 때 예약한 사용량이 있어야 한다(이 금고가 시작한 승인). 상한 검사는 자기 예약을 빼고 다시 한다
    const ledger = await d.ledger();
    const mine = ledger.find((e) => e.approval_id === a.approval_id);
    if (!mine) throw new Error(t("phx.pflow.notMine"));
    const others = ledger.filter((e) => e.approval_id !== a.approval_id);
    const review = reviewOrder(a, k, d.table, others, d.now());
    if (!review || review.problems.length) throw new Error(review?.problems.join(" ") ?? t("phx.flow.malformed"));
    if (mine.notional_micro !== review.notionalMicro.toString()) throw new Error(t("phx.pflow.reservedMismatch"));
    const ctx = PhoenixChainContext.parse({ recent_blockhash: purpose.recent_blockhash, slot: purpose.slot });
    const built = buildPhoenixOrderMessage(a, ctx, d.table);
    if (built.feePayerMode !== "main_wallet") throw new Error(t("phx.pflow.notMainWallet"));
    expectFeePayer(built.message, k.authority);
    // 시작할 때 만든 메시지와 같은지(저장 기록이 바뀌었으면 쓰지 않는다)
    if (!purpose.message_sha256 || purpose.message_sha256 !== (await messageDigest(built.message))) {
      throw new Error(t("phx.pflow.rebuiltMismatch"));
    }
    // 응답 검사(복호화·M' 규칙·지갑 서명)를 생체 인증 전에 한다(#123): 맞지 않는 응답에는 지문을 묻지 않는다
    const { c, out: walletSigned } = await tryAll(walletSigFor(built.message));
    // 이 주문의 유일한 금고 생체 인증(#123). 취소하면 아무것도 보내지 않고 요청과 통과한 응답은 그대로 남는다(다시 누를 수 있다)
    const prf = await d.unlock();
    // 방금 받은 PRF로 위임 키 봉투를 푼다(위임 키 서명은 생체 인증 바로 뒤, 지갑 서명 검사 뒤에만 한다, #117)
    const signingKey = await openPhoenixPrivateKey(k, prf, d.binding);
    // 가져간 뒤에만 보낸다: 그 뒤로는 이 주문 예약을 돌려주지 않는다(만료 정리는 남아 있는 요청에만 한다)
    await claim(c);
    const result = await finishOrder({ approval: a, ctx, built, signingKey }, walletSigned, { api: d.api, key: k });
    return { kind: "phoenix-order" as const, result };
  });
}

function planFeeSolPending(requestId: string, p: Extract<PhantomPendingPurpose, { kind: "plan-fee-sol" }>): PlanFeeSolPending {
  return { plan_id: p.plan_id, run_id: p.run_id, request_id: requestId, authority: p.authority, to: p.to, lamports: p.lamports };
}

/** 메시지 SHA-256(base64). 비밀값이 아니다 */
async function messageDigest(m: Uint8Array): Promise<string> {
  return bytesToBase64(new Uint8Array(await crypto.subtle.digest("SHA-256", m as Uint8Array<ArrayBuffer>)));
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export { PhantomError };
