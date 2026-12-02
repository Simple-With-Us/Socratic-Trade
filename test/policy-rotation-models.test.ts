/**
 * ST-4589: the owner's per-seat rotation sets (`llmRotationModels` for Green,
 * `redTeamRotationModels` for Red) — validation, canonicalisation, dedupe and the max-length
 * bound in PUT /api/policy, plus the persistence round trip through getPolicy.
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
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-policy-rotation-models-${randomUUID()}.db`)}`;
});

function put(body: Record<string, unknown>): Request {
  return new Request("http://localhost/api/policy", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

describe("normalizeRotationModelSelection", () => {
  it("trims, canonicalises catalog spellings to display slugs, dedupes, and keeps custom ids", async () => {
    const { normalizeRotationModelSelection } = await import("../src/lib/model-rotation-selection");
    const { CATALOG_DISPLAY_SLUGS, openRouterSlugFor } = await import("../src/lib/llm-model-catalog");
    const a = CATALOG_DISPLAY_SLUGS[0]!;
    const b = CATALOG_DISPLAY_SLUGS[1]!;
    const out = normalizeRotationModelSelection("llmRotationModels", [
      `  ${a} `,
      openRouterSlugFor(a),
      `openrouter/${openRouterSlugFor(b)}`,
      "my-custom/model-id",
      "my-custom/model-id"
    ]);
    expect(out).toEqual({ ok: true, value: [a, b, "my-custom/model-id"] });
  });

  it("rejects non-arrays, non-strings, blank and over-long ids, and more than 40 entries", async () => {
    const { normalizeRotationModelSelection, ROTATION_SELECTION_MAX_ENTRIES } = await import("../src/lib/model-rotation-selection");
    expect(normalizeRotationModelSelection("llmRotationModels", "gpt")).toEqual({
      ok: false,
      error: "llmRotationModels must be an array of model-id strings."
    });
    expect(normalizeRotationModelSelection("redTeamRotationModels", [1])).toEqual({
      ok: false,
      error: "redTeamRotationModels must be an array of model-id strings."
    });
    expect(normalizeRotationModelSelection("llmRotationModels", ["  "]).ok).toBe(false);
    expect(normalizeRotationModelSelection("llmRotationModels", ["x".repeat(65)]).ok).toBe(false);
    expect(normalizeRotationModelSelection("llmRotationModels", ["x".repeat(64)]).ok).toBe(true);
    const many = Array.from({ length: ROTATION_SELECTION_MAX_ENTRIES + 1 }, (_, i) => `custom-${i}`);
    expect(normalizeRotationModelSelection("llmRotationModels", many).ok).toBe(false);
    expect(normalizeRotationModelSelection("llmRotationModels", many.slice(1)).ok).toBe(true);
    // Duplicates collapse BEFORE the bound is checked.
    expect(normalizeRotationModelSelection("llmRotationModels", [...many.slice(1), "custom-1"]).ok).toBe(true);
  });
});

describe("PUT /api/policy rotation sets", () => {
  it("persists both seats' canonicalised sets and round-trips them through getPolicy", async () => {
    const { PUT, GET } = await import("../app/api/policy/route");
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    const { CATALOG_DISPLAY_SLUGS, openRouterSlugFor } = await import("../src/lib/llm-model-catalog");
    const [a, b, c] = CATALOG_DISPLAY_SLUGS as string[];
    const response = await PUT(
      put({
        llmModel: "__rotate__",
        redTeamLlmModel: "__rotate__",
        llmRotationModels: [a, openRouterSlugFor(a), b],
        redTeamRotationModels: [` ${c} `]
      })
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { llmRotationModels?: string[]; redTeamRotationModels?: string[] };
    expect(body.llmRotationModels).toEqual([a, b]);
    expect(body.redTeamRotationModels).toEqual([c]);
    const saved = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(saved.llmRotationModels).toEqual([a, b]);
    expect(saved.redTeamRotationModels).toEqual([c]);

    // An unrelated save keeps the sets.
    expect((await PUT(put({ maxDailyOrders: 7 }))).status).toBe(200);
    const after = (await (await GET(new Request("http://localhost/api/policy"))).json()) as { llmRotationModels?: string[] };
    expect(after.llmRotationModels).toEqual([a, b]);

    // [] keeps an explicit empty set (= rotate all); null clears the key entirely.
    expect((await PUT(put({ llmRotationModels: [] }))).status).toBe(200);
    expect(getPolicy(DEFAULT_REQUEST_USER_ID).llmRotationModels).toEqual([]);
    expect((await PUT(put({ redTeamRotationModels: null }))).status).toBe(200);
    expect(getPolicy(DEFAULT_REQUEST_USER_ID).redTeamRotationModels).toBeUndefined();
  });

  it("rejects malformed sets with a 400 and leaves the stored policy unchanged", async () => {
    const { PUT } = await import("../app/api/policy/route");
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    for (const [field, value, message] of [
      ["llmRotationModels", "gpt-6-astra", "llmRotationModels must be an array of model-id strings."],
      ["redTeamRotationModels", [42], "redTeamRotationModels must be an array of model-id strings."],
      ["llmRotationModels", [""], undefined],
      ["llmRotationModels", ["y".repeat(65)], undefined],
      ["redTeamRotationModels", Array.from({ length: 41 }, (_, i) => `custom-${i}`), undefined]
    ] as const) {
      const response = await PUT(put({ [field]: value }));
      expect(response.status).toBe(400);
      if (message) expect(await response.text()).toBe(message);
    }
    const saved = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(saved.llmRotationModels).toBeUndefined();
    expect(saved.redTeamRotationModels).toBeUndefined();
  });
});

// ST-4692 review (sets-runtime-11): sets and the named fallback lists refuse the rotation sentinel
// and ids with whitespace or control characters; a list is checked only when the request sends it.
describe("PUT /api/policy refuses the sentinel and malformed ids in sets and fallback lists", () => {
  // CHANGED (ST-4692 repair web-12; owner ruling 3, Dec 2, 2026): the save toast shows this text,
  // so it names the field in the owner's words ("Green Team Fallback Models"), not the storage
  // field ("llmFallbackModels"), and never says "rotation".
  it("answers 400 naming the field for each bad entry, and stores nothing", async () => {
    const { PUT } = await import("../app/api/policy/route");
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    const { resetRateLimiter } = await import("../src/lib/rate-limit");
    const { MODEL_ENTRY_FIELD_LABELS } = await import("../src/lib/model-set-labels");
    for (const field of ["llmRotationModels", "redTeamRotationModels", "llmFallbackModels", "redTeamFallbackModels"] as const) {
      // Many saves in one test: keep the settings-write limit (30 a minute) out of the way.
      resetRateLimiter();
      for (const bad of ["__rotate__", "foo bar", "foo\nbar", "x".repeat(65)]) {
        const response = await PUT(put({ [field]: ["gpt-6-luna", bad] }));
        expect(response.status, `${field} ${JSON.stringify(bad)}`).toBe(400);
        const text = await response.text();
        expect(text).toContain(MODEL_ENTRY_FIELD_LABELS[field]);
        expect(text).not.toContain(field);
        expect(text).not.toMatch(/rotat/i);
      }
    }
    resetRateLimiter();
    const saved = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(saved.llmRotationModels).toBeUndefined();
    expect(saved.redTeamFallbackModels ?? []).not.toContain("__rotate__");
  });

  it("keeps today's meaning for blank fallback entries and good ids, and never checks a list the request does not send", async () => {
    const { PUT } = await import("../app/api/policy/route");
    const { getPolicy, setPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    expect((await PUT(put({ llmFallbackModels: ["openai/gpt-6-luna", "", "~google/gemini-4-hydrogen:batch"] }))).status).toBe(200);
    // A stale stored entry (written before this check) does not block an unrelated save.
    setPolicy({ ...getPolicy(DEFAULT_REQUEST_USER_ID), redTeamFallbackModels: ["__rotate__"] }, DEFAULT_REQUEST_USER_ID);
    expect((await PUT(put({ maxDailyOrders: 6 }))).status).toBe(200);
    const { resetRateLimiter } = await import("../src/lib/rate-limit");
    resetRateLimiter();
  });

  it("an entry stored before these rules is dropped when the page resends the list, so the list stays editable", async () => {
    const { PUT } = await import("../app/api/policy/route");
    const { getPolicy, setPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    const { resetRateLimiter } = await import("../src/lib/rate-limit");
    resetRateLimiter();
    setPolicy(
      { ...getPolicy(DEFAULT_REQUEST_USER_ID), llmRotationModels: ["gpt-6-luna", "__rotate__", "foo bar"], redTeamFallbackModels: ["gpt-6-luna", "__rotate__"] },
      DEFAULT_REQUEST_USER_ID
    );
    // The Strategy page resends the whole stored list plus the owner's edit.
    const setSave = await PUT(put({ llmRotationModels: ["gpt-6-luna", "__rotate__", "foo bar", "gemini-4-hydrogen"] }));
    expect(setSave.status).toBe(200);
    expect(getPolicy(DEFAULT_REQUEST_USER_ID).llmRotationModels).toEqual(["gpt-6-luna", "gemini-4-hydrogen"]);
    // Owner rule, Dec 2: the save says what it left out (never silently).
    // CHANGED (ST-4692 repair S3/C1/C2): the agreed reason code, and model-id characters only.
    expect(((await setSave.json()) as { droppedEntries?: unknown }).droppedEntries).toEqual([
      { field: "llmRotationModels", entry: "__rotate__", reason: "legacy_entry" },
      { field: "llmRotationModels", entry: "foo_bar", reason: "legacy_entry" }
    ]);
    const fallbackSave = await PUT(put({ redTeamFallbackModels: ["gpt-6-luna", "__rotate__", "mistral-small-latest"] }));
    expect(fallbackSave.status).toBe(200);
    expect(getPolicy(DEFAULT_REQUEST_USER_ID).redTeamFallbackModels).toEqual(["gpt-6-luna", "mistral-small-latest"]);
    expect(((await fallbackSave.json()) as { droppedEntries?: unknown }).droppedEntries).toEqual([
      { field: "redTeamFallbackModels", entry: "__rotate__", reason: "legacy_entry" }
    ]);
    // A newly typed bad entry is still refused.
    expect((await PUT(put({ llmRotationModels: ["gpt-6-luna", "bar baz"] }))).status).toBe(400);
    resetRateLimiter();
  });
});

// ST-4692: how each seat draws from its set.  PolicyUpdateSchema is strict, so the two fields must
// be listed there or every save that sends one would 400 as an invalid payload.
describe("PUT /api/policy model set modes (llmRotationMode / redTeamRotationMode)", () => {
  it("persists each seat's mode, keeps it through an unrelated save, and clears it with null", async () => {
    const { PUT, GET } = await import("../app/api/policy/route");
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    const response = await PUT(put({ llmRotationMode: "random", redTeamRotationMode: "thin-history" }));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { llmRotationMode?: string; redTeamRotationMode?: string };
    expect(body.llmRotationMode).toBe("random");
    expect(body.redTeamRotationMode).toBe("thin-history");
    expect((await PUT(put({ maxDailyOrders: 7 }))).status).toBe(200);
    const after = (await (await GET(new Request("http://localhost/api/policy"))).json()) as { llmRotationMode?: string; redTeamRotationMode?: string };
    expect(after.llmRotationMode).toBe("random");
    expect(after.redTeamRotationMode).toBe("thin-history");
    // null clears the key: unset means thin-history at run time.
    expect((await PUT(put({ llmRotationMode: null }))).status).toBe(200);
    const saved = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(saved.llmRotationMode).toBeUndefined();
    expect(saved.redTeamRotationMode).toBe("thin-history");
    const { resolveModelSetRotationMode } = await import("../src/lib/model-rotation-selection");
    expect(resolveModelSetRotationMode(saved.llmRotationMode)).toBe("thin-history");
  });

  it("rejects any other value with a 400 that names the field and the allowed values", async () => {
    const { PUT } = await import("../app/api/policy/route");
    const { getPolicy } = await import("../src/lib/db");
    const { DEFAULT_REQUEST_USER_ID } = await import("../src/lib/request-user");
    for (const [field, value] of [
      ["llmRotationMode", "weighted"],
      ["redTeamRotationMode", "Random"],
      ["llmRotationMode", ""],
      ["redTeamRotationMode", "thin history"]
    ] as const) {
      const response = await PUT(put({ [field]: value }));
      expect(response.status).toBe(400);
      expect(await response.text()).toBe(`${field} must be random or thin-history.`);
    }
    // A non-string never reaches the route check: the strict schema refuses the payload.
    expect((await PUT(put({ llmRotationMode: 3 }))).status).toBe(400);
    const saved = getPolicy(DEFAULT_REQUEST_USER_ID);
    expect(saved.llmRotationMode).toBeUndefined();
    expect(saved.redTeamRotationMode).toBeUndefined();
  });

  it("normalizeRotationMode and the run-time resolver agree on the vocabulary", async () => {
    const { MODEL_SET_ROTATION_MODES, modelSelectionModeFor, normalizeRotationMode, resolveModelSetRotationMode } = await import(
      "../src/lib/model-rotation-selection"
    );
    expect(MODEL_SET_ROTATION_MODES).toEqual(["random", "thin-history"]);
    for (const mode of MODEL_SET_ROTATION_MODES) {
      expect(normalizeRotationMode("llmRotationMode", mode)).toEqual({ ok: true, value: mode });
      expect(resolveModelSetRotationMode(mode)).toBe(mode);
    }
    expect(normalizeRotationMode("redTeamRotationMode", undefined)).toEqual({
      ok: false,
      error: "redTeamRotationMode must be random or thin-history."
    });
    // Stored garbage is tolerated at run time: it falls back to the owner's default.
    expect(resolveModelSetRotationMode("nonsense")).toBe("thin-history");
    expect(resolveModelSetRotationMode(undefined)).toBe("thin-history");
    expect(modelSelectionModeFor(false, "random")).toBe("single");
    expect(modelSelectionModeFor(true, "random")).toBe("set-random");
    expect(modelSelectionModeFor(true, "thin-history")).toBe("set-thin-history");
  });
});
