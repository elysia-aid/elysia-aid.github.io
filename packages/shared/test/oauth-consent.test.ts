import { test } from "node:test";
import assert from "node:assert/strict";
import { OAuthConsentOptionsRequest, OAuthConsentVerifyResponse, safeOAuthRedirect } from "../src/vault-api.js";

test("oauth consent (#93): the vault follows only https or loopback http redirects from the server", () => {
  assert.equal(safeOAuthRedirect("https://claude.ai/api/mcp/auth_callback?code=abc&state=s"), "https://claude.ai/api/mcp/auth_callback?code=abc&state=s");
  assert.equal(safeOAuthRedirect("http://localhost:33418/callback?code=x"), "http://localhost:33418/callback?code=x");
  assert.equal(safeOAuthRedirect("http://127.0.0.1:9/cb"), "http://127.0.0.1:9/cb");
  assert.equal(safeOAuthRedirect("http://evil.example/cb"), null, "plain http to a non-loopback host");
  assert.equal(safeOAuthRedirect("javascript:alert(1)"), null);
  assert.equal(safeOAuthRedirect("data:text/html,hi"), null);
  assert.equal(safeOAuthRedirect("https://user:pw@example.com/cb"), null, "credentials in the URL");
  assert.equal(safeOAuthRedirect("not a url"), null);
});

test("oauth consent (#93): request id and verify response shapes are strict", () => {
  assert.equal(OAuthConsentOptionsRequest.safeParse({ req: "a".repeat(43) }).success, true);
  assert.equal(OAuthConsentOptionsRequest.safeParse({ req: "a".repeat(42) }).success, false);
  assert.equal(OAuthConsentOptionsRequest.safeParse({ req: "a".repeat(43), extra: 1 }).success, false);
  const ok = { confirm_id: "b".repeat(43), client: { name: "테스트 AI", redirect_host: "claude.ai" }, account: { name: null, code: "PDAS", vault_device: null } };
  assert.equal(OAuthConsentVerifyResponse.safeParse(ok).success, true);
  assert.equal(OAuthConsentVerifyResponse.safeParse({ ...ok, user_id: "usr_x" }).success, false, "no extra fields such as the full user id");
});
