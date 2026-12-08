import { describe, expect, it } from "vitest";
import { base58Encode, phoenixClientOrderId, type PhoenixInfoResponse, type PhoenixMainnetTable, type PhoenixOrderApproval } from "@elysia-aid/shared";
import { useLangForTest } from "../src/i18n/index.js";
import { renderPhoenix } from "../src/ui/phoenix.js";
import { renderPhoenixPc } from "../src/ui/phoenix-pc.js";
import { handoffShare } from "../src/ui/handoff-share.js";
import { renderPhantomRelayDrop, renderPhantomReturn } from "../src/ui/phantom-return.js";
import { describeHandoff, phoenixLimitText, phoenixProbeText, planDelegate, reviewOrder } from "../src/phoenix/flow.js";
import { checkPhoenixLimits, type PhoenixProbeCheck } from "@elysia-aid/shared";
import type { PhoenixApi, PhoenixHandoffApi } from "../src/phoenix/api.js";
import type { PhantomStore } from "../src/phoenix/phantom-flow.js";
import type { VaultRecord } from "../src/envelope.js";
import type { PhantomPendingRequest, StoredPhoenixDelegateKey } from "../src/store.js";

/**
 * #134: Phoenix 화면·PC 위임 화면·Phantom 응답 화면의 두 언어. 영어로 그리면 한글이 없고(서버·가짜 데이터 제외), 한국어로 그리면 예전 문구 그대로다.
 * 서버·체인·지갑은 가짜다(메인넷을 부르지 않는다). 주소는 공개 해시로 만든 값(비밀값 아님).
 */
const HANGUL = /[가-힣]/;
const NOW = Date.parse("2026-12-07T03:00:00Z");

async function sha(s: string) {
  return base58Encode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
}

async function fakeTable(): Promise<PhoenixMainnetTable> {
  return {
    perp_asset_map: await sha("perp-asset-map"),
    global_trader_index: [await sha("gti-0")],
    active_trader_buffer: [await sha("atb-0")],
    markets: [{ symbol: "SOL", orderbook: await sha("orderbook-sol"), tick_size_usdc: "0.001", base_lot_size: "0.01", max_base_size: "1", max_price_usdc: "200" }],
    sponsor_fee_payers: [],
    source: "test fixture",
  };
}

async function approval(): Promise<PhoenixOrderApproval> {
  const authority = await sha("main-wallet");
  const id = "apv_i18n1";
  return {
    approval_id: id,
    exchange: "phoenix",
    network: "mainnet",
    kind: "order",
    created_at: "2026-12-07T02:59:00.000Z",
    expires_at: "2026-12-07T03:04:00.000Z",
    authority,
    delegate: await sha("delegate-key"),
    trader_pda_index: 0,
    fee_payer: authority,
    params: { market: "SOL", side: "buy", size: "0.5", limit_price: "150", time_in_force: "IOC", reduce_only: false, client_order_id: phoenixClientOrderId(id) },
  };
}

function fakeStore(pending: PhantomPendingRequest | null): PhantomStore {
  return {
    sealKey: async () => {
      throw new Error("unused");
    },
    loadSession: async () => null,
    saveSession: async () => {},
    deleteSession: async () => {},
    loadPending: async () => pending,
    savePending: async () => {},
    deletePending: async () => {},
    claimPending: async () => false,
    addCandidates: async () => pending,
    dropCandidates: async () => {},
    expirePending: async () => ({ expired: false, refunded: null }),
    discardPending: async () => ({ discarded: false, refunded: null }),
    seenNonces: async () => [],
    addSeenNonce: async () => {},
  };
}

/** 꼬리말(다른 화면 파일 소관)을 뺀 글자 */
function textWithoutFooter(root: HTMLElement): string {
  const c = root.cloneNode(true) as HTMLElement;
  c.querySelector("footer.build")?.remove();
  return c.textContent ?? "";
}

