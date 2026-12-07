import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let originalDatabaseUrl: string | undefined;
beforeAll(() => {
  originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = `file:${join(tmpdir(), `st-mobile-model-fixture-${randomUUID()}.db`)}`;
});

afterAll(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

function request(email: string, accountId?: string, body?: unknown): Request {
  const url = new URL("http://localhost/api/mobile/strategy-models");
  if (accountId) url.searchParams.set("accountId", accountId);
  return new Request(url, {
    method: body === undefined ? "GET" : "PUT",
    headers: { "x-authenticated-user-email": email, "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
}

async function setup() {
  const db = await import("../src/lib/db");
  const { resolveRequestUserFromEmail } = await import("../src/lib/request-user");
  const route = await import("../app/api/mobile/strategy-models/route");
  const email = `mobile-model-${randomUUID()}@example.com`;
  const userId = resolveRequestUserFromEmail(email).userId;
  const a = randomUUID(), b = randomUUID();
  for (const id of [a, b]) {
    db.upsertConnectedAccount({
      id, userId, broker: "alpaca", environment: "paper", accountNumber: id,
      label: id === a ? "Fixture A" : "Fixture B", isActive: id === a
    });
    db.setPolicy({ ...db.getPolicy(userId, id), llmModel: "__rotate__", redTeamLlmModel: "__rotate__", maxDailyOrders: 5 }, userId, id);
  }
  return { db, userId, route, a, b, email };
}

describe("mobile model settings round trip", () => {
  it("offers M4 without changing either account or running a model", async () => {
    const { db, userId, route, a, b, email } = await setup();
    db.upsertUserApiKey(userId, "openrouter", "sk-or-test-fixture-not-a-real-key");
    const start = await route.GET(request(email, a)).json();
    expect(start.catalog).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "minimax-m4", provider: "minimax", available: true }),
      expect.objectContaining({ id: "minimax-m3.1-flash", provider: "minimax" })
    ]));
    expect(start.settings.llmModel).toBe("__rotate__");
    const reply = await route.PUT(request(email, undefined, {
      accountId: a, expectedRevision: start.revision, patch: { llmModel: "minimax-m4" }
    }));
    expect(reply.status).toBe(200);
    expect((await reply.json()).settings.llmModel).toBe("minimax-m4");
    expect(db.getPolicy(userId, b).llmModel).toBe("__rotate__");
  });

  it("does not offer M4 as runnable through the Flash-only MiniMax CLI broker", async () => {
    const { db, userId, route, a, email } = await setup();
    db.upsertUserApiKey(userId, "openrouter", "sk-or-test-fixture-not-a-real-key");
    const { setUserSetting } = await import("../src/lib/db-settings");
    setUserSetting(userId, "llm_route_minimax", "code-cli");
    const start = await route.GET(request(email, a)).json();
    expect(start.catalog.find((row: { id: string }) => row.id === "minimax-m4")?.available).toBe(false);
    const reply = await route.PUT(request(email, undefined, {
      accountId: a, expectedRevision: start.revision, patch: { llmModel: "minimax-m4" }
    }));
    expect(reply.status).toBe(400);
    expect(db.getPolicy(userId, a).llmModel).toBe("__rotate__");
  });

  it("saves to the opening account only and returns committed team settings", async () => {
    const { db, userId, route, a, b, email } = await setup();
    const read = route.GET(request(email, a));
    expect(read.headers.get("cache-control")).toBe("private, no-store");
    const start = await read.json();
    expect(start.accountId).toBe(a);
    expect(start.settings.redTeamLlmModel).toBe("__rotate__");
    expect(start.catalog.length).toBeGreaterThan(0);
    expect(Object.keys(start.catalog[0]).sort()).toEqual(["available", "id", "label", "provider"]);
    db.setActiveConnectedAccount(b, userId);
    const reply = await route.PUT(request(email, undefined, {
      accountId: a, expectedRevision: start.revision,
      patch: { llmRotationMode: "thin-history", llmRotationModels: ["gpt-5.5", "gpt-5.5"], redTeamLlmModel: null }
    }));
    expect(reply.status).toBe(200);
    const saved = await reply.json();
    expect(saved.revision).not.toBe(start.revision);
    expect(saved.settings).toMatchObject({ llmRotationMode: "thin-history", llmRotationModels: ["gpt-5.5"], redTeamLlmModel: null });
    expect((await route.GET(request(email, a)).json()).settings).toEqual(saved.settings);
    expect(db.getPolicy(userId, b).llmRotationMode).toBeUndefined();
    expect(db.getPolicy(userId, b).redTeamLlmModel).toBe("__rotate__");
    expect(db.getPolicy(userId, a).redTeamLlmModel).toBeUndefined();
    expect(db.getPolicy(userId, a).maxDailyOrders).toBe(5);
    expect(db.getActiveConnectedAccount(userId)?.id).toBe(b);
  });

  it("does not bring back legacy model settings after clearing account overrides", async () => {
    const { db, userId, route, a, email } = await setup();
    const { setUserSetting } = await import("../src/lib/db-settings");
    const { DEFAULT_POLICY } = await import("../src/lib/defaults");
    db.setPolicy({
      ...db.getPolicy(userId, a), llmReasoningEffort: "high",
      llmFallbackModels: ["account-fallback"], llmRotationMode: "thin-history"
    }, userId, a);
    setUserSetting(userId, "policy", {
      llmReasoningEffort: "low", redTeamLlmModel: "legacy-reviewer",
      llmFallbackModels: ["legacy-fallback"], llmRotationMode: "random"
    });
    const before = await route.GET(request(email, a)).json();
    expect(before.settings).toMatchObject({
      llmReasoningEffort: "high", redTeamLlmModel: "__rotate__",
      llmFallbackModels: ["account-fallback"], llmRotationMode: "thin-history"
    });
    const response = await route.PUT(request(email, undefined, {
      accountId: a, expectedRevision: before.revision,
      patch: { llmReasoningEffort: null, redTeamLlmModel: null, llmFallbackModels: null, llmRotationMode: null }
    }));
    expect(response.status).toBe(200);
    const saved = await response.json();
    expect(saved.revision).not.toBe(before.revision);
    expect(saved.settings).toMatchObject({
      llmReasoningEffort: DEFAULT_POLICY.llmReasoningEffort, redTeamLlmModel: null,
      llmFallbackModels: null, llmRotationMode: null
    });
    expect((await route.GET(request(email, a)).json()).settings).toEqual(saved.settings);
  });

  it("rejects stale settings, foreign accounts, and non-model fields", async () => {
    const { db, userId, route, a, email } = await setup();
    const before = await route.GET(request(email, a)).json();
    const patch = { llmRotationMode: "random" };
    const login = `other-${randomUUID()}@example.com`;
    expect(route.GET(request(login, a)).status).toBe(404);
    expect((await route.PUT(request(login, undefined, { accountId: a, expectedRevision: before.revision, patch }))).status).toBe(404);
    expect((await route.PUT(request(email, undefined, {
      accountId: a, expectedRevision: before.revision, patch: { systemState: "active" }
    }))).status).toBe(400);
    db.setPolicy({ ...db.getPolicy(userId, a), llmRotationMode: "thin-history" }, userId, a);
    expect((await route.PUT(request(email, undefined, { accountId: a, expectedRevision: before.revision, patch }))).status).toBe(409);
    expect(db.getPolicy(userId, a).llmRotationMode).toBe("thin-history");
  });

  it("uses web validation for missing provider entitlement and invalid pool entries", async () => {
    const { route, a, email } = await setup();
    const before = await route.GET(request(email, a)).json();
    for (const patch of [{ llmModel: "gpt-5.5" }, { llmRotationModels: [""] }]) {
      const response = await route.PUT(request(email, undefined, { accountId: a, expectedRevision: before.revision, patch }));
      expect(response.status).toBe(400);
    }
    expect((await route.GET(request(email, a)).json()).revision).toBe(before.revision);
  });
});
