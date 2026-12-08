import { describe, expect, it } from "vitest";
import { useLangForTest } from "../src/i18n/index.js";
import { addressEditor, stepDefs, stepper, storedSummary } from "../src/ui/onboarding.js";
import { claudeSteps, codeCompareBox, connectedAiLine, installGuide, limitsDiagram, replacedCard } from "../src/ui/guide.js";
import { addKeyView, keyListView, PURPOSE_LABEL } from "../src/ui/key-perms.js";
import { mockPermissionPicker } from "../src/ui/mock-perms.js";
import { accountLine } from "../src/ui/space.js";
import { revokeSteps, STAGE_TITLE } from "../src/key-guide.js";
import { approvalSummary, fmtCoin, fmtQuote } from "../src/upbit-format.js";
import { parseUpbitWallet } from "../src/upbit-wallet.js";
import { DemoVaultApi } from "../src/api.js";
import type { VaultKey } from "../src/envelope.js";

/**
 * 이슈 #134: 가입·온보딩, 설치 안내, 키 안내·권한 화면의 두 언어.
 * 영어(기본)로 그리면 한글이 없고, 한국어를 고르면 기존 문구 그대로다.
 * 예외(한글이 남아도 되는 것): 서버가 준 값, shared 패키지 문구(describeKeyUsage 등), 업비트 계열 표시 이름(server-env).
 */
const HANGUL = /[가-힣]/;
const DEAD = "0x000000000000000000000000000000000000dEaD";
const UPBIT_NAME = "Virtual exchange (test)";
const KEY: VaultKey = { purpose: "combined", access_key: "mx0-dummy-access-key-01", signing_key_id: "dummy-signing-key-id-0001", hint: "mx0-…y-01" };
const ENV = { venue: "mexc" as const, mock: false };

/** shared 패키지 문구가 들어가는 곳(.key-perms의 할 수 있는 일 등, 용도 검사 문장)을 빼고 화면 문구만 모은다 */
function ownText(el: HTMLElement): string {
  return [...el.querySelectorAll("h3, label, button, summary, option, li, .muted, [hidden]")]
    .filter((e) => !e.closest(".key-perms"))
    .map((e) => e.textContent ?? "")
    .join("\n");
}

