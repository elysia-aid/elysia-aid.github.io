import {
  PHOENIX_TRADER_PDA_INDEX,
  PHOENIX_LAST_VALID_SLOT_WINDOW,
  PHOENIX_MAX_DAILY_NOTIONAL_USDC,
  PHOENIX_MAX_ORDER_NOTIONAL_USDC,
  PhoenixChainContext,
  PhoenixOrderApproval,
  base58Encode,
  base64ToBytes,
  buildPhoenixDelegateMessage,
  buildPhoenixOrderMessage,
  bytesToBase64,
  checkPhoenixLimits,
  checkWalletAdditions,
  emptySignature,
  isSolanaPubkey,
  microToUsdc,
  phoenixFeePayerMode,
  phoenixReadProbe,
  phoenixTraderAccount,
  serializeTransaction,
  signSolanaMessage,
  utcDay,
  verifySignedTransaction,
  phoenixHandoffChallenge,
  type AuthenticationResponseBody,
  type PhoenixHandoffOptionsResponse,
  type PhoenixHandoffView,
  type PhoenixMainnetTable,
  type PhoenixReadProbe,
  type PhoenixSendResponse,
} from "@elysia-aid/shared";
import { b64u, randomBytes } from "../b64.js";
import { ed25519Supported } from "../pacifica/agent-key.js";
import { signMainWalletTransaction, walletTransactionRequest, type MainWallet } from "../solana/wallet-standard.js";
import type { WalletSigned } from "../solana/main-wallet.js";
import type { PhoenixLedgerEntry, StoredPhoenixDelegateKey } from "../store.js";
import type { PhoenixApi, PhoenixHandoffApi } from "./api.js";
import { openPhoenixPrivateKey, sealPhoenixPrivateKey, type PhoenixKeyBinding } from "./sealed-key.js";

/**
 * Phoenix 메인넷 소액 수동 주문 — 금고 쪽 흐름(#100, docs/arb-solana-phoenix-delegate.md P6, 사용자 결정 2026-12-07).
 *
 * 금고가 서명하는 것은 두 가지뿐이다(사용자 결정 3번):
 * - 위임 키로: shared buildPhoenixOrderMessage가 만든 Phoenix IOC 주문(지정가 한도 필수) 하나짜리 트랜잭션.
 * - 메인 지갑에 요청: 같은 주문 트랜잭션의 수수료 지불자 서명, 그리고 DelegateTrader(위임 설정·해지) 하나짜리 트랜잭션.
 *   지갑(Phantom)이 덧붙이는 Lighthouse 보호 명령은 shared checkWalletAdditions 규칙 안에서만 받는다(#117). 그래서 주문은 지갑이 먼저 서명하고
 *   위임 키는 지갑이 서명한 메시지(M')에 서명한다.
 * 담보 이동·스왑·에스크로·Permission·빌더 수수료 경로는 만들지 않는다.
 *
 * 승인 화면은 금고가 params에서 직접 만든다(규칙 3). 서버가 준 승인 요청은 금고가 가진 값(메인 지갑, 위임 키, 트레이더 계정 번호)과
 * 맞아야 하고, 금고가 따로 센 오늘 사용량으로 소액 상한(주문당 100, 하루 300 USDC)을 다시 확인한다.
 */

const ED25519 = { name: "Ed25519" } as const;

/** Phoenix 트레이더 계정 번호 안내(#123). 화면·오류에 같은 문구를 쓴다 */
export const PHOENIX_ACCOUNT_NOTE = "Phoenix는 지금 지갑당 계정 하나(0번)만 지원합니다. 개인 자산과 나누려면 전용 지갑을 쓰세요.";

/** 트레이더 계정 번호가 0이 아니면 이유(#123: 금고·서버 모두 0번만 받는다) */
export function traderPdaIndexProblem(i: number): string | null {
  return i === PHOENIX_TRADER_PDA_INDEX ? null : `트레이더 계정 번호 ${i}은(는) 쓸 수 없습니다. ${PHOENIX_ACCOUNT_NOTE}`;
}

function assertTraderPdaIndex(i: number): void {
  const p = traderPdaIndexProblem(i);
  if (p) throw new Error(`${p} 위임 키를 지우고 다시 만드세요.`);
}

