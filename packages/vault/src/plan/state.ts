import { z } from "zod";
import { ArbMandate, ARB_PLAN_END_CHOICES, CexTradeKey, Sealed, type ArbExitGrant, type ArbRunRegistry } from "@elysia-aid/shared";
import { EnclavePublicJwk } from "@elysia-aid/shared/enclave";
import { b64u, randomBytes, unb64u } from "../b64.js";
import { RunLedger, readLedger } from "../enclave/index.js";
import { isReceiptLegShape, type VerifiedReceipt } from "./receipt.js";

/**
 * 자동 아비트리지 실행의 금고 기록(이슈 #131).
 *
 * 공개 칸(화면 G5·G6을 생체 인증 없이 그리는 데 쓴다): 계획·실행 ID, 지금 위임장(범위는 비밀이 아니다), 봉인한 enclave 부팅과
 * 그 부팅의 서명 공개키(증명 관문을 통과한 SealTarget에서만), 검증한 최신 영수증, 탈출 허용 기록, 철회·종료 상태.
 * 비밀 칸(secrets): 거래 전용 키 둘(금고가 만든 hex 또는 사용자가 넣은 CEX 키), 실행 기록(철회 비밀 포함), 수수료 SOL 반환 비밀.
 * 패스키 PRF에서 만든 키로 AES-GCM 암호화해서만 저장한다. CEX 키는 재봉인 때 다시 쓴다(새로 받지 않고 탐침만 다시 한다).
 * 비밀은 화면·서버·로그로 내보내지 않는다.
 */

export const PLAN_SECRETS_HKDF_INFO = "elysia-aid/vault/arb-plan/v1";

/** 다리 거래 전용 키: 금고가 만든 32바이트 hex(DEX·가상 거래소) 또는 사용자가 넣은 CEX 키(Bybit·MEXC) */
const StoredTradeKey = z.union([z.string().regex(/^[0-9a-f]{64}$/), CexTradeKey]);

export const PlanSecrets = z.strictObject({
  trade_keys: z.tuple([StoredTradeKey, StoredTradeKey]),
  ledger: RunLedger,
  fee_return_secret: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
});
export type PlanSecrets = z.infer<typeof PlanSecrets>;

const Leg = z.custom<VerifiedReceipt["legs"][number]>(isReceiptLegShape);
const Receipt = z.strictObject({
  run_id: z.string(),
  serial: z.number().int(),
  boot_id: z.string(),
  seq: z.number().int(),
  issued_at_s: z.number().int(),
  legs: z.tuple([Leg, Leg]),
});

