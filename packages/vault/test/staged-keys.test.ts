import { describe, expect, it } from "vitest";
import { checkProbeBundle, MexcSigner, type KeyProbeBody, type KeyProbeResponse, type MexcProbeRequest, type MockKeyPermission } from "@elysia-aid/shared";
import { newPrfSalt, openVault, sealVault, vaultKeyPermissions, vaultKeys, type VaultPayload, type VaultRecord } from "../src/envelope.js";
import { loadExtraSigningKey, loadRecord, loadSigningKey, saveRecord, saveRecordReplaceExtraKey, saveSigningKey } from "../src/store.js";
import { newSigningKey } from "../src/signing-key.js";
import { openWithPrf } from "../src/session.js";
import { addKeyChecked, listVaultKeys, readPolicyForEdit, removeVaultKey, replaceVaultKey, setVaultKeyPurpose } from "../src/vault-edit.js";
import type { SendProbe } from "../src/key-probe.js";
import { COMBINED_KEY_NOTICE, nextStageHint, revokeSteps, TRADE_KEY_AS_COMBINED } from "../src/key-guide.js";
import { addKeyView, keyChanges, keyListView, replacementMockPermissions } from "../src/ui/key-perms.js";
import { registerPracticeReadKey, stepDefs } from "../src/ui/onboarding.js";
import { NoMockAccountError } from "../src/api.js";
import type { VaultKey } from "../src/envelope.js";
import { stage1HomeView } from "../src/ui/home.js";
import { b64u } from "../src/b64.js";

/**
 * 이슈 #45: 단계형 키 등록(조회 → 거래 → 출금)과 금고 키 관리(추가·교체·삭제, 폐기 안내).
 * 관리자 결정(2026-12-04): 1단계에는 금고를 만들지 않는다. 2단계 거래 키는 "합친 키"로 저장하고, 출금 권한이 있어도 막지 않는다.
 * 더미 값만 쓴다(mock- 접두어 키, 실제 거래소로는 아무것도 보내지 않는다).
 */

const prf = new Uint8Array(32).fill(5);
const meta = { created_at: "2026-12-04T00:00:00Z", origin: "https://vault.test", standalone: false, prf_via: "create" as const, access_key_hint: "mock…main" };
const base = {
  exchange: "mexc" as const,
  access_key: "mock-main-access-key-00001",
  address_book: [{ label: "테스트 지갑", netWork: "ETH", address: "0x000000000000000000000000000000000000dEaD" }],
  policy: { limits: { EL: "5000" }, symbols: [{ symbol: "ELUSDT", base: "EL", quote: "USDT" }] },
};
const seal = { user_id: "usr_test", credential_id: b64u(new Uint8Array([7, 8, 9])), meta };
const db = () => `aid-vault-staged-${Math.random()}`;
const NOW = new Date("2026-12-04T02:00:00Z");
const MAIN_SECRET = "dummy-main-secret-not-real";
const STEP_PERM = { account: "read", withdrawHistory: "read", tradeWrite: "trade", withdrawWrite: "withdraw" } as const;

/** 가짜 서버 + 가상 MEXC(#44 테스트와 같은 판정). 등록되지 않은 키는 서명 오류로 답한다 */
function fakeServer(keys: Record<string, { secret: string; perms: MockKeyPermission[] }>): SendProbe & { calls: KeyProbeBody[] } {
  const calls: KeyProbeBody[] = [];
  const send = async (b: KeyProbeBody): Promise<KeyProbeResponse> => {
    calls.push(b);
    expect(checkProbeBundle("mexc", b)).toEqual({ ok: true });
    const k = keys[b.access_key];
    const results: KeyProbeResponse["results"] = [];
    for (const r of b.requests as MexcProbeRequest[]) {
      if (!k || (await (await MexcSigner.fromSecret(k.secret)).sign(r.query)) !== r.signature) {
        results.push({ step: r.step, status: 400, body: { code: 700002, msg: "Signature for this request is not valid." } });
      } else if (!k.perms.includes(STEP_PERM[r.step])) results.push({ step: r.step, status: 400, body: { code: 700007, msg: "No permission to access the endpoint." } });
      else if (r.step === "tradeWrite") results.push({ step: r.step, status: 400, body: { code: -2011, msg: "Unknown order sent." } });
      else if (r.step === "withdrawWrite") results.push({ step: r.step, status: 400, body: { code: 22222, msg: "record does not exist" } });
      else results.push({ step: r.step, status: 200, body: {} });
    }
    return { results };
  };
  return Object.assign(send, { calls });
}