/**
 * 새 위임 키(Ed25519)를 만들어 바로 금고 패스키 봉투로 봉인한다(sealed-key.ts). 돌려준 값은 저장 전이고 개인키 CryptoKey를 담지 않는다.
 * prf는 방금 생체 인증으로 받은 이 금고 패스키의 PRF 출력이다.
 */
export async function newPhoenixDelegateKey(
  authority: string,
  traderPdaIndex: number,
  prf: BufferSource,
  binding: PhoenixKeyBinding,
  now = new Date(),
  subtle: SubtleCrypto = globalThis.crypto.subtle,
): Promise<StoredPhoenixDelegateKey> {
  if (!isSolanaPubkey(authority)) throw new Error("메인 지갑 주소가 올바르지 않습니다.");
  const pdaProblem = traderPdaIndexProblem(traderPdaIndex);
  if (pdaProblem) throw new Error(pdaProblem);
  if (!(await ed25519Supported(subtle))) throw new Error("이 브라우저는 Ed25519 키를 만들 수 없습니다. 위임 키를 만들지 않습니다.");
  // 봉인(wrapKey)하려면 추출 가능해야 한다. 바이트는 JS에 꺼내지 않고 wrapKey가 WebCrypto 안에서 암호화한다
  const kp = (await subtle.generateKey(ED25519, true, ["sign"])) as CryptoKeyPair;
  const raw = new Uint8Array(await subtle.exportKey("raw", kp.publicKey));
  if (raw.length !== 32) throw new Error("위임 공개키 길이가 올바르지 않습니다.");
  const publicKey = base58Encode(raw);
  if (publicKey === authority) throw new Error("위임 키가 메인 지갑과 같습니다.");
  const pub = { id: b64u(randomBytes(16)), publicKey, authority, trader_pda_index: traderPdaIndex };
  const sealed = await sealPhoenixPrivateKey(kp.privateKey, pub, prf, binding, subtle);
  const stored: StoredPhoenixDelegateKey = { ...pub, sealed, network: "mainnet", created_at: now.toISOString() };
  // 봉인한 것이 실제로 같은 PRF로 풀리고 같은 공개키인지 저장 전에 확인한다
  await openPhoenixPrivateKey(stored, prf, binding, subtle);
  return stored;
}

// ── 위임 설정·해지(메인 지갑 서명) ────────────────────────────────────

export interface DelegatePlan {
  kind: "delegate" | "revoke";
  authority: string;
  traderAccount: string;
  newPositionAuthority: string;
  lines: [string, string][];
}

export function planDelegate(kind: "delegate" | "revoke", key: StoredPhoenixDelegateKey): DelegatePlan {
  const newPositionAuthority = kind === "delegate" ? key.publicKey : key.authority;
  const traderAccount = phoenixTraderAccount(key.authority, key.trader_pda_index);
  return {
    kind,
    authority: key.authority,
    traderAccount,
    newPositionAuthority,
    lines: [
      ["네트워크", "Solana 메인넷(실제 자금)"],
      ["명령", kind === "delegate" ? "Phoenix DelegateTrader — 이 금고의 위임 키에 주문 권한 위임" : "Phoenix DelegateTrader — 위임 해지(지갑 자신으로 되돌림)"],
      ["메인 지갑(서명·수수료)", key.authority],
      ["트레이더 계정", `${traderAccount} (번호 ${key.trader_pda_index}, 크로스)`],
      ["새 위임 키", newPositionAuthority],
    ],
  };
}

/** 위임 설정·해지 트랜잭션을 금고가 만들고 메인 지갑 서명만 받아 서버로 보낸다 */
export async function runDelegate(plan: DelegatePlan, key: StoredPhoenixDelegateKey, wallet: MainWallet, api: PhoenixApi): Promise<PhoenixSendResponse> {
  assertTraderPdaIndex(key.trader_pda_index);
  if (wallet.address !== key.authority) throw new Error("연결한 지갑이 위임 키를 만든 지갑과 다릅니다.");
  const prep = await api.delegatePrepare({ authority: key.authority, trader_pda_index: key.trader_pda_index, new_position_authority: plan.newPositionAuthority });
  const { message, traderAccount } = buildPhoenixDelegateMessage({ authority: key.authority, trader_pda_index: key.trader_pda_index, new_position_authority: plan.newPositionAuthority, recent_blockhash: prep.recent_blockhash });
  if (traderAccount !== plan.traderAccount) throw new Error("트레이더 계정이 화면에 보인 값과 다릅니다.");
  // 지갑이 Lighthouse 명령을 덧붙였으면 그 메시지(M')로 보낸다(규칙 안의 추가만, 서버가 같은 규칙으로 재검증, #117)
  const signed = await signMainWalletTransaction(wallet, message, { allowWalletAdditions: true });
  return api.delegateSubmit(prep.flow_id, bytesToBase64(serializeTransaction([signed.signature], signed.message)));
}

