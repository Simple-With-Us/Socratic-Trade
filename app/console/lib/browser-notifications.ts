"use client";

/** Browser Notifications — the console's only IN-TAB notification surface.
 *
 *  Server-side delivery channels (ntfy/pushover/webhook/email/SMS, iOS APNs)
 *  reach you when the app is CLOSED. This module covers the opposite case: the
 *  console tab is open on a desktop browser and you want attention-worthy
 *  events to pop a Notification instead of only incrementing the bell badge.
 *
 *  Mechanics, deliberately boring:
 *   - The preference is DEVICE-LOCAL (localStorage, "off" by default) — the
 *     same pattern as useConsoleFont. It is NOT a server setting and never
 *     ships to other browsers.
 *   - The shell mounts useBrowserNotifications on every console route. It
 *     watches the SAME polled snapshot rows the Alerts Center already reads
 *     (snapshot.notifications) — no extra fetch, no service worker (the PWA is
 *     removed by owner ruling and must NOT come back), Notification API only.
 *   - Fires ONLY while Notification.permission === "granted" AND the tab is
 *     visible. While the tab is hidden the console already pauses polling, so
 *     rows that land in a focus-resync fire right after you return — they are
 *     events this device never saw.
 *   - Never double-fires: seen ids are tracked in-memory per page load AND
 *     persisted (capped), and the FIRST snapshot observed after mount (or
 *     after enabling) seeds the seen set silently — a fresh page load or a
 *     fresh enable never sprays the existing backlog.
 *   - "skipped" rows never fire: the server records a skipped row when an
 *     event type is DISABLED in Event notifications, so notifying about it
 *     would contradict the owner's own channel config.
 *   - Unsupported browsers degrade to a disabled toggle with an honest hint;
 *     every Notification construction is try-guarded so a permissions race can
 *     never break the console. */

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { DashboardSnapshot } from "../../dashboard-types";
import { formatNotificationDisplay } from "@/lib/dashboard-ui";
import { inScopeNotificationEvents } from "@/lib/notification-history";
import type { NotificationEvent, NotificationEventType } from "@/lib/types";
import { activeConnectedAccount } from "./derive";
import { ALERTS_CENTER_HREF } from "../components/notification-inbox";

/** The event kinds that pop a browser notification. The directive floor is
 *  pending_approval / kill_switch / price_alert; run_failed and budget_alert
 *  round it out to the Alerts Center's human-action items. Infrastructure
 *  weather (provider_degraded, entitlement advisories…) deliberately stays
 *  Alerts-Center-only so a degraded provider lane does not buzz the desktop —
 *  extend this set only when a kind really deserves an interrupt. */
export const BROWSER_NOTIFICATION_EVENT_TYPES: ReadonlySet<NotificationEventType> = new Set([
  "pending_approval",
  "kill_switch",
  "price_alert",
  "run_failed",
  "budget_alert"
]);

export type BrowserNotificationPref = "on" | "off";

const PREF_KEY = "console:browserNotifications";
const SEEN_KEY = "console:browserNotificationSeenIds";
const CHANGE_EVENT = "console:browserNotificationsChange";
const SEEN_ID_LIMIT = 200;

/** Dispatched after a browser notification click; the shell hook turns it
 *  into a client-side navigation to the Alerts Center. */
export const OPEN_ALERTS_CENTER_EVENT = "console:openAlertsCenter";

/* ── Support / permission ──────────────────────────────────────────────────── */

export function browserNotificationsSupported(): boolean {
  return typeof window !== "undefined" && "Notification" in window;
}

/** "unsupported" when Notification is absent; otherwise the granted state after
 *  asking. Exported (only) for the Delivery card's enable flow. */
export async function requestBrowserNotificationPermission(): Promise<NotificationPermission | "unsupported"> {
  if (!browserNotificationsSupported()) return "unsupported";
  try {
    return await Notification.requestPermission();
  } catch {
    // Safari throws on a repeated prompt; report the current state honestly.
    return Notification.permission;
  }
}

/* ── Device-local preference (same pattern as useConsoleFont) ─────────────── */

export function isBrowserNotificationPref(value: unknown): value is BrowserNotificationPref {
  return value === "on" || value === "off";
}

