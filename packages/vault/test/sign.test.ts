import { beforeEach, describe, expect, it } from "vitest";
import { base64UrlDecode, buildUpbitQuery, MexcSigner, parseAndCompare, parseAndCompareUpbit, upbitBody, upbitQueryHash, UpbitSigner, type ApprovalRequest, type UpbitApprovalRequest } from "@elysia-aid/shared";
import { signApproval } from "../src/sign.js";
import { DemoVaultApi } from "../src/api.js";
import type { Opened } from "../src/session.js";
import type { KeyPurpose } from "../src/envelope.js";

const DEAD = "0x000000000000000000000000000000000000dEaD";
const UPBIT_SECRET = "dummy-upbit-secret-not-a-real-key";
const UPBIT_WALLET = { label: "내 지갑", netWork: "ETH", address: DEAD, exchange: "upbit" as const };

const UNKNOWN = { read: "unknown", trade: "unknown", withdraw: "unknown" } as const;
const key = (purpose: KeyPurpose, accessKey: string, n: number, primary = false) => ({
  purpose,
  accessKey,
  signingKeyId: `dummy-signing-key-id-000${n}`,
  primary,
  permissions: { ...UNKNOWN },
});

/** 기존 금고(키 목록 없음): 주 키 하나 = 합친 키 */
async function opened(): Promise<Opened> {
  return {
    exchange: "mexc",
    keys: [{ ...key("combined", "mx0-dummy-access", 1, true), signer: await MexcSigner.fromSecret("dummy-secret-not-a-real-key") }],
    addressBook: [{ label: "내 메타마스크", netWork: "ETH", address: DEAD }],
    policy: { limits: { EL: "5000", USDT: "100" }, symbols: [{ symbol: "ELUSDT", base: "EL", quote: "USDT" }] },
  };
}

async function upbitOpened(addressBook: Opened["addressBook"] = [UPBIT_WALLET]): Promise<Opened> {
  return {
    exchange: "upbit",
    keys: [{ ...key("combined", "mock-dummy-upbit-access-0000", 1, true), signer: await UpbitSigner.fromSecret(UPBIT_SECRET) }],
    addressBook,
    policy: { limits: { KRW: "100000", ETH: "0.05", BTC: "0.001" }, symbols: [{ symbol: "KRW-BTC", base: "BTC", quote: "KRW" }] },
  };
}

const jwtPayload = (jwt: string) => JSON.parse(new TextDecoder().decode(base64UrlDecode(jwt.split(".")[1]!))) as Record<string, string>;

// DemoVaultApi는 대기 요청을 sessionStorage에 둔다. 같은 브라우저에서 도는 다른 테스트 파일이 남긴 요청이 섞이지 않게 비운다
beforeEach(() => sessionStorage.clear());

