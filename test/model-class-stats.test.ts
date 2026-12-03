// ST-4692: class statistics.  A class row sums every model the class has run as, shows what each
// figure is made of, never mixes classes, and follows the window like every other figure.
//
// The first half exercises the pure aggregator; the second half runs the whole report against a
// temp database (usage rows, latency audits and ledger rows seeded directly).
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  aggregateDecisionSideBuckets,
  aggregateModelClassStats,
  isManualLedgerRow,
  isSystemLedgerRow,
  modelClassRowHasData,
  modelClassSampleTier,
  type ModelClassLedgerRowLike,
  type ModelClassRoleStats
} from "../src/lib/model-class-stats";
import type { LlmUsageEntry } from "../src/lib/llm-usage";
import type { ModelDecisionLedgerRow } from "../src/lib/model-decision-ledger";
import { resolveLatencySamples, type UsageRowLike } from "../src/lib/model-stats";
import type { OpenRouterSeatLatencyRow } from "../src/lib/openrouter-records";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-model-class-stats-${randomUUID()}.db`)}`;
});

function classRow(rows: ModelClassRoleStats[], classId: string, role: "green" | "red"): ModelClassRoleStats {
  const hit = rows.find((row) => row.classId === classId && row.role === role);
  expect(hit, `expected a ${role} row for class ${classId}`).toBeDefined();
  return hit!;
}

function usage(model: string, context: string, calls: number, costUsd: number, extra: Partial<UsageRowLike> = {}): UsageRowLike {
  return { model, context, calls, costUsd, ...extra };
}

