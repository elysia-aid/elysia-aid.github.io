import { describe, expect, it } from "vitest";
import { base58Decode, base58Encode, importPacificaSecret, parsePacificaMessage, verifyPacificaSignature, type PacificaAgentManageKind, type PacificaAgentProbeStep, type PacificaSignedRequest } from "@elysia-aid/shared";
import { discoverWalletStandard, signMainWalletMessage, type MainWallet } from "../src/solana/wallet-standard.js";
import { ed25519Supported, newPacificaAgentKey } from "../src/pacifica/agent-key.js";
import { describeAgentManage, prepareAgentManage, runAgentProbe, signAgentManage, type PacificaTransport } from "../src/pacifica/agent-flow.js";
import { deletePacificaAgentKey, loadPacificaAgentKey, savePacificaAgentKey } from "../src/store.js";
import type { VaultRecord } from "../src/envelope.js";

/**
 * 이슈 #84: 금고의 Wallet Standard 지갑 연결, agent 키 생성·보관, 탐침 서명과 판정(가상 Pacifica).
 * 메인 지갑은 RFC 8032 7.1 공개 시험 벡터 키로 흉내 낸다(비밀값 아님). agent 키는 금고 코드가 이 테스트 브라우저 안에서 만들고 버린다.
 */
const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
const MAIN_SECRET = "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb";
const db = () => `aid-vault-pacifica-test-${Math.random()}`;

/** Wallet Standard 지갑 흉내. tamper: 서명 응답을 바꾸는 지갑 */
async function fakeWallet(opts: { name?: string; tamper?: "message" | "signature" | "address" } = {}) {
  const s = await importPacificaSecret(hex(MAIN_SECRET));
  const publicKey = base58Decode(s.publicKey);
  const account = { address: opts.tamper === "address" ? base58Encode(new Uint8Array(32).fill(3)) : s.publicKey, publicKey, chains: ["solana:devnet"], features: ["solana:signMessage"] };
  const signed: Uint8Array[] = [];
  const wallet = {
    version: "1.0.0",
    name: opts.name ?? "테스트 지갑",
    icon: "data:image/svg+xml;base64,AAAA",
    chains: ["solana:devnet"],
    accounts: [],
    features: {
      "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
      "solana:signMessage": {
        version: "1.0.0",
        signMessage: async ({ message }: { message: Uint8Array }) => {
          signed.push(message);
          const m = opts.tamper === "message" ? new TextEncoder().encode("prefix:" + new TextDecoder().decode(message)) : message;
          const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, s.privateKey, new Uint8Array(m)));
          if (opts.tamper === "signature") sig[0]! ^= 1;
          return [{ signedMessage: m, signature: sig }];
        },
      },
    },
  };
  return { wallet, address: s.publicKey, signed };
}

/** 지갑 확장이 하는 대로 register-wallet 이벤트를 쏜다 */
function announce(win: Window, wallet: unknown) {
  win.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: ({ register }: { register: (w: unknown) => void }) => register(wallet) }));
}

