"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import type { NotificationPreference } from "@multica/core/api";
import { Switch } from "@multica/ui/components/ui/switch";
import { Skeleton } from "@multica/ui/components/ui/skeleton";

const EVENT_LABELS: Record<string, { label: string; description: string }> = {
  mentioned: { label: "Mentions", description: "When someone @-mentions you in an issue or comment" },
  issue_assigned: { label: "Assigned to you", description: "When an issue is assigned to you" },
  unassigned: { label: "Unassigned", description: "When an issue you owned is reassigned away" },
  assignee_changed: { label: "Assignee changed", description: "When the assignee changes on an issue you follow" },
  status_changed: { label: "Status changed", description: "When the status changes on an issue you follow" },
  priority_changed: { label: "Priority changed", description: "When the priority changes on an issue you follow" },
  due_date_changed: { label: "Due date changed", description: "When the due date changes on an issue you follow" },
  new_comment: { label: "New comments", description: "When someone comments on an issue you follow" },
  reaction_added: { label: "Reactions", description: "When someone reacts to your comment or issue" },
  task_failed: { label: "Task failed", description: "When an agent task you started fails" },
};

function isIOS(): boolean {
  if (typeof navigator === "undefined") return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent);
}

function isStandalone(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia("(display-mode: standalone)").matches;
}

function urlBase64ToUint8Array(base64: string): ArrayBuffer {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  const buf = new ArrayBuffer(raw.length);
  const view = new Uint8Array(buf);
  for (let i = 0; i < raw.length; ++i) view[i] = raw.charCodeAt(i);
  return buf;
}

type DeviceState =
  | { kind: "loading" }
  | { kind: "unsupported"; reason: string }
  | { kind: "ios-needs-install" }
  | { kind: "server-disabled" }
  | { kind: "default" }
  | { kind: "denied" }
  | { kind: "subscribed"; endpoint: string }
  | { kind: "permitted-no-sub" };

