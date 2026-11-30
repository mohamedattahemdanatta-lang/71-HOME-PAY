/* 71 HOME — Offline-First iOS/Android PWA Service Worker with Web Push */
const CACHE_NAME = "71home-pwa-v3-19";
const PRECACHE_URLS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./icons/apple-touch-icon-180.png",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-512-maskable.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS.map((u) => new Request(u, { cache: "reload" }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function matchAppShell() {
  return (
    (await caches.match("./", { ignoreSearch: true })) ||
    (await caches.match("./index.html", { ignoreSearch: true }))
  );
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // CRITICAL: Never cache or intercept live API requests
  if (url.pathname.startsWith("/api/")) return;

  if (event.request.mode === "navigate") {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          if (res && res.status === 200) {
            const copy1 = res.clone();
            const copy2 = res.clone();
            caches.open(CACHE_NAME).then((c) => {
              c.put("./", copy1);
              c.put("./index.html", copy2);
            });
          }
          return res;
        })
        .catch(() => matchAppShell())
    );
    return;
  }

  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(event.request, copy));
        }
        return res;
      });
    })
  );
});

self.addEventListener("push", (event) => {
  let data = {
    title: "Building Bills",
    body: "You have a new building bill or payment alert.",
    url: "./#alerts",
    tag: "home71-alert",
    badgeCount: 1
  };

  try {
    if (event.data) {
      const parsed = event.data.json();
      if (parsed && typeof parsed === "object") {
        data = { ...data, ...parsed };
      }
    }
  } catch (e) {
    try {
      const txt = event.data ? event.data.text() : "";
      if (txt) data.body = txt;
    } catch (e2) {}
  }

  const options = {
    body: data.body,
    icon: data.icon || "./icons/icon-192.png",
    badge: "./icons/icon-192.png",
    tag: data.tag || "home71-alert",
    renotify: true,
    vibrate: [200, 100, 200],
    data: { url: data.url || "./#alerts" }
  };

  event.waitUntil(
    (async () => {
      await self.registration.showNotification(data.title || "71 HOME", options);
      try {
        const rawBadge = Number(data.badgeCount);
        if (Number.isFinite(rawBadge) && rawBadge <= 0) {
          if (self.navigator && typeof self.navigator.clearAppBadge === "function") {
            await self.navigator.clearAppBadge();
          }
        } else if (self.navigator && typeof self.navigator.setAppBadge === "function") {
          await self.navigator.setAppBadge(Math.max(1, Number.isFinite(rawBadge) ? rawBadge : 1));
        }
      } catch (e) {}
    })()
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || "./#alerts";

  event.waitUntil(
    (async () => {

      const allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of allClients) {
        if ("focus" in client) {
          await client.focus();
          client.postMessage({ type: "BAYTBILLS_OPEN_URL", url: targetUrl });
          return;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })()
  );
});
