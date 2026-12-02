/**
 * ST-4692 final pass, F4: the admin LLM stats page must drop a stale seat response.  The page has
 * one seat control (All, Green Team, Red Team) and no window control (the three windows come in one
 * answer), so "stale" means an answer for a request the admin has since replaced.  These drive the
 * page's pure fetch reducer with out-of-order answers.
 */
import { describe, expect, it } from "vitest";
import {
  INITIAL_LLM_STATS_FETCH_STATE,
  llmStatsFetchReducer,
  visibleLlmStats,
  type LlmStatsFetchEvent,
  type LlmStatsPayload
} from "../app/admin/llm-stats/llm-stats-client";

const payload = (role: "all" | "green" | "red", generatedAt = "2026-11-30T14:00:00.000Z"): LlmStatsPayload => ({
  generatedAt,
  userId: null,
  role,
  allTime: [],
  last90d: [],
  last30d: []
});
const run = (events: LlmStatsFetchEvent[]) => events.reduce(llmStatsFetchReducer, INITIAL_LLM_STATS_FETCH_STATE);

describe("admin LLM stats: stale answers", () => {
  it("drops an older answer for the same seat after Refresh", () => {
    const state = run([
      { type: "request", role: "red", gen: 1 },
      { type: "request", role: "red", gen: 2 },
      { type: "success", gen: 2, payload: payload("red", "2026-11-30T14:05:00.000Z") },
      { type: "success", gen: 1, payload: payload("red", "2026-11-30T14:00:00.000Z") }
    ]);
    expect(visibleLlmStats(state)?.generatedAt).toBe("2026-11-30T14:05:00.000Z");
  });

  it("drops a late failure for a seat the admin left", () => {
    const state = run([
      { type: "request", role: "all", gen: 1 },
      { type: "request", role: "green", gen: 2 },
      { type: "success", gen: 2, payload: payload("green") },
      { type: "failure", gen: 1, message: "HTTP 500." }
    ]);
    expect(state.error).toBeNull();
    expect(visibleLlmStats(state)?.role).toBe("green");
  });

  it("drops a seat that came back to the first one, answered out of order (All, Green, All)", () => {
    const state = run([
      { type: "request", role: "all", gen: 1 },
      { type: "request", role: "green", gen: 2 },
      { type: "request", role: "all", gen: 3 },
      { type: "success", gen: 2, payload: payload("green") },
      { type: "success", gen: 1, payload: payload("all", "2026-11-30T13:00:00.000Z") }
    ]);
    expect(state.loading).toBe(true);
    expect(visibleLlmStats(state)).toBeNull();
    const answered = llmStatsFetchReducer(state, { type: "success", gen: 3, payload: payload("all", "2026-11-30T14:10:00.000Z") });
    expect(visibleLlmStats(answered)?.generatedAt).toBe("2026-11-30T14:10:00.000Z");
  });

  it("ends the load with an error when the answer in flight names another seat, instead of spinning forever", () => {
    const state = run([
      { type: "request", role: "red", gen: 1 },
      { type: "success", gen: 1, payload: payload("all") }
    ]);
    expect(state.loading).toBe(false);
    expect(state.error).toMatch(/different seat/);
    expect(visibleLlmStats(state)).toBeNull();
    // A seat's own earlier figures stay, labelled as the last ones that loaded for it.
    const kept = run([
      { type: "request", role: "red", gen: 1 },
      { type: "success", gen: 1, payload: payload("red") },
      { type: "request", role: "red", gen: 2 },
      { type: "success", gen: 2, payload: payload("green") }
    ]);
    expect(kept.loading).toBe(false);
    expect(visibleLlmStats(kept)?.role).toBe("red");
  });
});
