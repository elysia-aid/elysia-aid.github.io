// 빌드 정보(B4-1 재현 빌드). vite.config.ts와 release-manifest.mjs가 같이 쓴다.
// 재현성: 빌드 시각 대신 commit 시각을 쓴다. 같은 commit이면 같은 값이 번들에 들어간다.
import { execFileSync } from "node:child_process";

const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/**
 * commit: 전체 SHA. .git이 없으면(Docker) BUILD_COMMIT 환경변수, 그것도 없으면 "unknown".
 * dirty: 커밋하지 않은 변경이 있으면 true(.git이 없으면 판단 불가 → false, 배포 플랫폼이 commit에서 빌드한다고 본다).
 * time: commit 시각(ISO). .git이 없으면 SOURCE_DATE_EPOCH, 그것도 없으면 "unknown".
 */
export function buildInfo(cwd = process.cwd(), env = process.env) {
  try {
    const commit = git(["rev-parse", "HEAD"], cwd);
    const dirty = git(["status", "--porcelain"], cwd) !== "";
    const time = new Date(git(["log", "-1", "--format=%cI"], cwd)).toISOString();
    return { commit, dirty, time, source: "git" };
  } catch {
    const commit = /^[0-9a-f]{7,40}$/.test(env.BUILD_COMMIT ?? "") ? env.BUILD_COMMIT : "unknown";
    const epoch = Number(env.SOURCE_DATE_EPOCH);
    const time = Number.isFinite(epoch) && epoch > 0 ? new Date(epoch * 1000).toISOString() : "unknown";
    return { commit, dirty: false, time, source: "env" };
  }
}

/** 화면 표시용: 짧은 SHA(+ -dirty) */
export function displayCommit(info) {
  return info.commit === "unknown" ? "unknown" : info.commit.slice(0, 7) + (info.dirty ? "-dirty" : "");
}
