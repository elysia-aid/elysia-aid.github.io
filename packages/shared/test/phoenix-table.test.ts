import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PHOENIX_GLOBAL_CONFIGURATION, PHOENIX_MAINNET_TABLE, PHOENIX_PROGRAM_ID, buildPhoenixOrderMessage, phoenixFeePayerMode, phoenixOrderAmounts, phoenixTableProblems } from "../src/phoenix.js";
import {
  PHOENIX_ACCOUNT_DISCRIMINATORS,
  PHOENIX_LAYOUT,
  comparePhoenixTable,
  decodePhoenixArenaHeader,
  decodePhoenixGlobalConfiguration,
  decodePhoenixPerpAssetMap,
  findPhoenixOnchainMarket,
  isPhoenixArenaAccount,
  phoenixArenaAddress,
  phoenixArenaAddresses,
  phoenixMarketUnits,
  phoenixTableFromCandidate,
  readPhoenixTableCandidate,
  type PhoenixAccountReader,
  type PhoenixArenaKind,
} from "../src/phoenix-table.js";
import { findProgramAddress, pubkeyBytes } from "../src/solana-tx.js";
import { fakeApproval, fakeKey } from "./phoenix-fixtures.js";

// ── 가짜 체인 계정(SDK 소스의 배치대로 만든 바이트. 실제 메인넷 값이 아니다) ──

const disc = (name: string) => createHash("sha256").update(`account:${name}`).digest().subarray(0, 8);

function globalConfiguration(o: { pam: string; gti: string; atb: string; quoteDecimals?: number }): Uint8Array {
  const d = new Uint8Array(1200);
  d.set(disc("global_configuration"), 0);
  d.set(pubkeyBytes(PHOENIX_GLOBAL_CONFIGURATION), 8);
  d.set(pubkeyBytes(o.pam), 360);
  d.set(pubkeyBytes(o.gti), 392);
  d.set(pubkeyBytes(o.atb), 424);
  d[505] = o.quoteDecimals ?? 6;
  return d;
}

function arenaHeader(kind: PhoenixArenaKind, numArenas: number, numActiveArenas: number): Uint8Array {
  const d = new Uint8Array(96 + 64);
  d.set(disc(kind), 0);
  const v = new DataView(d.buffer);
  v.setUint16(52, numArenas, true);
  v.setUint16(54, numActiveArenas, true);
  return d;
}

function arena(kind: PhoenixArenaKind, index: number): Uint8Array {
  const d = new Uint8Array(64);
  d.set(disc(`${kind}_arena`), 0);
  new DataView(d.buffer).setUint16(8, index, true);
  return d;
}

interface Slot {
  symbol: string;
  orderbook?: string;
  tickSize?: bigint;
  baseLotDecimals?: number;
  assetId?: number;
  spot?: boolean;
  tombstoned?: boolean;
}

function perpAssetMap(slots: Slot[]): Uint8Array {
  const d = new Uint8Array(48 + slots.length * 1584);
  d.set(disc("perp_asset_map"), 0);
  const v = new DataView(d.buffer);
  v.setUint32(32, slots.length, true);
  slots.forEach((s, i) => {
    const at = 48 + i * 1584;
    d.set(new TextEncoder().encode(s.symbol), at);
    const val = at + 16;
    if (s.orderbook) d.set(pubkeyBytes(s.orderbook), val + 904);
    v.setBigUint64(val + 904 + 32, s.tickSize ?? 0n, true);
    const id = s.assetId ?? 0;
    v.setUint16(val + 904 + 40, id & 0xffff, true);
    v.setInt8(val + 904 + 42, s.baseLotDecimals ?? 0);
    v.setUint16(val + 904 + 44, id >>> 16, true);
    if (s.tombstoned) d[val + 1450] = 1;
    if (s.spot) d[val + 1567] = 1;
  });
  return d;
}

