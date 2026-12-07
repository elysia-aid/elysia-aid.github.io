// node --test: 재현 빌드 매니페스트(B4-1)
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hashFiles, makeRelease, manifestHash, serverOriginFromDist } from "./release-manifest.mjs";
import { buildInfo, displayCommit } from "./build-info.mjs";

function fixture(files) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rel-test-"));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), c);
  }
  return dir;
}
const sha = (s) => createHash("sha256").update(s).digest("hex");
const CLEAN = { commit: "a".repeat(40), dirty: false, time: "2026-11-23T00:00:00.000Z", source: "git" };

test("hashFiles: sorted posix paths, nested dirs, excludes release.json and csp.txt", () => {
  const dir = fixture({ "index.html": "<html>", "assets/b.js": "b", "assets/a.js": "a", "csp.txt": "x", "release.json": "{}" });
  try {
    assert.deepEqual(hashFiles(dir), { "assets/a.js": sha("a"), "assets/b.js": sha("b"), "index.html": sha("<html>") });
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("manifestHash equals sha256 of sha256sum-style lines (re-computable by hand)", () => {
  const files = { "a.js": sha("a"), "index.html": sha("i") };
  assert.equal(manifestHash(files), sha(`${sha("a")}  a.js\n${sha("i")}  index.html\n`));
});

test("makeRelease: same content → same manifest; content change → different", () => {
  const d1 = fixture({ "index.html": "x", "assets/a.js": "1" });
  const d2 = fixture({ "assets/a.js": "1", "index.html": "x" });
  const d3 = fixture({ "index.html": "x", "assets/a.js": "2" });
  try {
    const r = (d) => makeRelease(d, { info: CLEAN }).manifest_sha256;
    assert.equal(r(d1), r(d2));
    assert.notEqual(r(d1), r(d3));
    const rel = makeRelease(d1, { info: CLEAN, serverOrigin: "https://aid.elysia.land", versions: { node: "22", pnpm: "11" } });
    assert.equal(rel.commit, CLEAN.commit);
    assert.equal(rel.commit_time, CLEAN.time);
    assert.equal(rel.server_origin, "https://aid.elysia.land");
  } finally {
    for (const d of [d1, d2, d3]) rmSync(d, { recursive: true });
  }
});

test("makeRelease refuses dirty or unknown commits unless allowed", () => {
  const d = fixture({ "index.html": "x" });
  try {
    assert.throws(() => makeRelease(d, { info: { ...CLEAN, dirty: true } }), /-dirty/);
    assert.throws(() => makeRelease(d, { info: { ...CLEAN, commit: "unknown" } }), /commit을 알 수 없음/);
    assert.equal(makeRelease(d, { info: { ...CLEAN, dirty: true }, allowDirty: true }).dirty, true);
  } finally {
    rmSync(d, { recursive: true });
  }
});

test("serverOriginFromDist reads the origin baked into the CSP (empty in demo builds)", () => {
  const withOrigin = fixture({ "index.html": `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'self' https://aid.elysia.land; manifest-src 'self'">` });
  const escaped = fixture({ "index.html": `<meta http-equiv="Content-Security-Policy" content="connect-src &#39;self&#39; https://aid.elysia.land; manifest-src &#39;self&#39;">` });
  const demo = fixture({ "index.html": `<meta http-equiv="Content-Security-Policy" content="connect-src 'self'; manifest-src 'self'">` });
  try {
    assert.equal(serverOriginFromDist(withOrigin), "https://aid.elysia.land");
    assert.equal(serverOriginFromDist(escaped), "https://aid.elysia.land", "Vite escapes ' as &#39;");
    assert.equal(serverOriginFromDist(demo), "");
  } finally {
    rmSync(escaped, { recursive: true });
    rmSync(withOrigin, { recursive: true });
    rmSync(demo, { recursive: true });
  }
});

test("buildInfo without git uses BUILD_COMMIT and SOURCE_DATE_EPOCH (Docker)", () => {
  const noGit = mkdtempSync(path.join(os.tmpdir(), "nogit-"));
  try {
    const i = buildInfo(noGit, { BUILD_COMMIT: "b".repeat(40), SOURCE_DATE_EPOCH: "1763856000" });
    assert.deepEqual(i, { commit: "b".repeat(40), dirty: false, time: new Date(1763856000 * 1000).toISOString(), source: "env" });
    assert.equal(displayCommit(i), "bbbbbbb");
    assert.equal(buildInfo(noGit, {}).commit, "unknown");
    assert.equal(buildInfo(noGit, { BUILD_COMMIT: "not-a-sha" }).commit, "unknown");
    assert.equal(displayCommit({ ...CLEAN, dirty: true }), "aaaaaaa-dirty");
  } finally {
    rmSync(noGit, { recursive: true });
  }
});
