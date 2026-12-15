import { VaultRecord } from "./envelope.js";
import { BrokerPubkeyJwk } from "@elysia-aid/shared";
import type { SealedPhoenixKey } from "./phoenix/sealed-key.js";
import type { SealedPacificaKey } from "./pacifica/sealed-agent-key.js";
import { isStoredPhantomSession, type StoredPhantomSession } from "./solana/phantom-session.js";
// 이 파일은 트랜잭션 변수를 t로 쓰므로 문구 함수는 tr로 들여온다
import { t as tr } from "./i18n/index.js";
import { planBookBlocksDelete } from "./plan/state.js";

/** IndexedDB에 금고 레코드 1개를 둔다(기기별 금고, 서버에는 암호문도 두지 않음 — D3). */
const DB_NAME = "aid-vault";
const STORE = "vault";
const KEY = "record";
/** 서버 연결 정보(기기 토큰). 금고 암호문과 별개다: 토큰으로는 서명할 수 없다. */
const DEVICE_STORE = "device";

function openDb(name = DB_NAME): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      if (!db.objectStoreNames.contains(DEVICE_STORE)) db.createObjectStore(DEVICE_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>, dbName?: string, store = STORE): Promise<T> {
  const db = await openDb(dbName);
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(store, mode);
      const req = fn(t.objectStore(store));
      t.oncomplete = () => resolve(req.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

export async function loadRecord(dbName?: string): Promise<VaultRecord | null> {
  const raw = await tx("readonly", (s) => s.get(KEY), dbName);
  if (raw === undefined) return null;
  const parsed = VaultRecord.safeParse(raw);
  if (!parsed.success) throw new Error(tr("onb.err.badRecord"));
  return parsed.data;
}

export async function saveRecord(record: VaultRecord, dbName?: string): Promise<void> {
  await tx("readwrite", (s) => s.put(VaultRecord.parse(record), KEY), dbName);
}

/**
 * 금고 삭제: 레코드와 모든 서명 키(주 키 + 추가 키, #42)를 함께 지운다.
 * 불변 조건: STORE("vault")에는 금고 레코드와 서명 키(금고 패스키에 묶인 키·계획 기록 포함)만 둔다. 다른 값은 DEVICE_STORE 등 별도 저장소에 둔다(여기 두면 금고 삭제 때 함께 지워진다).
 */
export async function deleteRecord(dbName?: string, opts: { refuseIfPlan?: (planBookRaw: unknown) => boolean } = {}): Promise<void> {
  if (!opts.refuseIfPlan) {
    await tx("readwrite", (s) => s.clear(), dbName);
    return;
  }
  // 계획 기록 확인과 삭제를 한 트랜잭션에서 한다: 확인과 삭제 사이에 다른 탭이 승인해도 철회 비밀을 지우지 않게(#131)
  const refuse = opts.refuseIfPlan;
  const db = await openDb(dbName);
  try {
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(STORE, "readwrite");
      const s = t.objectStore(STORE);
      let refused = false;
      const plan = s.get(ARB_PLAN);
      plan.onsuccess = () => {
        if (refuse(plan.result as unknown)) {
          refused = true;
          t.abort();
          return;
        }
        s.clear();
      };
      t.oncomplete = () => resolve();
      t.onabort = () => reject(refused ? new VaultDeleteBlockedError() : t.error);
      t.onerror = () => undefined;
    });
  } finally {
    db.close();
  }
}

/** 살아 있을 수 있는 자동 실행이 있어 금고 삭제를 막았다(먼저 철회해야 한다, #131) */
export class VaultDeleteBlockedError extends Error {
  constructor() {
    super("vault_delete_blocked_by_active_plan");
    this.name = "VaultDeleteBlockedError";
  }
}

/** 살아 있을 수 있는 자동 실행이 있어 금고 재등록·새 금고 저장을 막았다(먼저 철회해야 한다, #131 운영 결정 A) */
export class VaultReplaceBlockedError extends Error {
  constructor() {
    super("vault_replace_blocked_by_active_plan");
    this.name = "VaultReplaceBlockedError";
  }
}

/**
 * 재등록·새 금고 저장으로 STORE를 비울 때(#131 운영 결정 A, 사용자 2026-12-09):
 * - 계획 기록에 살아 있을 수 있는 실행(planBookBlocksDelete, 금고 삭제와 같은 판단)이 있으면 막는다(철회 비밀을 지우지 않게).
 * - 허용 측정값 목록 승인 기록(최고 승인 버전)은 남긴다(되돌리기 방지). 같은 트랜잭션에서 읽고 비운 뒤 다시 넣는다.
 * 확인·비우기·넣기가 한 트랜잭션이라 사이에 다른 탭이 승인해도 지우지 않는다.
 */
function replaceStore(t: IDBTransaction, s: IDBObjectStore, nowMs: number, onBlocked: () => void, fill: () => void): void {
  const plan = s.get(ARB_PLAN);
  plan.onsuccess = () => {
    if (planBookBlocksDelete(plan.result as unknown, Math.floor(nowMs / 1000))) {
      onBlocked();
      t.abort();
      return;
    }
    const approval = s.get(ENCLAVE_ALLOWLIST_APPROVAL);
    approval.onsuccess = () => {
      const keep = approval.result as unknown;
      s.clear();
      if (keep !== undefined) s.put(keep, ENCLAVE_ALLOWLIST_APPROVAL);
      fill();
    };
  };
}

/**
 * 새 금고 저장(온보딩): 이전 금고의 레코드·서명 키(추가 키 포함)를 비우고, 새 주 키와 레코드를 한 트랜잭션으로 넣는다.
 * 재온보딩 때 이전 금고의 추가 키가 참조 없이 남지 않게 한다. 살아 있을 수 있는 실행이 있으면 VaultReplaceBlockedError(replaceStore).
 */