/** orderbook 계정 머리(판별자 + OrderbookHeader 앞부분) */
function orderbook(o: { symbol: string; tickSize: bigint; baseLotDecimals: number; assetId: number }): Uint8Array {
  const d = new Uint8Array(128);
  d.set(disc("orderbook"), 0);
  const v = new DataView(d.buffer);
  v.setInt8(9, o.baseLotDecimals);
  v.setUint32(32, o.assetId, true);
  d.set(new TextEncoder().encode(o.symbol), 40);
  v.setBigUint64(56, o.tickSize, true);
  return d;
}
const SOL_HEADER = { symbol: "SOL-PERP", tickSize: 100n, baseLotDecimals: 2, assetId: 1 };

const PAM = fakeKey("chain-perp-asset-map");
const GTI = fakeKey("chain-gti-header");
const ATB = fakeKey("chain-atb-header");
const SOL_BOOK = fakeKey("chain-sol-orderbook");

/** 가짜 체인: global trader index arena 3개(활성 2), active trader buffer arena 1개. SOL은 "SOL-PERP" 키 */
function fakeChain(over: { gc?: Uint8Array; pam?: Uint8Array; drop?: string; owner?: Record<string, string>; data?: Record<string, Uint8Array> } = {}) {
  const accounts = new Map<string, Uint8Array>([
    [PHOENIX_GLOBAL_CONFIGURATION, over.gc ?? globalConfiguration({ pam: PAM, gti: GTI, atb: ATB })],
    [
      PAM,
      over.pam ??
        perpAssetMap([
          { symbol: "BTC-PERP", orderbook: fakeKey("chain-btc-orderbook"), tickSize: 1n, baseLotDecimals: 4, assetId: 0 },
          { symbol: "SOL-PERP", orderbook: SOL_BOOK, tickSize: 100n, baseLotDecimals: 2, assetId: 1 },
          { symbol: "USDC", spot: true },
          { symbol: "OLD-PERP", orderbook: fakeKey("chain-old"), tickSize: 1n, tombstoned: true },
        ]),
    ],
    [SOL_BOOK, orderbook(SOL_HEADER)],
    [GTI, arenaHeader("global_trader_index", 3, 2)],
    [phoenixArenaAddress("global_trader_index", 1), arena("global_trader_index", 1)],
    [ATB, arenaHeader("active_trader_buffer", 1, 1)],
  ]);
  for (const [k, v] of Object.entries(over.data ?? {})) accounts.set(k, v);
  if (over.drop) accounts.delete(over.drop);
  const read: PhoenixAccountReader = async (address) => {
    const data = accounts.get(address);
    return data ? { owner: over.owner?.[address] ?? PHOENIX_PROGRAM_ID, data } : null;
  };
  return read;
}

// ── 단위 ──────────────────────────────────────────────────────────────

test("phoenix 표: 단위 변환이 SDK README 예시(tickSize 100, baseLotsDecimals 2)와 같은 틱·lot을 만든다", () => {
  const u = phoenixMarketUnits(100n, 2);
  assert.deepEqual(u, { tick_size_usdc: "0.01", base_lot_size: "0.01" });
  // SDK priceUsdToTicksWithMarketParams: 135.87 × 10^6 / (100 × 10^2) = 13587틱, baseUnits 0.25 → 25 lot
  const a = phoenixOrderAmounts({ side: "buy", size: "0.25", limit_price: "135.87" }, { symbol: "SOL", orderbook: SOL_BOOK, ...u, max_base_size: "1", max_price_usdc: "500" });
  assert.equal(a.priceInTicks, 13587n);
  assert.equal(a.numBaseLots, 25n);
});