// ── PC에서 위임하기(사용자 결정 2026-12-07: 위임 설정은 PC에서) ──────────
// 위임 키는 폰 금고에서 만들고 폰을 떠나지 않는다(규칙 1). PC는 폰이 정한 위임 설정·해지 하나에 메인 지갑 서명만 붙인다.

/** 서버가 준 패스키 옵션으로 이 계정 패스키 assertion을 받는다(UV 필수, PRF 없음). 화면은 loginAccountPasskey를 넘긴다 */
export type HandoffPasskey = (options: PhoenixHandoffOptionsResponse["options"]) => Promise<AuthenticationResponseBody>;

/**
 * 폰 금고: 위임 내용(지갑·계정 번호·새 위임 키)을 정해 1회용 코드를 받는다(사용자 결정 (가) 2026-12-07).
 * 1) 서버에 위임 내용을 보내 options·nonce를 받는다.
 * 2) 금고가 자기 위임 내용과 nonce로 challenge를 다시 계산해, 서버 challenge와 다르면 패스키를 부르지 않는다
 *    (서버가 다른 위임 내용에 사용자 서명을 받아 가지 못하게).
 * 3) 패스키(생체 인증) assertion을 보내면 서버가 검증한 뒤 코드를 준다.
 */
export async function createDelegateHandoff(
  kind: "delegate" | "revoke",
  key: StoredPhoenixDelegateKey,
  api: PhoenixApi,
  passkey: HandoffPasskey,
): Promise<{ code: string; expires_at: string; plan: DelegatePlan }> {
  assertTraderPdaIndex(key.trader_pda_index);
  const plan = planDelegate(kind, key);
  const content = { authority: key.authority, trader_pda_index: key.trader_pda_index, new_position_authority: plan.newPositionAuthority };
  const o = await api.delegateHandoffOptions(content);
  const expected = await phoenixHandoffChallenge(o.nonce, content);
  if (o.options.challenge !== expected) throw new Error("서버가 준 인증 요청이 이 위임 내용과 맞지 않습니다. 패스키를 요청하지 않습니다.");
  const response = await passkey(o.options);
  const r = await api.delegateHandoff({ flow_id: o.flow_id, response });
  return { ...r, plan };
}

/**
 * PC에서 열 주소(금고와 같은 출처). `#` 뒤 조각은 서버로 가지 않는다(금고 서버 접근 기록에도 남지 않는다).
 * 새 위임 키와 계정 번호를 조각에 함께 넣어, PC가 서버에서 받은 위임 내용과 기계적으로 대조한다(리뷰 2회차: 서버가 위임 키를 바꿔 끼우지 못하게).
 */
export function handoffUrl(base: string, code: string, plan: Pick<DelegatePlan, "newPositionAuthority">, traderPdaIndex: number): string {
  return `${base}#/phoenix-pc/${code}/${plan.newPositionAuthority}/${traderPdaIndex}`;
}

/** 폰이 주소 조각으로 넘긴 기대값(서버를 거치지 않음) */
export interface HandoffExpected {
  new_position_authority: string;
  trader_pda_index: number;
}

/** 주소 조각 `#/phoenix-pc/<코드>/<새 위임 키>/<계정 번호>`를 읽는다. 모양이 다르거나 계정 번호가 0이 아니면(#123) null */
export function parseHandoffHash(hash: string): { code: string; expected: HandoffExpected } | null {
  const m = /^#\/phoenix-pc\/([A-Za-z0-9_-]{43})\/([1-9A-HJ-NP-Za-km-z]{32,44})\/(\d{1,3})$/.exec(hash);
  if (!m || !isSolanaPubkey(m[2]!)) return null;
  const pda = Number(m[3]);
  if (traderPdaIndexProblem(pda)) return null;
  return { code: m[1]!, expected: { new_position_authority: m[2]!, trader_pda_index: pda } };
}

