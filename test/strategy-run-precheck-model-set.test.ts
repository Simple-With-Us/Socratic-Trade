/**
 * ST-4692: the Run-once precheck (POST /api/strategy/run) judges the SAME candidates the run will.
 *
 * With the Green seat on Model Set the precheck gates on the eligible pool.  It used to check the
 * default pool only, so a set made of models outside it (an opt-in model, or a custom id) could be
 * refused with a 412 although the run would have served it.  The precheck now passes the owner's
 * set as extra candidates, through the same helper the run uses.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

const eligibleRotationPoolSpy = vi.hoisted(() => vi.fn());
const queueStrategyRunRequestMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/model-rotation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/model-rotation")>();
  return { ...actual, eligibleRotationPool: eligibleRotationPoolSpy };
});

// The precheck is the subject: a queued run must not start a real strategy loop here.
vi.mock("@/lib/strategy-run-requests", () => ({
  queueStrategyRunRequest: queueStrategyRunRequestMock,
  processPendingStrategyRunRequests: async () => {},
  getStrategyRunRequest: () => null
}));

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-run-precheck-set-${randomUUID()}.db`)}`;
});

afterEach(() => {
  eligibleRotationPoolSpy.mockReset();
  queueStrategyRunRequestMock.mockReset();
});

function runOnce(): Request {
  return new Request("http://localhost/api/strategy/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ manual: true })
  });
}

describe("POST /api/strategy/run with the Green seat on Model Set", () => {
  it("passes the owner's set (opt-in models and custom ids) to the eligibility check, and queues when one resolves", async () => {
    const { getPolicy, setPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    const { MODEL_ROTATION_POOL } = await import("../src/lib/model-rotation");
    const inPool = MODEL_ROTATION_POOL[0]!;
    setPolicy(
      {
        ...getPolicy(DEFAULT_REQUEST_USER_ID),
        llmModel: "__rotate__",
        // One default-pool model, one opt-in model, one custom id, one retired row.
        llmRotationModels: [inPool, "claude-opus-latest", "my-lab/custom-green-1", "gemini-4-argon"],
        // Red's set is not the precheck's business: it must not widen Green's candidates.
        redTeamRotationModels: ["claude-fable-latest"]
      },
      DEFAULT_REQUEST_USER_ID
    );
    // The default pool is empty for this user; only the owner's opt-in model resolves.
    eligibleRotationPoolSpy.mockResolvedValue({ pool: ["claude-opus-latest"], skipped: [], availability: "not_checked" });
    queueStrategyRunRequestMock.mockReturnValue({ request: { id: "run-1" }, deduped: false });
    const { POST } = await import("../app/api/strategy/run/route");

    const response = await POST(runOnce());

    expect(response.status).toBe(202);
    expect(eligibleRotationPoolSpy).toHaveBeenCalledTimes(1);
    expect(eligibleRotationPoolSpy).toHaveBeenCalledWith(DEFAULT_REQUEST_USER_ID, ["claude-opus-latest", "my-lab/custom-green-1"]);
    expect(queueStrategyRunRequestMock).toHaveBeenCalledTimes(1);
  });

  // CHANGED (ST-4692 review, lead decision D2): was "still answers 412 with the rotation message
  // when nothing at all is eligible".  A set with nothing servable now answers with the same
  // receipt the run would fail closed with, naming the set and why.
  it("answers 412 naming the set and why when no member of the Green set can serve", async () => {
    const { getPolicy, setPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    setPolicy({ ...getPolicy(DEFAULT_REQUEST_USER_ID), llmModel: "__rotate__", llmRotationModels: ["claude-opus-latest"] }, DEFAULT_REQUEST_USER_ID);
    eligibleRotationPoolSpy.mockResolvedValue({ pool: [], skipped: ["claude-opus-latest"], skipReasons: { "claude-opus-latest": "no_key" }, availability: "not_checked" });
    const { POST } = await import("../app/api/strategy/run/route");

    const response = await POST(runOnce());

    expect(response.status).toBe(412);
    const summary = ((await response.json()) as { summary: string }).summary;
    // CHANGED EXPECTATION (owner, Dec 2, 2026: "how about "Green Model(s)" or "Red Model(s)" instead
    // of model set?"): was "No model in the Green Team model set can run: ...".
    expect(summary).toContain("No model in the Green Model(s) list can run: claude-opus-latest (no API key).");
    expect(eligibleRotationPoolSpy).toHaveBeenCalledWith(DEFAULT_REQUEST_USER_ID, ["claude-opus-latest"]);
    expect(queueStrategyRunRequestMock).not.toHaveBeenCalled();
  });

  it("answers 412 for an unservable set even when other offered models could serve (no whole-pool fallback, D2)", async () => {
    const { getPolicy, setPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    setPolicy({ ...getPolicy(DEFAULT_REQUEST_USER_ID), llmModel: "__rotate__", llmRotationModels: ["claude-opus-latest", "gemini-4-argon"] }, DEFAULT_REQUEST_USER_ID);
    // The default pool has a model, but the owner's set does not hold it.
    eligibleRotationPoolSpy.mockResolvedValue({ pool: ["gpt-6-luna"], skipped: ["claude-opus-latest"], skipReasons: { "claude-opus-latest": "not_listed" }, availability: "checked" });
    const { POST } = await import("../app/api/strategy/run/route");

    const response = await POST(runOnce());

    expect(response.status).toBe(412);
    const summary = ((await response.json()) as { summary: string }).summary;
    expect(summary).toContain("claude-opus-latest (not offered for this API key)");
    expect(summary).toContain("gemini-4-argon (no longer offered)");
    expect(queueStrategyRunRequestMock).not.toHaveBeenCalled();
  });

  it("still answers 412 with the rotation message when nothing at all is eligible and there is no set", async () => {
    const { getPolicy, setPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    const { LLM_ROTATION_EMPTY_POOL_STRATEGY_MESSAGE } = await import("../src/lib/llm-required");
    setPolicy({ ...getPolicy(DEFAULT_REQUEST_USER_ID), llmModel: "__rotate__", llmRotationModels: [] }, DEFAULT_REQUEST_USER_ID);
    eligibleRotationPoolSpy.mockResolvedValue({ pool: [], skipped: [], availability: "not_checked" });
    const { POST } = await import("../app/api/strategy/run/route");

    const response = await POST(runOnce());

    expect(response.status).toBe(412);
    expect(((await response.json()) as { summary: string }).summary).toBe(LLM_ROTATION_EMPTY_POOL_STRATEGY_MESSAGE);
    expect(queueStrategyRunRequestMock).not.toHaveBeenCalled();
  });

  // Owner ruling 7 (Dec 2, 2026): "If no chosen model can run at all (no key, no route), the chain
  // starts at the named fallbacks."  The precheck judges the named list with the same probe the
  // run uses (a key and a route), whatever the default pool holds.
  it("queues when no chosen model can run but a named fallback can, even with an empty default pool (ruling 7)", async () => {
    const { getPolicy, setPolicy, upsertUserApiKey } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    upsertUserApiKey(DEFAULT_REQUEST_USER_ID, "openai", "sk-test-precheck", "test");
    setPolicy(
      { ...getPolicy(DEFAULT_REQUEST_USER_ID), llmModel: "__rotate__", llmRotationModels: ["claude-opus-latest"], llmFallbackModels: ["gpt-6-luna"] },
      DEFAULT_REQUEST_USER_ID
    );
    eligibleRotationPoolSpy.mockResolvedValue({ pool: [], skipped: ["claude-opus-latest"], skipReasons: { "claude-opus-latest": "no_key" }, availability: "not_checked" });
    queueStrategyRunRequestMock.mockReturnValue({ request: { id: "run-named" }, deduped: false });
    const { POST } = await import("../app/api/strategy/run/route");

    const response = await POST(runOnce());

    expect(response.status).toBe(202);
    expect(queueStrategyRunRequestMock).toHaveBeenCalledTimes(1);
  });

  it("answers 412 naming the chosen models AND the named fallbacks when none of either can run (ruling 7)", async () => {
    const { getPolicy, setPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    // A Code CLI-only model cannot run on a route that is not Code CLI.
    setPolicy(
      {
        ...getPolicy(DEFAULT_REQUEST_USER_ID),
        llmModel: "__rotate__",
        llmRotationModels: ["claude-opus-latest"],
        llmFallbackModels: ["muse-wonder-1.0-contributor"]
      },
      DEFAULT_REQUEST_USER_ID
    );
    eligibleRotationPoolSpy.mockResolvedValue({ pool: [], skipped: ["claude-opus-latest"], skipReasons: { "claude-opus-latest": "no_key" }, availability: "not_checked" });
    const { POST } = await import("../app/api/strategy/run/route");

    const response = await POST(runOnce());

    expect(response.status).toBe(412);
    const summary = ((await response.json()) as { summary: string }).summary;
    expect(summary).toContain("No model in the Green Model(s) list can run: claude-opus-latest (no API key).");
    expect(summary).toContain("No named fallback can run either: muse-wonder-1.0-contributor (not available on this route).");
    expect(queueStrategyRunRequestMock).not.toHaveBeenCalled();
  });

  it("with no set, checks the default pool alone (unchanged)", async () => {
    const { getPolicy, setPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    const policy = { ...getPolicy(DEFAULT_REQUEST_USER_ID), llmModel: "__rotate__" };
    delete policy.llmRotationModels;
    setPolicy(policy, DEFAULT_REQUEST_USER_ID);
    eligibleRotationPoolSpy.mockResolvedValue({ pool: ["gpt-6-luna"], skipped: [], availability: "not_checked" });
    queueStrategyRunRequestMock.mockReturnValue({ request: { id: "run-2" }, deduped: false });
    const { POST } = await import("../app/api/strategy/run/route");

    const response = await POST(runOnce());

    expect(response.status).toBe(202);
    expect(eligibleRotationPoolSpy).toHaveBeenCalledWith(DEFAULT_REQUEST_USER_ID, []);
  });
});
