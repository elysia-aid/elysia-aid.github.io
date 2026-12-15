import { describe, expect, it } from "vitest";
import {
  AidBrokerPlanMessage,
  AidBrokerStopMessage,
  AidLinkMessage,
  AidUnlinkMessage,
  BROKER_CUSTODY_NOTICE_KO,
  BROKER_ONE_LEG_RISK_KO,
  BROKER_SIGNATURE_TTL_MS,
  brokerPlanFromParams,
  brokerPlanMismatch,
  verifyBrokerSignature,
  type AidBrokerPlanRequest,
  type AidBrokerStopRequest,
  type AidLinkRequest,
  type AidUnlinkRequest,
  type BrokerInfoResponse,
  type BrokerPlanApproval,
  type BrokerPlanStatusView,
} from "@elysia-aid/shared";
import type { VaultRecord } from "../src/envelope.js";
import { useLangForTest } from "../src/i18n/index.js";
import { loadBrokerApprovalKey, saveBrokerApprovalKey, type StoredBrokerApprovalKey } from "../src/store.js";
import { BrokerApiError, brokerPendingSource, type BrokerApi } from "../src/broker/api.js";
import { ensureBrokerApprovalKey, newBrokerApprovalKey, reviewBrokerPlan, signLink, signPlan, signStop, signUnlink } from "../src/broker/flow.js";
import { renderBrokerLink, renderBrokerPlan } from "../src/ui/broker.js";
import { collectPending } from "../src/ui/pending.js";

/**
 * 브로커 보관 방식 금고 쪽(docs/broker-link-contract.md): 승인 키(추출 불가 P-256), 브로커 연결·해제 화면, 계획 승인 화면.
 * 서버는 가짜이고, 받은 서명을 서버와 같은 shared 검증 함수(verifyBrokerSignature·brokerPlanMismatch)로 확인한다. 네트워크 없음.
 */
