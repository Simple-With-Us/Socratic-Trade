"use client";

/** LLM stats console — per-model-class aggregates over side-by-side windows.
 *
 *  Owner rule 2026-09-23: every LLM call is kept forever.  This page renders:
 *    1. All Time      — stable baseline for trade-outcome correlation (the section that answers
 *       "what does Opus look like across every generation I've used?").
 *    2. Last 90 Days  — rolling quarter so a recent pricing-tier drop or model swap is visible.
 *    3. Last 30 Days  — the most recent month (ST-4692).
 *
 *  Grouping (ST-4692): rows are MODEL CLASSES from the one class registry
 *  (src/lib/model-classes.ts) — the same taxonomy as the model stats drawer.  Every version a
 *  class has run as collapses into its row; classes never mix.  Hover a class for the raw model
 *  ids behind it and how many calls each made.
 *
 *  Seat filter (ST-4692): All / Green Team / Red Team limits the windows to that seat's
 *  `llm_usage.context` values.
 *
 *  Cost display split:
 *    - billed = the transport's own `usage.cost` (OpenRouter).  Authoritative money.
 *    - estimated = price-table derivation.  Best-effort; not authoritative.
 *  Never summed and presented as one number (the user explicitly asked for the provenance
 *  split in 2026-09-23 feedback so estimated calls don't blend into billed spend). */

import { useCallback, useEffect, useReducer, useRef } from "react";
import { z } from "zod";
import type { LlmClassStatRow, LlmStatsRole, LlmStatsSlugCount } from "@/lib/llm-stats";
import { SENTENCE_GAP } from "../../console/lib/format";
import { Card, Segmented, Stat, Tooltip } from "../../console/ui/primitives";
import { describeProbeNetworkError, describeProbeStatus } from "../lib/probe-error";
import { Loader2, RefreshCw } from "lucide-react";

export interface LlmStatsPayload {
  generatedAt: string;
  userId: string | null;
  role: LlmStatsRole;
  allTime: LlmClassStatRow[];
  last90d: LlmClassStatRow[];
  last30d: LlmClassStatRow[];
}

// The response of GET /api/admin/llm-stats, checked at the boundary instead of cast (ST-4692 Kody
// review: no unchecked casts of outside data).  Every field the page reads is checked; keys the
// page does not read (the route's optional `custom` window) are dropped.  parseLlmStatsPayload's
// return type makes tsc prove the schema matches LlmStatsPayload, so the two cannot drift.
const LlmStatsSlugCountSchema = z.object({ slug: z.string(), calls: z.number() });

const LlmClassStatRowSchema = z.object({
  classId: z.string(),
  label: z.string(),
  provider: z.string(),
  providerLabel: z.string(),
  currentModels: z.array(z.string()),
  retiredClass: z.boolean(),
  unclassified: z.boolean(),
  sourceModels: z.array(LlmStatsSlugCountSchema),
  servedModels: z.array(LlmStatsSlugCountSchema),
  providers: z.array(z.string()),
  calls: z.number(),
  failedCalls: z.number(),
  promptTokens: z.number(),
  completionTokens: z.number(),
  totalTokens: z.number(),
  billedCostUsd: z.number(),
  estimatedCostUsd: z.number(),
  errorCalls: z.number(),
  timeoutCalls: z.number(),
  canceledCalls: z.number(),
  latencyP50: z.number().nullable(),
  latencyP95: z.number().nullable(),
  latencyP99: z.number().nullable(),
  latencySamples: z.number()
});

const LlmStatsPayloadSchema = z.object({
  generatedAt: z.string(),
  userId: z.string().nullable(),
  role: z.enum(["all", "green", "red"]),
  allTime: z.array(LlmClassStatRowSchema),
  last90d: z.array(LlmClassStatRowSchema),
  last30d: z.array(LlmClassStatRowSchema)
});

