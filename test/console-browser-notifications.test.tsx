/** Browser Notifications (2026-12-17, owner directive):
 *
 *  The web console had server-side delivery channels only (iOS gets push).
 *  This adds an opt-in, device-local browser-notification surface for the
 *  console's own new-notification events — Notification API only, NO service
 *  worker (the PWA is removed by owner ruling and must NOT come back).
 *
 *  Pinned here:
 *   1. the whitelist covers the directive floor (pending_approval,
 *      kill_switch, price_alert) plus the remaining human-action kinds,
 *   2. pickBrowserNotifications fires only unseen, whitelisted, non-skipped rows,
 *   3. already-fired ids never fire twice (the no-double-fire guarantee),
 *   4. "skipped" rows (event type disabled server-side) never fire,
 *   5. rows processed while the tab is hidden stay unseen until a visible poll,
 *   6. the seen-id store caps at 200, and
 *   7. the Delivery card renders the opt-in row and the shell mounts the watcher.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { NotificationEvent } from "@/lib/types";
import {
  BROWSER_NOTIFICATION_EVENT_TYPES,
  isBrowserNotificationPref,
  pickBrowserNotifications,
  readBrowserNotificationPref,
  readSeenNotificationIds,
  storeBrowserNotificationPref,
  storeSeenNotificationIds
} from "../app/console/lib/browser-notifications";
import { DeliveryChannelsCard } from "../app/console/settings/delivery";

const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), "utf8");

let seq = 0;
function event(partial: Partial<NotificationEvent> & { type: NotificationEvent["type"] }): NotificationEvent {
  seq += 1;
  return {
    id: `evt-${seq}`,
    createdAt: "2026-12-17T15:00:00.000Z",
    title: `Alert ${seq}`,
    status: "sent",
    payload: {},
    ...partial
  };
}

describe("browser notifications — the whitelist covers the directive floor", () => {
  it("includes pending_approval, kill_switch and price_alert", () => {
    expect(BROWSER_NOTIFICATION_EVENT_TYPES.has("pending_approval")).toBe(true);
    expect(BROWSER_NOTIFICATION_EVENT_TYPES.has("kill_switch")).toBe(true);
    expect(BROWSER_NOTIFICATION_EVENT_TYPES.has("price_alert")).toBe(true);
  });

  it("stays away from infrastructure weather and routine fills", () => {
    // provider_degraded is rolled up in the Alerts Center precisely because it
    // is noise; a browser interrupt for it would buzz the desktop all day.
    expect(BROWSER_NOTIFICATION_EVENT_TYPES.has("provider_degraded")).toBe(false);
    expect(BROWSER_NOTIFICATION_EVENT_TYPES.has("fill")).toBe(false);
  });
});

describe("pickBrowserNotifications — which rows fire this poll", () => {
  it("fires new whitelisted rows and returns the grown seen set", () => {
    const rows = [
      event({ type: "pending_approval", title: "Buy AAPL awaiting approval" }),
      event({ type: "kill_switch", title: "Kill switch triggered" }),
      event({ type: "price_alert", title: "TSLA crossed above 250" })
    ];
    const picked = pickBrowserNotifications(rows, new Set(), true);
    expect(picked.fire.map((e) => e.type)).toEqual(["pending_approval", "kill_switch", "price_alert"]);
    expect(picked.seen).toHaveLength(3);
  });

  it("never fires an already-seen id (no double-fire)", () => {
    const rows = [event({ type: "pending_approval" }), event({ type: "kill_switch" })];
    const first = pickBrowserNotifications(rows, new Set(), true);
    expect(first.fire).toHaveLength(2);
    const second = pickBrowserNotifications(rows, new Set(first.seen), true);
    expect(second.fire).toHaveLength(0);
  });

  it("never fires 'skipped' rows — those are disabled event types", () => {
    const rows = [
      event({ type: "kill_switch", status: "skipped", error: "Notification type is disabled." }),
      event({ type: "pending_approval", status: "failed", error: "webhook 502" })
    ];
    const picked = pickBrowserNotifications(rows, new Set(), true);
    // skipped: suppressed. failed: the event WAS enabled — still surfaces.
    expect(picked.fire.map((e) => e.status)).toEqual(["failed"]);
  });

  it("ignores kinds outside the whitelist", () => {
    const rows = [event({ type: "fill" }), event({ type: "provider_degraded" })];
    const picked = pickBrowserNotifications(rows, new Set(), true);
    expect(picked.fire).toHaveLength(0);
    expect(picked.seen).toHaveLength(2);
  });

  it("while hidden, whitelisted rows stay unseen so the focus-resync poll fires them", () => {
    const rows = [event({ type: "kill_switch" })];
    const hidden = pickBrowserNotifications(rows, new Set(), false);
    expect(hidden.fire).toHaveLength(0);
    expect(hidden.seen).toHaveLength(0);
    const visible = pickBrowserNotifications(rows, new Set(hidden.seen), true);
    expect(visible.fire).toHaveLength(1);
  });

  it("fires oldest-first so the newest toast stacks on top", () => {
    const rows = [
      event({ type: "kill_switch", createdAt: "2026-12-17T16:00:00.000Z" }),
      event({ type: "pending_approval", createdAt: "2026-12-17T15:00:00.000Z" })
    ];
    const picked = pickBrowserNotifications(rows, new Set(), true);
    expect(picked.fire[0]!.type).toBe("pending_approval");
    expect(picked.fire[1]!.type).toBe("kill_switch");
  });
});

describe("device-local preference and seen-id stores", () => {
  it("the preference defaults to off and round-trips", () => {
    const backing = new Map<string, string>();
    let dispatched = 0;
    (globalThis as unknown as { window: unknown }).window = {
      localStorage: {
        getItem: (key: string) => backing.get(key) ?? null,
        setItem: (key: string, value: string) => void backing.set(key, value),
        removeItem: (key: string) => void backing.delete(key)
      },
      dispatchEvent: () => {
        dispatched += 1;
        return true;
      }
    };
    try {
      expect(readBrowserNotificationPref()).toBe("off");
      expect(isBrowserNotificationPref("on")).toBe(true);
      expect(isBrowserNotificationPref("yes")).toBe(false);
      storeBrowserNotificationPref("on");
      expect(backing.get("console:browserNotifications")).toBe("on");
      expect(readBrowserNotificationPref()).toBe("on");
      // The change event fires so other consumers (shell watcher, this row) re-sync.
      expect(dispatched).toBeGreaterThan(0);
    } finally {
      delete (globalThis as unknown as { window?: unknown }).window;
    }
  });

  it("seen ids persist and cap at 200, dropping the oldest", () => {
    const backing = new Map<string, string>();
    (globalThis as unknown as { window: unknown }).window = {
      localStorage: {
        getItem: (key: string) => backing.get(key) ?? null,
        setItem: (key: string, value: string) => void backing.set(key, value),
        removeItem: (key: string) => void backing.delete(key)
      },
      dispatchEvent: () => true
    };
    try {
      storeSeenNotificationIds(["oldest", ...Array.from({ length: 220 }, (_, i) => `id-${i}`), "newest"]);
      const stored = readSeenNotificationIds();
      expect(stored).toHaveLength(200);
      expect(stored[0]).not.toBe("oldest");
      expect(stored[stored.length - 1]).toBe("newest");
    } finally {
      delete (globalThis as unknown as { window?: unknown }).window;
    }
  });

  it("guards a corrupted seen store", () => {
    const backing = new Map<string, string>();
    (globalThis as unknown as { window: unknown }).window = {
      localStorage: {
        getItem: (key: string) => backing.get(key) ?? null,
        setItem: (key: string, value: string) => void backing.set(key, value),
        removeItem: (key: string) => void backing.delete(key)
      },
      dispatchEvent: () => true
    };
    try {
      backing.set("console:browserNotificationSeenIds", "not-json");
      expect(readSeenNotificationIds()).toEqual([]);
      backing.set("console:browserNotificationSeenIds", JSON.stringify(["ok", 42, null]));
      expect(readSeenNotificationIds()).toEqual(["ok"]);
    } finally {
      delete (globalThis as unknown as { window?: unknown }).window;
    }
  });
});

describe("the opt-in surface — Delivery card row + shell watcher", () => {
  it("the Delivery card renders the Browser Notifications row with its toggle", () => {
    // Static render runs outside a browser: a minimal window with a Notification
    // stub (permission "default", nothing stored) puts the row in its ordinary
    // off state, which is the copy a first-time visitor reads.
    const backing = new Map<string, string>();
    (globalThis as unknown as { window: unknown }).window = {
      localStorage: {
        getItem: (key: string) => backing.get(key) ?? null,
        setItem: (key: string, value: string) => void backing.set(key, value),
        removeItem: (key: string) => void backing.delete(key)
      },
      dispatchEvent: () => true,
      Notification: { permission: "default" }
    };
    try {
      const html = renderToStaticMarkup(<DeliveryChannelsCard />);
      expect(html).toContain("Browser Notifications");
      expect(html).toContain('aria-label="Browser Notifications"'); // Toggle
      expect(html).toContain("asks the browser for permission"); // off-state copy
    } finally {
      delete (globalThis as unknown as { window?: unknown }).window;
    }
  });

  it("degrades honestly on browsers without Notification support", () => {
    // No window at all (this node environment): the row must say so, not pretend.
    const html = renderToStaticMarkup(<DeliveryChannelsCard />);
    expect(html).toContain("does not support notifications");
  });

  it("the shell mounts the watcher on every console route", () => {
    const shell = read("app/console/components/shell.tsx");
    expect(shell).toContain("useBrowserNotifications(snapshot)");
  });

  it("no service worker and no manifest anywhere in the browser-notification path", () => {
    // Owner ruling: the PWA stays removed. The Notification API is used
    // directly in the existing client store — a sw.js/manifest regression
    // here would reintroduce it.
    const mod = read("app/console/lib/browser-notifications.ts");
    expect(mod).not.toMatch(/serviceWorker|navigator\.serviceWorker/i);
    expect(mod).not.toMatch(/manifest/i);
    expect(mod).toMatch(/new Notification\(/);
  });
});
