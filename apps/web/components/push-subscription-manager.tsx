"use client";

// Background SW push-subscription sync.
// Runs on every authenticated app load: if the browser has a current
// subscription, POST it to the backend (idempotent upsert keeps last_seen_at
// fresh and re-creates the row if the device was un-pruned). If the user has
// already granted Notification permission and there's no subscription, this
// component re-subscribes silently. We never call requestPermission() here —
// that's the Settings tab's job, where the click is a real user gesture.

import { useEffect } from "react";
import { useAuthStore } from "@multica/core/auth";
import { api } from "@multica/core/api";

const NEVER_CACHE_DEV = process.env.NODE_ENV !== "production";

function urlBase64ToUint8Array(base64: string): ArrayBuffer {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  const buf = new ArrayBuffer(raw.length);
  const view = new Uint8Array(buf);
  for (let i = 0; i < raw.length; ++i) view[i] = raw.charCodeAt(i);
  return buf;
}

export function PushSubscriptionManager() {
  const userId = useAuthStore((s) => s.user?.id);

  useEffect(() => {
    if (NEVER_CACHE_DEV) return; // SW is only registered in production builds.
    if (!userId) return;
    if (typeof window === "undefined") return;
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) return;
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;

    let cancelled = false;

    (async () => {
      try {
        const reg = await navigator.serviceWorker.ready;
        let sub = await reg.pushManager.getSubscription();
        if (!sub) {
          const { publicKey } = await api.getVAPIDPublicKey();
          if (!publicKey) return; // Push not configured on this deployment.
          sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(publicKey),
          });
        }
        if (cancelled) return;
        const json = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
        if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) return;
        await api.createPushSubscription({
          endpoint: json.endpoint,
          keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
        });
      } catch {
        // Best-effort: any failure here (e.g. transient network, push not
        // configured server-side) just means the next app load will retry.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [userId]);

  return null;
}
