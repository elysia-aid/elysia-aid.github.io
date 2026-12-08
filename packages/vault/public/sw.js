// AID 금고 service worker: 푸시 알림만 처리한다. 오프라인 캐시는 두지 않는다
// (항상 서버에서 최신 금고 코드를 받는다. 캐시된 옛 코드가 남는 문제를 피한다).
// 푸시 페이로드는 신뢰하지 않고 표시하지도 않는다. 알림 문구는 고정이고, 내용은 앱을 열어 서버에서 다시 받는다.
//
// 새 버전 안내(#124): 빌드할 때 아래 값이 commit으로 바뀐다(vite.config.ts swBuildStamp). 새 배포가 있으면 sw.js 내용이 달라져
// 새 워커가 설치되고, 열려 있는 금고 화면이 "새 버전이 있습니다 — 새로고침" 띠를 보여 준다. 새 워커는 스스로 켜지지 않고
// 사용자가 띠를 누를 때(skip-waiting 메시지) 켜진다. 처음 설치는 기다리는 워커가 없으므로 바로 켜진다.
const VAULT_BUILD = "__VAULT_BUILD__";
self.addEventListener("install", () => {});
self.addEventListener("message", (event) => {
  // 같은 출처의 금고 화면만 이 워커에 메시지를 보낼 수 있다
  if (event.data && event.data.type === "skip-waiting") self.skipWaiting();
});
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

// 알림 문구(#134): 기본은 영어, 금고 설정에서 한국어를 고른 기기만 한국어. 금고 화면이 Cache 저장소에 언어 한 줄("en"/"ko")을
// 적어 둔다(src/i18n/index.ts syncServiceWorkerLang, 같은 이름). 다른 값이거나 읽지 못하면 영어. 두 언어의 뜻은 같다.
const NOTIFY_TEXT = {
  en: { title: "AID Vault", body: "You have a new approval request. Open it to review the details." },
  ko: { title: "AID 금고", body: "새 승인 요청이 있습니다. 열어서 내용을 확인하세요." },
};
async function notifyLang() {
  try {
    const c = await caches.open("aid-pref");
    const r = await c.match("/__aid_lang");
    const v = r ? (await r.text()).trim() : "";
    return v === "ko" ? "ko" : "en";
  } catch {
    return "en";
  }
}

self.addEventListener("push", (event) => {
  event.waitUntil(
    (async () => {
      const text = NOTIFY_TEXT[await notifyLang()];
      await self.registration.showNotification(text.title, {
        body: text.body,
        tag: "aid-approval",
        renotify: true,
        icon: "/icons/icon-192.png",
        badge: "/icons/icon-192.png",
      });
    })(),
  );
});

// 알림을 누르면 기다리는 승인으로 바로 간다(#123). 페이로드가 없으므로 어느 요청인지는 금고가 #/pending에서 서버 목록을 받아 정한다
// (1건이면 그 화면, 여러 건이면 목록, 0건이면 홈). 금고는 사이트 루트("/")에서만 돈다(Pages도 조직 루트 사이트).
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const own = wins.find((w) => new URL(w.url).origin === self.location.origin);
      if (own) {
        await own.focus();
        // 이미 열려 있어도 같은 동작(대기 목록을 다시 받아 그 화면으로)
        return own.navigate ? own.navigate(new URL("/#/pending", self.location.origin).href) : undefined;
      }
      return self.clients.openWindow("/#/pending");
    })(),
  );
});