export async function saveNewVault(record: VaultRecord, k: StoredSigningKey, dbName?: string, opts: { nowMs?: number } = {}): Promise<void> {
  if (k.key.extractable) throw new Error(tr("onb.err.extractable"));
  const valid = VaultRecord.parse(record);
  const db = await openDb(dbName);
  try {
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(STORE, "readwrite");
      const s = t.objectStore(STORE);
      let blocked = false;
      replaceStore(t, s, opts.nowMs ?? Date.now(), () => (blocked = true), () => {
        s.put(k, SIGNING_KEY);
        s.put(valid, KEY);
      });
      t.oncomplete = () => resolve();
      t.onabort = () => reject(blocked ? new VaultReplaceBlockedError() : t.error);
      t.onerror = () => undefined;
    });
  } finally {
    db.close();
  }
}

/** 이미 금고가 있는 기기에서 새 가입으로 금고를 덮어쓰려 할 때(#128 운영 리뷰). 재등록만 기존 금고를 바꾼다. 지금 언어(#134) */
export const vaultExistsText = (): string => tr("onb.err.vaultExists");
/**
 * 거래소 키 없는 새 금고 저장(#128 가입): saveNewVault와 같이 이전 금고의 레코드·서명 키(추가 키 포함)를 비우고 레코드만 넣는다.
 * 이전 금고의 실행 키가 새 금고 옆에 남지 않게 한다(거래소 키는 나중에 addExchangeKey가 레코드와 한 트랜잭션으로 넣는다).
 * STORE를 비우면 Phoenix 위임 키(봉인)도 지워진다. 그래서 기존 금고가 있으면 replace(재등록)일 때만 비운다.
 * 확인과 저장은 한 트랜잭션이라 사이에 다른 탭이 금고를 만들어도 덮어쓰지 않는다. 막히면 아무것도 바꾸지 않고 VAULT_EXISTS로 거부한다.
 */
export async function saveNewKeylessVault(record: VaultRecord, dbName?: string, opts: { replace?: boolean; nowMs?: number } = {}): Promise<void> {
  const valid = VaultRecord.parse(record);
  const db = await openDb(dbName);
  try {
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(STORE, "readwrite");
      const s = t.objectStore(STORE);
      let refused = false;
      let blocked = false;
      const existing = s.get(KEY);
      existing.onsuccess = () => {
        if (existing.result !== undefined && !opts.replace) {
          refused = true;
          t.abort();
          return;
        }
        // 살아 있을 수 있는 실행이 있으면 막고, 허용 목록 승인 기록은 남긴다(replaceStore)
        replaceStore(t, s, opts.nowMs ?? Date.now(), () => (blocked = true), () => s.put(valid, KEY));
      };
      t.oncomplete = () => resolve();
      t.onabort = () => reject(blocked ? new VaultReplaceBlockedError() : refused ? new Error(vaultExistsText()) : t.error);
      t.onerror = () => undefined;
    });
  } finally {
    db.close();
  }
}

/**
 * 실행 키(#2): 추출 불가 HMAC CryptoKey를 그대로 저장한다(IndexedDB는 CryptoKey를 구조화 복제로 보관).
 * 저장된 키는 어떤 코드도 원본을 읽을 수 없고 서명만 할 수 있다. 어느 금고 레코드의 키인지는 봉인된 payload의 id로 확인한다.
 */
const SIGNING_KEY = "signing_key";
export interface StoredSigningKey {
  id: string;
  key: CryptoKey;
  created_at: string;
  /** 이 키로 서명할 거래소와 알고리즘. 없으면 mexc / HMAC-SHA256(이 칸이 생기기 전에 저장한 키) */
  exchange?: "mexc" | "upbit";
  alg?: "HMAC-SHA256" | "HMAC-SHA512";
}

export async function saveSigningKey(k: StoredSigningKey, dbName?: string): Promise<void> {
  if (k.key.extractable) throw new Error(tr("onb.err.extractable"));
  await tx("readwrite", (s) => s.put(k, SIGNING_KEY), dbName);
}

/** 실행 키 교체: 새 키와 그 id를 봉인한 레코드를 한 트랜잭션으로 저장한다(중간에 끊겨도 둘이 어긋나지 않음). */
export async function saveRecordAndKey(record: VaultRecord, k: StoredSigningKey, dbName?: string): Promise<void> {
  if (k.key.extractable) throw new Error(tr("onb.err.extractable"));
  const valid = VaultRecord.parse(record);
  await tx("readwrite", (s) => (s.put(k, SIGNING_KEY), s.put(valid, KEY)), dbName);
}

export async function loadSigningKey(dbName?: string): Promise<StoredSigningKey | null> {
  const raw = (await tx("readonly", (s) => s.get(SIGNING_KEY), dbName)) as StoredSigningKey | undefined;
  return raw && raw.key instanceof CryptoKey && typeof raw.id === "string" ? raw : null;
}

/**
 * 추가 키(#42): 주 키(SIGNING_KEY 자리) 말고 금고 키 목록에 더한 키. 요청 종류에 따라 서명에 쓰인다(#43).
 * 키 id별 자리에 두고, 어느 금고의 키인지는 봉인된 payload.keys의 id로 확인한다.
 */
const extraKeySlot = (id: string) => `${SIGNING_KEY}:${id}`;

/** 추가 키와 그 id를 봉인한 레코드를 한 트랜잭션으로 저장한다. */
export async function saveRecordAndExtraKey(record: VaultRecord, k: StoredSigningKey, dbName?: string): Promise<void> {
  if (k.key.extractable) throw new Error(tr("onb.err.extractable"));
  const valid = VaultRecord.parse(record);
  await tx("readwrite", (s) => (s.put(k, extraKeySlot(k.id)), s.put(valid, KEY)), dbName);
}

/** 추가 키를 지우고, 그 키를 뺀 레코드를 한 트랜잭션으로 저장한다. */
export async function saveRecordAndDeleteExtraKey(record: VaultRecord, id: string, dbName?: string): Promise<void> {
  const valid = VaultRecord.parse(record);
  await tx("readwrite", (s) => (s.delete(extraKeySlot(id)), s.put(valid, KEY)), dbName);
}

