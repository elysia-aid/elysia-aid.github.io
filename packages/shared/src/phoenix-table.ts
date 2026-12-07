import { sha256 } from "@noble/hashes/sha256";
import { CanonicalDecimal, decimalToUnits } from "./arb-decimal.js";
import { base58Encode } from "./pacifica.js";
import { PHOENIX_GLOBAL_CONFIGURATION, PHOENIX_PROGRAM_ID, phoenixTableProblems, type PhoenixMainnetTable } from "./phoenix.js";
import { bytesEqual, findProgramAddress, isSolanaPubkey } from "./solana-tx.js";

/**
 * Phoenix 메인넷 표(PHOENIX_MAINNET_TABLE)를 체인 계정에서 만들고 대조하는 순수 함수(이슈 #107, 사용자 결정 2026-12-07: 2단계).
 * 체인을 부르는 쪽은 사람이 돌리는 `scripts/phoenix-table-check.mjs`뿐이다. 여기서는 받은 계정 바이트만 해석한다(브라우저에서도 돈다).
 *
 * 형식 근거: 공개 npm `@ellipsis-labs/rise@0.13.0`(2026-12-04 배포) 소스를 읽기만 했다(런타임 의존성 아님).
 * - 계정 판별자: sha256("account:<이름>") 앞 8바이트 (src/core/discriminants.ts 115~136행)
 * - global configuration: 판별자 8, accountKey 32, currentAuthorities 8×32, canonicalTokenMint 32, globalVault 32,
 *   perpAssetMap 32(360~392), globalTraderIndexHeader 32(392~424), activeTraderBufferHeader 32(424~456),
 *   totalQuoteLotFees 8, unclaimedQuoteLotFees 8, withdrawQueue 32, exchangeStatus 1(504), quoteDecimals 1(505)
 *   (src/accounts/GlobalConfiguration/codec.ts 28~79행, src/accounts/internal.ts 494~504행)
 * - arena 머리(global trader index·active trader buffer): 판별자 8, sequence 16, numAdditionalNodes 4, 패딩 4+16,
 *   superblock(size 4(48), numArenas 2(52), numActiveArenas 2(54), …) (src/core/helpers.ts 100~158행, src/accounts/multiArena.ts 46~53행)
 * - arena 주소: 머리 + PDA [seed, u16le(i)] (i = 1 … min(numArenas, numActiveArenas) − 1), seed는 "global_trader_index"·"active_trader_buffer"
 *   (src/core/helpers.ts 160~256행). arena 계정은 "<이름>_arena" 판별자, 8바이트 뒤 u16이 arena 번호 (src/accounts/multiArena.ts 67~74행)
 * - perp asset map: 판별자 8, sequence 16, numAssets 2, 패딩 6, slotsUsed 4(32), tombstones 4, capacity 8, 그 뒤 슬롯 1024개
 *   (심볼 16 + 값 1568). 값의 끝 바이트 0 = 무기한 마켓, isTombstoned(값 1450)가 0인 것만 쓴다.
 *   값 안 staticMarketParams(904~952): marketAccount 32, tickSize u64(936), assetId 하위 u16(944), baseLotDecimals i8(946), assetId 상위 u16(948)
 *   (src/accounts/PerpAssetMap/codec.ts, src/accounts/internal.ts 805~1119행, src/primitives/Symbol/codec.ts)
 * - 단위: quote lot = 10^-6 USDC(src/units.ts 11~12행). tickSize는 base lot당 quote lot 수.
 *   기초자산 1개당 틱 = tickSize × 10^baseLotDecimals / 10^quoteDecimals USDC, base lot = 10^-baseLotDecimals 개
 *   (src/units.ts 120~144행 priceUsdToTicksWithMarketParams, 197~212행 baseUnitsToBaseLotsWithMarketParams, 253~259행 displayTickSize)
 * Phoenix 프로그램 소스·IDL은 공개돼 있지 않아 이 배치가 실제 계정과 맞는지는 사람이 스크립트로 확인한다(맞지 않으면 판별자·주인 검사에서 멈춘다).
 */

const accountDisc = (name: string) => sha256(new TextEncoder().encode(`account:${name}`)).slice(0, 8);

