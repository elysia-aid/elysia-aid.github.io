#!/usr/bin/env node
// 재현 빌드 매니페스트(B4-1): dist/의 배포 파일마다 SHA-256을 계산해 dist/release.json을 만든다.
// - 사용: vite build 뒤 `node scripts/release-manifest.mjs [--dist dist] [--allow-dirty]`
// - 커밋하지 않은 변경이 있거나(commit -dirty) commit을 알 수 없으면 만들지 않는다(--allow-dirty는 로컬 확인용).
// - 제외: release.json 자신, csp.txt(배포 전에 지우는 빌드 부산물).
// - manifest_sha256 = SHA-256(파일 경로 오름차순 "sha256  path\n" 줄들). 같은 commit·같은 설정이면 누가 빌드해도 같아야 한다.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildInfo } from "./build-info.mjs";

export const EXCLUDE = new Set(["release.json", "csp.txt"]);

/** dir 아래 파일 → { "assets/x.js": sha256hex } (경로는 / 구분, 오름차순) */
export function hashFiles(dir, exclude = EXCLUDE) {
  const out = {};
  const walk = (rel) => {
    for (const name of readdirSync(path.join(dir, rel)).sort()) {
      const r = rel ? `${rel}/${name}` : name;
      const abs = path.join(dir, r);
      if (statSync(abs).isDirectory()) walk(r);
      else if (!exclude.has(r)) out[r] = createHash("sha256").update(readFileSync(abs)).digest("hex");
    }
  };
  walk("");
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** sha256sum 형식 줄을 이어 붙인 것의 SHA-256. 사람이 `sha256sum`으로도 다시 계산할 수 있다. */
export function manifestHash(files) {
  const lines = Object.entries(files).map(([p, h]) => `${h}  ${p}\n`).join("");
  return createHash("sha256").update(lines).digest("hex");
}

export function makeRelease(dir, { info = buildInfo(), allowDirty = false, serverOrigin = "", versions = {} } = {}) {
  if (!allowDirty && (info.commit === "unknown" || info.dirty))
    throw new Error(`release.json을 만들지 않습니다: ${info.commit === "unknown" ? "commit을 알 수 없음" : "커밋하지 않은 변경이 있음(-dirty)"}. 확인용이면 --allow-dirty`);
  const files = hashFiles(dir);
  return {
    name: "elysia-aid-vault",
    commit: info.commit,
    dirty: info.dirty,
    commit_time: info.time,
    server_origin: serverOrigin,
    ...versions,
    manifest_sha256: manifestHash(files),
    files,
  };
}

/** 빌드 결과 index.html의 CSP connect-src에서 서버 origin을 읽는다(빌드에 박힌 값 그대로) */
export function serverOriginFromDist(dir) {
  // Vite는 속성 값의 '를 &#39;로 쓴다
  const html = readFileSync(path.join(dir, "index.html"), "utf8").replaceAll("&#39;", "'").replaceAll("&#x27;", "'");
  const m = /connect-src 'self'(?: (https?:\/\/[^;"\s]+))?/.exec(html);
  return m?.[1] ?? "";
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const argv = process.argv.slice(2);
  const dir = path.resolve(argv.includes("--dist") ? argv[argv.indexOf("--dist") + 1] : "dist");
  const pnpm = /pnpm\/([\d.]+)/.exec(process.env.npm_config_user_agent ?? "")?.[1] ?? "unknown";
  try {
    const rel = makeRelease(dir, { allowDirty: argv.includes("--allow-dirty"), serverOrigin: serverOriginFromDist(dir), versions: { node: process.versions.node, pnpm } });
    writeFileSync(path.join(dir, "release.json"), `${JSON.stringify(rel, null, 2)}\n`);
    console.log(`release.json: commit ${rel.commit.slice(0, 12)}${rel.dirty ? " (dirty)" : ""} · 파일 ${Object.keys(rel.files).length}개 · manifest ${rel.manifest_sha256}`);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