const NOW = Date.parse("2026-12-14T09:10:00.000Z");
const RECORD = { user_id: "usr_local_x", credential_id: "cred", prf_salt: "AAAA", meta: { rp_id: "localhost" } } as unknown as VaultRecord;
const ACCOUNT = "usr_brokerVaultA1";
const LINK = "lnk_vault01";
const APPROVAL: BrokerPlanApproval = {
  approval_id: "bap_VAULTtest0000001",
  link_id: LINK,
  mode: "real",
  params: { exchanges: ["bybit", "mexc"], budget: "400", leverage: 3, entry_gap_pct: "0.3", close_at_gap_pct: "0.05", stop_loss_gap_pct: "2", duration_s: 36_000 },
  created_at: "2026-12-14T09:00:00.000Z",
  expires_at: "2026-12-14T10:00:00.000Z",
  link_exchanges: [
    { exchange: "bybit", status: "active", can_trade_futures: true, withdraw_blocked: "verified" },
    { exchange: "mexc", status: "active", can_trade_futures: true, withdraw_blocked: "verified" },
  ],
};
const tick = () => new Promise((r) => setTimeout(r, 0));
async function until(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function memKeys(initial: StoredBrokerApprovalKey | null = null) {
  let k = initial;
  let saves = 0;
  return { io: { load: async () => k, save: async (x: StoredBrokerApprovalKey) => void ((k = x), saves++) }, saves: () => saves, key: () => k };
}

function fakeApi(o: { info?: BrokerInfoResponse | null; pending?: BrokerPlanApproval[]; status?: BrokerPlanStatusView; linkError?: Error } = {}) {
  const links: AidLinkRequest[] = [];
  const unlinks: AidUnlinkRequest[] = [];
  const approvals: AidBrokerPlanRequest[] = [];
  const rejects: string[] = [];
  const stops: { id: string; body: AidBrokerStopRequest }[] = [];
  const view = (status: BrokerPlanStatusView["status"]): BrokerPlanStatusView => ({
    plan_id: "plan_vaultview000000001",
    approval_id: APPROVAL.approval_id,
    status,
    external_id: status === "active" || status === "finished" ? "41" : null,
    link_id: LINK,
    detail: status === "declined" ? "user_declined" : status === "finished" ? "stopped_close_runs" : null,
    broker: status === "active" ? { status: "active", budget_used: "0", runs: { active: 0, closed: 0, stopped_out: 0 }, at: "2026-12-14T09:10:01.000Z" } : null,
  });
  const api: BrokerApi = {
    info: async () => (o.info === undefined ? { enabled: true, mode: "real", aid_account: ACCOUNT, link: null } : o.info),
    link: async (b) => {
      if (o.linkError) throw o.linkError;
      links.push(b);
      return { link_id: LINK, linked_at: "2026-12-14T09:10:00.500Z", exchanges: [{ exchange: "bybit", status: "active", can_trade_futures: true, withdraw_blocked: "verified" }, { exchange: "mexc", status: "active", can_trade_futures: true, withdraw_blocked: "unknown" }] };
    },
    unlink: async (b) => void unlinks.push(b),
    pending: async () => o.pending ?? [APPROVAL],
    approve: async (_id, b) => {
      approvals.push(b);
      return view("active");
    },
    reject: async (id) => {
      rejects.push(id);
      return view("declined");
    },
    plan: async () => o.status ?? view("active"),
    stop: async (id, b) => {
      stops.push({ id, body: b });
      return view("finished");
    },
  };
  return { api, links, unlinks, approvals, rejects, stops };
}

const click = (root: HTMLElement, sel: string) => (root.querySelector(sel) as HTMLButtonElement).click();

describe("broker approval key (§1)", () => {
  it("is a non-extractable P-256 key with a four-field JWK; it is stored and loaded as is; extractable keys are refused", async () => {
    const k = await newBrokerApprovalKey(new Date(NOW));
    expect(k.privateKey.extractable).toBe(false);
    expect(k.privateKey.algorithm).toMatchObject({ name: "ECDSA", namedCurve: "P-256" });
    expect(Object.keys(k.publicJwk).sort()).toEqual(["crv", "kty", "x", "y"]);
    await expect(crypto.subtle.exportKey("jwk", k.privateKey)).rejects.toThrow();
    const db = `aid-broker-key-${Math.random()}`;
    expect(await loadBrokerApprovalKey(db)).toBeNull();
    await saveBrokerApprovalKey(k, db);
    const back = await loadBrokerApprovalKey(db);
    expect(back?.publicJwk).toEqual(k.publicJwk);
    expect(back?.privateKey.extractable).toBe(false);
    const ext = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    await expect(saveBrokerApprovalKey({ ...k, privateKey: ext.privateKey }, db)).rejects.toThrow();
    // 있으면 새로 만들지 않는다
    const m = memKeys(k);
    expect((await ensureBrokerApprovalKey(m.io)).created).toBe(false);
    const empty = memKeys();
    const made = await ensureBrokerApprovalKey(empty.io);
    expect([made.created, empty.saves()]).toEqual([true, 1]);
  });

  it("signs link, unlink and plan messages that the server's shared checks accept", async () => {
    const k = await newBrokerApprovalKey();
    const l = await signLink(k, " abcd efgh ", ACCOUNT, NOW);
    expect(AidLinkMessage.parse(l.message)).toMatchObject({ code: "ABCD-EFGH", aid_account: ACCOUNT, issued_at: "2026-12-14T09:10:00.000Z", pubkey: k.publicJwk });
    expect(await verifyBrokerSignature(k.publicJwk, l.message, l.signature)).toBe(true);
    await expect(signLink(k, "ABC", ACCOUNT, NOW)).rejects.toThrow(/8자/);
    const u = await signUnlink(k, LINK, ACCOUNT, NOW);
    expect(AidUnlinkMessage.parse(u.message).nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(await verifyBrokerSignature(k.publicJwk, u.message, u.signature)).toBe(true);
    const p = await signPlan(k, APPROVAL, NOW);
    const m = AidBrokerPlanMessage.parse(p.message);
    expect(m.plan).toEqual(brokerPlanFromParams(APPROVAL.params, NOW));
    expect(m.plan.starts_at).toBe("2026-12-14T09:10:00.000Z");
    expect(m.plan.ends_at).toBe("2026-12-14T19:10:00.000Z");
    expect(Date.parse(m.expires_at) - Date.parse(m.issued_at)).toBe(BROKER_SIGNATURE_TTL_MS);
    expect(brokerPlanMismatch(m, { approval_id: APPROVAL.approval_id, link_id: LINK, params: APPROVAL.params })).toBeNull();
    expect(await verifyBrokerSignature(k.publicJwk, p.message, p.signature)).toBe(true);
    // 두 번 서명해도 nonce가 다르다(broker-api가 링크별로 재사용을 거부한다)
    expect((await signPlan(k, APPROVAL, NOW)).message.nonce).not.toBe(m.nonce);
    // 상한·모양이 틀린 요청, 만료된 요청에는 서명하지 않는다
    await expect(signPlan(k, { ...APPROVAL, params: { ...APPROVAL.params, budget: "500" } }, NOW)).rejects.toThrow(/형식/);
    await expect(signPlan(k, { ...APPROVAL, params: { ...APPROVAL.params, leverage: 5 } }, NOW)).rejects.toThrow(/형식/);
    await expect(signPlan(k, { ...APPROVAL, extra: 1 }, NOW)).rejects.toThrow(/형식/);
    await expect(signPlan(k, APPROVAL, Date.parse(APPROVAL.expires_at))).rejects.toThrow(/기한/);
    expect(reviewBrokerPlan(APPROVAL, NOW)!.worstUsdt).toBe("24");
    // 지금 청산하고 멈추기: 그 링크·broker 계획 ID, close_runs true, 서명 10분
    const st = await signStop(k, { linkId: LINK, planId: "41" }, NOW);
    expect(AidBrokerStopMessage.parse(st.message)).toMatchObject({ type: "aid-broker-stop", v: 1, link_id: LINK, plan_id: "41", close_runs: true, issued_at: "2026-12-14T09:10:00.000Z", expires_at: "2026-12-14T09:20:00.000Z" });
    expect(st.message.nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(await verifyBrokerSignature(k.publicJwk, st.message, st.signature)).toBe(true);
    expect(await verifyBrokerSignature(k.publicJwk, { ...st.message, close_runs: false }, st.signature)).toBe(false);
  });
});

describe("broker link screen (§3)", () => {
  it("code → biometric → key created → signed aid-link with the server account → linked exchanges", async () => {
    const f = fakeApi();
    const m = memKeys();
    let confirms = 0;
    const root = document.createElement("div");
    await renderBrokerLink(root, () => {}, RECORD, f.api, { confirm: async () => void confirms++, keys: m.io, now: () => NOW });
    expect(root.querySelector("#broker-link-screen")).not.toBeNull();
    // 틀린 코드는 생체 인증 전에 막는다
    (root.querySelector("#broker-code") as HTMLInputElement).value = "AB-CD";
    click(root, "#broker-link");
    await until(() => /8자/.test(root.querySelector("#broker-out")!.textContent!));
    expect([confirms, f.links.length]).toEqual([0, 0]);
    (root.querySelector("#broker-code") as HTMLInputElement).value = "wxyz 2345";
    click(root, "#broker-link");
    await until(() => root.querySelector("#broker-link-done") !== null);
    expect(confirms).toBe(1);
    expect(m.saves()).toBe(1);
    const sent = f.links[0]!;
    expect(sent.message).toMatchObject({ type: "aid-link", v: 1, code: "WXYZ-2345", aid_account: ACCOUNT, issued_at: "2026-12-14T09:10:00.000Z" });
    expect(sent.message.pubkey).toEqual(m.key()!.publicJwk);
    expect(await verifyBrokerSignature(sent.message.pubkey, sent.message, sent.signature)).toBe(true);
    expect([...root.querySelectorAll("#broker-exchanges li")].map((x) => x.textContent)).toEqual(["Bybit: 활성 · 출금 차단 확인됨", "MEXC: 활성 · 출금 권한 확인 안 됨"]);
  });

  it("an active link elsewhere: the server's link_active refusal reads as 'unlink first' (vault or Elysia web)", async () => {
    const f = fakeApi({ linkError: new BrokerApiError(409, "link_active: this account already has an active broker link. Unlink it first") });
    const root = document.createElement("div");
    await renderBrokerLink(root, () => {}, RECORD, f.api, { confirm: async () => {}, keys: memKeys().io, now: () => NOW });
    (root.querySelector("#broker-code") as HTMLInputElement).value = "ABCD-EFGH";
    click(root, "#broker-link");
    await until(() => /먼저 해제하세요/.test(root.querySelector("#broker-out")!.textContent!));
    expect(root.querySelector("#broker-out")!.textContent).toMatch(/Elysia 웹 My Exchanges/);
    expect(root.querySelector("#broker-link-done")).toBeNull();
  });

  it("biometric cancelled: nothing is signed or sent; off and old servers say so", async () => {
    const f = fakeApi();
    const m = memKeys();
    const root = document.createElement("div");
    await renderBrokerLink(root, () => {}, RECORD, f.api, { confirm: async () => Promise.reject(new DOMException("x", "NotAllowedError")), keys: m.io, now: () => NOW });
    (root.querySelector("#broker-code") as HTMLInputElement).value = "ABCD-EFGH";
    click(root, "#broker-link");
    await until(() => root.querySelector("#broker-out")!.textContent !== "");
    expect([f.links.length, m.saves()]).toEqual([0, 0]);
    const off = document.createElement("div");
    await renderBrokerLink(off, () => {}, RECORD, fakeApi({ info: { enabled: false, mode: "test", aid_account: ACCOUNT, link: null, reason: "꺼짐" } }).api);
    expect(off.querySelector("#broker-off")!.textContent).toMatch(/쓸 수 없습니다/);
    const old = document.createElement("div");
    await renderBrokerLink(old, () => {}, RECORD, fakeApi({ info: null }).api);
    expect(old.querySelector("#broker-off")!.textContent).toMatch(/지원하지 않습니다/);
  });

  it("linked: exchanges, running plans, unlink (biometric → signed aid-unlink with the stored key) and link again with a new code", async () => {
    const k = await newBrokerApprovalKey();
    const f = fakeApi({
      info: {
        enabled: true,
        mode: "test",
        aid_account: ACCOUNT,
        link: { link_id: LINK, linked_at: "2026-12-14T09:00:00.000Z", exchanges: [{ exchange: "bybit", status: "active", can_trade_futures: true, withdraw_blocked: "verified" }, { exchange: "mexc", status: "disabled", can_trade_futures: false, withdraw_blocked: "unknown" }] },
        plans: [{ approval_id: APPROVAL.approval_id, status: "active", external_id: "41" }],
      },
    });
    let confirms = 0;
    const routes: string[] = [];
    const root = document.createElement("div");
    await renderBrokerLink(root, (r) => void routes.push(r), RECORD, f.api, { confirm: async () => void confirms++, keys: memKeys(k).io, now: () => NOW });
    expect([...root.querySelectorAll("#broker-exchanges li")].map((x) => x.textContent)).toEqual(["Bybit: 활성 · 출금 차단 확인됨", "MEXC: 비활성(disabled) · 선물 거래 불가 · 출금 권한 확인 안 됨"]);
    // 진행 중인 계획 → 계획 화면(지금 청산하고 멈추기)
    expect(root.querySelector("#broker-running li")!.textContent).toMatch(/브로커 계획 41 · 진행 중/);
    click(root, "#broker-running button");
    expect(routes).toEqual([`#/broker/plan/${APPROVAL.approval_id}`]);
    // 새 코드로 다시 연결(웹에서 해제한 뒤): 같은 서명 경로
    (root.querySelector("#broker-relink-code") as HTMLInputElement).value = "WXYZ-2345";
    click(root, "#broker-relink");
    await until(() => root.querySelector("#broker-relink-link-done") !== null);
    expect(f.links[0]!.message).toMatchObject({ type: "aid-link", code: "WXYZ-2345", pubkey: k.publicJwk });
    confirms = 0;
    click(root, "#broker-unlink");
    await until(() => root.querySelector("#broker-unlinked") !== null);
    expect(confirms).toBe(1);
    const u = f.unlinks[0]!;
    expect(u.message).toMatchObject({ type: "aid-unlink", link_id: LINK, aid_account: ACCOUNT });
    expect(await verifyBrokerSignature(k.publicJwk, u.message, u.signature)).toBe(true);
  });
});

describe("broker plan approval screen (§4)", () => {
  it("renders from params: mode, custody notice (contract text), risk, scope and worst-loss guide", async () => {
    const root = document.createElement("div");
    await renderBrokerPlan(root, () => {}, RECORD, fakeApi().api, APPROVAL.approval_id, { now: () => NOW, keys: memKeys().io, confirm: async () => {} });
    expect(root.querySelector("#broker-custody-notice")!.textContent).toBe(BROKER_CUSTODY_NOTICE_KO);
    // 보관 방식을 쉬운 말로(2026-12-15)
    expect(root.querySelector("#broker-custody-mode")!.textContent).toBe("보관 방식 · 키 맡기기: 키는 Elysia 브로커 서버에 저장돼 있고, 승인한 범위 안에서 브로커가 실행합니다");
    expect(root.querySelector("h1")!.textContent).toBe("키 맡기기 계획 승인");
    expect(root.querySelector("#broker-mode")!.textContent).toMatch(/실제 모드/);
    expect(root.querySelector("#broker-risk")!.textContent).toMatch(/실행하는 쪽 강제/);
    expect(root.querySelector("#broker-risk")!.textContent).not.toMatch(/출금 권한 없음/);
    expect(root.querySelector("#broker-one-leg")!.textContent).toBe(BROKER_ONE_LEG_RISK_KO);
    expect(root.querySelector("#broker-one-leg")!.textContent).toMatch(/즉시 정리하지만 보장되지 않습니다\(강제 아님\)/);
    expect(root.querySelector("#broker-f-withdraw")!.textContent).toBe("Bybit: 확인됨 · MEXC: 확인됨");
    expect(root.querySelector("#broker-withdraw-ack")).toBeNull();
    expect((root.querySelector("#broker-approve") as HTMLButtonElement).disabled).toBe(false);
    const f = (id: string) => root.querySelector(`#broker-f-${id}`)!.textContent;
    expect([f("exchanges"), f("budget"), f("leverage"), f("entry"), f("exit"), f("stop"), f("window"), f("worst")]).toEqual(["Bybit · MEXC", "400 USDT", "3배", "0.3%", "0.05%", "2%", "승인 시각부터 10시간", "24 USDT"]);
    useLangForTest("en");
    const en = document.createElement("div");
    await renderBrokerPlan(en, () => {}, RECORD, fakeApi().api, APPROVAL.approval_id, { now: () => NOW, keys: memKeys().io, confirm: async () => {} });
    expect(en.querySelector("#broker-custody-notice")!.textContent).toMatch(/^Your exchange keys are stored on the broker/);
    expect(en.querySelector("#broker-custody-mode")!.textContent).toMatch(/^Key custody · Entrust keys to broker: /);
    expect(en.querySelector("#broker-f-leverage")!.textContent).toBe("3x");
    expect(en.querySelector("#broker-one-leg")!.textContent).toMatch(/not guaranteed \(not enforced\)/);
  });

  it("approve: biometric → plan signed from params at approval time → server; shows the status; no second signature", async () => {
    const k = await newBrokerApprovalKey();
    const f = fakeApi();
    let confirms = 0;
    const root = document.createElement("div");
    await renderBrokerPlan(root, () => {}, RECORD, f.api, APPROVAL.approval_id, { now: () => NOW, keys: memKeys(k).io, confirm: async () => void confirms++ });
    click(root, "#broker-approve");
    await until(() => root.querySelector("#broker-status") !== null);
    expect(confirms).toBe(1);
    const sent = f.approvals[0]!;
    expect(await verifyBrokerSignature(k.publicJwk, sent.message, sent.signature)).toBe(true);
    expect(brokerPlanMismatch(sent.message, { approval_id: APPROVAL.approval_id, link_id: LINK, params: APPROVAL.params })).toBeNull();
    expect(sent.message.plan.starts_at).toBe(new Date(NOW).toISOString());
    expect(root.querySelector("#broker-status")!.getAttribute("data-status")).toBe("active");
    expect((root.querySelector("#broker-approve") as HTMLButtonElement).disabled).toBe(true);
    expect((root.querySelector("#broker-reject") as HTMLButtonElement).disabled).toBe(true);
  });

  it("an exchange whose withdrawal block isn't verified: approve stays off until the user ticks the acknowledgement", async () => {
    const k = await newBrokerApprovalKey();
    const unknown: BrokerPlanApproval = { ...APPROVAL, link_exchanges: [APPROVAL.link_exchanges![0]!, { ...APPROVAL.link_exchanges![1]!, withdraw_blocked: "unknown" }] };
    const f = fakeApi({ pending: [unknown] });
    let confirms = 0;
    const root = document.createElement("div");
    await renderBrokerPlan(root, () => {}, RECORD, f.api, APPROVAL.approval_id, { now: () => NOW, keys: memKeys(k).io, confirm: async () => void confirms++ });
    expect(root.querySelector("#broker-f-withdraw")!.textContent).toBe("Bybit: 확인됨 · MEXC: 확인 안 됨");
    expect(root.querySelector("#broker-withdraw-unknown")!.textContent).toMatch(/MEXC: broker-api가 이 키에 출금 권한이 없다는 것을 확인하지 못했습니다/);
    const approve = root.querySelector("#broker-approve") as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    approve.click();
    await tick();
    expect([confirms, f.approvals.length]).toEqual([0, 0]);
    const ack = root.querySelector("#broker-withdraw-ack") as HTMLInputElement;
    const tickAck = (on: boolean) => {
      ack.checked = on;
      ack.dispatchEvent(new Event("change"));
    };
    tickAck(true);
    expect(approve.disabled).toBe(false);
    tickAck(false);
    expect(approve.disabled).toBe(true);
    tickAck(true);
    approve.click();
    await until(() => root.querySelector("#broker-status") !== null);
    expect([confirms, f.approvals.length]).toEqual([1, 1]);
    expect(ack.disabled).toBe(true);
    // 링크 사본이 없는 요청(이전 서버)은 모든 거래소가 확인 안 됨
    const { link_exchanges: _drop, ...old } = APPROVAL;
    expect(reviewBrokerPlan(old, NOW)!.withdrawUnknown).toEqual(["bybit", "mexc"]);
  });

  it("close now and stop: biometric → aid-broker-stop for that plan and link → server; only while the plan is running", async () => {
    const k = await newBrokerApprovalKey();
    const f = fakeApi({ pending: [] });
    let confirms = 0;
    const root = document.createElement("div");
    await renderBrokerPlan(root, () => {}, RECORD, f.api, APPROVAL.approval_id, { now: () => NOW, keys: memKeys(k).io, confirm: async () => void confirms++ });
    await until(() => root.querySelector("#broker-close") !== null);
    expect(root.querySelector("#broker-close-box")!.textContent).toMatch(/손실이 확정될 수 있습니다/);
    click(root, "#broker-close");
    await until(() => f.stops.length === 1);
    expect(confirms).toBe(1);
    const sent = f.stops[0]!;
    expect(sent.id).toBe(APPROVAL.approval_id);
    expect(sent.body.message).toMatchObject({ type: "aid-broker-stop", link_id: LINK, plan_id: "41", close_runs: true, issued_at: "2026-12-14T09:10:00.000Z" });
    expect(await verifyBrokerSignature(k.publicJwk, sent.body.message, sent.body.signature)).toBe(true);
    await until(() => root.querySelector("#broker-status")!.getAttribute("data-status") === "finished");
    expect(root.querySelector("#broker-close")).toBeNull();

    // 이 기기에 키가 없으면 생체 인증도 서명도 없다
    const nokey = fakeApi({ pending: [] });
    const b = document.createElement("div");
    let c2 = 0;
    await renderBrokerPlan(b, () => {}, RECORD, nokey.api, APPROVAL.approval_id, { now: () => NOW, keys: memKeys().io, confirm: async () => void c2++ });
    await until(() => b.querySelector("#broker-close") !== null);
    click(b, "#broker-close");
    await until(() => /승인 키가 없습니다/.test(b.querySelector("#broker-out")!.textContent!));
    expect([c2, nokey.stops.length]).toEqual([0, 0]);

    // 끝난 계획에는 버튼이 없다
    const done = document.createElement("div");
    await renderBrokerPlan(done, () => {}, RECORD, fakeApi({ pending: [], status: { plan_id: "plan_vaultview000000001", approval_id: APPROVAL.approval_id, status: "finished", external_id: "41", link_id: LINK, detail: null, broker: null } }).api, APPROVAL.approval_id, { now: () => NOW, keys: memKeys(k).io, confirm: async () => {} });
    await until(() => done.querySelector("#broker-status") !== null);
    expect(done.querySelector("#broker-close")).toBeNull();
  });

  it("no key on this device, expired request, decline and a request that is no longer waiting", async () => {
    const nokey = fakeApi();
    let confirms = 0;
    const a = document.createElement("div");
    await renderBrokerPlan(a, () => {}, RECORD, nokey.api, APPROVAL.approval_id, { now: () => NOW, keys: memKeys().io, confirm: async () => void confirms++ });
    click(a, "#broker-approve");
    await until(() => /승인 키가 없습니다/.test(a.querySelector("#broker-out")!.textContent!));
    expect([confirms, nokey.approvals.length]).toEqual([0, 0]);

    const late = document.createElement("div");
    await renderBrokerPlan(late, () => {}, RECORD, fakeApi().api, APPROVAL.approval_id, { now: () => Date.parse(APPROVAL.expires_at) + 1, keys: memKeys(await newBrokerApprovalKey()).io, confirm: async () => {} });
    expect((late.querySelector("#broker-approve") as HTMLButtonElement).disabled).toBe(true);
    expect(late.querySelector("#broker-why")!.textContent).toMatch(/기한/);

    const d = fakeApi();
    const b = document.createElement("div");
    await renderBrokerPlan(b, () => {}, RECORD, d.api, APPROVAL.approval_id, { now: () => NOW, keys: memKeys().io, confirm: async () => {} });
    click(b, "#broker-reject");
    await until(() => b.querySelector("#broker-status") !== null);
    expect(d.rejects).toEqual([APPROVAL.approval_id]);
    expect(b.querySelector("#broker-status")!.getAttribute("data-status")).toBe("declined");

    const gone = document.createElement("div");
    await renderBrokerPlan(gone, () => {}, RECORD, fakeApi({ pending: [] }).api, APPROVAL.approval_id, { now: () => NOW, keys: memKeys().io, confirm: async () => {} });
    await tick();
    expect(gone.querySelector("#broker-not-pending")).not.toBeNull();
    expect(gone.querySelector("#broker-status")!.getAttribute("data-status")).toBe("active");
  });
});

describe("inbox (#/pending)", () => {
  it("broker approvals join the inbox with their own route; off servers add nothing and do not count as a failure", async () => {
    const empty = async () => [];
    const on = await collectPending({ approvals: empty, limits: empty, phoenix: empty, broker: brokerPendingSource(fakeApi().api) });
    expect(on.items.map((x) => [x.kind, x.route, x.label])).toEqual([["broker", `#/broker/plan/${APPROVAL.approval_id}`, "키 맡기기 계획 · 400 USDT · 10시간"]]);
    const off = await collectPending({ approvals: empty, limits: empty, phoenix: empty, broker: brokerPendingSource(fakeApi({ info: null }).api) });
    expect([off.items.length, off.failedSources]).toEqual([0, []]);
    const bad = await collectPending({ approvals: empty, limits: empty, phoenix: empty, broker: brokerPendingSource(fakeApi({ pending: [{ ...APPROVAL, approval_id: "bap_x" as never }] }).api) });
    expect(bad.items).toEqual([]);
  });
});
