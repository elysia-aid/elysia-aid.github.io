import { afterEach, describe, expect, it } from "vitest";
import { POLICY_FAILURE_TEXT, type ExchangeApprovalRequest } from "@elysia-aid/shared";
import { useLangForTest } from "../src/i18n/index.js";
import { approvalRefView, flowStrip, pendingCard, renderApproval } from "../src/ui/approvals.js";
import { renderLimitShare } from "../src/ui/limits.js";
import { policyForm } from "../src/ui/policy-form.js";
import { POLICY_TEXT } from "../src/sign.js";
import { venueName } from "../src/server-env.js";
import type { VaultRecord } from "../src/envelope.js";
import type { VaultApi } from "../src/api.js";

/**
 * #134: 승인 화면(주문·출금), 한도 공유, 한도 입력의 두 언어.
 * 영어로 그리면 화면 글자·속성에 한글이 없어야 한다(값은 영어 더미로 넣는다). 한국어는 예전 문구 그대로.
 */

const HANGUL = /[가-힣]/;
const DEAD = "0x000000000000000000000000000000000000dEaD";
const soon = () => new Date(Date.now() + 5 * 60_000).toISOString();

const withdraw = (): ExchangeApprovalRequest =>
  ({
    approval_id: "apv_i18nw1",
    exchange: "mexc",
    kind: "withdraw",
    created_at: new Date().toISOString(),
    expires_at: soon(),
    params: { coin: "EL", amount: "500", to_label: "My wallet", netWork: "ETH", address: DEAD, withdrawOrderId: "w-1" },
    display: { first_time_address: true, fee: "1 EL", net_amount: "499 EL" },
    intent_text: "send 500 EL to My wallet",
  }) as unknown as ExchangeApprovalRequest;

const order = (): ExchangeApprovalRequest =>
  ({
    approval_id: "apv_i18no1",
    exchange: "mexc",
    kind: "spot_order",
    created_at: new Date().toISOString(),
    expires_at: soon(),
    params: { symbol: "ELUSDT", side: "BUY", type: "MARKET", quoteOrderQty: "20", newClientOrderId: "o-1" },
  }) as unknown as ExchangeApprovalRequest;

const record = { credential_id: "cred-i18n" } as unknown as VaultRecord;
const fakeApi = (items: ExchangeApprovalRequest[]) =>
  ({ mode: "server", pending: async () => items, limitRequests: async () => [] }) as unknown as VaultApi;

/** 화면 글자 + 속성값(aria-label·placeholder 등). 거래소 표시 이름(다른 사전 담당)은 뺀다 */
function visible(root: HTMLElement): string {
  const attrs = [...root.querySelectorAll("*")].flatMap((el) => [...el.attributes].map((a) => a.value));
  let all = [root.textContent ?? "", ...attrs].join("\n");
  for (const v of ["mexc", "upbit"] as const) all = all.split(venueName(v)).join("");
  return all;
}

const roots: HTMLElement[] = [];
const newRoot = () => {
  const r = document.createElement("div");
  roots.push(r);
  return r;
};
// renderApproval의 1초 타이머는 화면에서 빠지면 멈춘다
afterEach(() => {
  for (const r of roots.splice(0)) r.replaceChildren();
});

