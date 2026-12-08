import { describe, expect, it } from "vitest";
import {
  base58Encode,
  buildPhoenixFeeReturnMessage,
  parseLegacyMessage,
  parseTransaction,
  base64ToBytes,
  verifySignedTransaction,
  type PhoenixInfoResponse,
  type PhoenixSolReturnPrepareResponse,
  type PhoenixSolReturnSubmitRequest,
} from "@elysia-aid/shared";
import { useLangForTest } from "../src/i18n/index.js";
import { newPhoenixDelegateKey } from "../src/phoenix/flow.js";
import { lamportsToSol, runSolReturn, solReturnProblem } from "../src/phoenix/sol-return.js";
import type { PhoenixApi } from "../src/phoenix/api.js";
import { idbPhantomStore } from "../src/phoenix/phantom-flow.js";
import type { PhoenixKeyBinding } from "../src/phoenix/sealed-key.js";
import { b64u } from "../src/b64.js";
import type { VaultRecord } from "../src/envelope.js";
import { renderPhoenix } from "../src/ui/phoenix.js";

/**
 * 이슈 #170 낮음 6: 위임 키에 남은 수수료 SOL을 메인 지갑으로 돌려받기 — 금고 쪽.
 * 서버·체인은 가짜다(메인넷을 부르지 않는다). PRF·금고 헤더는 시험용 가짜 값이다(비밀값 아님).
 */
const NOW = Date.parse("2026-12-08T03:00:00Z");
const PRF = new Uint8Array(32).fill(7);
const BINDING: PhoenixKeyBinding = { user_id: "usr_test", credential_id: "cred_test_AAAA", prf_salt: b64u(new Uint8Array(32).fill(1)) };
const record = { ...BINDING, meta: { rp_id: "localhost" } } as unknown as VaultRecord;

async function sha(s: string) {
  return base58Encode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
}

async function fixture() {
  const authority = await sha("main-wallet");
  const key = await newPhoenixDelegateKey(authority, 0, PRF, BINDING, new Date(NOW));
  const prep: PhoenixSolReturnPrepareResponse = {
    flow_id: "psr_1",
    recent_blockhash: await sha("bh"),
    authority,
    delegate: key.publicKey,
    balance_lamports: "2000000",
    returnable_lamports: "1995000",
  };
  const submitted: PhoenixSolReturnSubmitRequest[] = [];
  const api = {
    solReturnPrepare: async () => prep,
    solReturnSubmit: async (b: PhoenixSolReturnSubmitRequest) => {
      submitted.push(b);
      return { status: "sent" as const, tx_signature: base58Encode(new Uint8Array(64).fill(9)) };
    },
  } as unknown as PhoenixApi;
  return { authority, key, prep, api, submitted };
}