describe("Wallet Standard main wallet (#84)", () => {
  it("finds wallets announced before and after app-ready, ignores wallets without message signing, and connects", async () => {
    const early = await fakeWallet({ name: "먼저 뜬 지갑" });
    // 앱보다 먼저 뜬 지갑: app-ready를 듣고 등록한다
    const onReady = (e: Event) => (e as CustomEvent<{ register: (w: unknown) => void }>).detail.register(early.wallet);
    window.addEventListener("wallet-standard:app-ready", onReady);
    const seen: string[][] = [];
    const d = discoverWalletStandard(window, (cs) => seen.push(cs.map((c) => c.name)));
    window.removeEventListener("wallet-standard:app-ready", onReady);
    expect(d.connectors().map((c) => c.name)).toEqual(["먼저 뜬 지갑"]);

    announce(window, { name: "서명 못 하는 지갑", features: { "standard:connect": { connect: async () => ({ accounts: [] }) } } });
    const late = await fakeWallet({ name: "늦게 뜬\u0000 지갑" });
    announce(window, late.wallet);
    announce(window, late.wallet); // 같은 지갑은 한 번만
    expect(d.connectors().map((c) => c.name)).toEqual(["먼저 뜬 지갑", "늦게 뜬 지갑"]);
    expect(seen.length).toBe(2);

    const w = await d.connectors()[1]!.connect();
    expect(w.address).toBe(late.address);
    d.stop();
    announce(window, (await fakeWallet({ name: "멈춘 뒤" })).wallet);
    expect(d.connectors().length).toBe(2);
  });

  it("refuses an account whose address is not its public key", async () => {
    const f = await fakeWallet({ tamper: "address" });
    const d = discoverWalletStandard(window, () => {});
    announce(window, f.wallet);
    await expect(d.connectors()[0]!.connect()).rejects.toThrow(/솔라나 계정/);
    d.stop();
  });

  it("main wallet signature is re-verified by the vault: changed message or bad signature is refused", async () => {
    const msg = '{"data":{"x":"1"},"expiry_window":5000,"timestamp":1,"type":"t"}';
    for (const [tamper, err] of [["message", /다른 메시지/], ["signature", /검증되지 않습니다/]] as const) {
      const f = await fakeWallet({ tamper });
      const d = discoverWalletStandard(window, () => {});
      announce(window, f.wallet);
      const w = await d.connectors()[0]!.connect();
      await expect(signMainWalletMessage(w, msg)).rejects.toThrow(err);
      d.stop();
    }
    const ok = await fakeWallet();
    const d = discoverWalletStandard(window, () => {});
    announce(window, ok.wallet);
    const w: MainWallet = await d.connectors()[0]!.connect();
    const sig = await signMainWalletMessage(w, msg);
    expect(new TextDecoder().decode(ok.signed[0])).toBe(msg);
    expect(await verifyPacificaSignature(ok.address, msg, sig)).toBe(true);
    d.stop();
  });
});

describe("Pacifica agent key (#84)", () => {
  it("is created non-extractable in this browser, stored, reloaded and deleted; only the public key leaves", async () => {
    expect(await ed25519Supported()).toBe(true);
    const main = (await fakeWallet()).address;
    const k = await newPacificaAgentKey(main, new Date("2026-12-06T00:00:00Z"));
    expect(k.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("pkcs8", k.privateKey)).rejects.toThrow();
    expect(base58Decode(k.publicKey).length).toBe(32);
    expect(k.publicKey).not.toBe(main);
    expect(k).toMatchObject({ account: main, network: "testnet" });
    const name = db();
    await savePacificaAgentKey(k, name);
    const loaded = (await loadPacificaAgentKey(name))!;
    expect(loaded.publicKey).toBe(k.publicKey);
    expect(loaded.privateKey.extractable).toBe(false);
    await deletePacificaAgentKey(name);
    expect(await loadPacificaAgentKey(name)).toBeNull();
  });

  it("refuses to store an extractable key or a non-testnet key, and refuses a bad main address", async () => {
    const main = (await fakeWallet()).address;
    const k = await newPacificaAgentKey(main);
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign"])) as CryptoKeyPair;
    await expect(savePacificaAgentKey({ ...k, privateKey: kp.privateKey }, db())).rejects.toThrow(/추출 불가/);
    await expect(savePacificaAgentKey({ ...k, network: "mainnet" as "testnet" }, db())).rejects.toThrow(/테스트넷/);
    await expect(newPacificaAgentKey("not base58 0OIl")).rejects.toThrow(/주소/);
  });

  it("refuses to create a key when WebCrypto Ed25519 is not available", async () => {
    const noEd = { generateKey: async () => { throw new DOMException("not supported", "NotSupportedError"); } } as unknown as SubtleCrypto;
    expect(await ed25519Supported(noEd)).toBe(false);
    await expect(newPacificaAgentKey((await fakeWallet()).address, new Date(), noEd)).rejects.toThrow(/Ed25519/);
  });
});

/**
 * 가상 Pacifica(상태 있음): 등록·해지는 메인 계정 공개키로, 그 밖의 요청은 등록된 agent 공개키로 서명을 검증한다.
 * 등록 안 된 agent·서명 무효는 signer_invalid. agentCanMoveFunds: agent 키가 출금·이동을 할 수 있는지.
 * 문서 응답 모양을 흉내 낸 가정이다(실제 테스트넷 응답은 실측 전).
 */
