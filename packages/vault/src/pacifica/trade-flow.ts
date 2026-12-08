import {
  PACIFICA_BUILDER_CODE,
  PACIFICA_MAX_DAILY_NOTIONAL_USDC,
  PACIFICA_MAX_ORDER_NOTIONAL_USDC,
  PacificaApproval,
  agentManageMessage,
  base58Encode,
  buildAgentBoundCheckRequest,
  buildPacificaTradeMessage,
  checkPacificaLimits,
  isPacificaPubkey,
  microToUsdc,
  signPacificaMessage,
  signPacificaTrade,
  utcDay,
  verifyPacificaTradeSubmission,
  type PacificaAgentResponse,
  type PacificaMainnetTable,
  type PacificaSendResponse,
  type PhoenixLimitFailure,
} from "@elysia-aid/shared";
import { b64u, randomBytes } from "../b64.js";
import { t } from "../i18n/index.js";
import { checkCleanup, cleanupLines, localCleanupRecords, type CleanupRecords } from "../arb-pair/cleanup-record.js";
import type { PhoenixKeyBinding } from "../phoenix/sealed-key.js";
import { signMainWalletMessage, type MainWallet } from "../solana/main-wallet.js";
import type { PhoenixLedgerEntry, StoredPacificaMainnetKey } from "../store.js";
import { ed25519Supported } from "./agent-key.js";
import type { PacificaApi } from "./api.js";
import { openPacificaPrivateKey, sealPacificaPrivateKey } from "./sealed-agent-key.js";

/**
 * Pacifica 메인넷 소액 수동 거래 — 금고 쪽 흐름(#152). Phoenix 수동 주문(phoenix/flow.ts)과 같은 원칙이다.
 *
 * 금고가 서명하는 것은 셋뿐이다.
 * - agent 키로: shared buildPacificaTradeMessage가 승인 params로 만든 IOC 지정가 주문, 또는 이 금고가 서명한 주문의 취소.
 * - agent 키로: 등록 확인(없는 주문 취소 하나, buildAgentBoundCheckRequest). 출금·이체를 시도하는 탐침은 만들지 않는다(규칙 1: 테스트넷만).
 * - 메인 지갑에 요청: agent 키 등록(bind_agent_wallet)·해지(revoke_agent_wallet) 메시지(agentManageMessage).
 * 출금·이체·하위 계정 이동·빌더 코드 승인·레버리지 변경 메시지는 만들지 않는다.
 *
 * 승인 화면은 금고가 params에서 직접 만든다(규칙 3). 서버가 준 승인 요청은 이 금고의 메인 계정·agent 키와 맞아야 하고,
 * 금고가 따로 센 오늘 사용량으로 소액 상한(주문당 100, 하루 300 USDC)을 다시 확인한다.
 */

const ED25519 = { name: "Ed25519" } as const;

/** 새 agent 키(Ed25519)를 만들어 바로 금고 패스키 봉투로 봉인한다. 돌려준 값은 저장 전이고 개인키 CryptoKey를 담지 않는다 */
export async function newPacificaMainnetKey(
  account: string,
  prf: BufferSource,
  binding: PhoenixKeyBinding,
  now = new Date(),
  subtle: SubtleCrypto = globalThis.crypto.subtle,
): Promise<StoredPacificaMainnetKey> {
  if (!isPacificaPubkey(account)) throw new Error(t("pact.flow.badAccount"));
  if (!(await ed25519Supported(subtle))) throw new Error(t("pact.flow.noEd25519"));
  // 봉인(wrapKey)하려면 추출 가능해야 한다. 바이트는 JS에 꺼내지 않고 wrapKey가 WebCrypto 안에서 암호화한다
  const kp = (await subtle.generateKey(ED25519, true, ["sign"])) as CryptoKeyPair;
  const raw = new Uint8Array(await subtle.exportKey("raw", kp.publicKey));
  if (raw.length !== 32) throw new Error(t("pact.flow.pubLen"));
  const publicKey = base58Encode(raw);
  if (publicKey === account) throw new Error(t("pact.flow.sameAsMain"));
  const pub = { id: b64u(randomBytes(16)), publicKey, account };
  const sealed = await sealPacificaPrivateKey(kp.privateKey, pub, prf, binding, subtle);
  const stored: StoredPacificaMainnetKey = { ...pub, sealed, network: "mainnet", created_at: now.toISOString() };
  // 봉인한 것이 같은 PRF로 풀리고 같은 공개키인지 저장 전에 확인한다
  await openPacificaPrivateKey(stored, prf, binding, subtle);
  return stored;
}

