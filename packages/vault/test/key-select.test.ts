import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MexcSigner, parseAndCompare, parseAndCompareUpbit, type ApprovalRequest } from "@elysia-aid/shared";
import { newPrfSalt, sealVault, type VaultKey, type VaultPayload } from "../src/envelope.js";
import { saveRecord, saveRecordAndExtraKey, saveSigningKey } from "../src/store.js";
import { newSigningKey } from "../src/signing-key.js";
import { openWithPrf, type Opened } from "../src/session.js";
import { addVaultKey, removeVaultKey, updatePolicy } from "../src/vault-edit.js";
import { signApproval } from "../src/sign.js";
import { purposeFor, selectKey, batchApprovalAllowed } from "../src/key-select.js";
import { lockSession, sessionCovers, setSessionMinutes, startSession, takeSession } from "../src/approval-session.js";
import { DemoVaultApi } from "../src/api.js";
import { b64u } from "../src/b64.js";

// 더미 값만 쓴다.
const DEAD = "0x000000000000000000000000000000000000dEaD";
const prf = new Uint8Array(32).fill(9);
const meta = { created_at: "2026-12-04T00:00:00Z", origin: "https://vault.test", standalone: false, prf_via: "create" as const, access_key_hint: "mx0-…prim" };
const seal = { user_id: "usr_test", credential_id: b64u(new Uint8Array([4, 5, 6])), meta };
const mexcBase = {
  exchange: "mexc" as const,
  address_book: [{ label: "내 메타마스크", netWork: "ETH", address: DEAD }],
  policy: { limits: { EL: "5000", USDT: "100" }, symbols: [{ symbol: "ELUSDT", base: "EL", quote: "USDT" }] },
};
const db = () => `aid-vault-keysel-${Math.random()}`;
const SECRETS = { trade: "dummy-trade-secret", withdraw: "dummy-withdraw-secret", combined: "dummy-combined-secret" } as const;
const ACCESS = { trade: "mx0-dummy-trade", withdraw: "mx0-dummy-withdraw", combined: "mx0-dummy-combined" } as const;
type Purpose = keyof typeof SECRETS;