export const PHOENIX_ACCOUNT_DISCRIMINATORS = Object.freeze({
  globalConfiguration: accountDisc("global_configuration"),
  perpAssetMap: accountDisc("perp_asset_map"),
  orderbook: accountDisc("orderbook"),
  globalTraderIndex: accountDisc("global_trader_index"),
  globalTraderIndexArena: accountDisc("global_trader_index_arena"),
  activeTraderBuffer: accountDisc("active_trader_buffer"),
  activeTraderBufferArena: accountDisc("active_trader_buffer_arena"),
});

export type PhoenixArenaKind = "global_trader_index" | "active_trader_buffer";

const headerDisc = (k: PhoenixArenaKind) => (k === "global_trader_index" ? PHOENIX_ACCOUNT_DISCRIMINATORS.globalTraderIndex : PHOENIX_ACCOUNT_DISCRIMINATORS.activeTraderBuffer);
const arenaDisc = (k: PhoenixArenaKind) =>
  k === "global_trader_index" ? PHOENIX_ACCOUNT_DISCRIMINATORS.globalTraderIndexArena : PHOENIX_ACCOUNT_DISCRIMINATORS.activeTraderBufferArena;

const view = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);
const hasDisc = (d: Uint8Array, disc: Uint8Array) => d.length >= 8 && bytesEqual(d.subarray(0, 8), disc);
const key = (d: Uint8Array, at: number) => base58Encode(d.subarray(at, at + 32));

// ── 단위 ──────────────────────────────────────────────────────────────

/** 10^-6 USDC(quote lot)를 전제로 한다. 체인의 quoteDecimals가 다르면 표를 만들지 않는다 */
export const PHOENIX_QUOTE_DECIMALS = 6;

/** n × 10^exp 를 정규 10진수로(CanonicalDecimal). 소수 18자리를 넘으면 예외 */
function scaledDecimal(n: bigint, exp: number): string {
  if (n <= 0n) throw new Error("phoenix: value must be > 0");
  let s: string;
  if (exp >= 0) s = (n * 10n ** BigInt(exp)).toString();
  else {
    const digits = n.toString().padStart(-exp + 1, "0");
    const i = digits.slice(0, digits.length + exp);
    const f = digits.slice(digits.length + exp).replace(/0+$/, "");
    s = f ? `${i}.${f}` : i;
  }
  if (!CanonicalDecimal.safeParse(s).success) throw new Error("phoenix: value out of the canonical decimal range");
  return s;
}

/**
 * 체인 값(tickSize: base lot당 quote lot, baseLotDecimals) → 표 단위.
 * tick_size_usdc = tickSize × 10^baseLotDecimals / 10^6, base_lot_size = 10^-baseLotDecimals
 */
export function phoenixMarketUnits(tickSize: bigint, baseLotDecimals: number, quoteDecimals = PHOENIX_QUOTE_DECIMALS): { tick_size_usdc: string; base_lot_size: string } {
  if (quoteDecimals !== PHOENIX_QUOTE_DECIMALS) throw new Error(`phoenix: quoteDecimals ${quoteDecimals} is not ${PHOENIX_QUOTE_DECIMALS}`);
  if (!Number.isInteger(baseLotDecimals) || baseLotDecimals < -18 || baseLotDecimals > 18) throw new Error("phoenix: baseLotDecimals out of range");
  if (tickSize <= 0n) throw new Error("phoenix: tickSize must be > 0");
  return { tick_size_usdc: scaledDecimal(tickSize, baseLotDecimals - quoteDecimals), base_lot_size: scaledDecimal(1n, -baseLotDecimals) };
}

// ── arena 주소 ────────────────────────────────────────────────────────

/** arena i(1부터)의 주소: PDA [seed, u16le(i)] */
export function phoenixArenaAddress(kind: PhoenixArenaKind, index: number): string {
  if (!Number.isInteger(index) || index < 1 || index > 0xffff) throw new Error("phoenix: arena index out of range");
  return findProgramAddress([kind, Uint8Array.of(index & 0xff, index >> 8)], PHOENIX_PROGRAM_ID).address;
}

export interface PhoenixArenaHeader {
  numArenas: number;
  numActiveArenas: number;
}