/** 추가 키 교체(#45): 새 키를 넣고 이전 키를 지운 레코드를 한 트랜잭션으로 저장한다(중간에 끊겨도 레코드와 키 자리가 어긋나지 않음). */
export async function saveRecordReplaceExtraKey(record: VaultRecord, k: StoredSigningKey, oldId: string, dbName?: string): Promise<void> {
  if (k.key.extractable) throw new Error(tr("onb.err.extractable"));
  if (k.id === oldId) throw new Error(tr("onb.err.sameKey"));
  const valid = VaultRecord.parse(record);
  await tx("readwrite", (s) => (s.put(k, extraKeySlot(k.id)), s.delete(extraKeySlot(oldId)), s.put(valid, KEY)), dbName);
}

/**
 * 추가 키 읽기. id만 확인한다. 서명에 쓰기 전에 금고 거래소·알고리즘(keyKind, SIGNING_ALG)이 맞는지
 * 반드시 확인한다(session.ts openWithPrf가 주 키와 같은 검사를 한다).
 */
export async function loadExtraSigningKey(id: string, dbName?: string): Promise<StoredSigningKey | null> {
  const raw = (await tx("readonly", (s) => s.get(extraKeySlot(id)), dbName)) as StoredSigningKey | undefined;
  return raw && raw.key instanceof CryptoKey && raw.id === id ? raw : null;
}

/**
 * Pacifica agent 키(거래 전용 키, 이슈 #84). 금고가 만든 추출 불가 Ed25519 개인키를 그대로 둔다(서명 키라 STORE에 둔다:
 * 금고를 지우면 함께 지워진다). 한 번에 하나만 둔다. 어느 메인 지갑 계정에 등록하려는 키인지 함께 적는다.
 */
const PACIFICA_AGENT_KEY = "pacifica_agent_key";
export interface StoredPacificaAgentKey {
  id: string;
  /** 추출 불가 Ed25519 개인키(서명만) */
  privateKey: CryptoKey;
  /** 공개키(base58) = agent_wallet */
  publicKey: string;
  /** 등록하려는 메인 지갑 계정(base58) */
  account: string;
  /** 개발·테스트 모드 전용(이슈 #84). 다른 값은 받지 않는다 */
  network: "testnet";
  created_at: string;
}

export async function savePacificaAgentKey(k: StoredPacificaAgentKey, dbName?: string): Promise<void> {
  if (k.privateKey.extractable) throw new Error(tr("onb.err.agentExtractable"));
  if (k.network !== "testnet") throw new Error(tr("onb.err.agentTestnet"));
  await tx("readwrite", (s) => s.put(k, PACIFICA_AGENT_KEY), dbName);
}

export async function loadPacificaAgentKey(dbName?: string): Promise<StoredPacificaAgentKey | null> {
  const raw = (await tx("readonly", (s) => s.get(PACIFICA_AGENT_KEY), dbName)) as StoredPacificaAgentKey | undefined;
  return raw && raw.privateKey instanceof CryptoKey && !raw.privateKey.extractable && typeof raw.publicKey === "string" && typeof raw.account === "string" && raw.network === "testnet" ? raw : null;
}

export async function deletePacificaAgentKey(dbName?: string): Promise<void> {
  await tx("readwrite", (s) => s.delete(PACIFICA_AGENT_KEY), dbName);
}

/**
 * 브로커 보관 방식의 금고 승인 키(docs/broker-link-contract.md §1). 금고가 만든 추출 불가 ECDSA P-256 개인키를 그대로 둔다
 * (서명 키라 STORE에 둔다: 금고를 지우거나 재등록하면 함께 지워지고, 그때는 브로커 연결을 다시 한다). 계정당 하나, 첫 브로커 연결 때 만든다.
 * 이 키로 서명하는 것은 금고가 스스로 만든 aid-link·aid-unlink·aid-broker-plan 메시지뿐이고, 할 때마다 생체 인증 뒤에 한다.
 */
const BROKER_APPROVAL_KEY = "broker_approval_key";
export interface StoredBrokerApprovalKey {
  id: string;
  /** 추출 불가 ECDSA P-256 개인키(서명만) */
  privateKey: CryptoKey;
  /** 공개키 JWK 네 칸(broker-api·AID 서버가 서명을 확인한다) */
  publicJwk: BrokerPubkeyJwk;
  created_at: string;
}

const isBrokerKey = (k: CryptoKey) => k.type === "private" && !k.extractable && k.algorithm.name === "ECDSA" && (k.algorithm as EcKeyAlgorithm).namedCurve === "P-256" && k.usages.includes("sign");

export async function saveBrokerApprovalKey(k: StoredBrokerApprovalKey, dbName?: string): Promise<void> {
  if (!(k.privateKey instanceof CryptoKey) || !isBrokerKey(k.privateKey)) throw new Error(tr("brk.err.keyShape"));
  BrokerPubkeyJwk.parse(k.publicJwk);
  await tx("readwrite", (s) => s.put(k, BROKER_APPROVAL_KEY), dbName);
}

/** 쓸 수 있는 모양(추출 불가 P-256 서명 키 + 공개키 JWK)일 때만 돌려준다 */
export async function loadBrokerApprovalKey(dbName?: string): Promise<StoredBrokerApprovalKey | null> {
  const raw = (await tx("readonly", (s) => s.get(BROKER_APPROVAL_KEY), dbName)) as StoredBrokerApprovalKey | undefined;
  if (!raw || !(raw.privateKey instanceof CryptoKey) || !isBrokerKey(raw.privateKey) || typeof raw.id !== "string") return null;
  return BrokerPubkeyJwk.safeParse(raw.publicJwk).success ? raw : null;
}

