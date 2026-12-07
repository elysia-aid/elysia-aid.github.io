import { z } from "zod";
import { Decimal, type ExchangeApprovalRequest } from "./approval.js";

/**
 * 금고 자체 정책 (보안 모델 L3). 서버를 믿지 않고 금고가 스스로 검사한다.
 * 한도는 자산별 수량이다. 금고에는 믿을 수 있는 시세가 없으므로 USD 환산을 쓰지 않는다.
 */

export const AddressBookEntry = z.strictObject({
  label: z.string().min(1).max(64),
  netWork: z.string().min(1).max(32),
  address: z.string().min(1).max(128),
  /**
   * Destination Tag·Memo(업비트 secondary_address). 출금 요청의 값과 정확히 같아야 한다(없으면 요청에도 없어야 한다).
   * MEXC 출금 params에는 메모가 없으므로 이 값이 있는 항목으로는 MEXC 출금을 허용하지 않는다.
   */
  secondary_address: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/, "secondary address").optional(),
  /** 이 지갑으로 출금할 거래소. 없으면 mexc(이 필드가 생기기 전에 저장한 항목) */
  exchange: z.enum(["mexc", "upbit"]).optional(),
});
export type AddressBookEntry = z.infer<typeof AddressBookEntry>;

export type WalletExchange = NonNullable<AddressBookEntry["exchange"]>;
export const entryExchange = (e: Pick<AddressBookEntry, "exchange">): WalletExchange => e.exchange ?? "mexc";

/**
 * 거래소별 출금 지갑은 하나다(관리자 결정). checkApproval은 업비트 지갑이 둘 이상이면 업비트 출금을 거부한다(STRICT_ONE_WALLET).
 * MEXC는 이 규칙 전에 여러 항목을 저장한 금고가 있어(정리 화면 없음) 아직 집행하지 않는다(관리자 결정 2026-11-27: 따로 다룸).
 */
export const AddressBook = z
  .array(AddressBookEntry)
  .min(1)
  .superRefine((entries, ctx) => {
    const seen = new Set<WalletExchange>();
    for (const e of entries) {
      const x = entryExchange(e);
      if (seen.has(x)) ctx.addIssue({ code: "custom", message: `only one withdrawal wallet per exchange (${x})` });
      seen.add(x);
    }
  });
export type AddressBook = z.infer<typeof AddressBook>;

export const SymbolRule = z.strictObject({
  /** MEXC 심볼(ELUSDT) 또는 업비트 마켓(KRW-BTC = quote-base) */
  symbol: z.string().regex(/^(?:[A-Z0-9]{2,30}|[A-Z0-9]{1,10}-[A-Z0-9]{1,20})$/),
  base: z.string().regex(/^[A-Z0-9]{1,20}$/),
  quote: z.string().regex(/^[A-Z0-9]{1,20}$/),
});
export type SymbolRule = z.infer<typeof SymbolRule>;

export const VaultPolicy = z.strictObject({
  /** 자산별 1회 최대 수량. 없는 자산은 거부한다. */
  limits: z.record(z.string().regex(/^[A-Z0-9]{1,20}$/), Decimal),
  symbols: z.array(SymbolRule).max(50),
  /**
   * 자산별 최근 24시간 합계 최대 수량(설계 v2 D26 부가 한도, 선택). 거래·출금을 합산한다.
   * 거래소 자체 한도가 있으면 그것이 우선이고, 이 값은 금고가 스스로 지키는 두 번째 방어선이다.
   * 금고가 서명한 기록(이 기기)으로 합산하므로 다른 기기·다른 경로의 거래는 포함하지 않는다.
   */
  daily_limits: z.record(z.string().regex(/^[A-Z0-9]{1,20}$/), Decimal).optional(),
});
export type VaultPolicy = z.infer<typeof VaultPolicy>;

export type PolicyFailure =
  | "expired"
  | "address_not_in_book"
  | "no_limit_for_asset"
  | "over_limit"
  | "over_daily_limit"
  | "symbol_not_allowed"
  | "wallet_not_unique"
  | "exchange_mismatch";

