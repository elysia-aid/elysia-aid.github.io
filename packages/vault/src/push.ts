/**
 * service worker 등록과 웹 푸시 구독.
 * 서버는 페이로드 없는 푸시만 보낸다(알림 문구는 sw.js에 고정). 구독 endpoint와 키만 서버에 보낸다.
 */
import type { PushSubscriptionBody } from "@elysia-aid/shared";
import type { VaultApi } from "./api.js";
import { unb64u } from "./b64.js";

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

export async function pushSubscriptionState(): Promise<"있음" | "없음" | "지원 안 함"> {
  if (!pushSupported()) return "지원 안 함";
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription()) ? "있음" : "없음";
}

export const pushSetupText: Record<PushSetup, string> = {
  subscribed: "알림을 켰습니다. 새 승인 요청이 오면 이 기기에 알림이 옵니다.",
  denied: "알림 권한이 거부되었습니다. 브라우저(앱) 설정에서 알림을 허용한 뒤 다시 누르세요.",
  unsupported: "이 브라우저는 웹 푸시를 지원하지 않습니다. 금고 앱을 직접 열어 확인하세요.",
  demo: "데모 모드: 서버가 없어 푸시를 구독하지 않습니다. 테스트 알림으로 확인하세요.",
};

/** 데모: 서버 푸시 대신 service worker로 같은 알림을 띄운다. */
export async function showTestNotification(): Promise<void> {
  const reg = await navigator.serviceWorker.ready;
  await reg.showNotification("AID 금고", {
    body: "새 승인 요청이 있습니다. 열어서 내용을 확인하세요. (테스트)",
    tag: "aid-approval",
    icon: "/icons/icon-192.png",
  });
}
