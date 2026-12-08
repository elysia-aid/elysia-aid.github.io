import { describe, expect, it } from "vitest";
import {
  importPacificaSecret,
  pacificaManualClientOrderId,
  verifyPacificaAgentManage,
  verifyPacificaBoundCheck,
  verifyPacificaTradeSubmission,
  type PacificaApproval,
  type PacificaMainnetTable,
  type PacificaSendResponse,
} from "@elysia-aid/shared";
import { b64u } from "../src/b64.js";
import { memoryCleanupRecords } from "../src/arb-pair/cleanup-record.js";
import { t } from "../src/i18n/index.js";
import type { PacificaApi } from "../src/pacifica/api.js";
import { openPacificaPrivateKey } from "../src/pacifica/sealed-agent-key.js";
import { approvePacifica, newPacificaMainnetKey, reviewPacifica, runAgentManage, runBoundCheck } from "../src/pacifica/trade-flow.js";
import type { PhoenixKeyBinding } from "../src/phoenix/sealed-key.js";
import type { MainWallet } from "../src/solana/main-wallet.js";
import { addPacificaLedgerEntry, loadPacificaLedger, loadPacificaMainnetKey, savePacificaMainnetKey, type PhoenixLedgerEntry } from "../src/store.js";

/**
 * 이슈 #152: Pacifica 메인넷 소액 수동 거래 — 금고 쪽(봉인 agent 키, 등록·등록 확인, 승인 검토, 승인 흐름).
 * 금고가 만든 요청은 서버와 같은 shared 검증 함수로 확인한다. 메인 지갑은 RFC 8032 7.1 공개 시험 벡터 키(비밀값 아님). 서버는 가짜다.
 */
const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
const MAIN_SECRET = "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb";
const NOW = Date.parse("2026-12-08T03:00:00Z");
const PRF = new Uint8Array(32).fill(9);
const BINDING: PhoenixKeyBinding = { user_id: "usr_test", credential_id: "cred_test_BBBB", prf_salt: b64u(new Uint8Array(32).fill(2)) };
const TABLE: PacificaMainnetTable = { markets: [{ symbol: "BTC", tick_size: "1", lot_size: "0.00001", max_amount: "0.001", max_price_usdc: "150000" }], source: "test fixture" };
const dbName = () => `aid-vault-pacifica-test-${Math.random()}`;

async function mainWallet(): Promise<MainWallet & { calls: number }> {
  const s = await importPacificaSecret(hex(MAIN_SECRET));
  const w = {
    walletName: "test",
    address: s.publicKey,
    calls: 0,
    async signMessage(message: Uint8Array) {
      w.calls++;
      return { signedMessage: message, signature: new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, s.privateKey, new Uint8Array(message))) };
    },
  };
  return w;
}

/** 서버 흉내: 받은 본문을 서버와 같은 shared 함수로 검증하고 기록한다 */
function fakeApi(table: PacificaMainnetTable | null, now: () => number) {
  const submitted: { id: string; body: Record<string, unknown>; ok: boolean }[] = [];
  const agentCalls: unknown[] = [];
  const checks: Record<string, unknown>[] = [];
  const approvals = new Map<string, PacificaApproval>();
  const api: PacificaApi = {
    info: async () => ({ enabled: true, mode: "test", reasons: [], link: null, max_order_usdc: "100", max_daily_usdc: "300", used_today_usdc: "0" }),
    agent: async (req) => {
      agentCalls.push(req);
      const v = await verifyPacificaAgentManage(req, now());
      return { delivery: v.ok ? "accepted" : "not_sent", status: v.ok ? 200 : null, link: null };
    },
    agentCheck: async (body) => {
      checks.push(body);
      return { delivery: "refused", status: 422, link: null };
    },
    pending: async () => [...approvals.values()],
    account: async () => ({ balance_usdc: null, equity_usdc: null, positions: [], fetched_at: new Date(now()).toISOString() }),
    submit: async (id, body): Promise<PacificaSendResponse> => {
      const v = await verifyPacificaTradeSubmission(body, approvals.get(id), table, now());
      submitted.push({ id, body, ok: v.ok });
      return v.ok ? { status: "sent", order_id: "1" } : { status: "rejected_by_server", detail: v.reason };
    },
    reject: async () => undefined,
  };
  return { api, submitted, agentCalls, checks, approvals };
}

