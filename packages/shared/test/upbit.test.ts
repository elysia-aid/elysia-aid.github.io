import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { ApprovalRequest, ExchangeApprovalRequest, ExchangeSubmission, SignedSubmission, UPBIT_MAX_APPROVAL_TTL_SEC, UpbitApprovalRequest, UpbitOrderParams, UpbitSignedSubmission, type UpbitApprovalRequest as UpbitReq } from "../src/approval.js";
import { buildUpbitQuery, upbitBody, upbitQueryHash } from "../src/query.js";
import { base64UrlDecode, base64UrlEncode, UpbitSigner, upbitSigningInput } from "../src/signer.js";
import { parseAndCompareUpbit } from "../src/compare.js";
import { AddressBook, checkApproval, VaultPolicy, type PolicyContext } from "../src/vault-policy.js";
import { ACCESS, BTC_ADDR, NONCE, SECRET, upbitBuy, upbitSell, upbitWithdraw } from "./upbit-fixtures.js";
import { DEAD, withdrawRequest } from "./fixtures.js";

const enc = new TextEncoder();
const b64 = (o: unknown) => base64UrlEncode(enc.encode(JSON.stringify(o)));

// ── 스키마 ─────────────────────────────────────────────────────────────

test("upbit schema: withdraw / market buy / market sell parse; exchange union picks the right side", () => {
  for (const r of [upbitWithdraw(), upbitBuy(), upbitSell()]) {
    assert.equal(UpbitApprovalRequest.parse(r).exchange, "upbit");
    assert.equal(ExchangeApprovalRequest.parse(r).exchange, "upbit");
  }
  assert.equal(ExchangeApprovalRequest.parse(withdrawRequest()).exchange, "mexc");
  // 기존 MEXC 스키마(서버·금고가 쓰는 것)는 업비트 요청을 받지 않는다
  assert.equal(ApprovalRequest.safeParse(upbitWithdraw()).success, false);
  assert.equal(UpbitApprovalRequest.safeParse(withdrawRequest()).success, false);
});

test("upbit schema: internal transfer, unknown keys and unsafe characters are rejected", () => {
  const bad = (r: unknown) => assert.equal(ExchangeApprovalRequest.safeParse(r).success, false, JSON.stringify(r));
  bad(upbitWithdraw({ transaction_type: "internal" as "default" }));
  bad({ ...upbitWithdraw(), params: { ...upbitWithdraw().params, memo: "x" } });
  for (const address of [`${BTC_ADDR}&amount=9`, "a b", "주소", "a=b", "a%26", "a+b", ""]) bad(upbitWithdraw({ address }));
  for (const secondary_address of ["1&x=2", "", "a b"]) bad(upbitWithdraw({ secondary_address }));
  for (const amount of ["1e3", "-1", "01", "0.01&x"]) bad(upbitWithdraw({ amount }));
  bad({ ...upbitWithdraw(), expires_at: "2026-11-12T09:59:59Z" });
});

test("upbit schema: approval lifetime is capped (JWT has no expiry of its own)", () => {
  assert.equal(UPBIT_MAX_APPROVAL_TTL_SEC <= 300, true, "a few minutes at most");
  const at = (sec: number) => new Date(Date.parse("2026-11-12T10:00:00Z") + sec * 1000).toISOString();
  for (const make of [upbitWithdraw, upbitBuy]) {
    assert.equal(UpbitApprovalRequest.safeParse({ ...make(), expires_at: at(UPBIT_MAX_APPROVAL_TTL_SEC) }).success, true);
    assert.equal(UpbitApprovalRequest.safeParse({ ...make(), expires_at: at(UPBIT_MAX_APPROVAL_TTL_SEC + 1) }).success, false);
    assert.equal(ExchangeApprovalRequest.safeParse({ ...make(), expires_at: at(300) }).success, false, "the MEXC 5-minute TTL is not allowed for upbit");
  }
  // MEXC는 그대로(5분)
  assert.equal(ExchangeApprovalRequest.safeParse({ ...withdrawRequest(), created_at: at(0), expires_at: at(300) }).success, true);
});