function fakePacifica(o: { account: string; agentCanMoveFunds: boolean; registered?: string[] }) {
  const agents = new Set(o.registered ?? []);
  const seen: PacificaSignedRequest[] = [];
  const handle = async (r: PacificaSignedRequest): Promise<{ status: number; body: unknown }> => {
    seen.push(r);
    const body = r.body as Record<string, unknown>;
    const { data } = parsePacificaMessage(r.message);
    // 본문은 서명한 메시지를 평평하게 펼친 것이어야 한다
    for (const [k, v] of Object.entries(data)) expect(body[k]).toEqual(v);
    const refused = { status: 400, body: { success: false, error_id: "signer_invalid" } };
    if (body.account !== o.account) return refused;
    if (r.type === "bind_agent_wallet" || r.type === "revoke_agent_wallet") {
      if (!(await verifyPacificaSignature(o.account, r.message, String(body.signature)))) return refused;
      if (r.type === "bind_agent_wallet") agents.add(String(data.agent_wallet));
      else agents.delete(String(data.agent_wallet));
      return { status: 200, body: { success: true, data: null, error: null } };
    }
    const agent = String(body.agent_wallet);
    if (!agents.has(agent) || !(await verifyPacificaSignature(agent, r.message, String(body.signature)))) return refused;
    if (r.type === "cancel_order") return { status: 422, body: { success: false, error: "Order not found", code: 6 } };
    if (o.agentCanMoveFunds) return { status: 200, body: { success: true, data: null, error: null } };
    return { status: 403, body: { success: false, error: "agent not permitted", code: 99 } };
  };
  const transport = <S extends string>(): PacificaTransport<S> => async (reqs) => {
    const out: { step: S; status: number | null; body: unknown }[] = [];
    for (const r of reqs) out.push({ step: r.step, ...(await handle(r)) });
    return out;
  };
  return { agents, seen, probe: transport<PacificaAgentProbeStep>(), manage: transport<PacificaAgentManageKind>() };
}

