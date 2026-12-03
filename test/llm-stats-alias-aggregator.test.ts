// Admin LLM stats aggregator (/admin/llm-stats).
//
// ST-4692: the page groups by the class registry (src/lib/model-classes.ts), the same taxonomy
// as the model stats drawer.  The separate ALIAS_FAMILIES regex table this file used to test is
// gone: it lumped Sol, Terra and Luna into one `gpt-5` bucket and had no family for GPT-6,
// MiniMax or Muse.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { llmStatsCompositionText, type LlmStatsPayload } from "../app/admin/llm-stats/llm-stats-client";
import { aggregateLlmStats, aggregateLlmStatsWindows, LLM_STATS_ROLE_CONTEXTS, parseLlmStatsRole, type LlmClassStatRow } from "../src/lib/llm-stats";
import { getDb } from "../src/lib/db";
import { isRecord } from "../src/lib/is-record";
import { recordLlmUsage, type LlmUsageEntry } from "../src/lib/llm-usage";
import { present } from "./helpers/checked-json";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-llmstats-${randomUUID()}.db`)}`;
});

beforeEach(() => {
  getDb().prepare("DELETE FROM llm_usage").run();
});

/** One usage row: the required fields defaulted, the rest typed (tsc checks every field passed). */
function record(entry: Partial<LlmUsageEntry>): void {
  recordLlmUsage({ userId: "local", provider: "openrouter", context: "test", keySource: "user", promptTokens: 100, completionTokens: 50, ...entry });
}

function rowFor(rows: LlmClassStatRow[], classId: string): LlmClassStatRow {
  return present(
    rows.find((row) => row.classId === classId),
    `a row for class ${classId}`
  );
}