/** 금고 정책 거절 사유의 사람 말. 금고 화면과, 서버가 AI에 주는 안내(await_approval)가 같은 문구를 쓴다 */
export const POLICY_FAILURE_TEXT: Record<PolicyFailure, string> = {
  expired: "요청이 만료되었습니다",
  address_not_in_book: "금고 주소록에 없는 주소입니다",
  no_limit_for_asset: "금고 한도가 설정되지 않은 자산입니다",
  over_limit: "금고 1회 한도를 넘습니다",
  over_daily_limit: "금고 하루(최근 24시간) 한도를 넘습니다",
  symbol_not_allowed: "금고에서 허용하지 않은 심볼입니다",
  wallet_not_unique: "이 거래소용 출금 지갑이 둘 이상 등록돼 있습니다(거래소당 1개)",
  exchange_mismatch: "이 금고의 거래소와 다른 거래소 요청입니다",
};

/** 거래소당 지갑 1개를 checkApproval이 집행하는 거래소. MEXC는 기존 금고 정리 방법이 정해지면 넣는다 */
export const STRICT_ONE_WALLET: readonly WalletExchange[] = ["upbit"];

export type PolicyResult = { ok: true } | { ok: false; reasons: { code: PolicyFailure; detail: string }[] };

export interface PolicyContext {
  addressBook: readonly AddressBookEntry[];
  policy: VaultPolicy;
  /** ms epoch */
  now: number;
  /** 최근 24시간 동안 이 금고가 서명한 자산별 합계(daily_limits 검사용). 없으면 0으로 본다 */
  usedLast24h?: Readonly<Record<string, string>>;
}

/** 10진수 문자열 a, b 비교 (-1/0/1). 부동소수점을 쓰지 않는다. */
export function compareDecimal(a: string, b: string): number {
  const [ai, af = ""] = a.split(".");
  const [bi, bf = ""] = b.split(".");
  const scale = Math.max(af.length, bf.length);
  const x = BigInt(ai + af.padEnd(scale, "0"));
  const y = BigInt(bi + bf.padEnd(scale, "0"));
  return x < y ? -1 : x > y ? 1 : 0;
}

/** 10진수 문자열 덧셈. 부동소수점을 쓰지 않는다. */
export function addDecimal(a: string, b: string): string {
  const [ai, af = ""] = a.split(".");
  const [bi, bf = ""] = b.split(".");
  const scale = Math.max(af.length, bf.length);
  const sum = (BigInt(ai + af.padEnd(scale, "0")) + BigInt(bi + bf.padEnd(scale, "0"))).toString().padStart(scale + 1, "0");
  if (scale === 0) return sum;
  const frac = sum.slice(-scale).replace(/0+$/, "");
  return frac ? `${sum.slice(0, -scale)}.${frac}` : sum.slice(0, -scale);
}

/** EVM(0x) 주소는 대소문자를 무시하고, 그 밖의 주소는 정확히 비교한다. */
export function sameAddress(a: string, b: string): boolean {
  if (/^0x/i.test(a) && /^0x/i.test(b)) return a.toLowerCase() === b.toLowerCase();
  return a === b;
}

