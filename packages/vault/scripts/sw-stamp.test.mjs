// node --test: sw.js에 빌드 commit 새기기(#124 새 버전 안내)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SW_BUILD_PLACEHOLDER, stampServiceWorker } from "./sw-stamp.mjs";

const sw = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");

test("sw.js carries the build placeholder exactly once and gets the commit stamped in", () => {
  assert.equal(sw.split(SW_BUILD_PLACEHOLDER).length, 2);
  const a = stampServiceWorker(sw, "abc1234");
  const b = stampServiceWorker(sw, "def5678-dirty");
  assert.ok(a.includes('"abc1234"') && !a.includes(SW_BUILD_PLACEHOLDER));
  assert.notEqual(a, b, "a new build changes sw.js, so the browser installs a new worker");
  assert.equal(stampServiceWorker(sw, "abc1234"), a, "same commit → same bytes (reproducible build)");
});

test("sw.js waits for the user before taking over (no skipWaiting on install)", () => {
  assert.doesNotMatch(sw, /addEventListener\("install",[^\n]*skipWaiting/);
  assert.match(sw, /type === "skip-waiting"\) self\.skipWaiting\(\)/);
});

test("notification text is English by default and Korean only when the vault stored \"ko\" (#134)", () => {
  // 금고 화면(src/i18n/index.ts)과 같은 자리를 읽어야 한다
  const i18n = readFileSync(new URL("../src/i18n/index.ts", import.meta.url), "utf8");
  assert.match(i18n, /SW_LANG_CACHE = "aid-pref"/);
  assert.match(i18n, /SW_LANG_URL = "\/__aid_lang"/);
  assert.match(sw, /caches\.open\("aid-pref"\)/);
  assert.match(sw, /c\.match\("\/__aid_lang"\)/);
  assert.match(sw, /return v === "ko" \? "ko" : "en";/);
  assert.match(sw, /catch \{\s*return "en";/);
  assert.match(sw, /title: "AID Vault"/);
  assert.match(sw, /title: "AID 금고"/);
});

test("stamp refuses a missing or doubled placeholder and odd commit text", () => {
  assert.throws(() => stampServiceWorker("no marker", "abc1234"));
  assert.throws(() => stampServiceWorker(`${SW_BUILD_PLACEHOLDER}${SW_BUILD_PLACEHOLDER}`, "abc1234"));
  assert.throws(() => stampServiceWorker(sw, 'x"; alert(1); "'));
  assert.equal(stampServiceWorker(sw, "unknown").includes('"unknown"'), true);
});
