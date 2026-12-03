// LLM stats aggregator for the admin page (/admin/llm-stats): every recorded LLM call rolled up
// by MODEL CLASS.
//
// Owner rule 2026-09-23 (Jay, scope clarification): every LLM call is kept FOREVER.  The page
// shows side-by-side windows — all-time and the rolling last 90 days, plus the last 30 days
// (ST-4692) — because the long-window numbers are stable for trade-outcome correlation while the
// short windows catch a recent pricing-tier drop or a model swap.
//
// Owner rule 2026-09-23 (collapsing): single-generation model versions are statistically thin
// on their own, so all versions of one line collapse into one row.
//
// ST-4692: the grouping is the class registry (./model-classes), the SAME taxonomy the model
// stats drawer and the decision ledger use.  This module used to carry its own `ALIAS_FAMILIES`
// regex table, which disagreed with the catalog (one `gpt-5` bucket mixed Sol, Terra and Luna;
// GPT-6, MiniMax and Muse had no family at all).  One taxonomy everywhere: a model that no class
// rule can place keeps its own one-model row, it is never folded into a class.

import { canonicalModelId } from "./model-identity";
import { getDb } from "./db";
import { isUnclassifiedModelClass, modelClassIdFor, modelClassInfo } from "./model-classes";
import { ownModelId } from "./model-own-id";

/** Which calls a stats window covers: every context, or one strategy seat. */
export type LlmStatsRole = "all" | "green" | "red";

/**
 * llm_usage contexts of each seat.  The `-late` contexts (a reply the run had given up on but
 * the provider still billed) are included: this page is about calls and spend, and that spend
 * belongs to the seat.
 */
export const LLM_STATS_ROLE_CONTEXTS: Readonly<Record<Exclude<LlmStatsRole, "all">, readonly string[]>> = {
  green: ["strategy", "strategy-late"],
  // "red-team-retry-late": a late reviewer reply to the owner's manual Red retry (ST-4692 V1).
  red: ["red-team", "strategy-bear", "red-team-late", "red-team-retry-late"]
};

/** Normalise a `role` query value; anything unknown means every context. */
export function parseLlmStatsRole(value: string | null | undefined): LlmStatsRole {
  return value === "green" || value === "red" ? value : "all";
}

/** The `role` query value of GET /api/admin/llm-stats: absent or blank is "all"; otherwise exactly
 *  "all", "green" or "red".  Anything else is null, which the route answers with 400
 *  (ST-4692 review: a typo used to read silently as every context). */
export function parseLlmStatsRoleParam(value: string | null | undefined): LlmStatsRole | null {
  if (value === null || value === undefined || value.trim() === "") return "all";
  const trimmed = value.trim();
  return trimmed === "all" || trimmed === "green" || trimmed === "red" ? trimmed : null;
}

/** The optional `sinceIso` query value: absent or blank is no custom window; a parseable instant is
 *  returned as canonical ISO-8601 (so it compares correctly with stored timestamps); anything
 *  else is null, which the route answers with 400. */
export function parseLlmStatsSinceIsoParam(value: string | null | undefined): { sinceIso: string | undefined } | null {
  if (value === null || value === undefined || value.trim() === "") return { sinceIso: undefined };
  const at = Date.parse(value.trim());
  if (!Number.isFinite(at)) return null;
  return { sinceIso: new Date(at).toISOString() };
}

/** One raw model id behind a class row and how many calls used it. */
export interface LlmStatsSlugCount {
  slug: string;
  calls: number;
}

export interface LlmClassStatRow {
  /** Class id from the registry ("google-pro"), or "unclassified:<model>" for a model no class
   *  rule can place, or "" for rows recorded without a model. */
  classId: string;
  /** "Gemini Pro", "GPT Sol", ...; the model's own id for an unclassified row. */
  label: string;
  provider: string;
  providerLabel: string;
  /** Models the class offers today (empty for a retired or unclassified class). */
  currentModels: string[];
  retiredClass: boolean;
  unclassified: boolean;
  /** The models requested, each under its own id (D7), with how many recorded rows (successful
   *  calls and failed attempts) each has, most-used first. */
  sourceModels: LlmStatsSlugCount[];
  /** Concrete models the providers answered with (llm_usage.served_model, by own id), where recorded. */
  servedModels: LlmStatsSlugCount[];
  /** Distinct transports that carried the calls. */
  providers: string[];
  /** Successful calls: rows whose status is NULL or "success" (D8).  Failed attempts are in
   *  failedCalls, never here. */
  calls: number;
  /** Rows recorded with a failed status (error, timeout, canceled, or any other non-success). */
  failedCalls: number;
  /** Tokens and cost cover every recorded row, failed attempts included: the provider billed them. */
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  billedCostUsd: number;
  estimatedCostUsd: number;
  errorCalls: number;
  timeoutCalls: number;
  canceledCalls: number;
  /** p50/p95/p99 over latency_ms of successful calls (status NULL or "success", D8) that recorded
   *  one.  Null when no such row had latency. */
  latencyP50: number | null;
  latencyP95: number | null;
  latencyP99: number | null;
  latencySamples: number;
}