/** The route's JSON as a typed payload, or undefined when it is not in the expected shape. */
export function parseLlmStatsPayload(value: unknown): LlmStatsPayload | undefined {
  const parsed = LlmStatsPayloadSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

// ---- seat fetch state (ui-copy-intent-8, -18) ---------------------------------------------------
// The page must never show one seat's rows under another seat's control: a slow or failed
// response for a seat the admin has left is ignored, and a failure shows an honest error with no
// other seat's numbers below it.  Pure, so it is tested without a DOM.

export interface LlmStatsFetchState {
  role: LlmStatsRole;
  gen: number;
  data: LlmStatsPayload | null;
  error: string | null;
  loading: boolean;
}

export type LlmStatsFetchEvent =
  | { type: "request"; role: LlmStatsRole; gen: number }
  | { type: "success"; gen: number; payload: LlmStatsPayload }
  | { type: "failure"; gen: number; message: string };

export const INITIAL_LLM_STATS_FETCH_STATE: LlmStatsFetchState = { role: "all", gen: 0, data: null, error: null, loading: false };

export function llmStatsFetchReducer(state: LlmStatsFetchState, event: LlmStatsFetchEvent): LlmStatsFetchState {
  switch (event.type) {
    case "request":
      return {
        role: event.role,
        gen: event.gen,
        data: state.data && state.data.role === event.role ? state.data : null,
        error: null,
        loading: true
      };
    case "success":
      // An answer to an older request (the admin moved to another seat, or pressed Refresh) is
      // dropped: the newer request still owns the page.
      if (event.gen !== state.gen) return state;
      // The answer to the request in flight names another seat (the route ignored or normalised
      // the filter).  Its rows are never shown under this seat's control, and the page must not
      // wait forever for an answer that will not come: it ends the load with an honest error.
      if (event.payload.role !== state.role) {
        return {
          ...state,
          data: state.data && state.data.role === state.role ? state.data : null,
          error: "The server returned figures for a different seat than the one selected.",
          loading: false
        };
      }
      return { ...state, data: event.payload, error: null, loading: false };
    case "failure":
      if (event.gen !== state.gen) return state;
      return { ...state, data: state.data && state.data.role === state.role ? state.data : null, error: event.message, loading: false };
    default:
      return state;
  }
}

/** The payload the page may render: only the selected seat's, and only once it has loaded. */
export function visibleLlmStats(state: LlmStatsFetchState): LlmStatsPayload | null {
  if (state.loading || !state.data) return null;
  return state.data.role === state.role ? state.data : null;
}

/** Which calls the shown rows cover, said on the page so the seat is never implicit. */
export function llmStatsSeatNote(role: LlmStatsRole): string {
  return role === "green" ? "Green Team calls only" : role === "red" ? "Red Team calls only" : "Every recorded LLM call";
}

/** The footnote on timing and errors (ui-copy-intent-10, cs-v2, cs-v3): what the columns are, why
 *  history is empty, and which rows each column counts. */
export const LLM_STATS_TIMING_NOTE =
  `Response Time (Ours) is timed by this app from the request to the end of the reply, over successful calls that recorded a latency; rows recorded before this release carry no timing, so older windows can show a dash.${SENTENCE_GAP}` +
  `Errors counts rows recorded with a failed status: from this release on, a reply with no usable content, such as a Green or Red Team reply or a post-mortem lesson the app could not use.${SENTENCE_GAP}` +
  `Those rows are not in Calls or Response Time; their tokens and cost stay in Billed, Estimated and Tokens, because the provider billed them.${SENTENCE_GAP}` +
  "An attempt the provider refused writes no usage row and is not in this table; the model stats sheet on the Strategy page counts those failures from the latency audit.";

/** Most ids listed in one composition hover before the rest is summarised. */
const COMPOSITION_MAX_LINES = 12;

function fmtUsd(n: number): string {
  if (n === 0) return "$0.00";
  if (n < 0.01) return "<$0.01";
  if (n < 1000) return `$${n.toFixed(2)}`;
  return `$${(n / 1000).toFixed(2)}k`;
}

function fmtInt(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

function fmtLatency(ms: number | null): string {
  return ms === null ? "—" : `${(ms / 1000).toFixed(2)}s`;
}

const COUNT_FORMAT = new Intl.NumberFormat("en-US");

function slugLines(slugs: LlmStatsSlugCount[], total: number): string[] {
  const lines = slugs.slice(0, COMPOSITION_MAX_LINES).map((entry) => {
    const share = total > 0 ? ` (${Math.round((entry.calls / total) * 100)}%)` : "";
    return `${entry.slug}: ${COUNT_FORMAT.format(entry.calls)} ${entry.calls === 1 ? "call" : "calls"}${share}`;
  });
  if (slugs.length > COMPOSITION_MAX_LINES) lines.push(`and ${slugs.length - COMPOSITION_MAX_LINES} more`);
  return lines;
}

/** What one class row is made of: every raw model id with its call count and share, then the
 *  concrete models the providers answered with.  Pure so it is unit-testable without rendering.
 *  The counts cover every recorded row, failed attempts included, so the share is over their sum
 *  (never over Calls, which leaves failed attempts out and could put a share above 100%). */
export function llmStatsCompositionText(row: Pick<LlmClassStatRow, "sourceModels" | "servedModels" | "currentModels" | "retiredClass" | "unclassified">): string {
  const lines: string[] = [];
  if (!row.unclassified) {
    lines.push(row.retiredClass ? "No model of this class is offered today." : `Offered today: ${row.currentModels.join(", ")}`);
  }
  if (row.sourceModels.length > 0) {
    const recorded = row.sourceModels.reduce((total, entry) => total + entry.calls, 0);
    lines.push("Requested as (every recorded call, errors included):", ...slugLines(row.sourceModels, recorded));
  }
  if (row.servedModels.length > 0) {
    lines.push("Served as (where recorded):", ...slugLines(row.servedModels, 0));
  }
  return lines.join("\n");
}

interface WindowTotals {
  calls: number;
  billed: number;
  estimated: number;
  errors: number;
  tokens: number;
}

function totalsFor(rows: LlmClassStatRow[]): WindowTotals {
  return rows.reduce<WindowTotals>(
    (acc, r) => {
      acc.calls += r.calls;
      acc.billed += r.billedCostUsd;
      acc.estimated += r.estimatedCostUsd;
      acc.errors += r.failedCalls;
      acc.tokens += r.totalTokens;
      return acc;
    },
    { calls: 0, billed: 0, estimated: 0, errors: 0, tokens: 0 }
  );
}

function StatsTable({ rows }: { rows: LlmClassStatRow[] }) {
  return (
    <Card className="overflow-x-auto p-0">
      <table className="w-full text-[length:var(--con-fs-sm)]">
        <thead>
          <tr className="border-b border-[color:var(--con-line)] bg-[color:var(--con-surface-2)] text-left text-[length:var(--con-fs-xs)] uppercase tracking-wide text-[color:var(--con-faint)]">
            <th scope="col" className="px-3 py-2">Class</th>
            <th scope="col" className="px-3 py-2 text-right">Calls</th>
            <th scope="col" className="px-3 py-2 text-right">Billed</th>
            <th scope="col" className="px-3 py-2 text-right">Estimated</th>
            <th scope="col" className="px-3 py-2 text-right">Tokens</th>
            <th scope="col" className="px-3 py-2 text-right">Response Time (Ours) p50</th>
            <th scope="col" className="px-3 py-2 text-right">p95</th>
            <th scope="col" className="px-3 py-2 text-right">p99</th>
            <th scope="col" className="px-3 py-2 text-right">Errors</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td colSpan={9} className="px-3 py-8 text-center text-[color:var(--con-faint)]">
                No LLM usage recorded for this window.
              </td>
            </tr>
          )}
          {rows.map((r) => (
            <tr key={r.classId || "(unknown)"} className="border-b border-[color:var(--con-line)]/40">
              <td className="px-3 py-2">
                <Tooltip content={llmStatsCompositionText(r)} align="left">
                  <span className="flex min-w-0 flex-col items-start text-left">
                    <span className="min-w-0 font-semibold [overflow-wrap:anywhere]">{r.label}</span>
                    <span className="text-[length:var(--con-fs-xs)] font-normal text-[color:var(--con-faint)]">
                      {r.unclassified
                        ? "Unclassified"
                        : r.retiredClass
                          ? "Retired class"
                          : r.currentModels.join(", ")}
                      {` · ${r.sourceModels.length} ${r.sourceModels.length === 1 ? "model id" : "model ids"}`}
                    </span>
                  </span>
                </Tooltip>
              </td>
              <td className="px-3 py-2 text-right tabular-nums">{fmtInt(r.calls)}</td>
              <td className="px-3 py-2 text-right tabular-nums">{fmtUsd(r.billedCostUsd)}</td>
              <td className="px-3 py-2 text-right tabular-nums">{fmtUsd(r.estimatedCostUsd)}</td>
              <td className="px-3 py-2 text-right tabular-nums">{fmtInt(r.totalTokens)}</td>
              <td className="px-3 py-2 text-right tabular-nums">{fmtLatency(r.latencyP50)}</td>
              <td className="px-3 py-2 text-right tabular-nums">{fmtLatency(r.latencyP95)}</td>
              <td className="px-3 py-2 text-right tabular-nums">{fmtLatency(r.latencyP99)}</td>
              <td className="px-3 py-2 text-right tabular-nums text-[color:var(--con-danger,#c00)]">
                {r.failedCalls > 0 ? fmtInt(r.failedCalls) : "—"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

/** One of the side-by-side windows: stat cards + class table. */
function WindowSection({
  title,
  subtitle,
  rows
}: {
  title: string;
  subtitle: string;
  rows: LlmClassStatRow[];
}) {
  const totals = totalsFor(rows);
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-4">
      <div>
        <h2 className="text-lg font-semibold">{title}</h2>
        <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-muted)]">{subtitle}</p>
      </div>
      <div className="grid grid-cols-2 gap-4 md:grid-cols-5">
        <Stat label="Calls" value={fmtInt(totals.calls)} />
        <Stat label="Billed" value={fmtUsd(totals.billed)} sub="Transport's own usage.cost" />
        <Stat label="Estimated" value={fmtUsd(totals.estimated)} sub="Price-table derivation" />
        <Stat label="Total Tokens" value={fmtInt(totals.tokens)} />
        <Stat label="Errors" value={fmtInt(totals.errors)} sub="Rows with a failed status, not in Calls" />
      </div>
      <StatsTable rows={rows} />
    </section>
  );
}

const ROLE_OPTIONS: Array<{ value: LlmStatsRole; label: string; title: string }> = [
  { value: "all", label: "All", title: "Every recorded LLM call, whatever it was for." },
  { value: "green", label: "Green Team", title: "Proposer calls only, including replies that arrived after the run had moved on." },
  { value: "red", label: "Red Team", title: "Reviewer calls only, including replies that arrived after the run had moved on." }
];

export function LlmStatsClient() {
  const [state, dispatch] = useReducer(llmStatsFetchReducer, { ...INITIAL_LLM_STATS_FETCH_STATE, loading: true });
  const fetchGenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const { role, loading, error } = state;
  const data = visibleLlmStats(state);

  const fetchData = useCallback((nextRole: LlmStatsRole) => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    const gen = ++fetchGenRef.current;
    dispatch({ type: "request", role: nextRole, gen });
    const query = nextRole === "all" ? "" : `?role=${nextRole}`;
    fetch(`/api/admin/llm-stats${query}`, { cache: "no-store", signal: ac.signal })
      .then(async (res) => {
        // Remediation copy instead of a raw "HTTP 403" (report 2026-12-16 §6.4):
        // describeProbeStatus keeps the status available for debugging elsewhere
        // while the operator sees what to do about it.
        if (!res.ok) throw new Error(describeProbeStatus(res.status).message);
        const payload = parseLlmStatsPayload(await res.json());
        // Shown as the page's error by the catch below, with no figures under it.
        if (!payload) throw new Error("LLM stats unavailable (the server's reply was not in the expected shape).");
        dispatch({ type: "success", gen, payload });
      })
      .catch((err) => {
        // A request this page aborted was replaced by a newer one.
        if (err instanceof DOMException && err.name === "AbortError") return;
        const message =
          err instanceof TypeError
            ? describeProbeNetworkError().message
            : (err instanceof Error ? err.message : String(err)).trim() || describeProbeNetworkError().shortMessage;
        dispatch({ type: "failure", gen, message: /[.!?]$/.test(message) ? message : `${message}.` });
      });
  }, []);

  useEffect(() => {
    fetchData("all");
    return () => abortRef.current?.abort();
  }, [fetchData]);

  return (
    <div className="flex flex-col gap-6 p-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-semibold">LLM Stats by Model Class</h1>
          <p className="text-[length:var(--con-fs-sm)] text-[color:var(--con-muted)]">
            Every recorded LLM call, rolled up by model class.{SENTENCE_GAP}A class row includes every version the class
            has run as, and classes never mix.{SENTENCE_GAP}Three windows: <strong>All Time</strong> (unbounded baseline
            for trade-outcome correlation), <strong>Last 90 Days</strong> and <strong>Last 30 Days</strong> (to catch a
            recent price drop or model swap).{SENTENCE_GAP}Hover a class for the model ids behind it and their call
            counts.
          </p>
          {data?.generatedAt && (
            <p className="mt-1 text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
              {llmStatsSeatNote(data.role)} · generated{" "}
              {new Date(data.generatedAt).toLocaleString("en-US", {
                timeZone: "America/Chicago",
                month: "short",
                day: "numeric",
                year: "numeric",
                hour: "numeric",
                minute: "2-digit"
              })}
              {data.userId ? ` · user ${data.userId}` : " · all users"}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Segmented value={role} onChange={(next) => fetchData(next)} options={ROLE_OPTIONS} ariaLabel="Seat" />
          <button
            type="button"
            onClick={() => fetchData(role)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-control border border-[color:var(--con-line)] bg-[color:var(--con-surface)] px-3 py-1.5 text-[length:var(--con-fs-sm)] hover:border-[color:var(--con-accent)] disabled:opacity-50"
          >
            {loading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            Refresh
          </button>
        </div>
      </header>

      {error && !loading && (
        <Card className="border-[color:var(--con-danger,#c00)] bg-[color:var(--con-danger-bg,#fdd)] p-3 text-[length:var(--con-fs-sm)]">
          {/* The copy modules write owner two-space sentence gaps; JSX collapses
              them, so the same replace the chip-title path uses keeps them visible. */}
          {error.replace(/ {2}/g, SENTENCE_GAP)}
          {SENTENCE_GAP}
          {data ? "The figures below are the last ones that loaded for this seat." : `No figures are shown for ${llmStatsSeatNote(role).toLowerCase()} until they load.`}
        </Card>
      )}

      {loading && (
        <p className="py-4 text-center text-[length:var(--con-fs-sm)] text-[color:var(--con-faint)]">Loading LLM stats…</p>
      )}

      {data && (
        <>
          <div className="grid gap-8 xl:grid-cols-2">
            <WindowSection
              title="All Time"
              subtitle="Unbounded baseline — every LLM call kept forever."
              rows={data.allTime}
            />
            <WindowSection
              title="Last 90 Days"
              subtitle="Rolling quarter — catches a recent price drop or model swap."
              rows={data.last90d}
            />
            <WindowSection
              title="Last 30 Days"
              subtitle="Most recent month."
              rows={data.last30d}
            />
          </div>

          <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
            Billed = transport&apos;s own <code>usage.cost</code> (OpenRouter).{SENTENCE_GAP}Estimated = price-table
            derivation.{SENTENCE_GAP}Never summed together — the split is the answer to &quot;how much of this is
            real money vs. best-effort&quot;.{SENTENCE_GAP}
            {LLM_STATS_TIMING_NOTE}
            {SENTENCE_GAP}Green Team and Red Team filter by the call&apos;s context and include late replies the run
            did not use, because that spend still belongs to the seat.
          </p>
        </>
      )}
    </div>
  );
}
