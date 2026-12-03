/**
 * ST-4692 final review, settings worker (findings settings-contract-1 and settings-contract-2, the
 * save part).  Shared web and iOS settings contract (OWNER-RULINGS-2026-12-02 items 6-7):
 *
 *   settings-contract-1: a save reports as a `duplicate` exactly what a run would serve as ONE
 *   member (the runner's own model identity, lead decision D4): a vendor prefix, a dot or a dash
 *   between two digits, a letter-case variant, two hand-typed spellings of one offered row.  Before,
 *   such a pair was stored twice, counted as two models on screen and run as one, silently.
 *
 *   settings-contract-2: a named fallback entry over 64 characters stored before this change (main
 *   had no per-entry check) no longer blocks every later edit of that list: on resend it is dropped
 *   and reported as `legacy_entry`, the save succeeds and the audit row records it.  A NEW
 *   over-length entry is still refused, and the 400 names it (cut to 64 characters with "...").
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeEach(() => {
  vi.resetModules();
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-st-4692-final-settings-${randomUUID()}.db`)}`;
});

function webPut(body: Record<string, unknown>): Request {
  return new Request("http://localhost/api/policy", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

function mobileRequest(email: string, accountId?: string, body?: unknown): Request {
  const url = new URL("http://localhost/api/mobile/strategy-models");
  if (accountId) url.searchParams.set("accountId", accountId);
  return new Request(url, {
    method: body === undefined ? "GET" : "PUT",
    headers: { "x-authenticated-user-email": email, "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
}

/** One phone user with one connected account, both teams drawing from a set. */
async function mobileSetup() {
  const db = await import("../src/lib/db");
  const { resolveRequestUserFromEmail } = await import("../src/lib/request-user");
  const route = await import("../app/api/mobile/strategy-models/route");
  const email = `final-settings-${randomUUID()}@example.com`;
  const userId = resolveRequestUserFromEmail(email).userId;
  const accountId = randomUUID();
  db.upsertConnectedAccount({ id: accountId, userId, broker: "alpaca", environment: "paper", accountNumber: accountId, label: "Final", isActive: true });
  db.setPolicy({ ...db.getPolicy(userId, accountId), llmModel: "__rotate__", redTeamLlmModel: "__rotate__" }, userId, accountId);
  const save = async (patch: Record<string, unknown>) => {
    const { revision } = await route.GET(mobileRequest(email, accountId)).json();
    return route.PUT(mobileRequest(email, undefined, { accountId, expectedRevision: revision, patch }));
  };
  return { db, userId, accountId, save };
}

async function droppedAudits(userId: string): Promise<Array<{ accountId: string | null; payload: Record<string, unknown> }>> {
  const { getDb } = await import("../src/lib/db");
  const rows = getDb()
    .prepare("SELECT payload, connected_account_id FROM audit_events WHERE kind = ? AND user_id = ? ORDER BY rowid ASC")
    .all("policy_model_entries_dropped", userId) as Array<{ payload: string; connected_account_id: string | null }>;
  return rows.map((row) => ({ accountId: row.connected_account_id, payload: JSON.parse(row.payload) as Record<string, unknown> }));
}