export interface LlmStatsOptions {
  /** ISO-8601 lower bound (inclusive).  undefined = no lower bound (all-time). */
  sinceIso?: string;
  /** Optional user_id filter (admin can scope to a single tenant). undefined = all users. */
  userId?: string;
  /** Limit to one strategy seat's contexts.  undefined / "all" = every context. */
  role?: LlmStatsRole;
}

const UNKNOWN_MODEL_LABEL = "(unknown)";

/** A successful call (D8): status NULL (a legacy row), blank, or "success".  Every other status is
 *  a failed attempt.  The same rule as the model stats sheet (src/lib/model-stats-report.ts). */
const SUCCESS_STATUS_SQL = "(status IS NULL OR TRIM(status) IN ('', 'success'))";

/** Aggregate llm_usage rows into per-class stat rows for one window.
 *
 *  Implementation note: the sums aggregate per model in SQL (GROUP BY model, served_model,
 *  provider, cost_source) so the unbounded all-time window materializes O(distinct models)
 *  grouped rows instead of O(all LLM calls) raw rows — the ledger is kept forever, so raw-row
 *  materialization would grow without bound.  Class buckets merge in JS because the class of a
 *  model id is deterministic; the merge is exact (sums, status counts, per-id call counts).
 *  Latency percentiles come from a second narrow query that only touches rows with a recorded
 *  latency, so the merged distributions are identical to a full-row scan. */