describe("screen #/pacifica-agent (#84)", () => {
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
    expect(cond()).toBe(true);
  };
  const button = (root: HTMLElement, text: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === text)!;

  it("connect wallet → create agent key → probe shows 막음 with reasons; wallet name is text only", async () => {
    const { renderPacificaAgent } = await import("../src/ui/pacifica-agent.js");
    await deletePacificaAgentKey();
    const root = document.createElement("div");
    document.body.append(root);
    const f = await fakeWallet({ name: "<img src=x onerror=alert(1)>지갑" });
    let auths = 0;
    let allow = false;
    const authorize = async () => {
      auths++;
      if (!allow) throw new Error("인증이 취소되었습니다.");
    };
    await renderPacificaAgent(root, () => {}, {} as VaultRecord, { authorize });
    announce(window, f.wallet);
    await until(() => !!button(root, "<img src=x onerror=alert(1)>지갑 연결"));
    expect(root.querySelector("img")).toBeNull();
    button(root, "<img src=x onerror=alert(1)>지갑 연결").click();
    await until(() => root.textContent!.includes("연결됨"));
    // 생체 인증이 취소되면 키를 만들지 않는다
    button(root, "agent 키 만들기").click();
    await until(() => root.textContent!.includes("인증이 취소되었습니다"));
    expect(await loadPacificaAgentKey()).toBeNull();
    allow = true;
    button(root, "agent 키 만들기").click();
    await until(() => root.textContent!.includes("agent 키를 만들었습니다"));
    const stored = (await loadPacificaAgentKey())!;
    expect(stored.account).toBe(f.address);
    expect(root.textContent).toContain(stored.publicKey);
    // 등록 요청: 해석을 먼저 보여 주고, 확인하면 메인 지갑이 서명한다(전달 경로는 없음)
    button(root, "등록 요청 만들기").click();
    await until(() => root.textContent!.includes("agent 키 등록: 지갑에"));
    expect(root.textContent).toContain("bind_agent_wallet");
    // 테스트넷 전용 새 지갑 안내(네트워크 구분 값 없음, 유효 시간 동안 재사용 가능)를 유지한다
    expect(root.textContent).toContain("테스트넷 전용 새 지갑만");
    expect(root.textContent).toContain("네트워크 구분 값이 없어");
    expect(root.textContent).toContain("다시 쓰일 수 있습니다");
    expect(f.signed.length).toBe(0);
    button(root, "지갑으로 서명").click();
    await until(() => root.textContent!.includes("메인 지갑 서명을 받았습니다"));
    expect(root.textContent).toContain("보내지 않았습니다");
    expect(new TextDecoder().decode(f.signed[0])).toContain(`"agent_wallet":"${stored.publicKey}"`);
    button(root, "돌아가기").click();
    expect(button(root, "해지 요청 만들기")).toBeTruthy();
    // 탐침 서명도 인증 뒤에만
    allow = false;
    button(root, "탐침 만들고 판정").click();
    await until(() => root.textContent!.includes("인증이 취소되었습니다") && !root.textContent!.includes("agent 키를 만들었습니다"));
    expect(root.textContent).not.toContain("판정:");
    allow = true;
    button(root, "탐침 만들고 판정").click();
    await until(() => root.textContent!.includes("판정: 막음"));
    expect(root.textContent).toContain("보내는 경로가 아직 없습니다");
    expect(root.textContent).not.toContain("열 수 있음");
    // 지우기: 확인 화면에 해지할 공개키를 보여 주고, 인증 뒤에 지운다
    button(root, "이 기기에서 키 지우기").click();
    expect(root.textContent).toContain("메인 지갑으로 해지");
    button(root, "정말 지우기").click();
    await until(() => root.textContent!.includes("agent 키를 지웠습니다"));
    expect(await loadPacificaAgentKey()).toBeNull();
    expect(auths).toBe(6);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    root.remove();
  });

  it("is not available unless the build turned it on (production builds leave it off)", async () => {
    const { pacificaAgentAvailable } = await import("../src/pacifica/agent-flow.js");
    expect(pacificaAgentAvailable(false)).toBe(false);
    expect(pacificaAgentAvailable(true)).toBe(true); // 데모(서버 없음) 테스트 빌드
    // 서버 모드: 모의 거래소일 때만. 실제 거래소이거나 서버 정보를 못 받으면(isMockExchange false) 닫는다
    expect(pacificaAgentAvailable(true, true, true)).toBe(true);
    expect(pacificaAgentAvailable(true, true, false)).toBe(false);
    expect(pacificaAgentAvailable(false, true, true)).toBe(false);
    expect(pacificaAgentAvailable(false, false, false)).toBe(false);
  });
});

