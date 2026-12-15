import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountLoginReplaceRequest, DeviceReplacedError, LimitRequestsResponse, LimitShareBody, LoginReplaceRequired, MockAccountBody, mockKeyPermissions, ServerInfo, AccountLoginVerifyRequest, AccountOptionsResponse, AccountRegisterOptionsRequest, AccountRegisterVerifyRequest, AddressBookSync, normalizePairCode, PairRequest, PendingResponse, PushSubscriptionBody, RejectBody, SubmitResponse, VAULT_API } from "../src/vault-api.js";
import { spotRequest, withdrawRequest } from "./fixtures.js";
import { upbitBuy, upbitWithdraw } from "./upbit-fixtures.js";

test("vault api: paths encode the approval id", () => {
  assert.equal(VAULT_API.submit("apv_01TEST"), "/vault/approvals/apv_01TEST/submit");
  assert.equal(VAULT_API.reject("a/b"), "/vault/approvals/a%2Fb/reject");
});

test("vault api: pending response validates every approval", () => {
  assert.equal(PendingResponse.safeParse({ approvals: [withdrawRequest(), spotRequest()] }).success, true);
  const bad = { ...withdrawRequest(), params: { ...withdrawRequest().params, amount: "1e9" } };
  assert.equal(PendingResponse.safeParse({ approvals: [bad] }).success, false);
  // 업비트 승인도 같은 목록에 들어간다(exchange로 구분). 업비트 스키마 검사(만료 상한 등)는 그대로 적용된다
  assert.equal(PendingResponse.safeParse({ approvals: [withdrawRequest(), upbitWithdraw(), upbitBuy()] }).success, true);
  assert.equal(PendingResponse.safeParse({ approvals: [{ ...upbitWithdraw(), expires_at: "2026-11-12T10:05:00Z" }] }).success, false);
  assert.equal(PendingResponse.safeParse({ approvals: [{ ...upbitWithdraw(), exchange: "mexc" }] }).success, false);
});

test("vault api: mock account may carry test allowed addresses (safe characters only)", () => {
  const base = { access_key: `mock-${"a".repeat(16)}`, secret: "s".repeat(43) };
  assert.equal(MockAccountBody.safeParse({ ...base, withdraw_addresses: [{ currency: "ETH", net_type: "ETH", address: "0x000000000000000000000000000000000000dEaD" }] }).success, true);
  assert.equal(MockAccountBody.safeParse({ ...base, withdraw_addresses: [{ currency: "ETH", net_type: "ETH", address: "0xdead&amount=9" }] }).success, false);
  assert.equal(MockAccountBody.safeParse({ ...base, withdraw_addresses: [{ currency: "ETH", net_type: "ETH", address: "0x1", extra: 1 }] }).success, false);
});

test("vault api: submit response, reject body, push subscription", () => {
  assert.equal(SubmitResponse.safeParse({ approval_id: "apv_01TEST", status: "sent" }).success, true);
  assert.equal(SubmitResponse.safeParse({ approval_id: "apv_01TEST", status: "ok" }).success, false);
  assert.equal(RejectBody.safeParse({ reason: "user_declined" }).success, true);
  assert.equal(RejectBody.safeParse({ reason: "other" }).success, false);
  const sub = { endpoint: "https://push.example/abc", expirationTime: null, keys: { p256dh: "x", auth: "y" } };
  assert.equal(PushSubscriptionBody.safeParse(sub).success, true);
  assert.equal(PushSubscriptionBody.safeParse({ ...sub, endpoint: "http://push.example/abc" }).success, false);
});

test("vault api: pair codes (8-char human or 43-char link), normalisation", () => {
  assert.equal(normalizePairCode(" abcd-efgh "), "ABCDEFGH");
  assert.equal(PairRequest.safeParse({ code: "ABCDEFGH", device_name: "Android" }).success, true);
  assert.equal(PairRequest.safeParse({ code: "ABCDEFG0", device_name: "Android" }).success, false, "0 is not in the alphabet");
  assert.equal(PairRequest.safeParse({ code: "a".repeat(43), device_name: "Android" }).success, true);
  assert.equal(PairRequest.safeParse({ code: "a".repeat(42), device_name: "Android" }).success, false);
  assert.equal(normalizePairCode("a".repeat(43)), "a".repeat(43), "link tokens are case-sensitive");
});