/** 표에 넣을 목록: 머리, 그 뒤 arena 1 … min(numArenas, numActiveArenas) − 1 (SDK getArenaIndices와 같다) */
export function phoenixArenaAddresses(kind: PhoenixArenaKind, header: string, h: PhoenixArenaHeader): string[] {
  if (!isSolanaPubkey(header)) throw new Error("phoenix: bad arena header address");
  const extra = Math.max(0, Math.min(h.numArenas, h.numActiveArenas) - 1);
  const out = [header];
  for (let i = 1; i <= extra; i++) out.push(phoenixArenaAddress(kind, i));
  return out;
}

// ── 계정 해석 ─────────────────────────────────────────────────────────

export interface PhoenixGlobalConfigurationView {
  perpAssetMap: string;
  globalTraderIndexHeader: string;
  activeTraderBufferHeader: string;
  quoteDecimals: number;
}

export function decodePhoenixGlobalConfiguration(d: Uint8Array): PhoenixGlobalConfigurationView {
  if (!hasDisc(d, PHOENIX_ACCOUNT_DISCRIMINATORS.globalConfiguration)) throw new Error("phoenix: not a global configuration account");
  if (d.length < GC.quoteDecimals + 1) throw new Error("phoenix: global configuration data too short");
  return {
    perpAssetMap: key(d, GC.perpAssetMap),
    globalTraderIndexHeader: key(d, GC.globalTraderIndexHeader),
    activeTraderBufferHeader: key(d, GC.activeTraderBufferHeader),
    quoteDecimals: d[GC.quoteDecimals]!,
  };
}

export function decodePhoenixArenaHeader(d: Uint8Array, kind: PhoenixArenaKind): PhoenixArenaHeader {
  const L = PHOENIX_LAYOUT.arenaHeader;
  if (!hasDisc(d, headerDisc(kind))) throw new Error(`phoenix: not a ${kind} header account`);
  if (d.length < L.minLength) throw new Error(`phoenix: ${kind} header too short`);
  const v = view(d);
  const h = { numArenas: v.getUint16(L.numArenas, true), numActiveArenas: v.getUint16(L.numActiveArenas, true) };
  if (h.numArenas < 1 || h.numActiveArenas > h.numArenas) throw new Error(`phoenix: ${kind} header has a bad arena count`);
  return h;
}

/** arena 계정이 그 종류의 index번 arena인지(판별자 + 8바이트 뒤 u16) */
export function isPhoenixArenaAccount(d: Uint8Array, kind: PhoenixArenaKind, index: number): boolean {
  const L = PHOENIX_LAYOUT.arena;
  return d.length >= L.minLength && hasDisc(d, arenaDisc(kind)) && view(d).getUint16(L.index, true) === index;
}

export const isPhoenixOrderbookAccount = (d: Uint8Array): boolean => hasDisc(d, PHOENIX_ACCOUNT_DISCRIMINATORS.orderbook);

export interface PhoenixOnchainMarket {
  /** perp asset map의 심볼(16바이트, 0으로 끝남) */
  symbol: string;
  orderbook: string;
  tickSize: bigint;
  baseLotDecimals: number;
  assetId: number;
}

/**
 * 바이트 배치(SDK 소스에서 읽은 값). 테스트가 SDK 구조체 필드 크기의 합으로 다시 계산해 같은지 본다.
 */
export const PHOENIX_LAYOUT = Object.freeze({
  globalConfiguration: Object.freeze({ perpAssetMap: 360, globalTraderIndexHeader: 392, activeTraderBufferHeader: 424, quoteDecimals: 505 }),
  arenaHeader: Object.freeze({ minLength: 96, numArenas: 52, numActiveArenas: 54 }),
  arena: Object.freeze({ minLength: 32, index: 8 }),
  perpAssetMap: Object.freeze({
    slotsUsed: 32,
    slots: 48,
    symbolLength: 16,
    valueLength: 1568,
    maxSlots: 1024,
    /** 값 안의 위치 */
    staticMarketParams: 904,
    isTombstoned: 1450,
    variant: 1567,
  }),
  /** staticMarketParams 안의 위치 */
  staticMarketParams: Object.freeze({ marketAccount: 0, tickSize: 32, assetIdLower: 40, baseLotDecimals: 42, assetIdUpper: 44 }),
  /**
   * orderbook 계정 머리(판별자 8 + OrderbookHeader: marketStatus u8, baseLotsDecimals i8, 패딩 6, sequence 16, assetId u32, 패딩 4,
   * assetSymbol 16, tickSizeInQuoteLotsPerBaseLot u64 …) (src/accounts/internal.ts 1238~1259행, src/accounts/OrderbookHeader/codec.ts)
   */
  orderbookHeader: Object.freeze({ baseLotDecimals: 9, assetId: 32, symbol: 40, tickSize: 56, minLength: 64 }),
});

