import { test } from "node:test";
import assert from "node:assert/strict";
import { checkBrokerTag, signedBrokerTag, VENUE_CAPABILITIES, venueCapabilities, type VenueCapabilities } from "../src/venues.js";
import { checkTagAgainst, signedTagOf } from "../src/broker-tag.js";
import * as shared from "../src/index.js";

test("pure broker tag functions are not part of the package API", () => {
  assert.equal("signedTagOf" in shared, false);
  assert.equal("checkTagAgainst" in shared, false);
});

test("capability table covers every venue and records sources", () => {
  for (const [venue, caps] of Object.entries(VENUE_CAPABILITIES)) {
    assert.equal(caps.venue, venue);
    assert.ok(caps.sources.length > 0, `${venue}: sources`);
  }
  assert.equal(venueCapabilities("mexc").ipWhitelist.maxPerKey, 10);
});

test("MEXC broker tag is a header: missing configured id is reported as untagged, not refused", () => {
  assert.deepEqual(checkBrokerTag("mexc", { configuredId: "ELYSIA" }), { tagged: true });
  assert.deepEqual(checkBrokerTag("mexc", {}), { tagged: false, reason: "broker_id_not_set" });
  assert.deepEqual(checkBrokerTag("mexc", { configuredId: "" }), { tagged: false, reason: "broker_id_not_set" });
  assert.equal(signedBrokerTag("mexc"), null, "header tag is never put inside the signed payload");
});

test("unknown placement is reported as untagged with a reason", () => {
  assert.deepEqual(checkBrokerTag("upbit", { configuredId: "X" }), { tagged: false, reason: "placement_unknown" });
  assert.equal(signedBrokerTag("upbit"), null);
});

test("venue without a broker tag is reported as untagged with a reason", () => {
  // 표는 고정돼 바꿀 수 없으므로 판단 함수에 태그 위치를 직접 넣어 확인한다
  assert.deepEqual(checkTagAgainst({ placement: "none" }, { configuredId: "X" }), { tagged: false, reason: "venue_has_no_tag" });
});

test("signed_param placement: tag value must appear exactly once, otherwise untagged (not refused)", () => {
  // 표는 고정돼 바꿀 수 없으므로 판단 함수에 태그 위치를 직접 넣어 확인한다
  const t = { placement: "signed_param", param: "brokerId", value: "ELYSIA" } as const;
  assert.deepEqual(signedTagOf(t), { param: "brokerId", value: "ELYSIA" });
  assert.deepEqual(checkTagAgainst(t, { query: "symbol=BTCUSDT&brokerId=ELYSIA" }), { tagged: true });
  assert.deepEqual(checkTagAgainst(t, { query: "symbol=BTCUSDT&brokerId=OTHER" }), { tagged: false, reason: "signed_tag_missing" });
  assert.deepEqual(checkTagAgainst(t, { query: "brokerId=ELYSIA&brokerId=ELYSIA" }), { tagged: false, reason: "signed_tag_missing" });
  // 서버 설정값이 있어도 서명 대상 안에 없으면 태그 없음으로 본다
  assert.deepEqual(checkTagAgainst(t, { configuredId: "ELYSIA", query: "symbol=BTCUSDT" }), { tagged: false, reason: "signed_tag_missing" });
});

test("public functions read the same table the pure functions are given", () => {
  for (const venue of Object.keys(VENUE_CAPABILITIES) as (keyof typeof VENUE_CAPABILITIES)[]) {
    const t = VENUE_CAPABILITIES[venue].brokerTag;
    assert.deepEqual(signedBrokerTag(venue), signedTagOf(t));
    for (const sent of [{}, { configuredId: "X" }, { query: "brokerId=ELYSIA" }]) {
      assert.deepEqual(checkBrokerTag(venue, sent), checkTagAgainst(t, sent));
    }
  }
});

test("capability table is frozen down to nested objects and arrays", () => {
  const table = VENUE_CAPABILITIES as Record<string, VenueCapabilities>;
  assert.ok(Object.isFrozen(table));
  for (const caps of Object.values(table)) {
    assert.ok(Object.isFrozen(caps));
    assert.ok(Object.isFrozen(caps.signing));
    assert.ok(Object.isFrozen(caps.ipWhitelist));
    assert.ok(Object.isFrozen(caps.sources));
    if (typeof caps.brokerTag === "object") assert.ok(Object.isFrozen(caps.brokerTag));
  }
  // ESM은 strict mode라 고정된 객체에 쓰면 TypeError
  assert.throws(() => {
    table.mexc = { ...table.mexc!, brokerTag: { placement: "signed_param", param: "brokerId", value: "EVIL" } };
  }, TypeError);
  assert.throws(() => {
    (table.mexc!.brokerTag as { header: string }).header = "evil";
  }, TypeError);
  assert.throws(() => {
    (table.mexc!.sources as string[]).push("x");
  }, TypeError);
  assert.deepEqual(table.mexc!.brokerTag, { placement: "header", header: "source" });
});