test("vault api: address book sync requires valid entries, no extra keys", () => {
  const e = { label: "내 메타마스크", netWork: "ETH", address: "0x000000000000000000000000000000000000dEaD" };
  assert.equal(AddressBookSync.safeParse({ entries: [e] }).success, true);
  // 빈 목록 = 모두 지움(#128). 51개 이상은 거부
  assert.equal(AddressBookSync.safeParse({ entries: [] }).success, true);
  assert.equal(AddressBookSync.safeParse({ entries: Array.from({ length: 51 }, (_, i) => ({ ...e, label: `w${i}` })) }).success, false);
  assert.equal(AddressBookSync.safeParse({ entries: [{ ...e, secret_key: "x" }] }).success, false);
  // 서버 사본도 메모·거래소를 저장한다(업비트 지갑)
  assert.equal(AddressBookSync.safeParse({ entries: [{ ...e, secondary_address: "12345", exchange: "upbit" }] }).success, true);
  assert.equal(AddressBookSync.safeParse({ entries: [{ ...e, exchange: "binance" }] }).success, false);
  assert.equal(AddressBookSync.safeParse({ entries: [{ ...e, secondary_address: "1&x=2" }] }).success, false);
});

test("vault api: in-vault account flow requests; PRF output can never be sent to the server", () => {
  assert.equal(AccountRegisterOptionsRequest.safeParse({ invite: "abcde-fghjk", name: "테스터" }).success, true);
  assert.equal(AccountRegisterOptionsRequest.safeParse({ invite: "short" }).success, false);
  assert.equal(AccountRegisterOptionsRequest.safeParse({ invite: "ABCDE-FGHJK", extra: 1 }).success, false);
  const flow = "f".repeat(43);
  assert.equal(AccountOptionsResponse.safeParse({ flow_id: flow, options: { challenge: "c".repeat(43), rp: { id: "elysia.land" } } }).success, true);
  assert.equal(AccountOptionsResponse.safeParse({ flow_id: "x", options: { challenge: "c".repeat(43) } }).success, false);

  const reg = {
    id: "abc",
    rawId: "abc",
    type: "public-key",
    clientExtensionResults: { prf: { enabled: true }, credProps: { rk: true } },
    response: { clientDataJSON: "e30", attestationObject: "AA", transports: ["internal", "hybrid"] },
  };
  assert.equal(AccountRegisterVerifyRequest.safeParse({ flow_id: flow, response: reg, device_name: "Android" }).success, true);
  const leaked = { ...reg, clientExtensionResults: { prf: { enabled: true, results: { first: "secret" } } } };
  assert.equal(AccountRegisterVerifyRequest.safeParse({ flow_id: flow, response: leaked, device_name: "Android" }).success, false, "prf.results rejected");

  const auth = { id: "abc", rawId: "abc", type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: "e30", authenticatorData: "AA", signature: "AA", userHandle: "dQ" } };
  assert.equal(AccountLoginVerifyRequest.safeParse({ flow_id: flow, response: auth, device_name: "Android" }).success, true);
  const authLeak = { ...auth, clientExtensionResults: { prf: { results: { first: "secret" } } } };
  assert.equal(AccountLoginVerifyRequest.safeParse({ flow_id: flow, response: authLeak, device_name: "Android" }).success, false);
  assert.equal(AccountLoginVerifyRequest.safeParse({ flow_id: flow, response: { ...auth, response: { ...auth.response, clientDataJSON: "not base64!" } }, device_name: "A" }).success, false);
});

test("vault api: server info and mock account body (mock- prefix only)", () => {
  assert.equal(ServerInfo.safeParse({ exchange: "mock" }).success, true);
  assert.equal(ServerInfo.safeParse({ exchange: "mock-upbit" }).success, true);
  assert.equal(ServerInfo.safeParse({ exchange: "none" }).success, true, "#128: server with no exchange configured");
  assert.equal(ServerInfo.safeParse({ exchange: "binance" }).success, false);
  const secret = "s".repeat(43);
  assert.equal(MockAccountBody.safeParse({ access_key: `mock-${"a".repeat(16)}`, secret }).success, true);
  assert.equal(MockAccountBody.safeParse({ access_key: "mx0vglREALKEY1234567", secret }).success, false, "real-looking key refused");
  assert.equal(MockAccountBody.safeParse({ access_key: `mock-${"a".repeat(16)}`, secret: "short" }).success, false);
});

test("vault api: mock key permissions (#41) — optional, 1~3 unique of read/trade/withdraw, missing = all", () => {
  const base = { access_key: `mock-${"a".repeat(16)}`, secret: "s".repeat(43) };
  assert.equal(MockAccountBody.safeParse({ ...base, permissions: ["read"] }).success, true);
  assert.equal(MockAccountBody.safeParse({ ...base, permissions: ["trade", "withdraw"], add_key: true }).success, true);
  assert.equal(MockAccountBody.safeParse({ ...base, permissions: [] }).success, false);
  assert.equal(MockAccountBody.safeParse({ ...base, permissions: ["read", "read"] }).success, false);
  assert.equal(MockAccountBody.safeParse({ ...base, permissions: ["admin"] }).success, false);
  assert.equal(MockAccountBody.safeParse({ ...base, add_key: true, withdraw_addresses: [] }).success, false);
  assert.deepEqual(mockKeyPermissions(undefined), ["read", "trade", "withdraw"]);
  assert.deepEqual(mockKeyPermissions(["withdraw", "read"]), ["read", "withdraw"]);
  assert.deepEqual(mockKeyPermissions([]), [], "an empty list is no permission (fail closed), not all");
});