describe("approval screens in English (#134)", () => {
  it("withdrawal approval: English labels and warnings, no Hangul", async () => {
    useLangForTest("en");
    const root = newRoot();
    await renderApproval(root, "apv_i18nw1", record, fakeApi([withdraw()]), () => {});
    const text = root.textContent ?? "";
    expect(root.querySelector("h1")?.textContent).toBe("Approval request");
    expect(text).toContain("Withdrawal approval request");
    expect(text).toContain("500 EL");
    expect(text).toContain(DEAD);
    expect(text).toContain("Address (full)");
    expect(text).toContain("This is the first time sending to this address. Check the address character by character.");
    expect(text).toContain("Approve only if the amount, address and network above are correct.");
    // 서버가 준 글자(수수료·요청 문장)는 그대로
    expect(text).toContain("Estimated fee: 1 EL");
    expect(text).toContain("Request the AI received: “send 500 EL to My wallet”");
    const buttons = [...root.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toContain("Approve with Face ID");
    expect(buttons).toContain("Decline");
    expect(root.querySelector("ol.flow")?.getAttribute("aria-label")).toBe("Approval flow");
    expect(visible(root)).not.toMatch(HANGUL);
  });

  it("spot order approval: English, no Hangul", async () => {
    useLangForTest("en");
    const root = newRoot();
    await renderApproval(root, "apv_i18no1", record, fakeApi([order()]), () => {});
    const text = root.textContent ?? "";
    expect(text).toContain("Spot order approval request");
    expect(text).toContain("ELUSDT Buy");
    expect(text).toContain("20 (quote asset)");
    expect(text).toMatch(/\d+m \d{2}s left/);
    expect(visible(root)).not.toMatch(HANGUL);
  });

  it("missing request and the pending list are English", async () => {
    useLangForTest("en");
    const root = newRoot();
    await renderApproval(root, "apv_none", record, fakeApi([]), () => {});
    expect(root.textContent).toContain("This request doesn't exist or has already been handled.");
    expect(visible(root)).not.toMatch(HANGUL);
    const card = await pendingCard(fakeApi([]), () => {});
    expect(card.textContent).toContain("No pending requests.");
    expect(visible(card)).not.toMatch(HANGUL);
  });

  it("limit share screen: English, no Hangul", () => {
    useLangForTest("en");
    const root = newRoot();
    renderLimitShare(root, "lim_i18n", record, fakeApi([]), () => {});
    expect(root.querySelector("h1")?.textContent).toBe("Share vault limits");
    expect(root.querySelector("#limits-reject")?.textContent).toBe("Decline");
    expect(root.textContent).toContain("Not sent: execution keys, address book, daily usage.");
    expect(visible(root)).not.toMatch(HANGUL);
  });

  it("limit form: English labels, placeholders and errors", () => {
    useLangForTest("en");
    const f = policyForm({ limits: {}, symbols: () => true }, "mexc");
    const box = document.createElement("div");
    box.append(...f.fields);
    expect(box.textContent).toContain("EL max per request");
    expect(visible(box)).not.toMatch(HANGUL);
    expect(f.read()).toBe("Enter at least one asset limit.");
  });

  it("vault policy reasons: English with no Hangul; Korean equals the shared server text", () => {
    useLangForTest("en");
    for (const code of Object.keys(POLICY_FAILURE_TEXT)) expect(POLICY_TEXT[code]).not.toMatch(HANGUL);
    expect(POLICY_TEXT.session_not_allowed).not.toMatch(HANGUL);
    expect(POLICY_TEXT.no_key_for_kind).not.toMatch(HANGUL);
    useLangForTest("ko");
    for (const [code, text] of Object.entries(POLICY_FAILURE_TEXT)) expect(POLICY_TEXT[code]).toBe(text);
  });
});

describe("approval screens in Korean (#134)", () => {
  it("keeps the existing Korean wording", async () => {
    useLangForTest("ko");
    const root = newRoot();
    await renderApproval(root, "apv_i18nw1", record, fakeApi([withdraw()]), () => {});
    expect(root.querySelector("h1")?.textContent).toBe("승인 요청");
    expect(root.textContent).toContain("출금 승인 요청");
    expect(root.textContent).toContain("위 금액·주소·네트워크가 맞을 때만 승인하세요. 승인하면 이 값에만 유효한 서명이 만들어집니다.");
    expect([...root.querySelectorAll("button")].map((b) => b.textContent)).toContain("생체 인증 후 승인");
    expect(flowStrip(3).getAttribute("aria-label")).toBe("승인 흐름");
    expect(approvalRefView(withdraw()).textContent).toContain("처음 보내는 주소입니다. 주소를 한 글자씩 확인하세요.");
    const share = newRoot();
    renderLimitShare(share, "lim_i18n", record, fakeApi([]), () => {});
    expect(share.querySelector("h1")?.textContent).toBe("금고 한도 공유");
  });
});