// ── agent 키 등록·해지(메인 지갑 서명) ────────────────────────────────

/** 등록·해지 화면 표시(서명하는 값이 아니다) */
export function planAgentManage(kind: "bind" | "revoke", key: StoredPacificaMainnetKey): [string, string][] {
  return [
    [t("pact.plan.network"), t("pact.plan.networkValue")],
    [t("pact.plan.command"), kind === "bind" ? t("pact.plan.cmdBind") : t("pact.plan.cmdRevoke")],
    [t("pact.plan.mainWallet"), key.account],
    [t("pact.plan.agentKey"), key.publicKey],
  ];
}

/**
 * 금고가 등록·해지 메시지를 만들고 메인 지갑 서명만 받아 서버로 보낸다(서버가 다시 만들어 검증한 뒤 전달).
 * 거래소 계정 권한을 바꾸는 일이라, 지갑에 묻기 전에 생체 인증으로 이 금고의 agent 키 봉투를 풀어 본다(리뷰 2회차: 패스키 확인 없이 진행하지 않는다).
 * 푼 키로는 아무것도 서명하지 않는다.
 */
export async function runAgentManage(
  kind: "bind" | "revoke",
  key: StoredPacificaMainnetKey,
  wallet: MainWallet,
  api: PacificaApi,
  nowMs: number,
  auth: { unlock: () => Promise<BufferSource>; binding: PhoenixKeyBinding },
): Promise<PacificaAgentResponse> {
  if (wallet.address !== key.account) throw new Error(t("pact.flow.walletMismatch"));
  await openPacificaPrivateKey(key, await auth.unlock(), auth.binding);
  const m = agentManageMessage(kind, { account: key.account, agentWallet: key.publicKey, nowMs });
  const signature = await signMainWalletMessage(wallet, m.message);
  return api.agent({ kind, account: key.account, agent_wallet: key.publicKey, timestamp: nowMs, signature });
}

/** 등록 확인: 생체 인증으로 agent 키를 풀어 없는 주문 취소 하나에 서명해 보낸다. 서버가 결과를 기록한다(자동 실행 판정은 늘 막힘) */
export async function runBoundCheck(key: StoredPacificaMainnetKey, prf: BufferSource, binding: PhoenixKeyBinding, api: PacificaApi, nowMs: number): Promise<PacificaAgentResponse> {
  const privateKey = await openPacificaPrivateKey(key, prf, binding);
  const req = await buildAgentBoundCheckRequest({ account: key.account, agentWallet: key.publicKey, sign: (msg) => signPacificaMessage({ privateKey }, msg), nowMs });
  return api.agentCheck(req.body);
}

// ── 주문·취소 승인 ─────────────────────────────────────────────────────

/** 오늘(UTC) 금고가 서명한 명목가 합(마이크로 USDC) */
export function pacificaLedgerUsedToday(ledger: readonly PhoenixLedgerEntry[], now: number): bigint {
  const day = utcDay(now);
  return ledger.filter((e) => e.day === day).reduce((s, e) => s + BigInt(e.notional_micro), 0n);
}

export function pacificaLimitText(l: PhoenixLimitFailure): string {
  return l.reason === "order_cap"
    ? t("pact.limit.orderCap", { limit: l.limit_usdc, amount: l.notional_usdc })
    : t("pact.limit.dailyCap", { limit: l.limit_usdc, used: l.used_usdc ?? "0", amount: l.notional_usdc });
}

export interface PacificaReview {
  approval: PacificaApproval;
  /** 화면 표시(금고가 params에서 직접 만든 값) */
  lines: [string, string][];
  /** 상한에 넣는 금액(취소는 0) */
  capMicro: bigint;
  /** 서명할 수 없는 이유(있으면 승인 버튼을 막는다) */
  problems: string[];
}

/**
 * 승인 요청 검토: 모양, 이 금고의 메인 계정·agent 키와 맞는지, 만료, 표에 있는 마켓·단위 배수인지, 소액 상한(금고가 센 오늘 사용량).
 * 취소는 대상 주문이 이 금고가 서명한 주문(기록에 있음)일 때만 받는다.
 */