export interface PhoenixOrderbookHeaderView {
  baseLotDecimals: number;
  assetId: number;
  symbol: string;
  tickSize: bigint;
}

/** orderbook 계정 머리에서 마켓 값만 읽는다. 판별자가 다르거나 짧으면 예외 */
export function decodePhoenixOrderbookHeader(d: Uint8Array): PhoenixOrderbookHeaderView {
  const L = PHOENIX_LAYOUT.orderbookHeader;
  if (!isPhoenixOrderbookAccount(d)) throw new Error("phoenix: not an orderbook account");
  if (d.length < L.minLength) throw new Error("phoenix: orderbook header too short");
  const v = view(d);
  return { baseLotDecimals: v.getInt8(L.baseLotDecimals), assetId: v.getUint32(L.assetId, true), symbol: readSymbol(d, L.symbol), tickSize: v.getBigUint64(L.tickSize, true) };
}

/** 16바이트 심볼(0으로 끝남) */
function readSymbol(d: Uint8Array, at: number): string {
  const sym = d.subarray(at, at + 16);
  const end = sym.indexOf(0);
  return String.fromCharCode(...sym.subarray(0, end === -1 ? 16 : end));
}

const GC = PHOENIX_LAYOUT.globalConfiguration;
const PAM = PHOENIX_LAYOUT.perpAssetMap;
const SMP = PHOENIX_LAYOUT.staticMarketParams;
const PAM_SLOT_LEN = PAM.symbolLength + PAM.valueLength;

/** perp asset map의 무기한 마켓(지워지지 않은 것)만, 계정 순서대로 */
export function decodePhoenixPerpAssetMap(d: Uint8Array): PhoenixOnchainMarket[] {
  if (!hasDisc(d, PHOENIX_ACCOUNT_DISCRIMINATORS.perpAssetMap)) throw new Error("phoenix: not a perp asset map account");
  if (d.length < PAM.slots) throw new Error("phoenix: perp asset map too short");
  const v = view(d);
  const used = v.getUint32(PAM.slotsUsed, true);
  if (used > PAM.maxSlots) throw new Error("phoenix: perp asset map slot count out of range");
  if (d.length < PAM.slots + used * PAM_SLOT_LEN) throw new Error("phoenix: perp asset map truncated");
  const out: PhoenixOnchainMarket[] = [];
  for (let i = 0; i < used; i++) {
    const at = PAM.slots + i * PAM_SLOT_LEN;
    const symbol = readSymbol(d, at);
    const val = at + PAM.symbolLength;
    if (d[val + PAM.variant] !== 0) continue; // 무기한 마켓이 아님(현물 담보 묶음 등)
    if (d[val + PAM.isTombstoned] !== 0) continue; // 지워진 슬롯
    const sp = val + PAM.staticMarketParams;
    out.push({
      symbol,
      orderbook: key(d, sp + SMP.marketAccount),
      tickSize: v.getBigUint64(sp + SMP.tickSize, true),
      baseLotDecimals: v.getInt8(sp + SMP.baseLotDecimals),
      assetId: v.getUint16(sp + SMP.assetIdLower, true) + v.getUint16(sp + SMP.assetIdUpper, true) * 0x10000,
    });
  }
  return out;
}

// ── 표 후보·대조 ──────────────────────────────────────────────────────

/** 체인에서 만든 표 후보. 사람이 정하는 값(max_base_size, max_price_usdc)과 대납 키는 없다 */
export interface PhoenixTableCandidate {
  perp_asset_map: string;
  global_trader_index: string[];
  active_trader_buffer: string[];
  market: { symbol: string; orderbook: string; tick_size_usdc: string; base_lot_size: string };
  /** perp asset map에서 맞춘 심볼(표의 symbol과 다를 수 있다. 예: "SOL-PERP") */
  onchain_symbol: string;
}

