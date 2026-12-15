import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ArbMandate, MAX_RECEIPT_STOPS, arbMandateDigestHex, arbSigningPhase, canonicalJson, checkArbMandate, serializeArbMandate, type ArbMandateInput, type ArbReceiptStop } from "../src/arb-mandate.js";
import { MANDATE_VECTORS, T0, DAY } from "./arb-fixtures.js";

const dec = new TextDecoder();

test("mandate vectors: canonical bytes are exactly the hand-written string", () => {
  for (const v of MANDATE_VECTORS) {
    assert.equal(dec.decode(serializeArbMandate(v.input)), v.canonical, v.name);
  }
});

test("mandate vectors: SHA-256 via WebCrypto equals the fixed vector and node:crypto", async () => {
  for (const v of MANDATE_VECTORS) {
    assert.equal(await arbMandateDigestHex(v.input), v.sha256, v.name);
    assert.equal(createHash("sha256").update(v.canonical, "utf8").digest("hex"), v.sha256, `${v.name} (node:crypto)`);
  }
});

/** 객체 키 순서를 거꾸로 만든 깊은 사본(배열 순서는 그대로) */
function reverseKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(reverseKeys);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v)
        .reverse()
        .map((k) => [k, reverseKeys((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

test("serialization does not depend on input key order", () => {
  for (const v of MANDATE_VECTORS) {
    assert.equal(dec.decode(serializeArbMandate(reverseKeys(v.input) as ArbMandateInput)), v.canonical, v.name);
  }
});

test("serialization refuses invalid mandates (shape is checked before bytes are made)", () => {
  const base = MANDATE_VECTORS[0]!.input;
  assert.throws(() => serializeArbMandate({ ...base, serial: 0 }));
  assert.throws(() => serializeArbMandate({ ...base, version: 2 as 1 }));
  assert.throws(() => serializeArbMandate({ ...base, run_id: "run_short" }));
  assert.throws(() => serializeArbMandate({ ...base, extra: true } as ArbMandateInput));
  assert.throws(() => serializeArbMandate({ ...base, exit_qty_allowance: ["1.0", "1"] }));
});

test("canonicalJson: only safe integers, plain objects, ascii snake_case keys, no undefined or lone surrogates", () => {
  assert.equal(canonicalJson({ b: 1, a: [true, null, "x"] }), '{"a":[true,null,"x"],"b":1}');
  assert.equal(canonicalJson(-0), "0");
  assert.equal(canonicalJson("한\n\"✓"), '"한\\n\\"✓"');
  assert.throws(() => canonicalJson(1.5));
  assert.throws(() => canonicalJson(2 ** 53));
  assert.throws(() => canonicalJson(Number.NaN));
  assert.throws(() => canonicalJson({ a: undefined }));
  assert.throws(() => canonicalJson({ B: 1 }));
  assert.throws(() => canonicalJson({ "a-b": 1 }));
  assert.throws(() => canonicalJson("\uD800"));
  assert.throws(() => canonicalJson(new Date(0)));
  assert.throws(() => canonicalJson(1n));
  // eslint-disable-next-line no-sparse-arrays
  assert.throws(() => canonicalJson([, 1]));
  assert.throws(() => canonicalJson(Object.assign([1], { extra: 2 })));
});

type Ctx = Parameters<typeof checkArbMandate>[1];
const RUN = "run_0123456789abcdefTEST";
/** 벡터 2(재봉인)가 쓰는 영수증: 같은 run, 이전 위임장(serial 1)에서 낸 것. 다리는 (거래소, 마켓, 방향)으로 짝짓는다 */
const NO_STOPS: ArbReceiptStop[] = [];
const R_DEX = { venue: "mock-dex", market: "ETH-PERP", side: "short", account_scope: "shared", entry_qty: "0.0125", exit_qty: "0", stop_reserved_qty: "0", stop_orders: NO_STOPS, baseline_trigger: "3100", spent_notional_usdc: "37.5" } as const;
const R_CEX = { venue: "mock-cex-a", market: "ETHUSDT", side: "long", account_scope: "dedicated", entry_qty: "0.0125", exit_qty: "0", stop_reserved_qty: "0", stop_orders: NO_STOPS, baseline_trigger: null, spent_notional_usdc: "37.5" } as const;
const RECEIPT = { run_id: RUN, serial: 1, legs: [R_DEX, R_CEX] as const };
type Pos = { side: "long" | "short" | "flat"; qty: string };
const pos = (a: Pos, b: Pos) => [a, b] as const;
/** 벡터 2 재봉인 때 금고가 조회한 거래소 포지션: 다리 0(mock-dex, 공유, 숏) 0.0125, 다리 1(mock-cex-a, 전용, 롱) 0.02 */
const POSITIONS = pos({ side: "short", qty: "0.0125" }, { side: "long", qty: "0.02" });
/** 벡터 2가 대체하는 위임장의 탈출 최종 만료 */
const PREV_EXIT = T0 + 8 * DAY;
const NO_RUNS = { active: [], used: [] };
/** 벡터 2가 대체하는 위임장은 새 예산이라 직전 탈출 허용이 없다(null) */
const RESEAL_CTX: Partial<Ctx> = { lastReceipt: RECEIPT, exchangePositions: POSITIONS, previousRunId: RUN, previousExitExpiresS: PREV_EXIT, previousExitAllowance: null, runs: NO_RUNS };

test("checkArbMandate: valid vectors pass in test mode", () => {
  const [fresh, reseal] = MANDATE_VECTORS;
  assert.deepEqual(checkArbMandate(ArbMandate.parse(fresh!.input), { mode: "test", lastSerial: null, nowS: T0, runs: NO_RUNS }), { ok: true }, fresh!.name);
  assert.deepEqual(checkArbMandate(ArbMandate.parse(reseal!.input), { mode: "test", lastSerial: null, nowS: T0 + DAY, ...RESEAL_CTX }), { ok: true }, reseal!.name);
});

/** 새 예산 위임장(벡터 1) 변형 검사 */
const check = (over: Partial<ArbMandateInput>, ctx: Partial<Ctx> = {}) => {
  const r = checkArbMandate(ArbMandate.parse({ ...MANDATE_VECTORS[0]!.input, ...over }), { mode: "test", lastSerial: null, nowS: T0, runs: NO_RUNS, ...ctx });
  return r.ok ? ["ok"] : [...new Set(r.reasons.map((x) => x.code))];
};
/** 재봉인 위임장(벡터 2) 변형 검사 */
const checkReseal = (over: Partial<ArbMandateInput>, ctx: Partial<Ctx> = {}) => {
  const r = checkArbMandate(ArbMandate.parse({ ...MANDATE_VECTORS[1]!.input, ...over }), { mode: "test", lastSerial: null, nowS: T0 + DAY, ...RESEAL_CTX, ...ctx });
  return r.ok ? ["ok"] : [...new Set(r.reasons.map((x) => x.code))];
};

test("decision (가): a reseal (previous_serial set) is exit-only; a new budget needs previous_serial null", () => {
  // (재봉인 벡터는 발급이 진입 시작보다 하루 늦어 진입 시작 대조도 함께 걸린다)
  assert.deepEqual(checkReseal({ entry: "enabled", exit_qty_allowance: null }), ["reseal_must_be_exit_only", "entry_start_not_issued_at"]);
  // 진입 시작을 발급 시각에 맞춰도 재봉인은 진입 예산을 다시 채우지 못한다
  const p = MANDATE_VECTORS[1]!.input.params;
  const fresh = { params: { ...p, window: { ...p.window, entry_start_s: T0 + DAY, entry_expires_s: T0 + 7 * DAY, exit_expires_s: T0 + 8 * DAY } } };
  assert.deepEqual(checkReseal({ ...fresh, entry: "enabled", exit_qty_allowance: null }), ["reseal_must_be_exit_only"]);
  // 같은 부팅 안 교체(lastSerial 있음)도 마찬가지다
  assert.deepEqual(checkReseal({ ...fresh, serial: 3, previous_serial: 2, entry: "enabled", exit_qty_allowance: null }, { lastSerial: 2 }), ["reseal_must_be_exit_only"]);
  // previous_serial 없는 탈출 전용은 모양이 틀렸다(영수증을 승계할 위임장이 없음)
  assert.ok(checkReseal({ previous_serial: null }).includes("exit_allowance_mismatch"));
});

test("checkArbMandate: serial must increase and name the last seen serial as previous", () => {
  assert.deepEqual(checkReseal({ serial: 1, previous_serial: 1 }, { lastReceipt: { ...RECEIPT, serial: 1 } }), ["serial_not_increasing"]);
  // (영수증 serial 1 뒤의 serial 2·3은 탈출 전용이라 그 공유 다리 허용 기록이 있어야 한다)
  const grants = [2, 3].map((serial) => ({ serial, venue: "mock-dex", market: "ETH-PERP", side: "short" as const, qty: "0" }));
  assert.deepEqual(checkReseal({ serial: 3, previous_serial: 2 }, { lastSerial: 3, previousExitAllowance: grants }), ["serial_not_increasing"]);
  assert.deepEqual(checkReseal({ serial: 4, previous_serial: 3 }, { lastSerial: 3, previousExitAllowance: grants }), ["ok"]);
  // 새 예산 위임장은 새 키라서 그 키의 일련번호가 처음이어야 한다: 이미 본 키에 previous null로 오면 거부
  assert.deepEqual(check({ serial: 4 }, { lastSerial: 3 }), ["serial_not_increasing"]);
  assert.deepEqual(checkReseal({ serial: 5, previous_serial: 2 }, { lastSerial: 3, previousExitAllowance: grants }), ["serial_not_increasing"]);
  // 재봉인은 바로 다음 일련번호만(재부팅 뒤 lastSerial null이어도 번호를 건너뛰지 못한다)
  assert.deepEqual(checkReseal({ serial: 5, previous_serial: 3 }, { lastSerial: null, previousExitAllowance: grants }), ["serial_not_increasing"]);
  // 재부팅 뒤(lastSerial null) 재봉인은 이전 일련번호를 밝힐 수 있다
  assert.deepEqual(checkReseal({}, { lastSerial: null }), ["ok"]);
  // 마지막으로 본 일련번호를 빠뜨리면(JS 호출자 등) 통과시키지 않는다
  const m = ArbMandate.parse(MANDATE_VECTORS[0]!.input);
  const r = checkArbMandate(m, { mode: "test", nowS: T0 } as unknown as Ctx);
  assert.ok(!r.ok && r.reasons.some((x) => x.code === "serial_not_increasing"));
});

const allow = (a: string, b: string) => ({ exit_qty_allowance: [a, b] as [string, string] });

test("reseal, dedicated leg: allowance is capped by the exchange position only (receipt totals do not cap it)", () => {
  // 다리 1(전용): 영수증 0.0125보다 커도 거래소 포지션 0.02 이하면 통과
  assert.deepEqual(checkReseal(allow("0.0125", "0.02")), ["ok"]);
  assert.deepEqual(checkReseal(allow("0.0125", "0")), ["ok"], "zero is allowed");
  assert.deepEqual(checkReseal(allow("0.0125", "0.0201")), ["exit_allowance_over_position"]);
  assert.deepEqual(checkReseal(allow("0.0125", "999999999999")), ["exit_allowance_over_position"]);
});

test("reseal, shared leg: allowance ≤ min(receipt of the same run, exchange position); no receipt means refusal", () => {
  // 다리 0(공유): 거래소 포지션이 영수증보다 커도 영수증 값을 넘지 못한다(거래소는 실행 몫과 개인 몫을 구분하지 못함)
  const bigShort = pos({ side: "short", qty: "1" }, { side: "long", qty: "0.02" });
  assert.deepEqual(checkReseal(allow("0.0126", "0"), { exchangePositions: bigShort }), ["exit_allowance_over_receipt"]);
  // 거래소 포지션이 영수증보다 작으면(손절 체결 등) 거래소 값이 상한
  const smallShort = pos({ side: "short", qty: "0.01" }, { side: "long", qty: "0.02" });
  assert.deepEqual(checkReseal(allow("0.0125", "0"), { exchangePositions: smallShort }), ["exit_allowance_over_position"]);
  assert.deepEqual(checkReseal(allow("0.01", "0"), { exchangePositions: smallShort }), ["ok"]);
  // 쓸 수 있는 영수증이 없으면 재봉인 자체를 거부한다(결정 2차 5)
  const R = "reseal_receipt_required";
  assert.deepEqual(checkReseal({}, { lastReceipt: undefined }), [R], "no receipt");
  assert.deepEqual(checkReseal({}, { lastReceipt: null }), [R]);
  assert.deepEqual(checkReseal({}, { lastReceipt: { ...RECEIPT, run_id: "run_ZZZZZZZZZZZZZZZZZZZZ" } }), [R], "receipt of another run");
  assert.deepEqual(checkReseal({}, { lastReceipt: { ...RECEIPT, serial: 2 } }), [R], "receipt newer than the replaced mandate");
  assert.deepEqual(checkReseal({}, { lastReceipt: { ...RECEIPT, legs: [{ ...R_DEX, entry_qty: "0.01250" }, R_CEX] } }), [R], "non-canonical receipt");
  assert.deepEqual(checkReseal({}, { lastReceipt: { ...RECEIPT, legs: [{ ...R_DEX, spent_notional_usdc: "37.5000001" }, R_CEX] } }), [R], "spent budget beyond USDC precision");
  // 영수증에 같은 (거래소, 마켓, 방향) 다리가 없으면 거부
  assert.deepEqual(checkReseal({}, { lastReceipt: { ...RECEIPT, legs: [{ ...R_DEX, market: "BTC-PERP" }, R_CEX] } }), [R]);
  // 탈출·손절 누적·기준 손절 필드가 빠졌거나 정규 표기가 아니면 영수증을 쓰지 않는다
  const { exit_qty: _e, ...noExit } = R_DEX;
  assert.deepEqual(checkReseal({}, { lastReceipt: { ...RECEIPT, legs: [noExit, R_CEX] } as never }), [R], "receipt without exit total");
  assert.deepEqual(checkReseal({}, { lastReceipt: { ...RECEIPT, legs: [{ ...R_DEX, stop_reserved_qty: "0.0" }, R_CEX] } }), [R]);
  const { baseline_trigger: _b, ...noBaseline } = R_DEX;
  assert.deepEqual(checkReseal({}, { lastReceipt: { ...RECEIPT, legs: [noBaseline, R_CEX] } as never }), [R], "receipt without baseline stop");
  assert.deepEqual(checkReseal({}, { lastReceipt: { ...RECEIPT, legs: [{ ...R_DEX, baseline_trigger: "0" }, R_CEX] } }), [R]);
  assert.deepEqual(checkReseal({}, { lastReceipt: { ...RECEIPT, legs: [{ ...R_DEX, baseline_trigger: "3100.0" }, R_CEX] } }), [R]);
});

test("issue #81: the receipt carries each leg's possibly-live stop ids; a malformed list makes the receipt unusable", () => {
  const R = "reseal_receipt_required";
  const stop = (id: string, qty: string, reserved: string) => ({ client_order_id: id, qty, reserved_qty: reserved });
  const withStops = (stops: unknown, reserved = "0.0125") => ({ ...RECEIPT, legs: [{ ...R_DEX, stop_reserved_qty: reserved, stop_orders: stops }, R_CEX] }) as never;
  // 진입 0.0125 = 손절 예약 0.0125(두 진입의 손절 0.005 + 0.0075). 남은 몫 0이라 허용 0만 된다
  assert.deepEqual(checkReseal(allow("0", "0"), { lastReceipt: withStops([stop("s1", "0.005", "0.005"), stop("s2", "0.0075", "0.0075")]) }), ["ok"]);
  // 남은 예약 합이 손절 예약보다 작은 것은 된다(예약 합 ≤ stop_reserved_qty)
  assert.deepEqual(checkReseal(allow("0", "0"), { lastReceipt: withStops([stop("s1", "0.005", "0.002")]) }), ["ok"]);
  // 목록이 없는 예전 영수증(#81 전)은 받는다: 이어받을 ID가 없어 재봉인 다리가 예전 손절을 다시 서명하지 못할 뿐이다(리뷰 3회차 지적 4)
  const { stop_orders: _s, ...noList } = R_DEX;
  assert.deepEqual(checkReseal(allow("0", "0"), { lastReceipt: { ...RECEIPT, legs: [noList, R_CEX] } as never }), ["ok"], "receipt without stop ids");
  // 청산 쌍 누적(사용자 결정 2026-12-06): 있으면 남은 예약 = 처음 수량 − 청산 쌍 누적이어야 한다
  const paired = (id: string, qty: string, reserved: string, p: string) => ({ ...stop(id, qty, reserved), paired_qty: p });
  assert.deepEqual(checkReseal(allow("0", "0"), { lastReceipt: withStops([paired("s1", "0.005", "0.002", "0.003")], "0.002") }), ["ok"]);
  assert.deepEqual(checkReseal({}, { lastReceipt: withStops([paired("s1", "0.005", "0.002", "0.002")], "0.002") }), [R], "reserved ≠ first − paired");
  assert.deepEqual(checkReseal({}, { lastReceipt: withStops([paired("s1", "0.005", "0.005", "0.00")]) }), [R], "non-canonical paired quantity");
  // 한 손절 ID는 한 다리에만 있다
  const both = { ...RECEIPT, legs: [{ ...R_DEX, stop_orders: [stop("s1", "0.005", "0")] }, { ...R_CEX, stop_orders: [stop("s1", "0.005", "0")] }] } as never;
  const one = { ...RECEIPT, legs: [{ ...R_DEX, stop_orders: [stop("s1", "0.005", "0")] }, { ...R_CEX, stop_orders: [stop("s2", "0.005", "0")] }] } as never;
  assert.deepEqual(checkReseal(allow("0", "0"), { lastReceipt: one }), ["ok"]);
  assert.deepEqual(checkReseal({}, { lastReceipt: both }), [R], "same stop id on both legs");
  // 남은 예약 합이 손절 예약보다 크거나, 남은 예약이 처음 수량보다 크거나, ID가 겹치거나, 모양이 틀리면 거부
  assert.deepEqual(checkReseal({}, { lastReceipt: withStops([stop("s1", "0.01", "0.01"), stop("s2", "0.01", "0.01")]) }), [R], "reserved sum over stop_reserved_qty");
  assert.deepEqual(checkReseal({}, { lastReceipt: withStops([stop("s1", "0.005", "0.006")]) }), [R], "reserved over its first quantity");
  assert.deepEqual(checkReseal({}, { lastReceipt: withStops([stop("s1", "0.005", "0.005"), stop("s1", "0.005", "0.005")]) }), [R], "duplicate id");
  assert.deepEqual(checkReseal({}, { lastReceipt: withStops([stop("s 1", "0.005", "0.005")]) }), [R], "id shape");
  assert.deepEqual(checkReseal({}, { lastReceipt: withStops([stop("s1", "0", "0")]) }), [R], "first quantity must be > 0");
  assert.deepEqual(checkReseal({}, { lastReceipt: withStops([stop("s1", "0.0050", "0.005")]) }), [R], "non-canonical quantity");
  const many = Array.from({ length: MAX_RECEIPT_STOPS + 1 }, (_, i) => stop(`s${i}`, "0.0001", "0"));
  assert.deepEqual(checkReseal({}, { lastReceipt: withStops(many) }), [R], "list longer than the cap");
  // 공유 다리: 예약이 0이어도(탈출 쌍 뒤 탈출 일부 체결 교체본으로 커졌을 수 있는 손절) 목록에 남고, 처음 수량 합은 진입 누적(0.0125) 이하여야 한다
  assert.deepEqual(checkReseal(allow("0", "0"), { lastReceipt: withStops([stop("s1", "0.005", "0"), stop("s2", "0.0075", "0.0075")], "0.0075") }), ["ok"]);
  assert.deepEqual(checkReseal({}, { lastReceipt: withStops([stop("s1", "100", "0"), stop("s2", "0.0075", "0.0075")], "0.0075") }), [R], "first quantities over the entry total");
});

test("decision B: shared leg allowance ≤ receipt entry total − exit total − stop reservation (decision A: one reduction budget)", () => {
  const bigShort = pos({ side: "short", qty: "1" }, { side: "long", qty: "0.02" });
  const receipt = (exit: string, stop: string) => ({ ...RECEIPT, legs: [{ ...R_DEX, exit_qty: exit, stop_reserved_qty: stop }, R_CEX] as const });
  // 진입 0.0125 − 탈출 0.005 = 0.0075
  assert.deepEqual(checkReseal(allow("0.0075", "0"), { exchangePositions: bigShort, lastReceipt: receipt("0.005", "0") }), ["ok"]);
  assert.deepEqual(checkReseal(allow("0.0076", "0"), { exchangePositions: bigShort, lastReceipt: receipt("0.005", "0") }), ["exit_allowance_over_receipt"]);
  // 거래소에 남은 손절이 잡아 둔 몫도 뺀다: 0.0125 − 0.005 − 0.0075 = 0
  assert.deepEqual(checkReseal(allow("0", "0"), { exchangePositions: bigShort, lastReceipt: receipt("0.005", "0.0075") }), ["ok"]);
  assert.deepEqual(checkReseal(allow("0.000001", "0"), { exchangePositions: bigShort, lastReceipt: receipt("0.005", "0.0075") }), ["exit_allowance_over_receipt"]);
  // 누적이 진입보다 크면(있어서는 안 되는 값) 남은 몫은 0으로 본다
  assert.deepEqual(checkReseal(allow("0.000001", "0"), { exchangePositions: bigShort, lastReceipt: receipt("0.0125", "0.0125") }), ["exit_allowance_over_receipt"]);
  // 거래소 포지션이 더 작으면 그것이 상한(min)
  const smallShort = pos({ side: "short", qty: "0.002" }, { side: "long", qty: "0.02" });
  assert.deepEqual(checkReseal(allow("0.003", "0"), { exchangePositions: smallShort, lastReceipt: receipt("0.005", "0") }), ["exit_allowance_over_position"]);
  // 전용 계정 다리는 영수증 누적과 상관없이 거래소 포지션이 상한
  const ded = { ...RECEIPT, legs: [R_DEX, { ...R_CEX, exit_qty: "0.0125", stop_reserved_qty: "0.0125" }] as const };
  assert.deepEqual(checkReseal(allow("0.0125", "0.02"), { lastReceipt: ded }), ["ok"]);
});

test("decision 2nd-4: on a shared leg every exit allowance the vault granted from the receipt's serial on counts as used (chained reseals add up)", () => {
  const bigShort = pos({ side: "short", qty: "1" }, { side: "long", qty: "0.02" });
  const dex = (serial: number, qty: string) => ({ serial, venue: "mock-dex", market: "ETH-PERP", side: "short" as const, qty });
  // 영수증(serial 1)을 낸 위임장의 허용 0.005: 그 뒤 탈출 영수증이 금고에 오지 않았을 수 있으므로 뺀다 → 0.0075
  assert.deepEqual(checkReseal(allow("0.0075", "0"), { exchangePositions: bigShort, previousExitAllowance: [dex(1, "0.005")] }), ["ok"]);
  assert.deepEqual(checkReseal(allow("0.0076", "0"), { exchangePositions: bigShort, previousExitAllowance: [dex(1, "0.005")] }), ["exit_allowance_over_receipt"]);
  // 다른 다리(전용)의 허용은 이 다리에서 빼지 않는다
  const other = [{ serial: 1, venue: "mock-cex-a", market: "ETHUSDT", side: "long" as const, qty: "0.0125" }];
  assert.deepEqual(checkReseal(allow("0.0125", "0"), { exchangePositions: bigShort, previousExitAllowance: other }), ["ok"]);

  // 연쇄 재봉인(serial 4가 3을 대체, 금고 영수증은 여전히 serial 1): serial 2·3의 허용을 모두 뺀다
  const chain = { serial: 4, previous_serial: 3 };
  assert.deepEqual(checkReseal({ ...chain, ...allow("0.0045", "0") }, { exchangePositions: bigShort, previousExitAllowance: [dex(2, "0.004"), dex(3, "0.004")] }), ["ok"]);
  assert.deepEqual(checkReseal({ ...chain, ...allow("0.0046", "0") }, { exchangePositions: bigShort, previousExitAllowance: [dex(2, "0.004"), dex(3, "0.004")] }), ["exit_allowance_over_receipt"]);
  // 영수증 뒤 일련번호의 기록이 하나라도 빠지면 거부(serial 2를 빼서 그 허용을 되살리지 못한다)
  assert.deepEqual(checkReseal({ ...chain, ...allow("0", "0") }, { exchangePositions: bigShort, previousExitAllowance: [dex(3, "0.004")] }), ["exit_allowance_over_receipt"]);
  assert.deepEqual(checkReseal({ ...chain, ...allow("0", "0") }, { exchangePositions: bigShort, previousExitAllowance: null }), ["exit_allowance_over_receipt"]);
  // 대체하는 위임장보다 뒤의 기록은 세지 않는다(쓰이지 않음), 같은 (일련번호, 다리) 중복은 거부
  assert.deepEqual(checkReseal(allow("0.0125", "0"), { exchangePositions: bigShort, previousExitAllowance: [dex(5, "0.01")] }), ["ok"]);
  assert.deepEqual(checkReseal(allow("0", "0"), { exchangePositions: bigShort, previousExitAllowance: [dex(1, "0.001"), dex(1, "0.001")] }), ["exit_allowance_over_receipt"]);

  // 기록을 빠뜨리거나 모양이 틀리면 거부(null = 탈출 전용 위임장을 승인한 적 없음)
  assert.deepEqual(checkReseal({}, { previousExitAllowance: undefined }), ["exit_allowance_over_receipt"]);
  assert.deepEqual(checkReseal({}, { previousExitAllowance: [{ ...dex(1, "0.005"), qty: "0.0050" }] }), ["exit_allowance_over_receipt"]);
  assert.deepEqual(checkReseal({}, { previousExitAllowance: [{ venue: "mock-dex", market: "ETH-PERP", side: "short", qty: "0.005" }] as never }), ["exit_allowance_over_receipt"]);
});

test("reseal: receipt legs are matched by venue/market/side, not by order (swapped legs cannot borrow the other leg's value)", () => {
  const p = MANDATE_VECTORS[1]!.input.params;
  const swapped = { params: { ...p, legs: [p.legs[1], p.legs[0]] as unknown as typeof p.legs } };
  const swappedPos = pos({ side: "long", qty: "0.02" }, { side: "short", qty: "1" });
  assert.deepEqual(checkReseal({ ...swapped, ...allow("0.02", "0.0125") }, { exchangePositions: swappedPos }), ["ok"]);
  // 공유 다리 영수증 0.01, 전용 다리 영수증 5: 순서를 바꿔도 공유 다리 상한은 0.01이다
  const receipt = { ...RECEIPT, legs: [{ ...R_DEX, entry_qty: "0.01" }, { ...R_CEX, entry_qty: "5" }] as const };
  assert.deepEqual(checkReseal({ ...swapped, ...allow("0.02", "0.0125") }, { exchangePositions: swappedPos, lastReceipt: receipt }), ["exit_allowance_over_receipt"]);
});

test("reseal: an exchange position in the other direction is not an exit basis for the leg", () => {
  const wrongSide = pos({ side: "short", qty: "0.0125" }, { side: "short", qty: "0.02" });
  assert.deepEqual(checkReseal({}, { exchangePositions: wrongSide }), ["exit_allowance_over_position"]);
  const flat = pos({ side: "short", qty: "0.0125" }, { side: "flat", qty: "0" });
  assert.deepEqual(checkReseal(allow("0.0125", "0"), { exchangePositions: flat }), ["ok"]);
  assert.deepEqual(checkReseal(allow("0.0125", "0"), { exchangePositions: pos({ side: "short", qty: "0.0125" }, { side: "flat", qty: "1" }) }), ["exit_allowance_over_position"], "flat must be zero");
});

test("reseal: exchange position and previous run id are required; the run must be the same", () => {
  assert.deepEqual(checkReseal({}, { exchangePositions: undefined }), ["exit_allowance_over_position"]);
  assert.deepEqual(checkReseal({}, { exchangePositions: null }), ["exit_allowance_over_position"]);
  assert.deepEqual(checkReseal({}, { exchangePositions: pos({ side: "short", qty: "0.0125" }, { side: "long", qty: "0.020" }) }), ["exit_allowance_over_position"], "non-canonical position");
  assert.deepEqual(checkReseal({}, { previousRunId: undefined }), ["reseal_run_mismatch"]);
  assert.deepEqual(checkReseal({}, { previousRunId: "run_ZZZZZZZZZZZZZZZZZZZZ" }), ["reseal_run_mismatch"]);
  // 새 예산 위임장에는 탈출 허용 수량을 두지 않는다
  assert.deepEqual(check({ exit_qty_allowance: ["1", "1"] }), ["exit_allowance_mismatch"]);
});

test("decision 2nd-5: every exit-only reseal needs the receipt (dedicated legs too), so a shared leg cannot be relabeled dedicated", () => {
  const p = MANDATE_VECTORS[1]!.input.params;
  const dedicatedOnly = { params: { ...p, legs: [{ ...p.legs[0], account_scope: "dedicated" as const, personal_reduction_accepted: false }, p.legs[1]] as typeof p.legs } };
  // 영수증을 빼서 공유→전용 변경 검사를 건너뛰지 못한다
  assert.deepEqual(checkReseal(dedicatedOnly, { lastReceipt: null }), ["reseal_receipt_required"]);
  const dedReceipt = { ...RECEIPT, legs: [{ ...R_DEX, account_scope: "dedicated" }, R_CEX] as const };
  assert.deepEqual(checkReseal(dedicatedOnly, { lastReceipt: dedReceipt }), ["ok"]);
  // 영수증이 그 다리를 공유 계정으로 적고 있으면 전용으로 바꾼 재봉인을 거부한다
  assert.deepEqual(checkReseal(dedicatedOnly), ["account_scope_changed"]);
});

test("decision: a reseal cannot extend the final exit expiry of the mandate it replaces", () => {
  assert.deepEqual(checkReseal({}, { previousExitExpiresS: T0 + 8 * DAY }), ["ok"]);
  assert.deepEqual(checkReseal({}, { previousExitExpiresS: T0 + 8 * DAY - 1 }), ["exit_window_extended"]);
  assert.deepEqual(checkReseal({}, { previousExitExpiresS: undefined }), ["exit_window_extended"], "not given means refusal");
  assert.deepEqual(checkReseal({}, { previousExitExpiresS: null }), ["exit_window_extended"]);
});

test("decision: a new budget is refused while a run is active, or when its run id was used before", () => {
  assert.deepEqual(check({}, { runs: { active: ["run_AAAAAAAAAAAAAAAAAAAA"], used: ["run_AAAAAAAAAAAAAAAAAAAA"] } }), ["active_run_exists"]);
  assert.deepEqual(check({}, { runs: { active: [], used: [RUN] } }), ["run_id_reused"], "replaying an old new-budget mandate");
  assert.deepEqual(check({}, { runs: { active: [], used: ["run_AAAAAAAAAAAAAAAAAAAA"] } }), ["ok"]);
  assert.deepEqual(check({}, { runs: undefined }), ["active_run_exists"], "not given means refusal");
  assert.deepEqual(check({}, { runs: null }), ["active_run_exists"]);
  // 재봉인(탈출 전용)은 활성 실행 자신을 다루므로 실행 목록을 보지 않는다
  assert.deepEqual(checkReseal({}, { runs: { active: [RUN], used: [RUN] } }), ["ok"]);
});

test("decision: entry starts at issuance (±60s); issuance more than 60s in the future is refused", () => {
  const base = MANDATE_VECTORS[0]!.input;
  const startAt = (s: number) => ({ params: { ...base.params, window: { ...base.params.window, entry_start_s: s } } });
  assert.deepEqual(check(startAt(T0 + 60)), ["ok"]);
  assert.deepEqual(check({ params: { ...base.params, window: { entry_start_s: T0 - 60, entry_expires_s: T0 - 60 + 7 * DAY, exit_expires_s: T0 - 60 + 8 * DAY } } }), ["ok"]);
  assert.deepEqual(check(startAt(T0 - 61)), ["entry_start_not_issued_at", "over_entry_window"]);
  assert.deepEqual(check(startAt(T0 + 61)), ["entry_start_not_issued_at"], "a later entry start is not allowed");
  assert.deepEqual(check(startAt(T0 + DAY)), ["entry_start_not_issued_at"]);
  assert.deepEqual(check({}, { nowS: T0 - 60 }), ["ok"]);
  assert.deepEqual(check({}, { nowS: T0 - 61 }), ["issued_in_future"]);
  // 재봉인은 진입하지 않으므로 진입 시작과 발급 시각을 대조하지 않는다(발급이 미래인지만 본다)
  assert.deepEqual(checkReseal({}, { nowS: T0 + DAY - 61 }), ["issued_in_future"]);
});

test("checkArbMandate: refused at or after the final exit expiry, or without a current time", () => {
  assert.deepEqual(check({}, { nowS: T0 + 8 * DAY - 1 }), ["ok"]);
  assert.deepEqual(check({}, { nowS: T0 + 8 * DAY }), ["expired"]);
  const m = ArbMandate.parse(MANDATE_VECTORS[0]!.input);
  const r = checkArbMandate(m, { mode: "test", lastSerial: null } as unknown as Ctx);
  assert.ok(!r.ok && r.reasons.some((x) => x.code === "expired"));
});

test("checkArbMandate: mode mismatch and issue time after exit expiry are refused; params are checked too", () => {
  assert.ok(check({ mode: "real" }).includes("mode_mismatch"));
  // real 모드 위임장을 real 모드에서 검사해도 가상 거래소 다리는 열리지 않는다
  assert.ok(check({ mode: "real" }, { mode: "real" }).includes("venue_closed"));
  assert.ok(checkReseal({ issued_at_s: T0 + 8 * DAY }, { nowS: T0 + 8 * DAY - 1 }).includes("issued_after_exit"));
  const base = MANDATE_VECTORS[0]!.input;
  assert.deepEqual(check({ params: { ...base.params, leverage: 4 } }), ["over_leverage"]);
});

test("signing phase per mandate: an exit-only mandate never signs entries", () => {
  const fresh = ArbMandate.parse(MANDATE_VECTORS[0]!.input);
  const reseal = ArbMandate.parse(MANDATE_VECTORS[1]!.input);
  assert.equal(arbSigningPhase(fresh, T0), "entry");
  assert.equal(arbSigningPhase(reseal, T0), "exit_only", "inside the entry window, still exit only");
  assert.equal(arbSigningPhase(reseal, T0 - 1), "exit_only");
  assert.equal(arbSigningPhase(fresh, T0 + 7 * DAY), "exit_only");
  assert.equal(arbSigningPhase(reseal, T0 + 8 * DAY), "cancel_only");
  assert.equal(arbSigningPhase(fresh, T0 + 9 * DAY), "closed");
});

test("cex run order id: r + run hash + kind + serial + tail, at most 32 lowercase alphanumerics, parse round-trips", async () => {
  const { arbRunHash } = await import("../src/pacifica.js");
  const { cexRunClientOrderId, parseCexRunClientOrderId, CEX_RUN_CID_MAX_SERIAL } = await import("../src/arb-mandate.js");
  const runHash = await arbRunHash("run_0123456789abcdefTEST");
  assert.equal(runHash, createHash("sha256").update("run_0123456789abcdefTEST").digest("hex").slice(0, 14));
  const order = cexRunClientOrderId({ runHash, serial: 1, kind: "order", tail: "e1" });
  assert.equal(order, `r${runHash}o0001e1`);
  const longest = cexRunClientOrderId({ runHash, serial: CEX_RUN_CID_MAX_SERIAL, kind: "stop", tail: "z".repeat(12) });
  assert.equal(longest.length, 32);
  assert.match(longest, /^[0-9a-z]+$/);
  assert.deepEqual(parseCexRunClientOrderId(longest), { runHash, serial: CEX_RUN_CID_MAX_SERIAL, kind: "stop", tail: "z".repeat(12) });
  assert.deepEqual(parseCexRunClientOrderId(order), { runHash, serial: 1, kind: "order", tail: "e1" });
  // 서버 감시 접두어("r" + 실행 해시 14자)로 시작한다
  assert.ok(order.startsWith(`r${runHash}`));
  for (const bad of [order.toUpperCase(), `${order}-`, `r${runHash}x0001e1`, `r${runHash}o0000e1`, `r${runHash}o0001`, `r${runHash}o0001${"a".repeat(13)}`, 42, null]) {
    assert.equal(parseCexRunClientOrderId(bad), null, String(bad));
  }
  assert.throws(() => cexRunClientOrderId({ runHash, serial: 0, kind: "order", tail: "a" }), /serial/);
  assert.throws(() => cexRunClientOrderId({ runHash, serial: CEX_RUN_CID_MAX_SERIAL + 1, kind: "order", tail: "a" }), /serial/);
  assert.throws(() => cexRunClientOrderId({ runHash, serial: 1, kind: "order", tail: "A" }), /tail/);
  assert.throws(() => cexRunClientOrderId({ runHash: "XYZ", serial: 1, kind: "order", tail: "a" }), /runHash/);
});
