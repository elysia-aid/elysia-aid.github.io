import { afterEach, describe, expect, it, vi } from "vitest";
import { CUSTODY_WORDING, type BrokerInfoResponse, type DefaultCustody } from "@elysia-aid/shared";
import { dictionaries, useLangForTest } from "../src/i18n/index.js";
import { BrokerApiError, HttpBrokerApi, type CustodyPrefsApi } from "../src/broker/api.js";
import { custodyDefaultCard } from "../src/ui/settings.js";

/**
 * 보관 방식의 쉬운 이름(2026-12-15)과 설정의 기본 보관 방식 카드(docs/broker-link-contract.md §4).
 * 서버는 가짜다(네트워크 없음). 카드는 키 맡기기가 켜진 서버에서만 보이고, 고르면 기기 토큰으로 PUT /vault/preferences를 보낸다.
 */
const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/;
const ON: BrokerInfoResponse = { enabled: true, mode: "test", aid_account: "usr_custodyDefault1", link: null };

function fakePrefs(o: { info?: BrokerInfoResponse | null; value?: DefaultCustody | null; fail?: Error } = {}) {
  let value: DefaultCustody | null = o.value === undefined ? "ask" : o.value;
  const sets: DefaultCustody[] = [];
  const api: CustodyPrefsApi = {
    info: async () => (o.info === undefined ? ON : o.info),
    defaultCustody: async () => value,
    setDefaultCustody: async (v) => {
      sets.push(v);
      if (o.fail) throw o.fail;
      value = v;
      return v;
    },
  };
  return { api, sets };
}

const radio = (card: HTMLElement, v: DefaultCustody) => card.querySelector<HTMLInputElement>(`#custody-default-${v}`)!;
const pick = (card: HTMLElement, v: DefaultCustody) => {
  const r = radio(card, v);
  r.checked = true;
  r.dispatchEvent(new Event("change"));
};
const checked = (card: HTMLElement) => [...card.querySelectorAll<HTMLInputElement>("input[name=default-custody]")].filter((x) => x.checked).map((x) => x.value);

afterEach(() => useLangForTest("ko"));

describe("custody wording (ko/en)", () => {
  it("both languages have the plain names and one-line explanations; the old names are gone from the vault wording", () => {
    const d = dictionaries();
    const keys = ["brk.def.title", "brk.def.desc", "brk.def.ask", "brk.def.ask.note", "brk.def.vault", "brk.def.vault.note", "brk.def.broker", "brk.def.broker.note", "brk.def.saved", "brk.def.unsupported", "brk.plan.custodyMode", "plan.custody.vault"];
    for (const k of keys) {
      expect(d.ko[k], `ko ${k}`).toBeTruthy();
      expect(d.en[k], `en ${k}`).toBeTruthy();
      expect(d.en[k], `en ${k}`).not.toMatch(HANGUL);
    }
    expect([d.ko["brk.def.ask"], d.ko["brk.def.vault"], d.ko["brk.def.broker"]]).toEqual(["매번 묻기", "폰에만 두기", "키 맡기기"]);
    expect([d.en["brk.def.vault"], d.en["brk.def.broker"]]).toEqual(["Keep keys on phone", "Entrust keys to broker"]);
    expect(d.ko["brk.def.vault.note"]).toBe("키는 폰 금고와 enclave에만 있습니다");
    expect(d.ko["brk.def.broker.note"]).toBe("키는 Elysia 브로커 서버에 저장돼 있고, 승인한 범위 안에서 브로커가 실행합니다");
    expect(d.ko["brk.plan.custodyMode"]).toContain("키 맡기기: 키는 Elysia 브로커 서버에 저장돼 있고");
    expect(d.ko["plan.custody.vault"]).toContain("폰에만 두기: 키는 폰 금고와 enclave에만 있습니다");
    expect(d.en["brk.plan.custodyMode"]).toContain("Entrust keys to broker");
    expect(d.en["plan.custody.vault"]).toContain("Keep keys on phone");
    for (const k of ["brk.desc", "brk.plan.title", "brk.settings.desc", "brk.pending.label"]) {
      expect(d.ko[k]).toContain(CUSTODY_WORDING.broker.ko);
      expect(d.en[k]).toContain(CUSTODY_WORDING.broker.en);
    }
    for (const [k, v] of Object.entries(d.ko)) expect(v, k).not.toMatch(/브로커 보관|금고 보관/);
    for (const [k, v] of Object.entries(d.en)) expect(v, k).not.toMatch(/broker custody|vault custody/i);
  });
});