/** 표 심볼(예: "SOL")에 맞는 체인 마켓. "SOL" 또는 "SOL-PERP" 하나만 있어야 한다(둘 다 있거나 없으면 예외) */
export function findPhoenixOnchainMarket(markets: readonly PhoenixOnchainMarket[], symbol: string): PhoenixOnchainMarket {
  const hits = markets.filter((m) => m.symbol === symbol || m.symbol === `${symbol}-PERP`);
  if (hits.length === 0) throw new Error(`phoenix: market ${symbol} not found in the perp asset map`);
  if (hits.length > 1) throw new Error(`phoenix: market ${symbol} matches more than one perp asset map entry`);
  return hits[0]!;
}

export interface PhoenixCheckItem {
  field: string;
  ok: boolean;
}

/** 계정 하나 읽기(사람이 돌리는 스크립트가 RPC getAccountInfo로 채운다). 없으면 null */
export type PhoenixAccountReader = (address: string) => Promise<{ owner: string; data: Uint8Array } | null>;

/**
 * 체인 계정으로 표 후보를 만든다: global configuration → perp asset map → 마켓, trader index·active trader buffer 머리 → arena.
 * 모든 계정은 주인이 Phoenix 프로그램이고 판별자가 맞아야 한다. arena 계정은 번호까지 확인한다. 하나라도 어긋나면 예외(후보를 만들지 않는다).
 * 오류 문구에는 주소 값을 넣지 않는다.
 */
export async function readPhoenixTableCandidate(read: PhoenixAccountReader, symbol: string): Promise<PhoenixTableCandidate> {
  const get = async (address: string, what: string): Promise<Uint8Array> => {
    const a = await read(address);
    if (!a) throw new Error(`phoenix: ${what} account not found`);
    if (a.owner !== PHOENIX_PROGRAM_ID) throw new Error(`phoenix: ${what} account is not owned by the Phoenix program`);
    return a.data;
  };
  const gc = decodePhoenixGlobalConfiguration(await get(PHOENIX_GLOBAL_CONFIGURATION, "global configuration"));
  if (gc.quoteDecimals !== PHOENIX_QUOTE_DECIMALS) throw new Error(`phoenix: quoteDecimals is ${gc.quoteDecimals}, expected ${PHOENIX_QUOTE_DECIMALS}`);
  const markets = decodePhoenixPerpAssetMap(await get(gc.perpAssetMap, "perp asset map"));
  const m = findPhoenixOnchainMarket(markets, symbol);
  // 서로 다른 두 계정(perp asset map 항목과 orderbook 머리)이 같은 마켓 값을 말하는지 본다. 다르면 후보를 만들지 않는다
  const ob = decodePhoenixOrderbookHeader(await get(m.orderbook, `${symbol} orderbook`));
  if (ob.symbol !== m.symbol || ob.assetId !== m.assetId || ob.tickSize !== m.tickSize || ob.baseLotDecimals !== m.baseLotDecimals) {
    throw new Error(`phoenix: ${symbol} orderbook header disagrees with the perp asset map (symbol, asset id, tick or lot)`);
  }
  const arenas = async (kind: PhoenixArenaKind, header: string): Promise<string[]> => {
    const h = decodePhoenixArenaHeader(await get(header, `${kind} header`), kind);
    const list = phoenixArenaAddresses(kind, header, h);
    for (let i = 1; i < list.length; i++) {
      if (!isPhoenixArenaAccount(await get(list[i]!, `${kind} arena ${i}`), kind, i)) throw new Error(`phoenix: ${kind} arena ${i} has a wrong discriminator or index`);
    }
    return list;
  };
  return {
    perp_asset_map: gc.perpAssetMap,
    global_trader_index: await arenas("global_trader_index", gc.globalTraderIndexHeader),
    active_trader_buffer: await arenas("active_trader_buffer", gc.activeTraderBufferHeader),
    market: { symbol, orderbook: m.orderbook, ...phoenixMarketUnits(m.tickSize, m.baseLotDecimals, gc.quoteDecimals) },
    onchain_symbol: m.symbol,
  };
}