function orderApproval(id: string, account: string, agent: string, p: Partial<{ side: "buy" | "sell"; amount: string; price: string }> = {}): PacificaApproval {
  return {
    approval_id: id,
    exchange: "pacifica",
    network: "mainnet",
    created_at: new Date(NOW).toISOString(),
    expires_at: new Date(NOW + 300_000).toISOString(),
    account,
    agent_wallet: agent,
    kind: "order",
    params: { symbol: "BTC", side: p.side ?? "buy", amount: p.amount ?? "0.0005", price: p.price ?? "90000", tif: "IOC", reduce_only: false, client_order_id: pacificaManualClientOrderId(id) },
  };
}

function cancelApproval(id: string, target: string, account: string, agent: string): PacificaApproval {
  return {
    approval_id: id,
    exchange: "pacifica",
    network: "mainnet",
    created_at: new Date(NOW).toISOString(),
    expires_at: new Date(NOW + 300_000).toISOString(),
    account,
    agent_wallet: agent,
    kind: "cancel",
    params: { symbol: "BTC", target_approval_id: target, client_order_id: pacificaManualClientOrderId(target) },
  };
}

describe("Pacifica 메인넷 agent 키(#152): 패스키 봉투 안에만", () => {
  it("만들면 봉인된 형태로만 저장되고, 같은 PRF로만 추출 불가 키로 풀린다", async () => {
    const w = await mainWallet();
    const k = await newPacificaMainnetKey(w.address, PRF, BINDING, new Date(NOW));
    expect("privateKey" in k).toBe(false);
    expect(k.network).toBe("mainnet");
    expect(k.account).toBe(w.address);
    const db = dbName();
    await savePacificaMainnetKey(k, db);
    const back = await loadPacificaMainnetKey(db);
    expect(back?.publicKey).toBe(k.publicKey);
    const key = await openPacificaPrivateKey(back!, PRF, BINDING);
    expect(key.extractable).toBe(false);
    // 다른 PRF, 다른 금고 헤더, 바뀐 공개 정보는 풀리지 않는다
    await expect(openPacificaPrivateKey(back!, new Uint8Array(32).fill(8), BINDING)).rejects.toThrow();
    await expect(openPacificaPrivateKey(back!, PRF, { ...BINDING, user_id: "usr_other" })).rejects.toThrow();
    await expect(openPacificaPrivateKey({ ...back!, account: k.publicKey }, PRF, BINDING)).rejects.toThrow();
    // 봉투 밖 개인키를 담은 값은 저장하지 않는다
    await expect(savePacificaMainnetKey({ ...k, privateKey: key } as never, db)).rejects.toThrow();
    // 다른 키가 이미 있으면 덮어쓰지 않는다(이전 키를 해지할 수 없게 되므로). replace일 때만 바꾼다
    const k2 = await newPacificaMainnetKey(w.address, PRF, BINDING, new Date(NOW));
    await expect(savePacificaMainnetKey(k2, db)).rejects.toThrow();
    expect((await loadPacificaMainnetKey(db))?.id).toBe(k.id);
    await savePacificaMainnetKey(k2, db, { replace: true });
    expect((await loadPacificaMainnetKey(db))?.id).toBe(k2.id);
  });
});

