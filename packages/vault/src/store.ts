import { VaultRecord } from "./envelope.js";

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
  if (!parsed.success) throw new Error("금고 레코드 형식이 올바르지 않습니다. 재등록이 필요합니다.");
  return parsed.data;
}

export async function saveRecord(record: VaultRecord, dbName?: string): Promise<void> {
  await tx("readwrite", (s) => s.put(VaultRecord.parse(record), KEY), dbName);
}

/**
 * 금고 삭제: 레코드와 모든 서명 키(주 키 + 추가 키, #42)를 함께 지운다.
 * 불변 조건: STORE("vault")에는 금고 레코드와 서명 키만 둔다. 다른 값은 DEVICE_STORE 등 별도 저장소에 둔다(여기 두면 금고 삭제 때 함께 지워진다).
 */
export async function deleteRecord(dbName?: string): Promise<void> {
  await tx("readwrite", (s) => s.clear(), dbName);
}

/**
 * 새 금고 저장(온보딩): 이전 금고의 레코드·서명 키(추가 키 포함)를 비우고, 새 주 키와 레코드를 한 트랜잭션으로 넣는다.
 * 재온보딩 때 이전 금고의 추가 키가 참조 없이 남지 않게 한다.
 */
export async function saveNewVault(record: VaultRecord, k: StoredSigningKey, dbName?: string): Promise<void> {
  if (k.key.extractable) throw new Error("실행 키는 추출 불가 키로만 저장합니다.");
  const valid = VaultRecord.parse(record);
  await tx("readwrite", (s) => (s.clear(), s.put(k, SIGNING_KEY), s.put(valid, KEY)), dbName);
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
  if (k.key.extractable) throw new Error("실행 키는 추출 불가 키로만 저장합니다.");
  await tx("readwrite", (s) => s.put(k, SIGNING_KEY), dbName);
}

/** 실행 키 교체: 새 키와 그 id를 봉인한 레코드를 한 트랜잭션으로 저장한다(중간에 끊겨도 둘이 어긋나지 않음). */
export async function saveRecordAndKey(record: VaultRecord, k: StoredSigningKey, dbName?: string): Promise<void> {
  if (k.key.extractable) throw new Error("실행 키는 추출 불가 키로만 저장합니다.");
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
  if (k.key.extractable) throw new Error("실행 키는 추출 불가 키로만 저장합니다.");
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
  if (k.key.extractable) throw new Error("실행 키는 추출 불가 키로만 저장합니다.");
  if (k.id === oldId) throw new Error("같은 키로는 교체할 수 없습니다.");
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
  if (k.privateKey.extractable) throw new Error("agent 키는 추출 불가 키로만 저장합니다.");
  if (k.network !== "testnet") throw new Error("agent 키는 테스트넷 전용입니다.");
  await tx("readwrite", (s) => s.put(k, PACIFICA_AGENT_KEY), dbName);
}

export async function loadPacificaAgentKey(dbName?: string): Promise<StoredPacificaAgentKey | null> {
  const raw = (await tx("readonly", (s) => s.get(PACIFICA_AGENT_KEY), dbName)) as StoredPacificaAgentKey | undefined;
  return raw && raw.privateKey instanceof CryptoKey && !raw.privateKey.extractable && typeof raw.publicKey === "string" && typeof raw.account === "string" && raw.network === "testnet" ? raw : null;
}

export async function deletePacificaAgentKey(dbName?: string): Promise<void> {
  await tx("readwrite", (s) => s.delete(PACIFICA_AGENT_KEY), dbName);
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
