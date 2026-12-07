import { describe, expect, it } from "vitest";
import { applyLatestBeforeRender, applyUpdate, showUpdateBand, startUpdateWatch, watchForUpdate, type UpdateEnv } from "../src/update.js";

/**
 * 새 버전 안내(#124). 실제 서비스 워커 대신 같은 모양의 대역(EventTarget)으로 상태 변화를 흉내 낸다.
 */
class FakeWorker extends EventTarget {
  messages: unknown[] = [];
  constructor(public state: ServiceWorkerState) {
    super();
  }
  postMessage(m: unknown) {
    this.messages.push(m);
  }
  to(state: ServiceWorkerState) {
    this.state = state;
    this.dispatchEvent(new Event("statechange"));
  }
}

class FakeReg extends EventTarget {
  waiting: FakeWorker | null = null;
  installing: FakeWorker | null = null;
  updates = 0;
  onUpdate: () => void = () => {};
  async update() {
    this.updates++;
    this.onUpdate();
    return this;
  }
  /** 새 워커가 설치되기 시작함 */
  found(w: FakeWorker) {
    this.installing = w;
    this.dispatchEvent(new Event("updatefound"));
  }
}

function env(controller: boolean): UpdateEnv & { reloads: number; container: EventTarget & { controller: unknown }; store: Map<string, string> } {
  const container = Object.assign(new EventTarget(), { controller: controller ? {} : null });
  const store = new Map<string, string>();
  const e = {
    container,
    reloads: 0,
    store,
    reload: () => void e.reloads++,
    session: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
  };
  return e as unknown as ReturnType<typeof env>;
}

const asReg = (r: FakeReg) => r as unknown as ServiceWorkerRegistration;

function freshDoc(): Document {
  const doc = document.implementation.createHTMLDocument("t");
  const band = doc.createElement("header");
  band.className = "space";
  doc.body.append(band, doc.createElement("main"));
  return doc;
}