test("upbit schema: market orders only — bid needs ord_type=price + price, ask needs ord_type=market + volume", () => {
  const ok = (p: object) => UpbitOrderParams.safeParse(p).success;
  const buy = upbitBuy().params;
  const sell = upbitSell().params;
  assert.equal(ok(buy), true);
  assert.equal(ok(sell), true);
  assert.equal(ok({ ...buy, ord_type: "limit" }), false);
  assert.equal(ok({ ...buy, ord_type: "best" }), false);
  assert.equal(ok({ ...buy, ord_type: "market" }), false);
  assert.equal(ok({ ...buy, volume: "1" }), false);
  assert.equal(ok({ ...buy, price: undefined }), false);
  assert.equal(ok({ ...sell, ord_type: "price" }), false);
  assert.equal(ok({ ...sell, price: "1" }), false);
  assert.equal(ok({ ...sell, volume: undefined }), false);
  assert.equal(ok({ ...buy, market: "KRWBTC" }), false);
  assert.equal(ok({ ...buy, time_in_force: "ioc" }), false);
});

test("upbit schema: submission carries a JWT; MEXC submission format unchanged", () => {
  const jwt = `${b64({ a: 1 })}.${b64({ b: 2 })}.${"A".repeat(86)}`;
  const s = { exchange: "upbit", approval_id: "apv_01UPW", access_key: ACCESS, authorization: jwt };
  assert.equal(UpbitSignedSubmission.safeParse(s).success, true);
  assert.equal(UpbitSignedSubmission.safeParse({ ...s, authorization: `Bearer ${jwt}` }).success, false);
  assert.equal(UpbitSignedSubmission.safeParse({ ...s, authorization: `${jwt}A` }).success, false, "HS512 signature is 86 chars");
  assert.equal(UpbitSignedSubmission.safeParse({ ...s, secret_key: "x" }).success, false);
  const mexc = { approval_id: "apv_01TEST", access_key: "mx0-dummy", query: "a=1", signature: "a".repeat(64) };
  assert.equal(SignedSubmission.safeParse(mexc).success, true);
  assert.equal(ExchangeSubmission.safeParse(mexc).success, true);
  assert.equal(ExchangeSubmission.safeParse(s).success, true);
  assert.equal(SignedSubmission.safeParse(s).success, false, "MEXC submit path does not accept upbit");
});

// ── 정규 쿼리 · query_hash ─────────────────────────────────────────────

/**
 * 업비트 문서(출금·주문 생성)의 예시 바디를 문서 Python 예시 방식(unquote(urlencode(params)))으로 이은 문자열과
 * 그 SHA-512. 기대 hex는 `printf '%s' '<쿼리>' | shasum -a 512`로 따로 계산했다.
 * 문서에는 입력과 query_hash 값이 함께 있는 예시가 없어서, 문서 예시 바디로 만든 벡터를 쓴다.
 */
const DOC_VECTORS: { name: string; body: Record<string, string>; query: string; hash: string }[] = [
  {
    name: "withdraw doc body",
    body: { currency: "BTC", net_type: "BTC", amount: "0.01", address: BTC_ADDR },
    query: `currency=BTC&net_type=BTC&amount=0.01&address=${BTC_ADDR}`,
    hash: "dcb0ab4a420c1940a77758c608f628a08469d65b1415ad3ddc5c22af6b962332c0197aa0460b7cf80f550153bbd291c9e4051fe3c4aefddf1e5f58cb693e769b",
  },
  {
    name: "market_buy doc body",
    body: { market: "KRW-BTC", side: "bid", price: "10000", ord_type: "price" },
    query: "market=KRW-BTC&side=bid&price=10000&ord_type=price",
    hash: "5a62dae6bfcaf9d69ae615ce7ecee097dcf4a2f4fa751a75af5f88905740c2ad8813c153bb383a3337a03aac634efdf950b846aa963448628226c027c793422c",
  },
  {
    name: "market_sell doc body",
    body: { market: "KRW-BTC", side: "ask", volume: "0.001", ord_type: "market" },
    query: "market=KRW-BTC&side=ask&volume=0.001&ord_type=market",
    hash: "64bc73af35a0efb03e6f423aa3babb03698ff214ef3af2733469869c74af76a2ce70f49940a9f0aaffb8de4bfde56c7d7baecc70e65bf1f3f1fc4a5aa62080d3",
  },
];