/** PC 화면 표시: 서버가 준 위임 내용을 금고가 다시 계산해 보여 준다(트레이더 계정 주소는 PC가 직접 만든다) */
export function describeHandoff(v: PhoenixHandoffView): [string, string][] {
  const traderAccount = phoenixTraderAccount(v.authority, v.trader_pda_index);
  return [
    ["네트워크", "Solana 메인넷(실제 자금)"],
    ["명령", v.kind === "delegate" ? "Phoenix DelegateTrader — 폰 금고의 위임 키에 주문 권한 위임" : "Phoenix DelegateTrader — 위임 해지(지갑 자신으로 되돌림)"],
    ["메인 지갑(서명·수수료)", v.authority],
    ["트레이더 계정", `${traderAccount} (번호 ${v.trader_pda_index}, 크로스)`],
    ["새 위임 키", v.kind === "delegate" ? `${v.new_position_authority} — 주소의 키와는 일치합니다. 폰 금고 ② 화면의 위임 공개키와 같은지 직접 비교하세요(주소를 누가 만들었는지는 이 화면이 보장하지 못합니다)` : v.new_position_authority],
  ];
}

/** 서버가 준 위임 내용이 폰이 주소 조각으로 넘긴 값과 같은지. 다르면 이유 */
export function handoffMismatch(v: PhoenixHandoffView, expected: HandoffExpected): string | null {
  if (v.new_position_authority !== expected.new_position_authority) return "서버가 준 새 위임 키가 폰 금고가 주소에 넣은 키와 다릅니다. 서명하지 마세요(서버가 키를 바꿔 끼웠을 수 있습니다).";
  if (v.trader_pda_index !== expected.trader_pda_index) return "서버가 준 트레이더 계정 번호가 폰 금고가 주소에 넣은 값과 다릅니다. 서명하지 마세요.";
  return null;
}

/** PC: 폰이 넘긴 기대값과 서버 내용이 같고, 연결한 지갑이 위임 내용의 지갑일 때만 메시지를 스스로 만들어 지갑 서명만 받아 보낸다 */
export async function runHandoff(code: string, v: PhoenixHandoffView, expected: HandoffExpected, wallet: MainWallet, api: PhoenixHandoffApi): Promise<PhoenixSendResponse> {
  const mismatch = handoffMismatch(v, expected);
  if (mismatch) throw new Error(mismatch);
  if (wallet.address !== v.authority) throw new Error("연결한 지갑이 폰 금고에서 정한 메인 지갑과 다릅니다.");
  if ((v.kind === "revoke") !== (v.new_position_authority === v.authority)) throw new Error("위임 내용이 올바르지 않습니다.");
  const prep = await api.prepare(code);
  const { message } = buildPhoenixDelegateMessage({ authority: v.authority, trader_pda_index: v.trader_pda_index, new_position_authority: v.new_position_authority, recent_blockhash: prep.recent_blockhash });
  // 지갑이 서명하고 직접 보낼 수 있으면 그렇게 한다(Phantom은 서명만 받을 때도 Lighthouse 명령을 덧붙여 바이트 대조가 실패한다, 2026-12-07).
  // 이 경로는 메인 지갑 하나만 서명하는 위임 설정·해지에만 쓴다. 결과는 폰 금고 탐침(R1)이 체인에서 확인한다.
  if (wallet.signAndSendTransaction) {
    const sigBytes = await wallet.signAndSendTransaction(walletTransactionRequest(message, wallet.address));
    return api.reported(code, base58Encode(sigBytes));
  }
  const signed = await signMainWalletTransaction(wallet, message, { allowWalletAdditions: true });
  return api.submit(code, bytesToBase64(serializeTransaction([signed.signature], signed.message)));
}

/** 읽기 탐침 R1·R2(서버가 RPC에서 받아 준 트레이더 계정 데이터로 금고가 판단) */
export async function runReadProbe(key: StoredPhoenixDelegateKey, api: PhoenixApi): Promise<PhoenixReadProbe> {
  const r = await api.probe(key.authority, key.trader_pda_index);
  return phoenixReadProbe(r.trader_account ? base64ToBytes(r.trader_account) : null, { authority: key.authority, delegate: key.publicKey, traderPdaIndex: key.trader_pda_index });
}

// ── 주문 승인 ─────────────────────────────────────────────────────────

