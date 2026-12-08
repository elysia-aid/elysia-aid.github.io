import { test } from "node:test";
import assert from "node:assert/strict";
import { exchangeDisplayName, exchangeVenueOf, practiceExchangeName, venueDisplayName, withExchangeWord } from "../src/exchange-name.js";
import { firstPrompts, practiceAccountNote } from "../src/prompts.js";

test("exchange display name: decided by exchange mode in one place (issue #19)", () => {
  assert.equal(exchangeDisplayName("mock-upbit"), "가상거래소(테스트)");
  // 실제 업비트(#12)를 연결하면 그때는 "업비트"
  assert.equal(exchangeDisplayName("upbit"), "업비트");
  assert.equal(exchangeDisplayName("mexc"), "MEXC");
  assert.equal(exchangeDisplayName("mock"), "MEXC");
  assert.equal(practiceExchangeName("mock"), "가상 MEXC");
  assert.equal(practiceExchangeName("mock-upbit"), "가상거래소(테스트)", "no doubled 가상");
  assert.equal(exchangeVenueOf("mock-upbit"), "upbit");
  assert.equal(exchangeVenueOf("upbit"), "upbit");
  assert.equal(exchangeVenueOf("mock"), "mexc");
});

test("venue display name follows the mode; unknown or other-family mode falls back to the real name (never shows real money as 가상)", () => {
  assert.equal(venueDisplayName("upbit", "mock-upbit"), "가상거래소(테스트)");
  assert.equal(venueDisplayName("upbit", "upbit"), "업비트");
  assert.equal(venueDisplayName("upbit"), "업비트");
  // 다른 계열 모드(MEXC 서버의 업비트 주소록 항목 등)는 모드를 쓰지 않는다
  assert.equal(venueDisplayName("upbit", "mexc"), "업비트");
  assert.equal(venueDisplayName("mexc", "mock-upbit"), "MEXC");
  assert.equal(venueDisplayName("mexc"), "MEXC");
  // 거래소 설정 없는 서버(#128): 계열 이름은 실제 이름 그대로
  assert.equal(venueDisplayName("mexc", "none"), "MEXC");
  assert.equal(venueDisplayName("upbit", "none"), "업비트");
});

test("no exchange configured (#128): display name, no practice note, public-price first prompts", () => {
  assert.equal(exchangeDisplayName("none"), "연결된 거래소 없음");
  assert.equal(practiceAccountNote("none"), null);
  const p = firstPrompts("none");
  assert.ok(p.length > 0);
  assert.doesNotMatch(p.join(" "), /잔고|출금|주문|가상/, "no exchange-account prompts");
  assert.match(p.join(" "), /시세|가격/);
});

test("withExchangeWord does not double 거래소", () => {
  assert.equal(withExchangeWord("MEXC"), "MEXC 거래소");
  assert.equal(withExchangeWord("가상거래소(테스트)"), "가상거래소(테스트)");
});

test("first prompts and practice note use the display name (mock-upbit has no 업비트 wording)", () => {
  assert.ok(firstPrompts("mock-upbit").includes("가상거래소(테스트) 잔고 보여 줘"));
  assert.doesNotMatch(firstPrompts("mock-upbit").join(" "), /업비트/);
  assert.match(practiceAccountNote("mock-upbit")!, /^이건 내 가상거래소\(테스트\) 연습 계정이라/);
  assert.match(practiceAccountNote("mock")!, /^이건 내 가상 MEXC 연습 계정이라/);
  assert.equal(practiceAccountNote("mexc"), null);
});