/** a가 step의 양의 배수인지(둘 다 정규 10진수). 형식이 틀리면 false */
function isPositiveMultiple(a: string, step: string): boolean {
  if (!CanonicalDecimal.safeParse(a).success || !CanonicalDecimal.safeParse(step).success) return false;
  const x = decimalToUnits(a);
  const s = decimalToUnits(step);
  return x > 0n && s > 0n && x % s === 0n;
}

/** 사람이 정한 값(주문당 수량 상한, 기준가 상한)이 lot·틱의 배수인지. 틀린 칸 이름 목록 */
function humanValueProblems(m: { symbol: string; tick_size_usdc: string; base_lot_size: string; max_base_size: string; max_price_usdc: string }): string[] {
  const out: string[] = [];
  if (!isPositiveMultiple(m.max_base_size, m.base_lot_size)) out.push(`markets.${m.symbol}.max_base_size(lot 배수)`);
  if (!isPositiveMultiple(m.max_price_usdc, m.tick_size_usdc)) out.push(`markets.${m.symbol}.max_price_usdc(틱 배수)`);
  return out;
}

/**
 * 표(사람이 채운 것)와 체인 후보를 칸마다 비교. 결과에는 칸 이름과 일치 여부만 담는다(주소 값을 담지 않는다).
 * 대조하는 마켓은 후보의 한 마켓뿐이므로, 표에 다른 마켓이 있으면 불일치로 본다(검증되지 않은 마켓이 통과하지 않게).
 */
export function comparePhoenixTable(table: PhoenixMainnetTable, c: PhoenixTableCandidate): PhoenixCheckItem[] {
  const list = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
  const sym = c.market.symbol;
  const m = table.markets.find((x) => x.symbol === sym);
  const human = m ? humanValueProblems(m) : [];
  return [
    { field: "perp_asset_map", ok: table.perp_asset_map === c.perp_asset_map },
    { field: "global_trader_index", ok: list(table.global_trader_index, c.global_trader_index) },
    { field: "active_trader_buffer", ok: list(table.active_trader_buffer, c.active_trader_buffer) },
    { field: `markets.${sym}`, ok: !!m },
    { field: `markets(${sym} 외 없음)`, ok: table.markets.length === 1 && !!m },
    { field: `markets.${sym}.orderbook`, ok: m?.orderbook === c.market.orderbook },
    { field: `markets.${sym}.tick_size_usdc`, ok: m?.tick_size_usdc === c.market.tick_size_usdc },
    { field: `markets.${sym}.base_lot_size`, ok: m?.base_lot_size === c.market.base_lot_size },
    { field: `markets.${sym}.max_base_size(lot 배수)`, ok: !!m && !human.includes(`markets.${sym}.max_base_size(lot 배수)`) },
    { field: `markets.${sym}.max_price_usdc(틱 배수)`, ok: !!m && !human.includes(`markets.${sym}.max_price_usdc(틱 배수)`) },
    { field: "sponsor_fee_payers(비어 있음)", ok: table.sponsor_fee_payers.length === 0 },
  ];
}

/**
 * 후보 + 사람이 정한 값 → 표. 형식 검사(phoenixTableProblems)를 통과하지 않으면 예외.
 * 다음 PR에서 표를 채울 때와 테스트에서 쓴다. 대납 키는 넣지 않는다(수수료 방식 (다)는 꺼진 채).
 */
export function phoenixTableFromCandidate(c: PhoenixTableCandidate, human: { max_base_size: string; max_price_usdc: string }, source: string): PhoenixMainnetTable {
  const t: PhoenixMainnetTable = {
    perp_asset_map: c.perp_asset_map,
    global_trader_index: [...c.global_trader_index],
    active_trader_buffer: [...c.active_trader_buffer],
    markets: [{ ...c.market, max_base_size: human.max_base_size, max_price_usdc: human.max_price_usdc }],
    sponsor_fee_payers: [],
    source,
  };
  const problems = phoenixTableProblems(t);
  if (!problems.length) problems.push(...humanValueProblems(t.markets[0]!));
  if (problems.length) throw new Error(`phoenix: table problems: ${problems.join("; ")}`);
  return t;
}
