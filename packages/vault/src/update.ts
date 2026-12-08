/**
 * 새 버전 안내(#124 피드백 7). sw.js에는 빌드마다 commit이 새겨지므로(vite.config.ts swBuildStamp) 새 배포가 있으면 새 서비스 워커가 설치된다.
 * 새 워커는 스스로 켜지지 않고 기다린다(sw.js). 이 모듈은 기다리는 워커를 찾으면 "새 버전이 있습니다 — 새로고침" 띠를 보여 주고,
 * 누르면 워커에 skip-waiting을 보내고 제어가 넘어오면 새로고침한다.
 * PC 위임 화면은 그리기 전에 새 버전을 확인해 있으면 바로 적용한다(applyLatestBeforeRender). 같은 탭에서 한 번만(새로고침 반복 방지).
 * 서명·검사·저장과는 무관하다. 실패하면 조용히 넘어간다(지금 화면을 그대로 쓴다).
 */
import { t } from "./i18n/index.js";

/** 테스트에서 바꿔 넣는 부분 */
export interface UpdateEnv {
  container: Pick<ServiceWorkerContainer, "controller" | "addEventListener">;
  reload: () => void;
  /** 같은 탭에서 자동 적용을 한 번만 하도록 표시를 남기는 곳 */
  session: Pick<Storage, "getItem" | "setItem">;
  /** 적용 뒤 controllerchange가 오지 않을 때 새로고침까지 기다리는 시간(기본 5초) */
  fallbackMs?: number;
}

const AUTO_APPLIED_KEY = "aid-vault-auto-update";
const SKIP_WAITING = { type: "skip-waiting" } as const;

function defaultEnv(): UpdateEnv {
  return { container: navigator.serviceWorker, reload: () => location.reload(), session: sessionStorage };
}

/** 기다리는 워커를 켜고, 제어가 넘어오면 새로고침한다. 기다리는 워커가 없으면(이미 켜짐) 바로 새로고침한다 */
export function applyUpdate(reg: ServiceWorkerRegistration, env: UpdateEnv = defaultEnv()): void {
  const waiting = reg.waiting;
  if (!waiting) {
    env.reload();
    return;
  }
  let done = false;
  const once = () => {
    if (done) return;
    done = true;
    env.reload();
  };
  env.container.addEventListener("controllerchange", once);
  // 제어가 넘어왔다는 알림이 오지 않아도 멈춰 있지 않게 잠시 뒤 새로고침한다(화면 코드는 늘 네트워크에서 받는다)
  setTimeout(once, env.fallbackMs ?? 5_000);
  waiting.postMessage(SKIP_WAITING);
}

/**
 * 새 버전이 준비되면 onReady를 한 번 부른다. 이미 이 금고를 제어하는 워커가 있을 때만 "새 버전"이다
 * (처음 설치는 새 버전이 아니다). 설치 중인 워커는 installed가 되면 알린다.
 */
export function watchForUpdate(reg: ServiceWorkerRegistration, onReady: () => void, env: Pick<UpdateEnv, "container"> = defaultEnv()): void {
  let told = false;
  const tell = () => {
    if (told || !env.container.controller) return;
    told = true;
    onReady();
  };
  const track = (w: ServiceWorker | null) => {
    if (!w) return;
    if (w.state === "installed") tell();
    else w.addEventListener("statechange", () => w.state === "installed" && tell());
  };
  if (reg.waiting) tell();
  track(reg.installing);
  reg.addEventListener("updatefound", () => track(reg.installing));
}

/** 설치 중인 워커가 installed(또는 그 뒤 상태)가 될 때까지, 최대 ms 기다린다. 워커가 없으면 바로 끝난다 */
function installed(w: ServiceWorker | null, ms: number): Promise<void> {
  if (!w || w.state !== "installing") return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    w.addEventListener("statechange", () => {
      if (w.state !== "installing") {
        clearTimeout(timer);
        resolve();
      }
    });
  });
}

/** "새 버전이 있습니다 — 새로고침" 띠. 누르면 apply */
export function updateBand(apply: () => void): HTMLElement {
  const band = document.createElement("div");
  band.className = "update-band";
  band.id = "update-band";
  band.setAttribute("role", "status");
  const text = document.createElement("span");
  text.textContent = t("home.update.available");
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = t("home.update.reload");
  btn.addEventListener("click", () => {
    btn.disabled = true;
    apply();
  });
  band.append(text, btn);
  return band;
}

/** 띠를 공간 띠 바로 아래(없으면 body 맨 앞)에 한 번만 단다. 화면을 다시 그려도(#app 교체) 남는다 */
export function showUpdateBand(doc: Document, apply: () => void): void {
  if (doc.getElementById("update-band")) return;
  const band = updateBand(apply);
  const space = doc.querySelector("header.space");
  if (space) space.after(band);
  else doc.body.prepend(band);
}

/** 최대 ms 기다린다(네트워크가 멈춰도 화면을 그리게) */
function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))]);
}

/**
 * PC 위임 화면을 그리기 전에 부른다: 새 버전을 확인하고, 있으면 바로 적용한다(같은 탭에서 한 번만). 적용하면 true를 돌려주고,
 * 호출하는 쪽은 화면(지갑 연결·전송 버튼)을 그리지 않는다. 그래서 새로고침이 지갑 서명·전송 도중에 끼어들지 않는다(리뷰 1회차).
 * 확인은 모두 합쳐 timeoutMs 안에 끝낸다. 확인하지 못하면 false(지금 버전으로 그린다).
 */
export async function applyLatestBeforeRender(reg: ServiceWorkerRegistration | null, opts: { env?: UpdateEnv; timeoutMs?: number } = {}): Promise<boolean> {
  if (!reg) return false;
  const ms = opts.timeoutMs ?? 5_000;
  const started = Date.now();
  // 저장소 접근이 막힌 브라우저 등 어떤 예외든 지금 버전으로 그린다("확인 중"에 멈추지 않게, 리뷰 2회차)
  try {
    const env = opts.env ?? defaultEnv();
    await within(reg.update(), ms);
    // update()는 새 워커 설치가 시작되면 끝난다: 남은 시간 안에서 설치가 끝날 때까지 기다린다
    await installed(reg.installing, Math.max(0, ms - (Date.now() - started)));
    if (!reg.waiting || !env.container.controller || env.session.getItem(AUTO_APPLIED_KEY) === "1") return false;
    env.session.setItem(AUTO_APPLIED_KEY, "1");
    applyUpdate(reg, env);
    return true;
  } catch {
    return false;
  }
}

/** 앱 시작: 새 버전 띠를 걸고, 화면이 다시 보일 때마다 새 버전을 확인한다 */
export async function startUpdateWatch(reg: ServiceWorkerRegistration | null, opts: { env?: UpdateEnv; doc?: Document } = {}): Promise<void> {
  if (!reg) return;
  const env = opts.env ?? defaultEnv();
  const doc = opts.doc ?? document;
  const apply = () => applyUpdate(reg, env);
  watchForUpdate(reg, () => showUpdateBand(doc, apply), env);
  doc.addEventListener("visibilitychange", () => {
    if (doc.visibilityState === "visible") void reg.update().catch(() => undefined);
  });
}