export function reviewPacifica(
  raw: unknown,
  key: StoredPacificaMainnetKey | null,
  table: PacificaMainnetTable | null,
  ledger: readonly PhoenixLedgerEntry[],
  now: number,
  /** 아비트리지 정리에서 사람이 이 기기에 넣은 수량 기록(이슈 #170). 기본은 이 기기의 저장소 */
  cleanupRecords: CleanupRecords = localCleanupRecords(),
): PacificaReview | null {
  const p = PacificaApproval.safeParse(raw);
  if (!p.success) return null;
  const a = p.data;
  const problems: string[] = [];
  if (!key) problems.push(t("pact.review.noKey"));
  else {
    if (a.account !== key.account) problems.push(t("pact.review.account"));
    if (a.agent_wallet !== key.publicKey) problems.push(t("pact.review.agent"));
  }
  if (Date.parse(a.expires_at) <= now) problems.push(t("pact.review.expired"));
  let capMicro = 0n;
  let notionalMicro = 0n;
  try {
    // 계산 가능 여부만 본다(서명 시각은 승인 때 다시 정한다)
    const amounts = buildPacificaTradeMessage(a, now, table).amounts;
    capMicro = amounts?.capMicro ?? 0n;
    notionalMicro = amounts?.notionalMicro ?? 0n;
  } catch (e) {
    // shared buildPacificaTradeMessage가 만든 문구(표 없음·단위 등). 번역하지 않는다
    problems.push(e instanceof Error ? e.message : String(e));
  }
  if (a.kind === "order" && capMicro > 0n) {
    const lim = checkPacificaLimits(capMicro, pacificaLedgerUsedToday(ledger, now));
    if (lim) problems.push(t("pact.review.limit", { detail: pacificaLimitText(lim) }));
  }
  // 아비트리지 남은 다리 정리: 주문 수량이 사람이 이 기기에 넣은 수량과 같고, 서버의 정리 정보와도 맞고, reduce-only이고,
  // 다리 수량 이하일 때만 서명한다(이슈 #170). 이 기기에서 요청하지 않은 정리 정보는 막고, 취소에 정리 정보·기록이 붙어 있어도 막는다
  {
    const why =
      a.kind === "order"
        ? checkCleanup(a.approval_id, a.arb_cleanup, { size: a.params.amount, reduce_only: a.params.reduce_only }, cleanupRecords)
        : a.arb_cleanup || cleanupRecords.get(a.approval_id)
          ? "not_reduce_only"
          : null;
    if (why) problems.push(t("arbp.cleanupLine.mismatch", { reason: t(`arbp.cleanupLine.why.${why}` as const) }));
  }
  if (a.kind === "cancel" && !ledger.some((e) => e.approval_id === a.params.target_approval_id && e.notional_micro !== "0")) problems.push(t("pact.review.notOurOrder"));
  const lines: [string, string][] = [
    // 늘 실제 모드로 보여 준다(리뷰 3회차: 서버가 준 mode로 표시를 낮추지 않는다. Pacifica 서명은 테스트넷·메인넷을 구분하지 않는다. Phoenix와 같다)
    [t("pact.review.mode"), t("pact.review.modeValue")],
    [t("pact.review.exchange"), t("pact.review.exchangeValue")],
    [t("pact.review.action"), a.kind === "order" ? t("pact.review.actionOrder") : t("pact.review.actionCancel")],
    [t("pact.review.market"), `${a.params.symbol}-PERP`],
  ];
  if (a.kind === "order") {
    const side = a.params.side === "buy" ? t("pact.review.buy") : t("pact.review.sell");
    lines.push(
      [t("pact.review.side"), `${side}${a.params.reduce_only ? t("pact.review.reduceOnly") : ""}`],
      [t("pact.review.amount"), `${a.params.amount} ${a.params.symbol}`],
      ...cleanupLines(a.approval_id, a.arb_cleanup, a.params.symbol, cleanupRecords),
      [t("pact.review.limitPrice"), a.params.side === "buy" ? t("pact.review.limitBuy", { price: a.params.price }) : t("pact.review.limitSell", { price: a.params.price })],
      [t("pact.review.orderType"), t("pact.review.orderTypeValue")],
      [t("pact.review.notional"), notionalMicro > 0n ? `${microToUsdc(notionalMicro)} USDC` : t("pact.review.na")],
      [t("pact.review.cap"), capMicro > 0n ? (a.params.side === "sell" ? t("pact.review.capSell", { amount: microToUsdc(capMicro) }) : `${microToUsdc(capMicro)} USDC`) : t("pact.review.na")],
      [t("pact.review.limits"), t("pact.review.limitsValue", { perOrder: PACIFICA_MAX_ORDER_NOTIONAL_USDC, perDay: PACIFICA_MAX_DAILY_NOTIONAL_USDC, used: microToUsdc(pacificaLedgerUsedToday(ledger, now)) })],
      [t("pact.review.brokerTag"), PACIFICA_BUILDER_CODE ? PACIFICA_BUILDER_CODE : t("pact.review.brokerTagNone")],
    );
  } else {
    lines.push([t("pact.review.target"), a.params.target_approval_id]);
  }
  lines.push([t("pact.review.signer"), t("pact.review.signerValue", { agent: a.agent_wallet })]);
  // intent_text는 AI가 서버를 거쳐 전달한 원문이다(번역하지 않는다)
  if (a.intent_text) lines.push([t("pact.review.intent"), a.intent_text]);
  return { approval: a, lines, capMicro, problems };
}

