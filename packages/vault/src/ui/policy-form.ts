import { compareDecimal, VaultPolicy, type SymbolRule } from "@elysia-aid/shared";
import { h } from "../dom.js";
import type { VaultExchange } from "../signing-key.js";
import { upbitLimitNote } from "../upbit-format.js";
import { t } from "../i18n/index.js";

/** 금고 한도·허용 심볼 입력(온보딩 5단계와 금고 수정 화면이 같이 쓴다). 거래소마다 자산·마켓 목록이 다르다. */
export const SYMBOL_CHOICES: SymbolRule[] = [
  { symbol: "ELUSDT", base: "EL", quote: "USDT" },
  { symbol: "BTCUSDT", base: "BTC", quote: "USDT" },
];
export const LIMIT_ASSETS = ["EL", "USDT", "BTC"] as const;
/** 모의 거래소 기본 한도(모의 잔고 EL 100,000 · USDT 500 · BTC 0.01 기준) */
export const MOCK_LIMITS: Record<(typeof LIMIT_ASSETS)[number], string> = { EL: "5000", USDT: "100", BTC: "0.01" };

/** 업비트 원화 마켓(quote-base). 모의 업비트 서버 기본 마켓과 같다 */
export const UPBIT_SYMBOL_CHOICES: SymbolRule[] = [
  { symbol: "KRW-BTC", base: "BTC", quote: "KRW" },
  { symbol: "KRW-ETH", base: "ETH", quote: "KRW" },
  { symbol: "KRW-USDT", base: "USDT", quote: "KRW" },
];
export const UPBIT_LIMIT_ASSETS = ["KRW", "BTC", "ETH", "USDT"] as const;
/** 가상 업비트 기본 한도(모의 잔고 KRW 1,000,000 · BTC 0.01 · ETH 0.5 · USDT 100 기준) */
export const MOCK_UPBIT_LIMITS: Record<(typeof UPBIT_LIMIT_ASSETS)[number], string> = { KRW: "100000", BTC: "0.001", ETH: "0.05", USDT: "50" };

/**
 * 가입 때 거래소 키 없는 금고에 넣는 한도(#128, 사용자 결정 2026-12-08 1번: "한도는 정책 추천값을 자동으로 넣는다").
 * 금고 1회 한도의 추천값을 정한 문서가 없어(사람이 정할 값), 지금까지 모의 등록 화면이 기본으로 채우던 값(MOCK_LIMITS:
 * EL 5000 · USDT 100 · BTC 0.01, 자산별 수량이라 USD 환산 크기는 서로 다르다)과 심볼 두 개를 그대로 쓴다. 하루 한도는 넣지 않는다.
 * 거래소 키가 없는 동안에는 이 한도로 서명할 일이 없다(거래소 요청에 서명하지 않음).
 * 실제 거래소 키를 넣을 때는 이 값을 그대로 쓰지 않는다: 키 추가 화면이 한도를 보여 주고, 사용자가 확인한 한도를 키와 함께 봉인한다(addExchangeKey).
 */
export function recommendedPolicy(): VaultPolicy {
  return VaultPolicy.parse({ limits: { ...MOCK_LIMITS }, symbols: SYMBOL_CHOICES.map((s) => ({ ...s })) });
}

export const FORM_CHOICES: Record<VaultExchange, { assets: readonly string[]; symbols: SymbolRule[]; mockLimits: Record<string, string> }> = {
  mexc: { assets: LIMIT_ASSETS, symbols: SYMBOL_CHOICES, mockLimits: MOCK_LIMITS },
  upbit: { assets: UPBIT_LIMIT_ASSETS, symbols: UPBIT_SYMBOL_CHOICES, mockLimits: MOCK_UPBIT_LIMITS },
};