test("phoenix 표: 단위 변환 — 음수 baseLotDecimals, 큰 tickSize, 범위 밖 값", () => {
  assert.deepEqual(phoenixMarketUnits(5n, -1), { tick_size_usdc: "0.0000005", base_lot_size: "10" });
  assert.deepEqual(phoenixMarketUnits(1000n, 3), { tick_size_usdc: "1", base_lot_size: "0.001" });
  assert.deepEqual(phoenixMarketUnits(1n, 0), { tick_size_usdc: "0.000001", base_lot_size: "1" });
  assert.throws(() => phoenixMarketUnits(0n, 2), /tickSize/);
  assert.throws(() => phoenixMarketUnits(100n, 2, 9), /quoteDecimals/);
  assert.throws(() => phoenixMarketUnits(100n, 19), /baseLotDecimals/);
  assert.throws(() => phoenixMarketUnits(1n, -13), /canonical decimal range/, "틱 소수 자리가 18을 넘으면 거부");
});

// ── arena 주소 ────────────────────────────────────────────────────────

test("phoenix 표: arena 주소는 PDA [seed, u16 little-endian 번호]이고, 목록은 머리 + 활성 arena(SDK getArenaIndices)", () => {
  assert.equal(phoenixArenaAddress("global_trader_index", 1), findProgramAddress(["global_trader_index", Uint8Array.of(1, 0)], PHOENIX_PROGRAM_ID).address);
  assert.equal(phoenixArenaAddress("active_trader_buffer", 258), findProgramAddress(["active_trader_buffer", Uint8Array.of(2, 1)], PHOENIX_PROGRAM_ID).address);
  assert.notEqual(phoenixArenaAddress("global_trader_index", 1), phoenixArenaAddress("active_trader_buffer", 1));
  assert.throws(() => phoenixArenaAddress("global_trader_index", 0), /arena index/);
  assert.deepEqual(phoenixArenaAddresses("active_trader_buffer", ATB, { numArenas: 1, numActiveArenas: 1 }), [ATB]);
  // 활성 수가 전체보다 작으면 활성까지만
  assert.deepEqual(phoenixArenaAddresses("global_trader_index", GTI, { numArenas: 3, numActiveArenas: 2 }), [GTI, phoenixArenaAddress("global_trader_index", 1)]);
  assert.deepEqual(phoenixArenaAddresses("global_trader_index", GTI, { numArenas: 2, numActiveArenas: 0 }), [GTI]);
});

// ── 계정 해석 ─────────────────────────────────────────────────────────

test("phoenix 표: 계정 판별자는 sha256(account:<이름>) 앞 8바이트", () => {
  assert.deepEqual(PHOENIX_ACCOUNT_DISCRIMINATORS.globalConfiguration, new Uint8Array(disc("global_configuration")));
  assert.deepEqual(PHOENIX_ACCOUNT_DISCRIMINATORS.activeTraderBufferArena, new Uint8Array(disc("active_trader_buffer_arena")));
});

test("phoenix 표: global configuration·arena 머리·perp asset map을 SDK 배치대로 읽는다", () => {
  const gc = decodePhoenixGlobalConfiguration(globalConfiguration({ pam: PAM, gti: GTI, atb: ATB }));
  assert.deepEqual(gc, { perpAssetMap: PAM, globalTraderIndexHeader: GTI, activeTraderBufferHeader: ATB, quoteDecimals: 6 });
  assert.throws(() => decodePhoenixGlobalConfiguration(perpAssetMap([])), /not a global configuration/);

  assert.deepEqual(decodePhoenixArenaHeader(arenaHeader("global_trader_index", 3, 2), "global_trader_index"), { numArenas: 3, numActiveArenas: 2 });
  assert.throws(() => decodePhoenixArenaHeader(arenaHeader("global_trader_index", 3, 2), "active_trader_buffer"), /not a active_trader_buffer header/);
  assert.throws(() => decodePhoenixArenaHeader(arenaHeader("global_trader_index", 1, 2), "global_trader_index"), /bad arena count/);
  assert.equal(isPhoenixArenaAccount(arena("global_trader_index", 1), "global_trader_index", 1), true);
  assert.equal(isPhoenixArenaAccount(arena("global_trader_index", 2), "global_trader_index", 1), false, "번호가 다르면 아니다");
  assert.equal(isPhoenixArenaAccount(arena("active_trader_buffer", 1), "global_trader_index", 1), false, "종류가 다르면 아니다");

  const markets = decodePhoenixPerpAssetMap(
    perpAssetMap([
      { symbol: "SOL-PERP", orderbook: SOL_BOOK, tickSize: 100n, baseLotDecimals: -2, assetId: 0x12345 },
      { symbol: "USDC", spot: true },
      { symbol: "OLD", orderbook: fakeKey("x"), tombstoned: true },
    ]),
  );
  assert.deepEqual(markets, [{ symbol: "SOL-PERP", orderbook: SOL_BOOK, tickSize: 100n, baseLotDecimals: -2, assetId: 0x12345 }], "현물 담보·지워진 슬롯은 뺀다");
  const truncated = perpAssetMap([{ symbol: "SOL", orderbook: SOL_BOOK, tickSize: 1n }]).subarray(0, 1000);
  assert.throws(() => decodePhoenixPerpAssetMap(truncated), /truncated/);
});