export const PlanState = z.strictObject({
  v: z.literal(1),
  plan_id: z.string().max(80),
  run_id: z.string().max(80),
  mandate: ArbMandate,
  /** 봉인한 enclave 부팅과 그 부팅의 서명 공개키(증명에 묶인 키). 재부팅하면 재봉인 전까지 이 값이 지금 부팅과 다르다 */
  boot_id: z.string().regex(/^[0-9a-f]{32}$/),
  sign_public_key: EnclavePublicJwk,
  /** 검증한 최신 사용량 영수증(같은 실행) */
  receipt: Receipt.nullable(),
  /** 이 실행에서 승인한 탈출 전용 위임장의 다리별 탈출 허용(금고 자기 기록) */
  grants: z.array(z.strictObject({ serial: z.number().int(), venue: z.string(), market: z.string(), side: z.enum(["long", "short"]), qty: z.string() })).max(64),
  /**
   * unsent: 봉인했지만 금고 밖(BAS)으로 아직 넘기지 않았다(금고 자기 기록이라 열렸을 수 없다. 이 상태로 앱이 끝나도 새 승인을 막지 않는다)
   * opening: 봉인을 BAS에 넘기는 중(넘기기 직전에 저장) / running: enclave가 열었다 / open_failed: 열었다는 확인이 없다 / revoked / ended
   */
  status: z.enum(["unsent", "opening", "running", "open_failed", "revoked", "ended"]),
  /** enclave가 열지 않은 이유(규칙 코드) */
  open_error: z.string().max(200).nullable(),
  /**
   * 철회 결과. checking: 서명기가 바쁘다고 답해 다시 보내기 전에 저장한 "확인 중"(이슈 #164 운영 결정 2. 앱이 꺼져도 철회 시작이 남고,
   * 다시 열면 "다시 철회"로 이어서 확인한다). unconfirmed: 확인을 받지 못함. confirmed: 서명기가 서명한 확인 응답을 받음
   */
  revoke: z.strictObject({ state: z.enum(["confirmed", "checking", "unconfirmed"]), at_ms: z.number().int(), reason: z.string().max(200).nullable() }).nullable(),
  fee_sol: z
    .strictObject({
      lamports: z.string(),
      to: z.string(),
      signature: z.string().nullable(),
      skipped: z.boolean(),
      /** 메인넷 보내기(#180): Phantom 서명을 기다리는 요청 ID. 돌아온 응답은 이 ID와 같을 때만 이 실행에 쓴다 */
      request_id: z.string().max(80).optional(),
      /** 금고가 실행 키로 직접 서명해 돌려받은 양 누적(lamports, #180 지난 실행 반환). enclave 반환 누적은 영수증 값이다 */
      returned_lamports: z.string().regex(/^(0|[1-9]\d{0,19})$/).optional(),
      /** Phantom이 서명한 이체를 서버로 보내는 중(#180 리뷰: 두 탭 경합). 이 표시가 있는 unsent 실행은 진입 만료 전까지 새 승인을 막는다(planBusy) */
      sending_at_ms: z.number().int().nonnegative().optional(),
    })
    .nullable(),
  /**
   * 수수료 SOL을 Phantom으로 보내는 동안(#180) 보관하는 봉인 묶음(enclave 공개키로 암호화한 것이라 금고 밖에 나가도 풀 수 없다).
   * 보내기가 끝나면 BAS에 넘기고 지운다. status는 그 전까지 unsent(금고 밖으로 나간 적 없음)다
   */
  sealed_pending: Sealed.optional(),
  end_choice: z.enum(ARB_PLAN_END_CHOICES).nullable(),
  /**
   * 열기 실패 실행에 대해 사용자가 거래소에서 주문·포지션이 없음을 보고 생체 인증으로 남긴 "열리지 않았음 확인"(운영 결정 2026-12-09 (b)).
   * 서버가 받아 활성 자리를 푼 뒤에만 기록한다. 예전 기록에는 없다(optional)
   */
  not_opened: z.strictObject({ at_ms: z.number().int() }).nullable().optional(),
  approved_at_ms: z.number().int(),
  /**
   * 다리별 거래 키 요약값(enclave/seal.ts tradeKeyId, 공개 값. 키 자체 아님). 같은 CEX 키를 살아 있을 수 있는 두 실행에 봉인하지 않게
   * 새 승인 때 대조한다(runsUsingKeyIds). 예전 기록에는 없다(그 실행의 키는 금고가 만든 실행마다 새 키다)
   */
  trade_key_ids: z.tuple([z.string().regex(/^[0-9a-f]{64}$/), z.string().regex(/^[0-9a-f]{64}$/)]).optional(),
  /** 암호화한 PlanSecrets */
  secrets: z.strictObject({ iv: z.string(), ct: z.string(), credential_id: z.string() }),
});
export type PlanState = z.infer<typeof PlanState>;

/**
 * 금고에 남기는 계획 기록 묶음: 지금 실행 하나 + 지난 실행(비밀 포함 보관, 철회·수수료 반환 비밀을 잃지 않게) + 지금까지 쓴 run_id.
 * 지난 실행은 덮어쓰지 않고 past로 옮긴다(최근 16개).
 */
export const PlanBook = z.strictObject({
  v: z.literal(1),
  current: PlanState.nullable(),
  past: z.array(PlanState).max(16),
  used_run_ids: z.array(z.string().max(80)).max(10_000),
});
export type PlanBook = z.infer<typeof PlanBook>;

export const emptyBook = (): PlanBook => ({ v: 1, current: null, past: [], used_run_ids: [] });

/**
 * 실행이 enclave에서 아직 살아 있을 수 있는지(새 예산 승인 막기, 철회 버튼 유지). **금고 기록만으로** 판단한다:
 * enclave가 서명한 철회 확인이 있거나 위임장의 탈출 만료가 지났을 때만 끝난 것으로 본다.
 * BAS가 보고한 값(포지션 닫힘)·종료 선택·열기 실패(중계 오류·서명 없는 거부 응답은 BAS가 꾸밀 수 있다)는 끝난 근거가 아니다.
 * 예외: 열기 실패 실행에 사용자가 생체 인증으로 "열리지 않았음 확인"(not_opened)을 남겼으면 끝난 것으로 본다(운영 결정 2026-12-09 (b)).
 * 사람이 거래소 화면을 보고 판단한 것이라 완벽하지 않다(추후 보완: enclave 서명 거부, 거래소 조회 대조).
 */
export function planActive(s: PlanState | null, nowS: number): boolean {
  if (!planMayBeOpen(s, nowS)) return false;
  return !(s!.status === "open_failed" && s!.not_opened);
}