async function open2(r: VaultRecord): Promise<VaultPayload> {
  const p = await openVault(r, prf);
  if ("secret_key" in p) throw new Error("expected v2");
  return p;
}

/** 2단계까지 마친 금고와 같은 모양: 키 목록 없이 주 키 하나(= 합친 키) */
async function setupStage2(name: string) {
  const sk = await newSigningKey(MAIN_SECRET);
  const r = await sealVault({ ...base, signing_key_id: sk.id }, prf, { ...seal, prf_salt: newPrfSalt() });
  await saveSigningKey(sk, name);
  await saveRecord(r, name);
  return { r, primaryId: sk.id };
}

const WD = { accessKey: "mock-withdraw-access-key-01", secret: "dummy-withdraw-secret-not-real", hint: "mock…ey01" };
const TRADE2 = { accessKey: "mock-trade-access-key-0002", secret: "dummy-trade2-secret-not-real", hint: "mock…0002" };

describe("staged key registration (#45): vault key management", () => {
  it("stage 3: adding a withdraw key probes it before saving, stores the judgement, and withdrawals then pick that key", async () => {
    const name = db();
    const { r } = await setupStage2(name);
    const server = fakeServer({ [WD.accessKey]: { secret: WD.secret, perms: ["read", "withdraw"] } });
    const o = await addKeyChecked(r, prf, { purpose: "withdraw", ...WD }, server, name, NOW);
    expect(server.calls.map((c) => c.access_key)).toEqual([WD.accessKey]);
    expect(o.probeError).toBeUndefined();
    expect(o.check).toMatchObject({ permissions: { read: "yes", trade: "no", withdraw: "yes" }, source: "wallet_probe_via_server", checked_at: NOW.toISOString() });
    expect(o.fit.level).toBe("ok");
    expect(await loadRecord(name)).toEqual(o.record);
    const keys = vaultKeys(await open2(o.record), o.record.meta);
    expect(keys.map((k) => k.purpose)).toEqual(["combined", "withdraw"]);
    expect(o.keys).toEqual(keys);
    expect(o.primaryId).toBe(keys[0]!.signing_key_id);
    // 금고가 열리고(모든 키 확인), 출금 키가 들어 있다
    const opened = await openWithPrf(o.record, prf, name);
    expect(opened.keys.map((k) => [k.purpose, k.accessKey])).toEqual([["combined", base.access_key], ["withdraw", WD.accessKey]]);
  });

  it("the purpose check blocks a 'trade' purpose (no verified 'no withdraw' evidence yet) and nothing is saved", async () => {
    const name = db();
    const { r } = await setupStage2(name);
    const before = await loadRecord(name);
    // 서버가 "출금 권한 없음"이라고 답해도(안내용) 거래 키 용도의 근거가 되지 않는다(D39)
    const server = fakeServer({ [TRADE2.accessKey]: { secret: TRADE2.secret, perms: ["read", "trade"] } });
    await expect(addKeyChecked(r, prf, { purpose: "trade", ...TRADE2 }, server, name, NOW)).rejects.toThrow(/거래 키로 둘 수 없습니다/);
    expect(await loadRecord(name)).toEqual(before);
    expect(vaultKeys(await open2(before!), before!.meta)).toHaveLength(1);
  });

  it("a key with withdraw permission is not blocked as the trading (combined) key; it is treated as needing phone approval for every use (D38)", async () => {
    const name = db();
    // 1단계만 한 사용자는 금고가 없다. 여기서는 주 키를 출금 키로 둔 금고에 거래용 합친 키를 더하는 경우를 본다
    const sk = await newSigningKey(MAIN_SECRET);
    const r = await sealVault(
      { ...base, signing_key_id: sk.id, keys: [{ purpose: "withdraw", access_key: base.access_key, signing_key_id: sk.id, hint: "mock…main" }] },
      prf,
      { ...seal, prf_salt: newPrfSalt() },
    );
    await saveSigningKey(sk, name);
    await saveRecord(r, name);
    const all = { accessKey: "mock-all-perms-access-key-1", secret: "dummy-all-secret-not-real", hint: "mock…key1" };
    const server = fakeServer({ [all.accessKey]: { secret: all.secret, perms: ["read", "trade", "withdraw"] } });
    const o = await addKeyChecked(r, prf, { purpose: "combined", ...all }, server, name, NOW);
    expect(o.fit.level).toBe("ok");
    const added = o.keys.find((k) => k.access_key === all.accessKey)!;
    expect(vaultKeyPermissions(added).withdraw).toBe("yes");
  });

  it("a probe that fails does not stop the add: the key is saved without a judgement (all permissions assumed)", async () => {
    const name = db();
    const { r } = await setupStage2(name);
    const broken: SendProbe = async () => {
      throw new Error("server down");
    };
    const o = await addKeyChecked(r, prf, { purpose: "withdraw", ...WD }, broken, name, NOW);
    expect(o.probeError).toMatch(/server down/);
    expect(o.check).toBeUndefined();
    expect(o.keys[1]!.check).toBeUndefined();
    // 실제 키 모양(mock- 아님)은 탐침에 서명하지 않는다(#44): 보내지 않고 이유만 남긴다
    const name2 = db();
    const { r: r2 } = await setupStage2(name2);
    const spy = fakeServer({});
    const real = await addKeyChecked(r2, prf, { purpose: "withdraw", accessKey: "mx0-real-looking-key-0001", secret: "dummy", hint: "mx0-…0001" }, spy, name2, NOW);
    expect(spy.calls).toEqual([]);
    expect(real.probeError).toBeTruthy();
  });

  it("replacing an extra key swaps its stored slot in one go; purpose is kept and the old judgement is replaced", async () => {
    const name = db();
    const { r } = await setupStage2(name);
    const added = await addKeyChecked(r, prf, { purpose: "withdraw", ...WD }, fakeServer({ [WD.accessKey]: { secret: WD.secret, perms: ["read", "withdraw"] } }), name, NOW);
    const oldId = added.keys[1]!.signing_key_id;
    const next = { accessKey: "mock-withdraw-access-key-02", secret: "dummy-withdraw2-secret-not-real", hint: "mock…ey02" };
    const o = await replaceVaultKey(added.record, prf, oldId, next, fakeServer({ [next.accessKey]: { secret: next.secret, perms: ["withdraw"] } }), name, NOW);
    expect(o.keys.map((k) => [k.purpose, k.access_key])).toEqual([["combined", base.access_key], ["withdraw", next.accessKey]]);
    expect(o.keys[1]!.check?.permissions).toEqual({ read: "no", trade: "no", withdraw: "yes" });
    expect(await loadExtraSigningKey(oldId, name)).toBeNull();
    expect(await loadExtraSigningKey(o.keys[1]!.signing_key_id, name)).not.toBeNull();
    const opened = await openWithPrf(o.record, prf, name);
    expect(opened.keys.map((k) => k.accessKey)).toEqual([base.access_key, next.accessKey]);
    // 이미 있는 access key로는 교체하지 않는다
    await expect(replaceVaultKey(o.record, prf, o.keys[1]!.signing_key_id, { accessKey: base.access_key, secret: "x", hint: "h" }, undefined, name, NOW)).rejects.toThrow(/이미 등록된 키/);
  });

  it("replacing the primary key updates the record's key, hint and rotation time, and the vault signs with the new key", async () => {
    const name = db();
    const { r, primaryId } = await setupStage2(name);
    const next = { accessKey: "mock-new-primary-access-01", secret: "dummy-new-primary-secret", hint: "mock…ss01" };
    const o = await replaceVaultKey(r, prf, primaryId, next, undefined, name, NOW);
    const p = await open2(o.record);
    expect(p.access_key).toBe(next.accessKey);
    expect(p.signing_key_id).not.toBe(primaryId);
    expect(o.primaryId).toBe(p.signing_key_id);
    expect(o.record.meta).toMatchObject({ access_key_hint: next.hint, key_rotated_at: NOW.toISOString() });
    expect((await loadSigningKey(name))!.id).toBe(p.signing_key_id);
    // 용도(합친 키)는 그대로, 판정은 없음(새 키는 확인 전)
    expect(o.keys).toEqual([{ purpose: "combined", access_key: next.accessKey, signing_key_id: p.signing_key_id, hint: next.hint }]);
    const opened = await openWithPrf(o.record, prf, name);
    const q = "symbol=ELUSDT&side=BUY&type=MARKET&quoteOrderQty=10&timestamp=1";
    expect(await opened.keys[0]!.signer.sign(q)).toBe(await (await MexcSigner.fromSecret(next.secret)).sign(q));
  });

  it("replacing a key whose purpose the new key does not fit (a 'trade' key with no verified evidence) saves nothing", async () => {
    const name = db();
    const sk = await newSigningKey(MAIN_SECRET);
    const r = await sealVault(
      { ...base, signing_key_id: sk.id, keys: [{ purpose: "trade", access_key: base.access_key, signing_key_id: sk.id, hint: "mock…main" }] },
      prf,
      { ...seal, prf_salt: newPrfSalt() },
    );
    await saveSigningKey(sk, name);
    await saveRecord(r, name);
    const next = { accessKey: "mock-blocked-replace-key-01", secret: "dummy-blocked-secret", hint: "mock…ey01" };
    await expect(replaceVaultKey(r, prf, sk.id, next, undefined, name, NOW)).rejects.toThrow(/거래 키로 둘 수 없습니다/);
    expect(await loadRecord(name)).toEqual(r);
    expect((await loadSigningKey(name))!.id).toBe(sk.id);
  });

  it("a vault whose extra key slot is missing can be listed and its policy read from the edit screen, then repaired by removing that key (#54 note)", async () => {
    const name = db();
    const { r } = await setupStage2(name);
    const added = await addKeyChecked(r, prf, { purpose: "withdraw", ...WD }, undefined, name, NOW);
    const lostId = added.keys[1]!.signing_key_id;
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => {
        const t = req.result.transaction("vault", "readwrite");
        t.objectStore("vault").delete(`signing_key:${lostId}`);
        t.oncomplete = () => (req.result.close(), resolve());
        t.onerror = () => reject(t.error);
      };
      req.onerror = () => reject(req.error);
    });
    await expect(openWithPrf(added.record, prf, name)).rejects.toThrow(/실행 키를 찾을 수 없습니다/);
    const list = await listVaultKeys(added.record, prf, name);
    expect(list.keys.map((k) => k.signing_key_id)).toContain(lostId);
    expect((await readPolicyForEdit(added.record, prf, name)).policy.limits).toEqual({ EL: "5000" });
    const fixed = await removeVaultKey(list.record, prf, lostId, name);
    expect((await openWithPrf(fixed, prf, name)).keys).toHaveLength(1);
  });

  it("changing a purpose returns the new key list so the screen redraws the title (#55 note)", async () => {
    const name = db();
    const { r } = await setupStage2(name);
    const added = await addKeyChecked(r, prf, { purpose: "withdraw", ...WD }, undefined, name, NOW);
    // 합친 키 → 출금 키는 이미 출금 키가 있어 막히고, 출금 키 → 합친 키 자리 비우기는 같은 용도 검사로 막힌다
    await expect(setVaultKeyPurpose(added.record, prf, added.keys[1]!.signing_key_id, "combined", name)).rejects.toThrow(/같은 용도/);
    const removed = await removeVaultKey(added.record, prf, added.keys[1]!.signing_key_id, name);
    const changed = await setVaultKeyPurpose(removed, prf, added.primaryId, "withdraw", name);
    expect(changed.keys.map((k) => k.purpose)).toEqual(["withdraw"]);
    expect(changed.primaryId).toBe(added.primaryId);
  });

  it("store: replacing an extra key with the same id is refused", async () => {
    const name = db();
    const { r } = await setupStage2(name);
    const sk = await newSigningKey("dummy-x", NOW);
    await expect(saveRecordReplaceExtraKey(r, sk, sk.id, name)).rejects.toThrow(/같은 키/);
  });
});

