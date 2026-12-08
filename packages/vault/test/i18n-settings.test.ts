import { afterEach, describe, expect, it, vi } from "vitest";
import { useLangForTest } from "../src/i18n/index.js";
import type { VaultApi } from "../src/api.js";
import { newPrfSalt, sealVault, type VaultRecord } from "../src/envelope.js";
import { recommendedPolicy } from "../src/ui/policy-form.js";
import { b64u } from "../src/b64.js";

/**
 * #134: 설정 묶음(설정, 금고 수정, 연결 동의, 조회 키) 화면을 영어로 그려 본다.
 * 서버 호출(account.js의 동의 함수)만 대역으로 바꾼다. 서버가 준 값은 영어 더미로 넣어 한글이 섞이지 않는지 본다.
 */
const OPTS = { flow_id: "f".repeat(43), options: { challenge: "c".repeat(43) }, client: { name: "Test AI", redirect_host: "claude.ai" } };
const VERIFIED = {
  confirm_id: "k".repeat(43),
  client: OPTS.client,
  account: { name: "Tester", code: "PDAS", vault_device: { name: "Android", created_at: "2026-12-06T00:00:00Z" } },
};
vi.mock("../src/account.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/account.js")>()),
  consentOptions: async () => OPTS,
  consentLogin: async () => VERIFIED,
  consentDecide: async () => "https://claude.ai/api/mcp/auth_callback?code=x&state=s",
}));

const { renderSettings } = await import("../src/ui/settings.js");
const { renderConsent } = await import("../src/ui/consent.js");
const { renderVaultEdit, exchangeKeyCard } = await import("../src/ui/vault-edit.js");
const { READ_KEY_REASON } = await import("../src/ui/readkey.js");

const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/;
const demoApi = { mode: "demo" } as unknown as VaultApi;
const serverApi = { mode: "server", onboardingStatus: async () => null } as unknown as VaultApi;
const tick = () => new Promise((r) => setTimeout(r, 0));
const until = async (cond: () => boolean) => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
};

async function keylessRecord(): Promise<VaultRecord> {
  const meta = { created_at: "2026-12-08T00:00:00Z", origin: "https://vault.test", standalone: false, prf_via: "create" as const, access_key_hint: "", exchange: "none" as const };
  return sealVault({ address_book: [], policy: recommendedPolicy() }, new Uint8Array(32).fill(3), { user_id: "usr_i18n", credential_id: b64u(new Uint8Array([1])), prf_salt: newPrfSalt(), meta });
}

/** 이 묶음이 그린 글자만 본다: 다른 화면 묶음의 바닥글(마지막 자식)과 진단 값(dd, 기기·다른 모듈이 준 값)은 뺀다 */
function ownText(root: HTMLElement): string {
  const c = root.cloneNode(true) as HTMLElement;
  c.lastElementChild?.remove();
  for (const el of c.querySelectorAll("dd")) el.remove();
  return c.textContent ?? "";
}

afterEach(() => {
  localStorage.removeItem("aid.lang");
  useLangForTest("ko");
});