describe("aggregateLlmStats — grouped by the class registry", () => {
  it("collapses every version a class has run as into one row, with per-id call counts", () => {
    for (const model of ["claude-opus-4-8", "claude-opus-4-8", "anthropic/claude-opus-5", "claude-opus-latest", "CLAUDE-OPUS-5"]) record({ model });
    record({ model: "claude-sonnet-5" });
    record({ model: "anthropic/claude-sonnet-latest" });
    record({ model: "claude-haiku-latest" });
    const rows = aggregateLlmStats();

    const opus = rowFor(rows, "anthropic-opus");
    expect(opus.label).toBe("Claude Opus");
    expect(opus.providerLabel).toBe("Anthropic");
    expect(opus.unclassified).toBe(false);
    expect(opus.retiredClass).toBe(false);
    expect(opus.currentModels).toEqual(["claude-opus-latest"]);
    expect(opus.calls).toBe(5);
    // Each model under its own id (D7), most-used first, with their counts: routing spellings of
    // one model ("anthropic/claude-opus-5", "CLAUDE-OPUS-5") are one line, and an earlier model is
    // never folded onto the current one.
    expect(opus.sourceModels).toEqual([
      { slug: "claude-opus-4-8", calls: 2 },
      { slug: "claude-opus-5", calls: 2 },
      { slug: "claude-opus-latest", calls: 1 }
    ]);
    expect(opus.sourceModels.reduce((total, entry) => total + entry.calls, 0)).toBe(opus.calls);
    expect(rowFor(rows, "anthropic-sonnet").calls).toBe(2);
    expect(rowFor(rows, "anthropic-haiku").calls).toBe(1);
  });

  it("never mixes classes: Sol, Terra and Luna; Gemini Flash, Flash Lite and Pro", () => {
    record({ model: "gpt-6-sol" });
    record({ model: "gpt-5.6-sol" });
    record({ model: "gpt-5.5" });
    record({ model: "gpt-5.6-terra" });
    record({ model: "gpt-4o" });
    record({ model: "gpt-5.4-nano" });
    record({ model: "openrouter/openai/gpt-4o-mini" });
    record({ model: "gpt-6-astra-pro" });
    record({ model: "gemini-flash-latest" });
    record({ model: "gemini-3.8-flash" });
    record({ model: "gemini-flash-lite-latest" });
    record({ model: "gemini-pro-latest" });
    record({ model: "gemini-4-argon" });
    record({ model: "gemini-4-carbon" });
    const rows = aggregateLlmStats();

    // The old single `gpt-5` bucket mixed three classes.
    expect(rowFor(rows, "openai-sol").calls).toBe(3);
    expect(rowFor(rows, "openai-terra").calls).toBe(2);
    expect(rowFor(rows, "openai-luna").calls).toBe(2);
    expect(rowFor(rows, "openai-astra").calls).toBe(1);
    expect(rowFor(rows, "google-flash").calls).toBe(2);
    expect(rowFor(rows, "google-flash-lite").calls).toBe(1);
    // Argon, Carbon and the Pro alias are one class (owner: all Pro-class variants).
    const pro = rowFor(rows, "google-pro");
    expect(pro.calls).toBe(3);
    expect(pro.label).toBe("Gemini Pro");
    expect(pro.currentModels).toEqual(["gemini-4-carbon", "gemini-4-neon"]);
    expect(pro.sourceModels.map((entry) => entry.slug).sort()).toEqual(["gemini-4-argon", "gemini-4-carbon", "gemini-pro-latest"]);
    // Every call is in exactly one row.
    expect(rows.reduce((total, row) => total + row.calls, 0)).toBe(14);
  });

  it("gives a model no class rule can place its own row, and rows without a model an honest label", () => {
    record({ model: "some-unknown-model-7b" });
    record({ model: "some-unknown-model-7b" });
    record({ model: "another-unknown-9b" });
    record({ model: undefined });
    const rows = aggregateLlmStats();
    const unknown = rowFor(rows, "unclassified:some-unknown-model-7b");
    expect(unknown).toMatchObject({ label: "some-unknown-model-7b", unclassified: true, calls: 2, currentModels: [] });
    // Two unplaced models are never merged with each other.
    expect(rowFor(rows, "unclassified:another-unknown-9b").calls).toBe(1);
    expect(rowFor(rows, "")).toMatchObject({ label: "(unknown)", unclassified: true, calls: 1, sourceModels: [] });
  });

  it("sums cost by provenance, tokens, statuses, served models and latency percentiles per class", () => {
    const now = Date.now();
    const iso = (offset: number) => new Date(now - offset).toISOString();
    // Two opus calls (openrouter provider so billedCostUsd is honored as the actual cost),
    // one sonnet (estimated via price table — anthropic provider), one unknown model.
    record({ model: "anthropic/claude-opus-4-8", servedModel: "claude-opus-4-8-20260701", promptTokens: 1000, completionTokens: 500, billedCostUsd: 0.01, latencyMs: 1500, status: "success", createdAtOverride: iso(0) });
    record({ model: "anthropic/claude-opus-5", servedModel: "claude-opus-5-20261001", promptTokens: 1000, completionTokens: 500, billedCostUsd: 0.01, latencyMs: 2500, status: "success", createdAtOverride: iso(0) });
    record({ provider: "anthropic", model: "claude-sonnet-5", promptTokens: 1000, completionTokens: 500, latencyMs: 800, status: "success", createdAtOverride: iso(0) });
    record({ model: "some-random-7b", promptTokens: 100, completionTokens: 50, latencyMs: 600, status: "error", createdAtOverride: iso(0) });
    const rows = aggregateLlmStats();
    const opus = rowFor(rows, "anthropic-opus");
    const sonnet = rowFor(rows, "anthropic-sonnet");
    const randomRow = rowFor(rows, "unclassified:some-random-7b");
    expect(opus.calls).toBe(2);
    expect(opus.billedCostUsd).toBeCloseTo(0.02);
    expect(opus.totalTokens).toBe(3000);
    expect(opus.servedModels).toEqual([
      { slug: "claude-opus-4-8-20260701", calls: 1 },
      { slug: "claude-opus-5-20261001", calls: 1 }
    ]);
    expect(opus.providers).toEqual(["openrouter"]);
    expect(opus.latencySamples).toBe(2);
    expect(opus.latencyP50).toBe(1500); // nearest-rank p50 of [1500, 2500] = 1500
    expect(opus.latencyP95).toBe(2500);
    expect(sonnet.calls).toBe(1);
    // sonnet is anthropic provider → estimated via price table (claude-sonnet-5 = $2/$10).
    // 1000 prompt * 2/1M + 500 completion * 10/1M = 0.002 + 0.005 = 0.007.
    expect(sonnet.estimatedCostUsd).toBeCloseTo(0.007, 3);
    expect(sonnet.billedCostUsd).toBe(0);
    expect(randomRow.errorCalls).toBe(1);
    // Priciest row first.
    expect(rows[0].classId).toBe("anthropic-opus");
  });

  it("leaves a failed reply out of Calls and Response Time but keeps its cost and lists it (D8, cs-v2)", () => {
    // A fast reply with no usable content (status "error") must not pull the percentiles down.
    record({ model: "anthropic/claude-opus-5", billedCostUsd: 0.01, latencyMs: 4_000, status: "success" });
    record({ model: "anthropic/claude-opus-5", billedCostUsd: 0.01, latencyMs: 6_000, status: "success" });
    record({ model: "anthropic/claude-opus-5", billedCostUsd: 0.02, latencyMs: 300, status: "error" });
    // A legacy row with no status is a success; it recorded no latency.
    record({ model: "claude-opus-latest", billedCostUsd: 0.01 });
    const opus = rowFor(aggregateLlmStats(), "anthropic-opus");
    expect(opus.calls).toBe(3);
    expect(opus.failedCalls).toBe(1);
    expect(opus.errorCalls).toBe(1);
    expect(opus.latencySamples).toBe(2);
    expect(opus.latencyP50).toBe(4_000);
    // The failed reply was billed: its cost stays in the class's spend.
    expect(opus.billedCostUsd).toBeCloseTo(0.05, 6);
    // The composition lists every recorded row, so its sum is calls plus failed attempts.
    expect(opus.sourceModels).toEqual([
      { slug: "claude-opus-5", calls: 3 },
      { slug: "claude-opus-latest", calls: 1 }
    ]);
    expect(opus.sourceModels.reduce((total, entry) => total + entry.calls, 0)).toBe(opus.calls + opus.failedCalls);
    expect(llmStatsCompositionText(opus).split("\n")).toContain("claude-opus-5: 3 calls (75%)");
  });
});

