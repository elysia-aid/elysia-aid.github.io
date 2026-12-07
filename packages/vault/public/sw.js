// AID 금고 service worker: 푸시 알림만 처리한다. 오프라인 캐시는 두지 않는다
// (항상 서버에서 최신 금고 코드를 받는다. 캐시된 옛 코드가 남는 문제를 피한다).
// 푸시 페이로드는 신뢰하지 않고 표시하지도 않는다. 알림 문구는 고정이고, 내용은 앱을 열어 서버에서 다시 받는다.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  event.waitUntil(
    self.registration.showNotification("AID 금고", {
      body: "새 승인 요청이 있습니다. 열어서 내용을 확인하세요.",
      tag: "aid-approval",
      renotify: true,
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const own = wins.find((w) => new URL(w.url).origin === self.location.origin);
      if (own) {
        await own.focus();
        return own.navigate ? own.navigate("/#/") : undefined;
      }
      return self.clients.openWindow("/#/");
    })(),
  );
});