/** 가짜 서버 api: 연습용 키 등록·삭제 호출을 기록한다. removeFails면 삭제가 실패한다 */
function fakeKeyApi(opts: { removeFails?: boolean } = {}) {
  const calls: { op: "register" | "remove"; accessKey: string; addKey?: boolean; permissions?: MockKeyPermission[] }[] = [];
  const api = {
    async registerMockAccount(accessKey: string, _secret: string, o: { addKey?: boolean; permissions?: MockKeyPermission[] } = {}) {
      calls.push({ op: "register", accessKey, ...(o.addKey ? { addKey: true } : {}), ...(o.permissions ? { permissions: o.permissions } : {}) });
    },
    async removeMockKey(accessKey: string) {
      calls.push({ op: "remove", accessKey });
      if (opts.removeFails) throw new Error("서버 오류 500");
    },
  };
  return { api, calls };
}

describe("staged key registration (#45): key management actions (practice keys on the simulated exchange)", () => {
  /** 화면 상태(현재 레코드·키 목록)를 흉내 낸다. prfFails면 생체 인증이 취소된다 */
  async function setup(opts: { removeFails?: boolean } = {}) {
    const name = db();
    const { r, primaryId } = await setupStage2(name);
    let record = r;
    let keys = vaultKeys(await open2(r), r.meta);
    const { api, calls } = fakeKeyApi(opts);
    let prfFails = false;
    const ops = keyChanges({
      api,
      server: true,
      mock: true,
      getRecord: () => record,
      prf: async () => {
        if (prfFails) throw new Error("생체 인증을 취소했습니다");
        return prf;
      },
      keys: () => keys,
      dbName: name,
    });
    const apply = (l: { list: { record: VaultRecord; keys: VaultKey[] } }) => {
      record = l.list.record;
      keys = l.list.keys;
    };
    return { name, ops, calls, apply, primaryId, cancelPrf: (v: boolean) => (prfFails = v), record: () => record, keys: () => keys };
  }

  it("add: the practice key is attached to the simulated account first, then sealed; a cancelled save removes it again", async () => {
    const s = await setup();
    s.cancelPrf(true);
    await expect(s.ops.add("withdraw", { mockPermissions: ["read", "withdraw"] })).rejects.toThrow(/취소/);
    expect(s.calls.map((c) => c.op)).toEqual(["register", "remove"]);
    expect(s.calls[1]!.accessKey).toBe(s.calls[0]!.accessKey);
    expect(s.calls[0]).toMatchObject({ addKey: true, permissions: ["read", "withdraw"] });
    expect(await loadRecord(s.name)).toEqual(s.record());
    s.cancelPrf(false);
    const ok = await s.ops.add("withdraw", { mockPermissions: ["read", "withdraw"] });
    s.apply(ok);
    expect(ok.list.keys.map((k) => k.purpose)).toEqual(["combined", "withdraw"]);
    expect(s.calls.filter((c) => c.op === "remove")).toHaveLength(1);
  });

  it("add: a view-only key, a second trading key and a second key of the same purpose are refused before anything is sent", async () => {
    const s = await setup();
    await expect(s.ops.add("withdraw", { mockPermissions: ["read"] })).rejects.toThrow(/조회만 되는 키/);
    await expect(s.ops.add("trade", { mockPermissions: ["read", "trade"] })).rejects.toThrow(/합친 키가 이미 있습니다/);
    s.apply(await s.ops.add("withdraw", { mockPermissions: ["read", "withdraw"] }));
    const before = s.calls.length;
    await expect(s.ops.add("withdraw", { mockPermissions: ["withdraw"] })).rejects.toThrow(/같은 용도/);
    expect(s.calls.length).toBe(before);
    expect(s.calls.filter((c) => c.op === "register")).toHaveLength(1);
  });

  it("replace: the new practice key is attached, the vault switches to it, then the old key is removed from the simulated account", async () => {
    const s = await setup();
    const old = s.keys()[0]!;
    const r = await s.ops.replace(old, null);
    s.apply(r);
    expect(s.calls.map((c) => c.op)).toEqual(["register", "remove"]);
    expect(s.calls[1]!.accessKey).toBe(old.access_key);
    expect(r.list.keys[0]!.access_key).toBe(s.calls[0]!.accessKey);
    expect(r.text).toMatch(/^교체했습니다/);
    // 판정 없는 합친 키 → 모든 권한(합친 키는 원래 거래·출금 둘 다에 쓴다)
    expect(s.calls[0]!.permissions).toBeUndefined();
  });

  it("replace: if removing the old key fails the vault change stays and the screen says so; if the save fails the new key is removed instead", async () => {
    const s = await setup({ removeFails: true });
    const old = s.keys()[0]!;
    const r = await s.ops.replace(old, null);
    expect(r.text).toContain("가상거래소에서 이전 키는 지우지 못했습니다");
    expect(await loadRecord(s.name)).toEqual(r.list.record);
    s.apply(r);
    const t = await setup();
    t.cancelPrf(true);
    const tOld = t.keys()[0]!;
    await expect(t.ops.replace(tOld, null)).rejects.toThrow(/취소/);
    expect(t.calls.map((c) => c.op)).toEqual(["register", "remove"]);
    expect(t.calls[1]!.accessKey).toBe(t.calls[0]!.accessKey);
    expect(t.calls[1]!.accessKey).not.toBe(tOld.access_key);
  });

  it("remove: the key leaves the vault and the simulated account", async () => {
    const s = await setup();
    s.apply(await s.ops.add("withdraw", { mockPermissions: ["read", "withdraw"] }));
    const wd = s.keys()[1]!;
    const r = await s.ops.remove(wd, s.primaryId);
    expect(r.list.keys.map((k) => k.purpose)).toEqual(["combined"]);
    expect(s.calls.at(-1)).toEqual({ op: "remove", accessKey: wd.access_key });
    expect((await openWithPrf(r.list.record, prf, s.name)).keys).toHaveLength(1);
  });

  it("replacement permissions never widen: kept from the judgement, else the purpose's default", () => {
    const check = (read: "yes" | "no", trade: "yes" | "no", withdraw: "yes" | "no") => ({ permissions: { read, trade, withdraw }, checked_at: "2026-12-04T00:00:00Z", source: "wallet_probe_via_server" as const });
    expect(replacementMockPermissions({ purpose: "withdraw" })).toEqual(["read", "withdraw"]);
    expect(replacementMockPermissions({ purpose: "trade" })).toEqual(["read", "trade"]);
    expect(replacementMockPermissions({ purpose: "combined" })).toBeUndefined();
    expect(replacementMockPermissions({ purpose: "combined", check: check("yes", "yes", "no") })).toEqual(["read", "trade"]);
    expect(replacementMockPermissions({ purpose: "withdraw", check: check("no", "no", "no") })).toEqual(["read", "withdraw"]);
    expect(replacementMockPermissions({ purpose: "combined", check: check("yes", "no", "no") })).toEqual(["read", "trade"]);
  });
});