describe("signApproval", () => {
  it("signs a valid withdraw; the server-side check accepts it", async () => {
    const api = new DemoVaultApi();
    const a = api.createWithdraw({ coin: "EL", netWork: "ETH", to_label: "내 메타마스크", address: DEAD, amount: "500" });
    const now = Date.now();
    const out = await signApproval(a, await opened(), now);
    expect(out.ok).toBe(true);
    if (!out.ok || !("query" in out.submission)) throw new Error("expected a MEXC submission");
    const s = out.submission;
    expect(s.query).not.toContain("to_label");
    expect(s.query).toContain("recvWindow=30000");
    expect(s.signature).toBe(await (await MexcSigner.fromSecret("dummy-secret-not-a-real-key")).sign(s.query));
    expect(parseAndCompare(s.query, a, { now: now + 1000 })).toEqual({ ok: true, timestamp: now, recvWindow: 30000 });
    expect((await api.submit(s)).status).toBe("sent");
    expect(await api.pending()).toHaveLength(0);
  });

  it("does not sign when the vault policy fails", async () => {
    const api = new DemoVaultApi();
    const over = api.createWithdraw({ coin: "EL", netWork: "ETH", to_label: "내 메타마스크", address: DEAD, amount: "5001" });
    const stranger = api.createWithdraw({ coin: "EL", netWork: "ETH", to_label: "내 메타마스크", address: "0x000000000000000000000000000000000000bEEF", amount: "1" });
    const btc = api.createSpot({ symbol: "BTCUSDT", side: "BUY", quoteOrderQty: "10" });
    for (const [a, code] of [[over, "over_limit"], [stranger, "address_not_in_book"], [btc, "symbol_not_allowed"]] as const) {
      const out = await signApproval(a, await opened());
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.policy.reasons.map((r) => r.code)).toContain(code);
    }
  });

  it("re-validates the request before signing (rejects smuggled params)", async () => {
    const api = new DemoVaultApi();
    const a = api.createWithdraw({ coin: "EL", netWork: "ETH", to_label: "내 메타마스크", address: DEAD, amount: "1" });
    const tampered = { ...a, params: { ...a.params, memo: "x" } } as unknown as ApprovalRequest;
    await expect(signApproval(tampered, await opened())).rejects.toThrow();
  });

  it("demo server rejects a submission whose query was changed after signing", async () => {
    const api = new DemoVaultApi();
    const a = api.createWithdraw({ coin: "EL", netWork: "ETH", to_label: "내 메타마스크", address: DEAD, amount: "1" });
    const out = await signApproval(a, await opened());
    if (!out.ok || !("query" in out.submission)) throw new Error("expected ok");
    const r = await api.submit({ ...out.submission, query: out.submission.query.replace("amount=1", "amount=2") });
    expect(r.status).toBe("rejected_by_server");
  });
});

