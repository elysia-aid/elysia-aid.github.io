#!/usr/bin/env node
// 재현성 검사(B4-1): 같은 commit을 두 번 빌드해 매니페스트 해시가 같은지 본다.
//   A: 지금 작업 트리에서 빌드
//   B: HEAD를 임시 git worktree로 깨끗하게 꺼내 의존성을 새로 설치(--offline, lockfile 고정)한 뒤 빌드
// 다르면 다른 파일 목록을 보여 주고 실패(exit 1)한다.
// 사용(packages/vault): node scripts/repro-check.mjs [--origin https://aid.elysia.land] [--allow-dirty]
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildInfo } from "./build-info.mjs";
import { makeRelease } from "./release-manifest.mjs";

const argv = process.argv.slice(2);
const origin = argv.includes("--origin") ? argv[argv.indexOf("--origin") + 1] : "https://aid.elysia.land";
const allowDirty = argv.includes("--allow-dirty");
const vaultDir = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: vaultDir, encoding: "utf8" }).trim();
const relVault = path.relative(repoRoot, vaultDir);

const info = buildInfo(vaultDir);
if (info.dirty && !allowDirty) {
  console.error("커밋하지 않은 변경이 있어 비교가 의미 없습니다. 커밋한 뒤 실행하세요(확인용이면 --allow-dirty).");
  process.exit(1);
}

const tmp = mkdtempSync(path.join(os.tmpdir(), "vault-repro-"));
const wt = path.join(tmp, "wt");
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, VITE_SERVER_ORIGIN: origin } });
const build = (cwd, out) => {
  run("pnpm", ["exec", "vite", "build", "--outDir", out, "--emptyOutDir"], cwd);
  return makeRelease(out, { info: buildInfo(cwd), allowDirty: true });
};

let code = 0;
try {
  console.log(`commit ${info.commit.slice(0, 12)}${info.dirty ? " (dirty)" : ""} · origin ${origin}`);
  const a = build(vaultDir, path.join(tmp, "a"));
  console.log(`A (작업 트리)      manifest ${a.manifest_sha256}`);
  run("git", ["worktree", "add", "--detach", wt, "HEAD"], repoRoot);
  run("pnpm", ["install", "--frozen-lockfile", "--offline", "--filter", "@elysia-aid/vault..."], wt);
  const b = build(path.join(wt, relVault), path.join(tmp, "b"));
  console.log(`B (깨끗한 worktree) manifest ${b.manifest_sha256}`);
  if (a.manifest_sha256 === b.manifest_sha256) {
    console.log(`같음: 파일 ${Object.keys(a.files).length}개가 모두 일치합니다.`);
  } else {
    code = 1;
    const paths = new Set([...Object.keys(a.files), ...Object.keys(b.files)]);
    for (const p of [...paths].sort()) if (a.files[p] !== b.files[p]) console.log(`  다름: ${p}  A=${a.files[p]?.slice(0, 12) ?? "없음"}  B=${b.files[p]?.slice(0, 12) ?? "없음"}`);
    console.log(info.dirty ? "다름(작업 트리에 커밋하지 않은 변경이 있어 예상된 결과일 수 있음)" : "다름: 재현되지 않습니다.");
  }
} finally {
  try {
    execFileSync("git", ["worktree", "remove", "--force", wt], { cwd: repoRoot, stdio: "ignore" });
  } catch {
    /* worktree를 만들기 전에 실패 */
  }
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(code);
