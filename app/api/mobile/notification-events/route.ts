import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { jsonError, parseRequestJson, resolveRequestUserIdOrApiError } from "@/lib/api-error";
import { NOTIFICATION_EVENT_TYPE_LABELS } from "@/lib/dashboard-ui";
import { invalidateDashboardSnapshotCache } from "@/lib/dashboard-snapshot-cache";
import { audit, getDb, getNotifyPrefs, getUserSetting, setUserSetting } from "@/lib/db";
import { peekPolicy } from "@/lib/db-profiles";
import { DEFAULT_POLICY } from "@/lib/defaults";
import { enforceRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { NOTIFICATION_EVENT_TYPES } from "@/lib/types";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const editable = NOTIFICATION_EVENT_TYPES.filter((id) => id !== "watchlist_digest");
const update = z.object({
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  changes: z.array(z.object({ id: z.enum(editable), enabled: z.boolean() }).strict()).min(1).max(editable.length)
}).strict();
const headers = { "Cache-Control": "private, no-store" };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function current(userId: string) {
  const policy = record(getUserSetting<unknown>(userId, "policy", {}));
  const stored = record(policy.notificationSettings);
  const settings = Object.hasOwn(policy, "notificationSettings")
    ? { ...DEFAULT_POLICY.notificationSettings, ...stored }
    : peekPolicy(userId).notificationSettings;
  const rawEvents: unknown = settings.enabledEvents;
  const enabled = Array.isArray(rawEvents)
    ? rawEvents.filter((id): id is string => typeof id === "string")
    : DEFAULT_POLICY.notificationSettings.enabledEvents;
  return { policy, settings, enabled };
}

function receipt(userId: string, enabled: readonly string[]) {
  return {
    revision: createHash("sha256").update(JSON.stringify([userId, [...new Set(enabled)].sort()])).digest("hex"),
    events: editable.map((id) => ({ id, label: NOTIFICATION_EVENT_TYPE_LABELS[id], enabled: enabled.includes(id) })),
    // Additive (zc/4741-ios-parity-2): the Settings → Delivery daily-digest switch, mirrored from
    // the web's delivery card. `watchlist_digest` stays OUT of `events` on purpose — the member
    // exists in the event vocabulary for label consistency, but its on/off is the separate
    // notification_prefs flag (src/lib/types.ts comment), not an event toggle. The write path is
    // the policy.patch bridge (normalizePolicyPatch → applyPolicyPatch → setNotifyPrefs), so the
    // phone never gains a second delivery write path. An older phone ignores the extra key.
    watchlistDigestEnabled: getNotifyPrefs(userId).watchlistDigestEnabled === true
  };
}

export function GET(request: Request) {
  const userId = resolveRequestUserIdOrApiError(request);
  if (userId instanceof Response) return userId;
  return NextResponse.json(receipt(userId, current(userId).enabled), { headers });
}

export async function PUT(request: Request) {
  const userId = resolveRequestUserIdOrApiError(request);
  if (userId instanceof Response) return userId;
  const limited = enforceRateLimit(userId, "policy/write", RATE_LIMITS.settingsWrite);
  if (limited) return limited;
  const body = await parseRequestJson(request);
  if (!body.ok) return body.response;
  const checked = update.safeParse(body.body);
  if (!checked.success || new Set(checked.data.changes.map(({ id }) => id)).size !== checked.data.changes.length) {
    return jsonError(400, "invalid_notification_events", "Choose valid notification events.");
  }
  const { expectedRevision, changes } = checked.data;
  // Reserve the writer before reading the revision so WAL cannot invalidate the snapshot during an upgrade.
  return getDb().transaction(() => {
    const { policy, settings, enabled } = current(userId);
    const before = receipt(userId, enabled);
    if (before.revision !== expectedRevision) {
      return jsonError(409, "stale_notification_events", "These notification preferences changed. Reload before saving again.");
    }
    const next = new Set(enabled);
    for (const { id, enabled } of changes) {
      if (enabled) next.add(id);
      else next.delete(id);
    }
    const result = receipt(userId, [...next]);
    if (result.revision !== before.revision) {
      // Save only the user policy field; don't seed or touch any broker-account strategy.
      // Audit the small event patch, never another preference such as a legacy webhook URL.
      setUserSetting(userId, "policy", {
        ...policy, notificationSettings: { ...settings, enabledEvents: [...next] }
      }, { auditPolicyChange: false });
      audit("policy_change", { key: "notificationSettings.enabledEvents", changes }, userId);
      invalidateDashboardSnapshotCache(userId);
    }
    return NextResponse.json(result, { headers });
  }).immediate();
}