test("phoenix 표: 심볼은 SOL 또는 SOL-PERP 하나만 맞아야 한다", () => {
  const m = (symbol: string) => ({ symbol, orderbook: SOL_BOOK, tickSize: 1n, baseLotDecimals: 0, assetId: 0 });
  assert.equal(findPhoenixOnchainMarket([m("BTC"), m("SOL")], "SOL").symbol, "SOL");
  assert.equal(findPhoenixOnchainMarket([m("SOL-PERP")], "SOL").symbol, "SOL-PERP");
  assert.throws(() => findPhoenixOnchainMarket([m("SOL"), m("SOL-PERP")], "SOL"), /more than one/);
  assert.throws(() => findPhoenixOnchainMarket([m("SOLX")], "SOL"), /not found/);
});

// ── 후보 만들기 ───────────────────────────────────────────────────────

test("phoenix 표: 가짜 체인에서 후보를 만든다(arena 포함, 단위 변환)", async () => {
  const c = await readPhoenixTableCandidate(fakeChain(), "SOL");
  assert.deepEqual(c, {
    perp_asset_map: PAM,
    global_trader_index: [GTI, phoenixArenaAddress("global_trader_index", 1)],
    active_trader_buffer: [ATB],
    market: { symbol: "SOL", orderbook: SOL_BOOK, tick_size_usdc: "0.01", base_lot_size: "0.01" },
    onchain_symbol: "SOL-PERP",
  });
});