describe("onboarding screens in English (#134)", () => {
  it("sign-up steps, stepper and stored summary have no Korean", () => {
    useLangForTest("en");
    for (const defs of [stepDefs(true, false, "mexc", UPBIT_NAME), stepDefs(false, false, "mexc", UPBIT_NAME), stepDefs(false, true, "upbit", UPBIT_NAME)]) {
      for (let step = 1; step <= defs.length + 1; step++) expect(stepper(defs, step).textContent).not.toMatch(HANGUL);
    }
    const ol = stepper(stepDefs(true, false, "mexc", UPBIT_NAME), 2);
    expect(ol.getAttribute("aria-label")).toBe("Setup steps");
    expect(ol.textContent).toContain("Account + vault passkey");
    expect(ol.textContent).toContain("Why ");
    const stored = storedSummary(true, "mexc", UPBIT_NAME);
    expect(stored.textContent).toContain("What's stored where");
    expect(stored.textContent).toContain("The server holds no key that can move money.");
    expect(stored.textContent).not.toMatch(HANGUL);
    expect(storedSummary(false, "upbit", UPBIT_NAME).textContent).not.toMatch(HANGUL);
    const editor = document.createElement("div");
    editor.append(...addressEditor([], () => {}).fields);
    expect(editor.textContent).toContain("Add address");
    expect(editor.textContent).not.toMatch(HANGUL);
  });

  it("install guide, limits diagram and Claude steps have no Korean", () => {
    useLangForTest("en");
    for (const kind of ["ios", "android", "desktop"] as const) {
      for (const hasRecord of [false, true]) expect((installGuide(kind, false, hasRecord) as HTMLElement).textContent).not.toMatch(HANGUL);
    }
    const ios = installGuide("ios", false) as HTMLElement;
    expect(ios.textContent).toContain("You opened this in Safari");
    expect(ios.textContent).toContain("AID Vault");
    const d = limitsDiagram({ per_tx_usd: 100, per_day_usd: 3000 }, "upbit");
    expect(d.textContent).toContain("$100 per transaction · $3,000 per day");
    expect(d.textContent).not.toMatch(HANGUL);
    expect(limitsDiagram(null, "mexc").textContent).not.toMatch(HANGUL);
    const steps = claudeSteps("https://aid.example/mcp", "AB12");
    expect(steps.textContent).toContain("URL: https://aid.example/mcp");
    // #142: 설정 → 플러그인 → 추가 → 커스텀 커넥터
    expect([...steps.querySelectorAll("strong")].map((s) => s.textContent).slice(0, 4)).toEqual(["Settings", "Plugins", "Add", "Custom connector"]);
    expect(steps.textContent).not.toMatch(HANGUL);
    expect(codeCompareBox(null).textContent).not.toMatch(HANGUL);
    expect(replacedCard("Signed in elsewhere.", () => {}).textContent).not.toMatch(HANGUL);
    expect((connectedAiLine(undefined, 2) as HTMLElement).textContent).not.toMatch(HANGUL);
    expect(accountLine({ name: null, code: "PDAS" }).textContent).toBe("This vault's account Unnamed account · Account code PDAS");
  });

  it("key management pieces have no Korean in their own text", () => {
    useLangForTest("en");
    const list = keyListView({ keys: [KEY], primaryId: KEY.signing_key_id }, ENV);
    expect(list.querySelector("h3")?.textContent).toBe("Combined key (trade + withdraw) · mx0-…y-01 Primary key");
    expect(ownText(list)).not.toMatch(HANGUL);
    expect(list.textContent).toContain("How to revoke this key on the exchange");
    const add = addKeyView(ENV);
    expect(ownText(add)).not.toMatch(HANGUL);
    expect(add.textContent).toContain("Add key (biometric)");
    expect(addKeyView({ venue: "mexc", mock: true }).textContent).not.toMatch(HANGUL);
    expect(mockPermissionPicker().el.textContent).not.toMatch(HANGUL);
    expect(PURPOSE_LABEL.withdraw).toBe("Withdrawal key");
    expect(STAGE_TITLE[2]).toBe("Step 2 · Trading key: approve each order on your phone");
    for (const s of [...revokeSteps("mexc", false), ...revokeSteps("mexc", true), ...revokeSteps("upbit", false)]) expect(s).not.toMatch(HANGUL);
  });

  it("approval summaries keep the values and translate only the words", () => {
    useLangForTest("en");
    const api = new DemoVaultApi();
    expect(fmtQuote("10000", "KRW")).toBe("10,000 KRW");
    expect(fmtCoin("0.01", "ETH")).toBe("0.01 ETH");
    expect(approvalSummary(api.createUpbitOrder({ market: "KRW-BTC", side: "bid", price: "10000" }))).toBe("KRW-BTC buy 10,000 KRW");
    expect(approvalSummary(api.createUpbitWithdraw({ currency: "ETH", net_type: "ETH", to_label: "my wallet", address: DEAD, amount: "0.01" }))).toBe("0.01 ETH → 'my wallet' (ETH network)");
    expect(approvalSummary(api.createWithdraw({ coin: "EL", netWork: "ETH", to_label: "my wallet", address: DEAD, amount: "500" }))).toBe("Withdraw 500 EL → my wallet");
    const bad = parseUpbitWallet({ label: "", netWork: "ETH", address: DEAD, memo: "" });
    expect(bad.ok === false && bad.error).toBe("Enter the label, network, and address.");
  });
});

describe("onboarding screens in Korean (#134)", () => {
  it("keeps the existing Korean wording", () => {
    useLangForTest("ko");
    const ol = stepper(stepDefs(true, false, "mexc", UPBIT_NAME), 2);
    expect(ol.textContent).toContain("계정 + 금고 패스키");
    expect(ol.textContent).toContain("하는 일 초대 코드로 계정을 만들고");
    expect((installGuide("ios", false) as HTMLElement).textContent).toContain("Safari를 닫고, 홈 화면에 생긴 AID 금고 아이콘으로 엽니다.");
    expect(limitsDiagram({ per_tx_usd: 100, per_day_usd: 300 }, "mexc").textContent).toContain("1회 $100 · 하루 $300");
    expect(claudeSteps("https://aid.example/mcp", null).textContent).toContain("추가를 누르고 커스텀 커넥터를 고릅니다.");
    expect(PURPOSE_LABEL.combined).toBe("합친 키(거래+출금)");
    expect(fmtQuote("10000", "KRW")).toBe("10,000원");
    expect(accountLine({ name: null, code: "PDAS" }).textContent).toBe("이 금고의 계정 이름 없는 계정 · 계정 코드 PDAS");
  });
});