/**
 * Phoenix 위임 키(position authority, 이슈 #100). 메인넷 소액 수동 주문 전용이다.
 * 개인키는 **금고 패스키 봉투 안에만** 있다(phoenix/sealed-key.ts, 운영 결정 2026-12-07): 여기에는 암호문(sealed)과 공개 정보만 둔다.
 * Pacifica agent 키(테스트넷, 봉투 밖 추출 불가 키)와 다른 칸·다른 방식이다.
 * 이 키로 서명하는 것은 금고가 스스로 만든 Phoenix IOC 주문뿐이고(shared buildPhoenixOrderMessage), 주문마다 생체 인증으로 풀어서 한다.
 */
const PHOENIX_DELEGATE_KEY = "phoenix_delegate_key";
export interface StoredPhoenixDelegateKey {
  id: string;
  /** 패스키 봉투로 봉인한 개인키 */
  sealed: SealedPhoenixKey;
  /** 공개키(base58) = Phoenix position authority */
  publicKey: string;
  /** 메인 지갑(트레이더 계정 주인, base58) */
  authority: string;
  /** 이 상품 전용 트레이더 계정 번호(pda index) */
  trader_pda_index: number;
  network: "mainnet";
  created_at: string;
}

const B64U = /^[A-Za-z0-9_-]+$/;
function isSealedPhoenixKey(s: unknown): s is SealedPhoenixKey {
  if (!s || typeof s !== "object") return false;
  const o = s as Record<string, unknown>;
  return o.v === 1 && typeof o.iv === "string" && B64U.test(o.iv) && typeof o.ct === "string" && B64U.test(o.ct) && typeof o.credential_id === "string" && B64U.test(o.credential_id);
}

export async function savePhoenixDelegateKey(k: StoredPhoenixDelegateKey, dbName?: string): Promise<void> {
  // 개인키 CryptoKey(봉투 밖 키)는 저장하지 않는다
  if ("privateKey" in k || !isSealedPhoenixKey(k.sealed)) throw new Error(tr("onb.err.phoenixSealed"));
  if (k.network !== "mainnet") throw new Error(tr("onb.err.phoenixSlot"));
  await tx("readwrite", (s) => s.put(k, PHOENIX_DELEGATE_KEY), dbName);
}

/** 봉인된 형태만 읽는다. 예전 형태(봉투 밖 추출 불가 키)는 없는 것으로 본다(새로 만들어 다시 위임한다) */
export async function loadPhoenixDelegateKey(dbName?: string): Promise<StoredPhoenixDelegateKey | null> {
  const raw = (await tx("readonly", (s) => s.get(PHOENIX_DELEGATE_KEY), dbName)) as Record<string, unknown> | undefined;
  return raw &&
    !("privateKey" in raw) &&
    isSealedPhoenixKey(raw.sealed) &&
    typeof raw.id === "string" &&
    typeof raw.publicKey === "string" &&
    typeof raw.authority === "string" &&
    Number.isInteger(raw.trader_pda_index) &&
    raw.network === "mainnet"
    ? (raw as unknown as StoredPhoenixDelegateKey)
    : null;
}

export async function deletePhoenixDelegateKey(dbName?: string): Promise<void> {
  await tx("readwrite", (s) => s.delete(PHOENIX_DELEGATE_KEY), dbName);
}

/**
 * 금고가 서명한 Phoenix 주문 기록(하루 상한을 서버와 따로 금고가 센다, #100). 키가 아니라 DEVICE_STORE에 둔다.
 * 승인 ID별로 한 번만 센다. 30일 지난 기록은 지운다.
 */
const PHOENIX_LEDGER = "phoenix_ledger";
export interface PhoenixLedgerEntry {
  approval_id: string;
  /** UTC 날짜 YYYY-MM-DD */
  day: string;
  /** 명목가(마이크로 USDC, 10진수 문자열) */
  notional_micro: string;
}

export async function loadPhoenixLedger(dbName?: string): Promise<PhoenixLedgerEntry[]> {
  const raw = (await tx("readonly", (s) => s.get(PHOENIX_LEDGER), dbName, DEVICE_STORE)) as unknown;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (e): e is PhoenixLedgerEntry =>
      !!e && typeof e === "object" && typeof e.approval_id === "string" && /^\d{4}-\d{2}-\d{2}$/.test(e.day) && typeof e.notional_micro === "string" && /^\d{1,20}$/.test(e.notional_micro),
  );
}

export async function addPhoenixLedgerEntry(e: PhoenixLedgerEntry, today: string, dbName?: string): Promise<void> {
  const cutoff = new Date(Date.parse(`${today}T00:00:00Z`) - 30 * 86_400_000).toISOString().slice(0, 10);
  const list = (await loadPhoenixLedger(dbName)).filter((x) => x.day >= cutoff && x.approval_id !== e.approval_id);
  list.push(e);
  await tx("readwrite", (s) => s.put(list, PHOENIX_LEDGER), dbName, DEVICE_STORE);
}

/**
 * Pacifica 메인넷 agent 키(#152). 메인넷 소액 수동 거래 전용이다. 개인키는 **금고 패스키 봉투 안에만** 있다(pacifica/sealed-agent-key.ts):
 * 여기에는 암호문과 공개 정보만 둔다. 테스트넷 agent 키(PACIFICA_AGENT_KEY, #84)와 다른 칸이다.
 * 이 키로 서명하는 것은 금고가 스스로 만든 IOC 주문·이 상품 주문의 취소·등록 확인(없는 주문 취소)뿐이고, 할 때마다 생체 인증으로 푼다.
 */
const PACIFICA_MAINNET_KEY = "pacifica_mainnet_agent_key";
export interface StoredPacificaMainnetKey {
  id: string;
  sealed: SealedPacificaKey;
  /** agent_wallet(base58) */
  publicKey: string;
  /** 메인 지갑 계정(base58) */
  account: string;
  network: "mainnet";
  created_at: string;
}