test("phoenix 표: 계정이 없거나 주인·판별자·arena 번호가 다르면 후보를 만들지 않고, 오류에 주소를 넣지 않는다", async () => {
  const arena1 = phoenixArenaAddress("global_trader_index", 1);
  const cases: [string, Parameters<typeof fakeChain>[0], RegExp][] = [
    ["global configuration 없음", { drop: PHOENIX_GLOBAL_CONFIGURATION }, /global configuration account not found/],
    ["perp asset map 주인 다름", { owner: { [PAM]: fakeKey("someone") } }, /perp asset map account is not owned/],
    ["quoteDecimals 다름", { gc: globalConfiguration({ pam: PAM, gti: GTI, atb: ATB, quoteDecimals: 9 }) }, /quoteDecimals/],
    ["orderbook 판별자 다름", { data: { [SOL_BOOK]: arena("global_trader_index", 1) } }, /not an orderbook account/],
    ["orderbook 주인 다름", { owner: { [SOL_BOOK]: fakeKey("someone") } }, /SOL orderbook account is not owned/],
    ["orderbook 머리 짧음", { data: { [SOL_BOOK]: orderbook(SOL_HEADER).subarray(0, 60) } }, /orderbook header too short/],
    ["orderbook 틱이 perp asset map과 다름", { data: { [SOL_BOOK]: orderbook({ ...SOL_HEADER, tickSize: 10n }) } }, /disagrees with the perp asset map/],
    ["orderbook lot이 perp asset map과 다름", { data: { [SOL_BOOK]: orderbook({ ...SOL_HEADER, baseLotDecimals: 3 }) } }, /disagrees/],
    ["orderbook asset id가 다름", { data: { [SOL_BOOK]: orderbook({ ...SOL_HEADER, assetId: 2 }) } }, /disagrees/],
    ["orderbook 심볼이 다름(다른 마켓의 orderbook)", { data: { [SOL_BOOK]: orderbook({ ...SOL_HEADER, symbol: "BTC-PERP" }) } }, /disagrees/],
    ["global configuration 짧음", { gc: globalConfiguration({ pam: PAM, gti: GTI, atb: ATB }).subarray(0, 500) }, /global configuration data too short/],
    ["perp asset map 판별자 다름", { data: { [PAM]: arena("global_trader_index", 1) } }, /not a perp asset map account/],
    ["active trader buffer 머리 자리에 trader index 머리", { data: { [ATB]: arenaHeader("global_trader_index", 1, 1) } }, /not a active_trader_buffer header/],
    ["global trader index arena 자리에 active trader buffer arena", { data: { [arena1]: arena("active_trader_buffer", 1) } }, /arena 1 has a wrong discriminator or index/],
    ["arena 없음", { drop: arena1 }, /global_trader_index arena 1 account not found/],
    ["arena 번호 다름", { data: { [arena1]: arena("global_trader_index", 2) } }, /arena 1 has a wrong discriminator or index/],
    ["SOL 없음", { pam: perpAssetMap([{ symbol: "BTC", orderbook: SOL_BOOK, tickSize: 1n }]) }, /market SOL not found/],
  ];
  for (const [name, over, re] of cases) {
    await assert.rejects(readPhoenixTableCandidate(fakeChain(over), "SOL"), (e: Error) => {
      assert.match(e.message, re, name);
      for (const a of [PAM, GTI, ATB, SOL_BOOK, arena1, PHOENIX_GLOBAL_CONFIGURATION]) assert.equal(e.message.includes(a), false, `${name}: 오류에 주소가 없다`);
      return true;
    });
  }
});

// ── 대조·표 만들기(실제 표 형식으로 열림·닫힘) ───────────────────────

const HUMAN = { max_base_size: "0.5", max_price_usdc: "400" };

test("phoenix 표: 후보 + 사람이 정한 값 → 형식 검사를 통과하는 표, 그 표로 주문이 만들어지고 대납은 꺼져 있다", async () => {
  const c = await readPhoenixTableCandidate(fakeChain(), "SOL");
  const t = phoenixTableFromCandidate(c, HUMAN, "test: fake chain");
  assert.deepEqual(phoenixTableProblems(t), []);
  assert.deepEqual(t.sponsor_fee_payers, []);
  assert.ok(comparePhoenixTable(t, c).every((x) => x.ok));

  const approval = fakeApproval({ authority: fakeKey("wallet"), delegate: fakeKey("delegate") }, { size: "0.25", limit_price: "135.87" });
  const built = buildPhoenixOrderMessage(approval, { recent_blockhash: fakeKey("bh"), slot: "1" }, t);
  assert.equal(built.amounts.priceInTicks, 13587n);
  assert.equal(built.amounts.numBaseLots, 25n);
  assert.throws(() => buildPhoenixOrderMessage(approval, { recent_blockhash: fakeKey("bh"), slot: "1" }, null), /비어 있어/, "표가 없으면 닫힌다");
  assert.throws(() => buildPhoenixOrderMessage({ ...approval, params: { ...approval.params, market: "BTC" } }, { recent_blockhash: fakeKey("bh"), slot: "1" }, t), /표에 없는 마켓/, "SOL 말고는 닫힌다");
  assert.throws(() => buildPhoenixOrderMessage(fakeApproval({ authority: fakeKey("wallet"), delegate: fakeKey("delegate") }, { size: "0.6", limit_price: "135.87" }), { recent_blockhash: fakeKey("bh"), slot: "1" }, t), /수량 상한/);
  assert.equal(phoenixFeePayerMode({ fee_payer: fakeKey("sponsor"), authority: fakeKey("wallet"), delegate: fakeKey("delegate") }, t), null, "대납 키 목록이 비어 대납은 거부");
});