export function NotificationsTab() {
  const qc = useQueryClient();
  const [device, setDevice] = useState<DeviceState>({ kind: "loading" });
  const [busy, setBusy] = useState(false);

  const { data: prefs, isPending } = useQuery({
    queryKey: ["notification-preferences"],
    queryFn: () => api.listNotificationPreferences(),
  });

  // Compute current device subscription state.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (typeof window === "undefined") return;
      if (!("serviceWorker" in navigator) || !("PushManager" in window) || typeof Notification === "undefined") {
        setDevice({ kind: "unsupported", reason: "This browser does not support web push notifications." });
        return;
      }
      if (isIOS() && !isStandalone()) {
        setDevice({ kind: "ios-needs-install" });
        return;
      }
      try {
        const { publicKey } = await api.getVAPIDPublicKey();
        if (cancelled) return;
        if (!publicKey) {
          setDevice({ kind: "server-disabled" });
          return;
        }
        const reg = await navigator.serviceWorker.ready;
        const existing = await reg.pushManager.getSubscription();
        if (cancelled) return;
        if (existing) {
          setDevice({ kind: "subscribed", endpoint: existing.endpoint });
          return;
        }
        if (Notification.permission === "denied") {
          setDevice({ kind: "denied" });
          return;
        }
        if (Notification.permission === "granted") {
          setDevice({ kind: "permitted-no-sub" });
          return;
        }
        setDevice({ kind: "default" });
      } catch (e) {
        if (cancelled) return;
        setDevice({
          kind: "unsupported",
          reason: e instanceof Error ? e.message : "Failed to query push state",
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function enable() {
    setBusy(true);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setDevice({ kind: permission === "denied" ? "denied" : "default" });
        if (permission === "denied") {
          toast.error("Notifications are blocked in your browser settings");
        }
        return;
      }
      const { publicKey } = await api.getVAPIDPublicKey();
      if (!publicKey) {
        setDevice({ kind: "server-disabled" });
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
      const json = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
        throw new Error("Browser returned an incomplete subscription");
      }
      await api.createPushSubscription({
        endpoint: json.endpoint,
        keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
      });
      setDevice({ kind: "subscribed", endpoint: json.endpoint });
      toast.success("Push notifications enabled on this device");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to enable notifications");
    } finally {
      setBusy(false);
    }
  }

  async function disable() {
    setBusy(true);
    try {
      const reg = await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();
      if (existing) {
        const endpoint = existing.endpoint;
        await existing.unsubscribe();
        try {
          await api.deletePushSubscription(endpoint);
        } catch {
          // Tell the server best-effort; it'll prune on next failed send.
        }
      }
      setDevice({ kind: Notification.permission === "granted" ? "permitted-no-sub" : "default" });
      toast.success("Push notifications disabled on this device");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to disable notifications");
    } finally {
      setBusy(false);
    }
  }

  async function togglePref(eventType: string, field: "in_app" | "push", value: boolean) {
    const previous = prefs ?? [];
    qc.setQueryData<NotificationPreference[]>(
      ["notification-preferences"],
      previous.map((p) => (p.event_type === eventType ? { ...p, [field]: value } : p))
    );
    try {
      await api.patchNotificationPreference({ event_type: eventType, [field]: value });
    } catch (e) {
      qc.setQueryData<NotificationPreference[]>(["notification-preferences"], previous);
      toast.error(e instanceof Error ? e.message : "Failed to update preference");
    }
  }

  return (
    <div className="space-y-8">
      <section className="space-y-3">
        <div>
          <h2 className="text-sm font-semibold">Push notifications</h2>
          <p className="text-sm text-muted-foreground">
            Get system-level notifications on this device when something needs your attention.
          </p>
        </div>
        <DeviceCard state={device} busy={busy} onEnable={enable} onDisable={disable} />
      </section>

      <section className="space-y-3">
        <div>
          <h2 className="text-sm font-semibold">What to notify me about</h2>
          <p className="text-sm text-muted-foreground">
            Toggles apply across all your devices. In-app notifications appear in the inbox; push delivers to devices where you've enabled it above.
          </p>
        </div>
        {isPending ? (
          <div className="space-y-2">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : (
          <PreferenceTable prefs={prefs ?? []} onToggle={togglePref} />
        )}
      </section>
    </div>
  );
}

function DeviceCard({
  state,
  busy,
  onEnable,
  onDisable,
}: {
  state: DeviceState;
  busy: boolean;
  onEnable: () => void;
  onDisable: () => void;
}) {
  if (state.kind === "loading") {
    return <Skeleton className="h-16 w-full" />;
  }
  if (state.kind === "unsupported") {
    return (
      <div className="rounded-md border border-border bg-muted/30 p-4 text-sm text-muted-foreground">
        {state.reason}
      </div>
    );
  }
  if (state.kind === "ios-needs-install") {
    return (
      <div className="rounded-md border border-border bg-muted/30 p-4 text-sm text-muted-foreground">
        On iOS, push notifications are only available after you "Add to Home Screen" — open this site in Safari, tap Share → Add to Home Screen, then open the app from the home screen and come back here.
      </div>
    );
  }
  if (state.kind === "server-disabled") {
    return (
      <div className="rounded-md border border-border bg-muted/30 p-4 text-sm text-muted-foreground">
        Push notifications are not configured on this server. Ask the administrator to set <code>VAPID_PUBLIC_KEY</code>, <code>VAPID_PRIVATE_KEY</code> and <code>VAPID_SUBJECT</code>.
      </div>
    );
  }
  if (state.kind === "denied") {
    return (
      <div className="rounded-md border border-border bg-muted/30 p-4 text-sm text-muted-foreground">
        Notifications are blocked for this site. Re-enable them in your browser site settings, then reload this page.
      </div>
    );
  }
  const enabled = state.kind === "subscribed";
  return (
    <div className="flex items-center justify-between rounded-md border border-border p-4">
      <div className="space-y-0.5">
        <div className="text-sm font-medium">Enable on this device</div>
        <div className="text-xs text-muted-foreground">
          {enabled ? "You'll get notifications even when the app is closed." : "Click the switch to allow notifications in your browser."}
        </div>
      </div>
      <Switch
        checked={enabled}
        disabled={busy}
        onCheckedChange={(next) => (next ? onEnable() : onDisable())}
        aria-label="Enable push notifications on this device"
      />
    </div>
  );
}

function PreferenceTable({
  prefs,
  onToggle,
}: {
  prefs: NotificationPreference[];
  onToggle: (eventType: string, field: "in_app" | "push", value: boolean) => void;
}) {
  return (
    <div className="overflow-hidden rounded-md border border-border">
      <div className="grid grid-cols-[1fr_auto_auto] gap-x-6 border-b border-border bg-muted/30 px-4 py-2 text-xs font-medium text-muted-foreground">
        <span>Event</span>
        <span className="w-16 text-center">In-app</span>
        <span className="w-16 text-center">Push</span>
      </div>
      <div className="divide-y divide-border">
        {prefs.map((pref) => {
          const meta = EVENT_LABELS[pref.event_type] ?? {
            label: pref.event_type,
            description: "",
          };
          return (
            <div key={pref.event_type} className="grid grid-cols-[1fr_auto_auto] items-center gap-x-6 px-4 py-3">
              <div>
                <div className="text-sm font-medium">{meta.label}</div>
                {meta.description ? (
                  <div className="text-xs text-muted-foreground">{meta.description}</div>
                ) : null}
              </div>
              <div className="flex w-16 justify-center">
                <Switch
                  checked={pref.in_app}
                  onCheckedChange={(v) => onToggle(pref.event_type, "in_app", v)}
                  aria-label={`In-app for ${meta.label}`}
                />
              </div>
              <div className="flex w-16 justify-center">
                <Switch
                  checked={pref.push}
                  onCheckedChange={(v) => onToggle(pref.event_type, "push", v)}
                  aria-label={`Push for ${meta.label}`}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
