/**
 * ST-4692, owner ruling 4 (Dec 2, 2026): the Strategy page's one-field-per-team saves, posted
 * through the REAL PUT /api/policy, so the patch shapes the pure reducer
 * (app/console/strategy/seat-mode.ts) emits are ones the server accepts and stores as meant:
 *   - two models: the draw marker plus the list;
 *   - back to one model: `{ llmModel: <model>, llmRotationModels: [] }` (a single model, list cleared);
 *   - Red's Not Set from a list: `{ redTeamLlmModel: null, redTeamRotationModels: [] }`;
 *   - a hand-typed model saved as a single model is the plain id (no "custom:" marker).
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { INITIAL_SEAT_MODE_STATE, seatModeReducer } from "../app/console/strategy/seat-mode";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeEach(() => {
  vi.resetModules();
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-strategy-team-models-put-${randomUUID()}.db`)}`;
});

/** PUT /api/policy refuses a single model whose provider has no key (src/lib/strategy-model-settings.ts,
 *  owner directive 2026-07-07), so the user holds a test OpenRouter key in the temp database. */
async function keyed(userId: string): Promise<void> {
  const { upsertUserApiKey } = await import("../src/lib/db");
  upsertUserApiKey(userId, "openrouter", "sk-or-test", "test");
}

function put(body: Record<string, unknown>): Request {
  return new Request("http://localhost/api/policy", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

describe("PUT /api/policy with the team field's patches", () => {
  it("two models save a draw; back to one saves a single model with the list cleared", async () => {
    const { PUT } = await import("../app/api/policy/route");
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    await keyed(DEFAULT_REQUEST_USER_ID);

    const start = { model: "gpt-6.1-sol", set: [] as string[] };
    const adding = seatModeReducer("green", start, INITIAL_SEAT_MODE_STATE, { type: "add-another" }).state;
    const two = seatModeReducer("green", start, adding, { type: "change-set", next: ["gpt-6.1-sol", "gemini-4-neon"] });
    expect((await PUT(put({ ...two.patch }))).status).toBe(200);
    let policy = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(policy.llmModel).toBe("__rotate__");
    expect(policy.llmRotationModels).toEqual(["gpt-6.1-sol", "gemini-4-neon"]);

    const saved = { model: policy.llmModel ?? "", set: policy.llmRotationModels ?? [] };
    const one = seatModeReducer("green", saved, two.state, { type: "change-set", next: ["gemini-4-neon"] });
    expect(one.patch).toEqual({ llmModel: "gemini-4-neon", llmRotationModels: [] });
    const response = await PUT(put({ ...one.patch }));
    expect(response.status).toBe(200);
    // CHANGED (ST-4692 repair S3/C1; contract item 6 agreed with JET): nothing was left out, so
    // the response carries no droppedEntries field.
    expect("droppedEntries" in (await response.json())).toBe(false);
    policy = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(policy.llmModel).toBe("gemini-4-neon");
    expect(policy.llmRotationModels ?? []).toEqual([]);
  });

  it("Red's Not Set from a one-model list clears both fields, and a hand-typed single model is stored as its plain id", async () => {
    const { PUT } = await import("../app/api/policy/route");
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    await keyed(DEFAULT_REQUEST_USER_ID);

    expect((await PUT(put({ redTeamLlmModel: "__rotate__", redTeamRotationModels: ["claude-sonnet-latest"] }))).status).toBe(200);
    const saved = { model: "__rotate__", set: ["claude-sonnet-latest"] };
    const notSet = seatModeReducer("red", saved, INITIAL_SEAT_MODE_STATE, { type: "pick-model", model: "" });
    expect(notSet.patch).toEqual({ redTeamLlmModel: null, redTeamRotationModels: [] });
    expect((await PUT(put({ ...notSet.patch }))).status).toBe(200);
    let policy = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(policy.redTeamLlmModel ?? "").toBe("");
    expect(policy.redTeamRotationModels ?? []).toEqual([]);

    const draw = { model: "__rotate__", set: ["gpt-6.1-sol", "custom:my-lab/model-9"] };
    const one = seatModeReducer("green", draw, INITIAL_SEAT_MODE_STATE, { type: "change-set", next: ["custom:my-lab/model-9"] });
    expect(one.patch).toEqual({ llmModel: "my-lab/model-9", llmRotationModels: [] });
    expect((await PUT(put({ ...one.patch }))).status).toBe(200);
    policy = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(policy.llmModel).toBe("my-lab/model-9");
  });
});