/**
 * 저장. 이미 다른 키가 있으면 거부한다(리뷰 1회차: 등록된 이전 키의 공개키를 잃으면 금고에서 해지를 만들 수 없다).
 * 이전 키를 해지했거나(서버 연결 없음) 사용자가 버리기로 확인한 뒤에만 replace로 바꾼다. 확인과 저장은 한 트랜잭션이다.
 */
export async function savePacificaMainnetKey(k: StoredPacificaMainnetKey, dbName?: string, opts: { replace?: boolean } = {}): Promise<void> {
  if ("privateKey" in k || !isSealedPhoenixKey(k.sealed)) throw new Error(tr("pact.store.sealed"));
  if (k.network !== "mainnet") throw new Error(tr("pact.store.slot"));
  const db = await openDb(dbName);
  try {
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(STORE, "readwrite");
      const s = t.objectStore(STORE);
      let refused = false;
      const cur = s.get(PACIFICA_MAINNET_KEY);
      cur.onsuccess = () => {
        const prev = cur.result as { id?: unknown } | undefined;
        if (prev !== undefined && prev.id !== k.id && !opts.replace) {
          refused = true;
          t.abort();
          return;
        }
        s.put(k, PACIFICA_MAINNET_KEY);
      };
      t.oncomplete = () => resolve();
      t.onabort = () => reject(refused ? new Error(tr("pact.store.exists")) : t.error);
      t.onerror = () => undefined;
    });
  } finally {
    db.close();
  }
}

export async function loadPacificaMainnetKey(dbName?: string): Promise<StoredPacificaMainnetKey | null> {
  const raw = (await tx("readonly", (s) => s.get(PACIFICA_MAINNET_KEY), dbName)) as Record<string, unknown> | undefined;
  return raw && !("privateKey" in raw) && isSealedPhoenixKey(raw.sealed) && typeof raw.id === "string" && typeof raw.publicKey === "string" && typeof raw.account === "string" && raw.network === "mainnet"
    ? (raw as unknown as StoredPacificaMainnetKey)
    : null;
}

export async function deletePacificaMainnetKey(dbName?: string): Promise<void> {
  await tx("readwrite", (s) => s.delete(PACIFICA_MAINNET_KEY), dbName);
}

/**
 * 금고가 서명한 Pacifica 주문·취소 기록(#152). 하루 상한을 서버와 따로 금고가 센다(Phoenix 기록과 따로, 같은 모양).
 * 취소는 0으로 넣는다(같은 승인에 두 번 서명하지 않는 가드와, 취소 대상이 이 금고가 서명한 주문인지 확인하는 데 쓴다).
 */
const PACIFICA_LEDGER = "pacifica_ledger";

function ledgerEntries(raw: unknown): PhoenixLedgerEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (e): e is PhoenixLedgerEntry =>
      !!e && typeof e === "object" && typeof e.approval_id === "string" && /^\d{4}-\d{2}-\d{2}$/.test(e.day) && typeof e.notional_micro === "string" && /^\d{1,20}$/.test(e.notional_micro),
  );
}

export async function loadPacificaLedger(dbName?: string): Promise<PhoenixLedgerEntry[]> {
  return ledgerEntries(await tx("readonly", (s) => s.get(PACIFICA_LEDGER), dbName, DEVICE_STORE));
}

/**
 * 기록 추가. 읽기·거르기·쓰기를 한 DEVICE_STORE 트랜잭션에서 한다(리뷰 2회차: 두 탭이 동시에 승인해도 한쪽 기록이 덮이지 않게).
 * 같은 승인 ID가 이미 있으면 거부한다(다른 탭이 먼저 예약한 승인에 다시 서명하지 않는다).
 */
export async function addPacificaLedgerEntry(e: PhoenixLedgerEntry, today: string, dbName?: string): Promise<void> {
  const cutoff = new Date(Date.parse(`${today}T00:00:00Z`) - 30 * 86_400_000).toISOString().slice(0, 10);
  await deviceUpdate(dbName, [PACIFICA_LEDGER], ([raw], s) => {
    const cur = ledgerEntries(raw);
    if (cur.some((x) => x.approval_id === e.approval_id)) throw new Error(tr("pact.flow.alreadyTried"));
    s.put([...cur.filter((x) => x.day >= cutoff), e], PACIFICA_LEDGER);
  });
}

/**
 * Phantom 딥링크 세션(이슈 #104). 딥링크 암호화용 X25519 비밀키와 Phantom session은 기기 봉인 키로 봉인한 암호문으로만 둔다
 * (solana/phantom-session.ts, #123: 패스키 봉투에서 기기 키로 옮김). 키에 준하는 값이라 STORE에 둔다(금고를 지우면 함께 지워진다). 한 번에 하나만 둔다.
 */
const PHANTOM_SESSION = "phantom_session";

export async function savePhantomSession(s: StoredPhantomSession, dbName?: string): Promise<void> {
  if (!isStoredPhantomSession(s) || "dapp_secret_key" in s) throw new Error(tr("onb.err.phantomSealed"));
  await tx("readwrite", (st) => st.put(s, PHANTOM_SESSION), dbName);
}

/**
 * Phantom 세션 기기 봉인 키(#123): 추출 불가 AES-GCM CryptoKey를 그대로 둔다(실행 키와 같은 방식, 원본을 읽을 수 없다).
 * 세션 암호문과 같이 STORE에 둔다(금고를 지우면 함께 지워진다). 없으면 만들어 넣는다. 두 탭이 동시에 만들면 먼저 넣은 쪽을 쓴다.
 */
const PHANTOM_SEAL_KEY = "phantom_seal_key";

/** 쓸 수 있는 봉인 키인지(추출 불가 AES-GCM 256, 암호화·복호화). 맞지 않는 값이 남아 있으면 새 키로 바꿔 넣는다 */
function isSealKey(v: unknown): v is CryptoKey {
  if (!(v instanceof CryptoKey) || v.extractable) return false;
  const alg = v.algorithm as AesKeyAlgorithm;
  return alg.name === "AES-GCM" && alg.length === 256 && v.usages.includes("encrypt") && v.usages.includes("decrypt");
}

