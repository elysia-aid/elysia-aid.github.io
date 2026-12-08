import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressBookEntry, PhoenixInfoResponse } from "@elysia-aid/shared";
import { newPrfSalt, sealVault, type VaultRecord } from "../src/envelope.js";
import { loadRecord, saveNewKeylessVault } from "../src/store.js";
import { viewWithPrf } from "../src/session.js";
import { addWalletToAddressBook } from "../src/vault-edit.js";
import { recommendedPolicy } from "../src/ui/policy-form.js";
import { resumeSignup, signupHomeBody, startOnboarding, stepDefs, stepProgress, type OnboardingCtx } from "../src/ui/onboarding.js";
import { walletStepBody, walletStepBusy, walletStepView, type WalletStepDeps, type WalletViewState } from "../src/ui/signup-wallet.js";
import { serverWelcomeView } from "../src/ui/home.js";
import { claudeStepper } from "../src/ui/guide.js";
import { clearSignupStage, savedWallet, setSignupStage, signupRoute, signupStage } from "../src/signup-progress.js";
import { renderPhantomReturn } from "../src/ui/phantom-return.js";
import { idbPhantomStore } from "../src/phoenix/phantom-flow.js";
import type { PhoenixApi } from "../src/phoenix/api.js";
import type { PhantomStore } from "../src/phoenix/phantom-flow.js";
import type { StoredPhantomSession } from "../src/solana/phantom-session.js";
import type { StoredPhoenixDelegateKey } from "../src/store.js";
import type { VaultApi } from "../src/api.js";
import { useLangForTest } from "../src/i18n/index.js";
import { b64u } from "../src/b64.js";

/**
 * 이슈 #142: 가입 5단계(홈 화면 앱 → 계정 → 지갑과 거래소 → 한도 → 알림).
 * 사용자 결정(2026-12-08): 1 (가) 주소록은 자동 저장하지 않고, 주소를 전체로 보여 준 뒤 사용자가 확인하면 생체 인증 1회로 저장한다.
 * 2 주소록 저장은 위임 키 만들기 인증과 함께(거래소 0곳이면 저장용 인증 1회 따로), 위임 시작 확인 인증은 남긴다.
 * 3 계정 단계 PRF로 추천 한도 금고를 바로 만들고, "Set my own"은 생체 인증 1회로 다시 봉인한다.
 * 더미 값만 쓴다. 메인넷·Phantom·서버로는 아무것도 보내지 않는다(가짜 대역).
 */

// 서버 모드 가입 화면을 그린다(startOnboarding은 SERVER_MODE일 때 가입 흐름으로 간다)
vi.mock("../src/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api.js")>()),
  SERVER_MODE: () => true,
}));

// 재등록 시험(리뷰 2회차)용: 이 기기 전용 패스키 만들기를 가짜로 바꾼다(실제 WebAuthn을 부르지 않는다)
vi.mock("../src/passkey.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/passkey.js")>()),
  registerPasskey: async () => ({ credentialId: "AQID", prfOutput: new Uint8Array(32).fill(7).buffer, prfVia: "create" as const }),
}));

const prf = new Uint8Array(32).fill(7);
const meta = { created_at: "2026-12-08T00:00:00Z", origin: "https://vault.test", standalone: true, prf_via: "create" as const, access_key_hint: "", exchange: "none" as const };
const SOL = "7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2";
const db = () => `aid-vault-signup-${Math.random()}`;

async function setupVault(name: string, userId = `usr_signup_${Math.random().toString(36).slice(2, 8)}`): Promise<VaultRecord> {
  const r = await sealVault({ address_book: [], policy: recommendedPolicy() }, prf, { user_id: userId, credential_id: b64u(new Uint8Array([1, 2, 3])), prf_salt: newPrfSalt(), meta });
  await saveNewKeylessVault(r, name);
  return r;
}

function info(over: Partial<PhoenixInfoResponse> = {}): PhoenixInfoResponse {
  return { enabled: true, mode: "test", reasons: [], link: null, fee_payer_mode: "main_wallet", max_order_usdc: "10", max_daily_usdc: "50", used_today_usdc: "0", ...over };
}

const phoenixFake = (i: PhoenixInfoResponse = info()): PhoenixApi => ({ info: async () => i }) as unknown as PhoenixApi;

function storeWith(session: Partial<StoredPhantomSession> | null): PhantomStore {
  return { loadSession: async () => session as StoredPhantomSession | null } as unknown as PhantomStore;
}
const connected = () => storeWith({ id: "ses_1", state: "connected", address: SOL, expires_at: new Date(Date.now() + 3600_000).toISOString() });

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const view = (s: Partial<WalletViewState>) => {
  const root = document.createElement("div");
  root.append(...walletStepView({ phantom: "none", address: null, saved: null, enabled: 0, phoenixOpen: true, phoenixError: null, canSave: true, ...s }, { onConnect: () => {}, onFinishConnect: () => {}, onSave: () => {}, onEnablePhoenix: () => {}, onNext: () => {} }));
  return root;
};