describe("admin LLM stats query values (ST-4692 review, class-stats-10)", () => {
  it("accepts only all, green or red for role, and a parseable instant for sinceIso", async () => {
    const { parseLlmStatsRoleParam, parseLlmStatsSinceIsoParam } = await import("../src/lib/llm-stats");
    expect(parseLlmStatsRoleParam(null)).toBe("all");
    expect(parseLlmStatsRoleParam("")).toBe("all");
    expect(parseLlmStatsRoleParam("green")).toBe("green");
    expect(parseLlmStatsRoleParam("red")).toBe("red");
    expect(parseLlmStatsRoleParam("all")).toBe("all");
    expect(parseLlmStatsRoleParam("strategist")).toBeNull();
    expect(parseLlmStatsRoleParam("Green")).toBeNull();
    expect(parseLlmStatsSinceIsoParam(null)).toEqual({ sinceIso: undefined });
    expect(parseLlmStatsSinceIsoParam("2026-11-01")).toEqual({ sinceIso: "2026-11-01T00:00:00.000Z" });
    expect(parseLlmStatsSinceIsoParam("not-a-date")).toBeNull();
  });

  it("answers a bad role or sinceIso with 400, never 500", async () => {
    const previous = process.env.ADMIN_REINDEX_TOKEN;
    process.env.ADMIN_REINDEX_TOKEN = "test-admin-token-for-llm-stats";
    try {
      const { GET } = await import("../app/api/admin/llm-stats/route");
      const get = (query: string) => GET(new Request(`http://localhost/api/admin/llm-stats${query}`, { headers: { "x-admin-token": "test-admin-token-for-llm-stats" } }));
      expect((await get("?role=strategist")).status).toBe(400);
      expect((await get("?sinceIso=garbage")).status).toBe(400);
      const ok = await get("?role=red");
      expect(ok.status).toBe(200);
      expect((await ok.json()).role).toBe("red");
    } finally {
      if (previous === undefined) delete process.env.ADMIN_REINDEX_TOKEN;
      else process.env.ADMIN_REINDEX_TOKEN = previous;
    }
  });

  // ST-4692 Kody review: the page checks the reply instead of casting it.  The route's own reply
  // (with its optional custom window and a class with no latency) must pass, and junk must not.
  it("the page accepts the route's real reply and rejects a malformed one", async () => {
    const previous = process.env.ADMIN_REINDEX_TOKEN;
    process.env.ADMIN_REINDEX_TOKEN = "test-admin-token-for-llm-stats";
    try {
      record({ model: "anthropic/claude-opus-5", servedModel: "claude-opus-5-20261001", billedCostUsd: 0.01, latencyMs: 1200, status: "success" });
      record({ model: "some-random-7b", status: "error" });
      const { GET } = await import("../app/api/admin/llm-stats/route");
      const { parseLlmStatsPayload } = await import("../app/admin/llm-stats/llm-stats-client");
      const res = await GET(
        new Request("http://localhost/api/admin/llm-stats?role=all&sinceIso=2020-01-01", { headers: { "x-admin-token": "test-admin-token-for-llm-stats" } })
      );
      expect(res.status).toBe(200);
      const reply: unknown = await res.json();
      expect(reply).toHaveProperty("custom");
      const parsed = present(parseLlmStatsPayload(reply), "the parsed llm-stats reply");
      expect(parsed.role).toBe("all");
      expect(rowFor(parsed.allTime, "anthropic-opus").latencyP50).toBe(1200);
      expect(rowFor(parsed.allTime, "unclassified:some-random-7b").latencyP50).toBeNull();
      // The key the page does not read is dropped; the rest is the reply as sent.
      expect(parsed).not.toHaveProperty("custom");
      expect(parsed.allTime).toEqual(isRecord(reply) ? reply.allTime : undefined);

      expect(parseLlmStatsPayload(null)).toBeUndefined();
      expect(parseLlmStatsPayload([])).toBeUndefined();
      expect(parseLlmStatsPayload({ ...parsed, role: "purple" })).toBeUndefined();
      expect(parseLlmStatsPayload({ ...parsed, allTime: [{ classId: "x" }] })).toBeUndefined();
      expect(parseLlmStatsPayload({ ...parsed, last90d: undefined })).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.ADMIN_REINDEX_TOKEN;
      else process.env.ADMIN_REINDEX_TOKEN = previous;
    }
  });
});