export interface PacificaApproveDeps {
  api: PacificaApi;
  key: StoredPacificaMainnetKey;
  table: PacificaMainnetTable | null;
  ledger: () => Promise<PhoenixLedgerEntry[]>;
  addLedger: (e: PhoenixLedgerEntry, today: string) => Promise<void>;
  /** 생체 인증으로 이 금고 패스키의 PRF 출력을 받는다(agent 키 봉투를 푼다). 실패하면 예외 */
  unlock: () => Promise<BufferSource>;
  binding: PhoenixKeyBinding;
  now: () => number;
}

/** 이 금고(탭)에서 Pacifica 승인은 한 번에 하나만 처리한다(하루 상한 확인과 기록 사이에 다른 승인이 끼지 않게) */
let approving = false;

/** Pacifica 승인 잠금. 아비트리지 쌍 승인(#153)도 Pacifica 사용량을 예약하므로 같은 잠금을 쓴다 */
export async function withPacificaApprovalLock<T>(fn: () => Promise<T>): Promise<T> {
  if (approving) throw new Error(t("pact.flow.busy"));
  approving = true;
  try {
    return await fn();
  } finally {
    approving = false;
  }
}

/**
 * 주문·취소 승인: 검토 → 생체 인증(PRF)으로 agent 키 풀기 → 기록을 다시 읽어 재검토·같은 승인 재서명 막기·사용량 예약
 * → 금고가 메시지를 만들어 서명 → 스스로 재검증(서버와 같은 함수) → 서버 전송. 어느 단계든 실패하면 보내지 않는다.
 * 사용량은 서명 전에 예약하고 실패해도 되돌리지 않는다(막는 쪽).
 */
export async function approvePacifica(raw: unknown, d: PacificaApproveDeps): Promise<PacificaSendResponse> {
  return withPacificaApprovalLock(async () => {
    const first = await d.ledger();
    const before = reviewPacifica(raw, d.key, d.table, first, d.now());
    if (!before) throw new Error(t("pact.flow.malformed"));
    if (before.problems.length) throw new Error(before.problems.join(" "));
    // 이미 서명을 시도한 승인이면 생체 인증을 묻지 않고 거부한다(인증 뒤에도 한 번 더 본다)
    if (first.some((e) => e.approval_id === before.approval.approval_id)) throw new Error(t("pact.flow.alreadyTried"));
    const privateKey = await openPacificaPrivateKey(d.key, await d.unlock(), d.binding);
    // 인증하는 동안 다른 탭에서 서명했을 수 있으니 기록을 다시 읽어 확인한 뒤 바로 예약한다
    const ledger = await d.ledger();
    const review = reviewPacifica(raw, d.key, d.table, ledger, d.now());
    if (!review || review.problems.length) throw new Error(review?.problems.join(" ") ?? t("pact.flow.malformed"));
    const a = review.approval;
    if (ledger.some((e) => e.approval_id === a.approval_id)) throw new Error(t("pact.flow.alreadyTried"));
    const ts = d.now();
    const today = utcDay(ts);
    await d.addLedger({ approval_id: a.approval_id, day: today, notional_micro: review.capMicro.toString() }, today);
    const signed = await signPacificaTrade(a, ts, d.table, (msg) => signPacificaMessage({ privateKey }, msg));
    if ((signed.built.amounts?.capMicro ?? 0n) !== review.capMicro) throw new Error(t("pact.flow.capMismatch"));
    const self = await verifyPacificaTradeSubmission(signed.body, a, d.table, d.now());
    if (!self.ok) throw new Error(t("pact.flow.selfCheck", { reason: `${self.reason}${self.detail ? `: ${self.detail}` : ""}` }));
    return await d.api.submit(a.approval_id, signed.body);
  });
}