/** 오늘(UTC) 금고가 서명한 명목가 합(마이크로 USDC) */
export function ledgerUsedToday(ledger: readonly PhoenixLedgerEntry[], now: number): bigint {
  const day = utcDay(now);
  return ledger.filter((e) => e.day === day).reduce((s, e) => s + BigInt(e.notional_micro), 0n);
}

export interface OrderReview {
  approval: PhoenixOrderApproval;
  /** 화면 표시(금고가 params에서 직접 만든 값) */
  lines: [string, string][];
  notionalMicro: bigint;
  /** 서명할 수 없는 이유(있으면 승인 버튼을 막는다) */
  problems: string[];
}

/**
 * 승인 요청 검토: 모양, 이 금고의 키·지갑과 맞는지, 표에 있는 마켓·틱·lot 배수인지, 소액 상한(금고가 센 오늘 사용량).
 * 체인 값(blockhash·슬롯)은 승인 버튼을 누른 뒤 받는다. 여기서는 임시 값으로 계산 가능 여부만 본다.
 */
export function reviewOrder(raw: unknown, key: StoredPhoenixDelegateKey | null, table: PhoenixMainnetTable | null, ledger: readonly PhoenixLedgerEntry[], now: number): OrderReview | null {
  const p = PhoenixOrderApproval.safeParse(raw);
  if (!p.success) return null;
  const a = p.data;
  const problems: string[] = [];
  if (!key) problems.push("이 금고에 Phoenix 위임 키가 없습니다.");
  else {
    if (a.authority !== key.authority) problems.push("요청의 메인 지갑이 이 금고의 위임 키를 만든 지갑과 다릅니다.");
    if (a.delegate !== key.publicKey) problems.push("요청의 위임 키가 이 금고의 위임 키가 아닙니다.");
    if (a.trader_pda_index !== key.trader_pda_index) problems.push("요청의 트레이더 계정 번호가 다릅니다.");
  }
  // 0번 계정만(#123). 키와 요청이 같은 다른 번호여도 거부한다
  const pdaProblem = traderPdaIndexProblem(a.trader_pda_index);
  if (pdaProblem) problems.push(pdaProblem);
  const feeMode = phoenixFeePayerMode(a, table);
  if (!feeMode) problems.push("허용하지 않는 수수료 지불자입니다(메인 지갑·위임 키·표의 대납 키만).");
  if (Date.parse(a.expires_at) <= now) problems.push("승인 요청이 만료됐습니다.");
  /** 상한에 넣는 금액(capMicro: 매수 = 수량×지정가, 매도 = 수량×표의 기준가 상한) */
  let notionalMicro = 0n;
  let displayNotional = 0n;
  try {
    // 계산 가능 여부만 본다(임시 blockhash = 메인 지갑 주소, 슬롯 0)
    const amounts = buildPhoenixOrderMessage(a, { recent_blockhash: a.authority, slot: "0" }, table).amounts;
    notionalMicro = amounts.capMicro;
    displayNotional = amounts.notionalMicro;
  } catch (e) {
    problems.push(e instanceof Error ? e.message : String(e));
  }
  if (notionalMicro > 0n) {
    const lim = checkPhoenixLimits(notionalMicro, ledgerUsedToday(ledger, now));
    if (lim) problems.push(`금고 소액 상한: ${lim.detail}`);
  }
  const side = a.params.side === "buy" ? "매수(롱)" : "매도(숏)";
  const lines: [string, string][] = [
    ["모드", "실제 모드 · Solana 메인넷 · 실제 자금"],
    ["거래소", "Phoenix 무기한 선물(크로스 계정)"],
    ["마켓", `${a.params.market}-PERP`],
    ["방향", `${side}${a.params.reduce_only ? " · 포지션 축소 전용" : ""}`],
    ["수량", `${a.params.size} ${a.params.market}`],
    ["지정가 한도", `${a.params.limit_price} USDC (${a.params.side === "buy" ? "이 값 이하에서만" : "이 값 이상에서만"} 체결)`],
    ["주문 방식", "IOC(즉시 체결되지 않은 수량은 취소, 호가에 남지 않음)"],
    ["명목가(수량×지정가)", displayNotional > 0n ? `${microToUsdc(displayNotional)} USDC` : "계산 불가"],
    [
      "상한에 넣는 금액",
      notionalMicro > 0n
        ? a.params.side === "sell"
          ? `${microToUsdc(notionalMicro)} USDC — 매도는 지정가가 최저가라 실제 체결 금액이 더 클 수 있어, 수량 × 표의 기준가 상한으로 셉니다`
          : `${microToUsdc(notionalMicro)} USDC`
        : "계산 불가",
    ],
    ["상한", `주문당 ${PHOENIX_MAX_ORDER_NOTIONAL_USDC} · 하루 ${PHOENIX_MAX_DAILY_NOTIONAL_USDC} USDC (오늘 이 금고가 서명: ${microToUsdc(ledgerUsedToday(ledger, now))} USDC)`],
    [
      "서명·수수료",
      feeMode === "main_wallet"
        ? "이 금고의 위임 키 + 메인 지갑(수수료 지불자, 지갑 연결 필요)"
        : feeMode === "delegate"
          ? "이 금고의 위임 키만(수수료도 위임 키의 SOL에서 냄, 지갑 서명 없음)"
          : feeMode === "sponsor"
            ? `이 금고의 위임 키 + 대납 수수료 지불자(${a.fee_payer}, 서버가 서명)`
            : "허용하지 않는 수수료 지불자",
    ],
    ["유효 시간", `받은 슬롯 + ${PHOENIX_LAST_VALID_SLOT_WINDOW} 슬롯(약 1분)`],
  ];
  if (a.intent_text) lines.push(["요청 원문(AI가 전달)", a.intent_text]);
  return { approval: a, lines, notionalMicro, problems };
}

