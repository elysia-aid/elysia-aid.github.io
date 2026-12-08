/**
 * iOS 사전 확인용 진단(B2 #2 전): 추출 불가 HMAC CryptoKey를 IndexedDB에 저장했다가 다시 읽어 서명할 수 있는지,
 * 앱 종료·재부팅·며칠 뒤에도 남아 있는지 본다.
 * 실제 금고와 섞이지 않게 별도 DB(aid-diag)를 쓰고, 키는 공개된 더미 테스트 벡터만 쓴다. 서버 호출 없음.
 */
import { t } from "./i18n/index.js";

const DB_NAME = "aid-diag";
const STORE = "keys";
const KEY = "hmac";
const enc = new TextEncoder();

/** shared/test/vectors.ts 첫 벡터(legacy signQuery로 만든 기대값)와 같다. 더미 값이다. */
export const DIAG_VECTOR = {
  secret: "dummy-secret-not-a-real-key",
  query:
    "coin=USDT&netWork=ETH&address=0x000000000000000000000000000000000000dEaD&amount=10&withdrawOrderId=spike-0001&recvWindow=5000&timestamp=1700000000000",
  hex: "dd3693763bb30b8740df94d3f3b52604ff52f96cd625e3840ba1ddb772b21966",
};

export type CheckResult = { name: string; ok: boolean; detail: string };

interface StoredKey {
  key: CryptoKey;
  saved_at: string;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(req.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

function toHex(buf: ArrayBuffer): string {
  let s = "";
  for (const b of new Uint8Array(buf)) s += b.toString(16).padStart(2, "0");
  return s;
}

function errName(e: unknown): string {
  if (e instanceof DOMException) return `${e.name}: ${e.message}`;
  return e instanceof Error ? e.message : String(e);
}

async function check(results: CheckResult[], name: string, fn: () => Promise<string>): Promise<boolean> {
  try {
    results.push({ name, ok: true, detail: await fn() });
    return true;
  } catch (e) {
    results.push({ name, ok: false, detail: errName(e) });
    return false;
  }
}

async function signCheck(key: CryptoKey): Promise<string> {
  const hex = toHex(await crypto.subtle.sign("HMAC", key, enc.encode(DIAG_VECTOR.query)));
  if (hex !== DIAG_VECTOR.hex) throw new Error(t("set.dk.sigMismatch", { hex: hex.slice(0, 12) }));
  return t("set.dk.sigOk");
}

async function loadStored(): Promise<StoredKey> {
  const raw = (await tx("readonly", (s) => s.get(KEY))) as StoredKey | undefined | null;
  if (raw === undefined) throw new Error(t("set.dk.noStored"));
  if (raw === null || !(raw.key instanceof CryptoKey)) throw new Error(t("set.dk.notCryptoKey", { type: raw === null ? "null" : typeof raw?.key }));
  return raw;
}

/** 1~3단계: 새 키를 만들어 저장 → DB를 닫고 다시 열어 읽기 → 서명 → exportKey 거부 확인 */
export async function runStoreTest(): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  let key: CryptoKey | undefined;
  const imported = await check(results, "import", async () => {
    key = await crypto.subtle.importKey("raw", enc.encode(DIAG_VECTOR.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return `extractable=${key.extractable}`;
  });
  if (!imported || !key) return results;
  const k = key;
  const stored = await check(results, "store", async () => {
    await tx("readwrite", (s) => s.put({ key: k, saved_at: new Date().toISOString() } satisfies StoredKey, KEY));
    return t("set.dk.putOk");
  });
  if (!stored) return results;
  let loaded: CryptoKey | undefined;
  const read = await check(results, "read", async () => {
    loaded = (await loadStored()).key;
    if (loaded.extractable) throw new Error(t("set.dk.readExtractable"));
    return `CryptoKey, extractable=false, ${loaded.algorithm.name}`;
  });
  if (!read || !loaded) return results;
  const l = loaded;
  await check(results, "sign", () => signCheck(l));
  await check(results, "export", async () => {
    try {
      await crypto.subtle.exportKey("raw", l);
    } catch (e) {
      return t("set.dk.exportRefused", { name: e instanceof DOMException ? e.name : "error" });
    }
    throw new Error(t("set.dk.exportWorked"));
  });
  return results;
}

/** 4~5단계: 앱 종료·재부팅·며칠 뒤 저장된 키를 읽어 서명 */
export async function runRecheck(): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  let stored: StoredKey | undefined;
  const read = await check(results, "recheck-read", async () => {
    stored = await loadStored();
    const hours = (Date.now() - Date.parse(stored.saved_at)) / 3_600_000;
    return t("set.dk.savedAgo", { at: stored.saved_at, hours: hours.toFixed(1) });
  });
  if (read && stored) {
    const s = stored;
    await check(results, "recheck-sign", () => signCheck(s.key));
  }
  return results;
}

export async function clearDiag(): Promise<void> {
  await tx("readwrite", (s) => s.delete(KEY));
}

/** 테스터가 복사해 보낼 한 줄 */
export function summaryLine(results: CheckResult[], env: { standalone: boolean; persisted: string; ua: string; build: string }, now = new Date()): string {
  const items = results.map((r) => `${r.name}=${r.ok ? "OK" : `FAIL(${r.detail})`}`).join(" ");
  return `aid-diag-key | ${now.toISOString()} | build=${env.build} | home=${env.standalone} | persisted=${env.persisted} | ${items} | ${env.ua}`;
}