export function readBrowserNotificationPref(): BrowserNotificationPref {
  if (typeof window === "undefined") return "off";
  try {
    return isBrowserNotificationPref(window.localStorage.getItem(PREF_KEY)) ? "on" : "off";
  } catch {
    return "off";
  }
}

export function storeBrowserNotificationPref(pref: BrowserNotificationPref): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PREF_KEY, pref);
  } catch {
    /* private mode etc. — preference still applies for this session */
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

/** Subscribe to device-local preference + permission changes — used by the
 *  Delivery card's row so every rendering of it stays honest. Returns the
 *  unsubscribe function. */
export function subscribeBrowserNotifications(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    // key === null means the whole store was cleared — the pref reset with it.
    if (event.key === null || event.key === PREF_KEY) listener();
  };
  window.addEventListener(CHANGE_EVENT, listener);
  window.addEventListener("storage", onStorage);
  if (browserNotificationsSupported()) {
    const target = Notification as unknown as EventTarget;
    const onPermissionChange = () => listener();
    target.addEventListener("permissionchange", onPermissionChange);
    return () => {
      window.removeEventListener(CHANGE_EVENT, listener);
      window.removeEventListener("storage", onStorage);
      target.removeEventListener("permissionchange", onPermissionChange);
    };
  }
  return () => {
    window.removeEventListener(CHANGE_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

/* ── Seen-id tracking (the no-double-fire guarantee) ──────────────────────── */

export function readSeenNotificationIds(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(SEEN_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
}

export function storeSeenNotificationIds(ids: string[]): void {
  if (typeof window === "undefined") return;
  try {
    // Newest-last fire order means the newest ids sit at the END of the array;
    // cap from the front so the cap always drops the OLDEST ids.
    window.localStorage.setItem(SEEN_KEY, JSON.stringify(ids.slice(-SEEN_ID_LIMIT)));
  } catch {
    /* best-effort — the in-memory set still guards this page load */
  }
}

/* ── The pure decision: which rows fire this poll ─────────────────────────── */

export interface PickBrowserNotificationsResult {
  /** Rows to notify about, oldest first (so the newest toast lands on top). */
  fire: NotificationEvent[];
  /** seen ids INCLUDING everything fired this poll — persist this. */
  seen: string[];
}

/** Exported (only) for direct unit testing — see test/console-browser-notifications.test.ts.
 *
 *  `fireNow` is the tab-visibility gate (`document.visibilityState === "visible"`
 *  at the call site). When false, whitelisted rows stay UNSEEN so the
 *  visibility-resync poll — which the data layer runs the moment the tab
 *  returns — fires them then; they are events this device never surfaced. */
export function pickBrowserNotifications(
  events: NotificationEvent[],
  seenIds: ReadonlySet<string>,
  fireNow: boolean
): PickBrowserNotificationsResult {
  const seen = new Set(seenIds);
  const fire: NotificationEvent[] = [];
  for (const event of events) {
    if (seen.has(event.id)) continue;
    // skipped = the server refused delivery (event type disabled / suppressed) —
    // notifying would contradict the owner's Event notifications config.
    if (event.status === "skipped") {
      seen.add(event.id);
      continue;
    }
    if (!BROWSER_NOTIFICATION_EVENT_TYPES.has(event.type)) {
      // Never fireable this session — mark seen so the set stays small.
      seen.add(event.id);
      continue;
    }
    if (!fireNow) continue;
    seen.add(event.id);
    fire.push(event);
  }
  // Oldest first: notifications stack, so the newest event ends up topmost.
  fire.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  return { fire, seen: [...seen] };
}

/** Shared text for a notification row — the SAME title/detail wording the
 *  Alerts Center renders (formatNotificationDisplay), so a browser toast never
 *  names an event differently from the list it links to. Exported (only) for
 *  direct unit testing. */
export function browserNotificationBody(
  event: NotificationEvent,
  symbolMetaBySymbol: DashboardSnapshot["symbolMetaBySymbol"]
): { title: string; body: string } {
  const display = formatNotificationDisplay(event, symbolMetaBySymbol);
  const detail = display.detail.length > 300 ? `${display.detail.slice(0, 297)}…` : display.detail;
  return { title: display.title, body: detail };
}

function showBrowserNotification(event: NotificationEvent, symbolMetaBySymbol: DashboardSnapshot["symbolMetaBySymbol"]): void {
  const { title, body } = browserNotificationBody(event, symbolMetaBySymbol);
  const notification = new Notification(title, {
    body,
    // One tag per event id: a retried poll can never stack the same alert.
    tag: `console-notification-${event.id}`,
    icon: "/icon.png"
  });
  notification.onclick = () => {
    try {
      window.focus();
    } catch {
      /* a blocked focus() must not break the click */
    }
    window.dispatchEvent(new Event(OPEN_ALERTS_CENTER_EVENT));
  };
}

/* ── The shell hook ────────────────────────────────────────────────────────── */

export interface BrowserNotificationsState {
  supported: boolean;
  /** The device-local preference, synced across consumers and tabs. */
  enabled: boolean;
  /** The browser's actual permission ("default" | "granted" | "denied"); null unsupported. */
  permission: NotificationPermission | null;
}

/** Subscribes to the device-local preference and, while it is on + granted +
 *  the tab is visible, pops a Notification for every new attention-worthy row
 *  in the console's own polled snapshot. Mounted once, in the shell.
 *  Exported for the shell and for tests; not for ad-hoc mounting elsewhere. */
export function useBrowserNotifications(snapshot: DashboardSnapshot | null): BrowserNotificationsState {
  const supported = browserNotificationsSupported();
  const [enabled, setEnabledState] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission | null>(supported ? Notification.permission : null);
  const router = useRouter();

  // In-memory seen set for THIS page load; seeded from persisted ids so a
  // reload cannot re-fire rows that are still at the head of the ledger.
  const seenIdsRef = useRef<Set<string>>(new Set(readSeenNotificationIds()));
  // The first snapshot observed while active seeds silently (no backlog spray).
  const seededRef = useRef(false);

  const syncPref = useCallback(() => {
    setEnabledState(readBrowserNotificationPref() === "on");
    if (supported) setPermission(Notification.permission);
  }, [supported]);

  useEffect(() => {
    syncPref();
    window.addEventListener(CHANGE_EVENT, syncPref);
    window.addEventListener("storage", syncPref);
    // Chrome/Safari fire permissionchange when the user flips the site toggle;
    // it is not in the standard NotificationEventMap, hence the narrow cast.
    let onPermissionChange: (() => void) | null = null;
    if (supported) {
      const notificationTarget = Notification as unknown as EventTarget;
      onPermissionChange = () => setPermission(Notification.permission);
      notificationTarget.addEventListener("permissionchange", onPermissionChange);
    }
    return () => {
      window.removeEventListener(CHANGE_EVENT, syncPref);
      window.removeEventListener("storage", syncPref);
      if (onPermissionChange) {
        (Notification as unknown as EventTarget).removeEventListener("permissionchange", onPermissionChange);
      }
    };
  }, [syncPref, supported]);

  // Notification click → Alerts Center. A custom event keeps this decoupled:
  // showBrowserNotification has no router access outside React.
  useEffect(() => {
    const open = () => router.push(ALERTS_CENTER_HREF);
    window.addEventListener(OPEN_ALERTS_CENTER_EVENT, open);
    return () => window.removeEventListener(OPEN_ALERTS_CENTER_EVENT, open);
  }, [router]);

  // The poll watcher: runs on every snapshot identity change (each fetch mints
  // a fresh object), which is exactly the console's 15s cadence + SSE-triggered
  // refreshes + focus resyncs.
  useEffect(() => {
    if (!enabled || permission !== "granted" || !snapshot) return;
    const activeAccountId = activeConnectedAccount(snapshot)?.id;
    const events = inScopeNotificationEvents(snapshot.notifications ?? [], activeAccountId);
    if (!seededRef.current) {
      seededRef.current = true;
      for (const event of events) seenIdsRef.current.add(event.id);
      storeSeenNotificationIds([...seenIdsRef.current]);
      return;
    }
    const fireNow = typeof document === "undefined" || document.visibilityState === "visible";
    const picked = pickBrowserNotifications(events, seenIdsRef.current, fireNow);
    seenIdsRef.current = new Set(picked.seen);
    storeSeenNotificationIds(picked.seen);
    for (const event of picked.fire) {
      try {
        showBrowserNotification(event, snapshot.symbolMetaBySymbol);
      } catch {
        // A permissions race (granted → revoked between polls) or a blocked
        // constructor is never worth breaking the console over.
      }
    }
  }, [enabled, permission, snapshot]);

  return { supported, enabled, permission };
}
