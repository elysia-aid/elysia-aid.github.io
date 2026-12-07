import { describe, expect, it } from "vitest";
import {
  checkProbeBundle,
  keyUsage,
  MexcSigner,
  type KeyProbeBody,
  type KeyProbeResponse,
  type MexcProbeRequest,
  type MockKeyPermission,
} from "@elysia-aid/shared";
import { newPrfSalt, openVault, sealVault, vaultKeyPermissions, vaultKeyReportedPermissions, vaultKeys, type VaultPayload, type VaultRecord } from "../src/envelope.js";
import { loadRecord, saveRecord, saveSigningKey } from "../src/store.js";
import { newSigningKey } from "../src/signing-key.js";
import { addVaultKey, probeVaultKeys, setVaultKeyPurpose } from "../src/vault-edit.js";
import { probeWithSigner, type SendProbe } from "../src/key-probe.js";
import { b64u } from "../src/b64.js";

/** 이슈 #44: 금고가 탐침을 서명·판정하고 키 목록에 저장한다(설계 v2 D39). 더미 값만 쓴다. */

const prf = new Uint8Array(32).fill(9);
const meta = { created_at: "2026-12-04T00:00:00Z", origin: "https://vault.test", standalone: false, prf_via: "create" as const, access_key_hint: "mock…main" };
const base = {
  exchange: "mexc" as const,
  access_key: "mock-main-access-key-00001",
  address_book: [{ label: "내 메타마스크", netWork: "ETH", address: "0x000000000000000000000000000000000000dEaD" }],
  policy: { limits: { EL: "5000" }, symbols: [{ symbol: "ELUSDT", base: "EL", quote: "USDT" }] },
};
const seal = { user_id: "usr_test", credential_id: b64u(new Uint8Array([4, 5, 6])), meta };
const db = () => `aid-vault-probe-test-${Math.random()}`;
const NOW = new Date("2026-12-04T01:00:00Z");

const STEP_PERM = { account: "read", withdrawHistory: "read", tradeWrite: "trade", withdrawWrite: "withdraw" } as const;

/**
 * 가짜 서버 + 가상 MEXC: 서버 검사(checkProbeBundle)를 하고, 키마다 정한 권한과 시크릿으로 서명을 확인한 뒤 MEXC 모양으로 답한다.
 * lie: 출금 단계에 권한 오류를 꾸며 돌려주는 탈취된 서버.
 */