test("phoenix 표: 사람이 정할 값이 비었거나 틀리면 표를 만들지 않는다", async () => {
  const c = await readPhoenixTableCandidate(fakeChain(), "SOL");
  assert.throws(() => phoenixTableFromCandidate(c, { max_base_size: "", max_price_usdc: "400" }, "x"), /max_base_size/);
  assert.throws(() => phoenixTableFromCandidate(c, { max_base_size: "0.5", max_price_usdc: "0" }, "x"), /max_price_usdc/);
  assert.throws(() => phoenixTableFromCandidate(c, HUMAN, " "), /source/);
});

test("phoenix 표: 대조는 칸마다 일치 여부만 돌려주고, 한 칸이라도 다르면 불일치", async () => {
  const c = await readPhoenixTableCandidate(fakeChain(), "SOL");
  const t = phoenixTableFromCandidate(c, HUMAN, "x");
  const wrong = { ...t, global_trader_index: [GTI], markets: [{ ...t.markets[0]!, tick_size_usdc: "0.001" }] };
  const r = comparePhoenixTable(wrong, c);
  assert.deepEqual(
    r.filter((x) => !x.ok).map((x) => x.field),
    ["global_trader_index", "markets.SOL.tick_size_usdc"],
  );
  for (const x of r) assert.deepEqual(Object.keys(x).sort(), ["field", "ok"], "주소 값을 담지 않는다");
  assert.equal(comparePhoenixTable({ ...t, markets: [] }, c).find((x) => x.field === "markets.SOL")?.ok, false);
  assert.deepEqual(
    comparePhoenixTable({ ...t, sponsor_fee_payers: [fakeKey("sponsor")] }, c)
      .filter((x) => !x.ok)
      .map((x) => x.field),
    ["sponsor_fee_payers(비어 있음)"],
    "대납 키가 들어 있으면 불일치",
  );
});