describe("aggregateLlmStats — seat filter by context", () => {
  it("limits a window to the Green or Red seat's contexts, late replies included", () => {
    expect(parseLlmStatsRole("green")).toBe("green");
    expect(parseLlmStatsRole("red")).toBe("red");
    expect(parseLlmStatsRole("strategist")).toBe("all");
    expect(parseLlmStatsRole(null)).toBe("all");
    expect(LLM_STATS_ROLE_CONTEXTS.green).toEqual(["strategy", "strategy-late"]);
    expect(LLM_STATS_ROLE_CONTEXTS.red).toEqual(["red-team", "strategy-bear", "red-team-late", "red-team-retry-late"]);

    for (const context of ["strategy", "strategy", "strategy-late", "red-team", "strategy-bear", "red-team-late", "chat", "rag-hyde"]) {
      record({ model: "claude-sonnet-latest", context });
    }
    const calls = (role: "all" | "green" | "red" | undefined) => rowFor(aggregateLlmStats(role ? { role } : {}), "anthropic-sonnet").calls;
    expect(calls(undefined)).toBe(8);
    expect(calls("all")).toBe(8);
    expect(calls("green")).toBe(3);
    expect(calls("red")).toBe(3);
    // The seat filter combines with the user filter.
    record({ userId: "someone-else", model: "claude-sonnet-latest", context: "strategy" });
    expect(rowFor(aggregateLlmStats({ role: "green", userId: "local" }), "anthropic-sonnet").calls).toBe(3);
    expect(rowFor(aggregateLlmStats({ role: "green" }), "anthropic-sonnet").calls).toBe(4);
  });
});