export interface ApproveDeps {
  api: PhoenixApi;
  /** 메인 지갑. 수수료 방식이 메인 지갑(가)일 때만 필요(폰 금고에서는 보통 없다) */
  wallet: MainWallet | null;
  key: StoredPhoenixDelegateKey;
  table: PhoenixMainnetTable | null;
  ledger: () => Promise<PhoenixLedgerEntry[]>;
  addLedger: (e: PhoenixLedgerEntry, today: string) => Promise<void>;
  /** 생체 인증으로 이 금고 패스키의 PRF 출력을 받는다(위임 키 봉투를 푼다). 실패하면 예외 */
  unlock: () => Promise<BufferSource>;
  /** 위임 키를 봉인한 금고 레코드 헤더 */
  binding: PhoenixKeyBinding;
  now: () => number;
}

export interface ApproveResult {
  send: PhoenixSendResponse;
  slot: string;
  lastValidSlot: string;
}

/** 이 금고(탭)에서 Phoenix 승인은 한 번에 하나만 처리한다(하루 상한 확인과 기록 사이에 다른 승인이 끼지 않게) */
let approving = false;

/** 승인 하나를 잠근 채 처리한다(딥링크 경로도 같은 잠금을 쓴다) */
export async function withApprovalLock<T>(fn: () => Promise<T>): Promise<T> {
  if (approving) throw new Error("다른 Phoenix 주문 승인을 처리하고 있습니다. 끝난 뒤 다시 누르세요.");
  approving = true;
  try {
    return await fn();
  } finally {
    approving = false;
  }
}

/**
 * 주문 승인: 생체 인증(PRF)으로 위임 키 봉투 풀기 → 상한 재확인과 금고 사용량 예약 → 체인 값 받기 → R1 확인 → 금고가 트랜잭션(M)을 만듦
 * → (메인 지갑(가)이면) 메인 지갑 서명(M 그대로이거나 Lighthouse만 덧붙인 M'인지 확인, #117) → 위임 키가 지갑이 서명한 메시지에 서명
 * → 스스로 재검증 → 서버 전송. 어느 단계든 실패하면 보내지 않는다.
 * 사용량은 서명 전에 예약하고 실패해도 되돌리지 않는다(막는 쪽). 서버가 승인 요청을 여러 건 보내도 하루 상한을 넘지 않는다.
 */
export async function approveOrder(raw: unknown, d: ApproveDeps): Promise<ApproveResult> {
  return withApprovalLock(() => approveOrderLocked(raw, d));
}

/** 생체 인증 전에 하는 검토(문제가 있으면 인증을 묻지 않는다) */
export async function precheckOrder(raw: unknown, d: Pick<ApproveDeps, "key" | "table" | "ledger" | "now">): Promise<void> {
  const before = reviewOrder(raw, d.key, d.table, await d.ledger(), d.now());
  if (!before) throw new Error("승인 요청 모양이 올바르지 않습니다.");
  if (before.problems.length) throw new Error(before.problems.join(" "));
}