describe("staged key registration (#45): stage-1 practice read key", () => {
  const readOk = async () => ({ ok: true as const, status: { registered: true } }) as never;
  it("attaches to an existing simulated account; creates the account only when the server says there is none", async () => {
    const calls: { addKey: boolean }[] = [];
    let hasAccount = true;
    const api = {
      async registerMockAccount(_a: string, _s: string, o: { addKey?: boolean } = {}) {
        calls.push({ addKey: !!o.addKey });
        if (o.addKey && !hasAccount) throw new NoMockAccountError();
      },
      putReadKey: readOk,
    };
    await registerPracticeReadKey(api, { accessKey: "mock-read-key-000000001", secret: "x" });
    expect(calls).toEqual([{ addKey: true }]);
    hasAccount = false;
    calls.length = 0;
    await registerPracticeReadKey(api, { accessKey: "mock-read-key-000000002", secret: "x" });
    expect(calls).toEqual([{ addKey: true }, { addKey: false }]);
  });

  it("any other refusal (for example too many keys) is shown, and the account is never rebuilt", async () => {
    const calls: { addKey: boolean }[] = [];
    const api = {
      async registerMockAccount(_a: string, _s: string, o: { addKey?: boolean } = {}) {
        calls.push({ addKey: !!o.addKey });
        throw new Error("서버 오류 409");
      },
      putReadKey: readOk,
    };
    await expect(registerPracticeReadKey(api, { accessKey: "mock-read-key-000000003", secret: "x" })).rejects.toThrow("서버 오류 409");
    expect(calls).toEqual([{ addKey: true }]);
  });
});

