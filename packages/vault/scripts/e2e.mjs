// 금고 전 흐름 스모크 테스트: headless Chromium + CDP 가상 인증기(PRF 지원).
// 실기기 확인을 대신하지 않는다(실제 플랫폼 인증기·저장소 정책은 기기마다 다름).
// 사용법: pnpm --filter @elysia-aid/vault e2e  [스크린샷 폴더]
// 데모 모드 빌드(VITE_SERVER_ORIGIN 없음)만 대상으로 한다. 더미 값만 쓴다.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { preview } from "vite";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("..", import.meta.url));
const shotsDir = process.argv[2];
const SECRET = "dummy-secret-not-a-real-key";
const ACCESS = "mx0-dummy-access-key";

const server = await preview({ root, preview: { host: "localhost", port: 8788, strictPort: true }, logLevel: "warn" });
const browser = await chromium.launch();
try {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  // 이 스모크 테스트는 한국어 문구로 화면을 찾는다(#134: 금고 기본 언어는 영어이므로 한국어를 고른 기기로 연다)
  await ctx.addInitScript(() => localStorage.setItem("aid.lang", "ko"));
  const page = await ctx.newPage();
  const errors = [];
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("dialog", (d) => d.dismiss());

  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });

  let n = 0;
  const shot = async (name) => shotsDir && page.screenshot({ path: `${shotsDir}/${String(++n).padStart(2, "0")}-${name}.png`, fullPage: true });
  const click = (name) => page.getByRole("button", { name, exact: true }).click();
  const see = (text) => page.waitForSelector(`text=${text}`, { timeout: 10_000 });
  const step = (msg) => console.log(`✔ ${msg}`);

  await page.goto("http://localhost:8788/");
  await see("이 기기에 금고가 없습니다");
  await shot("welcome");

  // 온보딩 (MEXC는 "다른 거래소" 아래)
  await page.locator("summary", { hasText: "다른 거래소" }).click();
  await click("MEXC로 시작하기");
  await click("그래도 이 화면에서 계속");
  await click("패스키 만들기");
  await page.waitForSelector("section.card h2:text-is(\"출금 주소록\")", { timeout: 10_000 });
  await click("주소 추가");
  await click("다음");
  await page.locator("input").first().fill(ACCESS);
  await page.locator("input[type=password]").fill(SECRET);
  await click("다음");
  const limits = page.locator("input[inputmode=decimal]");
  await limits.nth(0).fill("5000");
  await limits.nth(1).fill("100");
  await click("다음");
  await see("금고를 저장했습니다");
  await shot("saved");
  step("onboarding: passkey(PRF) → address book → key → policy → sealed");

  const record = await page.evaluate(
    () => new Promise((res) => { const r = indexedDB.open("aid-vault"); r.onsuccess = () => { const g = r.result.transaction("vault").objectStore("vault").get("record"); g.onsuccess = () => res(JSON.stringify(g.result)); }; }),
  );
  assert.ok(!record.includes(SECRET) && !record.includes(ACCESS), "stored record must not contain plaintext keys");
  step("stored record has no plaintext keys");

  // 정상 출금 승인
  await click("완료");
  await see("대기 중 승인");
  await click("출금 요청 만들기");
  await page.locator(".list-item").first().click();
  await see("출금 승인 요청");
  await shot("detail");
  await click("생체 인증 후 승인");
  await see("승인 완료");
  await see("서버 재검증 통과");
  await shot("approved");
  step("withdraw approved, signed query passes demo server re-check");

  // 현물 매수 승인
  await click("목록으로");
  await click("현물 매수 요청 만들기 (ELUSDT 20 USDT)");
  await page.locator(".list-item").first().click();
  await click("생체 인증 후 승인");
  await see("승인 완료");
  step("spot order approved");

  // 한도 초과 → 서명하지 않음
  await click("목록으로");
  await page.locator("input[inputmode=decimal]").fill("5001");
  await click("출금 요청 만들기");
  await page.locator(".list-item").first().click();
  await click("생체 인증 후 승인");
  await see("금고 정책에 맞지 않아");
  await shot("policy");
  step("over-limit request is not signed and is rejected");

  // 거절
  await click("목록으로");
  await page.locator("input[inputmode=decimal]").fill("1");
  await click("출금 요청 만들기");
  await page.locator(".list-item").first().click();
  await click("거절");
  await see("대기 중인 요청이 없습니다");
  step("user rejection removes the request");

  // 금고 확인(재잠금 해제)
  await page.reload();
  await click("금고 열어 확인 (생체 인증)");
  await see("잠금 해제 성공");
  step("vault reopens after reload");

  // 설정·진단, service worker
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await see("진단");
  await page.waitForFunction(() => navigator.serviceWorker.getRegistration().then((r) => !!r));
  await shot("settings");
  step("settings render, service worker registered");

  // 금고 수정(A-4): 한도 올리기 → 실행 키 교체 → 이전에 막히던 5001 EL 출금이 새 키로 서명되어 통과
  await click("한도·키 수정");
  await click("현재 한도 불러오기 (생체 인증)");
  const editLimits = page.locator("input[inputmode=decimal]");
  await editLimits.nth(0).waitFor();
  assert.equal(await editLimits.nth(0).inputValue(), "5000", "current limit is loaded");
  await editLimits.nth(0).fill("10000");
  await click("저장 (생체 인증)");
  await see("저장했습니다");
  const NEW_SECRET = "dummy-new-secret-not-real";
  // 키 관리(#45): 목록을 열고 주 키의 "이 키 교체"에서 새 키를 넣는다
  await click("키 목록 보기 (생체 인증)");
  await page.getByText("이 키 교체").click();
  await page.getByLabel("새 Access Key").fill("mx0-dummy-new-access");
  await page.getByLabel("새 Secret Key").fill(NEW_SECRET);
  await click("새 키로 교체 (생체 인증)");
  await see("교체했습니다");
  await shot("vault-edit");
  const after = await page.evaluate(
    () => new Promise((res) => { const r = indexedDB.open("aid-vault"); r.onsuccess = () => { const g = r.result.transaction("vault").objectStore("vault").get("record"); g.onsuccess = () => res(JSON.stringify(g.result)); }; }),
  );
  assert.ok(!after.includes(NEW_SECRET) && !after.includes(SECRET), "edited record holds no secret");
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await click("홈");
  await page.locator("input[inputmode=decimal]").fill("5001");
  await click("출금 요청 만들기");
  await page.locator(".list-item").first().click();
  await click("생체 인증 후 승인");
  await see("서버 재검증 통과");
  step("vault edit: limit raised, execution key replaced (no secret stored), next approval signs with the new key");

  const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
  assert.match(csp ?? "", /script-src 'self'/);
  assert.deepEqual(errors, []);
  step("CSP present, no console errors");

  // ── 가상 업비트: 새 저장소(새 컨텍스트)에서 처음부터 ──────────────────
  const uctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await uctx.addInitScript(() => localStorage.setItem("aid.lang", "ko"));
  const up = await uctx.newPage();
  const uerr = [];
  up.on("console", (m) => m.type() === "error" && uerr.push(m.text()));
  up.on("pageerror", (e) => uerr.push(String(e)));
  up.on("dialog", (d) => d.dismiss());
  const ucdp = await uctx.newCDPSession(up);
  await ucdp.send("WebAuthn.enable");
  await ucdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });
  const ushot = async (name) => shotsDir && up.screenshot({ path: `${shotsDir}/${String(++n).padStart(2, "0")}-upbit-${name}.png`, fullPage: true });
  const uclick = (name) => up.getByRole("button", { name, exact: true }).click();
  const usee = (text) => up.waitForSelector(`text=${text}`, { timeout: 10_000 });

  await up.goto("http://localhost:8788/");
  await usee("이 기기에 금고가 없습니다");
  await uclick("가상거래소(테스트)로 시작하기");
  await uclick("그래도 이 화면에서 계속");
  await uclick("패스키 만들기");
  await up.waitForSelector("section.card h2:text-is(\"출금 주소록\")", { timeout: 10_000 });
  await usee("ETH 네트워크");
  await ushot("address-book");
  await uclick("다음");
  await uclick("가상거래소(테스트) 테스트 거래 키 사용");
  await usee("한도는 자산 수량 기준입니다");
  await ushot("limits");
  await uclick("다음");
  await usee("금고를 저장했습니다");
  step("upbit onboarding: test wallet auto-filled (1 wallet), test key, KRW/coin limits, sealed");

  await uclick("완료");
  await usee("데모: 가상거래소(테스트) 요청 만들기");
  await uclick("가상거래소(테스트) 매수 요청 만들기 (KRW-BTC 10,000원)");
  await up.locator(".list-item").first().click();
  await usee("KRW-BTC 매수 10,000원");
  await ushot("buy-detail");
  await uclick("생체 인증 후 승인");
  await usee("서버 재검증 통과");
  step("upbit market buy shows 'KRW-BTC 매수 10,000원', HS512 JWT passes demo re-check");

  await uclick("목록으로");
  await uclick("가상거래소(테스트) 출금 요청 만들기");
  await up.locator(".list-item").first().click();
  await usee("ETH 0.01개 → '내 메타마스크'(ETH 네트워크)");
  await ushot("withdraw-detail");
  await uclick("생체 인증 후 승인");
  await usee("서버 재검증 통과");
  step("upbit withdraw shows 'ETH 0.01개 → …(ETH 네트워크)', signed and re-checked");

  await uclick("목록으로");
  await uclick("가상거래소(테스트) 매도 요청 만들기 (KRW-BTC BTC 0.0001개)");
  await up.locator(".list-item").first().click();
  await uclick("생체 인증 후 승인");
  await usee("서버 재검증 통과");
  step("upbit market sell signed");

  const urec = await up.evaluate(
    () => new Promise((res) => { const r = indexedDB.open("aid-vault"); r.onsuccess = () => { const t = r.result.transaction("vault").objectStore("vault"); const g = t.get("signing_key"); g.onsuccess = () => res({ exchange: g.result.exchange, alg: g.result.alg, hash: g.result.key.algorithm.hash.name, extractable: g.result.key.extractable }); }; }),
  );
  assert.deepEqual(urec, { exchange: "upbit", alg: "HMAC-SHA512", hash: "SHA-512", extractable: false });
  step("stored key records exchange=upbit, HMAC-SHA512, non-extractable");

  await uclick("목록으로");
  await uclick("금고 열어 확인 (생체 인증)");
  await usee("잠금 해제 성공");
  await up.waitForSelector("dl.kv dd:text-is('가상거래소(테스트)')", { timeout: 10_000 });
  // 이슈 #19: 가상 모드 화면에는 "업비트"가 사용자 문구로 남지 않는다
  assert.ok(!(await up.locator("body").innerText()).includes("업비트"), "no 업비트 wording on the mock exchange vault");
  await ushot("vault-check");
  assert.deepEqual(uerr, []);
  step("upbit: no console errors");
  await uctx.close();
} finally {
  await browser.close();
  await server.close();
}