describe("signApproval (upbit, HS512 JWT)", () => {
  it("withdraw: JWT is built from params (query_hash of the canonical body), verifies with HMAC-SHA512, passes server re-check", async () => {
    const api = new DemoVaultApi();
    const a = api.createUpbitWithdraw({ currency: "ETH", net_type: "ETH", to_label: "내 지갑", address: DEAD, amount: "0.01" });
    const o = await upbitOpened();
    const out = await signApproval(a, o);
    if (!out.ok || !("authorization" in out.submission)) throw new Error("expected an upbit submission");
    const s = out.submission;
    expect(s.exchange).toBe("upbit");
    const ak = o.keys[0]!.accessKey;
    expect(s.access_key).toBe(ak);
    // 서명 대상은 params에서 다시 만든 정규 쿼리(표시용 to_label 없음)
    const query = buildUpbitQuery(upbitBody(a));
    expect(out.query).toBe(query);
    expect(query).toBe(`currency=ETH&net_type=ETH&amount=0.01&address=${DEAD}&transaction_type=default`);
    const [h, p, sig] = s.authorization.split(".");
    expect(JSON.parse(new TextDecoder().decode(base64UrlDecode(h!)))).toEqual({ alg: "HS512", typ: "JWT" });
    expect(jwtPayload(s.authorization)).toMatchObject({ access_key: ak, query_hash: await upbitQueryHash(query), query_hash_alg: "SHA512" });
    // HMAC-SHA512(시크릿, header.payload) — 추출 가능한 별도 키로 계산해 비교
    const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(UPBIT_SECRET), { name: "HMAC", hash: "SHA-512" }, false, ["verify"]);
    expect(await crypto.subtle.verify("HMAC", k, base64UrlDecode(sig!) as Uint8Array<ArrayBuffer>, new TextEncoder().encode(`${h}.${p}`))).toBe(true);
    expect((await parseAndCompareUpbit(s.authorization, a, { accessKey: ak, now: Date.now() })).ok).toBe(true);
    expect((await api.submit(s)).status).toBe("sent");
  });

  it("market buy (KRW total) and market sell (coin volume) sign; each JWT uses a fresh nonce", async () => {
    const api = new DemoVaultApi();
    const buy = api.createUpbitOrder({ market: "KRW-BTC", side: "bid", price: "10000" });
    const sell = api.createUpbitOrder({ market: "KRW-BTC", side: "ask", volume: "0.0001" });
    const o = await upbitOpened();
    const nonces = new Set<string>();
    for (const a of [buy, sell]) {
      const out = await signApproval(a, o);
      if (!out.ok || !("authorization" in out.submission)) throw new Error("expected ok");
      expect(out.query).toBe(buildUpbitQuery(upbitBody(a)));
      nonces.add(jwtPayload(out.submission.authorization).nonce!);
      expect((await api.submit(out.submission)).status).toBe("sent");
    }
    expect(nonces.size).toBe(2);
  });

  it("refuses requests for another exchange (exchange_mismatch) without signing", async () => {
    const api = new DemoVaultApi();
    const up = api.createUpbitWithdraw({ currency: "ETH", net_type: "ETH", to_label: "내 지갑", address: DEAD, amount: "0.01" });
    const mx = api.createWithdraw({ coin: "EL", netWork: "ETH", to_label: "내 메타마스크", address: DEAD, amount: "1" });
    for (const [a, o] of [[up, await opened()], [mx, await upbitOpened()]] as const) {
      const out = await signApproval(a, o);
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.policy.reasons.map((r) => r.code)).toEqual(["exchange_mismatch"]);
    }
  });

  it("two upbit wallets in the vault → withdraw is not signed (wallet_not_unique); orders still sign", async () => {
    const api = new DemoVaultApi();
    const a = api.createUpbitWithdraw({ currency: "ETH", net_type: "ETH", to_label: "내 지갑", address: DEAD, amount: "0.01" });
    const two = await upbitOpened([UPBIT_WALLET, { ...UPBIT_WALLET, label: "둘째", address: "0x000000000000000000000000000000000000bEEF" }]);
    const out = await signApproval(a, two);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.policy.reasons.map((r) => r.code)).toContain("wallet_not_unique");
    expect((await signApproval(api.createUpbitOrder({ market: "KRW-BTC", side: "bid", price: "10000" }), two)).ok).toBe(true);
  });

  it("upbit over-limit and unknown market are not signed; smuggled params throw", async () => {
    const api = new DemoVaultApi();
    const o = await upbitOpened();
    const over = api.createUpbitOrder({ market: "KRW-BTC", side: "bid", price: "100001" });
    const eth = api.createUpbitOrder({ market: "KRW-ETH", side: "bid", price: "10000" });
    for (const [a, code] of [[over, "over_limit"], [eth, "symbol_not_allowed"]] as const) {
      const out = await signApproval(a, o);
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.policy.reasons.map((r) => r.code)).toContain(code);
    }
    const w = api.createUpbitWithdraw({ currency: "ETH", net_type: "ETH", to_label: "내 지갑", address: DEAD, amount: "0.01" });
    await expect(signApproval({ ...w, params: { ...w.params, transaction_type: "internal" } } as unknown as UpbitApprovalRequest, o)).rejects.toThrow();
    await expect(signApproval({ ...w, params: { ...w.params, memo: "x" } } as unknown as UpbitApprovalRequest, o)).rejects.toThrow();
  });

  it("demo server rejects a JWT signed for different params", async () => {
    const api = new DemoVaultApi();
    const o = await upbitOpened();
    const a = api.createUpbitOrder({ market: "KRW-BTC", side: "bid", price: "10000" });
    const b = api.createUpbitOrder({ market: "KRW-BTC", side: "bid", price: "20000" });
    const out = await signApproval(a, o);
    if (!out.ok || !("authorization" in out.submission)) throw new Error("expected ok");
    const r = await api.submit({ ...out.submission, approval_id: b.approval_id });
    expect(r.status).toBe("rejected_by_server");
  });
});