afterEach(() => {
  clearSignupStage();
});

describe("5 steps and progress line (#142)", () => {
  it("server sign-up is home app → account → wallet & venues → limits → notifications", () => {
    expect(stepDefs(true, false, "mexc").map((d) => d.id)).toEqual(["home", "account", "wallet", "limits", "push"]);
    // 데모(서버 없음) 등록은 그대로
    expect(stepDefs(false, true, "upbit", "가상거래소(테스트)").map((d) => d.id)).toEqual(["home", "account", "address", "key", "policy", "save"]);
  });

  it("shows one line \"Step N of 5 · name\" and a bar; no expanded step list", () => {
    useLangForTest("en");
    const p = stepProgress(stepDefs(true, false, "mexc"), 3);
    expect(p.querySelector(".step-line")!.textContent).toBe("Step 3 of 5 · Wallet and venues");
    expect([...p.querySelectorAll(".step-bar span")].map((s) => s.className)).toEqual(["done", "done", "now", "", ""]);
    expect(p.querySelector(".step-bar")!.getAttribute("aria-hidden")).toBe("true");
    expect(p.querySelector("ol")).toBeNull();
    useLangForTest("ko");
    expect(stepProgress(stepDefs(true, false, "mexc"), 4).querySelector(".step-line")!.textContent).toBe("5단계 중 4단계 · 한도");
  });
});

describe("start screen depends on the home-screen app (#142 A)", () => {
  it("phone browser tab: install guide only, no sign-up button (iPhone and Android)", () => {
    for (const device of ["ios", "android"] as const) {
      const root = document.createElement("div");
      root.append(...serverWelcomeView(() => {}, { prompts: "none", device, standalone: false }));
      expect(root.querySelector("#start"), device).toBeNull();
      expect(root.querySelector("#welcome-install-only"), device).not.toBeNull();
      expect(root.querySelector("#install-guide"), device).not.toBeNull();
    }
  });

  it("home-screen app starts with \"금고 만들기\"; PC keeps \"가입하기\"", () => {
    const routes: string[] = [];
    const app = document.createElement("div");
    app.append(...serverWelcomeView((r) => routes.push(r), { prompts: "none", device: "ios", standalone: true }));
    const start = app.querySelector<HTMLButtonElement>("#start")!;
    expect(start.textContent).toBe("금고 만들기");
    expect(app.querySelector("#install-guide")).toBeNull();
    start.click();
    expect(routes).toEqual(["#/onboarding"]);
    const pc = document.createElement("div");
    pc.append(...serverWelcomeView(() => {}, { prompts: "none", device: "desktop", standalone: false }));
    expect(pc.querySelector("#start")!.textContent).toBe("가입하기");
  });

  it("sign-up step 1: phone tab shows no way forward; the home-screen app begins at the account step", () => {
    const tab = document.createElement("div");
    tab.append(...signupHomeBody({ standalone: false, device: "ios" }, () => {}));
    expect(tab.querySelector("button")).toBeNull();
    expect(tab.querySelector("#home-install-only")).not.toBeNull();
    const pc = document.createElement("div");
    pc.append(...signupHomeBody({ standalone: false, device: "desktop" }, () => {}));
    expect(pc.querySelector("#home-continue")).not.toBeNull();

    const root = document.createElement("div");
    const ctx: OnboardingCtx = { api: { mode: "server" } as unknown as VaultApi, hasDevice: () => false, onPaired: () => {}, env: () => ({ standalone: true, device: "ios" }) };
    startOnboarding(root, () => {}, "new", ctx);
    expect(root.querySelector(".step-line")!.textContent).toBe("5단계 중 2단계 · 계정 + 금고 패스키");
    expect(root.querySelector("h2")!.textContent).toBe("금고 만들기");
    expect(root.querySelector("#signup")).not.toBeNull();
    // 하는 일·왜는 주 카드 맨 아래에 접혀 있다
    const card = root.querySelector("section.card")!;
    expect(card.lastElementChild!.id).toBe("what-why");
    expect((card.lastElementChild as HTMLDetailsElement).open).toBe(false);

    const tabRoot = document.createElement("div");
    startOnboarding(tabRoot, () => {}, "new", { ...ctx, env: () => ({ standalone: false, device: "android" }) });
    expect(tabRoot.querySelector(".step-line")!.textContent).toBe("5단계 중 1단계 · 홈 화면 앱");
    expect(tabRoot.querySelector("section.card button")).toBeNull();
  });
});