export function aggregateLlmStats(opts: LlmStatsOptions = {}): LlmClassStatRow[] {
  const db = getDb();

  const params: unknown[] = [];
  const where: string[] = ["1=1"];
  if (opts.sinceIso) {
    where.push("created_at >= ?");
    params.push(opts.sinceIso);
  }
  if (opts.userId) {
    where.push("user_id = ?");
    params.push(opts.userId);
  }
  if (opts.role === "green" || opts.role === "red") {
    const contexts = LLM_STATS_ROLE_CONTEXTS[opts.role];
    where.push(`context IN (${contexts.map(() => "?").join(", ")})`);
    params.push(...contexts);
  }
  const filter = where.join(" AND ");

  interface GroupRow {
    model: string | null;
    served_model: string | null;
    provider: string | null;
    cost_source: string | null;
    recorded: number;
    calls: number;
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cost_usd: number;
    error_calls: number;
    timeout_calls: number;
    canceled_calls: number;
  }
  const groups = db
    .prepare(
      `SELECT model, served_model, provider, cost_source,
              COUNT(*) AS recorded,
              SUM(CASE WHEN ${SUCCESS_STATUS_SQL} THEN 1 ELSE 0 END) AS calls,
              COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
              COALESCE(SUM(total_tokens), 0) AS total_tokens,
              COALESCE(SUM(cost_usd), 0) AS cost_usd,
              SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error_calls,
              SUM(CASE WHEN status = 'timeout' THEN 1 ELSE 0 END) AS timeout_calls,
              SUM(CASE WHEN status = 'canceled' THEN 1 ELSE 0 END) AS canceled_calls
       FROM llm_usage WHERE ${filter}
       GROUP BY model, served_model, provider, cost_source`
    )
    .all(...params) as GroupRow[];

  interface Bucket {
    row: LlmClassStatRow;
    sourceCalls: Map<string, number>;
    servedCalls: Map<string, number>;
  }
  const buckets = new Map<string, Bucket>();
  const bucketFor = (model: string | null): Bucket => {
    const classId = modelClassIdFor(model);
    let bucket = buckets.get(classId);
    if (!bucket) {
      const info = classId ? modelClassInfo(classId) : undefined;
      bucket = {
        row: {
          classId,
          // An unplaced model is shown under its own (canonical) id, never a made-up family.
          label: info ? info.label || canonicalModelId(model) || UNKNOWN_MODEL_LABEL : UNKNOWN_MODEL_LABEL,
          provider: info?.provider ?? "other",
          providerLabel: info?.providerLabel ?? "Other",
          currentModels: info?.current ?? [],
          retiredClass: info?.retiredClass ?? true,
          unclassified: !classId || isUnclassifiedModelClass(classId),
          sourceModels: [],
          servedModels: [],
          providers: [],
          calls: 0,
          failedCalls: 0,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          billedCostUsd: 0,
          estimatedCostUsd: 0,
          errorCalls: 0,
          timeoutCalls: 0,
          canceledCalls: 0,
          latencyP50: null,
          latencyP95: null,
          latencyP99: null,
          latencySamples: 0
        },
        sourceCalls: new Map(),
        servedCalls: new Map()
      };
      buckets.set(classId, bucket);
    }
    return bucket;
  };

  for (const g of groups) {
    const bucket = bucketFor(g.model);
    const row = bucket.row;
    row.calls += g.calls;
    row.failedCalls += g.recorded - g.calls;
    row.promptTokens += g.prompt_tokens;
    row.completionTokens += g.completion_tokens;
    row.totalTokens += g.total_tokens;
    if (g.cost_source === "billed") {
      row.billedCostUsd += g.cost_usd;
    } else {
      // "estimated" or a legacy row without cost_source — estimated by default
      // (matches the legacy treatment of rows that predate cost provenance).
      row.estimatedCostUsd += g.cost_usd;
    }
    row.errorCalls += g.error_calls;
    row.timeoutCalls += g.timeout_calls;
    row.canceledCalls += g.canceled_calls;
    // Each model under its OWN id (lead decision D7): routing spellings of one model are one line
    // ("~google/gemini-flash-latest" and "google/gemini-flash-latest"); an earlier model is never
    // folded onto the current one.
    // The composition counts every recorded row (successful calls and failed attempts), so a class
    // made only of failed attempts still says which ids it is made of.
    const source = ownModelId(g.model) || (g.model ?? "");
    if (source) bucket.sourceCalls.set(source, (bucket.sourceCalls.get(source) ?? 0) + g.recorded);
    const served = typeof g.served_model === "string" ? g.served_model.trim() : "";
    if (served) {
      const servedId = ownModelId(served) || served;
      bucket.servedCalls.set(servedId, (bucket.servedCalls.get(servedId) ?? 0) + g.recorded);
    }
    if (g.provider && !row.providers.includes(g.provider)) row.providers.push(g.provider);
  }

  // Latency percentiles: only successful calls that recorded a latency participate (D8, cs-v2): a
  // failed reply is not a response-time sample, the same rule as the model stats sheet.  Merging
  // the per-row samples in JS yields the exact same order statistics as a full scan.
  interface LatRow {
    model: string | null;
    latency_ms: number;
  }
  const latRows = db
    .prepare(`SELECT model, latency_ms FROM llm_usage WHERE ${filter} AND latency_ms IS NOT NULL AND ${SUCCESS_STATUS_SQL}`)
    .all(...params) as LatRow[];
  const latencies = new Map<string, number[]>();
  for (const r of latRows) {
    const key = modelClassIdFor(r.model);
    let list = latencies.get(key);
    if (!list) {
      list = [];
      latencies.set(key, list);
    }
    list.push(r.latency_ms);
  }

  // Compute percentiles per bucket.
  for (const [key, list] of latencies.entries()) {
    const bucket = buckets.get(key);
    if (!bucket) continue;
    list.sort((a, b) => a - b);
    bucket.row.latencySamples = list.length;
    bucket.row.latencyP50 = pctile(list, 0.5);
    bucket.row.latencyP95 = pctile(list, 0.95);
    bucket.row.latencyP99 = pctile(list, 0.99);
  }

  const byCalls = (counts: Map<string, number>): LlmStatsSlugCount[] =>
    [...counts.entries()].map(([slug, calls]) => ({ slug, calls })).sort((a, b) => b.calls - a.calls || a.slug.localeCompare(b.slug));
  // Sort by total cost descending so the priciest rows surface first.
  const out = Array.from(buckets.values()).map((bucket) => ({
    ...bucket.row,
    sourceModels: byCalls(bucket.sourceCalls),
    servedModels: byCalls(bucket.servedCalls)
  }));
  out.sort((a, b) => b.billedCostUsd + b.estimatedCostUsd - (a.billedCostUsd + a.estimatedCostUsd) || b.calls - a.calls);
  return out;
}

export interface LlmStatsWindows {
  allTime: LlmClassStatRow[];
  last90d: LlmClassStatRow[];
  last30d: LlmClassStatRow[];
}

/** Aggregate the page's three windows in one call: all-time, last 90 days, last 30 days.  A
 *  single network round-trip returns them side by side ("all-time stats for opus, last 3 months
 *  stats for opus"). */
export function aggregateLlmStatsWindows(opts: { userId?: string; role?: LlmStatsRole; now?: Date } = {}): LlmStatsWindows {
  const now = opts.now ?? new Date();
  const base: LlmStatsOptions = { ...(opts.userId ? { userId: opts.userId } : {}), ...(opts.role ? { role: opts.role } : {}) };
  const since = (days: number) => new Date(now.getTime() - days * 24 * 3600 * 1000).toISOString();
  return {
    allTime: aggregateLlmStats(base),
    last90d: aggregateLlmStats({ ...base, sinceIso: since(90) }),
    last30d: aggregateLlmStats({ ...base, sinceIso: since(30) })
  };
}

/** Nearest-rank percentile.  Returns null for empty input.  Caller is responsible for sorting
 *  the array ascending — pass an unsorted array and the result is undefined behavior. */
function pctile(sortedAsc: number[], q: number): number | null {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(q * sortedAsc.length) - 1));
  return sortedAsc[idx];
}