describe("agent key probe (#84): vault signs, verdict is always blocked for now", () => {
  it("signed probe requests verify on the fake exchange; every case ends blocked with reasons", async () => {
    const main = (await fakeWallet()).address;
    const k = await newPacificaAgentKey(main);
    for (const o of [
      { registered: true, agentCanMoveFunds: false },
      { registered: true, agentCanMoveFunds: true },
      { registered: false, agentCanMoveFunds: false },
    ]) {
      const ex = fakePacifica({ account: main, agentCanMoveFunds: o.agentCanMoveFunds, registered: o.registered ? [k.publicKey] : [] });
      const run = await runAgentProbe(k, ex.probe);
      expect(ex.seen.length).toBe(4);
      expect(run.verdict.verdict).toBe("blocked");
      expect(run.verdict.reasons.length).toBeGreaterThan(0);
      if (!o.registered) expect(run.verdict.reasons[0]).toMatch(/인증 오류/);
      // 등록 확인 코드 표가 비어 있어(실측 전) 등록된 키도 등록 확인 단계에서 막는다
      if (o.registered) expect(run.verdict.reasons[0]).toMatch(/등록됐는지 확인하지 못했습니다/);
      expect(run.verdict.reasons.join("\n")).toMatch(/코드 표가 비어/);
      for (const r of run.requests) expect(JSON.stringify(r)).not.toMatch(/privateKey|pkcs8/);
    }
  });

  it("bind → probe → revoke on the fake exchange: main wallet signs bind/revoke, agent signs probes", async () => {
    const f = await fakeWallet();
    const d = discoverWalletStandard(window, () => {});
    announce(window, f.wallet);
    const wallet = await d.connectors()[0]!.connect();
    d.stop();
    const k = await newPacificaAgentKey(wallet.address);
    const ex = fakePacifica({ account: wallet.address, agentCanMoveFunds: false });

    // 등록 전 탐침: 인증 오류(거짓 통과 없음)
    expect((await runAgentProbe(k, ex.probe)).verdict.steps.agent_bound!.outcome).toBe("auth_refused");

    const bindMsg = prepareAgentManage("bind", k, wallet);
    expect(describeAgentManage(bindMsg).lines).toContainEqual(["agent 공개키", k.publicKey]);
    // 관리 서명은 30초(지갑 확인 시간 포함), 탐침은 5초
    expect(bindMsg.header.expiryWindowMs).toBe(30_000);
    expect(describeAgentManage(bindMsg).lines).toContainEqual(["서명 유효 시간", "30초"]);
    expect((await runAgentProbe(k, null)).requests.every((r) => (r.body as Record<string, unknown>).expiry_window === 5000)).toBe(true);
    const bind = await signAgentManage(bindMsg, wallet, ex.manage);
    expect(bind.delivery).toBe("accepted");
    expect(bind.request.body).toMatchObject({ account: wallet.address, agent_wallet: k.publicKey });
    expect(ex.agents.has(k.publicKey)).toBe(true);
    expect(f.signed.map((b) => new TextDecoder().decode(b))).toEqual([bindMsg.message]);

    // 등록 뒤 탐침: 등록 확인은 ORDER_NOT_FOUND(6), 출금·이동은 권한 거부(99). 표가 비어 있어 판정은 여전히 막음
    const after = await runAgentProbe(k, ex.probe);
    expect(after.verdict.steps.agent_bound).toMatchObject({ outcome: "other_refused", code: 6 });
    expect(after.verdict.steps.withdraw).toMatchObject({ outcome: "other_refused", code: 99 });
    expect(after.verdict.verdict).toBe("blocked");

    // 해지 뒤 탐침: 다시 인증 오류
    const revoke = await signAgentManage(prepareAgentManage("revoke", k, wallet), wallet, ex.manage);
    expect(revoke.delivery).toBe("accepted");
    expect(ex.agents.has(k.publicKey)).toBe(false);
    expect((await runAgentProbe(k, ex.probe)).verdict.steps.agent_bound!.outcome).toBe("auth_refused");

    // 전달 수단이 없으면 서명만 받고 보내지 않는다
    expect((await signAgentManage(prepareAgentManage("bind", k, wallet), wallet, null)).delivery).toBe("not_sent");
    expect(ex.agents.has(k.publicKey)).toBe(false);
  });

  it("bind/revoke refuse another wallet's account and a wallet that signs something else", async () => {
    const f = await fakeWallet();
    const k = await newPacificaAgentKey(base58Encode(new Uint8Array(32).fill(5)));
    const d = discoverWalletStandard(window, () => {});
    announce(window, f.wallet);
    const wallet = await d.connectors()[0]!.connect();
    d.stop();
    expect(() => prepareAgentManage("bind", k, wallet)).toThrow(/계정과 다릅니다/);

    const bad = await fakeWallet({ tamper: "signature" });
    const d2 = discoverWalletStandard(window, () => {});
    announce(window, bad.wallet);
    const badWallet = await d2.connectors()[0]!.connect();
    d2.stop();
    const k2 = await newPacificaAgentKey(badWallet.address);
    const ex = fakePacifica({ account: badWallet.address, agentCanMoveFunds: false });
    await expect(signAgentManage(prepareAgentManage("bind", k2, badWallet), badWallet, ex.manage)).rejects.toThrow(/검증되지 않습니다/);
    expect(ex.seen.length).toBe(0);
  });

  it("without a transport (current vault screen) the requests are still signed, and the verdict is blocked", async () => {
    const k = await newPacificaAgentKey((await fakeWallet()).address);
    const run = await runAgentProbe(k, null);
    expect(run.requests.length).toBe(4);
    expect(run.verdict.verdict).toBe("blocked");
    expect(run.verdict.reasons[0]).toMatch(/보내는 경로가 아직 없습니다/);
    const failing = await runAgentProbe(k, async () => { throw new Error("network"); });
    expect(failing.verdict.verdict).toBe("blocked");
    expect(failing.verdict.reasons[0]).toMatch(/전달에 실패/);
  });
});
