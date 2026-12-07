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

test("stamp refuses a missing or doubled placeholder and odd commit text", () => {
  assert.throws(() => stampServiceWorker("no marker", "abc1234"));
  assert.throws(() => stampServiceWorker(`${SW_BUILD_PLACEHOLDER}${SW_BUILD_PLACEHOLDER}`, "abc1234"));
  assert.throws(() => stampServiceWorker(sw, 'x"; alert(1); "'));
  assert.equal(stampServiceWorker(sw, "unknown").includes('"unknown"'), true);
});