describe("new version band (#124)", () => {
  it("기다리는 새 워커가 있고 이미 제어 중인 워커가 있으면 알린다(처음 설치는 알리지 않는다)", () => {
    const reg = new FakeReg();
    reg.waiting = new FakeWorker("installed");
    let told = 0;
    watchForUpdate(asReg(reg), () => told++, env(true));
    expect(told).toBe(1);
    let firstInstall = 0;
    watchForUpdate(asReg(reg), () => firstInstall++, env(false));
    expect(firstInstall).toBe(0);
  });

  it("앱을 연 뒤 새 버전이 설치되면(updatefound → installed) 한 번만 알린다", () => {
    const reg = new FakeReg();
    let told = 0;
    watchForUpdate(asReg(reg), () => told++, env(true));
    const w = new FakeWorker("installing");
    reg.found(w);
    expect(told).toBe(0);
    w.to("installed");
    expect(told).toBe(1);
    w.to("installed");
    expect(told).toBe(1);
  });

  it("띠의 새로고침: 기다리는 워커에 skip-waiting을 보내고, 제어가 넘어오면 한 번 새로고침한다", () => {
    const reg = new FakeReg();
    const w = new FakeWorker("installed");
    reg.waiting = w;
    const e = env(true);
    const doc = freshDoc();
    showUpdateBand(doc, () => applyUpdate(asReg(reg), e));
    showUpdateBand(doc, () => applyUpdate(asReg(reg), e));
    const bands = doc.querySelectorAll("#update-band");
    expect(bands).toHaveLength(1);
    // 공간 띠 바로 아래에 붙어 #app을 다시 그려도 남는다
    expect(doc.querySelector("header.space")!.nextElementSibling?.id).toBe("update-band");
    expect(bands[0]!.textContent).toContain("새 버전이 있습니다");
    const btn = bands[0]!.querySelector("button")!;
    expect(btn.textContent).toBe("새로고침");
    btn.click();
    expect(btn.disabled).toBe(true);
    expect(w.messages).toEqual([{ type: "skip-waiting" }]);
    expect(e.reloads).toBe(0);
    e.container.dispatchEvent(new Event("controllerchange"));
    e.container.dispatchEvent(new Event("controllerchange"));
    expect(e.reloads).toBe(1);
  });

  it("기다리는 워커가 이미 없으면(다른 탭이 켬) 바로 새로고침한다", () => {
    const e = env(true);
    applyUpdate(asReg(new FakeReg()), e);
    expect(e.reloads).toBe(1);
  });

  it("일반 화면: 시작할 때 띠를 걸고, 화면이 다시 보이면 새 버전을 확인한다", async () => {
    const reg = new FakeReg();
    reg.waiting = new FakeWorker("installed");
    const doc = freshDoc();
    const e = env(true);
    await startUpdateWatch(asReg(reg), { env: e, doc });
    expect(doc.getElementById("update-band")).not.toBeNull();
    expect(e.reloads).toBe(0);
    expect(reg.updates).toBe(0);
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(reg.updates).toBe(doc.visibilityState === "visible" ? 1 : 0);
  });

  it("PC 위임 화면: 그리기 전에 최신을 확인하고, 새 버전이면 true(화면을 그리지 않음)와 함께 적용한다(같은 탭에서 한 번만)", async () => {
    const reg = new FakeReg();
    const w = new FakeWorker("installing");
    reg.onUpdate = () => {
      reg.installing = w;
      setTimeout(() => {
        reg.installing = null;
        reg.waiting = w;
        w.to("installed");
      }, 5);
    };
    const e = env(true);
    // 확인이 끝나기 전에는 결과가 없다: main.ts는 그동안 지갑 버튼 없는 "확인 중" 화면만 둔다
    let settled = false;
    const p = applyLatestBeforeRender(asReg(reg), { env: e, timeoutMs: 1_000 }).then((v) => ((settled = true), v));
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(await p).toBe(true);
    expect(reg.updates).toBe(1);
    expect(w.messages).toEqual([{ type: "skip-waiting" }]);
    e.container.dispatchEvent(new Event("controllerchange"));
    expect(e.reloads).toBe(1);

    // 새로고침 뒤에도 워커가 여전히 기다리면(적용 실패) 다시 자동 적용하지 않는다(false → 그대로 그리고 띠로 알린다)
    const reg2 = new FakeReg();
    reg2.waiting = new FakeWorker("installed");
    expect(await applyLatestBeforeRender(asReg(reg2), { env: e, timeoutMs: 10 })).toBe(false);
    expect(reg2.waiting.messages).toEqual([]);
  });

  it("PC 위임 화면: 새 버전이 없거나, 처음 설치(제어 워커 없음)거나, 확인이 멈추면 false(지금 버전으로 그린다)", async () => {
    const e = env(false);
    expect(await applyLatestBeforeRender(asReg(new FakeReg()), { env: e, timeoutMs: 10 })).toBe(false);
    const reg = new FakeReg();
    reg.waiting = new FakeWorker("installed");
    expect(await applyLatestBeforeRender(asReg(reg), { env: e, timeoutMs: 10 })).toBe(false);
    expect(reg.waiting.messages).toEqual([]);
    expect(e.reloads).toBe(0);
    // update()가 끝나지 않아도 정해진 시간 안에 끝난다
    const stuck = new FakeReg();
    stuck.update = () => new Promise(() => {});
    const t0 = Date.now();
    expect(await applyLatestBeforeRender(asReg(stuck), { env: env(true), timeoutMs: 30 })).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1_000);
    // update()가 실패해도 false
    const failing = new FakeReg();
    failing.update = async () => {
      throw new Error("offline");
    };
    expect(await applyLatestBeforeRender(asReg(failing), { env: env(true), timeoutMs: 30 })).toBe(false);
    // 저장소 접근이 막혀도 false(“확인 중”에 멈추지 않는다)
    const blocked = new FakeReg();
    blocked.waiting = new FakeWorker("installed");
    const be = env(true);
    be.session = { getItem: () => { throw new DOMException("denied", "SecurityError"); }, setItem: () => {} };
    expect(await applyLatestBeforeRender(asReg(blocked), { env: be, timeoutMs: 30 })).toBe(false);
  });

  it("적용 뒤 제어가 넘어왔다는 알림이 오지 않아도 잠시 뒤 한 번 새로고침한다", async () => {
    const reg = new FakeReg();
    reg.waiting = new FakeWorker("installed");
    const e = env(true);
    e.fallbackMs = 10;
    applyUpdate(asReg(reg), e);
    expect(e.reloads).toBe(0);
    await new Promise((r) => setTimeout(r, 40));
    expect(e.reloads).toBe(1);
  });

  it("서비스 워커가 없으면(지원 안 함·등록 실패) 아무것도 하지 않는다", async () => {
    await expect(startUpdateWatch(null)).resolves.toBeUndefined();
    await expect(applyLatestBeforeRender(null)).resolves.toBe(false);
  });
});