/**
 * 준비 단계 결과: 금고가 만든 주문 메시지(M)와 방금 생체 인증으로 푼 위임 키. 아직 아무도 서명하지 않았다.
 * 서명 순서(#117): 메인 지갑이 먼저(지갑이 Lighthouse 명령을 덧붙여 M'가 될 수 있다) → 금고가 M'를 checkWalletAdditions로 검사 → 위임 키가 M'에 서명.
 */
export interface PreparedOrder {
  approval: PhoenixOrderApproval;
  ctx: PhoenixChainContext;
  built: ReturnType<typeof buildPhoenixOrderMessage>;
  /** 생체 인증(PRF) 뒤에 푼 추출 불가 위임 키. 이 승인 한 번에만 쓴다 */
  signingKey: CryptoKey;
}

/**
 * 준비 단계(approveOrder): 검토 → 위임 키 봉투 풀기(prf) → reserveOrder(재검토·사용량 예약 → 체인 값 → R1 → 트랜잭션 만들기).
 * 위임 키 서명은 하지 않는다(메인 지갑 서명 뒤 finishOrder에서). prf는 호출자가 방금 생체 인증으로 받은 값이다.
 * Phantom 딥링크 경로는 이 함수를 쓰지 않는다(#123: 시작 때 위임 키를 풀지 않고 reserveOrder만, 마무리에서 생체 인증 1회로 푼다).
 */
export async function prepareOrder(raw: unknown, d: Omit<ApproveDeps, "wallet" | "unlock">, prf: BufferSource): Promise<PreparedOrder> {
  await precheckOrder(raw, d);
  // 봉투에서 위임 키를 추출 불가로 푼다(풀리지 않으면 아무것도 예약·요청하지 않는다). 키는 이 승인 한 번에만 쓴다
  const signingKey = await openPhoenixPrivateKey(d.key, prf, d.binding);
  return { ...(await reserveOrder(raw, d)), signingKey };
}

/**
 * 예약 단계(위임 키 없이): 재검토·사용량 예약 → 체인 값 → R1 → 금고가 트랜잭션(M) 만들기. 아무도 서명하지 않는다.
 * M에는 위임 키 공개키만 든다. 사용량은 서명 전에 예약하고 실패해도 되돌리지 않는다(막는 쪽).
 */
export async function reserveOrder(raw: unknown, d: Omit<ApproveDeps, "wallet" | "unlock">): Promise<Omit<PreparedOrder, "signingKey">> {
  // 인증하는 동안 다른 탭에서 주문이 서명됐을 수 있으니 기록을 다시 읽어 확인한 뒤 바로 예약한다
  const ledger = await d.ledger();
  const review = reviewOrder(raw, d.key, d.table, ledger, d.now());
  if (!review || review.problems.length) throw new Error(review?.problems.join(" ") ?? "승인 요청 모양이 올바르지 않습니다.");
  if (ledger.some((e) => e.approval_id === review.approval.approval_id)) throw new Error("이 승인 요청에는 이미 서명을 시도했습니다. 새 요청을 받으세요.");
  const a = review.approval;
  const today = utcDay(d.now());
  await d.addLedger({ approval_id: a.approval_id, day: today, notional_micro: review.notionalMicro.toString() }, today);
  const ctxRes = await d.api.context(a.approval_id);
  const ctx = PhoenixChainContext.parse({ recent_blockhash: ctxRes.recent_blockhash, slot: ctxRes.slot });
  const probe = phoenixReadProbe(ctxRes.trader_account ? base64ToBytes(ctxRes.trader_account) : null, { authority: d.key.authority, delegate: d.key.publicKey, traderPdaIndex: d.key.trader_pda_index });
  if (!probe.r1.ok) throw new Error(`위임 확인(R1) 실패: ${probe.r1.detail} 주문에 서명하지 않습니다.`);
  const built = buildPhoenixOrderMessage(a, ctx, d.table);
  if (built.amounts.capMicro !== review.notionalMicro) throw new Error("상한 금액이 화면 값과 다릅니다.");
  if (built.feePayerMode !== phoenixFeePayerMode(a, d.table)) throw new Error("수수료 방식이 검토한 값과 다릅니다.");
  return { approval: a, ctx, built };
}