describe("aggregateLlmStatsWindows", () => {
  it("returns all-time, last 90 days and last 30 days as separate row sets", () => {
    const now = new Date("2026-11-29T12:00:00.000Z");
    const ago = (days: number) => new Date(now.getTime() - days * 24 * 3600_000).toISOString();
    record({ provider: "anthropic", model: "claude-opus-5", billedCostUsd: 0.005, latencyMs: 1000, status: "success", createdAtOverride: ago(5) });
    record({ provider: "anthropic", model: "claude-opus-latest", billedCostUsd: 0.005, latencyMs: 1050, status: "success", context: "strategy", createdAtOverride: ago(60) });
    record({ provider: "anthropic", model: "claude-opus-4-8", billedCostUsd: 0.005, latencyMs: 1100, status: "success", createdAtOverride: ago(200) });
    const windows = aggregateLlmStatsWindows({ now });
    expect(rowFor(windows.allTime, "anthropic-opus").calls).toBe(3);
    expect(rowFor(windows.last90d, "anthropic-opus").calls).toBe(2);
    expect(rowFor(windows.last30d, "anthropic-opus").calls).toBe(1);
    // Each window lists only the ids that ran inside it.
    expect(rowFor(windows.last30d, "anthropic-opus").sourceModels).toEqual([{ slug: "claude-opus-5", calls: 1 }]);
    // The seat filter applies to every window.
    const green = aggregateLlmStatsWindows({ now, role: "green" });
    expect(rowFor(green.allTime, "anthropic-opus").calls).toBe(1);
    expect(rowFor(green.last90d, "anthropic-opus").calls).toBe(1);
    expect(green.last30d).toEqual([]);
  });
});

