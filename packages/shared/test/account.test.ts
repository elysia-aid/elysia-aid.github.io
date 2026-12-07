import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountBrief, accountCode, accountLabel } from "../src/account.js";

test("account: code is 4 upper-case chars after usr_, label shows name and code", () => {
  assert.equal(accountCode("usr_PDasssc85n0IUs7o"), "PDAS");
  assert.equal(accountLabel({ name: "테스터", code: "PUEO" }), "테스터 · 계정 PUEO");
  assert.equal(accountLabel({ name: null, code: "PDAS" }), "이름 없는 계정 · 계정 PDAS");
  assert.equal(AccountBrief.safeParse({ name: null, code: "PDAS", vault_device: null }).success, true);
  assert.equal(AccountBrief.safeParse({ name: "a", code: "pdas", vault_device: null }).success, false);
});