describe("등록·등록 확인(#152)", () => {
  it("등록·해지는 금고가 만든 메시지에 메인 지갑 서명만 받고, 서버 검증을 통과한다. 다른 지갑이면 부르지 않는다", async () => {
    const w = await mainWallet();
    const k = await newPacificaMainnetKey(w.address, PRF, BINDING);
    const f = fakeApi(TABLE, () => NOW);
    let unlocks = 0;
    const auth = { unlock: async () => (unlocks++, PRF), binding: BINDING };
    expect((await runAgentManage("bind", k, w, f.api, NOW, auth)).delivery).toBe("accepted");
    expect((await runAgentManage("revoke", k, w, f.api, NOW, auth)).delivery).toBe("accepted");
    expect(w.calls).toBe(2);
    expect(unlocks).toBe(2);
    await expect(runAgentManage("bind", { ...k, account: k.publicKey }, w, f.api, NOW, auth)).rejects.toThrow();
    // 생체 인증이 실패하면(다른 PRF) 지갑에 묻지 않는다
    await expect(runAgentManage("bind", k, w, f.api, NOW, { unlock: async () => new Uint8Array(32).fill(8), binding: BINDING })).rejects.toThrow();
    expect(w.calls).toBe(2);
  });

  it("등록 확인은 없는 주문 취소 하나뿐이고 서버 검증(UUID v4, 다른 필드 없음)을 통과한다", async () => {
    const w = await mainWallet();
    const k = await newPacificaMainnetKey(w.address, PRF, BINDING);
    const f = fakeApi(TABLE, () => NOW);
    await runBoundCheck(k, PRF, BINDING, f.api, NOW);
    expect(f.checks).toHaveLength(1);
    const v = await verifyPacificaBoundCheck(f.checks[0], { account: k.account, agentWallet: k.publicKey }, NOW);
    expect(v.ok).toBe(true);
    expect(Object.keys(f.checks[0]!).sort()).toEqual(["account", "agent_wallet", "client_order_id", "expiry_window", "signature", "symbol", "timestamp"]);
  });
});