export async function loadOrCreatePhantomSealKey(create: () => Promise<CryptoKey>, dbName?: string): Promise<CryptoKey> {
  const cur = (await tx("readonly", (s) => s.get(PHANTOM_SEAL_KEY), dbName)) as unknown;
  if (isSealKey(cur)) return cur;
  const fresh = await create();
  if (fresh.extractable) throw new Error(tr("onb.err.phantomSealKey"));
  // 읽고 없을 때만 넣기를 한 트랜잭션에서 한다(다른 탭이 먼저 넣었으면 그 키를 쓴다)
  const db = await openDb(dbName);
  try {
    return await new Promise<CryptoKey>((resolve, reject) => {
      const t = db.transaction(STORE, "readwrite");
      const s = t.objectStore(STORE);
      let out: CryptoKey = fresh;
      const g = s.get(PHANTOM_SEAL_KEY);
      g.onsuccess = () => {
        if (isSealKey(g.result)) out = g.result;
        else s.put(fresh, PHANTOM_SEAL_KEY);
      };
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

export async function loadPhantomSession(dbName?: string): Promise<StoredPhantomSession | null> {
  const raw = (await tx("readonly", (s) => s.get(PHANTOM_SESSION), dbName)) as unknown;
  return isStoredPhantomSession(raw) ? raw : null;
}

export async function deletePhantomSession(dbName?: string): Promise<void> {
  await tx("readwrite", (s) => s.delete(PHANTOM_SESSION), dbName);
}

/**
 * Phantom에 보내 놓고 응답을 기다리는 요청(이슈 #104). 페이지를 떠났다 돌아와도 이어 가려고 DEVICE_STORE에 둔다.
 * 비밀값은 없다(트랜잭션을 다시 만들 공개 값, 요청 nonce). 위임 키 서명은 두지 않는다(#117: 지갑이 먼저 서명하고 돌아온 뒤 위임 키가 서명한다).
 * 한 번에 하나만 두고, 처리하면 지운다. 새 요청은 이전 요청을 대체한다(#119, discardPhantomPending).
 */
const PHANTOM_PENDING = "phantom_pending";

export type PhantomPendingPurpose =
  | { kind: "connect" }
  | { kind: "disconnect" }
  | {
      kind: "phoenix-delegate";
      plan_kind: "delegate" | "revoke";
      flow_id: string;
      authority: string;
      trader_pda_index: number;
      new_position_authority: string;
      recent_blockhash: string;
    }
  | {
      kind: "phoenix-order";
      /** 서버가 준 승인 요청 원본(돌아와서 금고가 트랜잭션을 다시 만든다) */
      approval: unknown;
      recent_blockhash: string;
      slot: string;
      /**
       * 시작할 때 금고가 만든 주문 메시지(M)의 SHA-256(base64, 비밀값 아님). 돌아와서 다시 만든 M과 같아야 위임 키로 서명한다
       * (#117 리뷰 1회차: 예전에는 시작 때의 위임 키 서명이 이 고정 역할을 했다). 없으면(예전 기록) 쓰지 않는다
       */
      message_sha256?: string;
    }
  | {
      /**
       * Pacifica agent 키 등록·해지(#152): Phantom signMessage로 메인 지갑 서명을 받는다. 돌아와서 금고가 같은 값으로 메시지를 다시 만들어
       * 서명을 검증한다(받은 메시지를 믿지 않는다). timestamp는 시작할 때 메시지에 넣은 시각(ms, 유효 30초)
       */
      kind: "pacifica-agent";
      agent_kind: "bind" | "revoke";
      account: string;
      agent_wallet: string;
      timestamp: number;
    }
  | {
      /**
       * 계획 승인의 메인넷 수수료 SOL 보내기(#180): 메인 지갑(authority) → 이번 계획의 실행 키(to), System Program 이체 한 건.
       * 돌아와서 금고가 같은 값으로 메시지를 다시 만들어 돌아온 트랜잭션과 바이트로 대조하고, 계획 기록(plan/flow.ts planFeeSolCheck)과도 대조한다
       */
      kind: "plan-fee-sol";
      plan_id: string;
      run_id: string;
      authority: string;
      to: string;
      lamports: string;
      recent_blockhash: string;
    };

export interface PhantomPendingRequest {
  /** 요청 ID(redirect_link 쿼리·서버 중계 열쇠) */
  id: string;
  method: "connect" | "signTransaction" | "signMessage" | "disconnect";
  /** 이 요청을 보낸 Phantom 세션 id */
  session_id: string;
  /** 금고가 이 요청에 쓴 nonce(base58). connect는 null */
  request_nonce: string | null;
  /** 서버 중계에 등록했는지(iPhone 홈 화면 앱에서 Safari로 돌아오는 경우 받는다) */
  relayed: boolean;
  created_at: string;
  expires_at: string;
  purpose: PhantomPendingPurpose;
  /**
   * 마무리 뒤 "돌아가기"가 갈 금고 경로(#144: 주문 화면에서 Phoenix를 켜러 갔으면 같은 주문으로). 화면 이동에만 쓰고 서명·검사에는 쓰지 않는다.
   * 읽는 쪽이 모양(#/phoenix/<승인 ID> 또는 #/pacifica/<승인 ID>)을 다시 확인한다
   */
  return_to?: string;
  /** 받았지만 아직 쓰지 않은 응답(검사 전, 암호문). 사용자 결정 (다): 검사에서 떨어진 응답은 버리고 요청은 남긴다 */
  candidates?: unknown[];
}

export async function savePhantomPending(p: PhantomPendingRequest, dbName?: string): Promise<void> {
  await tx("readwrite", (s) => s.put(p, PHANTOM_PENDING), dbName, DEVICE_STORE);
}

export async function loadPhantomPending(dbName?: string): Promise<PhantomPendingRequest | null> {
  const raw = (await tx("readonly", (s) => s.get(PHANTOM_PENDING), dbName, DEVICE_STORE)) as PhantomPendingRequest | undefined;
  return raw && typeof raw.id === "string" && typeof raw.method === "string" && typeof raw.session_id === "string" && raw.purpose && typeof raw.purpose.kind === "string" ? raw : null;
}

export async function deletePhantomPending(dbName?: string): Promise<void> {
  await tx("readwrite", (s) => s.delete(PHANTOM_PENDING), dbName, DEVICE_STORE);
}

/**
 * 기다리는 요청을 1회만 가져간다: 한 readwrite 트랜잭션 안에서 id가 같을 때만 지우고 true. 다른 탭이 먼저 가져갔거나
 * 다른 요청이면 false(같은 저장소를 쓰는 두 탭이 같은 응답을 둘 다 쓰지 못하게)
 */
export async function claimPhantomPending(id: string, dbName?: string): Promise<boolean> {
  return deviceUpdate(dbName, [PHANTOM_PENDING], ([cur], s) => {
    if (!isPendingWithId(cur, id)) return false;
    s.delete(PHANTOM_PENDING);
    return true;
  });
}

/**
 * 한 DEVICE_STORE readwrite 트랜잭션 안에서 keys를 차례로 읽고 fn을 부른다. fn이 같은 트랜잭션에서 쓰고 지우므로
 * 다른 탭의 가져가기·만료 처리와 섞이지 않는다(읽고 쓰는 사이에 다른 트랜잭션이 끼지 않는다).
 */
async function deviceUpdate<T>(dbName: string | undefined, keys: string[], fn: (values: unknown[], s: IDBObjectStore) => T): Promise<T> {
  const db = await openDb(dbName);
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(DEVICE_STORE, "readwrite");
      const s = t.objectStore(DEVICE_STORE);
      const values: unknown[] = [];
      let out: T;
      const next = (i: number) => {
        if (i === keys.length) {
          try {
            out = fn(values, s);
          } catch (e) {
            t.abort();
            reject(e);
          }
          return;
        }
        const g = s.get(keys[i]!);
        g.onsuccess = () => {
          values.push(g.result);
          next(i + 1);
        };
      };
      next(0);
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

function isPendingWithId(v: unknown, id: string): v is PhantomPendingRequest {
  return !!v && typeof v === "object" && (v as { id?: unknown }).id === id;
}

/** 기다리는 요청에 모아 둘 수 있는 받은 응답 수(서버 맡기기 상한 5 + 바로 돌아온 1) */
export const PHANTOM_MAX_CANDIDATES = 6;

/**
 * 받은 응답(아직 검사 전)을 기다리는 요청에 붙여 둔다(사용자 결정 (다) 2026-12-07). 서버 중계는 받으면 지우므로,
 * 마무리 전에 앱이 꺼져도 다시 시도할 수 있게 금고에 둔다. 같은 값은 한 번만, 최대 PHANTOM_MAX_CANDIDATES개(오래된 것부터 버림).
 * 요청이 없거나 다른 요청이면 아무것도 하지 않고 null, 아니면 붙인 뒤의 요청.
 */
export async function addPhantomCandidates(id: string, add: readonly unknown[], dbName?: string): Promise<PhantomPendingRequest | null> {
  return deviceUpdate(dbName, [PHANTOM_PENDING], ([cur], s) => {
    if (!isPendingWithId(cur, id)) return null;
    const list = [...(cur.candidates ?? [])];
    for (const c of add) if (!list.some((x) => JSON.stringify(x) === JSON.stringify(c))) list.push(c);
    const next: PhantomPendingRequest = { ...cur, candidates: list.slice(-PHANTOM_MAX_CANDIDATES) };
    s.put(next, PHANTOM_PENDING);
    return next;
  });
}

/** 검사에서 떨어진 응답을 기다리는 요청에서 뺀다(요청은 남긴다). 요청이 없거나 다른 요청이면 아무것도 하지 않는다 */
export async function dropPhantomCandidates(id: string, drop: readonly unknown[], dbName?: string): Promise<void> {
  await deviceUpdate(dbName, [PHANTOM_PENDING], ([cur], s) => {
    if (!isPendingWithId(cur, id)) return;
    const gone = new Set(drop.map((x) => JSON.stringify(x)));
    s.put({ ...cur, candidates: (cur.candidates ?? []).filter((x) => !gone.has(JSON.stringify(x))) }, PHANTOM_PENDING);
  });
}

/**
 * 만료된 기다리는 요청을 지운다. 주문 요청이면 예약한 하루 사용량도 같은 트랜잭션에서 돌려준다
 * (사용자 결정 2026-12-07: "요청이 만료되면 예약한 하루 사용량을 돌려주세요").
 * 기록은 지우지 않고 금액만 0으로 둔다: 같은 승인 ID에 다시 서명하지 않는다는 1회 가드(flow.ts "이미 서명을 시도했습니다")는 남긴다(막는 쪽).
 * 금고는 기다리는 요청을 가져간(claim) 뒤에만 주문을 보내므로, 요청이 남아 있는 동안 그 주문은 보낸 적이 없다.
 * 또 만료(10분)는 주문 트랜잭션의 체인 유효 시간(약 1분)보다 길어, Phantom이 서명한 트랜잭션은 이미 체인에 들어갈 수 없다.
 * 만료되지 않았거나 다른 요청이면 아무것도 하지 않는다. 돌려준 승인 ID(주문이 아니면 null)와 지웠는지를 돌려준다.
 */
export async function expirePhantomPending(id: string, now: number, dbName?: string): Promise<{ expired: boolean; refunded: string | null }> {
  return deviceUpdate(dbName, [PHANTOM_PENDING, PHOENIX_LEDGER], ([cur, ledger], s) => {
    if (!isPendingWithId(cur, id) || !(Date.parse(cur.expires_at) <= now)) return { expired: false, refunded: null };
    return { expired: true, refunded: removePendingAndRefund(cur, ledger, s) };
  });
}

/**
 * 사용자가 기다리는 요청을 버린다(이슈 #119: "이 요청 버리기", 새 요청이 이전 요청을 대체). 만료 정리와 같은 규칙이다:
 * id가 같을 때만 한 DEVICE_STORE 트랜잭션에서 지우고, 주문이면 예약한 하루 사용량을 같은 트랜잭션에서 돌려준다(기록은 금액 0으로 남김).
 * 돌려줘도 안전한 이유는 만료 정리와 같다: 금고는 요청을 가져간(claim) 뒤에만 위임 키로 서명·전송하므로, 여기서 지웠으면 그 주문은 보낸 적도
 * 보낼 수도 없다(같은 트랜잭션 잠금이라 다른 창의 가져가기와 둘 중 하나만 이긴다). 다른 요청이거나 없으면 아무것도 하지 않는다.
 */
export async function discardPhantomPending(id: string, dbName?: string): Promise<{ discarded: boolean; refunded: string | null }> {
  return deviceUpdate(dbName, [PHANTOM_PENDING, PHOENIX_LEDGER], ([cur, ledger], s) => {
    if (!isPendingWithId(cur, id)) return { discarded: false, refunded: null };
    return { discarded: true, refunded: removePendingAndRefund(cur, ledger, s) };
  });
}

/** (deviceUpdate 안에서만) 기다리는 요청을 지우고, 주문이면 그 승인의 예약 금액을 0으로 둔다. 돌려준 승인 ID(없으면 null) */
function removePendingAndRefund(cur: PhantomPendingRequest, ledger: unknown, s: IDBObjectStore): string | null {
  s.delete(PHANTOM_PENDING);
  const p = cur.purpose;
  const approvalId = p.kind === "phoenix-order" && p.approval && typeof p.approval === "object" ? (p.approval as { approval_id?: unknown }).approval_id : undefined;
  if (typeof approvalId !== "string" || !Array.isArray(ledger)) return null;
  let refunded = false;
  const next = ledger.map((e) => {
    if (!(e && typeof e === "object" && (e as { approval_id?: unknown }).approval_id === approvalId)) return e;
    if ((e as { notional_micro?: unknown }).notional_micro !== "0") refunded = true;
    return { ...(e as object), notional_micro: "0" };
  });
  if (!refunded) return null;
  s.put(next, PHOENIX_LEDGER);
  return approvalId;
}

/** 이미 받은 Phantom 응답 nonce(최근 50개). 같은 응답을 다시 넣는 것을 막는다 */
const PHANTOM_SEEN_NONCES = "phantom_seen_nonces";

export async function loadPhantomSeenNonces(dbName?: string): Promise<string[]> {
  const raw = (await tx("readonly", (s) => s.get(PHANTOM_SEEN_NONCES), dbName, DEVICE_STORE)) as unknown;
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
}

export async function addPhantomSeenNonce(nonce: string, dbName?: string): Promise<void> {
  const list = (await loadPhantomSeenNonces(dbName)).filter((x) => x !== nonce);
  list.push(nonce);
  await tx("readwrite", (s) => s.put(list.slice(-50), PHANTOM_SEEN_NONCES), dbName, DEVICE_STORE);
}

export async function requestPersist(): Promise<boolean | null> {
  try {
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return null;
  }
}

export interface DeviceLink {
  serverOrigin: string;
  token: string;
  userHint: string;
  pairedAt: string;
}

export async function loadDevice(dbName?: string): Promise<DeviceLink | null> {
  const raw = (await tx("readonly", (s) => s.get("link"), dbName, DEVICE_STORE)) as DeviceLink | undefined;
  return raw && typeof raw.token === "string" && typeof raw.serverOrigin === "string" ? raw : null;
}

export async function saveDevice(link: DeviceLink, dbName?: string): Promise<void> {
  await tx("readwrite", (s) => s.put(link, "link"), dbName, DEVICE_STORE);
}

export async function deleteDevice(dbName?: string): Promise<void> {
  await tx("readwrite", (s) => s.delete("link"), dbName, DEVICE_STORE);
}

/**
 * 자동 아비트리지 계획 기록(#131, plan/state.ts PlanBook). 거래 전용 키·철회 비밀은 패스키 PRF로 암호화한 칸에만 있다.
 * 금고 패스키에 묶인 값이라 서명 키처럼 STORE에 두어 금고 삭제 때 함께 지운다. 모양 검사는 plan/state.ts가 한다.
 * 설정 화면의 금고 삭제는 살아 있을 수 있는 실행이 있으면 막는다(deleteRecord refuseIfPlan, plan/state.ts planBookBlocksDelete).
 */
const ARB_PLAN = "arb_plan";

export async function loadPlanBookRaw(dbName?: string): Promise<unknown> {
  return (await tx("readonly", (s) => s.get(ARB_PLAN), dbName)) as unknown;
}

export async function savePlanBookRaw(book: unknown, dbName?: string): Promise<void> {
  await tx("readwrite", (s) => s.put(book, ARB_PLAN), dbName);
}

/**
 * enclave 허용 측정값 목록 승인 기록(#156·#131, enclave/allowlist-approval.ts). 비밀은 아니지만 이 금고에서 사용자가 승인한 기록이라
 * 금고와 함께 지운다. 모양·되돌리기 검사는 allowlistState가 한다(읽을 수 없는 기록은 "승인 없음"이 아니라 거부).
 */
const ENCLAVE_ALLOWLIST_APPROVAL = "enclave_allowlist_approval";

export async function loadAllowlistApprovalRaw(dbName?: string): Promise<unknown> {
  return ((await tx("readonly", (s) => s.get(ENCLAVE_ALLOWLIST_APPROVAL), dbName)) as unknown) ?? null;
}

export async function saveAllowlistApprovalRaw(rec: unknown, dbName?: string): Promise<void> {
  await tx("readwrite", (s) => s.put(rec, ENCLAVE_ALLOWLIST_APPROVAL), dbName);
}
