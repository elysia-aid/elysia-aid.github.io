import { test } from "node:test";
import assert from "node:assert/strict";
import { describeKeyUsage, keyComposition, keyUsage, type KeyPermissions } from "../src/key-composition.js";

const k = (read: KeyPermissions["read"], trade: KeyPermissions["trade"], withdraw: KeyPermissions["withdraw"]): KeyPermissions => ({ read, trade, withdraw });

test("read-only key is the only key the server may store (D19)", () => {
  assert.equal(keyUsage(k("yes", "no", "no")).serverStore, true);
  assert.equal(keyUsage(k("yes", "yes", "no")).serverStore, false);
  assert.equal(keyUsage(k("yes", "no", "yes")).serverStore, false);
  assert.equal(keyUsage(k("yes", "unknown", "no")).serverStore, false, "unknown trade is treated as present");
});

test("withdraw permission forces approval on every use and forbids delegation and local signer (D38)", () => {
  for (const u of [keyUsage(k("yes", "yes", "yes")), keyUsage(k("no", "yes", "yes"))]) {
    assert.equal(u.approvalEveryUse, true);
    assert.equal(u.delegate, false);
    assert.equal(u.localSigner, false);
  }
  const trade = keyUsage(k("yes", "yes", "no"));
  assert.equal(trade.approvalEveryUse, false);
  assert.equal(trade.delegate, true);
  assert.equal(trade.localSigner, true);
});

test("unverifiable withdraw permission is treated as present (fail closed)", () => {
  const u = keyUsage(k("yes", "yes", "unknown"));
  assert.equal(u.effective.withdraw, true);
  assert.equal(u.approvalEveryUse, true);
  assert.equal(u.delegate, false);
  assert.deepEqual(u.assumed, ["withdraw"]);
});

test("key compositions A-D", () => {
  assert.equal(keyComposition([k("yes", "no", "no"), k("no", "yes", "no"), k("no", "no", "yes")]), "A");
  // 거래소가 거래·출금 키에 읽기를 기본으로 켜도 A
  assert.equal(keyComposition([k("yes", "no", "no"), k("yes", "yes", "no"), k("yes", "no", "yes")]), "A");
  assert.equal(keyComposition([k("yes", "yes", "no"), k("no", "no", "yes")]), "B");
  assert.equal(keyComposition([k("yes", "no", "no"), k("no", "yes", "yes")]), "C");
  assert.equal(keyComposition([k("yes", "yes", "yes")]), "D");
});

test("staged onboarding compositions (D31)", () => {
  // 1단계: 조회 키만
  assert.equal(keyComposition([k("yes", "no", "no")]), "stage1");
  // 2단계: 조회 키 + 거래 키(거래 키에 읽기가 있든 없든)
  assert.equal(keyComposition([k("yes", "no", "no"), k("yes", "yes", "no")]), "stage2");
  assert.equal(keyComposition([k("yes", "no", "no"), k("no", "yes", "no")]), "stage2");
  // 확인하지 못한 권한은 있는 것으로 본다: 단계로 분류하지 않는다
  assert.equal(keyComposition([k("yes", "no", "unknown")]), "other");
  assert.equal(keyComposition([k("yes", "unknown", "no")]), "other");
  assert.equal(keyComposition([k("yes", "no", "no"), k("no", "yes", "unknown")]), "C");
  // 그 밖의 조합은 그대로 other
  assert.equal(keyComposition([]), "other");
  assert.equal(keyComposition([k("yes", "yes", "no")]), "other");
  assert.equal(keyComposition([k("no", "yes", "no")]), "other");
  assert.equal(keyComposition([k("yes", "no", "no"), k("yes", "no", "no")]), "other");
  assert.equal(keyComposition([k("yes", "yes", "no"), k("yes", "yes", "no")]), "other");
});

test("description tells what the key can and cannot do", () => {
  const d = describeKeyUsage(keyUsage(k("yes", "yes", "yes")));
  assert.ok(d.can.some((s) => s.includes("매번 폰 승인")));
  assert.ok(d.notes.some((s) => s.includes("위임")));
  const r = describeKeyUsage(keyUsage(k("yes", "no", "no")));
  assert.deepEqual(r.cannot, ["사고팔기", "거래소 밖으로 출금"]);
  assert.ok(r.notes[0]!.includes("서버에 암호화해 보관"));
  const u = describeKeyUsage(keyUsage(k("yes", "no", "unknown")));
  assert.ok(u.notes.some((s) => s.includes("출금")));
});