describe("admin LLM stats seat fetch (ST-4692 review, ui-copy-intent-8, -10, -18)", () => {
  const payload = (role: "all" | "green" | "red"): LlmStatsPayload => ({ generatedAt: "2026-11-30T14:00:00.000Z", userId: null, role, allTime: [], last90d: [], last30d: [] });

  it("never shows one seat's rows under another seat's control", async () => {
    const { INITIAL_LLM_STATS_FETCH_STATE, llmStatsFetchReducer, visibleLlmStats } = await import("../app/admin/llm-stats/llm-stats-client");
    const run = (events: Parameters<typeof llmStatsFetchReducer>[1][]) => events.reduce(llmStatsFetchReducer, INITIAL_LLM_STATS_FETCH_STATE);
    // All, then Green quickly: the All answer lands last and is ignored.
    const raced = run([
      { type: "request", role: "all", gen: 1 },
      { type: "request", role: "green", gen: 2 },
      { type: "success", gen: 2, payload: payload("green") },
      { type: "success", gen: 1, payload: payload("all") }
    ]);
    expect(visibleLlmStats(raced)?.role).toBe("green");
    // A failed switch shows an error and no other seat's rows; nothing shows while loading.
    const failed = run([
      { type: "request", role: "all", gen: 1 },
      { type: "success", gen: 1, payload: payload("all") },
      { type: "request", role: "red", gen: 2 }
    ]);
    expect(visibleLlmStats(failed)).toBeNull();
    const afterFailure = llmStatsFetchReducer(failed, { type: "failure", gen: 2, message: "HTTP 500" });
    expect(afterFailure.error).toBe("HTTP 500");
    expect(visibleLlmStats(afterFailure)).toBeNull();
  });

  it("labels the timing columns as this app's own and explains the empty history and the missing failures", async () => {
    const { LLM_STATS_TIMING_NOTE, llmStatsSeatNote } = await import("../app/admin/llm-stats/llm-stats-client");
    expect(LLM_STATS_TIMING_NOTE).toContain("Response Time (Ours) is timed by this app");
    expect(LLM_STATS_TIMING_NOTE).toContain("rows recorded before this release carry no timing");
    expect(LLM_STATS_TIMING_NOTE).toContain("An attempt the provider refused writes no usage row and is not in this table");
    // cs-v3: post-mortem lesson calls also write a failed status, so the note does not say only
    // Green or Red replies do; cs-v2: failed rows are in neither Calls nor Response Time.
    expect(LLM_STATS_TIMING_NOTE).toContain("over successful calls that recorded a latency");
    expect(LLM_STATS_TIMING_NOTE).toContain("a post-mortem lesson the app could not use");
    expect(LLM_STATS_TIMING_NOTE).toContain("Those rows are not in Calls or Response Time");
    expect(LLM_STATS_TIMING_NOTE.includes(".  ")).toBe(false);
    expect(llmStatsSeatNote("green")).toBe("Green Team calls only");
    expect(llmStatsSeatNote("red")).toBe("Red Team calls only");
    expect(llmStatsSeatNote("all")).toBe("Every recorded LLM call");
  });
});

describe("llmStatsCompositionText (the class hover on the admin page)", () => {
  it("lists every raw model id with its call count and share, then the served models", () => {
    // cs-v2: the composition counts every recorded row (failed attempts included) while Calls
    // leaves failed attempts out, so the share is over the composition's own sum and the heading
    // says what it counts.
    const text = llmStatsCompositionText({
      currentModels: ["gemini-4-carbon", "gemini-4-neon"],
      retiredClass: false,
      unclassified: false,
      sourceModels: [
        { slug: "gemini-pro-latest", calls: 6 },
        { slug: "google/gemini-3.1-pro-preview", calls: 3 },
        { slug: "gemini-4-argon", calls: 1 }
      ],
      servedModels: [{ slug: "gemini-4-neon-1101", calls: 4 }]
    });
    expect(text.split("\n")).toEqual([
      "Offered today: gemini-4-carbon, gemini-4-neon",
      "Requested as (every recorded call, errors included):",
      "gemini-pro-latest: 6 calls (60%)",
      "google/gemini-3.1-pro-preview: 3 calls (30%)",
      "gemini-4-argon: 1 call (10%)",
      "Served as (where recorded):",
      "gemini-4-neon-1101: 4 calls"
    ]);
  });

  it("says so when the class is retired, and caps a long list", () => {
    const many = Array.from({ length: 15 }, (_, index) => ({ slug: `model-${String(index).padStart(2, "0")}`, calls: 1 }));
    const text = llmStatsCompositionText({ currentModels: [], retiredClass: true, unclassified: false, sourceModels: many, servedModels: [] });
    const lines = text.split("\n");
    expect(lines[0]).toBe("No model of this class is offered today.");
    expect(lines).toHaveLength(2 + 12 + 1);
    expect(lines[lines.length - 1]).toBe("and 3 more");
    // An unplaced model has no class line at all.
    expect(llmStatsCompositionText({ currentModels: [], retiredClass: true, unclassified: true, sourceModels: [{ slug: "x", calls: 1 }], servedModels: [] }).split("\n")).toEqual([
      "Requested as (every recorded call, errors included):",
      "x: 1 call (100%)"
    ]);
  });
});