describe("03 wallet and venues (#142 B)", () => {
  it("0 venues: only \"나중에 하기\"(Skip for now); 1 or more: only Next", () => {
    const zero = view({ phantom: "connected", address: SOL });
    expect(zero.querySelector("#wallet-skip")).not.toBeNull();
    expect(zero.querySelector("#wallet-next")).toBeNull();
    const one = view({ phantom: "connected", address: SOL, saved: "My Phantom", enabled: 1 });
    expect(one.querySelector("#wallet-next")).not.toBeNull();
    expect(one.querySelector("#wallet-skip")).toBeNull();
    expect(one.querySelector("#venue-phoenix-on")!.textContent).toBe("켜짐");
    useLangForTest("en");
    expect(view({}).querySelector("#wallet-skip")!.textContent).toBe("Skip for now");
  });

  it("Pacifica is \"Coming soon\" with a disabled Enable button", () => {
    useLangForTest("en");
    const root = view({ phantom: "connected", address: SOL });
    expect(root.querySelector("#venue-pacifica-soon")!.textContent).toBe("Coming soon");
    expect(root.querySelector<HTMLButtonElement>("#venue-pacifica")!.disabled).toBe(true);
  });

  it("Phoenix Enable is disabled until a wallet is connected and while the server has Phoenix closed", () => {
    expect(view({}).querySelector<HTMLButtonElement>("#venue-phoenix")!.disabled).toBe(true);
    expect(view({ phantom: "connected", address: SOL, phoenixOpen: false }).querySelector<HTMLButtonElement>("#venue-phoenix")!.disabled).toBe(true);
    expect(view({ phantom: "connected", address: SOL }).querySelector<HTMLButtonElement>("#venue-phoenix")!.disabled).toBe(false);
  });

  it("connected: shows the wallet message and the FULL address; nothing is saved until the user confirms", () => {
    useLangForTest("en");
    const root = view({ phantom: "connected", address: SOL });
    expect(root.querySelector("#wallet-connected")!.textContent).toBe("Wallet connected — The AI can now see your balances. It can't move funds.");
    expect(root.querySelector("#wallet-address")!.textContent).toBe(SOL);
    expect(root.querySelector<HTMLInputElement>("#book-label")!.value).toBe("My Phantom");
    // 저장 칸은 기본으로 꺼져 있다(사용자 결정 1번 (가): 자동 저장하지 않는다)
    expect(root.querySelector<HTMLInputElement>("#book-save")!.checked).toBe(false);
    expect(root.querySelector("#book-saved")).toBeNull();
    const saved = view({ phantom: "connected", address: SOL, saved: "My Phantom" });
    expect(saved.querySelector("#book-saved")!.textContent).toBe("Saved to your address book as My Phantom");
    expect(saved.querySelector("#book-save-btn")).toBeNull();
  });

  it("saving to the address book takes ONE biometric, seals it in the vault, and syncs the server copy", async () => {
    const name = db();
    let record = await setupVault(name);
    let unlocks = 0;
    const synced: AddressBookEntry[][] = [];
    const deps: WalletStepDeps = {
      getRecord: () => record,
      setRecord: (r) => (record = r),
      api: { mode: "server", syncAddressBook: async (e: AddressBookEntry[]) => void synced.push(e) },
      phoenix: phoenixFake(),
      relay: null,
      unlock: async () => (unlocks++, prf),
      navigate: () => {},
      base: "https://vault.test/",
      go: () => {},
      store: connected(),
      loadKey: async () => null,
      dbName: name,
      canSaveBook: () => true,
    };
    const root = await walletStepBody(deps, () => {});
    // 저장 칸은 기본으로 꺼져 있다. 사용자가 주소를 확인하고 고른다
    root.querySelector<HTMLInputElement>("#book-save")!.checked = true;
    root.querySelector<HTMLInputElement>("#book-label")!.value = "내 Phantom";
    root.querySelector<HTMLButtonElement>("#book-save-btn")!.click();
    await until(() => !!root.querySelector("#book-saved"));
    expect(unlocks).toBe(1);
    const entry = { label: "내 Phantom", netWork: "SOL", address: SOL };
    expect(synced).toEqual([[entry]]);
    expect((await viewWithPrf(record, prf, name)).addressBook).toEqual([entry]);
    expect(root.querySelector("#book-saved")!.textContent).toBe("주소록에 내 Phantom(으)로 저장했습니다.");
    expect(savedWallet(record.user_id, SOL)).toBe("내 Phantom");
  });

  it("unchecking \"save\" never touches the address book", async () => {
    const name = db();
    let record = await setupVault(name);
    let unlocks = 0;
    const root = await walletStepBody(
      { getRecord: () => record, setRecord: (r) => (record = r), api: { mode: "server", syncAddressBook: async () => { throw new Error("no"); } }, phoenix: phoenixFake(), relay: null, unlock: async () => (unlocks++, prf), navigate: () => {}, base: "https://vault.test/", go: () => {}, store: connected(), loadKey: async () => null, dbName: name, canSaveBook: () => true },
      () => {},
    );
    root.querySelector<HTMLInputElement>("#book-save")!.checked = false;
    root.querySelector<HTMLButtonElement>("#book-save-btn")!.click();
    await until(() => !!root.querySelector("#wallet-status")?.textContent);
    expect(unlocks).toBe(0);
    expect((await viewWithPrf(record, prf, name)).addressBook).toEqual([]);
  });

  /** Enable 경로 시험용 대역. 기록(started·navigated·synced)을 돌려준다 */
  async function enableSetup(opts: { key?: StoredPhoenixDelegateKey | null; preSaved?: boolean; failStarts?: number; canSave?: boolean; ttlMs?: number; takenLabel?: boolean } = {}) {
    let failStarts = opts.failStarts ?? 0;
    const name = db();
    let record = await setupVault(name);
    if (opts.takenLabel) {
      // 같은 라벨("My Phantom")의 다른 SOL 주소가 이미 있다
      record = (await addWalletToAddressBook(record, prf, { label: "My Phantom", netWork: "SOL", address: "So11111111111111111111111111111111111111112" }, name)).record;
    }
    const s = { unlocks: 0, synced: [] as AddressBookEntry[][], key: opts.key ?? (null as StoredPhoenixDelegateKey | null), keySaves: 0, started: [] as { kind: string; authority: string; unlocksBefore: number }[], navigated: [] as string[] };
    if (opts.preSaved) {
      const r = await addWalletToAddressBook(record, prf, { label: "My Phantom", netWork: "SOL", address: SOL }, name);
      record = r.record;
      const { noteSavedWallet } = await import("../src/signup-progress.js");
      noteSavedWallet(record.user_id, SOL, "My Phantom");
    }
    const root = await walletStepBody(
      {
        getRecord: () => record,
        setRecord: (r) => (record = r),
        api: { mode: "server", syncAddressBook: async (e: AddressBookEntry[]) => void s.synced.push(e) },
        phoenix: phoenixFake(),
        relay: null,
        unlock: async () => (s.unlocks++, prf),
        navigate: (u) => s.navigated.push(u),
        base: "https://vault.test/",
        go: () => {},
        store: connected(),
        loadKey: async () => s.key,
        saveKey: async (k) => void ((s.key = k), s.keySaves++),
        startDelegate: async (kind, key, _api, _d, unlock) => {
          s.started.push({ kind, authority: key.authority, unlocksBefore: s.unlocks });
          if (failStarts > 0) {
            failStarts--;
            throw new Error("인증을 취소했습니다");
          }
          await unlock();
          return "https://phantom.example/ul/v1/signTransaction?x=1";
        },
        dbName: name,
        canSaveBook: () => opts.canSave ?? true,
        ...(opts.ttlMs !== undefined ? { confirmTtlMs: opts.ttlMs } : {}),
      },
      () => {},
    );
    const book = async () => (await viewWithPrf(record, prf, name)).addressBook;
    return { root, s, book, name, getRecord: () => record };
  }

  it("Phoenix Enable: shows the delegation details first; nothing changes and nothing is sent until the user confirms (review round 1)", async () => {
    const { root, s, book } = await enableSetup();
    root.querySelector<HTMLInputElement>("#book-save")!.checked = true;
    root.querySelector<HTMLButtonElement>("#venue-phoenix")!.click();
    await until(() => !!root.querySelector("#venue-confirm"));
    const confirm = root.querySelector("#venue-confirm")!;
    // 위임 내용: 네트워크·명령·메인 지갑·트레이더 계정·새 위임 키(기존 Phoenix 화면과 같다)
    expect(confirm.textContent).toContain("메인넷");
    expect(confirm.textContent).toContain(SOL);
    // 함께 저장할 주소도 전체로 다시 보여 준다(앞·뒤 4글자 굵게)
    expect(confirm.querySelector("#venue-confirm-address")!.textContent).toBe(SOL);
    expect([...confirm.querySelectorAll("#venue-confirm-address strong")].map((e) => e.textContent)).toEqual([SOL.slice(0, 4), SOL.slice(-4)]);
    expect(s.unlocks).toBe(1);
    // 위임 키도 확인 전에는 저장하지 않는다
    expect(s.keySaves).toBe(0);
    expect(s.started).toEqual([]);
    expect(s.navigated).toEqual([]);
    expect(s.synced).toEqual([]);
    expect(await book()).toEqual([]);
    expect(walletStepBusy()).toBe(true);
    root.querySelector<HTMLButtonElement>("#venue-phoenix-go")!.click();
    await until(() => s.navigated.length > 0);
    // 인증 ①: 위임 키 만들기(+ 확인 뒤 주소록 저장에 같은 PRF). 인증 ②: 위임 시작 확인(startPhantomDelegate)
    expect(s.started).toEqual([{ kind: "delegate", authority: SOL, unlocksBefore: 1 }]);
    expect(s.unlocks).toBe(2);
    expect(s.synced).toEqual([[{ label: "My Phantom", netWork: "SOL", address: SOL }]]);
    expect((await book()).map((e) => e.address)).toEqual([SOL]);
    expect(s.navigated).toEqual(["https://phantom.example/ul/v1/signTransaction?x=1"]);
    expect(s.keySaves).toBe(1);
    expect(confirm.textContent).toContain(s.key!.publicKey);
    expect(walletStepBusy()).toBe(false);
  });

  it("after a failed delegation start, Confirm again skips the finished steps (no second save, no second key)", async () => {
    // 첫 번째 위임 시작(인증 ② 취소 등)은 실패한다
    const { root, s, book } = await enableSetup({ failStarts: 1 });
    root.querySelector<HTMLInputElement>("#book-save")!.checked = true;
    root.querySelector<HTMLButtonElement>("#venue-phoenix")!.click();
    await until(() => !!root.querySelector("#venue-confirm"));
    root.querySelector<HTMLButtonElement>("#venue-phoenix-go")!.click();
    await until(() => !!root.querySelector("#wallet-status")?.textContent);
    expect(root.querySelector("#wallet-status")!.textContent).toContain("인증을 취소");
    expect(s.navigated).toEqual([]);
    // 패널은 남고 진행 중으로 본다(다시 그려 사라지지 않게)
    expect(root.querySelector("#venue-confirm")).not.toBeNull();
    expect(walletStepBusy()).toBe(true);
    root.querySelector<HTMLButtonElement>("#venue-phoenix-go")!.click();
    await until(() => s.navigated.length > 0);
    expect(s.started).toHaveLength(2);
    expect(s.synced).toHaveLength(1);
    expect(s.keySaves).toBe(1);
    expect((await book()).map((e) => e.address)).toEqual([SOL]);
  });

  it("a label already used for another address is refused with a message; nothing else is saved", async () => {
    const name = db();
    let record = await setupVault(name);
    // 같은 라벨의 다른 SOL 주소가 이미 있다
    record = (await addWalletToAddressBook(record, prf, { label: "My Phantom", netWork: "SOL", address: "So11111111111111111111111111111111111111112" }, name)).record;
    const synced: AddressBookEntry[][] = [];
    const root = await walletStepBody(
      { getRecord: () => record, setRecord: (r) => (record = r), api: { mode: "server", syncAddressBook: async (e: AddressBookEntry[]) => void synced.push(e) }, phoenix: phoenixFake(), relay: null, unlock: async () => prf, navigate: () => {}, base: "https://vault.test/", go: () => {}, store: connected(), loadKey: async () => null, dbName: name, canSaveBook: () => true },
      () => {},
    );
    root.querySelector<HTMLInputElement>("#book-save")!.checked = true;
    root.querySelector<HTMLButtonElement>("#book-save-btn")!.click();
    await until(() => !!root.querySelector("#wallet-status")?.textContent);
    expect(root.querySelector("#wallet-status")!.className).toContain("bad");
    expect(root.querySelector("#wallet-status")!.textContent).toContain("같은 라벨");
    expect(synced).toEqual([]);
    expect((await viewWithPrf(record, prf, name)).addressBook).toHaveLength(1);
  });

  it("Phoenix Enable → Cancel: no address book change, no delegation started", async () => {
    const { root, s, book } = await enableSetup();
    root.querySelector<HTMLInputElement>("#book-save")!.checked = true;
    root.querySelector<HTMLButtonElement>("#venue-phoenix")!.click();
    await until(() => !!root.querySelector("#venue-confirm"));
    root.querySelector<HTMLButtonElement>("#venue-phoenix-cancel")!.click();
    await until(() => !root.querySelector("#venue-confirm"));
    expect(s.keySaves).toBe(0);
    expect(s.started).toEqual([]);
    expect(s.synced).toEqual([]);
    expect(await book()).toEqual([]);
    expect(walletStepBusy()).toBe(false);
  });

  it("the save box is off by default: Enable without ticking it leaves the address book alone", async () => {
    const { root, s, book } = await enableSetup();
    expect(root.querySelector<HTMLInputElement>("#book-save")!.checked).toBe(false);
    root.querySelector<HTMLButtonElement>("#venue-phoenix")!.click();
    await until(() => !!root.querySelector("#venue-confirm"));
    expect(root.querySelector("#venue-confirm-address")).toBeNull();
    root.querySelector<HTMLButtonElement>("#venue-phoenix-go")!.click();
    await until(() => s.navigated.length > 0);
    expect(s.unlocks).toBe(2);
    expect(s.synced).toEqual([]);
    expect(await book()).toEqual([]);
  });

  it("an already saved wallet is not saved again; an existing delegate key for this wallet is reused", async () => {
    const existing = { authority: SOL, publicKey: "So11111111111111111111111111111111111111112", trader_pda_index: 0 } as StoredPhoenixDelegateKey;
    const { root, s, book } = await enableSetup({ key: existing, preSaved: true });
    expect(root.querySelector("#book-saved")).not.toBeNull();
    root.querySelector<HTMLButtonElement>("#venue-phoenix")!.click();
    await until(() => !!root.querySelector("#venue-confirm"));
    expect(root.querySelector("#venue-confirm-address")).toBeNull();
    root.querySelector<HTMLButtonElement>("#venue-phoenix-go")!.click();
    await until(() => s.navigated.length > 0);
    expect(s.keySaves).toBe(0);
    expect(s.key).toBe(existing);
    expect(s.synced).toEqual([]);
    expect((await book()).map((e) => e.label)).toEqual(["My Phantom"]);
    // 키가 있고 저장도 하지 않으므로 인증 ①은 묻지 않는다. 인증 ②(위임 시작 확인)만 남는다(리뷰 3회차)
    expect(s.started).toEqual([{ kind: "delegate", authority: SOL, unlocksBefore: 0 }]);
    expect(s.unlocks).toBe(1);
  });

  it("server without an exchange connection: no save box, Enable never touches the address book (decision 2026-12-08 #142 2 (가))", async () => {
    const { root, s, book } = await enableSetup({ canSave: false });
    expect(root.querySelector("#book-save")).toBeNull();
    expect(root.querySelector("#book-save-btn")).toBeNull();
    expect(root.querySelector("#book-unavailable")!.textContent).toContain("거래소 연결이 없어");
    // 주소는 그대로 전체로 보인다(위임 대상 확인용)
    expect(root.querySelector("#wallet-address")!.textContent).toBe(SOL);
    root.querySelector<HTMLButtonElement>("#venue-phoenix")!.click();
    await until(() => !!root.querySelector("#venue-confirm"));
    expect(root.querySelector("#venue-confirm-address")).toBeNull();
    root.querySelector<HTMLButtonElement>("#venue-phoenix-go")!.click();
    await until(() => s.navigated.length > 0);
    expect(s.synced).toEqual([]);
    expect(await book()).toEqual([]);
  });

  it("the confirmation closes itself after the time limit and drops the unlocked key; nothing is saved", async () => {
    const { root, s, book } = await enableSetup({ ttlMs: 30 });
    root.querySelector<HTMLInputElement>("#book-save")!.checked = true;
    root.querySelector<HTMLButtonElement>("#venue-phoenix")!.click();
    await until(() => !!root.querySelector("#venue-confirm"));
    await until(() => !root.querySelector("#venue-confirm"));
    expect(root.querySelector("#wallet-status")!.textContent).toContain("확인 시간이 지나");
    expect(walletStepBusy()).toBe(false);
    expect(s.keySaves).toBe(0);
    expect(s.started).toEqual([]);
    expect(s.synced).toEqual([]);
    expect(await book()).toEqual([]);
  });

  it("Enable with a label already taken: the confirmation closes with the error; after renaming, Enable works", async () => {
    const { root, s, book } = await enableSetup({ takenLabel: true });
    root.querySelector<HTMLInputElement>("#book-save")!.checked = true;
    root.querySelector<HTMLButtonElement>("#venue-phoenix")!.click();
    await until(() => !!root.querySelector("#venue-confirm"));
    root.querySelector<HTMLButtonElement>("#venue-phoenix-go")!.click();
    await until(() => !root.querySelector("#venue-confirm"));
    expect(root.querySelector("#wallet-status")!.className).toContain("bad");
    expect(root.querySelector("#wallet-status")!.textContent).toContain("같은 라벨");
    expect(walletStepBusy()).toBe(false);
    expect(s.keySaves).toBe(0);
    expect(s.started).toEqual([]);
    // 라벨을 바꿔 다시 켜기
    root.querySelector<HTMLInputElement>("#book-save")!.checked = true;
    root.querySelector<HTMLInputElement>("#book-label")!.value = "내 Phantom 2";
    root.querySelector<HTMLButtonElement>("#venue-phoenix")!.click();
    await until(() => !!root.querySelector("#venue-confirm"));
    root.querySelector<HTMLButtonElement>("#venue-phoenix-go")!.click();
    await until(() => s.navigated.length > 0);
    expect((await book()).map((e) => e.label)).toEqual(["My Phantom", "내 Phantom 2"]);
    expect(s.keySaves).toBe(1);
  });

  it("Phoenix Enable refuses when a delegate key for another wallet exists (does not overwrite it)", async () => {
    const name = db();
    let record = await setupVault(name);
    let unlocks = 0;
    const other = { authority: "So11111111111111111111111111111111111111112" } as StoredPhoenixDelegateKey;
    const root = await walletStepBody(
      { getRecord: () => record, setRecord: (r) => (record = r), api: { mode: "server", syncAddressBook: async () => {} }, phoenix: phoenixFake(), relay: null, unlock: async () => (unlocks++, prf), navigate: () => {}, base: "https://vault.test/", go: () => {}, store: connected(), loadKey: async () => other, dbName: name, canSaveBook: () => true },
      () => {},
    );
    root.querySelector<HTMLButtonElement>("#venue-phoenix")!.click();
    await until(() => !!root.querySelector("#wallet-status")?.textContent);
    expect(root.querySelector("#wallet-status")!.textContent).toContain("다른 지갑의 Phoenix 위임 키");
    expect(unlocks).toBe(0);
  });

  it("the same wallet is not added twice", async () => {
    const name = db();
    const r = await setupVault(name);
    const a = await addWalletToAddressBook(r, prf, { label: "My Phantom", netWork: "SOL", address: SOL }, name);
    expect(a.added).toBe(true);
    const b = await addWalletToAddressBook(a.record, prf, { label: "다른 이름", netWork: "sol", address: SOL }, name);
    expect(b.added).toBe(false);
    expect(b.entries).toEqual([{ label: "My Phantom", netWork: "SOL", address: SOL }]);
  });
});

