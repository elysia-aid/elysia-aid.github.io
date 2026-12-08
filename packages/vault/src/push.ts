/**
 * service worker 등록과 웹 푸시 구독.
 * 서버는 페이로드 없는 푸시만 보낸다(알림 문구는 sw.js에 고정). 구독 endpoint와 키만 서버에 보낸다.
 */
import type { PushSubscriptionBody } from "@elysia-aid/shared";
import type { VaultApi } from "./api.js";
import { unb64u } from "./b64.js";
import { t } from "./i18n/index.js";

export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!("serviceWorker" in navigator)) return null;
  try {
    return await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" });
  } catch {
    return null;
  }
}

export function notificationState(): NotificationPermission | "unsupported" {
  return "Notification" in window ? Notification.permission : "unsupported";
}

export async function askNotificationPermission(): Promise<NotificationPermission | "unsupported"> {
  if (!("Notification" in window)) return "unsupported";
  return Notification.requestPermission();
}

function pushSupported(): boolean {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

const sameKey = (a: ArrayBuffer | null, b: Uint8Array): boolean => {
  if (!a || a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a);
  return x.every((v, i) => v === b[i]);
};

/** 현재 구독을 서버 키로 맞추고(키가 바뀌었으면 다시 구독) 서버에 보낸다. 권한은 이미 있어야 한다. */
async function syncSubscription(api: VaultApi, reg: ServiceWorkerRegistration, publicKey: string): Promise<void> {
  const key = unb64u(publicKey);
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub.options.applicationServerKey, key)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api.pushSubscription(sub.toJSON() as PushSubscriptionBody);
}

export type PushSetup = "subscribed" | "denied" | "unsupported" | "demo";

/** "알림 켜기" 버튼: 권한 요청 → 서버 키로 구독 → 서버에 등록. 사용자 제스처 안에서 불러야 한다. */
export async function enablePush(api: VaultApi): Promise<PushSetup> {
  if (!pushSupported()) return "unsupported";
  const perm = await Notification.requestPermission();
  if (perm !== "granted") return "denied";
  const publicKey = await api.pushKey();
  if (!publicKey) return "demo";
  await syncSubscription(api, await navigator.serviceWorker.ready, publicKey);
  return "subscribed";
}

/**
 * 앱을 열 때: 권한이 이미 있으면 구독을 서버와 다시 맞춘다(구독 갱신, 서버 키 변경, 재연결 대비).
 * 권한을 묻지 않고, 실패해도 조용히 넘어간다.
 */
export async function resyncPush(api: VaultApi): Promise<boolean> {
  if (!pushSupported() || Notification.permission !== "granted") return false;
  try {
    const publicKey = await api.pushKey();
    if (!publicKey) return false;
    await syncSubscription(api, await navigator.serviceWorker.ready, publicKey);
    return true;
  } catch {
    return false;
  }
}

export type PushSubscriptionCode = "yes" | "no" | "unsupported";

/** 이 기기의 푸시 구독 상태(코드). 화면 판단은 이 값으로 한다 */
export async function pushSubscriptionCode(): Promise<PushSubscriptionCode> {
  if (!pushSupported()) return "unsupported";
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription()) ? "yes" : "no";
}

/** 표시용 글자(지금 언어). 판단에는 pushSubscriptionCode()를 쓴다 */
export function pushSubscriptionLabel(code: PushSubscriptionCode): string {
  return code === "yes" ? t("home.push.subYes") : code === "no" ? t("home.push.subNo") : t("home.push.subUnsupported");
}

/** 표시용 글자(지금 언어: 한국어면 "있음"/"없음"/"지원 안 함"). 예전 호출자 호환용 */
export async function pushSubscriptionState(): Promise<string> {
  return pushSubscriptionLabel(await pushSubscriptionCode());
}

/** 알림 켜기 결과 문구. 화면을 그릴 때 지금 언어로 읽는다(키마다 getter) */
export const pushSetupText: Readonly<Record<PushSetup, string>> = {
  get subscribed() {
    return t("home.push.subscribed");
  },
  get denied() {
    return t("home.push.denied");
  },
  get unsupported() {
    return t("home.push.unsupported");
  },
  get demo() {
    return t("home.push.demo");
  },
};

/** 데모: 서버 푸시 대신 service worker로 같은 알림을 띄운다. */
export async function showTestNotification(): Promise<void> {
  const reg = await navigator.serviceWorker.ready;
  await reg.showNotification(t("home.title"), {
    body: t("home.push.testBody"),
    tag: "aid-approval",
    icon: "/icons/icon-192.png",
  });
}