test("phoenix 표: 바이트 배치 상수가 SDK 구조체 필드 크기의 합과 같다(@ellipsis-labs/rise@0.13.0 src/accounts/internal.ts 등)", () => {
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const PK = 32;
  const U64 = 8;
  // GlobalConfiguration/codec.ts: 판별자, accountKey, currentAuthorities(AuthoritySet = Authority 8개), canonicalTokenMint, globalVault
  const authoritySet = 8 * PK;
  const gcPam = sum([8, PK, authoritySet, PK, PK]);
  // …perpAssetMap, gti 머리, atb 머리, totalQuoteLotFees, unclaimedQuoteLotFees, withdrawQueue, exchangeStatus(u8)
  const gcQuoteDecimals = sum([gcPam, PK, PK, PK, U64, U64, PK, 1]);
  assert.deepEqual(PHOENIX_LAYOUT.globalConfiguration, { perpAssetMap: gcPam, globalTraderIndexHeader: gcPam + PK, activeTraderBufferHeader: gcPam + 2 * PK, quoteDecimals: gcQuoteDecimals });

  // core/helpers.ts ArenaHeader: 판별자, SequenceNumber(u64 2개), numAdditionalNodes u32, 패딩 u8×4, 패딩 u8×16, Superblock(size u32, numArenas u16, numActiveArenas u16, …)
  const superblock = sum([8, 16, 4, 4, 16]);
  assert.equal(PHOENIX_LAYOUT.arenaHeader.numArenas, superblock + 4);
  assert.equal(PHOENIX_LAYOUT.arenaHeader.numActiveArenas, superblock + 6);
  // Superblock 전체(u32 size, u16, u16, u32, u32, u32, u32×3) + root u32 + 패딩 u32×3 = 머리 96바이트
  assert.equal(PHOENIX_LAYOUT.arenaHeader.minLength, superblock + sum([4, 2, 2, 4, 4, 4, 12]) + 4 + 12);

  // PerpAssetMap/codec.ts: 판별자, SequenceNumber, numAssets u16, 패딩 6, 그 뒤 slotsUsed u32, tombstones u32, capacity u64
  assert.equal(PHOENIX_LAYOUT.perpAssetMap.slotsUsed, sum([8, 16, 2, 6]));
  assert.equal(PHOENIX_LAYOUT.perpAssetMap.slots, sum([8, 16, 2, 6, 4, 4, 8]));

  // internal.ts 805~874: MarkPrice
  const ticksAtSlot = 16;
  const spot = 5 * ticksAtSlot + 7 * U64;
  const perp = 5 * ticksAtSlot + 2 * U64;
  const book = ticksAtSlot + 3 * U64 + 3 * ticksAtSlot;
  const oracleData = PK + 1 + 7;
  const markPrice = sum([ticksAtSlot, spot, perp, book, 256, 5 * oracleData, 8, 4 * U64, 5 * U64]);
  const priceComponent = 16 + markPrice;
  // internal.ts 882~1038: PerpAssetMetadata
  const staticParams = sum([PK, U64, 2, 1, 1, 2, 2]);
  const leverageTier = 3 * U64;
  const transferFeeTier = U64 + 2 + 6;
  const risk = sum([4 * leverageTier, U64, U64, 4 * transferFeeTier, 3 * 2, 2, U64, 1, 1, 2, 2, 2]);
  const funding = sum([16, 16, U64, U64, U64, U64, U64, U64, 1, 1, 2, 2, 2, U64]);
  const staticAt = priceComponent + 2 * U64;
  const shortMapAt = sum([staticAt, staticParams, 8 * U64, risk, 8 * U64, funding, 6 * U64, 2 * U64, U64]);
  const total = sum([shortMapAt, 8, 1, 7, U64, U64, U64, 2, 6, 8 * U64, 7, 1]);
  assert.equal(total, PHOENIX_LAYOUT.perpAssetMap.valueLength, "값 길이 1568(internal.ts ASSET_MAP_SLOT_VALUE_LEN)");
  assert.equal(PHOENIX_LAYOUT.perpAssetMap.staticMarketParams, staticAt);
  assert.equal(PHOENIX_LAYOUT.perpAssetMap.isTombstoned, shortMapAt + 2);
  assert.equal(PHOENIX_LAYOUT.perpAssetMap.variant, total - 1);
  assert.deepEqual(PHOENIX_LAYOUT.staticMarketParams, { marketAccount: 0, tickSize: PK, assetIdLower: PK + U64, baseLotDecimals: PK + U64 + 2, assetIdUpper: PK + U64 + 4 });

  // internal.ts 1238~1259 OrderbookHeader(판별자 8 뒤): marketStatus u8, baseLotsDecimals i8, 패딩 6, SequenceNumber 16, assetId u32, 패딩 4, assetSymbol 16, tickSize u64
  const obAssetId = sum([8, 1, 1, 6, 16]);
  assert.deepEqual(PHOENIX_LAYOUT.orderbookHeader, { baseLotDecimals: 9, assetId: obAssetId, symbol: obAssetId + 8, tickSize: obAssetId + 8 + 16, minLength: obAssetId + 8 + 16 + U64 });
});

test("phoenix 표: 음수 baseLotDecimals 마켓도 표 → 주문까지 같은 틱·lot이 된다", async () => {
  const pam = perpAssetMap([{ symbol: "SOL", orderbook: SOL_BOOK, tickSize: 5n, baseLotDecimals: -1, assetId: 7 }]);
  const c = await readPhoenixTableCandidate(fakeChain({ pam, data: { [SOL_BOOK]: orderbook({ symbol: "SOL", tickSize: 5n, baseLotDecimals: -1, assetId: 7 }) } }), "SOL");
  assert.deepEqual(c.market, { symbol: "SOL", orderbook: SOL_BOOK, tick_size_usdc: "0.0000005", base_lot_size: "10" });
  const t = phoenixTableFromCandidate(c, { max_base_size: "20", max_price_usdc: "400" }, "x");
  const a = phoenixOrderAmounts({ side: "buy", size: "20", limit_price: "150.0000005" }, t.markets[0]!);
  // SDK: 150.0000005 × 10^6 × 10 / 5 = 300000001틱, 20개 / 10 = 2 lot
  assert.equal(a.priceInTicks, 300000001n);
  assert.equal(a.numBaseLots, 2n);
});