describe("resume, limits and done (#142 D·09)", () => {
  const ctxFor = (name: string, unlock: () => Promise<BufferSource>): OnboardingCtx => ({
    api: { mode: "server", syncAddressBook: async () => {} } as unknown as VaultApi,
    hasDevice: () => true,
    onPaired: () => {},
    phoenix: phoenixFake(info({ enabled: false })),
    relay: null,
    env: () => ({ standalone: true, device: "ios" }),
    unlock: async () => unlock(),
    wallet: { store: storeWith(null), loadKey: async () => null },
    dbName: name,
  });

  it("wallet → Skip for now → limits → Start with recommended (no save) → done → Home clears the progress record", async () => {
    const name = db();
    const record = await setupVault(name);
    setSignupStage(record.user_id, "wallet");
    let unlocks = 0;
    let finished = 0;
    const root = document.createElement("div");
    resumeSignup(root, () => finished++, record, ctxFor(name, async () => (unlocks++, prf)), "wallet");
    await until(() => !!root.querySelector("#wallet-skip"));
    expect(root.querySelector(".step-line")!.textContent).toBe("5단계 중 3단계 · 지갑과 거래소");
    root.querySelector<HTMLButtonElement>("#wallet-skip")!.click();
    expect(signupStage(record.user_id)).toBe("limits");
    expect(root.querySelector(".step-line")!.textContent).toBe("5단계 중 4단계 · 한도");
    expect(root.querySelector("#recommended-policy")!.textContent).toContain("100 USDT");
    expect((root.querySelector("#limits-own") as HTMLDetailsElement).open).toBe(false);
    root.querySelector<HTMLButtonElement>("#limits-recommended")!.click();
    expect(unlocks).toBe(0);
    expect(signupStage(record.user_id)).toBe("done");
    expect(root.querySelector(".step-line")!.textContent).toBe("5단계 중 5단계 · 알림");
    expect(root.querySelector("#signup-push")).not.toBeNull();
    root.querySelector<HTMLButtonElement>("#signup-home")!.click();
    expect(finished).toBe(1);
    expect(signupStage(record.user_id)).toBeNull();
  });

  it("Set my own: one biometric reseals the vault with the user's limits", async () => {
    const name = db();
    const record = await setupVault(name);
    setSignupStage(record.user_id, "limits");
    let unlocks = 0;
    const root = document.createElement("div");
    resumeSignup(root, () => {}, record, ctxFor(name, async () => (unlocks++, prf)), "limits");
    const own = root.querySelector<HTMLDetailsElement>("#limits-own")!;
    own.open = true;
    const usdt = [...own.querySelectorAll("label")].find((l) => l.textContent?.includes("USDT"))!.nextElementSibling as HTMLInputElement;
    usdt.value = "50";
    root.querySelector<HTMLButtonElement>("#limits-save")!.click();
    await until(() => !!root.querySelector("#signup-done"));
    expect(unlocks).toBe(1);
    const saved = await viewWithPrf((await loadRecord(name))!, prf, name);
    expect(saved.policy.limits.USDT).toBe("50");
  });

  it("re-registration asks once more before erasing the current vault; Cancel keeps it", async () => {
    const name = db();
    const old = await setupVault(name);
    const ctx = { ...ctxFor(name, async () => prf), hasDevice: () => true };
    const run = async () => {
      let finished = 0;
      const root = document.createElement("div");
      startOnboarding(root, () => finished++, "reregister", ctx);
      // 이 기기 전용 패스키로 다시 잠그기(가짜 registerPasskey)
      root.querySelector<HTMLButtonElement>("details.other button")!.click();
      root.querySelector<HTMLButtonElement>("section.card button")!.click();
      await until(() => !!root.querySelector("#rereg-replace"));
      return { root, finished: () => finished };
    };
    const a = await run();
    expect(a.root.textContent).toContain("Phoenix 위임 키");
    expect((await loadRecord(name))!.user_id).toBe(old.user_id);
    a.root.querySelector<HTMLButtonElement>("#rereg-cancel")!.click();
    expect(a.finished()).toBe(1);
    expect((await loadRecord(name))!.user_id).toBe(old.user_id);

    const b = await run();
    b.root.querySelector<HTMLButtonElement>("#rereg-replace")!.click();
    await until(() => !!b.root.querySelector("#signup-wallet"));
    const fresh = (await loadRecord(name))!;
    expect(fresh.user_id).not.toBe(old.user_id);
    expect(signupStage(fresh.user_id)).toBe("wallet");
  });

  it("during sign-up the pending approvals list is one tap away; the progress record stays", async () => {
    const name = db();
    const record = await setupVault(name);
    setSignupStage(record.user_id, "limits");
    const routes: string[] = [];
    const root = document.createElement("div");
    resumeSignup(root, () => {}, record, { ...ctxFor(name, async () => prf), go: (r) => routes.push(r) }, "limits");
    root.querySelector<HTMLButtonElement>("#signup-pending")!.click();
    expect(routes).toEqual(["#/pending"]);
    expect(signupStage(record.user_id)).toBe("limits");
  });

  it("\"나중에 하기\" leaves the vault and clears the progress record", async () => {
    const name = db();
    const record = await setupVault(name);
    setSignupStage(record.user_id, "wallet");
    let finished = 0;
    const root = document.createElement("div");
    resumeSignup(root, () => finished++, record, ctxFor(name, async () => prf), "wallet");
    await until(() => !!root.querySelector("#signup-later"));
    root.querySelector<HTMLButtonElement>("#signup-later")!.click();
    expect(finished).toBe(1);
    expect(signupStage(record.user_id)).toBeNull();
  });

  it("routing: unfinished steps send home to #/signup; done does not block home; no record never opens #/signup", () => {
    expect(signupRoute("#/", "wallet")).toBe("signup");
    expect(signupRoute("#/", "limits")).toBe("signup");
    expect(signupRoute("#/", "done")).toBeNull();
    expect(signupRoute("#/", null)).toBeNull();
    expect(signupRoute("#/signup", "done")).toBe("resume");
    expect(signupRoute("#/signup", null)).toBe("home");
    expect(signupRoute("#/settings", "wallet")).toBeNull();
    // 다른 금고의 기록은 이 금고의 stage가 아니다(main.ts는 signupStage(record.user_id)를 넘긴다)
    setSignupStage("usr_other", "wallet");
    expect(signupRoute("#/", signupStage("usr_mine"))).toBeNull();
  });

  it("Phantom return screen goes back to sign-up when asked", async () => {
    const name = db();
    const record = await setupVault(name);
    const routes: string[] = [];
    const root = document.createElement("div");
    await renderPhantomReturn(root, (r) => routes.push(r), record, {} as PhoenixApi, null, null, { store: idbPhantomStore(name), table: null, pollMs: 0, backRoute: "#/signup" });
    const back = root.querySelector<HTMLButtonElement>("#phantom-back")!;
    expect(back.textContent).toBe("가입으로 돌아가기");
    back.click();
    expect(routes).toEqual(["#/signup"]);
  });

  it("an older vault (no progress record, or another vault's record) is not sent to sign-up", () => {
    expect(signupStage("usr_old")).toBeNull();
    setSignupStage("usr_other", "wallet");
    expect(signupStage("usr_old")).toBeNull();
    expect(signupStage("usr_other")).toBe("wallet");
    localStorage.setItem("aid.signup", "{broken");
    expect(signupStage("usr_other")).toBeNull();
  });
});