for (const v of DOC_VECTORS) {
  test(`upbit vector: ${v.name} — query string and query_hash (WebCrypto == node:crypto == shasum)`, async () => {
    const q = buildUpbitQuery(v.body);
    assert.equal(q, v.query);
    // 문서 Python 예시와 같은 결과: 값에 특수문자가 없으면 URLSearchParams(인코딩)도 같은 문자열이다
    assert.equal(new URLSearchParams(v.body).toString(), v.query);
    assert.equal(await upbitQueryHash(q), v.hash);
    assert.equal(createHash("sha512").update(q, "utf8").digest("hex"), v.hash);
  });
}

test("upbit query: body keys in fixed order regardless of input order; to_label dropped; optional keys omitted", () => {
  const w = upbitWithdraw();
  const shuffled = { ...w, params: { transaction_type: "default" as const, address: BTC_ADDR, amount: "0.01", to_label: "x", net_type: "BTC", currency: "BTC" } };
  for (const r of [w, shuffled]) {
    assert.equal(buildUpbitQuery(upbitBody(r)), `currency=BTC&net_type=BTC&amount=0.01&address=${BTC_ADDR}&transaction_type=default`);
  }
  assert.equal(buildUpbitQuery(upbitBody(upbitWithdraw({ secondary_address: "12345" }))), `currency=BTC&net_type=BTC&amount=0.01&address=${BTC_ADDR}&secondary_address=12345&transaction_type=default`);
  assert.equal(buildUpbitQuery(upbitBody(upbitBuy())), "market=KRW-BTC&side=bid&price=10000&ord_type=price&identifier=aidapv01UPO");
  assert.equal(buildUpbitQuery(upbitBody(upbitSell())), "market=KRW-BTC&side=ask&volume=0.001&ord_type=market&identifier=aidapv01UPO");
});

test("upbit query: refuses values that would be ambiguous without encoding", () => {
  for (const v of ["a&b=c", "a=b", "a b", "100%", "a+b", "한글", ""]) {
    assert.throws(() => buildUpbitQuery({ market: v }), /unsafe value/, v);
  }
  assert.throws(() => buildUpbitQuery({ "Bad-Key": "1" }), /bad key/);
  assert.throws(() => buildUpbitQuery({}), /empty/);
});

// ── 서명 (JWT) ─────────────────────────────────────────────────────────

test("UpbitSigner: HS512 JWT with fixed header/payload; signature == node:crypto HMAC-SHA512", async () => {
  const query = buildUpbitQuery(upbitBody(upbitWithdraw()));
  const jwt = await (await UpbitSigner.fromSecret(SECRET)).token(ACCESS, query, NONCE);
  const [h, p, s] = jwt.split(".") as [string, string, string];
  assert.deepEqual(JSON.parse(new TextDecoder().decode(base64UrlDecode(h))), { alg: "HS512", typ: "JWT" });
  assert.deepEqual(JSON.parse(new TextDecoder().decode(base64UrlDecode(p))), {
    access_key: ACCESS,
    nonce: NONCE,
    query_hash: createHash("sha512").update(query).digest("hex"),
    query_hash_alg: "SHA512",
  });
  assert.equal(s, createHmac("sha512", SECRET).update(`${h}.${p}`).digest("base64url"));
  assert.equal(s.length, 86);
});

test("UpbitSigner: random UUID v4 nonce by default; rejects bad nonce, empty secret/access key; no key material in JSON", async () => {
  const signer = await UpbitSigner.fromSecret(SECRET);
  const nonceOf = (jwt: string) => (JSON.parse(new TextDecoder().decode(base64UrlDecode(jwt.split(".")[1]!))) as { nonce: string }).nonce;
  const a = nonceOf(await signer.token(ACCESS, "a=1"));
  const b = nonceOf(await signer.token(ACCESS, "a=1"));
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(a, b);
  await assert.rejects(() => signer.token(ACCESS, "a=1", "not-a-uuid"), /UUID v4/);
  await assert.rejects(() => signer.token("", "a=1", NONCE), /access key/);
  await assert.rejects(() => UpbitSigner.fromSecret(""), /empty secret/);
  assert.equal(JSON.stringify(signer), '{"exchange":"upbit"}');
});