describe("staged key registration (#45): screens", () => {
  it("server-mode registration order is read key → address book → trade key → limits → save; demo has no read-key step", () => {
    expect(stepDefs(true, true, "upbit", "가상거래소(테스트)").map((d) => d.id)).toEqual(["home", "account", "read", "address", "key", "policy", "save"]);
    expect(stepDefs(false, true, "upbit", "가상거래소(테스트)").map((d) => d.id)).toEqual(["home", "account", "address", "key", "policy", "save"]);
    expect(stepDefs(true, false, "mexc").find((d) => d.id === "key")!.does).toContain("거래 권한만 켠 키를 권장");
  });

  it("adding a trading key shows the composition C·D notice only when withdraw is also chosen (D38), and never blocks it", () => {
    const view = addKeyView({ venue: "mexc", mock: true });
    const role = view.querySelector<HTMLSelectElement>("select")!;
    role.value = "trade";
    role.dispatchEvent(new Event("change"));
    const notice = [...view.querySelectorAll<HTMLElement>("p.warn")].find((p) => p.textContent === COMBINED_KEY_NOTICE)!;
    expect(notice.hidden).toBe(true);
    expect(view.textContent).toContain(TRADE_KEY_AS_COMBINED);
    const wd = view.querySelector<HTMLInputElement>("#mock-perm-withdraw")!;
    expect(wd.checked).toBe(false);
    wd.checked = true;
    wd.dispatchEvent(new Event("change"));
    expect(notice.hidden).toBe(false);
    // 버튼은 그대로 쓸 수 있다(막지 않음)
    expect(view.querySelector<HTMLButtonElement>("button")!.disabled).toBe(false);
    // 실제 거래소 입력: "출금 권한도 켰습니다"를 고르면 같은 안내
    const real = addKeyView({ venue: "mexc", mock: false });
    const sel = real.querySelector<HTMLSelectElement>("select")!;
    sel.value = "trade";
    sel.dispatchEvent(new Event("change"));
    const box = real.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    const n2 = [...real.querySelectorAll<HTMLElement>("p.warn")].find((p) => p.textContent === COMBINED_KEY_NOTICE)!;
    box.checked = true;
    box.dispatchEvent(new Event("change"));
    expect(n2.hidden).toBe(false);
  });

  it("the key list shows what each key can and cannot do, that it is guidance via the server, how to revoke it, and the next stage", () => {
    const keys = [
      {
        purpose: "combined" as const,
        access_key: "mock-a",
        signing_key_id: "key-id-a-0000000001",
        hint: "mock…aaaa",
        check: { permissions: { read: "yes", trade: "yes", withdraw: "no" } as const, checked_at: "2026-12-04T00:00:00Z", source: "wallet_probe_via_server" as const },
      },
    ];
    const el = keyListView({ keys, primaryId: "key-id-a-0000000001" }, { venue: "mexc", mock: false });
    const text = el.textContent ?? "";
    expect(text).toContain("할 수 있는 일");
    expect(text).toContain("할 수 없는 일: 거래소 밖으로 출금");
    expect(text).toContain("서버를 거쳐 확인한 결과입니다");
    expect(text).toContain("MEXC → 프로필 → API 관리");
    expect(text).toContain("주 키");
    expect(text).toContain(nextStageHint(["combined"])!);
    // 주 키에는 지우기 버튼이 없다(교체만)
    expect([...el.querySelectorAll("button")].some((b) => b.textContent?.includes("금고에서 지우기"))).toBe(false);
    expect(nextStageHint(["combined", "withdraw"])).toBeNull();
  });

  it("revoke guidance: practice keys have nothing to delete at an exchange; real MEXC keys point to API management", () => {
    expect(revokeSteps("upbit", true).join(" ")).toContain("가상거래소에서도 함께 지웁니다");
    expect(revokeSteps("mexc", true).join(" ")).not.toContain("MEXC");
    expect(revokeSteps("mexc", false)[0]).toContain("API 관리");
  });

  it("stage-1 home (account linked, no vault) leads to stage 2 for the server's venue", () => {
    const routes: string[] = [];
    const root = document.createElement("div");
    root.append(...stage1HomeView((r) => routes.push(r), "upbit", false));
    root.querySelector<HTMLButtonElement>("#start-stage2")!.click();
    expect(routes).toEqual(["#/onboarding/upbit"]);
    expect(root.textContent).toContain("1단계");
  });
});
