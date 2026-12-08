import { describe, expect, it } from "vitest";
import type { OnboardingStatus, PhoenixOrderApproval } from "@elysia-aid/shared";
import { useLangForTest } from "../src/i18n/index.js";
import { readinessView, serverWelcomeView, stage1HomeView, vaultCheckCard, vaultKeyRows } from "../src/ui/home.js";
import { bandBadgeFor, practiceTag } from "../src/ui/mode-band.js";
import { updateBand } from "../src/update.js";
import { collectPending, renderPendingList } from "../src/ui/pending.js";
import { sessionSettingsCard } from "../src/ui/session-ui.js";
import { pushSetupText, pushSubscriptionLabel } from "../src/push.js";
import { accountCard, linkCard, replacePrompt, serverCard } from "../src/ui/link.js";
import { unpairedFrom, type VaultApi } from "../src/api.js";
import { framedMessage } from "../src/frame-guard.js";
import { renderPreview } from "../src/ui/preview.js";
import type { VaultRecord } from "../src/envelope.js";

/**
 * 홈·연결·대기 목록·띠 문구의 두 언어(#134). 영어(기본)에서 이 묶음이 만든 글자에 한글이 남지 않는지 본다.
 * 다른 묶음이 만든 조각(계정 줄·칩·AI 예시 문장 등)은 그 묶음의 시험이 본다. 여기서는 그 부분을 빼고 본다.
 */
const HANGUL = /[가-힣]/;
const noop = () => {};
const api = {} as VaultApi;

/** 다른 묶음의 조각(칩·계정 줄·연결된 AI 줄)을 뺀 글자 */
function ownText(el: Element): string {
  const c = el.cloneNode(true) as Element;
  for (const x of c.querySelectorAll(".chip, .account-line, #connected-ai, .first-prompts")) x.remove();
  return c.textContent ?? "";
}

const status: OnboardingStatus = {
  exchange: "mexc",
  push_enabled: false,
  address_book: 2,
  read_key: false,
  read_key_required: true,
  ai_clients: 1,
  ai_client_names: ["Claude"],
  server_limits: { per_tx_usd: 100, per_day_usd: 300 },
  whitelist_wait_hours: 5,
  account: { name: null, code: "PDAS", vault_device: null },
} as unknown as OnboardingStatus;

const phoenix = {
  approval_id: "apv_p1",
  exchange: "phoenix",
  network: "mainnet",
  kind: "order",
  created_at: "2026-12-08T03:00:00.000Z",
  expires_at: "2026-12-08T03:05:00.000Z",
  params: { market: "SOL", side: "buy", size: "0.5", limit_price: "150", time_in_force: "IOC", reduce_only: false, client_order_id: "1" },
} as unknown as PhoenixOrderApproval;