/**
 * 한도 입력값 정리. 쉼표는 올바른 천 단위 구분("1,000", "1,000,000.5")일 때만 지운다.
 * 그 밖의 쉼표("1,00", "1,5", "0,001")는 소수점 쉼표일 수 있어 한도가 10배 이상 커질 수 있으므로 null(오류).
 * 쉼표가 없으면 그대로 돌려주고 형식은 VaultPolicy(Decimal)가 검사한다.
 */
export function normalizeLimitInput(raw: string): string | null {
  const v = raw.trim();
  if (!v.includes(",")) return v;
  return /^[1-9]\d{0,2}(,\d{3})+(\.\d+)?$/.test(v) ? v.replace(/,/g, "") : null;
}

export interface PolicyForm {
  fields: HTMLElement[];
  /** 입력값 → 정책. 잘못됐으면 사용자에게 보여 줄 오류 문장. */
  read(): VaultPolicy | string;
}

export function policyForm(
  initial: { limits: Record<string, string | undefined>; symbols: (s: SymbolRule) => boolean; daily?: Record<string, string | undefined> },
  exchange: VaultExchange = "mexc",
): PolicyForm {
  const choice = FORM_CHOICES[exchange];
  const unit = (asset: string) => (asset === "KRW" ? t("apv.form.unitKrw") : t("apv.form.unitCoin"));
  const limitInputs = choice.assets.map((asset) => [asset, h("input", { inputmode: "decimal", placeholder: t("apv.form.limitPlaceholder"), value: initial.limits[asset] })] as const);
  const dailyInputs = choice.assets.map((asset) => [asset, h("input", { inputmode: "decimal", placeholder: t("apv.form.dailyPlaceholder"), value: initial.daily?.[asset] })] as const);
  const symbolBoxes = choice.symbols.map((s) => [s, h("input", { type: "checkbox", checked: initial.symbols(s) })] as const);
  return {
    fields: [
      ...(exchange === "upbit" ? [h("p", { class: "muted small limit-note" }, upbitLimitNote())] : []),
      ...limitInputs.flatMap(([asset, input]) => [h("label", {}, exchange === "upbit" ? t("apv.form.limitLabelUnit", { asset, unit: unit(asset) }) : t("apv.form.limitLabel", { asset })), input]),
      h("details", { class: "daily-limits" },
        h("summary", {}, t("apv.form.dailySummary")),
        h("p", { class: "muted small" }, t("apv.form.dailyNote")),
        ...dailyInputs.flatMap(([asset, input]) => [h("label", {}, t("apv.form.dailyLabel", { asset })), input]),
      ),
      h("label", {}, exchange === "upbit" ? t("apv.form.upbitMarkets") : t("apv.form.spotSymbols")),
      ...symbolBoxes.map(([s, box]) => h("label", { class: "check" }, box, s.symbol)),
    ],
    read() {
      const limits: Record<string, string> = {};
      for (const [asset, input] of limitInputs) {
        if (!input.value.trim()) continue;
        const v = normalizeLimitInput(input.value);
        if (v === null) return t("apv.form.commaError", { asset });
        limits[asset] = v;
      }
      const daily: Record<string, string> = {};
      for (const [asset, input] of dailyInputs) {
        if (!input.value.trim()) continue;
        const v = normalizeLimitInput(input.value);
        if (v === null) return t("apv.form.dailyCommaError", { asset });
        daily[asset] = v;
      }
      const parsed = VaultPolicy.safeParse({
        limits,
        symbols: symbolBoxes.filter(([, b]) => b.checked).map(([s]) => s),
        ...(Object.keys(daily).length ? { daily_limits: daily } : {}),
      });
      if (!parsed.success) return t("apv.form.numberError");
      if (Object.keys(limits).length === 0) return t("apv.form.needOne");
      for (const [asset, d] of Object.entries(daily)) {
        const one = limits[asset];
        if (one === undefined) return t("apv.form.dailyWithoutSingle", { asset });
        if (compareDecimal(d, one) < 0) return t("apv.form.dailyBelowSingle", { asset });
      }
      return parsed.data;
    },
  };
}
