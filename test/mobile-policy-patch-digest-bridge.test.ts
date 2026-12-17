/**
 * policy.patch digest bridge (zc/4741-ios-parity-2) — the phone's Settings → Delivery
 * "Daily Watchlist Digest" toggle rides the SAME `policy.patch` mobile command the webhook
 * edit uses (no second write path), but the flag itself is deliberately NOT policy state:
 * `notification_prefs.watchlist_digest_enabled` is the only copy the daily digest reads
 * (watchlist-digest.ts → getNotifyPrefs; see the NotificationEventType vocabulary comment in
 * src/lib/types.ts).  The bridge contract pinned here:
 *
 *   - a boolean `notificationSettings.watchlistDigestEnabled` inside a policy.patch payload
 *     SUCCEEDS and lands in notification_prefs (the same setter the web's POST
 *     /api/notifications uses);
 *   - the key NEVER persists into policy.notificationSettings — a mirrored policy copy could
 *     drift from the flag the digest actually reads;
 *   - a mixed patch (webhookUrl + digest) writes both through their respective stores;
 *   - a non-boolean digest value is refused and changes nothing;
 *   - the audit row names the bridged field so the write is visible in Activity.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const originalDatabaseUrl = process.env.DATABASE_URL;

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-mobile-digest-bridge-${randomUUID()}.db`)}`;
});

afterAll(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

async function seedUser() {
  const { getPolicy, setPolicy } = await import("../src/lib/db");
  const userId = `digest-bridge-${randomUUID()}`;
  setPolicy({ ...getPolicy(userId) }, userId);
  return userId;
}

async function runPatch(userId: string, payload: Record<string, unknown>) {
  const { queueMobileCommand, processPendingMobileCommands, listMobileCommands } = await import(
    "../src/lib/mobile-api"
  );
  const { command } = queueMobileCommand({ userId, commandType: "policy.patch", payload });
  await processPendingMobileCommands({ limit: 5 });
  const finished = listMobileCommands({ userId }).find((item) => item.id === command.id);
  if (!finished) throw new Error("command vanished from the queue");
  return finished;
}

describe("policy.patch watchlistDigestEnabled bridge", () => {
  it("lands a digest toggle in notification_prefs and never in the policy blob", async () => {
    const { getNotifyPrefs, getPolicy } = await import("../src/lib/db");
    const userId = await seedUser();

    expect(getNotifyPrefs(userId).watchlistDigestEnabled).toBe(false);
    const finished = await runPatch(userId, {
      patch: { notificationSettings: { watchlistDigestEnabled: true } }
    });
    expect(finished.status).toBe("succeeded");

    // The flag the digest actually reads flipped.
    expect(getNotifyPrefs(userId).watchlistDigestEnabled).toBe(true);
    // The policy blob carries NO mirrored copy — the key must not exist on the stored settings.
    const settings = getPolicy(userId).notificationSettings as unknown as Record<string, unknown>;
    expect(Object.hasOwn(settings, "watchlistDigestEnabled")).toBe(false);
    // The webhook fields are untouched by a digest-only patch (default webhookUrl is "").
    expect(settings.webhookUrl).toBe("");
  });

  it("writes a mixed patch through both stores (webhook → policy, digest → prefs)", async () => {
    const { getNotifyPrefs, getPolicy } = await import("../src/lib/db");
    const userId = await seedUser();

    const finished = await runPatch(userId, {
      patch: {
        notificationSettings: { webhookUrl: "https://example.com/hook", watchlistDigestEnabled: false }
      }
    });
    expect(finished.status).toBe("succeeded");
    expect(getPolicy(userId).notificationSettings.webhookUrl).toBe("https://example.com/hook");
    expect(getNotifyPrefs(userId).watchlistDigestEnabled).toBe(false);

    // The stored policy JSON never grows a digest key even after a mixed patch.
    const stored = JSON.stringify(getPolicy(userId).notificationSettings);
    expect(stored).not.toContain("watchlistDigestEnabled");
  });

  it("refuses a non-boolean digest value and changes nothing", async () => {
    const { getNotifyPrefs, getPolicy } = await import("../src/lib/db");
    const userId = await seedUser();
    const before = JSON.stringify(getPolicy(userId).notificationSettings);

    // queueMobileCommand normalizes the payload at queue time — the refusal surfaces there.
    const { queueMobileCommand } = await import("../src/lib/mobile-api");
    expect(() =>
      queueMobileCommand({
        userId,
        commandType: "policy.patch",
        payload: { patch: { notificationSettings: { watchlistDigestEnabled: "yes" } } }
      })
    ).toThrow(/watchlistDigestEnabled must be true or false/);
    expect(getNotifyPrefs(userId).watchlistDigestEnabled).toBe(false);
    expect(JSON.stringify(getPolicy(userId).notificationSettings)).toBe(before);
  });

  it("names the bridged field in the audit row", async () => {
    const { getDb } = await import("../src/lib/db");
    const userId = await seedUser();
    await runPatch(userId, { patch: { notificationSettings: { watchlistDigestEnabled: true } } });
    const rows = getDb()
      .prepare("SELECT payload FROM audit_events WHERE kind = 'mobile_policy_patch' AND user_id = ? ORDER BY rowid DESC")
      .all(userId) as Array<{ payload: string }>;
    expect(rows.length).toBeGreaterThan(0);
    const latest = JSON.parse(rows[0]!.payload) as { bridgedFields?: string[]; fields?: string[] };
    expect(latest.bridgedFields).toEqual(["notificationSettings.watchlistDigestEnabled"]);
    expect(latest.fields).toEqual(["notificationSettings"]);
  });
});
