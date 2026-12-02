import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let prior: string | undefined;
let directory: string;
beforeAll(() => {
  prior = process.env.DATABASE_URL;
  directory = mkdtempSync(join(tmpdir(), "st-mobile-alert-events-"));
  process.env.DATABASE_URL = `file:${join(directory, "fixture.db")}`;
});
afterAll(() => {
  if (prior === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = prior;
  if (directory) rmSync(directory, { recursive: true, force: true });
});

function request(email?: string, body?: unknown) {
  const headers = new Headers({ "content-type": "application/json" });
  if (email) headers.set("x-authenticated-user-email", email);
  return new Request("http://localhost/api/mobile/notification-events", {
    method: body === undefined ? "GET" : "PUT",
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

async function setup() {
  const route = await import("../app/api/mobile/notification-events/route");
  const db = await import("../src/lib/db");
  const { resolveRequestUserFromEmail } = await import("../src/lib/request-user");
  const email = `fixture-${randomUUID()}@example.com`;
  return { route, db, email, userId: resolveRequestUserFromEmail(email).userId };
}

describe("mobile notification event filters", () => {
  it("writes one user-wide event patch without overwriting other settings or unknown event IDs", async () => {
    const { route, db, email, userId } = await setup();
    const channels = { webhookUrl: "https://example.com/test-fixture", enabledEvents: ["fill", "future_event", "watchlist_digest"] };
    db.setUserSetting(userId, "policy", { notificationSettings: channels, maxDailyOrders: 7 }, { auditPolicyChange: false });
    for (const isActive of [true, false]) {
      const id = randomUUID();
      db.upsertConnectedAccount({
        id, userId, broker: "alpaca", environment: "paper", accountNumber: id, label: id, isActive
      });
    }
    const account = db.getActiveConnectedAccount(userId);
    const read = route.GET(request(email));
    expect(read.headers.get("cache-control")).toBe("private, no-store");
    const before = await read.json();
    expect(before.events).toContainEqual({ id: "fill", label: expect.any(String), enabled: true });
    expect(before.events.some((event: { id: string }) => event.id === "watchlist_digest")).toBe(false);
    expect(JSON.stringify(before)).not.toContain(channels.webhookUrl);
    const changes = [{ id: "fill", enabled: false }, { id: "block", enabled: true }];
    const reply = await route.PUT(request(email, { expectedRevision: before.revision, changes }));
    expect(reply.status).toBe(200);
    const receipt = await reply.json();
    expect(receipt.revision).not.toBe(before.revision);
    expect(await route.GET(request(email)).json()).toEqual(receipt);
    expect(db.getUserSetting(userId, "policy", {})).toMatchObject({
      maxDailyOrders: 7,
      notificationSettings: { webhookUrl: channels.webhookUrl, enabledEvents: ["future_event", "watchlist_digest", "block"] }
    });
    expect(db.getActiveConnectedAccount(userId)?.id).toBe(account?.id);
    for (const connected of db.listConnectedAccounts(userId)) {
      expect(db.getPolicy(userId, connected.id).notificationSettings.enabledEvents)
        .toEqual(["future_event", "watchlist_digest", "block"]);
    }
  });

  it("rejects another login’s revision and a stale revision without replacing server edits", async () => {
    const { route, db, email, userId } = await setup();
    const other = await setup();
    const before = await route.GET(request(email)).json();
    const changes = [{ id: "fill", enabled: false }];
    expect((await route.PUT(request(other.email, { expectedRevision: before.revision, changes }))).status).toBe(409);
    db.setUserSetting(userId, "policy", { notificationSettings: { enabledEvents: ["future_event"] } }, { auditPolicyChange: false });
    expect((await route.PUT(request(email, { expectedRevision: before.revision, changes }))).status).toBe(409);
    expect(db.getUserSetting(userId, "policy", {})).toEqual({ notificationSettings: { enabledEvents: ["future_event"] } });
  });

  it("requires production identity and rejects non-filter fields, duplicate edits and delivery-only events", async () => {
    const { route, email } = await setup();
    const bootstrap = process.env.DB_BOOTSTRAP;
    try {
      // Exercise the production identity fence without opening a production DB.
      process.env.DB_BOOTSTRAP = "live";
      expect(route.GET(request()).status).toBe(401);
      expect((await route.PUT(request(undefined, {}))).status).toBe(401);
    } finally {
      if (bootstrap === undefined) delete process.env.DB_BOOTSTRAP;
      else process.env.DB_BOOTSTRAP = bootstrap;
    }
    const before = await route.GET(request(email)).json();
    const enabled = { id: "fill", enabled: true };
    for (const bad of [
      { changes: [enabled], accountId: "unrelated" },
      { changes: [enabled, { ...enabled, enabled: false }] },
      { changes: [{ id: "watchlist_digest", enabled: true }] },
      { changes: [{ ...enabled, webhookUrl: "https://example.com" }] }
    ]) {
      const response = await route.PUT(request(email, { expectedRevision: before.revision, ...bad }));
      expect(response.status).toBe(400);
    }
  });
});