describe("home group in English (#134)", () => {
  it("welcome, no-vault home and vault card", () => {
    useLangForTest("en");
    const root = document.createElement("div");
    root.append(...serverWelcomeView(noop, { prompts: "none", device: "android", standalone: true, real: true }));
    // 홈 화면 앱에서는 "금고 만들기"로 시작한다(#142 시안 A 01b)
    expect(root.querySelector("#start")!.textContent).toBe("Create vault");
    // 실제 모드 안내: 메인넷·실제 자금을 그대로 알린다
    const note = root.querySelector("#real-mode-note")!.textContent!;
    expect(note).toContain("real mode");
    expect(note).toContain("mainnet");
    expect(note).toContain("real funds");
    for (const card of root.querySelectorAll("section.card")) expect(ownText(card)).not.toMatch(HANGUL);

    const s1 = document.createElement("div");
    s1.append(...stage1HomeView(noop, false));
    expect(s1.querySelector("#start-stage2")!.textContent).toBe("Set up your vault");
    expect(s1.textContent).not.toMatch(HANGUL);

    const record = { meta: { created_at: "2026-12-08T00:00:00.000Z" } } as unknown as VaultRecord;
    const card = vaultCheckCard(record, true);
    expect(card.querySelector("h2")!.textContent).toBe("PracticeVault");
    expect(card.querySelector("#vault-phoenix-note")!.textContent).toContain("real funds");
    expect(card.textContent).not.toMatch(HANGUL);
    const dl = document.createElement("dl");
    dl.append(...vaultKeyRows({ exchange: null, virtual: false }, ""));
    expect(dl.textContent).toContain("None");
    expect(dl.textContent).not.toMatch(HANGUL);
  });

  it("readiness card", () => {
    useLangForTest("en");
    const card = readinessView(status, api, noop, noop);
    expect(card.querySelector("h2")!.textContent).toContain("Setup");
    expect(card.textContent).toContain("Withdrawal whitelist");
    expect(card.textContent).toContain("About 5 hours left");
    expect(ownText(card)).not.toMatch(HANGUL);
  });

  it("mode band, practice tag, new version band", () => {
    useLangForTest("en");
    expect(bandBadgeFor("real", true)).toMatchObject({ text: "Real mode", kind: "real" });
    expect(bandBadgeFor("real", true)!.title).toContain("real funds on mainnet");
    expect(bandBadgeFor("real", false)!.title).toBe("Real funds move.");
    expect(bandBadgeFor(null, true)!.title).toContain("may use real funds");
    expect(bandBadgeFor("test", false)!.text).toBe("Dev/test mode");
    const all = [bandBadgeFor("real", true), bandBadgeFor("real", false), bandBadgeFor("test", true), bandBadgeFor(null, true), bandBadgeFor("test", false)];
    for (const b of all) expect(`${b!.text} ${b!.title}`).not.toMatch(HANGUL);
    const tag = practiceTag();
    expect(tag.textContent).toBe("Practice");
    expect(tag.title).not.toMatch(HANGUL);
    const band = updateBand(noop);
    expect(band.textContent).toBe("A new version is availableRefresh");
  });

  it("pending list, session settings, push texts", async () => {
    useLangForTest("en");
    const c = await collectPending({ approvals: async () => [], limits: async () => [{ id: "lim_abcdefgh", created_at: "2026-12-08T03:00:00.000Z", expires_at: "2026-12-08T03:05:00.000Z" }], phoenix: async () => [phoenix] });
    const root = document.createElement("div");
    renderPendingList(root, c, noop);
    expect(root.textContent).toContain("Phoenix SOL-PERP Buy 0.5 (mainnet)");
    expect(root.textContent).toContain("2 requests are waiting");
    expect(root.querySelector("h1")!.textContent).toBe("All requests");
    expect(root.textContent).not.toMatch(HANGUL);

    const s = sessionSettingsCard();
    expect(s.querySelector("h2")!.textContent).toBe("Approval session");
    expect(s.textContent).not.toMatch(HANGUL);

    for (const k of ["subscribed", "denied", "unsupported", "demo"] as const) expect(pushSetupText[k]).not.toMatch(HANGUL);
    expect(pushSubscriptionLabel("yes")).toBe("Subscribed");
  });

  it("account linking cards and messages", () => {
    useLangForTest("en");
    const acc = accountCard({ newPrfSalt: null, onDone: noop, onCodePaired: noop });
    expect(acc.querySelector("#signup")!.textContent).toBe("Create account with invite code");
    expect(acc.querySelector<HTMLInputElement>("#acct-name")!.placeholder).not.toMatch(HANGUL);
    expect(acc.textContent).not.toMatch(HANGUL);
    expect(linkCard(noop).textContent).not.toMatch(HANGUL);
    expect(serverCard(null, null, api, noop, async () => {}).textContent).not.toMatch(HANGUL);

    const box = document.createElement("div");
    void replacePrompt(box)({ name: null, created_at: "2026-12-08T00:00:00.000Z" } as never);
    expect(box.textContent).toContain("Unnamed device");
    expect(box.textContent).not.toMatch(HANGUL);

    expect(unpairedFrom(null).message).not.toMatch(HANGUL);
    expect(framedMessage()).not.toMatch(HANGUL);
  });

  it("preview band and screen picker", () => {
    useLangForTest("en");
    const root = document.createElement("div");
    renderPreview(root, "#/preview/settings", noop);
    expect(root.querySelector("#preview-band")!.textContent).toContain("Preview");
    expect(root.querySelector("#preview-band")!.textContent).not.toMatch(HANGUL);
    expect(root.querySelector("#preview-pick")!.textContent).not.toMatch(HANGUL);
    expect(root.querySelector(".preview-nav")!.textContent).not.toMatch(HANGUL);
  });
});

describe("home group in Korean (#134)", () => {
  it("keeps the Korean text", () => {
    useLangForTest("ko");
    const root = document.createElement("div");
    root.append(...serverWelcomeView(noop, { prompts: "none", device: "android", standalone: true, real: true }));
    expect(root.querySelector("#start")!.textContent).toBe("금고 만들기");
    expect(bandBadgeFor("real", true)!.text).toBe("실제 모드");
    expect(updateBand(noop).textContent).toBe("새 버전이 있습니다새로고침");
  });
});