let ledgerSeq = 0;
function ledger(overrides: Partial<ModelClassLedgerRowLike>): ModelClassLedgerRowLike {
  ledgerSeq += 1;
  return {
    id: `proposal-${ledgerSeq}`,
    runId: `run-${ledgerSeq}`,
    decidedAt: "2026-11-10T15:00:00.000Z",
    symbol: `SYM${ledgerSeq}`,
    side: "buy",
    greenModel: "gemini-4-neon",
    greenModelCanonical: "gemini-4-neon",
    redModel: "mistral-medium-latest",
    redModelCanonical: "mistral-medium-latest",
    redVerdict: "approve",
    executed: false,
    outcomeBasis: null,
    outcomeStatus: null,
    returnPct: null,
    alphaPct: null,
    pnlUsd: null,
    cfReturn5d: null,
    attribution: "recorded",
    ...overrides
  };
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

/** Every additive class figure must equal the sum of its members' figures. */
function expectClassEqualsMembers(row: ModelClassRoleStats): void {
  const label = `${row.role} ${row.classId}`;
  expect(sum(row.members.map((member) => member.calls)), `${label} calls`).toBe(row.calls);
  expect(sum(row.members.map((member) => member.lateCalls)), `${label} lateCalls`).toBe(row.lateCalls);
  expect(sum(row.members.map((member) => member.costUsd)), `${label} cost`).toBeCloseTo(row.totalCostUsd, 6);
  expect(sum(row.members.map((member) => member.lateCostUsd)), `${label} late cost`).toBeCloseTo(row.lateCostUsd, 6);
  expect(sum(row.members.map((member) => member.latencySamples)), `${label} latency samples`).toBe(row.latencySamples);
  expect(sum(row.members.map((member) => member.attempts)), `${label} attempts`).toBe(row.attempts);
  expect(sum(row.members.map((member) => member.failures)), `${label} failures`).toBe(row.failures);
  expect(sum(row.members.map((member) => member.timedOut)), `${label} timedOut`).toBe(row.timedOut);
  expect(sum(row.members.map((member) => member.uncostedCalls)), `${label} uncostedCalls`).toBe(row.uncostedCalls);
  expect(sum(row.members.map((member) => member.failedCalls)), `${label} failedCalls`).toBe(row.failedCalls);
  expect(sum(row.members.map((member) => member.failedCostUsd)), `${label} failedCostUsd`).toBeCloseTo(row.failedCostUsd, 6);
  expect(sum(row.members.map((member) => member.decisions)), `${label} decisions`).toBe(row.decisions);
  expect(sum(row.members.map((member) => member.graded)), `${label} graded`).toBe(row.graded);
  if (row.green) {
    for (const field of ["proposals", "filled", "vetoed", "halved", "inferred", "executedGraded", "alphaGraded", "pnlCount", "counterfactualGraded", "counterfactualRepeats"] as const) {
      expect(sum(row.members.map((member) => member.green?.[field] ?? 0)), `${label} green.${field}`).toBe(row.green[field]);
    }
    expect(sum(row.members.map((member) => member.green?.totalPnlUsd ?? 0)), `${label} green.totalPnlUsd`).toBeCloseTo(row.green.totalPnlUsd ?? 0, 2);
  }
  if (row.red) {
    for (const field of ["reviewed", "approved", "halved", "rejected", "unavailable", "vetoGraded", "vetoRepeats", "halfGraded", "approvedGraded"] as const) {
      expect(sum(row.members.map((member) => member.red?.[field] ?? 0)), `${label} red.${field}`).toBe(row.red[field]);
    }
  }
}

// One shared scenario: the Gemini Pro class as the owner described it (Argon, then Carbon and
// Neon, plus the pre-codename Pro slug), next to Flash and Flash Lite; and three OpenAI classes.
const SCENARIO_USAGE: UsageRowLike[] = [
  usage("gemini-4-neon", "strategy", 12, 1.2, { billedCostUsd: 1.2, estimatedCostUsd: 0, totalTokens: 12_000, callsWithTokens: 12, firstAt: "2026-11-01T10:00:00.000Z", lastAt: "2026-11-20T10:00:00.000Z" }),
  usage("google/gemini-3.1-pro-preview", "strategy", 18, 0.9, { billedCostUsd: 0, estimatedCostUsd: 0.9, totalTokens: 9_000, callsWithTokens: 9, servedModel: "gemini-3.1-pro-preview-0925", firstAt: "2026-07-01T10:00:00.000Z", lastAt: "2026-09-30T10:00:00.000Z" }),
  usage("gemini-4-argon", "strategy", 6, 0.6, { billedCostUsd: 0.6, estimatedCostUsd: 0 }),
  usage("gemini-4-carbon", "strategy", 4, 0.2, { billedCostUsd: 0.2, estimatedCostUsd: 0 }),
  // Late replies: billed to the seat, never a live call.
  usage("gemini-4-neon", "strategy-late", 2, 0.5, { billedCostUsd: 0.5, estimatedCostUsd: 0 }),
  // The same class in the Red seat is a separate row.
  usage("gemini-4-neon", "red-team", 3, 0.3),
  usage("gemini-4-neon", "red-team-late", 1, 0.1),
  // Flash and Flash Lite are their own classes.
  usage("gemini-4-hydrogen", "strategy", 7, 0.07),
  usage("gemini-3.5-flash", "strategy", 3, 0.03),
  usage("gemini-flash-lite-latest", "strategy", 5, 0.01),
  // Sol, Terra and Luna are three classes, including ids that left the catalog long ago.
  usage("gpt-6-sol", "strategy", 5, 0.5),
  usage("gpt-5.5", "strategy", 2, 0.2),
  usage("gpt-5.6-terra", "strategy", 3, 0.3),
  usage("gpt-4o", "strategy", 1, 0.1),
  usage("gpt-5.4-mini", "strategy", 4, 0.04),
  usage("openai/gpt-5.4-nano", "strategy", 2, 0.02),
  usage("openrouter/openai/gpt-4o-mini", "strategy", 1, 0.01),
  // Contexts outside the two seats never reach a class row.
  usage("gemini-4-neon", "chat", 500, 50),
  usage("gemini-4-neon", "strategy-tuning", 9, 0.9),
  // A model no class rule can place stands alone.
  usage("some-unknown-model-7b", "strategy", 2, 0.02)
];

describe("aggregateModelClassStats — usage", () => {
  const rows = aggregateModelClassStats({ usageRows: SCENARIO_USAGE, latencySamples: [], ledgerRows: [] });

  it("sums every model the class has run as and keeps the member breakdown", () => {
    const pro = classRow(rows, "google-pro", "green");
    expect(pro.classLabel).toBe("Gemini Pro");
    expect(pro.currentModels).toEqual(["gemini-4-carbon", "gemini-4-neon"]);
    expect(pro.retiredClass).toBe(false);
    expect(pro.calls).toBe(40);
    expect(pro.avgCostUsd).toBeCloseTo(2.9 / 40, 6);
    // Late spend is in the total and reported on its own; it is never a live call.
    expect(pro.lateCalls).toBe(2);
    expect(pro.lateCostUsd).toBeCloseTo(0.5, 6);
    expect(pro.totalCostUsd).toBeCloseTo(3.4, 6);
    // Billed vs estimated split covers the whole total.
    expect(pro.billedCostUsd).toBeCloseTo(2.5, 6);
    expect(pro.estimatedCostUsd).toBeCloseTo(0.9, 6);
    expect(pro.billedCostUsd + pro.estimatedCostUsd).toBeCloseTo(pro.totalCostUsd, 6);
    expect(pro.avgTokensPerCall).toBe(1000);
    expect(pro.callsWithTokens).toBe(21);
    expect(pro.firstSeen).toBe("2026-07-01T10:00:00.000Z");
    expect(pro.lastSeen).toBe("2026-11-20T10:00:00.000Z");

    // Members, most calls first, each under its OWN id (D7): the pre-codename Pro slug is its
    // own member of the class (it used to be folded into Neon, which never made those calls).
    expect(pro.members.map((member) => [member.model, member.calls, member.current])).toEqual([
      ["gemini-3.1-pro-preview", 18, false],
      ["gemini-4-neon", 12, true],
      ["gemini-4-argon", 6, false],
      ["gemini-4-carbon", 4, true]
    ]);
    const preview = pro.members[0];
    expect(preview.lateCalls).toBe(0);
    expect(preview.costUsd).toBeCloseTo(0.9, 6);
    expect(preview.rawSlugs).toEqual(["google/gemini-3.1-pro-preview", "gemini-3.1-pro-preview-0925"]);
    expect(preview.slugCounts).toEqual([
      { slug: "google/gemini-3.1-pro-preview", kind: "requested", calls: 18, decisions: 0 },
      { slug: "gemini-3.1-pro-preview-0925", kind: "served", calls: 18, decisions: 0 }
    ]);
    expect(preview.avgTokensPerCall).toBe(1000);
    const neon = pro.members[1];
    expect(neon.lateCalls).toBe(2);
    expect(neon.costUsd).toBeCloseTo(1.7, 6);
    expect(neon.slugCounts).toEqual([{ slug: "gemini-4-neon", kind: "requested", calls: 14, decisions: 0 }]);
  });

  it("keeps the two seats apart", () => {
    const red = classRow(rows, "google-pro", "red");
    expect(red.calls).toBe(3);
    expect(red.lateCalls).toBe(1);
    expect(red.totalCostUsd).toBeCloseTo(0.4, 6);
    expect(red.green).toBeNull();
    expect(red.red).not.toBeNull();
  });

  it("never mixes classes: Flash, Flash Lite and Pro; Sol, Terra and Luna", () => {
    expect(classRow(rows, "google-flash", "green").calls).toBe(10);
    expect(classRow(rows, "google-flash-lite", "green").calls).toBe(5);
    expect(classRow(rows, "google-pro", "green").calls).toBe(40);
    expect(classRow(rows, "openai-sol", "green").calls).toBe(7);
    expect(classRow(rows, "openai-terra", "green").calls).toBe(4);
    expect(classRow(rows, "openai-luna", "green").calls).toBe(7);
    // No model appears under two classes of one seat.
    const seen = new Map<string, string>();
    for (const row of rows.filter((candidate) => candidate.role === "green")) {
      for (const member of row.members) {
        expect(seen.get(member.model), `${member.model} is in ${seen.get(member.model)} and ${row.classId}`).toBeUndefined();
        seen.set(member.model, row.classId);
      }
    }
    // Every seat call in the input landed in exactly one class row.
    const greenCalls = sum(rows.filter((row) => row.role === "green").map((row) => row.calls));
    const inputGreenCalls = sum(SCENARIO_USAGE.filter((row) => row.context === "strategy").map((row) => row.calls));
    expect(greenCalls).toBe(inputGreenCalls);
  });

  it("makes every class figure the sum of its member figures", () => {
    for (const row of rows) expectClassEqualsMembers(row);
  });

  it("gives an unplaced model its own one-model class and lists it after the known classes", () => {
    const unplaced = classRow(rows, "unclassified:some-unknown-model-7b", "green");
    expect(unplaced.unclassified).toBe(true);
    expect(unplaced.classLabel).toBe("some-unknown-model-7b");
    expect(unplaced.calls).toBe(2);
    expect(rows.indexOf(unplaced)).toBeGreaterThan(rows.indexOf(classRow(rows, "google-pro", "green")));
  });

  it("lists every class that offers a model today, and retired classes only with data", () => {
    const empty = aggregateModelClassStats({ usageRows: [], latencySamples: [], ledgerRows: [] });
    expect(empty.length).toBeGreaterThan(0);
    expect(empty.every((row) => !row.retiredClass && !modelClassRowHasData(row))).toBe(true);
    expect(empty.some((row) => row.classId === "google-pro" && row.role === "green")).toBe(true);
    expect(empty.some((row) => row.classId === "meta-llama")).toBe(false);
    expect(aggregateModelClassStats({ usageRows: [], latencySamples: [], ledgerRows: [], includeOfferedClasses: false })).toEqual([]);

    // A retired class with history is shown, flagged as retired.
    const llama = classRow(
      aggregateModelClassStats({ usageRows: [usage("llama-4-scout", "strategy", 3, 0.03)], latencySamples: [], ledgerRows: [] }),
      "meta-llama",
      "green"
    );
    expect(llama.retiredClass).toBe(true);
    expect(llama.currentModels).toEqual([]);
    expect(llama.calls).toBe(3);
  });
});

describe("aggregateModelClassStats — latency and failure rate", () => {
  it("counts Red latency written under step 'red', pools class members, and reports p50 and p90 with n", () => {
    const latencyEvents = [
      { createdAt: "2026-09-10T10:00:00.000Z", payload: { step: "red", model: "mistral-medium-latest", durationMs: 4000, ok: true } },
      { createdAt: "2026-09-11T10:00:00.000Z", payload: { step: "red", model: "mistralai/mistral-medium-3-5", durationMs: 6000, ok: true } },
      { createdAt: "2026-07-20T10:00:00.000Z", payload: { step: "bear", model: "mistral-medium-latest", durationMs: 8000, ok: true } },
      { createdAt: "2026-09-12T10:00:00.000Z", payload: { step: "red", model: "mistral-medium-latest", durationMs: 200, ok: false } },
      { createdAt: "2026-09-12T10:00:00.000Z", payload: { step: "bull", model: "mistral-medium-latest", durationMs: 9000, ok: true } }
    ];
    const rows = aggregateModelClassStats({ usageRows: [], latencySamples: resolveLatencySamples({ latencyEvents }), ledgerRows: [] });
    const red = rows.find((row) => row.role === "red" && row.latencySamples > 0)!;
    expect(red.classLabel).toBe("Mistral Medium");
    expect(red.latencySamples).toBe(3);
    expect(red.latencyAuditSamples).toBe(3);
    expect(red.latencyUsageSamples).toBe(0);
    expect(red.p50LatencyMs).toBe(6000);
    expect(red.p90LatencyMs).toBe(8000);
    // Failures come from the audit: 1 failed attempt out of 4 timed attempts.
    expect(red.attempts).toBe(4);
    expect(red.failures).toBe(1);
    expect(red.failureRate).toBe(25);
    expectClassEqualsMembers(red);
    // The Green sample is on the Green row of the same class, not here.
    expect(rows.find((row) => row.classId === red.classId && row.role === "green")!.latencySamples).toBe(1);
  });

  it("never counts a call twice across the usage / audit cutover, and drops samples older than the window", () => {
    const usageLatencyRows = [
      { model: "gpt-6-sol", context: "strategy", latencyMs: 9000, createdAt: "2026-11-20T10:00:00.000Z" },
      { model: "gpt-6-sol", context: "strategy", latencyMs: 11000, createdAt: "2026-11-21T10:00:00.000Z" }
    ];
    const latencyEvents = [
      { createdAt: "2026-08-10T10:00:00.000Z", payload: { step: "bull", model: "gpt-5.5", durationMs: 5000, ok: true } },
      { createdAt: "2026-11-20T10:00:01.000Z", payload: { step: "bull", model: "gpt-6-sol", durationMs: 9100, ok: true } },
      { createdAt: "2026-11-21T10:00:01.000Z", payload: { step: "bull", model: "gpt-6-sol", durationMs: 11100, ok: true } },
      { createdAt: "2026-11-22T10:00:00.000Z", payload: { step: "bull", model: "gpt-6-sol", durationMs: 300, ok: false } }
    ];
    const latencySamples = resolveLatencySamples({ latencyEvents, usageLatencyRows, cutover: { green: "2026-11-20T10:00:00.000Z", red: null } });
    const allTime = classRow(aggregateModelClassStats({ usageRows: [], latencySamples, ledgerRows: [] }), "openai-sol", "green");
    expect(allTime.latencySamples).toBe(3);
    expect(allTime.latencyUsageSamples).toBe(2);
    expect(allTime.latencyAuditSamples).toBe(1);
    expect(allTime.attempts).toBe(4);
    expect(allTime.failureRate).toBe(25);
    // gpt-5.5 was the Sol-tier model before the class names existed: its August sample is in the
    // class total (1 audit sample) next to gpt-6-sol's two usage-timed calls.
    expectClassEqualsMembers(allTime);

    const windowed = classRow(
      aggregateModelClassStats({ usageRows: [], latencySamples, ledgerRows: [], sinceIso: "2026-11-01T00:00:00.000Z" }),
      "openai-sol",
      "green"
    );
    expect(windowed.latencySamples).toBe(2);
    expect(windowed.attempts).toBe(3);
  });

  it("shows OpenRouter's generation time as its own figure, never in place of ours", () => {
    const openRouterLatency: OpenRouterSeatLatencyRow[] = [
      { classId: "google-pro", seat: "green", hour: "2026-11-20 10:00:00", requestCount: 10, p50GenerationMs: 20_000, p90GenerationMs: 40_000, p50LatencyMs: 900, modelPermaslug: "google/gemini-4-neon-20261101" },
      { classId: "google-pro", seat: "green", hour: "2026-11-20 11:00:00", requestCount: 30, p50GenerationMs: 30_000, p90GenerationMs: 50_000, p50LatencyMs: 1_100, modelPermaslug: "google/gemini-4-neon-20261101" },
      { classId: "google-pro", seat: "green", hour: "2026-08-02 09:00:00", requestCount: 5, p50GenerationMs: 60_000, p90GenerationMs: 90_000, p50LatencyMs: null, modelPermaslug: "google/gemini-3.1-pro-preview-20260715" },
      { classId: "google-pro", seat: "red", hour: "2026-11-20 10:00:00", requestCount: 4, p50GenerationMs: 8_000, p90GenerationMs: null, p50LatencyMs: 700, modelPermaslug: "google/gemini-4-neon-20261101" }
    ];
    const latencySamples = resolveLatencySamples({
      latencyEvents: [{ createdAt: "2026-11-20T10:05:00.000Z", payload: { step: "bull", model: "gemini-4-neon", durationMs: 1500, ok: true } }]
    });
    const rows = aggregateModelClassStats({ usageRows: [], latencySamples, ledgerRows: [], openRouterLatency });
    const green = classRow(rows, "google-pro", "green");
    // Ours stays ours.
    expect(green.p50LatencyMs).toBe(1500);
    expect(green.latencySamples).toBe(1);
    // OpenRouter's is separate: request-weighted medians of the hourly values.
    expect(green.openRouter).toEqual({
      requests: 45,
      hours: 3,
      p50GenerationMs: 30_000,
      p90GenerationMs: 50_000,
      p50LatencyMs: 1_100,
      models: [
        { slug: "google/gemini-4-neon-20261101", requests: 40 },
        { slug: "google/gemini-3.1-pro-preview-20260715", requests: 5 }
      ]
    });
    expect(classRow(rows, "google-pro", "red").openRouter).toMatchObject({ requests: 4, p50GenerationMs: 8_000, p90GenerationMs: null });
    // The window drops OpenRouter hours older than it, like every other figure.
    const windowed = classRow(
      aggregateModelClassStats({ usageRows: [], latencySamples, ledgerRows: [], openRouterLatency, sinceIso: "2026-11-01T00:00:00.000Z" }),
      "google-pro",
      "green"
    );
    expect(windowed.openRouter).toMatchObject({ requests: 40, hours: 2 });
    // A class with no OpenRouter rows shows none (never a zero).
    expect(classRow(rows, "google-flash", "green").openRouter).toBeNull();
  });
});

describe("aggregateModelClassStats — decisions from the ledger", () => {
  const RED = { redModel: "mistral-medium-latest", redModelCanonical: "mistral-medium-latest" };
  const ledgerRows: ModelClassLedgerRowLike[] = [
    // g1: executed winner, approved.  Decided in June: outside a November window.
    ledger({ id: "g1", decidedAt: "2026-06-01T15:00:00.000Z", executed: true, outcomeBasis: "fill", outcomeStatus: "won", returnPct: 2, alphaPct: 1, pnlUsd: 20, redVerdict: "approve", ...RED }),
    // g2: executed loser at half size: the haircut saved money.
    ledger({ id: "g2", decidedAt: "2026-11-10T15:00:00.000Z", executed: true, outcomeBasis: "fill", outcomeStatus: "lost", returnPct: -1, alphaPct: -0.5, pnlUsd: -10, redVerdict: "approve-at-half", ...RED }),
    // g3: an Argon proposal (same Pro class), filled but still open: counted, not graded.
    ledger({ id: "g3", decidedAt: "2026-11-11T15:00:00.000Z", greenModel: "gemini-4-argon", greenModelCanonical: "gemini-4-argon", executed: true, outcomeBasis: "fill", outcomeStatus: "open", redVerdict: "approve", ...RED }),
    // g4 / g5: the same setup vetoed twice within 7 days: one scenario.  g4 is before the window.
    ledger({ id: "g4", decidedAt: "2026-10-30T15:00:00.000Z", symbol: "NVDA", redVerdict: "reject", outcomeBasis: "counterfactual", cfReturn5d: -3, ...RED }),
    ledger({ id: "g5", decidedAt: "2026-11-02T15:00:00.000Z", symbol: "nvda", redVerdict: "reject", outcomeBasis: "counterfactual", cfReturn5d: -2, ...RED }),
    // g6: a vetoed idea that would have made money (the veto was wrong).
    ledger({ id: "g6", decidedAt: "2026-11-12T15:00:00.000Z", symbol: "AMD", greenModel: "gemini-4-argon", greenModelCanonical: "gemini-4-argon", redVerdict: "reject", outcomeBasis: "counterfactual", cfReturn5d: 4, ...RED }),
    // g7: the owner staged this one from the phone.  No model proposed it.
    ledger({ id: "g7", runId: "mobile:abc", decidedAt: "2026-11-13T15:00:00.000Z", greenModel: null, greenModelCanonical: null, redModel: null, redModelCanonical: null, redVerdict: "not-reviewed", attribution: "manual", executed: true, outcomeBasis: "fill", outcomeStatus: "won", returnPct: 5, pnlUsd: 50 }),
    // g8: no model recorded for either seat and none recoverable.
    ledger({ id: "g8", decidedAt: "2026-11-14T15:00:00.000Z", greenModel: null, greenModelCanonical: null, redModel: null, redModelCanonical: null, redVerdict: "approve", attribution: "unknown" }),
    // g9: proposer recovered from usage rows; the Red chain was unavailable.
    ledger({ id: "g9", decidedAt: "2026-11-15T15:00:00.000Z", attribution: "inferred", redVerdict: "unavailable", ...RED }),
    // g10: a protective exit the app's own rules wrote.  No model proposed it and nothing is missing.
    ledger({ id: "g10", decidedAt: "2026-11-16T15:00:00.000Z", symbol: "HOLD", side: "sell", greenModel: null, greenModelCanonical: null, redModel: null, redModelCanonical: null, redVerdict: "not-reviewed", attribution: "system", executed: true, outcomeBasis: "fill", outcomeStatus: "won", returnPct: 3, pnlUsd: 30 })
  ];

  it("Green: proposals, what became of them, and graded outcomes with their n", () => {
    const green = classRow(aggregateModelClassStats({ usageRows: [], latencySamples: [], ledgerRows }), "google-pro", "green");
    expect(green.decisions).toBe(7);
    expect(green.green).toEqual({
      proposals: 7,
      filled: 3,
      vetoed: 3,
      halved: 1,
      inferred: 1,
      executedGraded: 2,
      winRate: 50,
      avgReturnPct: 0.5,
      alphaGraded: 2,
      avgAlphaPct: 0.25,
      totalPnlUsd: 10,
      pnlCount: 2,
      // g4 (lost) and g6 (won) are scored; g5 repeats g4's setup and is left out.
      counterfactualGraded: 2,
      counterfactualWinRate: 50,
      avgCounterfactualReturnPct: 0.5,
      counterfactualRepeats: 1
    });
    expect(green.graded).toBe(4);
    // Neon and Argon are both in the Pro class; each keeps its own share.
    expect(green.members.map((member) => [member.model, member.decisions])).toEqual([
      ["gemini-4-neon", 5],
      ["gemini-4-argon", 2]
    ]);
    expect(green.members[0].slugCounts).toEqual([{ slug: "gemini-4-neon", kind: "requested", calls: 0, decisions: 5 }]);
    expectClassEqualsMembers(green);
  });

  it("Red: verdict counts, vetoes proved right, half-size haircuts and approvals", () => {
    const rows = aggregateModelClassStats({ usageRows: [], latencySamples: [], ledgerRows });
    const red = rows.find((row) => row.role === "red" && row.decisions > 0)!;
    expect(red.classLabel).toBe("Mistral Medium");
    expect(red.red).toEqual({
      reviewed: 6,
      approved: 2,
      halved: 1,
      rejected: 3,
      unavailable: 1,
      // g4 right (idea lost 3%), g6 wrong (idea gained 4%); g5 is a repeat veto.
      vetoGraded: 2,
      vetoRightRate: 50,
      avgForgoneReturnPct: 0.5,
      vetoRepeats: 1,
      halfGraded: 1,
      halfSavedRate: 100,
      avgHalfReturnPct: -1,
      approvedGraded: 1,
      approvedWinRate: 100,
      avgApprovedReturnPct: 2
    });
    expect(red.decisions).toBe(6);
    expect(red.graded).toBe(4);
    expectClassEqualsMembers(red);
    // Only one Red class reviewed anything.
    expect(rows.filter((row) => row.role === "red" && modelClassRowHasData(row))).toHaveLength(1);
  });

  it("keeps owner-staged trades in a Manual bucket and counts decisions no model can be credited with", () => {
    expect(isManualLedgerRow({ attribution: "manual", runId: "run-1" })).toBe(true);
    expect(isManualLedgerRow({ attribution: "recorded", runId: "chat:42" })).toBe(true);
    expect(isManualLedgerRow({ attribution: "recorded", runId: "run-1" })).toBe(false);

    const buckets = aggregateDecisionSideBuckets({ ledgerRows });
    expect(buckets.manual).toMatchObject({ proposals: 1, filled: 1, executedGraded: 1, winRate: 100, avgReturnPct: 5, totalPnlUsd: 50 });
    expect(buckets.unattributed).toEqual({ green: 1, red: 1 });
    // The manual trade is in no class row of either seat.
    const rows = aggregateModelClassStats({ usageRows: [], latencySamples: [], ledgerRows });
    expect(sum(rows.filter((row) => row.role === "green").map((row) => row.decisions))).toBe(7);
    expect(rows.some((row) => row.classId === "manual" || row.classLabel === "Manual")).toBe(false);
  });

  it("counts rule-written proposals apart: never a model, never a class, never the data gap", () => {
    expect(isSystemLedgerRow({ attribution: "system", runId: "run-1" })).toBe(true);
    expect(isSystemLedgerRow({ attribution: "unknown", runId: "run-1" })).toBe(false);
    expect(isSystemLedgerRow({ attribution: "recorded", runId: "run-1" })).toBe(false);
    // An owner-staged trade is Manual first, whatever its attribution column says.
    expect(isSystemLedgerRow({ attribution: "system", runId: "mobile:abc" })).toBe(false);

    // g10 is the rule-written exit: one App Rules proposal, and the gap figure still counts only
    // g8 (a model proposed it and none was recorded).
    const buckets = aggregateDecisionSideBuckets({ ledgerRows });
    expect(buckets.systemRules).toBe(1);
    expect(buckets.unattributed).toEqual({ green: 1, red: 1 });
    // Its winning fill is in nobody's record: not the Manual bucket, not a class, not a model.
    expect(buckets.manual).toMatchObject({ proposals: 1, totalPnlUsd: 50 });
    const rows = aggregateModelClassStats({ usageRows: [], latencySamples: [], ledgerRows });
    expect(sum(rows.filter((row) => row.role === "green").map((row) => row.decisions))).toBe(7);
    expect(sum(rows.filter((row) => row.role === "green").map((row) => row.green?.totalPnlUsd ?? 0))).toBe(10);
    expect(rows.some((row) => /system|app rule/i.test(`${row.classId} ${row.classLabel}`))).toBe(false);

    // Even a rule-written row that somehow carried a model id is not credited to that model, and a
    // review of it is still the reviewing model's review.
    const stray = [
      ledger({ id: "s1", attribution: "system", side: "sell", executed: true, outcomeBasis: "fill", outcomeStatus: "won", returnPct: 9, pnlUsd: 90, redVerdict: "approve", ...RED }),
      ledger({ id: "s2", attribution: "system", side: "sell", greenModel: null, greenModelCanonical: null, redModel: null, redModelCanonical: null, redVerdict: "reject" })
    ];
    const strayRows = aggregateModelClassStats({ usageRows: [], latencySamples: [], ledgerRows: stray, includeOfferedClasses: false });
    expect(strayRows.filter((row) => row.role === "green")).toEqual([]);
    expect(strayRows.filter((row) => row.role === "red").map((row) => [row.classLabel, row.red?.reviewed])).toEqual([["Mistral Medium", 1]]);
    // s2's veto has no recorded reviewer: that IS a gap on the Red seat, and still none on Green.
    expect(aggregateDecisionSideBuckets({ ledgerRows: stray })).toMatchObject({ systemRules: 2, unattributed: { green: 0, red: 1 } });

    // The window applies to the count like every other figure.
    expect(aggregateDecisionSideBuckets({ ledgerRows, sinceIso: "2026-11-17T00:00:00.000Z" }).systemRules).toBe(0);
    expect(aggregateDecisionSideBuckets({ ledgerRows, sinceIso: "2026-11-16T00:00:00.000Z" })).toMatchObject({
      systemRules: 1,
      unattributed: { green: 0, red: 0 }
    });
  });

  it("windows every decision figure by decision time, and still knows a repeat whose first veto fell before the window", () => {
    const sinceIso = "2026-11-01T00:00:00.000Z";
    const rows = aggregateModelClassStats({ usageRows: [], latencySamples: [], ledgerRows, sinceIso });
    const green = classRow(rows, "google-pro", "green");
    expect(green.green).toMatchObject({
      proposals: 5,
      filled: 2,
      vetoed: 2,
      halved: 1,
      executedGraded: 1,
      winRate: 0,
      avgReturnPct: -1,
      totalPnlUsd: -10,
      // g5 is inside the window but repeats g4 (decided two days before it), so it is not scored.
      counterfactualGraded: 1,
      counterfactualWinRate: 100,
      counterfactualRepeats: 1
    });
    const red = rows.find((row) => row.role === "red" && row.decisions > 0)!;
    expect(red.red).toMatchObject({ reviewed: 4, approved: 1, halved: 1, rejected: 2, unavailable: 1, vetoGraded: 1, vetoRightRate: 0, vetoRepeats: 1, approvedGraded: 0, approvedWinRate: null });
    expect(aggregateDecisionSideBuckets({ ledgerRows, sinceIso: "2026-11-14T00:00:00.000Z" })).toMatchObject({
      manual: { proposals: 0, winRate: null, totalPnlUsd: null },
      unattributed: { green: 1, red: 1 }
    });
  });

  it("scores each deciding class on its own first decision, and never shows a rate without samples", () => {
    // Two Green classes propose the same vetoed setup a day apart: each is scored once.
    const twoClasses = [
      ledger({ id: "a1", symbol: "TSLA", decidedAt: "2026-11-10T15:00:00.000Z", redVerdict: "reject", cfReturn5d: 1 }),
      ledger({ id: "a2", symbol: "TSLA", decidedAt: "2026-11-11T15:00:00.000Z", greenModel: "gpt-6-sol", greenModelCanonical: "gpt-6-sol", redVerdict: "reject", cfReturn5d: 1, redModel: "claude-sonnet-latest", redModelCanonical: "claude-sonnet-latest" })
    ];
    const rows = aggregateModelClassStats({ usageRows: [], latencySamples: [], ledgerRows: twoClasses });
    expect(classRow(rows, "google-pro", "green").green).toMatchObject({ counterfactualGraded: 1, counterfactualRepeats: 0 });
    expect(classRow(rows, "openai-sol", "green").green).toMatchObject({ counterfactualGraded: 1, counterfactualRepeats: 0 });
    expect(classRow(rows, "anthropic-sonnet", "red").red).toMatchObject({ vetoGraded: 1, vetoRightRate: 0, vetoRepeats: 0 });

    // No samples: the rate is null (the view shows a dash), never 0%.
    const idle = classRow(rows, "google-flash", "green");
    expect(idle.green).toMatchObject({ proposals: 0, winRate: null, avgReturnPct: null, totalPnlUsd: null, counterfactualWinRate: null });
    expect(idle.failureRate).toBeNull();
    expect(idle.avgCostUsd).toBeNull();
    expect(idle.p50LatencyMs).toBeNull();

    // Sample-size honesty reuses the per-model thresholds.
    expect(modelClassSampleTier(0, "live")).toBe("none");
    expect(modelClassSampleTier(2, "live")).toBe("thin");
    expect(modelClassSampleTier(3, "live")).toBe("ok");
    expect(modelClassSampleTier(19, "perf")).toBe("thin");
    expect(modelClassSampleTier(20, "perf")).toBe("ok");
  });
});

describe("ST-4692 review: class figures", () => {
  it("scores a setup on its first decision that has a hindsight return, not on an unscorable first row (class-stats-6)", () => {
    const rows = [
      // Day 0: placing failed, no hindsight return.  Day 2: vetoed, the idea lost 4%.
      ledger({ id: "u1", symbol: "NVDA", decidedAt: "2026-11-10T15:00:00.000Z", redVerdict: "approve", ...{ redModel: "mistral-medium-latest", redModelCanonical: "mistral-medium-latest" } }),
      ledger({ id: "u2", symbol: "NVDA", decidedAt: "2026-11-12T15:00:00.000Z", redVerdict: "reject", cfReturn5d: -4 }),
      // Day 4: the same setup again, now a repeat of the scored day-2 decision.
      ledger({ id: "u3", symbol: "NVDA", decidedAt: "2026-11-14T15:00:00.000Z", redVerdict: "reject", cfReturn5d: -1 })
    ];
    const out = aggregateModelClassStats({ usageRows: [], latencySamples: [], ledgerRows: rows });
    expect(classRow(out, "google-pro", "green").green).toMatchObject({ counterfactualGraded: 1, counterfactualRepeats: 1, avgCounterfactualReturnPct: -4 });
    expect(classRow(out, "mistral-medium", "red").red).toMatchObject({ vetoGraded: 1, vetoRepeats: 1, vetoRightRate: 100 });
    // An unscorable veto first, a scorable one second: the setup is scored once.
    const vetoes = [
      ledger({ id: "v1", symbol: "AMD", decidedAt: "2026-11-10T15:00:00.000Z", redVerdict: "reject" }),
      ledger({ id: "v2", symbol: "AMD", decidedAt: "2026-11-11T15:00:00.000Z", redVerdict: "reject", cfReturn5d: 3 })
    ];
    const vetoRow = classRow(aggregateModelClassStats({ usageRows: [], latencySamples: [], ledgerRows: vetoes }), "mistral-medium", "red");
    expect(vetoRow.red).toMatchObject({ rejected: 2, vetoGraded: 1, vetoRepeats: 0, vetoRightRate: 0 });
    // The Manual bucket follows the same rule.
    const manual = [
      ledger({ id: "m1", runId: "mobile:1", attribution: "manual", symbol: "TSLA", decidedAt: "2026-11-10T15:00:00.000Z", redVerdict: "not-reviewed" }),
      ledger({ id: "m2", runId: "mobile:2", attribution: "manual", symbol: "TSLA", decidedAt: "2026-11-11T15:00:00.000Z", redVerdict: "reject", cfReturn5d: 2 })
    ];
    expect(aggregateDecisionSideBuckets({ ledgerRows: manual }).manual).toMatchObject({ counterfactualGraded: 1, counterfactualRepeats: 0 });
  });

  it("leaves calls with no recorded cost out of cost per call and shows no average when none has one (D9)", () => {
    const out = aggregateModelClassStats({
      usageRows: [
        usage("openai/gpt-6-astra", "red-team", 7, 2.38, { uncostedCalls: 0 }),
        usage("gpt-6-astra", "red-team", 6, 0, { uncostedCalls: 6 }),
        usage("muse-wonder-1.0-contributor", "strategy", 4, 0, { uncostedCalls: 4 })
      ],
      latencySamples: [],
      ledgerRows: []
    });
    const astra = classRow(out, "openai-astra", "red");
    expect(astra.calls).toBe(13);
    expect(astra.uncostedCalls).toBe(6);
    expect(astra.avgCostUsd).toBeCloseTo(0.34, 6);
    // One own id (the vendor prefix is a routing spelling), so one member.
    expect(astra.members.map((member) => [member.model, member.calls, member.uncostedCalls])).toEqual([["gpt-6-astra", 13, 6]]);
    expect(astra.members[0].avgCostUsd).toBeCloseTo(0.34, 6);
    const wonder = classRow(out, "meta-wonder", "green");
    expect(wonder.avgCostUsd).toBeNull();
    expect(wonder.uncostedCalls).toBe(4);
    expectClassEqualsMembers(astra);
  });

  it("counts replies with no usable content and replies after the soft timeout as failed attempts, never as calls or samples (D8, class-stats-3)", () => {
    const latencySamples = resolveLatencySamples({
      latencyEvents: [
        { createdAt: "2026-11-20T10:00:00.000Z", payload: { step: "bull", model: "kimi-latest", durationMs: 20_000, ok: true } },
        { createdAt: "2026-11-20T11:00:00.000Z", payload: { step: "bull", model: "kimi-latest", durationMs: 75_000, ok: true, late: true } }
      ],
      usageLatencyRows: [{ model: "kimi-latest", context: "strategy", latencyMs: 9_000, createdAt: "2026-11-20T12:00:00.000Z", ok: false }],
      cutover: { green: null, red: null }
    });
    const out = aggregateModelClassStats({
      usageRows: [
        usage("kimi-latest", "strategy", 1, 0.02),
        usage("kimi-latest", "strategy", 1, 0.03, { failed: true }),
        usage("kimi-latest", "strategy-late", 1, 0.04)
      ],
      latencySamples,
      ledgerRows: []
    });
    const kimi = classRow(out, "moonshot-kimi", "green");
    expect(kimi.calls).toBe(1);
    expect(kimi.avgCostUsd).toBeCloseTo(0.02, 6);
    expect(kimi.failedCalls).toBe(1);
    expect(kimi.failedCostUsd).toBeCloseTo(0.03, 6);
    expect(kimi.totalCostUsd).toBeCloseTo(0.09, 6);
    expect(kimi.latencySamples).toBe(1);
    expect(kimi.p50LatencyMs).toBe(20_000);
    expect(kimi.attempts).toBe(3);
    expect(kimi.failures).toBe(2);
    expect(kimi.timedOut).toBe(1);
    expectClassEqualsMembers(kimi);
  });

  it("says when the timing record starts after the class's first call in the window (class-stats-7)", () => {
    const usageRows = [usage("gpt-5.5", "red-team", 44, 4.4, { firstAt: "2026-06-23T10:00:00.000Z", lastAt: "2026-06-30T10:00:00.000Z" })];
    const latencySamples = resolveLatencySamples({
      latencyEvents: [{ createdAt: "2026-09-02T10:00:00.000Z", payload: { step: "red", model: "gpt-5.6-sol", durationMs: 300, ok: false } }]
    });
    const sol = classRow(
      aggregateModelClassStats({ usageRows, latencySamples, ledgerRows: [], timingSince: { red: "2026-09-01T10:00:00.000Z" } }),
      "openai-sol",
      "red"
    );
    expect(sol.timedSince).toBe("2026-09-01T10:00:00.000Z");
    // No disclosure when the timing record covers every call shown.
    const covered = classRow(
      aggregateModelClassStats({ usageRows, latencySamples, ledgerRows: [], timingSince: { red: "2026-06-01T10:00:00.000Z" } }),
      "openai-sol",
      "red"
    );
    expect(covered.timedSince).toBeNull();
  });
});

// ---- the whole report against a temp database ---------------------------------------------------

const NOW = new Date("2026-11-29T12:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60_000).toISOString();

/** One usage row: `userId` given, the other required fields defaulted, the rest typed (tsc checks
 *  every field passed). */
async function seedUsage(entry: Partial<LlmUsageEntry> & Pick<LlmUsageEntry, "userId">): Promise<void> {
  const { recordLlmUsage } = await import("../src/lib/llm-usage");
  recordLlmUsage({ provider: "openrouter", keySource: "user", promptTokens: 100, completionTokens: 50, ...entry });
}

async function seedLatencyAudit(userId: string, createdAt: string, payload: unknown): Promise<void> {
  const { getDb } = await import("../src/lib/db");
  getDb()
    .prepare("INSERT INTO audit_events (id, user_id, connected_account_id, created_at, kind, payload) VALUES (?, ?, NULL, ?, 'llm_call_latency', ?)")
    .run(randomUUID(), userId, createdAt, typeof payload === "string" ? payload : JSON.stringify(payload));
}

function fullLedgerRow(userId: string, overrides: Partial<ModelDecisionLedgerRow>): ModelDecisionLedgerRow {
  return {
    id: `proposal-${randomUUID()}`,
    userId,
    connectedAccountId: null,
    accountEnvironment: "paper",
    runId: `run-${randomUUID()}`,
    decidedAt: daysAgo(5),
    symbol: "NVDA",
    side: "buy",
    instrument: "equity",
    orderType: "limit",
    thesisTag: "Momentum",
    proposedThesisTag: null,
    regime: "risk-on",
    confidence: 0.7,
    notional: 1000,
    promptVersion: "v1",
    greenModel: "gemini-4-neon",
    greenModelCanonical: "gemini-4-neon",
    greenClass: "google-pro",
    greenEffort: "medium",
    greenSelection: null,
    redModel: "mistral-medium-latest",
    redModelCanonical: "mistral-medium-latest",
    redClass: "mistral-medium",
    redEffort: "medium",
    redSelection: null,
    redVerdict: "approve",
    redTrigger: null,
    humanOverride: false,
    proposalStatus: "filled",
    executed: true,
    outcomeBasis: "fill",
    outcomeStatus: "won",
    returnPct: 2,
    alphaPct: 1,
    pnlUsd: 20,
    ret15m: null,
    ret1h: null,
    ret1d: null,
    ret1w: null,
    excess1d: null,
    excess1w: null,
    cfReturn5d: null,
    cfStatus: null,
    outcomeMeasuredAt: daysAgo(1),
    attribution: "recorded",
    firstRecordedAt: daysAgo(5),
    updatedAt: daysAgo(1),
    ...overrides
  };
}

async function seedLedger(row: ModelDecisionLedgerRow): Promise<void> {
  const { getDb } = await import("../src/lib/db");
  const { modelDecisionLedgerRowToDb } = await import("../src/lib/model-decision-ledger");
  const values = modelDecisionLedgerRowToDb(row);
  const names = Object.keys(values);
  getDb()
    .prepare(`INSERT INTO model_decision_ledger (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
    .run(...Object.values(values));
}

describe("buildModelStatsReport — one window for every figure", () => {
  it("applies the window to usage, late spend, latency, decisions and the per-model raw ids", async () => {
    const userId = `class-stats-window-${randomUUID()}`;
    // Recent Green calls on the current Pro model; old ones on its pre-codename slug.
    for (let i = 0; i < 4; i += 1) {
      await seedUsage({ userId, model: "gemini-4-neon", servedModel: "gemini-4-neon-1101", context: "strategy", billedCostUsd: 0.1, createdAtOverride: daysAgo(5 + i) });
    }
    for (let i = 0; i < 6; i += 1) {
      await seedUsage({ userId, model: "google/gemini-3.1-pro-preview", context: "strategy", billedCostUsd: 0.05, createdAtOverride: daysAgo(200 + i) });
    }
    await seedUsage({ userId, model: "gemini-4-neon", context: "strategy-late", billedCostUsd: 0.4, createdAtOverride: daysAgo(6) });
    await seedUsage({ userId, model: "gemini-4-neon", context: "strategy-late", billedCostUsd: 0.3, createdAtOverride: daysAgo(150) });
    // Another context and another user must never leak in.
    await seedUsage({ userId, model: "gemini-4-neon", context: "chat", billedCostUsd: 9, createdAtOverride: daysAgo(2) });
    await seedUsage({ userId: `${userId}-other`, model: "gemini-4-neon", context: "strategy", billedCostUsd: 9, createdAtOverride: daysAgo(2) });

    // Latency: Green audits old and recent; Red audits under the current step name.
    await seedLatencyAudit(userId, daysAgo(210), { step: "bull", model: "google/gemini-3.1-pro-preview", durationMs: 30_000, ok: true });
    await seedLatencyAudit(userId, daysAgo(5), { step: "bull", model: "gemini-4-neon", durationMs: 10_000, ok: true });
    await seedLatencyAudit(userId, daysAgo(4), { step: "bull", model: "gemini-4-neon", durationMs: 500, ok: false });
    await seedLatencyAudit(userId, daysAgo(3), { step: "red", model: "mistral-medium-latest", durationMs: 4_000, ok: true });
    await seedLatencyAudit(userId, daysAgo(100), { step: "red", model: "mistral-medium-latest", durationMs: 6_000, ok: true });
    // A corrupt payload is skipped, it does not fail the read.
    await seedLatencyAudit(userId, daysAgo(2), "{not json");

    // Decisions: one recent executed winner, one old executed loser.
    await seedLedger(fullLedgerRow(userId, { decidedAt: daysAgo(5) }));
    await seedLedger(fullLedgerRow(userId, { decidedAt: daysAgo(180), symbol: "AMD", outcomeStatus: "lost", returnPct: -4, alphaPct: -2, pnlUsd: -40 }));
    // A protective exit the app's own rules wrote 40 days ago: no proposer, no reviewer.
    await seedLedger(
      fullLedgerRow(userId, {
        decidedAt: daysAgo(40),
        symbol: "HOLD",
        side: "sell",
        thesisTag: "Risk-Exit",
        regime: "Active Risk Check",
        greenModel: null,
        greenModelCanonical: null,
        greenClass: null,
        greenEffort: null,
        redModel: null,
        redModelCanonical: null,
        redClass: null,
        redEffort: null,
        redVerdict: "not-reviewed",
        attribution: "system"
      })
    );

    const { buildModelStatsReport, readSeatUsage } = await import("../src/lib/model-stats-report");
    // One read gives the grouped totals and, per seat, how many live calls fall on or after a
    // timing start (class-stats-7): the 6 old preview calls are before it, the 4 Neon calls after.
    const live = readSeatUsage(userId, undefined, { green: daysAgo(100) }).usageRows.filter((row) => row.context === "strategy");
    expect(live.reduce((total, row) => total + row.calls, 0)).toBe(10);
    expect(live.reduce((total, row) => total + (row.timedCalls ?? 0), 0)).toBe(4);
    const allTime = buildModelStatsReport({ userId, sinceDays: 0, benchmarkSummaries: [], now: NOW });
    const last30 = buildModelStatsReport({ userId, sinceDays: 30, benchmarkSummaries: [], now: NOW });
    const last90 = buildModelStatsReport({ userId, sinceDays: 90, benchmarkSummaries: [], now: NOW });
    expect([allTime.sinceDays, last30.sinceDays, last90.sinceDays]).toEqual([0, 30, 90]);

    // Class layer.
    const proAll = classRow(allTime.classes, "google-pro", "green");
    const pro30 = classRow(last30.classes, "google-pro", "green");
    expect([proAll.calls, pro30.calls]).toEqual([10, 4]);
    expect([proAll.lateCalls, pro30.lateCalls]).toEqual([2, 1]);
    expect(proAll.totalCostUsd).toBeCloseTo(4 * 0.1 + 6 * 0.05 + 0.7, 6);
    expect(pro30.totalCostUsd).toBeCloseTo(4 * 0.1 + 0.4, 6);
    // cs-v1 (behaviour change): Green's coverage start is the first timing record after its last
    // untimed call.  The Neon calls of days 6 to 8 and the preview calls of days 200 to 205 have no
    // latency and no audit that day, so Green is covered only from the day-5 audit, and the class
    // rows leave out the day-210 audit sample (it used to count in All Time).  The per-model row
    // below keeps it.
    expect([proAll.latencySamples, pro30.latencySamples]).toEqual([1, 1]);
    expect([proAll.attempts, pro30.attempts]).toEqual([2, 2]);
    expect([proAll.timedSince, pro30.timedSince]).toEqual([daysAgo(5), daysAgo(5)]);
    expect([proAll.timedCalls, pro30.timedCalls]).toEqual([1, 1]);
    expect(proAll.green).toMatchObject({ proposals: 2, executedGraded: 2, winRate: 50, totalPnlUsd: -20 });
    expect(pro30.green).toMatchObject({ proposals: 1, executedGraded: 1, winRate: 100, totalPnlUsd: 20 });
    expect(classRow(last90.classes, "google-pro", "green").green).toMatchObject({ proposals: 1 });
    // The class says what it is made of, including the id it ran as before the codename.
    expect(proAll.members.flatMap((member) => member.rawSlugs).sort()).toEqual(["gemini-4-neon", "gemini-4-neon-1101", "google/gemini-3.1-pro-preview"]);
    expect(pro30.members.flatMap((member) => member.rawSlugs).sort()).toEqual(["gemini-4-neon", "gemini-4-neon-1101"]);

    // Red latency recorded under step "red" is counted, and windowed.
    const redAll = allTime.classes.find((row) => row.role === "red" && row.latencySamples > 0)!;
    const red30 = last30.classes.find((row) => row.role === "red" && row.latencySamples > 0)!;
    expect(redAll.classLabel).toBe("Mistral Medium");
    expect([redAll.latencySamples, red30.latencySamples]).toEqual([2, 1]);
    expect([redAll.red?.reviewed, red30.red?.reviewed]).toEqual([2, 1]);

    // Per-model layer: own numbers (D7), windowed the same way, with the raw ids behind the row.
    // The pre-codename Pro calls are their own row, never Neon's.
    const neonAll = allTime.stats.find((row) => row.model === "gemini-4-neon" && row.role === "green")!;
    const neon30 = last30.stats.find((row) => row.model === "gemini-4-neon" && row.role === "green")!;
    expect([neonAll.liveCalls, neon30.liveCalls]).toEqual([4, 4]);
    expect([neonAll.lateCalls, neon30.lateCalls]).toEqual([2, 1]);
    expect([neonAll.latencySamples, neon30.latencySamples]).toEqual([1, 1]);
    expect(neonAll.sourceSlugs).toEqual([
      { slug: "gemini-4-neon", calls: 6, kind: "requested" },
      { slug: "gemini-4-neon-1101", calls: 4, kind: "served" }
    ]);
    expect(neon30.sourceSlugs).toEqual([
      { slug: "gemini-4-neon", calls: 5, kind: "requested" },
      { slug: "gemini-4-neon-1101", calls: 4, kind: "served" }
    ]);
    const previewAll = allTime.stats.find((row) => row.model === "gemini-3.1-pro-preview" && row.role === "green")!;
    expect(previewAll).toMatchObject({ liveCalls: 6, latencySamples: 1 });
    expect(previewAll.sourceSlugs).toEqual([{ slug: "google/gemini-3.1-pro-preview", calls: 6, kind: "requested" }]);
    // The alias row never borrows Neon's served model, and Neon's own served model is its own.
    expect(neonAll.servedModel).toBe("gemini-4-neon-1101");
    expect(previewAll.servedModel).toBeUndefined();
    expect(allTime.latencyAuditTruncated).toBe(false);
    // cs-v1 (behaviour change): Green used to report its first audit (day 210); its calls of days
    // 6 to 8 were never timed, so its coverage starts at the next timing record, the day-5 audit.
    // Red has no untimed call, so its start is still its first audit.
    expect(allTime.latencySources).toEqual({
      green: { usageSince: null, timingSince: daysAgo(5) },
      red: { usageSince: null, timingSince: daysAgo(100) }
    });
    expect(allTime.manual.proposals).toBe(0);
    expect(allTime.unattributed).toEqual({ green: 0, red: 0 });
    // The rule-written exit is reported as its own count, windowed like everything else, and it
    // is in no class row (the Pro class still has exactly its two model proposals) and no gap.
    expect([allTime.systemRules, last90.systemRules, last30.systemRules]).toEqual([1, 1, 0]);
    expect(last90.unattributed).toEqual({ green: 0, red: 0 });
    expect(allTime.classes.filter((row) => row.role === "green").reduce((total, row) => total + row.decisions, 0)).toBe(2);
  });

  it("windows per-model reviewer veto value-add by when the veto was issued", async () => {
    const userId = `class-stats-veto-${randomUUID()}`;
    const { getDb, insertSkippedCounterfactualCandidate, markSkippedCounterfactualMatured } = await import("../src/lib/db");
    const veto = (runId: string, symbol: string, returnPct: number, vetoedAt: string) => {
      getDb()
        .prepare("INSERT INTO audit_events (id, user_id, connected_account_id, created_at, kind, payload) VALUES (?, ?, NULL, ?, 'proposal_rejected_by_red_team', ?)")
        .run(randomUUID(), userId, vetoedAt, JSON.stringify({ runId, symbol, side: "buy", thesisTag: "Momentum", reason: "Overbought.", model: "mistral-medium-latest" }));
      // The counterfactual pipeline stores the normalised symbol; the audit keeps what was sent.
      const stored = symbol.toUpperCase();
      insertSkippedCounterfactualCandidate({ userId, runId, symbol: stored, snapshotAt: vetoedAt, refPrice: 100, horizonDays: 5, targetDate: vetoedAt.slice(0, 10) });
      markSkippedCounterfactualMatured({
        id: `${userId}:${runId}:${stored}:5`,
        userId,
        exitDate: vetoedAt.slice(0, 10),
        exitPrice: 100 * (1 + returnPct / 100),
        returnPct,
        checkedAt: vetoedAt
      });
    };
    veto("veto-recent", "NVDA", -4, daysAgo(5));
    // Lower-case symbol in the audit: the veto still finds its date through the normalised key.
    veto("veto-old", "amd", 6, daysAgo(120));

    const { buildModelStatsReport, listRedTeamVetoDates } = await import("../src/lib/model-stats-report");
    expect(listRedTeamVetoDates(userId, 5000)).toEqual(
      new Map([
        ["veto-recent:NVDA", daysAgo(5)],
        ["veto-old:AMD", daysAgo(120)]
      ])
    );
    const reviewerPerf = (sinceDays: number) =>
      buildModelStatsReport({ userId, sinceDays, benchmarkSummaries: [], now: NOW }).stats.find(
        (row) => row.model === "mistral-medium-latest" && row.role === "red"
      )!.reviewerPerf;
    expect(reviewerPerf(0)).toMatchObject({ maturedVetoes: 2, vetoValueAddRate: 50, avgReturnPct: 1 });
    expect(reviewerPerf(30)).toEqual({ maturedVetoes: 1, vetoValueAddRate: 100, survivorRiskHitRate: 0, avgReturnPct: -4 });
    expect(reviewerPerf(365)).toMatchObject({ maturedVetoes: 2 });
  });

  it("reads successes from llm_usage.latency_ms from the first such row on, without double counting the audit", async () => {
    const userId = `class-stats-cutover-${randomUUID()}`;
    // Before the cutover the audit is the only timing record.
    await seedLatencyAudit(userId, daysAgo(40), { step: "bull", model: "gpt-6-sol", durationMs: 5_000, ok: true });
    // From the cutover on, the usage row times the call AND the audit is still written, a moment
    // EARLIER than the row (the audit when the fetch settles, the row after the body is read):
    // class-stats-8.  The old seed put both at one instant, which hid the double count.
    await seedUsage({ userId, model: "gpt-6-sol", context: "strategy", latencyMs: 9_000, status: "success", createdAtOverride: daysAgo(10) });
    await seedLatencyAudit(userId, new Date(Date.parse(daysAgo(10)) - 5).toISOString(), { step: "bull", model: "gpt-6-sol", durationMs: 9_050, ok: true });
    await seedUsage({ userId, model: "gpt-6-sol", context: "strategy", latencyMs: 11_000, status: "success", createdAtOverride: daysAgo(8) });
    await seedLatencyAudit(userId, daysAgo(8), { step: "bull", model: "gpt-6-sol", durationMs: 11_050, ok: true });
    // A failed attempt writes no usage row.
    await seedLatencyAudit(userId, daysAgo(7), { step: "bull", model: "gpt-6-sol", durationMs: 250, ok: false });
    // Red has no usage latency yet: its audit successes stand.
    await seedUsage({ userId, model: "claude-sonnet-latest", context: "red-team", createdAtOverride: daysAgo(9) });
    await seedLatencyAudit(userId, daysAgo(9), { step: "red", model: "claude-sonnet-latest", durationMs: 7_000, ok: true });

    const { buildModelStatsReport, getUsageLatencyCutover, listUsageLatencyRows } = await import("../src/lib/model-stats-report");
    // The cutover also carries the first timed call's own latency, which pairs its audit (class-stats-8).
    expect(getUsageLatencyCutover(userId)).toEqual({ green: daysAgo(10), red: null, greenFirstLatencyMs: 9_000, redFirstLatencyMs: null });
    expect(listUsageLatencyRows(userId).map((row) => row.latencyMs).sort((a, b) => a - b)).toEqual([9_000, 11_000]);

    const report = buildModelStatsReport({ userId, sinceDays: 0, benchmarkSummaries: [], now: NOW });
    expect(report.latencySources).toEqual({
      green: { usageSince: daysAgo(10), timingSince: daysAgo(40) },
      red: { usageSince: null, timingSince: daysAgo(9) }
    });
    const sol = classRow(report.classes, "openai-sol", "green");
    expect(sol.latencySamples).toBe(3);
    expect(sol.latencyUsageSamples).toBe(2);
    expect(sol.latencyAuditSamples).toBe(1);
    expect(sol.p50LatencyMs).toBe(9_000);
    expect(sol.attempts).toBe(4);
    expect(sol.failures).toBe(1);
    expect(report.stats.find((row) => row.model === "gpt-6-sol" && row.role === "green")).toMatchObject({ latencySamples: 3, p50LatencyMs: 9_000 });
    expect(classRow(report.classes, "anthropic-sonnet", "red")).toMatchObject({ latencySamples: 1, latencyAuditSamples: 1, p50LatencyMs: 7_000 });

    // The cutover is a fact about the data, not about the window: a 30-day view uses the same T0.
    const last30 = buildModelStatsReport({ userId, sinceDays: 30, benchmarkSummaries: [], now: NOW });
    expect(classRow(last30.classes, "openai-sol", "green")).toMatchObject({ latencySamples: 2, latencyUsageSamples: 2, latencyAuditSamples: 0, attempts: 3 });
  });

  it("starts a seat's timing coverage after its last untimed call and measures class rows from there (class-stats-7, cs-v1)", async () => {
    const userId = `class-stats-coverage-${randomUUID()}`;
    // Red, as in production: two audited days in July under the old "bear" step, for one model ...
    await seedLatencyAudit(userId, "2026-07-08T14:00:00.000Z", { step: "bear", model: "gemini-3.5-flash", durationMs: 3_000, ok: true });
    await seedUsage({ userId, model: "gemini-3.5-flash", context: "strategy-bear", billedCostUsd: 0.01, createdAtOverride: "2026-07-08T14:00:01.000Z" });
    // ... then weeks of Red calls nobody timed ...
    await seedUsage({ userId, model: "mistralai/mistral-small-2603", context: "red-team", billedCostUsd: 0.01, createdAtOverride: "2026-07-15T15:00:00.000Z" });
    await seedUsage({ userId, model: "gemini-3.5-flash", context: "red-team", billedCostUsd: 0.01, createdAtOverride: "2026-08-12T15:00:00.000Z" });
    // ... and from September 23 every Red call is timed.  Mistral Small's attempts were all refused
    // (a refusal writes no usage row).
    await seedLatencyAudit(userId, "2026-09-23T15:00:00.000Z", { step: "red", model: "mistralai/mistral-small-2603", durationMs: 200, ok: false });
    await seedLatencyAudit(userId, "2026-09-24T15:00:00.000Z", { step: "red", model: "mistralai/mistral-small-2603", durationMs: 200, ok: false });
    await seedLatencyAudit(userId, "2026-09-25T15:00:00.000Z", { step: "red", model: "gemini-3.5-flash", durationMs: 4_000, ok: true });
    await seedUsage({ userId, model: "gemini-3.5-flash", context: "red-team", billedCostUsd: 0.01, createdAtOverride: "2026-09-25T15:00:01.000Z" });
    // Green: one untimed call in June, then every call timed.  August 21 to 31 had no runs, so no
    // audits either: a stretch with no calls is not a hole, and Green's start stays July 8.
    await seedUsage({ userId, model: "gpt-6-sol", context: "strategy", billedCostUsd: 0.02, createdAtOverride: "2026-06-30T15:00:00.000Z" });
    for (const day of ["2026-07-08", "2026-08-20", "2026-09-01"]) {
      await seedLatencyAudit(userId, `${day}T15:00:00.000Z`, { step: "bull", model: "gpt-6-sol", durationMs: 5_000, ok: true });
      await seedUsage({ userId, model: "gpt-6-sol", context: "strategy", billedCostUsd: 0.02, createdAtOverride: `${day}T15:00:01.000Z` });
    }

    const { buildModelStatsReport, getSeatTimingSince, getUsageLatencyCutover, resetModelStatsReportCacheForTests } = await import("../src/lib/model-stats-report");
    resetModelStatsReportCacheForTests();
    expect(getSeatTimingSince(userId, getUsageLatencyCutover(userId))).toEqual({ green: "2026-07-08T15:00:00.000Z", red: "2026-09-23T15:00:00.000Z" });

    const report = buildModelStatsReport({ userId, sinceDays: 0, benchmarkSummaries: [], now: NOW });
    expect(report.latencySources.red.timingSince).toBe("2026-09-23T15:00:00.000Z");
    // The review's own example: Mistral Small's calls all predate the coverage, so the tiles say
    // Calls 1, none of them in the timed period, beside 2 of 2 failed attempts since September 23.
    expect(classRow(report.classes, "mistral-small", "red")).toMatchObject({
      calls: 1,
      timedSince: "2026-09-23T15:00:00.000Z",
      timedCalls: 0,
      attempts: 2,
      failures: 2,
      failureRate: 100,
      latencySamples: 0
    });
    // Gemini Flash's July audit predates the coverage: not in the class row (which says from when
    // it measures), still on the model's own row below.
    expect(classRow(report.classes, "google-flash", "red")).toMatchObject({
      calls: 3,
      timedSince: "2026-09-23T15:00:00.000Z",
      timedCalls: 1,
      latencySamples: 1,
      p50LatencyMs: 4_000,
      attempts: 1
    });
    expect(report.stats.find((row) => row.model === "gemini-3.5-flash" && row.role === "red")).toMatchObject({ latencySamples: 2 });
    // Green: the June call is before the coverage; the three timed calls are inside it.
    expect(classRow(report.classes, "openai-sol", "green")).toMatchObject({
      calls: 4,
      timedSince: "2026-07-08T15:00:00.000Z",
      timedCalls: 3,
      latencySamples: 3
    });
    resetModelStatsReportCacheForTests();
  });

  it("never lets a row without a latency written after the usage cutover move the coverage start (cs-v1)", async () => {
    const userId = `class-stats-coverage-guard-${randomUUID()}`;
    // Red is timed on its usage rows from October 1 (the cutover).
    await seedUsage({ userId, model: "minimax/minimax-m3", context: "red-team", billedCostUsd: 0.01, latencyMs: 3_000, status: "success", createdAtOverride: "2026-10-01T15:00:00.000Z" });
    await seedUsage({ userId, model: "minimax/minimax-m3", context: "red-team", billedCostUsd: 0.01, latencyMs: 3_500, status: "success", createdAtOverride: "2026-10-02T15:00:00.000Z" });
    // A later row with no latency, on a day with no audit: a writer bug, not a hole in the record.
    await seedUsage({ userId, model: "minimax/minimax-m3", context: "red-team", billedCostUsd: 0.01, createdAtOverride: "2026-10-03T15:00:00.000Z" });
    const { getSeatTimingSince, getUsageLatencyCutover } = await import("../src/lib/model-stats-report");
    expect(getSeatTimingSince(userId, getUsageLatencyCutover(userId)).red).toBe("2026-10-01T15:00:00.000Z");
  });

  it("reads uncosted calls, $0-with-tokens calls and failed replies from the database the D8 / D9 way (ui-copy-intent-7, class-stats-x1)", async () => {
    const userId = `class-stats-reader-${randomUUID()}`;
    const at = (minutes: number) => new Date(Date.parse(daysAgo(3)) + minutes * 60_000).toISOString();
    // A costed call.
    await seedUsage({ userId, model: "gpt-6-sol", context: "strategy", billedCostUsd: 0.05, latencyMs: 5_000, status: "success", createdAtOverride: at(0) });
    // Billed at $0 although tokens were used (stored at OpenRouter's fee only): no cost on record.
    await seedUsage({ userId, model: "gpt-6-sol", context: "strategy", billedCostUsd: 0, latencyMs: 6_000, status: "success", createdAtOverride: at(1) });
    // A Code CLI call: no per-call price, so no cost at all.
    await seedUsage({ userId, provider: "openai", keyRef: "code-cli", model: "gpt-6-sol", context: "strategy", latencyMs: 7_000, createdAtOverride: at(2) });
    // A reply with no usable content (D8): billed, timed fast, and a failed attempt.
    await seedUsage({ userId, model: "gpt-6-sol", context: "strategy", billedCostUsd: 0.03, latencyMs: 300, status: "error", createdAtOverride: at(3) });

    const { buildModelStatsReport, readSeatUsage, resetModelStatsReportCacheForTests } = await import("../src/lib/model-stats-report");
    resetModelStatsReportCacheForTests();
    const { usageRows, latencyRows } = readSeatUsage(userId);
    const live = usageRows.filter((row) => !row.failed);
    const failed = usageRows.filter((row) => row.failed);
    expect(live.reduce((total, row) => total + row.calls, 0)).toBe(3);
    expect(live.reduce((total, row) => total + (row.uncostedCalls ?? 0), 0)).toBe(2);
    expect(failed.map((row) => [row.calls, row.costUsd])).toEqual([[1, 0.03]]);
    expect(latencyRows.filter((row) => row.ok === false).map((row) => row.latencyMs)).toEqual([300]);

    const report = buildModelStatsReport({ userId, sinceDays: 0, benchmarkSummaries: [], now: NOW });
    const sol = classRow(report.classes, "openai-sol", "green");
    // Cost per call is over the one call with a cost on record, never diluted by the two without.
    expect(sol).toMatchObject({ calls: 3, uncostedCalls: 2, failedCalls: 1, latencySamples: 3, attempts: 4, failures: 1 });
    expect(sol.avgCostUsd).toBeCloseTo(0.05, 6);
    expect(sol.failedCostUsd).toBeCloseTo(0.03, 6);
    expect(sol.totalCostUsd).toBeCloseTo(0.08, 6);
    // The failed reply's 300 ms is not a response-time sample.
    expect(sol.p50LatencyMs).toBe(6_000);
    const own = report.stats.find((row) => row.model === "gpt-6-sol" && row.role === "green")!;
    expect(own).toMatchObject({ liveCalls: 3, uncostedCalls: 2, failedCalls: 1, latencySamples: 3, p50LatencyMs: 6_000 });
    expect(own.avgCostUsd).toBeCloseTo(0.05, 6);
    resetModelStatsReportCacheForTests();
  });

  it("reuses the window-independent half for a short interval and syncs the ledger at most once in it (class-stats-11)", async () => {
    const { buildModelStatsReport, resetModelStatsReportCacheForTests, MODEL_STATS_REPORT_CACHE_MS } = await import("../src/lib/model-stats-report");
    resetModelStatsReportCacheForTests();
    const userId = `class-stats-cache-${randomUUID()}`;
    await seedLedger(fullLedgerRow(userId, { decidedAt: daysAgo(5) }));
    const first = buildModelStatsReport({ userId, sinceDays: 0, benchmarkSummaries: [], now: NOW });
    expect(classRow(first.classes, "google-pro", "green").decisions).toBe(1);

    // A decision recorded right after: a window switch inside the interval reuses the cached half.
    await seedLedger(fullLedgerRow(userId, { decidedAt: daysAgo(4), symbol: "AMD" }));
    const switched = buildModelStatsReport({ userId, sinceDays: 30, benchmarkSummaries: [], now: new Date(NOW.getTime() + 1_000) });
    expect(classRow(switched.classes, "google-pro", "green").decisions).toBe(1);

    // After the interval the half is read again.
    const later = buildModelStatsReport({ userId, sinceDays: 30, benchmarkSummaries: [], now: new Date(NOW.getTime() + MODEL_STATS_REPORT_CACHE_MS + 1) });
    expect(classRow(later.classes, "google-pro", "green").decisions).toBe(2);
    resetModelStatsReportCacheForTests();
  });

  it("credits a closed lot to the model id its opening proposal recorded, not the folded catalog row (D7)", async () => {
    const { rawEntryModels, closedLotWithOwnModels } = await import("../src/lib/model-stats-report");
    const fill = (side: "buy" | "sell" | "short", filledAt: string, proposal?: Record<string, unknown>) =>
      ({ id: randomUUID(), accountNumber: "A1", source: "paper", symbol: "nvda", side, quantity: 1, price: 100, notional: 100, status: "filled", filledAt, raw: proposal ? { proposal } : undefined }) as never;
    const entryModels = rawEntryModels([
      fill("buy", "2026-07-01T15:00:00.000Z", { proposedByModel: "gemini-3.5-flash", reviewedByModel: "mistralai/mistral-medium-3-5" }),
      // A closing fill's proposal never names the entry's model.
      fill("sell", "2026-07-05T15:00:00.000Z", { proposedByModel: "gpt-6-sol" })
    ]);
    // calculatePnl hands the lot the canonical id (gemini-4-hydrogen); the raw id wins.
    expect(closedLotWithOwnModels({ symbol: "NVDA", entryAt: "2026-07-01T15:00:00.000Z", entryModel: "gemini-4-hydrogen", reviewedByModel: "mistral-medium-latest" }, entryModels)).toEqual({
      entryModel: "gemini-3.5-flash",
      reviewedByModel: "mistralai/mistral-medium-3-5"
    });
    // No opening fill on record: the lot keeps what calculatePnl gave it.
    expect(closedLotWithOwnModels({ symbol: "NVDA", entryAt: "2026-07-02T15:00:00.000Z", entryModel: "gpt-6-luna" }, entryModels)).toEqual({ entryModel: "gpt-6-luna", reviewedByModel: undefined });
  });

  it("never throws for an absurd window: the report clamps it (class-stats-10)", async () => {
    const { buildModelStatsReport, normalizeModelStatsSinceDays, MODEL_STATS_MAX_SINCE_DAYS } = await import("../src/lib/model-stats-report");
    const userId = `class-stats-clamp-${randomUUID()}`;
    expect(() => buildModelStatsReport({ userId, sinceDays: 2e8, benchmarkSummaries: [], now: NOW })).not.toThrow();
    expect(normalizeModelStatsSinceDays(2e8)).toBe(MODEL_STATS_MAX_SINCE_DAYS);
    expect(normalizeModelStatsSinceDays(Number.NaN)).toBe(0);
    expect(normalizeModelStatsSinceDays(-5)).toBe(0);
    expect(normalizeModelStatsSinceDays(30)).toBe(30);
  });

  it("answers an unsupported or malformed window with 400 at the route (class-stats-10)", async () => {
    const { parseModelStatsSinceDaysParam } = await import("../src/lib/model-stats-report");
    expect([null, "", "0", "30", "90"].map((value) => parseModelStatsSinceDaysParam(value))).toEqual([0, 0, 0, 30, 90]);
    for (const bad of ["7", "0.5", "30abc", "2e8", "-30", "200000000"]) expect(parseModelStatsSinceDaysParam(bad), bad).toBeNull();
    const { GET } = await import("../app/api/llm-usage/model-stats/route");
    for (const bad of ["7", "30abc", "200000000"]) {
      const response = await GET(new Request(`http://localhost/api/llm-usage/model-stats?sinceDays=${bad}`));
      expect(response.status, bad).toBe(400);
    }
  });
});