/**
 * 철회 비밀을 지켜야 하는 실행인지: planActive와 같되 "열리지 않았음 확인"을 끝난 근거로 보지 않는다.
 * 확인은 사람의 판단이라 틀릴 수 있으므로, 탈출 만료 전에는 금고 삭제를 막고 지난 실행 정리에서 빼지 않으며 철회 버튼을 남긴다(리뷰)
 */
export function planMayBeOpen(s: PlanState | null, nowS: number): boolean {
  if (s === null || s.revoke?.state === "confirmed" || nowS >= s.mandate.params.window.exit_expires_s) return false;
  // 봉인 묶음이 금고 밖으로 나간 적 없는 실행(금고 자기 기록: unsent, flow.ts NOT_SENT)은 열렸을 수 없다
  return !planNeverSent(s);
}

/** 봉인 묶음이 금고 밖으로 나간 적 없는 실행인지(금고 자기 기록만 본다) */
export function planNeverSent(s: PlanState): boolean {
  return s.status === "unsent" || (s.status === "open_failed" && s.open_error?.startsWith("not_sent:") === true);
}

/**
 * 새 승인을 막는 실행인지: 살아 있을 수 있는 실행(planActive)이거나, 수수료 SOL 이체를 보내는 중이라 곧 봉인 묶음을 넘길 수 있는 unsent 실행
 * (#180 리뷰: 보내는 동안 다른 탭이 새 계획을 열어 두 실행이 함께 넘어가지 않게). 보내는 중 표시는 진입 만료 뒤에는 막지 않는다
 * (그 뒤에는 completePlanFeeSol이 expired로 넘기지 않는다). 철회·실행 중 화면은 planActive를 그대로 쓴다
 */
export function planBusy(s: PlanState | null, nowS: number): boolean {
  if (s === null) return false;
  if (planActive(s, nowS)) return true;
  return s.status === "unsent" && s.fee_sol?.sending_at_ms !== undefined && s.revoke === null && nowS < s.mandate.params.window.entry_expires_s;
}

/**
 * 금고 삭제를 막아야 하는지(#131 운영 결정 2026-12-09): 열려 있을 수 있는 실행(planMayBeOpen, "열리지 않았음 확인"한 실행 포함)이 하나라도 있으면 막는다.
 * 철회 확인(enclave 서명 응답) 또는 탈출 만료 뒤에만 지울 수 있다. 기록이 없으면 막지 않고,
 * 읽을 수 없는 기록은 실행이 살아 있는지 알 수 없으므로 막는다(막는 쪽).
 */
export function planBookBlocksDelete(raw: unknown, nowS: number): boolean {
  if (raw === undefined || raw === null) return false;
  const p = PlanBook.safeParse(raw);
  if (!p.success) return true;
  // "열리지 않았음 확인"한 실행도 탈출 만료 전에는 막는다(금고를 지우면 그 실행의 철회 비밀이 사라진다)
  return [...p.data.past, ...(p.data.current ? [p.data.current] : [])].some((s) => planMayBeOpen(s, nowS));
}

/** 실행 하나를 기록에 다시 쓴다: 지금 실행이면 current, 지난 실행이면 past의 그 자리. 없으면 예외(오래된 화면 상태로 다른 실행을 덮지 않게) */
export function withRun(b: PlanBook, s: PlanState): PlanBook {
  if (b.current?.run_id === s.run_id) return { ...b, current: s };
  const i = b.past.findIndex((p) => p.run_id === s.run_id);
  if (i < 0) throw new Error("stale_state");
  const past = [...b.past];
  past[i] = s;
  return { ...b, past };
}

/**
 * 화면에 보일 실행: 살아 있을 수 있는 실행이 있으면 그것(철회를 늘 보이게. current가 아니라 past에 있어도), 없으면 current.
 * 잠금 때문에 past에 활성 실행이 남는 일은 없어야 하지만, 남더라도 철회 경로를 잃지 않게 한다.
 */
export function displayRun(b: PlanBook, nowS: number): PlanState | null {
  if (b.current && planActive(b.current, nowS)) return b.current;
  const live = [...b.past].reverse().find((p) => planActive(p, nowS));
  return live ?? b.current;
}

/**
 * "열리지 않았음 확인"했지만 탈출 만료 전이라 열려 있을 수 있는 실행(current·past). 확인이 틀렸을 때 철회할 수 있게 화면이 따로 보인다(리뷰).
 * 활성 실행(planActive)이 아니므로 displayRun이 고르지 않는다
 */
