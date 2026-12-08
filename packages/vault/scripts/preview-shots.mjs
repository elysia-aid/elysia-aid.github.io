// 미리보기(#/preview) 모든 화면을 모바일 폭(375px)으로 캡처한다. 예시 데이터만 쓰고, 서버·저장소·패스키를 쓰지 않는다.
// 사용법: pnpm --filter @elysia-aid/vault preview-shots <스크린샷 폴더>
// (vite build 뒤 데모 빌드를 띄워 캡처한다. macOS sandbox 안에서는 Chromium이 뜨지 않을 수 있다)
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { preview } from "vite";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("..", import.meta.url));
const outDir = process.argv[2];
assert.ok(outDir, "스크린샷 폴더를 인자로 주세요");
mkdirSync(outDir, { recursive: true });

const server = await preview({ root, preview: { host: "localhost", port: 8789, strictPort: true }, logLevel: "warn" });
const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 2 });
  // 화면 언어(#134): 기본은 영어. PREVIEW_LANG=ko 로 한국어 화면을 캡처한다
  if (process.env.PREVIEW_LANG === "ko") await ctx.addInitScript(() => localStorage.setItem("aid.lang", "ko"));
  const page = await ctx.newPage();
  const errors = [];
  const requests = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("request", (r) => requests.push(r.url()));
  await page.goto("http://localhost:8789/#/preview");
  await page.waitForSelector("#preview-band");
  const slugs = await page.$$eval("#preview-pick option", (os) => os.map((o) => o.value));
  let n = 0;
  for (const slug of slugs) {
    await page.goto(`http://localhost:8789/#/preview/${slug}`);
    await page.waitForSelector(".preview-screen");
    await page.screenshot({ path: `${outDir}/${String(++n).padStart(2, "0")}-${slug}.png`, fullPage: true });
    console.log(`✔ ${slug}`);
  }
  // 미리보기는 같은 origin의 정적 파일 말고는 아무 곳에도 요청하지 않는다
  const foreign = requests.filter((u) => !u.startsWith("http://localhost:8789/"));
  assert.deepEqual(foreign, [], "no requests outside the static vault build");
  assert.deepEqual(errors, []);
  console.log(`${n}개 화면 캡처: ${outDir}`);
} finally {
  await browser.close();
  await server.close();
}
