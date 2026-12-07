import { beforeEach, describe, expect, it } from "vitest";
import { UpbitApprovalRequest } from "@elysia-aid/shared";
import { approvalSummary, fmtQuote, groupDigits, upbitSummary } from "../src/upbit-format.js";
import { parseUpbitWallet, upbitTestWithdrawAddresses } from "../src/upbit-wallet.js";
import { DemoVaultApi } from "../src/api.js";

const DEAD = "0x000000000000000000000000000000000000dEaD";

// DemoVaultApi는 대기 요청을 sessionStorage에 둔다. 다른 테스트 파일이 남긴 요청이 섞이지 않게 비운다
beforeEach(() => sessionStorage.clear());

describe("upbit display (values come from params, no float rounding)", () => {
  it("groups digits without changing the decimal string", () => {
    expect(groupDigits("10000")).toBe("10,000");
    expect(groupDigits("1234567.000001")).toBe("1,234,567.000001");
    expect(groupDigits("999")).toBe("999");
    expect(groupDigits("0.00000001")).toBe("0.00000001");
    expect(groupDigits("12345678901234567890")).toBe("12,345,678,901,234,567,890");
    expect(fmtQuote("10000", "KRW")).toBe("10,000원");
    expect(fmtQuote("10", "USDT")).toBe("10 USDT");
  });

  it("summaries read like the issue examples", () => {
    const api = new DemoVaultApi();
    expect(upbitSummary(api.createUpbitOrder({ market: "KRW-BTC", side: "bid", price: "10000" }))).toBe("KRW-BTC 매수 10,000원");
    expect(upbitSummary(api.createUpbitOrder({ market: "KRW-BTC", side: "ask", volume: "0.001" }))).toBe("KRW-BTC 매도 BTC 0.001개");
    const w = api.createUpbitWithdraw({ currency: "ETH", net_type: "ETH", to_label: "내 지갑", address: DEAD, amount: "0.01" });
    expect(upbitSummary(w)).toBe("ETH 0.01개 → '내 지갑'(ETH 네트워크)");
    expect(approvalSummary(api.createWithdraw({ coin: "EL", netWork: "ETH", to_label: "내 메타마스크", address: DEAD, amount: "500" }))).toBe("출금 500 EL → 내 메타마스크");
  });

  it("demo upbit approvals use the short upbit lifetime and bind the order identifier", () => {
    const api = new DemoVaultApi();
    const o = api.createUpbitOrder({ market: "KRW-BTC", side: "bid", price: "10000" });
    expect(UpbitApprovalRequest.safeParse(o).success).toBe(true);
    expect(Date.parse(o.expires_at) - Date.parse(o.created_at)).toBeLessThanOrEqual(180_000);
    if (o.kind === "spot_order") expect(o.params.identifier).toBe(`aid${o.approval_id.replace(/[^A-Za-z0-9]/g, "")}`.slice(0, 32));
  });
});

describe("upbit wallet input", () => {
  it("accepts a wallet with upbit net_type and optional memo; marks it as the upbit wallet", () => {
    expect(parseUpbitWallet({ label: " 내 지갑 ", netWork: "eth", address: DEAD, memo: "" })).toEqual({ ok: true, entry: { label: "내 지갑", netWork: "ETH", address: DEAD, exchange: "upbit" } });
    const xrp = parseUpbitWallet({ label: "리플", netWork: "XRP", address: "rDummyXrpAddressNotReal", memo: "12345" });
    expect(xrp.ok && xrp.entry.secondary_address).toBe("12345");
  });

  it("refuses characters the upbit approval schema would refuse later", () => {
    for (const bad of [
      { label: "", netWork: "ETH", address: DEAD, memo: "" },
      { label: "a", netWork: "E TH", address: DEAD, memo: "" },
      { label: "a", netWork: "ETH", address: `${DEAD}&amount=9`, memo: "" },
      { label: "a", netWork: "ETH", address: "0x1234", memo: "" },
      { label: "a", netWork: "XRP", address: "rDummy", memo: "1&x=2" },
      { label: "a".repeat(65), netWork: "ETH", address: DEAD, memo: "" },
    ]) expect(parseUpbitWallet(bad).ok, JSON.stringify(bad)).toBe(false);
  });

  it("test wallet → allowed addresses for every asset on that network (memo kept)", () => {
    expect(upbitTestWithdrawAddresses({ label: "t", netWork: "ETH", address: DEAD, exchange: "upbit" })).toEqual([
      { currency: "ETH", net_type: "ETH", address: DEAD },
      { currency: "USDT", net_type: "ETH", address: DEAD },
    ]);
    expect(upbitTestWithdrawAddresses({ label: "x", netWork: "XRP", address: "rDummy", secondary_address: "7", exchange: "upbit" })).toEqual([
      { currency: "XRP", net_type: "XRP", address: "rDummy", secondary_address: "7" },
    ]);
  });
});