describe("settings-contract-1: a save's duplicate check uses the run's own model identity", () => {
  it("every catalog display slug, offered or retired, is its own id (the save key compares offered rows and own ids directly)", async () => {
    const { LLM_MODEL_CATALOG, RETIRED_LLM_MODEL_CATALOG } = await import("../src/lib/llm-model-catalog");
    const { ownModelId } = await import("../src/lib/model-own-id");
    for (const row of [...LLM_MODEL_CATALOG, ...RETIRED_LLM_MODEL_CATALOG]) expect(ownModelId(row.displaySlug), row.displaySlug).toBe(row.displaySlug);
  });

  it("reports a pair the run would serve as one member as a duplicate, and the saved list then runs one member per entry", async () => {
    const { normalizeRotationModelSelection, rotationSetSelection, servableSetMemberIds } = await import("../src/lib/model-rotation-selection");
    const cases: Array<{ sent: string[]; value: string[]; duplicates: string[] }> = [
      // The vendor prefix is not part of a model's own id.
      { sent: ["my-lab/model-a", "other-lab/model-a"], value: ["my-lab/model-a"], duplicates: ["other-lab/model-a"] },
      { sent: ["my-lab/model-a", "model-a", "MY-LAB/MODEL-A"], value: ["my-lab/model-a"], duplicates: ["model-a", "MY-LAB/MODEL-A"] },
      // Lead decision D14: a dot or a dash between two digits is one model.
      { sent: ["mistral-foo-1.2", "mistral-foo-1-2"], value: ["mistral-foo-1.2"], duplicates: ["mistral-foo-1-2"] },
      // The same, typed by hand (contract item 4: clients write the custom: form).
      { sent: ["custom:my-lab/model-a", "custom:other-lab/model-a"], value: ["custom:my-lab/model-a"], duplicates: ["custom:other-lab/model-a"] },
      { sent: ["custom:deepseek/deepseek-zz-9", "custom:deepseek-zz-9"], value: ["custom:deepseek/deepseek-zz-9"], duplicates: ["custom:deepseek-zz-9"] },
      { sent: ["custom:mistral-foo-1.2", "custom:mistral-foo-1-2"], value: ["custom:mistral-foo-1.2"], duplicates: ["custom:mistral-foo-1-2"] },
      // Hand-typed spellings of one offered row (an alias follows the owner's migration, D3): the
      // run serves all three as that row.
      {
        sent: ["custom:gemini-flash-latest", "custom:gemini-3.5-flash", "custom:gemini-4-hydrogen"],
        value: ["custom:gemini-flash-latest"],
        duplicates: ["custom:gemini-3.5-flash", "custom:gemini-4-hydrogen"]
      }
    ];
    for (const { sent, value, duplicates } of cases) {
      const reported: string[] = [];
      expect(normalizeRotationModelSelection("llmRotationModels", sent, reported), sent.join(" + ")).toEqual({ ok: true, value });
      expect(reported, sent.join(" + ")).toEqual(duplicates);
      // What is saved is what runs: one served member per stored entry, nothing collapsed.
      expect(servableSetMemberIds(value)).toHaveLength(value.length);
      const run = rotationSetSelection(value);
      expect(run.catalog.length + run.custom.length).toBe(value.length);
      expect(run.ignored).toEqual([]);
    }
  });

  it("keeps different models apart, and still stores a bare id and its custom: copy as two entries (contract fixture d)", async () => {
    const { normalizeRotationModelSelection } = await import("../src/lib/model-rotation-selection");
    for (const sent of [
      ["my-lab/model-a", "my-lab/model-b"],
      ["gpt-6-luna", "gemini-4-hydrogen"],
      // A custom sibling of a catalog model is its own model (D4).
      ["claude-3-5-sonnet-20241022", "claude-sonnet-latest"],
      ["custom:claude-3-5-sonnet-20241022", "custom:claude-sonnet-latest"],
      ["my-lab/model-a", "custom:my-lab/model-a"]
    ]) {
      const reported: string[] = [];
      const out = normalizeRotationModelSelection("redTeamRotationModels", sent, reported);
      expect(out.ok && out.value, sent.join(" + ")).toEqual(sent);
      expect(reported, sent.join(" + ")).toEqual([]);
    }
  });

  it("both routes answer the repeat in droppedEntries and write one audit row", async () => {
    const web = await import("../app/api/policy/route");
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    const webReply = await web.PUT(webPut({ llmRotationModels: ["my-lab/model-a", "other-lab/model-a", "gpt-6-luna"] }));
    expect(webReply.status).toBe(200);
    const webBody = await webReply.json();
    const webExpected = [{ field: "llmRotationModels", entry: "other-lab/model-a", reason: "duplicate" }];
    expect(webBody.droppedEntries).toEqual(webExpected);
    expect(getPolicy(DEFAULT_REQUEST_USER_ID).llmRotationModels).toEqual(["my-lab/model-a", "gpt-6-luna"]);
    expect((await droppedAudits(DEFAULT_REQUEST_USER_ID)).map((row) => row.payload)).toEqual([
      { fields: ["llmRotationModels"], dropped: webExpected, total: 1 }
    ]);

    const phone = await mobileSetup();
    const phoneReply = await phone.save({ redTeamRotationModels: ["custom:mistral-foo-1.2", "custom:mistral-foo-1-2", "gpt-6-luna"] });
    expect(phoneReply.status).toBe(200);
    const receipt = await phoneReply.json();
    const phoneExpected = [{ field: "redTeamRotationModels", entry: "custom:mistral-foo-1-2", reason: "duplicate" }];
    expect(receipt.droppedEntries).toEqual(phoneExpected);
    expect(receipt.settings.redTeamRotationModels).toEqual(["custom:mistral-foo-1.2", "gpt-6-luna"]);
    expect(await droppedAudits(phone.userId)).toEqual([
      { accountId: phone.accountId, payload: { fields: ["redTeamRotationModels"], dropped: phoneExpected, total: 1 } }
    ]);
  });
});