describe("phoenix SOL return (#170 low 6)", () => {
  it("lamports are shown as SOL", () => {
    expect(lamportsToSol(1_995_000n)).toBe("0.001995");
    expect(lamportsToSol(2_000_000_000n)).toBe("2");
    expect(lamportsToSol(0n)).toBe("0");
  });

  it("one biometric check; the vault builds the transfer delegate key → its own main wallet record; the server's shared check accepts it", async () => {
    useLangForTest("en");
    const f = await fixture();
    let unlocks = 0;
    const r = await runSolReturn(f.prep, { api: f.api, key: f.key, binding: BINDING, unlock: async () => (unlocks++, PRF.slice()) });
    expect(r.status).toBe("sent");
    expect(unlocks).toBe(1);
    expect(f.submitted).toHaveLength(1);
    const s = f.submitted[0]!;
    expect([s.flow_id, s.lamports]).toEqual(["psr_1", "1995000"]);
    // 서버와 같은 함수로 다시 만들어 바이트·서명 비교
    const message = buildPhoenixFeeReturnMessage({ delegate: f.key.publicKey, authority: f.authority, lamports: 1_995_000n, recentBlockhash: f.prep.recent_blockhash });
    expect((await verifySignedTransaction(s.transaction, { message, signers: [f.key.publicKey] })).ok).toBe(true);
    // 명령은 System Transfer 하나, 받는 쪽은 메인 지갑
    const parsed = parseLegacyMessage(parseTransaction(base64ToBytes(s.transaction)).message);
    expect(parsed.instructions).toHaveLength(1);
    expect(parsed.accountKeys.slice(0, 2)).toEqual([f.key.publicKey, f.authority]);
  });

  it("refuses without biometric or sending: the server's main wallet or delegate key differs from this vault's record, or nothing to return", async () => {
    useLangForTest("en");
    const f = await fixture();
    let unlocks = 0;
    const deps = { api: f.api, key: f.key, binding: BINDING, unlock: async () => (unlocks++, PRF.slice()) };
    const evil = await sha("evil");
    for (const bad of [{ authority: evil }, { delegate: evil }, { returnable_lamports: "0" }]) {
      const p = { ...f.prep, ...bad };
      expect(solReturnProblem(p, f.key)).not.toBeNull();
      await expect(runSolReturn(p, deps)).rejects.toThrow();
    }
    expect(unlocks).toBe(0);
    expect(f.submitted).toHaveLength(0);
    // 생체 인증이 취소되면 보내지 않는다
    await expect(runSolReturn(f.prep, { ...deps, unlock: async () => Promise.reject(new Error("cancelled")) })).rejects.toThrow(/cancelled/);
    expect(f.submitted).toHaveLength(0);
  });

  it("screen ⑥: shows balance, amount and the main wallet from this vault's record; the button signs and sends; hidden without a server link", async () => {
    useLangForTest("en");
    const f = await fixture();
    const info = { enabled: true, mode: "test", reasons: [], link: { authority: f.authority, delegate: f.key.publicKey, trader_pda_index: 0, delegated_at: "2026-12-08T02:00:00.000Z" }, max_order_usdc: "100", max_daily_usdc: "300", used_today_usdc: "0", fee_payer_mode: "main_wallet" } as PhoenixInfoResponse;
    const api = { ...f.api, info: async () => info, pending: async () => [] } as unknown as PhoenixApi;
    const render = async (a: PhoenixApi) => {
      const root = document.createElement("div");
      await renderPhoenix(root, () => {}, record, a, {
        table: null,
        now: () => NOW,
        authorize: async () => {},
        unlock: async () => PRF.slice(),
        handoffPasskey: async () => {
          throw new Error("unused");
        },
        loadKey: async () => f.key,
        phantom: { relay: null, store: idbPhantomStore(`aid-vault-solret-test-${Math.random()}`), navigate: () => {}, base: "https://vault.example/app/" },
      });
      return root;
    };
    const root = await render(api);
    root.querySelector<HTMLButtonElement>("#phx-solret-check")!.click();
    await waitFor(() => !!root.querySelector("#phx-solret-approve"));
    expect(root.querySelector("#phx-solret-real")!.textContent).toMatch(/mainnet/i);
    expect(root.querySelector("#phx-solret-balance")!.textContent).toContain("0.002 SOL");
    expect(root.querySelector("#phx-solret-returnable")!.textContent).toContain("0.001995 SOL");
    expect(root.querySelector("#phx-solret-recipient")!.textContent).toContain(f.authority);
    root.querySelector<HTMLButtonElement>("#phx-solret-approve")!.click();
    await waitFor(() => !!root.querySelector("#phx-solret-result p"));
    expect(root.querySelector("#phx-solret-result")!.textContent).toMatch(/Sent/);
    expect(f.submitted).toHaveLength(1);
    // 서버에 위임 기록이 없으면 칸을 그리지 않는다
    const off = await render({ ...api, info: async () => ({ ...info, link: null }) } as unknown as PhoenixApi);
    expect(off.querySelector("#phx-solret")).toBeNull();
  });
});

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}
