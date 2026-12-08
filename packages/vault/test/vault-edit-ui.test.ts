import { describe, expect, it, vi } from "vitest";
import { newPrfSalt, sealVault, type VaultRecord } from "../src/envelope.js";
import type { VaultApi } from "../src/api.js";
import { exchangeKeyCard, renderVaultEdit } from "../src/ui/vault-edit.js";
import { recommendedPolicy } from "../src/ui/policy-form.js";
import { b64u } from "../src/b64.js";

/**
 * 이슈 #128: 금고 수정 화면의 주소록·거래소 키 카드. 더미 값만 쓴다(패스키·서버 호출 없음).
 */

const prf = new Uint8Array(32).fill(3);
const meta = { created_at: "2026-12-08T00:00:00Z", origin: "https://vault.test", standalone: false, prf_via: "create" as const, access_key_hint: "", exchange: "none" as const };

async function keylessRecord(): Promise<VaultRecord> {
  return sealVault({ address_book: [], policy: recommendedPolicy() }, prf, { user_id: "usr_ui", credential_id: b64u(new Uint8Array([1])), prf_salt: newPrfSalt(), meta });
}

const serverApi = { mode: "server", onboardingStatus: async () => null } as unknown as VaultApi;
const demoApi = { mode: "demo" } as unknown as VaultApi;

describe("vault edit screen (#128)", () => {
  it("on a server without an exchange, no address book or exchange key card is offered", async () => {
    const root = document.createElement("div");
    renderVaultEdit(root, await keylessRecord(), serverApi, () => {});
    expect(root.querySelector("#no-exchange")).not.toBeNull();
    expect(root.querySelector("#address-book")).toBeNull();
    expect(root.querySelector("#exchange-key")).toBeNull();
    expect(root.textContent).toContain("거래소 키 없음");
  });

  it("where an exchange is available (demo), a keyless vault gets the address book and first-key cards", async () => {
    const root = document.createElement("div");
    renderVaultEdit(root, await keylessRecord(), demoApi, () => {});
    expect(root.querySelector("#address-book")).not.toBeNull();
    expect(root.querySelector("#exchange-key")).not.toBeNull();
    expect(root.querySelector("#no-exchange")).toBeNull();
  });

  it("the first-key card clears the secret field and saves nothing when a value or the limits are missing", async () => {
    const record = await keylessRecord();
    let added = 0;
    const card = exchangeKeyCard(() => record, () => added++);
    document.body.append(card);
    try {
      const ak = card.querySelector<HTMLInputElement>("#exchange-key-access")!;
      const sk = card.querySelector<HTMLInputElement>("#exchange-key-secret")!;
      const btn = card.querySelector<HTMLButtonElement>("#exchange-key-add")!;
      // 한도 칸은 비어 있고, 허용 심볼은 ELUSDT 하나로 시작한다(추천값을 실제 키에 그대로 쓰지 않는다)
      const limitInputs = [...card.querySelectorAll<HTMLInputElement>("input[inputmode=decimal]")];
      expect(limitInputs.length).toBeGreaterThan(0);
      expect(limitInputs.every((i) => i.value === "")).toBe(true);
      ak.value = "mx0-dummy-access-key-01";
      btn.click();
      expect(card.textContent).toContain("두 값을 모두 입력하세요");
      sk.value = "dummy-secret-not-real-0001";
      const getSpy = vi.spyOn(navigator.credentials, "get");
      btn.click();
      await new Promise((r) => setTimeout(r, 0));
      // 한도 검사에서 멈춘다: 패스키(생체 인증)를 부르기 전에 막는다
      expect(card.textContent).toContain("자산 한도를 하나 이상 입력하세요");
      expect(getSpy).not.toHaveBeenCalled();
      getSpy.mockRestore();
      // 시크릿은 누르는 순간 지운다
      expect(sk.value).toBe("");
      expect(added).toBe(0);
      expect(btn.disabled).toBe(false);
    } finally {
      card.remove();
    }
  });
});