// ---- the ledger's outcome states, as the class rows read them (ST-4692 review, ledger handoff) ----
//
// Full ledger rows, with the proposal_status the ledger writes, go straight into the aggregator.  The
// class rows never read that status: `executed` says whether a position exists and `outcomeBasis`
// says whether an unexecuted row's outcome is hindsight (D10, the reading guide above
// projectProposal in src/lib/model-decision-ledger.ts).
describe("ST-4692 review: ledger outcome states in the class rows", () => {
  const day = (n: number) => `2026-11-${String(n).padStart(2, "0")}T15:00:00.000Z`;
  /** An unexecuted proposal: nothing on file unless an override says so. */
  const notExecuted = (overrides: Partial<ModelDecisionLedgerRow>): ModelDecisionLedgerRow =>
    fullLedgerRow("class-stats-states", {
      executed: false,
      outcomeBasis: null,
      outcomeStatus: null,
      returnPct: null,
      alphaPct: null,
      pnlUsd: null,
      outcomeMeasuredAt: null,
      cfReturn5d: null,
      cfStatus: null,
      redVerdict: "not-reviewed",
      ...overrides
    });
  const aggregate = (ledgerRows: ModelClassLedgerRowLike[]) => aggregateModelClassStats({ usageRows: [], latencySamples: [], ledgerRows, includeOfferedClasses: false });

  it("scores an idea blocked or vetoed in its run that only then expired, and nothing that simply expired, was withdrawn or was never placed (handoff 1)", () => {
    const rows = [
      // Blocked in its run, then expired: the ledger copies the run's matured counterfactual.
      notExecuted({ id: "e1", decidedAt: day(10), symbol: "MFC", proposalStatus: "expired", outcomeBasis: "counterfactual", outcomeStatus: "won", returnPct: 3, cfStatus: "matured", cfReturn5d: 6 }),
      // Blocked, then expired, with only the decision's own reference-price grade on file.
      notExecuted({ id: "e2", decidedAt: day(11), symbol: "XOM", proposalStatus: "expired", outcomeBasis: "counterfactual", outcomeStatus: "lost", returnPct: -2 }),
      // Simply expired, withdrawn or never placed: every outcome column NULL.
      notExecuted({ id: "p1", decidedAt: day(12), symbol: "P1", proposalStatus: "expired" }),
      notExecuted({ id: "p2", decidedAt: day(12), symbol: "P2", proposalStatus: "withdrawn" }),
      notExecuted({ id: "p3", decidedAt: day(12), symbol: "P3", proposalStatus: "not_placed" }),
      notExecuted({ id: "p4", decidedAt: day(12), symbol: "P4", proposalStatus: "placing_failed" }),
      // The same setup as e1 vetoed two days later: one scenario for the proposing class.
      notExecuted({ id: "e3", decidedAt: day(12), symbol: "MFC", proposalStatus: "rejected_by_red_team", redVerdict: "reject", outcomeBasis: "counterfactual", cfStatus: "matured", cfReturn5d: 6 })
    ];
    const out = aggregate(rows);
    const green = classRow(out, "google-pro", "green");
    expect(green.green).toMatchObject({
      proposals: 7,
      filled: 0,
      executedGraded: 0,
      // e1 (+6) and e2 (-2) are scored, whatever their proposal status says; e3 repeats e1's setup.
      counterfactualGraded: 2,
      counterfactualWinRate: 50,
      avgCounterfactualReturnPct: 2,
      counterfactualRepeats: 1
    });
    expect(green.graded).toBe(2);
    expectClassEqualsMembers(green);
    // Red is chained by the reviewing class over its own vetoes: e3 is its first, and the idea made money.
    expect(classRow(out, "mistral-medium", "red").red).toMatchObject({ reviewed: 1, rejected: 1, vetoGraded: 1, vetoRepeats: 0, vetoRightRate: 0, avgForgoneReturnPct: 6 });
    // Nothing that simply expired, was withdrawn or was never placed is scored, alone or in a chain.
    const plain = aggregate(rows.filter((row) => row.id.startsWith("p")));
    expect(classRow(plain, "google-pro", "green").green).toMatchObject({ proposals: 4, counterfactualGraded: 0, counterfactualRepeats: 0, counterfactualWinRate: null });
  });

  it("uses an unexecuted row's own outcome as hindsight only when the ledger marks it counterfactual (handoff 3)", () => {
    const rows = [
      // A final outcome on an unexecuted row whose basis does not say it is hindsight: not scored.
      notExecuted({ id: "b1", symbol: "AAA", proposalStatus: "expired", redVerdict: "reject", outcomeBasis: null, outcomeStatus: "won", returnPct: 3 }),
      notExecuted({ id: "b2", symbol: "BBB", proposalStatus: "placing_failed", redVerdict: "reject", outcomeBasis: "fill", outcomeStatus: "won", returnPct: 3 }),
      // Its twin marked counterfactual: scored, for both seats.
      notExecuted({ id: "b3", symbol: "CCC", proposalStatus: "rejected_by_red_team", redVerdict: "reject", outcomeBasis: "counterfactual", outcomeStatus: "won", returnPct: 3 })
    ];
    const out = aggregate(rows);
    expect(classRow(out, "google-pro", "green").green).toMatchObject({ proposals: 3, counterfactualGraded: 1, counterfactualRepeats: 0, avgCounterfactualReturnPct: 3 });
    expect(classRow(out, "mistral-medium", "red").red).toMatchObject({ rejected: 3, vetoGraded: 1, vetoRepeats: 0, vetoRightRate: 0 });
    // The Manual bucket reads the same rule.
    const manual = notExecuted({ id: "b4", runId: "mobile:b4", attribution: "manual", greenModel: null, greenModelCanonical: null, greenClass: null, outcomeBasis: null, outcomeStatus: "won", returnPct: 4 });
    expect(aggregateDecisionSideBuckets({ ledgerRows: [manual] }).manual).toMatchObject({ proposals: 1, counterfactualGraded: 0, counterfactualRepeats: 0 });
    // A matured 5-day counterfactual is still read as it was.
    const matured = notExecuted({ id: "b5", runId: "mobile:b5", attribution: "manual", greenModel: null, greenModelCanonical: null, greenClass: null, cfReturn5d: 2 });
    expect(aggregateDecisionSideBuckets({ ledgerRows: [matured] }).manual).toMatchObject({ counterfactualGraded: 1, avgCounterfactualReturnPct: 2 });
  });

  it("reads a placed or paper row with a fill as a position, never as not traded (handoff 2)", () => {
    const rows = [
      // A partial fill keeps the status `placed`; the ledger marks it executed with its fill outcome.
      fullLedgerRow("class-stats-states", { id: "c1", decidedAt: day(10), symbol: "PLC", proposalStatus: "placed", outcomeStatus: "won", returnPct: 2, alphaPct: 1, pnlUsd: 20 }),
      fullLedgerRow("class-stats-states", { id: "c2", decidedAt: day(10), symbol: "PPR", proposalStatus: "paper", outcomeStatus: "lost", returnPct: -1, alphaPct: -0.5, pnlUsd: -10, redVerdict: "approve-at-half" }),
      // Partly filled and still open: a position, counted, not graded yet.
      fullLedgerRow("class-stats-states", { id: "c3", decidedAt: day(10), symbol: "PRT", proposalStatus: "placed", outcomeStatus: "open", returnPct: null, alphaPct: null, pnlUsd: null }),
      // An order still working with no fill: nothing recorded, so neither a position nor hindsight.
      notExecuted({ id: "c4", decidedAt: day(10), symbol: "WRK", proposalStatus: "placed", redVerdict: "approve" })
    ];
    const out = aggregate(rows);
    const green = classRow(out, "google-pro", "green");
    expect(green.green).toMatchObject({
      proposals: 4,
      filled: 3,
      executedGraded: 2,
      winRate: 50,
      avgReturnPct: 0.5,
      pnlCount: 2,
      totalPnlUsd: 10,
      counterfactualGraded: 0,
      counterfactualRepeats: 0
    });
    expectClassEqualsMembers(green);
    expect(classRow(out, "mistral-medium", "red").red).toMatchObject({ approved: 3, approvedGraded: 1, approvedWinRate: 100, halved: 1, halfGraded: 1, halfSavedRate: 100 });
  });

  it("never counts an executed exit as graded or as an open position (handoff 3, D10)", () => {
    const rows = [
      // The engine never grades an exit: `open` for good, with the side-adjusted move on the horizons.
      fullLedgerRow("class-stats-states", { id: "x1", decidedAt: day(10), symbol: "XIT", side: "sell", outcomeStatus: "open", returnPct: null, alphaPct: null, pnlUsd: null, ret1d: -0.5, ret1w: 1.5 }),
      // An exit with no decision case: outcome_status NULL.
      fullLedgerRow("class-stats-states", { id: "x2", decidedAt: day(11), symbol: "CVR", side: "cover", outcomeStatus: null, returnPct: null, alphaPct: null, pnlUsd: null, outcomeMeasuredAt: null, redVerdict: "approve-at-half" })
    ];
    const out = aggregate(rows);
    const green = classRow(out, "google-pro", "green");
    expect(green.green).toMatchObject({ proposals: 2, filled: 2, halved: 1, executedGraded: 0, winRate: null, avgReturnPct: null, alphaGraded: 0, pnlCount: 0, totalPnlUsd: null, counterfactualGraded: 0 });
    expect(green.graded).toBe(0);
    const red = classRow(out, "mistral-medium", "red");
    expect(red.red).toMatchObject({ approved: 1, approvedGraded: 0, approvedWinRate: null, halved: 1, halfGraded: 0, halfSavedRate: null });
    expect(red.graded).toBe(0);
  });
});