/**
 * 마무리 단계: (메인 지갑(가)이면) 지갑이 서명한 메시지 M'를 다시 검사 → 위임 키가 M'에 서명 → 서명자별 칸 채우기 → 스스로 재검증 → 서버 전송.
 * 위임 키 = 금고, 메인 지갑(가) = wallet(walletTransactionSignature로 검증한 M'와 서명), 대납 키(다) = 비워 둠(서버가 재검증 뒤 채운다).
 * 위임 키(나)·대납(다)은 지갑 서명이 없으므로 M 그대로 서명한다.
 */
export async function finishOrder(p: PreparedOrder, wallet: WalletSigned | null, d: Pick<ApproveDeps, "api" | "key">): Promise<ApproveResult> {
  const { approval: a, built, ctx } = p;
  const walletPays = built.feePayerMode === "main_wallet";
  if (walletPays !== !!wallet) throw new Error(walletPays ? "메인 지갑 서명이 없습니다. 보내지 않습니다." : "이 주문에는 메인 지갑 서명을 쓰지 않습니다.");
  let message = built.message;
  if (wallet) {
    // 위임 키로 서명하기 직전에 같은 규칙으로 한 번 더 본다(지갑이 덧붙인 Lighthouse 명령만 허용)
    const c = checkWalletAdditions(built.message, wallet.message);
    if (!c.ok) throw new Error(`지갑이 트랜잭션 내용을 바꿔 서명했습니다(${c.problems.join(", ")}). 위임 키로 서명하지 않습니다.`);
    message = wallet.message;
  }
  const delegateSig = await signSolanaMessage(p.signingKey, message);
  const sigs: (Uint8Array | null)[] = [];
  for (const s of built.signers) {
    if (s === d.key.publicKey) sigs.push(delegateSig);
    else if (walletPays && s === d.key.authority && wallet) sigs.push(wallet.signature);
    else if (built.feePayerMode === "sponsor" && s === a.fee_payer) sigs.push(emptySignature());
    else sigs.push(null);
  }
  if (sigs.some((s) => s === null)) throw new Error("서명자 목록이 예상과 다릅니다.");
  const tx = bytesToBase64(serializeTransaction(sigs as Uint8Array[], message));
  const self = await verifySignedTransaction(tx, built, built.feePayerMode === "sponsor" ? [a.fee_payer] : [], { allowWalletAdditions: walletPays });
  if (!self.ok) throw new Error(`금고 자체 검증 실패(${self.reason}${self.detail ? `: ${self.detail}` : ""}). 보내지 않습니다.`);
  const send = await d.api.submit(a.approval_id, tx);
  return { send, slot: ctx.slot, lastValidSlot: built.lastValidSlot };
}

async function approveOrderLocked(raw: unknown, d: ApproveDeps): Promise<ApproveResult> {
  const parsed = PhoenixOrderApproval.safeParse(raw);
  const mode = parsed.success ? phoenixFeePayerMode(parsed.data, d.table) : null;
  // 메인 지갑이 수수료를 내는 방식(가)만 지갑이 필요하다. (나)·(다)는 지갑 없이(폰 금고만으로) 서명한다
  if (mode === "main_wallet") {
    if (!d.wallet) throw new Error("이 주문은 메인 지갑이 수수료를 내므로 지갑 연결이 필요합니다(지갑 확장이 있는 브라우저 또는 Phantom 앱).");
    if (d.wallet.address !== d.key.authority) throw new Error("연결한 지갑이 위임 키를 만든 지갑과 다릅니다.");
  }
  // 검토 → 생체 인증(PRF). 검토에서 막히거나 인증이 취소되면 아무것도 부르지 않는다
  await precheckOrder(raw, d);
  const p = await prepareOrder(raw, d, await d.unlock());
  if (p.built.feePayerMode !== mode) throw new Error("수수료 방식이 검토한 값과 다릅니다.");
  // 메인 지갑이 먼저 서명한다(#117). 위임 키는 finishOrder에서 지갑이 서명한 메시지를 검사한 뒤 서명한다
  const walletSigned = p.built.feePayerMode === "main_wallet" && d.wallet ? await signMainWalletTransaction(d.wallet, p.built.message, { allowWalletAdditions: true }) : null;
  return finishOrder(p, walletSigned, d);
}