test("UpbitSigner.fromKey: same JWT from a stored non-extractable key; refuses extractable or wrong keys", async () => {
  const subtle = globalThis.crypto.subtle;
  const key = await subtle.importKey("raw", enc.encode(SECRET), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  const fromSecret = await (await UpbitSigner.fromSecret(SECRET)).token(ACCESS, "a=1", NONCE);
  assert.equal(await UpbitSigner.fromKey(key).token(ACCESS, "a=1", NONCE), fromSecret);
  const extractable = await subtle.importKey("raw", enc.encode(SECRET), { name: "HMAC", hash: "SHA-512" }, true, ["sign"]);
  assert.throws(() => UpbitSigner.fromKey(extractable), /non-extractable/);
  const sha256 = await subtle.importKey("raw", enc.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  assert.throws(() => UpbitSigner.fromKey(sha256), /HMAC-SHA512/);
});

// ── 서버 재검증 ────────────────────────────────────────────────────────

/** 픽스처 승인은 10:00 생성, 10:03 만료 */
const CNOW = Date.parse("2026-11-12T10:01:00Z");
type Approved = Pick<UpbitReq, "approval_id" | "exchange" | "kind" | "params" | "expires_at">;
const signFor = async (r: Approved, accessKey = ACCESS, nonce = NONCE) =>
  (await UpbitSigner.fromSecret(SECRET)).token(accessKey, buildUpbitQuery(upbitBody(r)), nonce);
const reason = async (jwt: string, r: Approved, accessKey = ACCESS, now = CNOW) => {
  const res = await parseAndCompareUpbit(jwt, r, { accessKey, now });
  return res.ok ? "ok" : res.reason;
};

test("compare upbit: JWT built by the vault from approved params passes and returns the nonce", async () => {
  for (const r of [upbitWithdraw(), upbitWithdraw({ secondary_address: "12345" }), upbitBuy(), upbitSell()]) {
    assert.deepEqual(await parseAndCompareUpbit(await signFor(r), r, { accessKey: ACCESS, now: CNOW }), { ok: true, nonce: NONCE });
  }
});

test("compare upbit: expired approval is rejected even with a valid JWT (JWT has no time window)", async () => {
  const w = upbitWithdraw();
  const jwt = await signFor(w);
  assert.equal(await reason(jwt, w, ACCESS, Date.parse("2026-11-12T10:02:59Z")), "ok");
  assert.equal(await reason(jwt, w, ACCESS, Date.parse("2026-11-12T10:03:00Z")), "expired");
  assert.equal(await reason(jwt, w, ACCESS, Number.NaN), "expired");
  assert.equal(await reason(jwt, { ...w, expires_at: "garbage" }), "expired");
});

test("compare upbit: changing any single approved value makes re-verification fail", async () => {
  const w = upbitWithdraw();
  const jw = await signFor(w);
  for (const over of [{ amount: "0.011" }, { address: "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb" }, { net_type: "ETH" }, { currency: "ETH" }, { secondary_address: "1" }]) {
    assert.equal(await reason(jw, upbitWithdraw(over)), "query_hash_mismatch", JSON.stringify(over));
  }
  const b = upbitBuy();
  const jb = await signFor(b);
  for (const over of [{ price: "10001" }, { market: "KRW-ETH" }]) {
    assert.equal(await reason(jb, upbitBuy(over)), "query_hash_mismatch", JSON.stringify(over));
  }
  // 주문 identifier는 이 승인 ID에서 나온 값이어야 한다
  assert.equal(await reason(jb, upbitBuy({ identifier: "aidOTHER" })), "identifier_mismatch");
  assert.equal(await reason(jb, { ...b, approval_id: "apv_01OTHER" }), "identifier_mismatch");
  assert.equal(await reason(jb, { ...b, exchange: "mexc" } as unknown as Approved), "wrong_exchange");
  assert.equal(await reason(jb, upbitSell()), "query_hash_mismatch");
  assert.equal(await reason(await signFor(upbitSell()), upbitSell({ volume: "0.0011" })), "query_hash_mismatch");
  // to_label은 바디에 들어가지 않으므로 해시를 바꾸지 않는다(라벨 검사는 금고 정책이 한다)
  assert.equal(await reason(jw, upbitWithdraw({ to_label: "다른 라벨" })), "ok");
});

test("compare upbit: access_key must match, nonce must be a UUID v4", async () => {
  const w = upbitWithdraw();
  assert.equal(await reason(await signFor(w), w, "other-access-key"), "access_key_mismatch");
  assert.equal(await reason(await signFor(w), w, ""), "access_key_mismatch");
  // 서명은 검증할 수 없으므로 payload를 직접 만들어 형식 검사를 본다
  const forge = (payload: object, header: object = { alg: "HS512", typ: "JWT" }) => `${b64(header)}.${b64(payload)}.${"A".repeat(86)}`;
  const hash = await upbitQueryHash(buildUpbitQuery(upbitBody(w)));
  const pl = { access_key: ACCESS, nonce: NONCE, query_hash: hash, query_hash_alg: "SHA512" };
  assert.equal(await reason(forge(pl), w), "ok");
  assert.equal(await reason(forge({ ...pl, nonce: "1234" }), w), "invalid_nonce");
  assert.equal(await reason(forge({ ...pl, nonce: NONCE.toUpperCase() }), w), "invalid_nonce");
  assert.equal(await reason(forge({ ...pl, query_hash_alg: "SHA256" }), w), "bad_query_hash_alg");
  assert.equal(await reason(forge({ ...pl, query_hash: hash.toUpperCase() }), w), "query_hash_mismatch");
  assert.equal(await reason(forge({ ...pl, extra: "x" }), w), "bad_payload");
  assert.equal(await reason(forge({ access_key: ACCESS, nonce: NONCE, query_hash: hash }), w), "bad_payload");
  assert.equal(await reason(forge(pl, { alg: "HS256", typ: "JWT" }), w), "bad_header");
  assert.equal(await reason(forge(pl, { alg: "none", typ: "JWT" }), w), "bad_header");
  assert.equal(await reason(forge(pl, { alg: "HS512", typ: "JWT", kid: "x" }), w), "bad_header");
  // 같은 값이라도 JSON 키 순서가 다르면 정규형이 아니다
  assert.equal(await reason(forge({ nonce: NONCE, access_key: ACCESS, query_hash: hash, query_hash_alg: "SHA512" }), w), "non_canonical");
  assert.equal(await reason(`${b64({ typ: "JWT", alg: "HS512" })}.${b64(pl)}.${"A".repeat(86)}`, w), "non_canonical");
  // 서명 조각까지 그대로 다시 만든 값과 같다
  assert.equal(`${upbitSigningInput(pl as never)}`, forge(pl).split(".").slice(0, 2).join("."));
});

test("compare upbit: malformed tokens are rejected", async () => {
  const w = upbitWithdraw();
  const jwt = await signFor(w);
  for (const t of ["", "a.b", `Bearer ${jwt}`, `${jwt}.x`, jwt.slice(0, -1), `${jwt.split(".")[0]}.@@.${jwt.split(".")[2]}`]) {
    assert.equal(await reason(t, w), "malformed_jwt", t.slice(0, 40));
  }
  assert.equal(await reason(`${b64("x")}.${jwt.split(".")[1]}.${jwt.split(".")[2]}`, w), "bad_header");
  assert.equal(await reason(`${jwt.split(".")[0]}.${base64UrlEncode(enc.encode("{not json"))}.${jwt.split(".")[2]}`, w), "bad_payload");
});

// ── 금고 정책 ──────────────────────────────────────────────────────────

const NOW = Date.parse("2026-11-12T10:01:00Z");
const UPBIT_WALLET = { label: "내 콜드월렛", netWork: "BTC", address: BTC_ADDR, exchange: "upbit" as const };
const MEXC_WALLET = { label: "내 메타마스크", netWork: "ETH", address: DEAD };
const ctx: PolicyContext = {
  addressBook: [UPBIT_WALLET, MEXC_WALLET],
  policy: { limits: { BTC: "0.05", KRW: "100000", XRP: "1000", EL: "5000" }, symbols: [{ symbol: "KRW-BTC", base: "BTC", quote: "KRW" }] },
  now: NOW,
};
const codes = (a: Parameters<typeof checkApproval>[0], c: PolicyContext = ctx) => {
  const r = checkApproval(a, c);
  return r.ok ? ["ok"] : r.reasons.map((x) => x.code);
};

test("policy upbit: withdraw needs label + network + address (+ memo) of the upbit wallet", () => {
  assert.deepEqual(codes(upbitWithdraw()), ["ok"]);
  assert.deepEqual(codes(upbitWithdraw({ to_label: "남의 지갑" })), ["address_not_in_book"]);
  assert.deepEqual(codes(upbitWithdraw({ net_type: "ETH" })), ["address_not_in_book"]);
  assert.deepEqual(codes(upbitWithdraw({ address: "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb" })), ["address_not_in_book"]);
  assert.deepEqual(codes(upbitWithdraw({ secondary_address: "999" })), ["address_not_in_book"], "memo not in book entry");
  const memoCtx = { ...ctx, addressBook: [{ label: "리플 지갑", netWork: "XRP", address: "rDummyXrpAddress", secondary_address: "12345", exchange: "upbit" as const }] };
  const xrp = { to_label: "리플 지갑", net_type: "XRP", address: "rDummyXrpAddress", currency: "XRP", amount: "10" };
  assert.deepEqual(codes(upbitWithdraw({ ...xrp, secondary_address: "12345" }), memoCtx), ["ok"]);
  assert.deepEqual(codes(upbitWithdraw({ ...xrp, secondary_address: "54321" }), memoCtx), ["address_not_in_book"], "other memo");
  assert.deepEqual(codes(upbitWithdraw(xrp), memoCtx), ["address_not_in_book"], "missing memo");
});

test("policy: each exchange withdraws only to a wallet registered for that exchange", () => {
  assert.deepEqual(codes(withdrawRequest()), ["ok"], "mexc → mexc wallet");
  // 다른 거래소 지갑으로는 보내지 않는다 (같은 라벨·주소여도)
  const asMexc = { to_label: UPBIT_WALLET.label, netWork: "BTC", address: BTC_ADDR, coin: "BTC", amount: "0.01" };
  assert.deepEqual(codes(withdrawRequest(asMexc)), ["address_not_in_book"], "mexc → upbit wallet");
  const asUpbit = { to_label: MEXC_WALLET.label, net_type: "ETH", address: DEAD, currency: "EL", amount: "1" };
  assert.deepEqual(codes(upbitWithdraw(asUpbit)), ["address_not_in_book"], "upbit → mexc wallet");
  // exchange가 없는 기존 항목은 mexc 지갑이다
  assert.deepEqual(codes(upbitWithdraw(), { ...ctx, addressBook: [{ ...UPBIT_WALLET, exchange: undefined }] }), ["address_not_in_book"]);
  assert.deepEqual(codes(upbitWithdraw(), { ...ctx, addressBook: [MEXC_WALLET] }), ["address_not_in_book"], "no upbit wallet");
  // MEXC는 거래소당 1개를 아직 집행하지 않는다(기존 금고 복구 문제는 따로). 여러 MEXC 항목이 있어도 맞는 항목으로 출금된다(회귀 없음)
  const twoMexc = { ...ctx, addressBook: [{ ...MEXC_WALLET, label: "둘째", address: "0x000000000000000000000000000000000000bEEF" }, MEXC_WALLET] };
  assert.deepEqual(codes(withdrawRequest(), twoMexc), ["ok"]);
});

test("policy upbit: two or more upbit wallets → every upbit withdraw is refused (one wallet per exchange)", () => {
  const second = { ...UPBIT_WALLET, label: "둘째 업비트 지갑", address: "1BoatSLRtKNngkxXEeobR76b53LETtpyT" };
  for (const book of [[UPBIT_WALLET, second, MEXC_WALLET], [second, UPBIT_WALLET], [UPBIT_WALLET, { ...UPBIT_WALLET, label: "같은 주소 다른 라벨" }]]) {
    const c = { ...ctx, addressBook: book };
    assert.deepEqual(codes(upbitWithdraw(), c), ["wallet_not_unique"], "even the exact wallet is refused");
    assert.deepEqual(codes(upbitWithdraw({ to_label: second.label, address: second.address }), c).includes("wallet_not_unique"), true);
  }
  // 업비트 지갑 1개 + MEXC 지갑 여럿은 괜찮다
  const oneUpbit = { ...ctx, addressBook: [UPBIT_WALLET, MEXC_WALLET, { ...MEXC_WALLET, label: "둘째" }] };
  assert.deepEqual(codes(upbitWithdraw(), oneUpbit), ["ok"]);
  assert.deepEqual(codes(withdrawRequest(), { ...ctx, addressBook: [UPBIT_WALLET, second, MEXC_WALLET] }), ["ok"], "mexc withdraw is unaffected");
  // 주문에는 지갑이 쓰이지 않는다
  assert.deepEqual(codes(upbitBuy(), { ...ctx, addressBook: [UPBIT_WALLET, second] }), ["ok"]);
});

test("address book schema: at most one wallet per exchange (missing exchange = mexc)", () => {
  assert.equal(AddressBook.safeParse([UPBIT_WALLET, MEXC_WALLET]).success, true);
  assert.equal(AddressBook.safeParse([MEXC_WALLET]).success, true);
  assert.equal(AddressBook.safeParse([MEXC_WALLET, { ...MEXC_WALLET, label: "b", exchange: "mexc" }]).success, false);
  assert.equal(AddressBook.safeParse([UPBIT_WALLET, { ...UPBIT_WALLET, label: "b" }]).success, false);
  assert.equal(AddressBook.safeParse([]).success, false);
  assert.equal(AddressBook.safeParse([{ ...MEXC_WALLET, exchange: "binance" }]).success, false);
});

test("address book schema: memo uses the same character set as upbit params", async () => {
  const { AddressBookEntry } = await import("../src/vault-policy.js");
  const e = { label: "리플 지갑", netWork: "XRP", address: "rDummyXrpAddress" };
  assert.equal(AddressBookEntry.safeParse({ ...e, secondary_address: "12345" }).success, true);
  for (const m of ["", "a b", "1&x=2", "메모"]) assert.equal(AddressBookEntry.safeParse({ ...e, secondary_address: m }).success, false, m);
});

test("policy: MEXC withdraw does not match an address book entry that has a memo", () => {
  const c = { ...ctx, addressBook: [{ label: "x", netWork: "XRP", address: "rDummyXrpAddress", secondary_address: "12345" }], policy: { ...ctx.policy, limits: { XRP: "1000" } } };
  assert.deepEqual(codes(withdrawRequest({ to_label: "x", netWork: "XRP", address: "rDummyXrpAddress", coin: "XRP", amount: "1" }), c), ["address_not_in_book"]);
});

test("policy upbit: per-asset limits — withdraw amount, buy total (quote), sell volume (base)", () => {
  assert.deepEqual(codes(upbitWithdraw({ amount: "0.05" })), ["ok"]);
  assert.deepEqual(codes(upbitWithdraw({ amount: "0.05000001" })), ["over_limit"]);
  assert.deepEqual(codes(upbitWithdraw({ currency: "ETH" })), ["no_limit_for_asset"]);
  assert.deepEqual(codes(upbitBuy({ price: "100000" })), ["ok"]);
  assert.deepEqual(codes(upbitBuy({ price: "100001" })), ["over_limit"]);
  assert.deepEqual(codes(upbitSell({ volume: "0.05" })), ["ok"]);
  assert.deepEqual(codes(upbitSell({ volume: "0.06" })), ["over_limit"]);
  assert.deepEqual(codes(upbitWithdraw(), { ...ctx, now: Date.parse("2026-11-12T10:03:00Z") }), ["expired"]);
});

test("policy upbit: market must be allowlisted and its rule must match quote-base", () => {
  assert.deepEqual(codes(upbitBuy({ market: "KRW-ETH" })), ["symbol_not_allowed"]);
  const swapped = { ...ctx, policy: { ...ctx.policy, symbols: [{ symbol: "KRW-BTC", base: "KRW", quote: "BTC" }] } };
  assert.deepEqual(codes(upbitBuy(), swapped), ["symbol_not_allowed"]);
  assert.deepEqual(codes(upbitSell(), swapped), ["symbol_not_allowed"]);
  // MEXC 심볼 규칙은 업비트 마켓과 겹치지 않는다
  const mexcOnly = { ...ctx, policy: { ...ctx.policy, symbols: [{ symbol: "BTCKRW", base: "BTC", quote: "KRW" }] } };
  assert.deepEqual(codes(upbitBuy(), mexcOnly), ["symbol_not_allowed"]);
  assert.equal(VaultPolicy.safeParse(ctx.policy).success, true);
  assert.equal(VaultPolicy.safeParse({ ...ctx.policy, symbols: [{ symbol: "KRW--BTC", base: "BTC", quote: "KRW" }] }).success, false);
});