describe("settings-contract-2 (save): a stored over-length named fallback never blocks an edit of its list", () => {
  /** 70 characters, every one a model-id character, as main's free-text fallback field could store. */
  const LONG = `some-lab/${"m".repeat(61)}`;
  const LONG_REPORTED = `${LONG.slice(0, 61)}...`;

  it("the refusal of a NEW over-length entry names it, cut to 64 characters", async () => {
    const { fallbackModelEntryError } = await import("../src/lib/model-rotation-selection");
    expect(LONG).toHaveLength(70);
    expect(fallbackModelEntryError("llmFallbackModels", LONG)).toBe(
      `Green Team Fallback Models: "${LONG_REPORTED}" is too long (each entry must be a model ID of at most 64 characters).`
    );
    expect(fallbackModelEntryError("redTeamFallbackModels", ` ${"x".repeat(64)} `)).toBeUndefined();
    // A long entry with a character no model ID uses is "not a model ID" (the more basic problem),
    // so the length sentence only ever shows model-id characters.
    expect(fallbackModelEntryError("redTeamFallbackModels", `a b${"c".repeat(80)}`)).toBe(
      `Red Team Fallback Models: "a b${"c".repeat(58)}..." is not a model ID (use only letters, digits and . _ : / ~ -).`
    );
  });

  it("web: an unrelated save is untouched, an edit of the list drops and reports the stored entry, and a new long entry is refused by name", async () => {
    const web = await import("../app/api/policy/route");
    const { getPolicy, setPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    const userId = DEFAULT_REQUEST_USER_ID;
    setPolicy({ ...getPolicy(userId), llmFallbackModels: [LONG, "gpt-6-luna"] }, userId);

    const unrelated = await web.PUT(webPut({ maxDailyOrders: 6 }));
    expect(unrelated.status).toBe(200);
    expect("droppedEntries" in (await unrelated.json())).toBe(false);
    expect(getPolicy(userId).llmFallbackModels).toEqual([LONG, "gpt-6-luna"]);

    // The page resends the whole list with one more entry: was a 400 over the stored entry.
    const edit = await web.PUT(webPut({ llmFallbackModels: [LONG, "gpt-6-luna", "mistral-small-latest"] }));
    expect(edit.status).toBe(200);
    const body = await edit.json();
    const expected = [{ field: "llmFallbackModels", entry: LONG_REPORTED, reason: "legacy_entry" }];
    expect(body.droppedEntries).toEqual(expected);
    expect(body.llmFallbackModels).toEqual(["gpt-6-luna", "mistral-small-latest"]);
    expect(getPolicy(userId).llmFallbackModels).toEqual(["gpt-6-luna", "mistral-small-latest"]);
    expect((await droppedAudits(userId)).map((row) => row.payload)).toEqual([{ fields: ["llmFallbackModels"], dropped: expected, total: 1 }]);

    // A NEW over-length entry (not the stored one) is still refused, by name, and nothing changes.
    const newLong = `other-lab/${"n".repeat(60)}`;
    const refused = await web.PUT(webPut({ llmFallbackModels: ["gpt-6-luna", newLong] }));
    expect(refused.status).toBe(400);
    expect(await refused.text()).toBe(
      `Green Team Fallback Models: "${newLong.slice(0, 61)}..." is too long (each entry must be a model ID of at most 64 characters).`
    );
    expect(getPolicy(userId).llmFallbackModels).toEqual(["gpt-6-luna", "mistral-small-latest"]);
    expect(await droppedAudits(userId)).toHaveLength(1);
  });

  it("web: the carve-out measures what the refusal measures (a stored custom: entry over 64 in all, a 64-character entry kept)", async () => {
    const web = await import("../app/api/policy/route");
    const { getPolicy, setPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    const userId = DEFAULT_REQUEST_USER_ID;
    // A named list has no hand-typed marker, so "custom:" counts toward its 64 characters: 67 here.
    const marked = `custom:${"q".repeat(60)}`;
    const exact = `lab/${"e".repeat(60)}`;
    expect(exact).toHaveLength(64);
    setPolicy({ ...getPolicy(userId), redTeamFallbackModels: [marked, exact] }, userId);
    const reply = await web.PUT(webPut({ redTeamFallbackModels: [marked, exact, "gpt-6-luna"] }));
    expect(reply.status).toBe(200);
    const body = await reply.json();
    expect(body.droppedEntries).toEqual([{ field: "redTeamFallbackModels", entry: marked, reason: "legacy_entry" }]);
    expect(body.redTeamFallbackModels).toEqual([exact, "gpt-6-luna"]);
  });

  it("phone: the same resend drops and reports the stored entry in the receipt, with one audit row for the account", async () => {
    const phone = await mobileSetup();
    phone.db.setPolicy({ ...phone.db.getPolicy(phone.userId, phone.accountId), redTeamFallbackModels: ["gpt-6-luna", LONG] }, phone.userId, phone.accountId);
    const reply = await phone.save({ redTeamFallbackModels: ["gpt-6-luna", LONG, "mistral-small-latest"] });
    expect(reply.status).toBe(200);
    const receipt = await reply.json();
    const expected = [{ field: "redTeamFallbackModels", entry: LONG_REPORTED, reason: "legacy_entry" }];
    expect(receipt.droppedEntries).toEqual(expected);
    expect(receipt.settings.redTeamFallbackModels).toEqual(["gpt-6-luna", "mistral-small-latest"]);
    expect(await droppedAudits(phone.userId)).toEqual([
      { accountId: phone.accountId, payload: { fields: ["redTeamFallbackModels"], dropped: expected, total: 1 } }
    ]);
    // A new over-length entry from the phone is refused too.
    expect((await phone.save({ redTeamFallbackModels: ["gpt-6-luna", `${LONG}z`] })).status).toBe(400);
  });

  it("a set entry over 64 characters that bypassed the route is dropped on resend the same way (a run never serves it)", async () => {
    const web = await import("../app/api/policy/route");
    const { getPolicy, setPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    const { rotationSetSelection } = await import("../src/lib/model-rotation-selection");
    const userId = DEFAULT_REQUEST_USER_ID;
    const stored = ["gpt-6-luna", LONG];
    expect(rotationSetSelection(stored).ignored).toEqual([LONG]);
    setPolicy({ ...getPolicy(userId), llmRotationModels: stored }, userId);
    const reply = await web.PUT(webPut({ llmRotationModels: [...stored, "gemini-4-hydrogen"] }));
    expect(reply.status).toBe(200);
    const body = await reply.json();
    expect(body.droppedEntries).toEqual([{ field: "llmRotationModels", entry: LONG_REPORTED, reason: "legacy_entry" }]);
    expect(body.llmRotationModels).toEqual(["gpt-6-luna", "gemini-4-hydrogen"]);
    // A new one is still refused.
    expect((await web.PUT(webPut({ llmRotationModels: ["gpt-6-luna", `${LONG}z`] }))).status).toBe(400);
  });
});