export function checkApproval(approval: ExchangeApprovalRequest, ctx: PolicyContext): PolicyResult {
  const reasons: { code: PolicyFailure; detail: string }[] = [];
  const limit = (asset: string, amount: string) => {
    const max = ctx.policy.limits[asset];
    if (max === undefined) reasons.push({ code: "no_limit_for_asset", detail: asset });
    else if (compareDecimal(amount, max) > 0) reasons.push({ code: "over_limit", detail: `${amount} ${asset} > ${max} ${asset}` });
    const daily = ctx.policy.daily_limits?.[asset];
    if (daily !== undefined) {
      const total = addDecimal(ctx.usedLast24h?.[asset] ?? "0", amount);
      if (compareDecimal(total, daily) > 0) reasons.push({ code: "over_daily_limit", detail: `${total} ${asset} > ${daily} ${asset} (24h)` });
    }
  };

  if (Date.parse(approval.expires_at) <= ctx.now) reasons.push({ code: "expired", detail: approval.expires_at });

  /**
   * 출금 목적지: 그 거래소용으로 등록된 지갑과 라벨·네트워크·주소·메모가 모두 같아야 한다.
   * 다른 거래소용으로 등록한 지갑으로는 같은 라벨·주소여도 보내지 않는다.
   * STRICT_ONE_WALLET 거래소는 그 거래소용 지갑이 정확히 하나일 때만 출금한다(둘 이상이면 어느 지갑이 맞든 거부).
   */
  const withdrawTo = (exchange: WalletExchange, to: { label: string; network: string; address: string; memo?: string | undefined }) => {
    if (STRICT_ONE_WALLET.includes(exchange)) {
      const n = ctx.addressBook.filter((w) => entryExchange(w) === exchange).length;
      if (n > 1) return void reasons.push({ code: "wallet_not_unique", detail: `${exchange}: ${n}` });
    }
    const hit = ctx.addressBook.some(
      (w) =>
        entryExchange(w) === exchange &&
        w.label === to.label &&
        w.netWork === to.network &&
        sameAddress(w.address, to.address) &&
        w.secondary_address === to.memo,
    );
    if (!hit) reasons.push({ code: "address_not_in_book", detail: `${exchange}: ${to.label} / ${to.network} / ${to.address}${to.memo !== undefined ? ` / ${to.memo}` : ""}` });
  };

  if (approval.exchange === "upbit") {
    if (approval.kind === "withdraw") {
      const p = approval.params;
      withdrawTo("upbit", { label: p.to_label, network: p.net_type, address: p.address, memo: p.secondary_address });
      limit(p.currency, p.amount);
    } else {
      const p = approval.params;
      const rule = ctx.policy.symbols.find((s) => s.symbol === p.market);
      // 업비트 마켓은 quote-base. 규칙의 base/quote가 마켓 이름과 다르면 한도를 잘못 적용하게 되므로 허용하지 않는다.
      if (!rule || p.market !== `${rule.quote}-${rule.base}`) {
        reasons.push({ code: "symbol_not_allowed", detail: p.market });
      } else {
        const [asset, amount] = p.side === "bid" ? [rule.quote, p.price] : [rule.base, p.volume];
        // 스키마가 막지만, 금액이 없으면 한도를 확인할 수 없으므로 통과시키지 않는다
        if (amount === undefined) reasons.push({ code: "over_limit", detail: `${asset}: missing amount` });
        else limit(asset, amount);
      }
    }
    return reasons.length ? { ok: false, reasons } : { ok: true };
  }

  if (approval.kind === "withdraw") {
    const p = approval.params;
    // MEXC 출금 params에는 메모가 없으므로 memo: undefined. 메모가 있는 지갑과는 맞지 않는다
    withdrawTo("mexc", { label: p.to_label, network: p.netWork, address: p.address });
    limit(p.coin, p.amount);
  } else {
    const p = approval.params;
    const rule = ctx.policy.symbols.find((s) => s.symbol === p.symbol);
    if (!rule) {
      reasons.push({ code: "symbol_not_allowed", detail: p.symbol });
    } else if (p.quoteOrderQty !== undefined) {
      limit(rule.quote, p.quoteOrderQty);
    } else if (p.quantity !== undefined) {
      limit(rule.base, p.quantity);
    }
  }
  return reasons.length ? { ok: false, reasons } : { ok: true };
}

/**
 * 이 요청이 한도에서 차감하는 자산과 수량(checkApproval의 한도 계산과 같은 규칙). 금고가 서명 기록을 남길 때 쓴다.
 * 심볼이 허용되지 않았거나 수량을 알 수 없으면 null(그런 요청은 checkApproval이 거부한다).
 */
export function chargedAmount(approval: ExchangeApprovalRequest, policy: VaultPolicy): { asset: string; amount: string } | null {
  if (approval.exchange === "upbit") {
    if (approval.kind === "withdraw") return { asset: approval.params.currency, amount: approval.params.amount };
    const p = approval.params;
    const rule = policy.symbols.find((s) => s.symbol === p.market);
    if (!rule || p.market !== `${rule.quote}-${rule.base}`) return null;
    const [asset, amount] = p.side === "bid" ? [rule.quote, p.price] : [rule.base, p.volume];
    return amount === undefined ? null : { asset, amount };
  }
  if (approval.kind === "withdraw") return { asset: approval.params.coin, amount: approval.params.amount };
  const p = approval.params;
  const rule = policy.symbols.find((s) => s.symbol === p.symbol);
  if (!rule) return null;
  if (p.quoteOrderQty !== undefined) return { asset: rule.quote, amount: p.quoteOrderQty };
  if (p.quantity !== undefined) return { asset: rule.base, amount: p.quantity };
  return null;
}
