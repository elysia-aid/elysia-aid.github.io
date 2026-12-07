import { addDecimal } from "@elysia-aid/shared";

/**
 * 금고 부가 하루 한도(설계 v2 D26)용 서명 기록. 이 기기에서 서명한 자산·수량·시각만 둔다(금액 외 내용 없음).
 * 금고 레코드와 따로 두어 기존 금고 DB 버전을 바꾸지 않는다. 최근 24시간보다 오래된 기록은 읽을 때 지운다.
 * 서명 직후(전송 전에) 기록한다: 서명된 요청은 서버가 보낼 수 있으므로 거래소 결과와 상관없이 쓴 것으로 센다(보수적).
 */
const DB_NAME = "aid-vault-usage";
const STORE = "usage";
export const WINDOW_MS = 24 * 3600_000;

export interface UsageEntry {
  at: number;
  asset: string;
  amount: string;
}

function openDb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { autoIncrement: true });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore<T>(mode: IDBTransactionMode, dbName: string, fn: (s: IDBObjectStore, done: (v: T) => void) => void): Promise<T> {
  const db = await openDb(dbName);
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      let out: T;
      fn(t.objectStore(STORE), (v) => (out = v));
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

export async function recordUsage(e: UsageEntry, dbName = DB_NAME): Promise<void> {
  await withStore<void>("readwrite", dbName, (s, done) => {
    s.add(e);
    done();
  });
}

/** 최근 24시간 자산별 합계. 오래된 기록은 지운다 */
export async function usedLast24h(now = Date.now(), dbName = DB_NAME): Promise<Record<string, string>> {
  return withStore<Record<string, string>>("readwrite", dbName, (s, done) => {
    const sums: Record<string, string> = {};
    const req = s.openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return done(sums);
      const v = c.value as UsageEntry;
      if (typeof v?.at !== "number" || v.at <= now - WINDOW_MS) c.delete();
      else if (v.at <= now) sums[v.asset] = addDecimal(sums[v.asset] ?? "0", v.amount);
      c.continue();
    };
  });
}