describe("settings: default key custody card", () => {
  it("loads the account value, saves a new pick through the API and says so (no biometric)", async () => {
    const f = fakePrefs({ value: "broker" });
    const card = custodyDefaultCard(f.api);
    expect(card.dataset.state).toBe("loading");
    expect(card.querySelector("h2")!.textContent).toBe("기본 보관 방식");
    await vi.waitFor(() => expect(card.dataset.state).toBe("ready"));
    expect(card.hidden).toBe(false);
    expect(checked(card)).toEqual(["broker"]);
    expect([...card.querySelectorAll("label")].map((l) => l.dataset.custody)).toEqual(["ask", "vault", "broker"]);
    expect(card.querySelector("label[data-custody=vault] strong")!.textContent).toBe("폰에만 두기");
    expect(card.querySelector("label[data-custody=vault]")!.textContent).toContain("키는 폰 금고와 enclave에만 있습니다");
    expect(card.querySelector("label[data-custody=broker] strong")!.textContent).toBe("키 맡기기");
    expect(card.querySelector("label[data-custody=ask]")!.textContent).toContain("매번 묻기");
    pick(card, "vault");
    await vi.waitFor(() => expect(card.querySelector("#custody-default-out")!.textContent).toBe("저장했습니다: 폰에만 두기"));
    expect(f.sets).toEqual(["vault"]);
    expect(checked(card)).toEqual(["vault"]);
    expect(radio(card, "ask").disabled).toBe(false);
  });

  it("a failed save shows the error and keeps the previous value", async () => {
    const f = fakePrefs({ value: "ask", fail: new BrokerApiError(429, "too many requests") });
    const card = custodyDefaultCard(f.api);
    await vi.waitFor(() => expect(card.dataset.state).toBe("ready"));
    expect(checked(card)).toEqual(["ask"]);
    pick(card, "broker");
    await vi.waitFor(() => expect(card.querySelector("#custody-default-out")!.textContent).toBe("too many requests"));
    expect(f.sets).toEqual(["broker"]);
    expect(checked(card)).toEqual(["ask"]);
  });

  it("hidden when 'Entrust keys to broker' is off on this server; an older server without the route leaves the choices off", async () => {
    for (const info of [null, { ...ON, enabled: false }]) {
      const card = custodyDefaultCard(fakePrefs({ info }).api);
      await vi.waitFor(() => expect(card.dataset.state).toBe("off"));
      expect(card.hidden).toBe(true);
    }
    const old = custodyDefaultCard(fakePrefs({ value: null }).api);
    await vi.waitFor(() => expect(old.dataset.state).toBe("unsupported"));
    expect(old.querySelector("#custody-default-out")!.textContent).toBe("이 서버는 아직 기본 보관 방식을 지원하지 않습니다.");
    expect(radio(old, "broker").disabled).toBe(true);
  });

  it("English wording, no Korean", async () => {
    useLangForTest("en");
    const card = custodyDefaultCard(fakePrefs().api);
    await vi.waitFor(() => expect(card.dataset.state).toBe("ready"));
    expect(card.querySelector("h2")!.textContent).toBe("Default key custody");
    expect(card.textContent).toContain("Ask every time");
    expect(card.textContent).toContain("Keep keys on phone");
    expect(card.textContent).toContain("Entrust keys to broker");
    expect(card.textContent).not.toMatch(HANGUL);
  });

  it("HttpBrokerApi: GET and PUT /vault/preferences with the device token; 404 means an older server", async () => {
    const calls: { url: string; method: string; auth: string | null; body: string | null }[] = [];
    let status = 200;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, method: String(init.method), auth: new Headers(init.headers).get("Authorization"), body: (init.body as string | undefined) ?? null });
      if (status !== 200) return new Response(JSON.stringify({ error: "not found" }), { status });
      return new Response(JSON.stringify({ default_custody: init.method === "PUT" ? JSON.parse(String(init.body)).default_custody : "vault" }), { status: 200 });
    }) as unknown as typeof fetch;
    const api = new HttpBrokerApi("https://aid.test", () => "t".repeat(43), fetchImpl);
    expect(await api.defaultCustody()).toBe("vault");
    expect(await api.setDefaultCustody("broker")).toBe("broker");
    expect(calls.map((c) => [c.method, c.url, c.auth])).toEqual([
      ["GET", "https://aid.test/vault/preferences", `Bearer ${"t".repeat(43)}`],
      ["PUT", "https://aid.test/vault/preferences", `Bearer ${"t".repeat(43)}`],
    ]);
    expect(JSON.parse(calls[1]!.body!)).toEqual({ default_custody: "broker" });
    status = 404;
    expect(await api.defaultCustody()).toBeNull();
    await expect(api.setDefaultCustody("ask")).rejects.toBeInstanceOf(BrokerApiError);
  });
});
