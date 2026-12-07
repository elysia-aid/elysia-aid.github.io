import { test } from "node:test";
import assert from "node:assert/strict";
import { AiClientRevokeOptionsRequest, AiClientRevokeVerifyRequest, ConnectedAiClient, ConnectedAiClientsResponse, OAuthClientId } from "../src/vault-api.js";

/** #95: 금고 안 "연결된 AI 목록·끊기" 계약 */
const client = {
  client_id: "6f1c2b9e-7a1d-4a39-9d0e-2b6f3c1a0e55",
  name: "Claude",
  redirect_hosts: ["claude.ai"],
  connected_at: "2026-12-07T01:00:00.000Z",
  last_used_at: "2026-12-07T02:00:00.000Z",
};

test("ai clients: list item is strict and bounded", () => {
  assert.equal(ConnectedAiClient.safeParse(client).success, true);
  assert.equal(ConnectedAiClient.safeParse({ ...client, token: "x" }).success, false, "no unknown fields (no tokens in the list)");
  assert.equal(ConnectedAiClient.safeParse({ ...client, name: "" }).success, false);
  assert.equal(ConnectedAiClient.safeParse({ ...client, name: "가".repeat(81) }).success, false);
  assert.equal(ConnectedAiClient.safeParse({ ...client, redirect_hosts: Array(6).fill("a.example") }).success, false);
  assert.equal(ConnectedAiClientsResponse.safeParse({ clients: Array(51).fill(client) }).success, false);
});

test("ai clients: client id shape; revoke verify needs a passkey assertion", () => {
  for (const ok of ["6f1c2b9e-7a1d-4a39-9d0e-2b6f3c1a0e55", "abc_DEF.1:2"]) assert.equal(OAuthClientId.safeParse(ok).success, true, ok);
  for (const bad of ["", "a b", "a/b", "x".repeat(129)]) assert.equal(OAuthClientId.safeParse(bad).success, false, bad);
  assert.equal(AiClientRevokeOptionsRequest.safeParse({ client_id: client.client_id }).success, true);
  assert.equal(AiClientRevokeOptionsRequest.safeParse({ client_id: client.client_id, user_id: "u" }).success, false);
  assert.equal(AiClientRevokeVerifyRequest.safeParse({ flow_id: "f".repeat(43) }).success, false, "no passkey response → refused");
});