describe("승인 검토·승인(#152)", () => {
  it("검토 화면은 params에서 만든 값과 상한을 보이고, 이 금고의 키·계정이 아니면 막는다", async () => {
    const w = await mainWallet();
    const k = await newPacificaMainnetKey(w.address, PRF, BINDING);
    const r = reviewPacifica(orderApproval("apv_aaaaaaaaaaaaaaaa", k.account, k.publicKey), k, TABLE, [], NOW)!;
    expect(r.problems).toEqual([]);
    expect(r.capMicro).toBe(45_000_000n);
    expect(r.lines.map((l) => l[1]).join("|")).toContain("0.0005 BTC");
    // 모드 줄은 늘 실제 모드·메인넷·실제 자금이다(서버 값으로 낮추는 인자가 없다)
    expect(r.lines[0]).toEqual([t("pact.review.mode"), t("pact.review.modeValue")]);
    expect(reviewPacifica.length).toBe(5);
    const other = reviewPacifica(orderApproval("apv_aaaaaaaaaaaaaaaa", k.publicKey, k.account), k, TABLE, [], NOW)!;
    expect(other.problems.length).toBeGreaterThanOrEqual(2);
    // 표가 비어 있으면(실제 상태) 서명하지 않는다
    expect(reviewPacifica(orderApproval("apv_aaaaaaaaaaaaaaaa", k.account, k.publicKey), k, null, [], NOW)!.problems.length).toBeGreaterThan(0);
    // 매도는 지정가가 아니라 기준가 상한으로 센다: 0.001 × 150000 = 150 > 주문당 100
    expect(reviewPacifica(orderApproval("apv_aaaaaaaaaaaaaaaa", k.account, k.publicKey, { side: "sell", amount: "0.001", price: "1" }), k, TABLE, [], NOW)!.problems.join()).toMatch(/100/);
    // 금고가 센 오늘 사용량으로 하루 상한을 다시 본다: 오늘 250 + 매도 0.0006 × 150000 = 90 → 340 > 300
    const ledger: PhoenixLedgerEntry[] = [{ approval_id: "apv_x", day: "2026-12-08", notional_micro: "250000000" }];
    const daily = reviewPacifica(orderApproval("apv_aaaaaaaaaaaaaaaa", k.account, k.publicKey, { side: "sell", amount: "0.0006", price: "1" }), k, TABLE, ledger, NOW)!;
    expect(daily.capMicro).toBe(90_000_000n);
    expect(daily.problems.join()).toMatch(/300/);
    // 취소는 이 금고가 서명한 주문만
    expect(reviewPacifica(cancelApproval("apv_cccccccccccccccc", "apv_nope0000000000", k.account, k.publicKey), k, TABLE, [], NOW)!.problems.length).toBe(1);
  });

  it("아비트리지 정리 주문(#170 운영 리뷰): '정리 수량 = 확인한 체결 수량 (다리 수량 중)'을 보이고, 수량·reduce-only·다리 수량이 맞지 않으면 막는다", async () => {
    const w = await mainWallet();
    const k = await newPacificaMainnetKey(w.address, PRF, BINDING);
    const info = { arb_id: "arb_0000000000000001", pair_kind: "open" as const, leg_size: "0.0008", filled_size: "0.0003" };
    const ID = "apv_aaaaaaaaaaaaaaaa";
    const recs = memoryCleanupRecords();
    recs.put({ approval_id: ID, venue: "pacifica", filled_size: "0.0003", at_ms: NOW });
    const cleanupOrder = (amount: string, reduce: boolean, i: typeof info | null = info): PacificaApproval => {
      const a = orderApproval(ID, k.account, k.publicKey, { side: "sell", amount, price: "90000" });
      return { ...a, ...(i ? { arb_cleanup: i } : {}), params: { ...(a as Extract<PacificaApproval, { kind: "order" }>).params, reduce_only: reduce } } as PacificaApproval;
    };
    const rev = (a: PacificaApproval, r = recs) => reviewPacifica(a, k, TABLE, [], NOW, r)!;
    const ok = rev(cleanupOrder("0.0003", true));
    expect(ok.problems).toEqual([]);
    expect(ok.lines.find((l) => l[0] === "아비트리지 정리 수량")![1]).toBe("정리 수량 = 이 금고에 넣은 체결 수량 0.0003 BTC (다리 수량 0.0008 BTC 중)");
    expect(rev(cleanupOrder("0.0008", true)).problems.join()).toMatch(/주문 수량이 확인한 체결 수량과 다릅니다/);
    expect(rev(cleanupOrder("0.0003", false)).problems.join()).toMatch(/reduce-only가 아닙니다/);
    expect(rev(cleanupOrder("0.0003", true, { ...info, leg_size: "0.0001" })).problems.join()).toMatch(/다리 수량보다 많습니다/);
    // 리뷰 중간: 서버가 정보·주문을 다리 수량 전체로 맞춰도, 정보를 빼도, 이 기기 기록이 없어도 막힌다
    expect(rev(cleanupOrder("0.0008", true, { ...info, filled_size: "0.0008" })).problems.join()).toMatch(/이 금고에 넣은 수량과 다릅니다/);
    expect(rev(cleanupOrder("0.0003", true, null)).problems.join()).toMatch(/정리 정보를 빼고/);
    expect(rev(cleanupOrder("0.0003", true), memoryCleanupRecords()).problems.join()).toMatch(/이 기기에서 요청한 정리가 아닙니다/);
    // 취소에 정리 정보가 붙어 있으면 막는다(리뷰 낮음: 시험 누락)
    const cancel = { ...cancelApproval("apv_cccccccccccccccc", "apv_nope0000000000", k.account, k.publicKey), arb_cleanup: info } as PacificaApproval;
    expect(reviewPacifica(cancel, k, TABLE, [], NOW, memoryCleanupRecords())!.problems.join()).toMatch(/reduce-only가 아닙니다/);
  });

  it("승인: 생체 인증 → 서명 → 서버 검증 통과 → 기록. 같은 승인에는 두 번 서명하지 않고, 취소는 서명한 주문에만", async () => {
    const w = await mainWallet();
    const k = await newPacificaMainnetKey(w.address, PRF, BINDING);
    const db = dbName();
    const f = fakeApi(TABLE, () => NOW);
    let unlocks = 0;
    const deps = {
      api: f.api,
      key: k,
      table: TABLE,
      ledger: () => loadPacificaLedger(db),
      addLedger: (e: PhoenixLedgerEntry, today: string) => addPacificaLedgerEntry(e, today, db),
      unlock: async () => (unlocks++, PRF),
      binding: BINDING,
      now: () => NOW,
    };
    const a = orderApproval("apv_aaaaaaaaaaaaaaaa", k.account, k.publicKey);
    f.approvals.set(a.approval_id, a);
    expect((await approvePacifica(a, deps)).status).toBe("sent");
    expect(f.submitted[0]!.ok).toBe(true);
    expect(f.submitted[0]!.body.tif).toBe("IOC");
    expect((await loadPacificaLedger(db)).map((e) => e.notional_micro)).toEqual(["45000000"]);
    await expect(approvePacifica(a, deps)).rejects.toThrow();
    expect(f.submitted).toHaveLength(1);

    const c = cancelApproval("apv_cccccccccccccccc", a.approval_id, k.account, k.publicKey);
    f.approvals.set(c.approval_id, c);
    expect((await approvePacifica(c, deps)).status).toBe("sent");
    expect(f.submitted[1]!.body.client_order_id).toBe(a.params.client_order_id);
    expect(unlocks).toBe(2);

    // 검토에서 막히면 생체 인증을 묻지 않는다
    const bad = orderApproval("apv_bbbbbbbbbbbbbbbb", k.account, k.publicKey, { amount: "0.002" });
    await expect(approvePacifica(bad, deps)).rejects.toThrow();
    expect(unlocks).toBe(2);
  });

  it("전송이 실패해도 예약한 사용량은 남고(막는 쪽), 다시 서명하지 않는다. 한 탭에서 동시에 둘은 승인하지 않는다", async () => {
    const w = await mainWallet();
    const k = await newPacificaMainnetKey(w.address, PRF, BINDING);
    const db = dbName();
    const f = fakeApi(TABLE, () => NOW);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const deps = {
      api: { ...f.api, submit: async () => Promise.reject(new Error("network down")) },
      key: k,
      table: TABLE,
      ledger: () => loadPacificaLedger(db),
      addLedger: (e: PhoenixLedgerEntry, today: string) => addPacificaLedgerEntry(e, today, db),
      unlock: async () => (await gate, PRF),
      binding: BINDING,
      now: () => NOW,
    };
    const a = orderApproval("apv_aaaaaaaaaaaaaaaa", k.account, k.publicKey);
    const first = approvePacifica(a, deps);
    // 첫 승인이 생체 인증을 기다리는 동안 두 번째 승인은 바로 거부된다
    await expect(approvePacifica(orderApproval("apv_dddddddddddddddd", k.account, k.publicKey), deps)).rejects.toThrow();
    release();
    await expect(first).rejects.toThrow(/network down/);
    expect((await loadPacificaLedger(db)).map((e) => [e.approval_id, e.notional_micro])).toEqual([["apv_aaaaaaaaaaaaaaaa", "45000000"]]);
    await expect(approvePacifica(a, deps)).rejects.toThrow();
    // 같은 승인 ID를 기록에 두 번 넣지 않는다(다른 탭이 먼저 예약한 경우)
    await expect(addPacificaLedgerEntry({ approval_id: "apv_aaaaaaaaaaaaaaaa", day: "2026-12-08", notional_micro: "1" }, "2026-12-08", db)).rejects.toThrow();
  });
});