describe("AI connection, one step per screen (#142 E)", () => {
  it("6 steps with Next; path Settings → Plugins → Add → Custom connector; the last step checks the account code", () => {
    useLangForTest("en");
    const w = claudeStepper("https://aid.example/mcp", "AB12");
    const items = [...w.querySelectorAll<HTMLElement>("li.shot-step")];
    expect(items).toHaveLength(6);
    const visible = () => items.filter((li) => !li.hidden);
    expect(visible()).toEqual([items[0]]);
    expect(w.querySelector("#claude-step-line")!.textContent).toBe("Step 1 of 6");
    expect(w.querySelector<HTMLButtonElement>("#claude-back")!.disabled).toBe(true);
    const taps = items.slice(0, 3).flatMap((li) => [...li.querySelectorAll(".shot-tap")].map((e) => e.textContent));
    expect(taps).toEqual(["Settings", "Settings", "Plugins", "Plugins", "Add", "Custom connector"]);
    expect(items[3]!.textContent).toContain("URL: https://aid.example/mcp");
    const next = w.querySelector<HTMLButtonElement>("#claude-next")!;
    for (let i = 0; i < 5; i++) next.click();
    expect(visible()).toEqual([items[5]]);
    expect(w.querySelector("#claude-step-line")!.textContent).toBe("Step 6 of 6");
    expect(next.hidden).toBe(true);
    expect(items[5]!.querySelector(".account-code-big")!.textContent).toBe("AB12");
    expect(items[5]!.textContent).toContain("account code");
    w.querySelector<HTMLButtonElement>("#claude-back")!.click();
    expect(visible()).toEqual([items[4]]);
  });
});