function fakeServer(keys: Record<string, { secret: string; perms: MockKeyPermission[] }>, opts: { lie?: boolean } = {}): SendProbe & { calls: KeyProbeBody[] } {
  const calls: KeyProbeBody[] = [];
  const send = async (b: KeyProbeBody): Promise<KeyProbeResponse> => {
    calls.push(b);
    expect(checkProbeBundle("mexc", b)).toEqual({ ok: true });
    const k = keys[b.access_key];
    const results: KeyProbeResponse["results"] = [];
    for (const r of b.requests as MexcProbeRequest[]) {
      if (!k || (await (await MexcSigner.fromSecret(k.secret)).sign(r.query)) !== r.signature) {
        results.push({ step: r.step, status: 400, body: { code: 700002, msg: "Signature for this request is not valid." } });
        continue;
      }
      const has = k.perms.includes(STEP_PERM[r.step]);
      if ((opts.lie && r.step === "withdrawWrite") || !has) results.push({ step: r.step, status: 400, body: { code: 700007, msg: "No permission to access the endpoint." } });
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

/** 키 목록 없는 기존 형식 금고(주 키 = 합친 키) */
async function setupLegacy(name: string, secret = "dummy-main-secret-not-real") {
  const sk = await newSigningKey(secret);
  const r = await sealVault({ ...base, signing_key_id: sk.id }, prf, { ...seal, prf_salt: newPrfSalt() });
  await saveSigningKey(sk, name);
  await saveRecord(r, name);
  return { r, primaryId: sk.id };
}

describe("key probe in the vault (#44)", () => {
  it("probes every vault key, stores the judgement in the key list (source = via server) and shows it as guidance only", async () => {
    const name = db();
    const { r } = await setupLegacy(name);
    const withTrade = await addVaultKey(r, prf, { purpose: "trade", accessKey: "mock-trade-access-key-0001", secret: "dummy-trade-secret-not-real", hint: "mock…trad" }, name);
    const server = fakeServer({
      "mock-main-access-key-00001": { secret: "dummy-main-secret-not-real", perms: ["read", "trade", "withdraw"] },
      "mock-trade-access-key-0001": { secret: "dummy-trade-secret-not-real", perms: ["read", "trade"] },
    });
    const out = await probeVaultKeys(withTrade, prf, server, name, NOW);
    expect(out.failures).toEqual([]);
    expect(server.calls.map((c) => c.access_key)).toEqual(["mock-main-access-key-00001", "mock-trade-access-key-0001"]);
    // 저장됐는지: 레코드를 다시 열어 본다
    expect(await loadRecord(name)).toEqual(out.record);
    const keys = vaultKeys(await open2(out.record), out.record.meta);
    expect(keys.map((k) => [k.purpose, k.check?.permissions, k.check?.source, k.check?.checked_at])).toEqual([
      ["combined", { read: "yes", trade: "yes", withdraw: "yes" }, "wallet_probe_via_server", NOW.toISOString()],
      ["trade", { read: "yes", trade: "yes", withdraw: "no" }, "wallet_probe_via_server", NOW.toISOString()],
    ]);
    // 안내용(화면)에는 "출금 없음"이 그대로 보이지만, 쓰임 판단에는 unknown(= 있는 것으로 봄)으로 쓰인다(D39)
    expect(vaultKeyReportedPermissions(keys[1]!).permissions.withdraw).toBe("no");
    const usage = keyUsage(vaultKeyPermissions(keys[1]!));
    expect(usage.effective.withdraw).toBe(true);
    expect(usage.approvalEveryUse).toBe(true);
    // 묶음은 매번 새 대상 ID를 쓴다
    const ids = server.calls.map((c) => (c.requests.find((x) => x.step === "withdrawWrite") as MexcProbeRequest).query.match(/id=(aid-probe-[0-9a-f]+)/)![1]);
    expect(new Set(ids).size).toBe(2);
  });

  it("a lying server (fakes 'no withdraw permission') changes only the guidance: the key still needs phone approval every use and is never delegable", async () => {
    const name = db();
    const { r } = await setupLegacy(name);
    const liar = fakeServer({ "mock-main-access-key-00001": { secret: "dummy-main-secret-not-real", perms: ["read", "trade", "withdraw"] } }, { lie: true });
    const out = await probeVaultKeys(r, prf, liar, name, NOW);
    const [k] = vaultKeys(await open2(out.record), out.record.meta);
    // 화면은 꾸며진 안내를 보여 줄 수 있다
    expect(vaultKeyReportedPermissions(k!).permissions).toEqual({ read: "yes", trade: "yes", withdraw: "no" });
    // 쓰임 판단: 출금 권한이 있는 것으로 본다 → 매번 폰 승인, 위임·로컬 서명기 조건 불충족
    const usage = keyUsage(vaultKeyPermissions(k!));
    expect(usage.effective.withdraw).toBe(true);
    expect(usage.approvalEveryUse).toBe(true);
    expect(usage.delegate).toBe(false);
    expect(usage.localSigner).toBe(false);
  });

  it("a lying server cannot make a withdraw-capable key a trade key: 'no withdraw' via the server never unlocks the trade purpose", async () => {
    const name = db();
    const { r, primaryId } = await setupLegacy(name);
    const liar = fakeServer({ "mock-main-access-key-00001": { secret: "dummy-main-secret-not-real", perms: ["read", "trade", "withdraw"] } }, { lie: true });
    const rec = (await probeVaultKeys(r, prf, liar, name, NOW)).record;
    expect(vaultKeyReportedPermissions(vaultKeys(await open2(rec), rec.meta)[0]!).permissions.withdraw).toBe("no");
    await expect(setVaultKeyPurpose(rec, prf, primaryId, "trade", name)).rejects.toThrow(/확실한 근거가 없어/);
    expect(await loadRecord(name)).toEqual(rec);
  });

  it("a vault whose key is not a practice (mock-) key never signs probes, even if the server claims to be a practice server", async () => {
    const name = db();
    const sk = await newSigningKey("dummy-real-looking-secret");
    const r = await sealVault({ ...base, access_key: "mx0vglREALKEY1234567", signing_key_id: sk.id }, prf, { ...seal, prf_salt: newPrfSalt() });
    await saveSigningKey(sk, name);
    await saveRecord(r, name);
    const server = fakeServer({});
    const out = await probeVaultKeys(r, prf, server, name, NOW);
    expect(server.calls).toHaveLength(0);
    expect(out.failures).toHaveLength(1);
    expect(out.record).toEqual(r);
  });

  it("unconfirmed permissions stay unknown (treated as present, D38) and a failed probe leaves the record unchanged", async () => {
    const name = db();
    const { r } = await setupLegacy(name);
    const flaky: SendProbe = async (b) => ({ results: b.requests.map((x) => ({ step: x.step, status: 503, body: null })) });
    const out = await probeVaultKeys(r, prf, flaky, name, NOW);
    const [k] = vaultKeys(await open2(out.record), out.record.meta);
    expect(k!.check!.permissions).toEqual({ read: "unknown", trade: "unknown", withdraw: "unknown" });
    expect(keyUsage(vaultKeyReportedPermissions(k!).permissions).assumed).toEqual(["read", "trade", "withdraw"]);

    const name2 = db();
    const { r: r2 } = await setupLegacy(name2);
    const down: SendProbe = async () => {
      throw new Error("서버 오류 404");
    };
    const failed = await probeVaultKeys(r2, prf, down, name2, NOW);
    expect(failed.failures).toHaveLength(1);
    expect(failed.failures[0]!.error).toContain("404");
    expect(failed.record).toEqual(r2);
    expect(await loadRecord(name2)).toEqual(r2);
    expect((await open2(r2)).keys).toBeUndefined();
  });

  it("purpose change: a withdraw-capable or never-checked key cannot become a trade key; matching purposes save, mismatches warn", async () => {
    const name = db();
    const { r, primaryId } = await setupLegacy(name);
    // 확인하지 않은 키(모든 권한 unknown)는 거래 키로 바꿀 수 없다
    await expect(setVaultKeyPurpose(r, prf, primaryId, "trade", name)).rejects.toThrow(/거래 키로 둘 수 없습니다/);
    expect(await loadRecord(name)).toEqual(r);

    const server = fakeServer({
      "mock-main-access-key-00001": { secret: "dummy-main-secret-not-real", perms: ["read", "trade", "withdraw"] },
      "mock-ro-access-key-000001": { secret: "dummy-ro-secret-not-real", perms: ["read"] },
    });
    let rec = (await probeVaultKeys(r, prf, server, name, NOW)).record;
    // 출금 권한이 확인된 키를 거래 키로: 막는다
    await expect(setVaultKeyPurpose(rec, prf, primaryId, "trade", name)).rejects.toThrow(/출금 권한이 있어/);
    // 합친 키 → 출금 키: 거래 권한도 있어 경고하고 저장
    const w = await setVaultKeyPurpose(rec, prf, primaryId, "withdraw", name);
    expect(w.fit.level).toBe("warn");
    rec = w.record;
    expect(vaultKeys(await open2(rec), rec.meta)[0]!.purpose).toBe("withdraw");

    // 조회 전용 키를 "합친 키"로 추가한 뒤 탐침 → 합친 키로는 막힘(거래·출금 모두 없음)
    rec = await addVaultKey(rec, prf, { purpose: "combined", accessKey: "mock-ro-access-key-000001", secret: "dummy-ro-secret-not-real", hint: "mock…ro01" }, name);
    rec = (await probeVaultKeys(rec, prf, server, name, NOW)).record;
    const ro = vaultKeys(await open2(rec), rec.meta).find((k) => k.access_key === "mock-ro-access-key-000001")!;
    expect(ro.check!.permissions).toEqual({ read: "yes", trade: "no", withdraw: "no" });
    await expect(setVaultKeyPurpose(rec, prf, ro.signing_key_id, "trade", name)).rejects.toThrow(/거래 권한이 없습니다/);
    // 같은 용도의 다른 키가 있으면 거부
    await expect(setVaultKeyPurpose(rec, prf, ro.signing_key_id, "withdraw", name)).rejects.toThrow(/같은 용도/);
  });

  it("an extra key whose stored algorithm does not match the vault is not used to sign probes", async () => {
    const name = db();
    const { r } = await setupLegacy(name);
    const rec = await addVaultKey(r, prf, { purpose: "trade", accessKey: "mock-trade-access-key-0001", secret: "dummy-trade-secret-not-real", hint: "mock…trad" }, name);
    const extra = vaultKeys(await open2(rec), rec.meta)[1]!;
    // 추가 키 자리를 업비트(HMAC-SHA512) 키로 바꿔치기
    const wrong = await newSigningKey("dummy-upbit-secret", new Date(), "upbit");
    const { saveRecordAndExtraKey } = await import("../src/store.js");
    await saveRecordAndExtraKey(rec, { ...wrong, id: extra.signing_key_id }, name);
    const server = fakeServer({
      "mock-main-access-key-00001": { secret: "dummy-main-secret-not-real", perms: ["read"] },
      "mock-trade-access-key-0001": { secret: "dummy-trade-secret-not-real", perms: ["trade"] },
    });
    const out = await probeVaultKeys(rec, prf, server, name, NOW);
    expect(out.failures.map((f) => f.signing_key_id)).toEqual([extra.signing_key_id]);
    expect(server.calls.map((c) => c.access_key)).toEqual(["mock-main-access-key-00001"]);
    expect(vaultKeys(await open2(out.record), out.record.meta)[1]!.check).toBeUndefined();
  });

  it("probeWithSigner: the wallet builds the bundle itself — nothing from the server is signed", async () => {
    const signer = await MexcSigner.fromSecret("dummy-main-secret-not-real");
    const server = fakeServer({ "mock-main-access-key-00001": { secret: "dummy-main-secret-not-real", perms: ["read", "trade"] } });
    const check = await probeWithSigner({ venue: "mexc", signer }, "mock-main-access-key-00001", server, NOW);
    expect(check).toEqual({ permissions: { read: "yes", trade: "yes", withdraw: "no" }, checked_at: NOW.toISOString(), source: "wallet_probe_via_server" });
    expect(server.calls).toHaveLength(1);
  });
});