test("phoenix 표: 경계 — 슬롯 수 1024 초과, 짧은 머리, 활성 arena가 전체보다 많은 머리는 후보를 만들지 않는다", async () => {
  const big = perpAssetMap([]);
  new DataView(big.buffer).setUint32(32, 1025, true);
  assert.throws(() => decodePhoenixPerpAssetMap(big), /slot count out of range/);
  assert.throws(() => decodePhoenixArenaHeader(arenaHeader("global_trader_index", 1, 1).subarray(0, 95), "global_trader_index"), /too short/);
  await assert.rejects(readPhoenixTableCandidate(fakeChain({ data: { [ATB]: arenaHeader("active_trader_buffer", 1, 3) } }), "SOL"), /bad arena count/);
});

test("phoenix 표: 사람이 정한 값이 lot·틱의 배수가 아니면 표를 만들지 않고, 대조에서도 불일치", async () => {
  const c = await readPhoenixTableCandidate(fakeChain(), "SOL");
  assert.throws(() => phoenixTableFromCandidate(c, { max_base_size: "0.505", max_price_usdc: "400" }, "x"), /max_base_size\(lot 배수\)/);
  assert.throws(() => phoenixTableFromCandidate(c, { max_base_size: "0.5", max_price_usdc: "400.005" }, "x"), /max_price_usdc\(틱 배수\)/);
  const t = phoenixTableFromCandidate(c, HUMAN, "x");
  const r = comparePhoenixTable({ ...t, markets: [{ ...t.markets[0]!, max_base_size: "0.505", max_price_usdc: "400.005" }] }, c);
  assert.deepEqual(
    r.filter((x) => !x.ok).map((x) => x.field),
    ["markets.SOL.max_base_size(lot 배수)", "markets.SOL.max_price_usdc(틱 배수)"],
  );
});

test("phoenix 표: 표에 SOL 말고 다른 마켓이 있으면 대조되지 않은 마켓이므로 불일치", async () => {
  const c = await readPhoenixTableCandidate(fakeChain(), "SOL");
  const t = phoenixTableFromCandidate(c, HUMAN, "x");
  const withBtc = { ...t, markets: [...t.markets, { ...t.markets[0]!, symbol: "BTC", orderbook: fakeKey("btc") }] };
  assert.deepEqual(phoenixTableProblems(withBtc), [], "형식은 맞는 표");
  const r = comparePhoenixTable(withBtc, c);
  assert.deepEqual(
    r.filter((x) => !x.ok).map((x) => x.field),
    ["markets(SOL 외 없음)"],
  );
});

test("phoenix 표: 메인넷 표(2026-12-07, SOL 한 마켓)는 형식에 맞고 두 사람 확인 값과 같다", () => {
  assert.ok(PHOENIX_MAINNET_TABLE);
  assert.deepEqual(phoenixTableProblems(PHOENIX_MAINNET_TABLE), []);
  assert.deepEqual(PHOENIX_MAINNET_TABLE.markets.map((m) => m.symbol), ["SOL"]);
  const sol = PHOENIX_MAINNET_TABLE.markets[0]!;
  assert.equal(sol.orderbook, "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2");
  assert.equal(sol.tick_size_usdc, "0.01");
  assert.equal(sol.base_lot_size, "0.01");
  // 주문당 상한(100 USDC) 안: 최대 수량 × 기준가 상한이 매도 1회 명목가가 되므로 1.0 SOL × 100까지만 통과한다
  assert.equal(sol.max_base_size, "1.5");
  assert.equal(sol.max_price_usdc, "100");
  assert.deepEqual(PHOENIX_MAINNET_TABLE.sponsor_fee_payers, []);
});