async function hmacHex(secret: string, q: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(q)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 키 목록이 있는 MEXC 금고를 저장한다. 첫 용도가 주 키, 나머지는 추가 키 자리 */
async function setupVault(name: string, purposes: readonly Purpose[]) {
  const sks = await Promise.all(purposes.map((p) => newSigningKey(SECRETS[p])));
  const keys: VaultKey[] = purposes.map((p, i) => ({ purpose: p, access_key: ACCESS[p], signing_key_id: sks[i]!.id, hint: `h-${p}` }));
  const payload: VaultPayload = { ...mexcBase, access_key: ACCESS[purposes[0]!], signing_key_id: sks[0]!.id, keys };
  let r = await sealVault(payload, prf, { ...seal, prf_salt: newPrfSalt() });
  await saveSigningKey(sks[0]!, name);
  await saveRecord(r, name);
  for (const sk of sks.slice(1)) await saveRecordAndExtraKey(r, sk, name);
  return { r, sks };
}

/** 키 목록이 없는 기존 금고(구성 D: 합친 키 1개) */
async function setupLegacy(name: string) {
  const sk = await newSigningKey(SECRETS.combined);
  const r = await sealVault({ ...mexcBase, access_key: ACCESS.combined, signing_key_id: sk.id }, prf, { ...seal, prf_salt: newPrfSalt() });
  await saveSigningKey(sk, name);
  await saveRecord(r, name);
  return r;
}

const order = (api: DemoVaultApi) => api.createSpot({ symbol: "ELUSDT", side: "BUY", quoteOrderQty: "10" });
const withdraw = (api: DemoVaultApi) => api.createWithdraw({ coin: "EL", netWork: "ETH", to_label: "내 메타마스크", address: DEAD, amount: "1" });

/** 서명 결과가 어느 키(access key + 시크릿)로 서명됐는지, 서버 재검증(parseAndCompare)을 통과하는지 확인 */
async function expectSignedWith(out: Awaited<ReturnType<typeof signApproval>>, a: ApprovalRequest, p: Purpose) {
  if (!out.ok || !("signature" in out.submission)) throw new Error(`expected a MEXC submission, got ${JSON.stringify(out)}`);
  expect(out.submission.access_key).toBe(ACCESS[p]);
  expect(out.submission.signature).toBe(await hmacHex(SECRETS[p], out.submission.query));
  expect(parseAndCompare(out.submission.query, a, { now: Date.now() + 1000 }).ok).toBe(true);
}

// DemoVaultApi는 대기 요청을 sessionStorage에 둔다. 이 파일은 요청을 만들고 제출하지 않는 경우가 많으므로,
// 앞뒤로 비워 같은 브라우저에서 도는 다른 테스트 파일(sign.test.ts의 "대기 0건" 등)과 섞이지 않게 한다
beforeEach(() => sessionStorage.clear());

afterEach(() => {
  lockSession();
  setSessionMinutes(0);
  sessionStorage.clear();
});

describe("key selection by request kind (#43, D18·D38)", () => {
  it("purpose map: order → trade, withdraw → withdraw; combined is the only fallback; unknown kinds get no key", () => {
    expect(purposeFor("spot_order")).toBe("trade");
    expect(purposeFor("withdraw")).toBe("withdraw");
    expect(purposeFor("transfer" as never)).toBeNull();
    const k = (purpose: "trade" | "withdraw" | "combined") => ({ purpose });
    expect(selectKey("spot_order", [k("withdraw"), k("trade")])).toEqual(k("trade"));
    expect(selectKey("withdraw", [k("trade"), k("withdraw")])).toEqual(k("withdraw"));
    expect(selectKey("spot_order", [k("withdraw"), k("combined")])).toEqual(k("combined"));
    expect(selectKey("withdraw", [k("trade"), k("combined")])).toEqual(k("combined"));
    // 거래 키로 출금, 출금 키로 주문하는 대체는 없다
    expect(selectKey("withdraw", [k("trade")])).toBeNull();
    expect(selectKey("spot_order", [k("withdraw")])).toBeNull();
    expect(selectKey("transfer" as never, [k("combined")])).toBeNull();
  });

  it("composition A (trade + withdraw keys): order is signed by the trade key, withdraw by the withdraw key; both pass the server re-check", async () => {
    const name = db();
    const { r } = await setupVault(name, ["trade", "withdraw"]);
    const o = await openWithPrf(r, prf, name);
    expect(o.keys.map((k) => [k.purpose, k.primary])).toEqual([["trade", true], ["withdraw", false]]);
    const api = new DemoVaultApi();
    const a = order(api);
    const w = withdraw(api);
    await expectSignedWith(await signApproval(a, o), a, "trade");
    await expectSignedWith(await signApproval(w, o), w, "withdraw");
  });

  it("composition A with the withdraw key as primary: selection does not depend on which key is primary", async () => {
    const name = db();
    const { r } = await setupVault(name, ["withdraw", "trade"]);
    const o = await openWithPrf(r, prf, name);
    const api = new DemoVaultApi();
    const a = order(api);
    const w = withdraw(api);
    await expectSignedWith(await signApproval(a, o), a, "trade");
    await expectSignedWith(await signApproval(w, o), w, "withdraw");
  });

  it("composition D (existing vault, one combined key): order and withdraw are both signed by the combined key", async () => {
    const name = db();
    const o = await openWithPrf(await setupLegacy(name), prf, name);
    const api = new DemoVaultApi();
    const a = order(api);
    const w = withdraw(api);
    await expectSignedWith(await signApproval(a, o), a, "combined");
    await expectSignedWith(await signApproval(w, o), w, "combined");
  });

  it("combined + trade: order uses the trade key, withdraw falls back to the combined key", async () => {
    const name = db();
    const legacy = await setupLegacy(name);
    const next = await addVaultKey(legacy, prf, { purpose: "trade", accessKey: ACCESS.trade, secret: SECRETS.trade, hint: "h" }, name);
    const o = await openWithPrf(next, prf, name);
    const api = new DemoVaultApi();
    const a = order(api);
    const w = withdraw(api);
    await expectSignedWith(await signApproval(a, o), a, "trade");
    await expectSignedWith(await signApproval(w, o), w, "combined");
  });

  it("no key for the kind (trade-only vault asked to withdraw, withdraw-only vault asked to order): not signed, reason shown", async () => {
    const api = new DemoVaultApi();
    for (const [purposes, a] of [[["trade"], withdraw(api)], [["withdraw"], order(api)]] as const) {
      const name = db();
      const { r } = await setupVault(name, purposes);
      const out = await signApproval(a, await openWithPrf(r, prf, name));
      expect(out.ok).toBe(false);
      if (!out.ok) {
        expect(out.policy.reasons.map((x) => x.code)).toEqual(["no_key_for_kind"]);
        expect(out.policy.reasons[0]!.detail).toMatch(a.kind === "withdraw" ? /출금/ : /주문/);
      }
    }
  });

  it("server-sent values cannot pick the key: an approval carrying an access key or key id is refused before signing", async () => {
    const name = db();
    const { r } = await setupVault(name, ["trade", "withdraw"]);
    const o = await openWithPrf(r, prf, name);
    const w = withdraw(new DemoVaultApi());
    await expect(signApproval({ ...w, access_key: ACCESS.trade } as unknown as ApprovalRequest, o)).rejects.toThrow();
    await expect(signApproval({ ...w, key_purpose: "trade" } as unknown as ApprovalRequest, o)).rejects.toThrow();
    await expect(signApproval({ ...w, params: { ...w.params, access_key: ACCESS.trade } } as unknown as ApprovalRequest, o)).rejects.toThrow();
  });

  it("a key in the list whose stored key is missing or of another exchange: the vault does not open (no silent fallback)", async () => {
    const name = db();
    const { r, sks } = await setupVault(name, ["combined", "trade"]);
    // 추가 키 자리를 비운다(레코드는 그대로)
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => {
        const t = req.result.transaction("vault", "readwrite");
        t.objectStore("vault").delete(`signing_key:${sks[1]!.id}`);
        t.oncomplete = () => (req.result.close(), resolve());
        t.onerror = () => reject(t.error);
      };
      req.onerror = () => reject(req.error);
    });
    await expect(openWithPrf(r, prf, name)).rejects.toThrow(/실행 키를 찾을 수 없습니다/);
    // 같은 id의 업비트(SHA-512) 키를 넣어도 열지 않는다
    const upbitSameId = { ...(await newSigningKey(SECRETS.trade, new Date(), "upbit")), id: sks[1]!.id };
    await saveRecordAndExtraKey(r, upbitSameId, name);
    await expect(openWithPrf(r, prf, name)).rejects.toThrow(/거래소가 금고와 다릅니다/);
  });

  it("a vault whose extra key slot is missing can still be repaired: policy edit and removing that key work, then it opens again", async () => {
    const name = db();
    const { r, sks } = await setupVault(name, ["combined", "trade"]);
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => {
        const t = req.result.transaction("vault", "readwrite");
        t.objectStore("vault").delete(`signing_key:${sks[1]!.id}`);
        t.oncomplete = () => (req.result.close(), resolve());
        t.onerror = () => reject(t.error);
      };
      req.onerror = () => reject(req.error);
    });
    await expect(openWithPrf(r, prf, name)).rejects.toThrow(/실행 키를 찾을 수 없습니다/);
    const edited = await updatePolicy(r, prf, { limits: { EL: "4000" }, symbols: [] }, name);
    const fixed = await removeVaultKey(edited, prf, sks[1]!.id, name);
    const o = await openWithPrf(fixed, prf, name);
    expect(o.keys.map((k) => k.purpose)).toEqual(["combined"]);
    expect(o.policy.limits).toEqual({ EL: "4000" });
  });

  it("upbit vault: order with the trade key, withdraw with the withdraw key (JWT access_key)", async () => {
    const name = db();
    const trade = await newSigningKey(SECRETS.trade, new Date(), "upbit");
    const wd = await newSigningKey(SECRETS.withdraw, new Date(), "upbit");
    const r = await sealVault(
      {
        exchange: "upbit",
        access_key: "upbit-dummy-trade",
        signing_key_id: trade.id,
        address_book: [{ label: "내 지갑", exchange: "upbit", netWork: "ETH", address: DEAD }],
        policy: { limits: { KRW: "100000", ETH: "0.05" }, symbols: [{ symbol: "KRW-BTC", base: "BTC", quote: "KRW" }] },
        keys: [
          { purpose: "trade", access_key: "upbit-dummy-trade", signing_key_id: trade.id, hint: "t" },
          { purpose: "withdraw", access_key: "upbit-dummy-withdraw", signing_key_id: wd.id, hint: "w" },
        ],
      },
      prf,
      { ...seal, meta: { ...meta, exchange: "upbit" }, prf_salt: newPrfSalt() },
    );
    await saveSigningKey(trade, name);
    await saveRecordAndExtraKey(r, wd, name);
    const o = await openWithPrf(r, prf, name);
    const api = new DemoVaultApi();
    const a = api.createUpbitOrder({ market: "KRW-BTC", side: "bid", price: "10000" });
    const w = api.createUpbitWithdraw({ currency: "ETH", net_type: "ETH", to_label: "내 지갑", address: DEAD, amount: "0.01" });
    for (const [req, ak] of [[a, "upbit-dummy-trade"], [w, "upbit-dummy-withdraw"]] as const) {
      const out = await signApproval(req, o);
      if (!out.ok || !("authorization" in out.submission)) throw new Error("expected an upbit submission");
      expect(out.submission.access_key).toBe(ak);
      expect((await parseAndCompareUpbit(out.submission.authorization, req, { accessKey: ak, now: Date.now() })).ok).toBe(true);
      // 다른 키의 access key로는 재검증을 통과하지 않는다(JWT 안의 access_key가 고른 키)
      const other = ak === "upbit-dummy-trade" ? "upbit-dummy-withdraw" : "upbit-dummy-trade";
      expect((await parseAndCompareUpbit(out.submission.authorization, req, { accessKey: other, now: Date.now() })).ok).toBe(false);
    }
  });
});

