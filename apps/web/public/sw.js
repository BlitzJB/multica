/* global self, caches, fetch, URL, Response */
// Multica PWA service worker.
// Strategy:
//   - Never touch API / WebSocket / auth / uploads — those are auth-scoped and dynamic.
//   - Cache-first for hashed Next.js build assets (/_next/static/*) and /icons/*.
//   - Network-first for navigations, falling back to /offline when the network is down.
//   - Bypass everything else.
//
// On logout the app clears caches via `caches.keys()` so per-user data does not leak
// between sessions on the same device.

const VERSION = "v1";
const STATIC_CACHE = `multica-static-${VERSION}`;
const SHELL_CACHE = `multica-shell-${VERSION}`;
const OFFLINE_URL = "/offline";

const NEVER_CACHE_PREFIXES = ["/api/", "/ws", "/auth/", "/uploads/"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.add(OFFLINE_URL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k !== STATIC_CACHE && k !== SHELL_CACHE)
          .map((k) => caches.delete(k))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
  if (event.data === "CLEAR_CACHES") {
    event.waitUntil(
      caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
    );
  }
});

function shouldBypass(url) {
  if (url.origin !== self.location.origin) return true;
  return NEVER_CACHE_PREFIXES.some((p) => url.pathname.startsWith(p));
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (shouldBypass(url)) return;

  // Hashed static build output: cache-first, immutable.
  if (url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/icons/")) {
    event.respondWith(
      caches.open(STATIC_CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone());
        return res;
      })
    );
    return;
  }

  // HTML navigations: network-first, fallback to offline page.
  if (req.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          return await fetch(req);
        } catch {
          const cache = await caches.open(SHELL_CACHE);
          const offline = await cache.match(OFFLINE_URL);
          return offline ?? new Response("Offline", { status: 503 });
        }
      })()
    );
    return;
  }
});

// --- Web Push -----------------------------------------------------------
// Backend payloads are { title, body, url, tag, icon } JSON. We render a
// notification, and on click focus an existing client at the URL or open a
// new one. `pushsubscriptionchange` re-subscribes with the cached VAPID key
// so resubscription survives browser-initiated key rotation.

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { title: event.data ? event.data.text() : "Multica" };
  }
  const title = payload.title || "Multica";
  const options = {
    body: payload.body || "",
    icon: payload.icon || "/icons/icon-192.png",
    badge: "/icons/icon-192.png",
    tag: payload.tag,
    data: { url: payload.url || "/" },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetURL = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of all) {
        try {
          const clientURL = new URL(client.url);
          const targetAbs = new URL(targetURL, self.location.origin);
          if (clientURL.origin === targetAbs.origin) {
            await client.focus();
            if ("navigate" in client) await client.navigate(targetAbs.href);
            return;
          }
        } catch {}
      }
      if (self.clients.openWindow) await self.clients.openWindow(targetURL);
    })()
  );
});

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const res = await fetch("/api/push/vapid-public-key");
        if (!res.ok) return;
        const { publicKey } = await res.json();
        if (!publicKey) return;
        const sub = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        });
        // Best-effort POST. If the user is signed out the auth check rejects
        // it; the in-page subscription manager retries on next app load.
        await fetch("/api/push/subscriptions", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(sub),
        });
      } catch {}
    })()
  );
});

function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; ++i) out[i] = raw.charCodeAt(i);
  return out;
}