describe("settings group in English (#134)", () => {
  it("settings: language card and English headings; choosing 한국어 saves the choice and redraws in Korean", async () => {
    useLangForTest("en");
    const root = document.createElement("div");
    const go = (r: string) => {
      if (r === "#/settings") void renderSettings(root, null, demoApi, go);
    };
    await renderSettings(root, null, demoApi, go);
    const lang = root.querySelector("#language")!;
    expect(lang).toBeTruthy();
    // 머리글 바로 다음이 언어 카드
    expect(root.querySelector("header")?.nextElementSibling).toBe(lang);
    expect(lang.querySelector("h2")?.textContent).toBe("Language");
    expect(lang.textContent).toContain("English");
    expect(lang.textContent).toContain("한국어");
    expect(root.querySelector<HTMLInputElement>("#lang-en")!.checked).toBe(true);
    expect(root.querySelector("h1")?.textContent).toBe("Settings");
    const headings = [...root.querySelectorAll("h2")].map((e) => e.textContent);
    expect(headings).toEqual(expect.arrayContaining(["Notifications", "Troubleshooting"]));
    expect(root.textContent).toContain("Turn on notifications");
    expect(root.textContent).toContain("Show diagnostics");
    // "한국어"(언어 이름)만 한글로 허용
    expect(ownText(root).replaceAll("한국어", "")).not.toMatch(HANGUL);

    const ko = root.querySelector<HTMLInputElement>("#lang-ko")!;
    ko.checked = true;
    ko.dispatchEvent(new Event("change"));
    expect(localStorage.getItem("aid.lang")).toBe("ko");
    await until(() => root.querySelector("h1")?.textContent === "설정");
    expect(root.querySelector("#language h2")?.textContent).toBe("언어");
    expect(root.textContent).toContain("알림 켜기");
    expect(root.querySelector<HTMLInputElement>("#lang-ko")!.checked).toBe(true);
  });

  it("consent screen: English wording, server data shown as given, no Korean", async () => {
    useLangForTest("en");
    const root = document.createElement("div");
    await renderConsent(root, "r".repeat(43), () => undefined);
    expect(root.querySelector("h1")?.textContent).toBe("Connect AI");
    expect(root.querySelector("#consent-login")?.textContent).toBe("Sign in with passkey");
    expect(root.textContent).toContain("Test AI wants to connect to your elysia AID account.");
    expect(root.textContent).not.toMatch(HANGUL);
    root.querySelector<HTMLButtonElement>("#consent-login")!.click();
    await tick();
    expect(root.querySelector("#consent-allow")?.textContent).toBe("Allow");
    expect(root.querySelector("#consent-deny")?.textContent).toBe("Deny");
    expect(root.textContent).toContain("Phone vault: Android (added 2026-12-06)");
    expect(root.querySelector("#consent-own")?.textContent).toContain("Only allow this if you just started the connection");
    expect(root.textContent).toContain("create approval requests");
    expect(root.textContent).toContain("It can't: withdraw or trade without approval in your phone vault, or read your exchange keys");
    expect(root.textContent).not.toMatch(HANGUL);
  });

  it("vault edit: header, no-exchange card and key card in English", async () => {
    useLangForTest("en");
    const root = document.createElement("div");
    renderVaultEdit(root, await keylessRecord(), serverApi, () => {});
    expect(root.querySelector("h1")?.textContent).toBe("Edit vault");
    expect(root.querySelector("header button")?.textContent).toBe("Settings");
    const noEx = root.querySelector("#no-exchange")!;
    expect(noEx.querySelector("h2")?.textContent).toBe("Withdrawal address book and exchange keys");
    expect(noEx.textContent).not.toMatch(HANGUL);
    expect(root.textContent).toContain("No exchange key");
    expect(root.textContent).toContain("Limits and allowed symbols");

    const demoRoot = document.createElement("div");
    renderVaultEdit(demoRoot, await keylessRecord(), demoApi, () => {});
    expect(demoRoot.querySelector("#address-book h2")?.textContent).toBe("Withdrawal address book");
    expect(demoRoot.querySelector("#address-open")?.textContent).toBe("Load address book (biometrics)");

    const record = await keylessRecord();
    const card = exchangeKeyCard(() => record, () => undefined);
    document.body.append(card);
    try {
      expect(card.querySelector("h2")?.textContent).toBe("Exchange key (MEXC)");
      card.querySelector<HTMLButtonElement>("#exchange-key-add")!.click();
      expect(card.textContent).toContain("Enter both values.");
    } finally {
      card.remove();
    }
  });

  it("read key rejection reasons follow the current language", () => {
    useLangForTest("en");
    expect(READ_KEY_REASON.has_withdraw_permission).toContain("withdrawal permission");
    expect(READ_KEY_REASON.has_withdraw_permission).not.toMatch(HANGUL);
    useLangForTest("ko");
    expect(READ_KEY_REASON.has_withdraw_permission).toContain("출금 권한");
  });
});