export function confirmedNotOpenedRuns(b: PlanBook, nowS: number): PlanState[] {
  return [...b.past, ...(b.current ? [b.current] : [])].filter((s) => s.not_opened && planMayBeOpen(s, nowS) && !planActive(s, nowS));
}

/**
 * 같은 거래 키(요약값)를 쓰는, 아직 열려 있을 수 있는 다른 실행(planMayBeOpen: "열리지 않았음 확인"한 실행도 탈출 만료 전에는 넣는다).
 * 사용자가 넣는 CEX 키는 실행마다 새로 만들지 않으므로, 같은 키를 두 실행에 봉인하면 한쪽을 철회해도 다른 쪽 묶음으로 거래가 이어질 수 있다
 * (enclave/ledger.ts runsSharingKeys와 같은 이유). 금고 기록에서만 본다
 */
export function runsUsingKeyIds(b: PlanBook, nowS: number, keyIds: readonly string[], exceptRunId: string | null = null): string[] {
  const ids = new Set(keyIds);
  return [...b.past, ...(b.current ? [b.current] : [])]
    .filter((s) => s.run_id !== exceptRunId && planMayBeOpen(s, nowS) && (s.trade_key_ids ?? []).some((k) => ids.has(k)))
    .map((s) => s.run_id);
}

/** 금고의 실행 목록(checkArbMandate·봉인 묶음 check.runs). 서버·BAS 값이 아니라 이 기록에서만 만든다 */
export function runRegistry(b: PlanBook, nowS: number): ArbRunRegistry {
  const all = [...b.past, ...(b.current ? [b.current] : [])];
  // 보내는 중인 실행도 넣는다: 새 승인은 active가 비어 있어야 하므로(approvePlan) 그동안 막힌다
  const active = all.filter((s) => planBusy(s, nowS)).map((s) => s.run_id);
  return { active, used: [...new Set([...b.used_run_ids, ...all.map((s) => s.run_id)])] };
}

export function stateReceipt(s: PlanState): VerifiedReceipt | null {
  return s.receipt;
}

export function grantsOf(s: PlanState): ArbExitGrant[] {
  return s.grants.map((g) => ({ ...g }));
}

export interface PlanBinding {
  user_id: string;
  credential_id: string;
  /** base64url */
  prf_salt: string;
}

const enc = new TextEncoder();

function aad(b: PlanBinding, planId: string, runId: string): Uint8Array<ArrayBuffer> {
  return enc.encode(JSON.stringify([PLAN_SECRETS_HKDF_INFO, b.user_id, b.credential_id, b.prf_salt, planId, runId]));
}

async function secretsKey(prf: BufferSource, b: PlanBinding): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey("raw", prf, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: unb64u(b.prf_salt), info: enc.encode(PLAN_SECRETS_HKDF_INFO) }, ikm, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export async function sealPlanSecrets(s: PlanSecrets, prf: BufferSource, b: PlanBinding, planId: string, runId: string): Promise<PlanState["secrets"]> {
  const key = await secretsKey(prf, b);
  const iv = randomBytes(12);
  const plain = enc.encode(JSON.stringify(PlanSecrets.parse(s)));
  try {
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(b, planId, runId) }, key, plain);
    return { iv: b64u(iv), ct: b64u(ct), credential_id: b.credential_id };
  } finally {
    plain.fill(0);
  }
}

/** 비밀을 연다. 다른 패스키·다른 실행의 암호문이면 예외 */
export async function openPlanSecrets(s: PlanState, prf: BufferSource, b: PlanBinding): Promise<PlanSecrets> {
  if (s.secrets.credential_id !== b.credential_id) throw new Error("plan secrets belong to another passkey");
  const key = await secretsKey(prf, b);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64u(s.secrets.iv), additionalData: aad(b, s.plan_id, s.run_id) }, key, unb64u(s.secrets.ct));
  const bytes = new Uint8Array(pt);
  try {
    const parsed = PlanSecrets.parse(JSON.parse(new TextDecoder().decode(bytes)));
    return { ...parsed, ledger: readLedger(parsed.ledger) };
  } finally {
    bytes.fill(0);
  }
}

/** 기록 저장소(기본: 이 기기 IndexedDB, plan/store-idb.ts). 시험은 메모리 */
export interface PlanStore {
  load(): Promise<PlanBook>;
  save(b: PlanBook): Promise<void>;
}

export function memoryPlanStore(initial: PlanBook = emptyBook()): PlanStore & { book: PlanBook } {
  const s = {
    book: structuredClone(initial),
    async load() {
      return structuredClone(s.book);
    },
    async save(b: PlanBook) {
      s.book = structuredClone(PlanBook.parse(b));
    },
  };
  return s;
}