describe("D38: keys with withdraw permission (or unknown) are per-request approval only (#43)", () => {
  /** 검증된 근거가 있다고 가정한 거래 전용 키(지금 금고 저장 형식으로는 만들 수 없다: vaultKeyPermissions가 "no"를 믿지 않음) */
  async function hypotheticalVerifiedTradeVault(): Promise<Opened> {
    return {
      exchange: "mexc",
      keys: [
        {
          purpose: "trade",
          accessKey: ACCESS.trade,
          signingKeyId: "dummy-signing-key-id-0001",
          primary: true,
          permissions: { read: "yes", trade: "yes", withdraw: "no" },
          signer: await MexcSigner.fromSecret(SECRETS.trade),
        },
        {
          purpose: "withdraw",
          accessKey: ACCESS.withdraw,
          signingKeyId: "dummy-signing-key-id-0002",
          primary: false,
          permissions: { read: "unknown", trade: "unknown", withdraw: "yes" },
          signer: await MexcSigner.fromSecret(SECRETS.withdraw),
        },
      ],
      addressBook: mexcBase.address_book,
      policy: mexcBase.policy,
    };
  }

  it("batchApprovalAllowed: only keys known to lack withdraw permission", () => {
    expect(batchApprovalAllowed({ permissions: { read: "yes", trade: "yes", withdraw: "no" } })).toBe(true);
    expect(batchApprovalAllowed({ permissions: { read: "yes", trade: "yes", withdraw: "unknown" } })).toBe(false);
    expect(batchApprovalAllowed({ permissions: { read: "yes", trade: "yes", withdraw: "yes" } })).toBe(false);
  });

  it("composition D and stored vaults (stored 'no' is not trusted): signing with auth=session is refused, passkey approval signs", async () => {
    const api = new DemoVaultApi();
    for (const setup of [async (n: string) => setupLegacy(n), async (n: string) => (await setupVault(n, ["trade", "withdraw"])).r]) {
      const name = db();
      const o = await openWithPrf(await setup(name), prf, name);
      for (const a of [order(api), withdraw(api)]) {
        const viaSession = await signApproval(a, o, Date.now(), "session");
        expect(viaSession.ok).toBe(false);
        if (!viaSession.ok) expect(viaSession.policy.reasons.map((x) => x.code)).toEqual(["session_not_allowed"]);
        expect((await signApproval(a, o, Date.now(), "passkey")).ok).toBe(true);
      }
    }
  });

  it("an approval session does not start for those vaults, and covers nothing", async () => {
    setSessionMinutes(10);
    for (const setup of [async (n: string) => setupLegacy(n), async (n: string) => (await setupVault(n, ["trade", "withdraw"])).r]) {
      const name = db();
      const o = await openWithPrf(await setup(name), prf, name);
      expect(startSession(o, "cred-a")).toBe(false);
      expect(sessionCovers("spot_order", "cred-a")).toBe(false);
      expect(takeSession("spot_order", "cred-a")).toBeNull();
    }
  });

  it("a trade key verified to lack withdraw permission (hypothetical) may use the session for orders; withdrawals never", async () => {
    setSessionMinutes(10);
    const o = await hypotheticalVerifiedTradeVault();
    expect(startSession(o, "cred-a")).toBe(true);
    expect(sessionCovers("spot_order", "cred-a")).toBe(true);
    expect(sessionCovers("withdraw", "cred-a")).toBe(false);
    const api = new DemoVaultApi();
    const a = order(api);
    const fromSession = takeSession("spot_order", "cred-a")!;
    // 세션에는 주문 키 하나만 있다(출금 키 서명기는 남기지 않는다)
    expect(fromSession.keys.map((k) => k.purpose)).toEqual(["trade"]);
    await expectSignedWith(await signApproval(a, fromSession, Date.now(), "session"), a, "trade");
    // 세션에서 꺼낸 금고로는 출금 키가 없어 서명 자체가 안 된다
    const viaSessionWithdraw = await signApproval(withdraw(api), fromSession, Date.now(), "passkey");
    expect(viaSessionWithdraw.ok).toBe(false);
    if (!viaSessionWithdraw.ok) expect(viaSessionWithdraw.policy.reasons.map((x) => x.code)).toEqual(["no_key_for_kind"]);
    // 세션으로 출금 서명을 시도하면 거절(출금 키는 출금 권한이 있다)
    const out = await signApproval(withdraw(api), o, Date.now(), "session");
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.policy.reasons.map((x) => x.code)).toEqual(["session_not_allowed"]);
  });

  it("a session never covers an order whose key falls back to the combined key", async () => {
    setSessionMinutes(10);
    const o = await hypotheticalVerifiedTradeVault();
    const combinedOnly = { ...o, keys: [{ ...o.keys[1]!, purpose: "combined" as const, permissions: { read: "unknown", trade: "unknown", withdraw: "unknown" } as const }] } as Opened;
    expect(startSession(combinedOnly, "cred-a")).toBe(false);
  });
});
