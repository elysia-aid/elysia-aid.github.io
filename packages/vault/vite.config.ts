import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, type Plugin } from "vite";
// @ts-expect-error 같은 폴더의 JS 모듈(빌드 정보, release-manifest.mjs와 공유)
import { buildInfo, displayCommit } from "./scripts/build-info.mjs";
// @ts-expect-error 같은 폴더의 JS 모듈(sw.js에 commit 새기기, node 테스트와 공유)
import { stampServiceWorker } from "./scripts/sw-stamp.mjs";

const sharedSrc = fileURLToPath(new URL("../shared/src/index.ts", import.meta.url));
/** 금고에 내장하는 enclave 허용 측정값 목록(#156). 아래 bundledAllowlist가 같은 경로를 읽는다 */
const allowlistFile = fileURLToPath(new URL("../shared/enclave-allowlist.json", import.meta.url));
/** 정확히 같은 이름만 바꾼다(앞부분 일치로 "@elysia-aid/shared/enclave"가 index.ts/enclave로 바뀌지 않게, #156) */
const sharedAlias = [
  { find: /^@elysia-aid\/shared\/enclave$/, replacement: fileURLToPath(new URL("../shared/src/enclave/index.ts", import.meta.url)) },
  { find: /^@elysia-aid\/shared\/enclave-allowlist\.json$/, replacement: allowlistFile },
  { find: /^@elysia-aid\/shared$/, replacement: sharedSrc },
];

/** 빌드 결과에 함께 두는 내장 허용 목록 파일 이름(공개 측정값 기록과 대조, #155. scripts/export-enclave.mjs의 BUNDLED_ALLOWLIST_FILE과 같아야 한다) */
const BUNDLED_ALLOWLIST_FILE = "enclave-allowlist.json";

/**
 * 측정값 공개(#155 할 일 4): 번들에 들어간 허용 목록을 빌드 결과에 `enclave-allowlist.json`으로도 내보낸다.
 * 목록 모듈을 이 플러그인이 직접 읽어 번들러에 넘기므로(load), 내보낸 파일은 번들이 받은 내용과 같다(다른 경로에서 따로 읽지 않는다).
 * 공개 내보내기 검사(`scripts/export-vault.mjs --check`)가 이 파일과 공개 기록(enclave/allowlist.json)을 바이트 단위로 대조한다.
 * 목록이 번들에 들어가지 않았으면 빌드를 멈춘다. 파일은 release.json에도 들어가 배포 파일과 함께 대조된다.
 */
function bundledAllowlist(): Plugin {
  let loaded: string | null = null;
  return {
    name: "vault-enclave-allowlist",
    apply: "build",
    enforce: "pre",
    load(id) {
      if (id.split("?")[0] !== allowlistFile) return null;
      loaded = readFileSync(allowlistFile, "utf8");
      return loaded;
    },
    generateBundle() {
      if (loaded === null) this.error("the enclave allowlist was not bundled into the vault");
      // 공개 기록과 같은 모양(2칸 들여쓰기 + 줄바꿈)으로 쓴다
      this.emitFile({ type: "asset", fileName: BUNDLED_ALLOWLIST_FILE, source: `${JSON.stringify(JSON.parse(loaded), null, 2)}\n` });
    },
  };
}

/**
 * 서버 origin. 비어 있으면 데모 모드(서버 호출 없음). https만 허용(로컬 개발용 localhost·127.0.0.1 제외).
 * 127.0.0.1은 금고(localhost)와 aid 웹의 출처를 다르게 두는 로컬 e2e용이다(#93, 금고 GitHub Pages와 같은 구성).
 */
function serverOrigin(raw: string | undefined): string {
  if (!raw) return "";
  const u = new URL(raw);
  if (u.origin !== raw.replace(/\/$/, "")) throw new Error(`VITE_SERVER_ORIGIN must be a bare origin: ${raw}`);
  if (u.protocol !== "https:" && u.hostname !== "localhost" && u.hostname !== "127.0.0.1") throw new Error("VITE_SERVER_ORIGIN must be https");
  return u.origin;
}

/** 빌드 결과에만 CSP를 넣는다(개발 서버는 인라인 HMR 스크립트를 쓴다). 외부 스크립트 0개. */
function csp(origin: string): Plugin {
  const policy = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    `connect-src 'self'${origin ? ` ${origin}` : ""}`,
    "manifest-src 'self'",
    "worker-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
  return {
    name: "vault-csp",
    apply: "build",
    transformIndexHtml: () => [{ tag: "meta", attrs: { "http-equiv": "Content-Security-Policy", content: policy }, injectTo: "head-prepend" }],
    // 정적 서버가 같은 정책을 헤더로도 보내도록 파일로 내보낸다(Dockerfile이 Caddyfile에 넣고 지운다).
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "csp.txt", source: policy });
    },
  };
}

/**
 * 새 버전 안내(#124): 빌드 결과의 sw.js에 commit을 새긴다(scripts/sw-stamp.mjs). 새 배포마다 sw.js 내용이 달라져야
 * 브라우저가 새 서비스 워커를 설치하고 금고 화면이 "새 버전이 있습니다" 띠를 보여 준다. 같은 commit이면 같은 내용이다(재현 빌드 유지).
 * public/ 파일은 번들을 쓰기 전에 복사되므로 writeBundle에서 바꾼다.
 */
function swBuildStamp(commit: string): Plugin {
  return {
    name: "vault-sw-build",
    apply: "build",
    writeBundle(options) {
      const file = path.join(options.dir ?? "dist", "sw.js");
      writeFileSync(file, stampServiceWorker(readFileSync(file, "utf8"), commit));
    },
  };
}

export default defineConfig(({ command, mode }) => {
  // MODE=test는 시험용 바꿔 끼우기(허용 목록·믿는 루트)를 받는다(src/enclave). 배포 빌드로 만들지 않는다(#156)
  if (command === "build" && mode === "test") throw new Error("the vault must not be built with --mode test");
  const env = loadEnv(mode, process.cwd(), "VITE_");
  const origin = serverOrigin(env.VITE_SERVER_ORIGIN);
  // 재현 빌드(B4-1): 번들에는 commit만 넣는다(시각은 넣지 않음 — .git이 없는 Docker 빌드도 같은 번들이 나오게).
  // commit 시각은 release.json에 기록한다.
  const info = buildInfo();
  return {
    resolve: { alias: sharedAlias },
    define: {
      __BUILD_COMMIT__: JSON.stringify(displayCommit(info)),
      __SERVER_ORIGIN__: JSON.stringify(origin),
      // Pacifica 테스트넷 agent 키 화면(#84)은 빌드에 켠 경우에만 들어간다. 기본은 꺼짐(production 빌드에 넣지 않음, 규칙 11)
      __PACIFICA_TESTNET__: JSON.stringify(env.VITE_PACIFICA_TESTNET === "1"),
    },
    plugins: [bundledAllowlist(), csp(origin), swBuildStamp(displayCommit(info))],
    // 폰 테스트용 cloudflared quick tunnel만 허용한다(Vite 기본값은 localhost 외 Host 헤더 차단).
    preview: { allowedHosts: [".trycloudflare.com"] },
    build: {
      target: "es2022",
      assetsInlineLimit: 0,
      modulePreload: { polyfill: false },
      sourcemap: false,
    },
  };
});