const record = { user_id: "usr_test", credential_id: "cred_test_AAAA", prf_salt: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE", meta: { rp_id: "localhost" } } as unknown as VaultRecord;

async function phoenixApi(a: PhoenixOrderApproval): Promise<PhoenixApi> {
  const info = { enabled: true, reasons: [], link: null, max_order_usdc: "100", max_daily_usdc: "300", used_today_usdc: "0", fee_payer_mode: "main_wallet" } as unknown as PhoenixInfoResponse;
  const unused = async (): Promise<never> => {
    throw new Error("unused");
  };
  return {
    info: async () => info,
    pending: async () => [a],
    probe: unused,
    delegatePrepare: unused,
    delegateSubmit: unused,
    delegateHandoffOptions: unused,
    delegateHandoff: unused,
    context: unused,
    submit: unused,
    reject: async () => {},
  };
}

async function drawPhoenix(): Promise<HTMLElement> {
  const root = document.createElement("div");
  const a = await approval();
  await renderPhoenix(root, () => {}, record, await phoenixApi(a), {
    table: await fakeTable(),
    now: () => NOW,
    authorize: async () => {},
    unlock: async () => new Uint8Array(32),
    handoffPasskey: async () => {
      throw new Error("unused");
    },
    phantom: { relay: null, store: fakeStore(null), navigate: () => {}, base: "https://vault.example/" },
  });
  return root;
}

async function drawPc(): Promise<{ root: HTMLElement; key: string }> {
  const authority = await sha("main-wallet");
  const key = await sha("delegate-key");
  const view = { kind: "delegate" as const, authority, trader_pda_index: 0, new_position_authority: key, expires_at: "2026-12-07T03:10:00.000Z" };
  const api: PhoenixHandoffApi = {
    view: async () => view,
    prepare: async () => {
      throw new Error("unused");
    },
    submit: async () => {
      throw new Error("unused");
    },
    reported: async () => {
      throw new Error("unused");
    },
  };
  const root = document.createElement("div");
  await renderPhoenixPc(root, "A".repeat(43), { new_position_authority: key, trader_pda_index: 0 }, api);
  return { root, key };
}

describe("Phoenix screens in English (#134)", () => {
  it("Phoenix screen: real-mode warnings and the order card are English, no Hangul", async () => {
    useLangForTest("en");
    const root = await drawPhoenix();
    const text = root.textContent ?? "";
    expect(text).toContain("Phoenix manual trading");
    expect(text).toContain("Solana mainnet · real funds.");
    expect(text).toContain("Real mode · Mainnet · Real funds");
    expect(text).toContain("Real mode · Solana mainnet · Real funds");
    expect(text).toContain("Limits: 100 USDC per order, 300 USDC per day (UTC).");
    expect(text).toContain("Phoenix currently supports only one account per wallet (no. 0).");
    expect(text).toContain("This vault has no Phoenix delegate key.");
    expect(text).toContain("150 USDC (fills only at or below this price)");
    expect(text).toContain("0.5 SOL");
    expect(text).toContain("SOL-PERP");
    expect(root.querySelector("#phoenix-authority")!.getAttribute("placeholder")).toBe("Main Solana wallet address");
    expect(text).not.toMatch(HANGUL);
  });

  it("PC delegation screen: English, keeps the address/key values, no Hangul outside the footer", async () => {
    useLangForTest("en");
    const { root, key } = await drawPc();
    const text = textWithoutFooter(root);
    expect(text).toContain("Phoenix delegation (PC)");
    expect(text).toContain("Solana mainnet · real funds. Only open this from a link you got from your phone vault.");
    expect(text).toContain("This is a delegation setup request.");
    expect(text).toContain("Solana mainnet (real funds)");
    expect(text).toContain(`${key} — matches the key in the link.`);
    expect(text).toContain("No Solana wallet found in this browser.");
    expect(text).not.toMatch(HANGUL);
  });

  it("one-time link share block, delegation plan and order review are English", async () => {
    useLangForTest("en");
    const share = handoffShare("https://vault.example/#/phoenix-pc/" + "A".repeat(43) + "/x/0");
    expect(share.textContent).toContain("Show full link");
    expect(share.textContent).not.toMatch(HANGUL);
    const k = { publicKey: await sha("delegate-key"), authority: await sha("main-wallet"), trader_pda_index: 0 } as unknown as StoredPhoenixDelegateKey;
    const plan = planDelegate("revoke", k);
    expect(plan.lines.flat().join(" ")).not.toMatch(HANGUL);
    expect(plan.lines.map((l) => l[0])).toContain("New delegate key");
    const view = { kind: "revoke" as const, authority: k.authority, trader_pda_index: 0, new_position_authority: k.authority, expires_at: "2026-12-07T03:10:00.000Z" };
    expect(describeHandoff(view).flat().join(" ")).not.toMatch(HANGUL);
    const sell = { ...(await approval()), params: { ...(await approval()).params, side: "sell" as const, reduce_only: true } };
    const rev = reviewOrder(sell, null, await fakeTable(), [], NOW)!;
    expect(rev.lines.flat().join(" ")).not.toMatch(HANGUL);
    expect(rev.lines.find((l) => l[0] === "Side")![1]).toBe("Sell (short) · reduce-only");
  });

  it("Phantom response screens: relay drop and order finish screen are English", async () => {
    useLangForTest("en");
    const drop = document.createElement("div");
    await renderPhantomRelayDrop(drop, "r".repeat(43), { errorCode: "4001", errorMessage: "x" }, "https://server.example", async () => new Response(null, { status: 204 }));
    expect(drop.textContent).toContain("Passed on. Close this window and go back to the vault app");
    expect(drop.textContent).not.toMatch(HANGUL);

    const a = await approval();
    const pending = {
      id: "p".repeat(43),
      method: "signTransaction",
      session_id: "s1",
      request_nonce: null,
      relayed: false,
      created_at: "2026-12-07T03:00:00.000Z",
      expires_at: "2026-12-07T03:10:00.000Z",
      purpose: { kind: "phoenix-order", approval: a, recent_blockhash: await sha("bh"), slot: "1", message_sha256: "x" },
    } as unknown as PhantomPendingRequest;
    const root = document.createElement("div");
    await renderPhantomReturn(root, () => {}, record, {} as PhoenixApi, null, null, { store: fakeStore(pending), unlock: async () => new Uint8Array(32), table: await fakeTable(), now: () => NOW, base: "https://vault.example/", pollMs: 0 });
    const text = root.textContent ?? "";
    expect(text).toContain("Phantom response");
    expect(text).toContain("Real mode · Mainnet · Real funds");
    expect(text).toContain("Check response, then send with one fingerprint");
    expect(text).toContain("Discard this request (get the reserved daily usage back)");
    expect(text).not.toMatch(HANGUL);
  });
});

describe("Phoenix screens in Korean keep the existing wording (#134)", () => {
  it("Phoenix and PC screens", async () => {
    useLangForTest("ko");
    const root = await drawPhoenix();
    expect(root.textContent).toContain("Phoenix 수동 거래");
    expect(root.textContent).toContain("실제 모드 · 메인넷 · 실제 자금");
    const { root: pc } = await drawPc();
    expect(pc.textContent).toContain("위임 설정 요청입니다.");
    expect(pc.textContent).toContain("Solana 메인넷 · 실제 자금입니다. 폰 금고에서 받은 주소로만 여세요.");
  });
});

describe("Phoenix probe and limit reasons follow the screen language (#134 review)", () => {
  const codes: PhoenixProbeCheck["code"][] = ["ok", "no_account", "unreadable", "wrong_authority", "wrong_index", "no_delegate", "other_delegate", "swap_disabled", "swap_enabled"];
  const check = (code: PhoenixProbeCheck["code"]): PhoenixProbeCheck => ({ ok: code === "ok" || code === "swap_disabled", code, detail: "(shared)" });

  it("English: every probe result and both limit reasons have no Hangul; the swap warning keeps the collateral risk", () => {
    useLangForTest("en");
    for (const c of codes) {
      expect(phoenixProbeText(check(c), "r1")).not.toMatch(HANGUL);
      expect(phoenixProbeText(check(c), "r2")).not.toMatch(HANGUL);
    }
    expect(phoenixProbeText(check("swap_enabled"), "r2")).toContain("swap your collateral");
    expect(phoenixProbeText(check("no_delegate"))).toContain("No delegate key is set");
    const order = phoenixLimitText(checkPhoenixLimits(100_000_001n, 0n)!);
    const daily = phoenixLimitText(checkPhoenixLimits(60_000_000n, 250_000_000n)!);
    expect(order).toBe("Exceeds the per-order notional limit of 100 USDC (100.000001 USDC).");
    expect(daily).toMatch(/^Exceeds the daily \(UTC\) notional limit of 300 USDC \(today 250.* \+ this order 60.* USDC\)\.$/);
    expect(order + daily).not.toMatch(HANGUL);
  });

  it("Korean: the limit reasons are the same sentences shared gives the server", () => {
    useLangForTest("ko");
    for (const lim of [checkPhoenixLimits(100_000_001n, 0n)!, checkPhoenixLimits(60_000_000n, 250_000_000n)!]) expect(phoenixLimitText(lim)).toBe(lim.detail);
    expect(phoenixProbeText(check("swap_enabled"), "r2")).toBe("위임 키 스왑 차단이 꺼져 있습니다. 키가 새면 위임 키로 담보를 스왑할 수 있습니다(금고는 스왑을 만들지 않습니다).");
  });
});