test("vault api: login replace (409 body, confirm request) and device_replaced 401 body", () => {
  const id = "a".repeat(43);
  const dev = { name: "Android 홈 화면 앱", created_at: "2026-11-24T00:00:00.000Z" };
  assert.equal(LoginReplaceRequired.safeParse({ error: "device_exists", existing_device: dev, confirm_id: id }).success, true);
  assert.equal(LoginReplaceRequired.safeParse({ error: "device_exists", existing_device: dev, confirm_id: "short" }).success, false);
  assert.equal(AccountLoginReplaceRequest.safeParse({ confirm_id: id, device_name: "iPhone" }).success, true);
  assert.equal(AccountLoginReplaceRequest.safeParse({ confirm_id: id, device_name: "" }).success, false);
  assert.equal(DeviceReplacedError.safeParse({ error: "device_replaced", replaced_at: dev.created_at, new_device: dev }).success, true);
  assert.equal(DeviceReplacedError.safeParse({ error: "device_replaced", replaced_at: dev.created_at, new_device: null }).success, true);
  assert.equal(DeviceReplacedError.safeParse({ error: "device_replaced", replaced_at: dev.created_at, new_device: dev, token: "x" }).success, false, "no extra fields");
});

test("vault api: limit share (D16) carries only the vault policy and a timestamp", () => {
  const policy = { limits: { USDT: "80", EL: "10000" }, symbols: [{ symbol: "ELUSDT", base: "EL", quote: "USDT" }] };
  const at = "2026-11-24T12:00:00.000Z";
  assert.equal(LimitShareBody.safeParse({ policy, checked_at: at }).success, true);
  assert.equal(LimitShareBody.safeParse({ policy: { ...policy, access_key: "x" }, checked_at: at }).success, false, "no execution key");
  assert.equal(LimitShareBody.safeParse({ policy, checked_at: at, address_book: [] }).success, false, "no address book");
  assert.equal(LimitShareBody.safeParse({ policy, checked_at: "yesterday" }).success, false);
  // 하루 한도(D26)는 선택: 있는 금고도, 없는 기존 금고도 그대로 공유된다. 사용량은 넣을 수 없다
  assert.equal(LimitShareBody.safeParse({ policy: { ...policy, daily_limits: { EL: "20000" } }, checked_at: at }).success, true);
  assert.equal(LimitShareBody.safeParse({ policy: { ...policy, daily_limits: { EL: "2e4" } }, checked_at: at }).success, false);
  assert.equal(LimitShareBody.safeParse({ policy: { ...policy, daily_limits: { EL: "20000" }, used_last_24h: { EL: "1" } }, checked_at: at }).success, false, "no usage");
  assert.equal(LimitRequestsResponse.safeParse({ requests: [{ id: "lim_abcdefgh12", created_at: at, expires_at: at }] }).success, true);
  assert.equal(LimitRequestsResponse.safeParse({ requests: [{ id: "apv_abcdefgh12", created_at: at, expires_at: at }] }).success, false);
  assert.equal(VAULT_API.limitRequestShare("lim_a/b"), "/vault/limit-requests/lim_a%2Fb/share");
});

test("vault api: default custody preference is ask | vault | broker only (docs/broker-link-contract.md §4)", async () => {
  const { DEFAULT_CUSTODY, VaultPreferences, VaultPreferencesUpdate } = await import("../src/vault-api.js");
  assert.deepEqual([...DEFAULT_CUSTODY], ["ask", "vault", "broker"]);
  assert.equal(VAULT_API.preferences, "/vault/preferences");
  for (const v of DEFAULT_CUSTODY) {
    assert.equal(VaultPreferencesUpdate.safeParse({ default_custody: v }).success, true, v);
    assert.equal(VaultPreferences.safeParse({ default_custody: v }).success, true, v);
  }
  for (const bad of [{}, { default_custody: "" }, { default_custody: "Broker" }, { default_custody: "enclave" }, { default_custody: null }, { default_custody: "vault", extra: 1 }]) {
    assert.equal(VaultPreferencesUpdate.safeParse(bad).success, false, JSON.stringify(bad));
  }
});
