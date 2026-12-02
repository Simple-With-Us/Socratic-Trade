"use client";

/** Model stats drawer — the info affordance next to the Proposer/Reviewer/Strategist model
 *  pickers on the Strategy page and the AI review picker. One small button per
 *  select opens a sheet listing every catalog model with cost per call and latency (live
 *  figures when this user has enough real traffic, otherwise the standardized
 *  offline benchmark — the 2026-07-08 full sweep, topped up 2026-07-10 for
 *  Mistral once its capability-map bug was fixed — always labeled which is
 *  which) plus a performance column whose meaning is role-specific. Neither
 *  performance measure is shown unlabeled below its sample-size thresholds.
 *  - Green Team (proposer): realized performance = closed trades whose ENTRY this
 *    model proposed. Hidden below 20 closed trades ("needs >= 20 closed trades
 *    (n=X)"); 20-49 shows numbers WITH a small-sample caveat; 50+ plain.
 *  - Red Team (reviewer): veto value-add = the counterfactual "had-it-run" outcome
 *    of the risk-adding proposals this model vetoed (share whose forward return
 *    was a loss — a good veto avoids a loser — plus the average counterfactual
 *    return, where NEGATIVE = value added). Fed by getRedTeamEfficacy(userId)
 *    .byModel; gated on 20/50 MATURED vetoes with the same helpers as the
 *    Results page 'Red Team veto efficacy' scorecard. Same measure, per model.
 *  - Strategist (AI review / strategy-tune): no benchmark, no perf/efficacy join —
 *    just live cost/call, run count, and TOTAL cost per model over the window (the
 *    owner's explicit ask: historical spend on running AI review, per model). The
 *    table swaps Latency + performance for Runs + Total cost for this role.
 *  A trailing "Earlier Model Ids" group (owner 2026-09-18, renamed for D7) lists any model id that
 *  has its own stats for this role but is not offered — see deriveRetiredModelIds below — so a
 *  catalog cleanup or a model replacement never silently deletes a model's history off this screen.
 *
 *  ST-4692 layout, Green and Red sheets: "By Class" first (one block per model class that sums
 *  every model the class has run as, each figure with a hover breakdown — see
 *  model-class-stats-view.tsx), then "Individual Models" (this table: strictly each model's own
 *  numbers, raw model ids on hover).  The window selector (All Time / 90 Days / 30 Days) applies
 *  to the whole sheet.  The Strategist sheet has no class layer: AI review has no seat history. */

import { useCallback, useReducer, useRef, useState } from "react";
import { BarChart2 } from "lucide-react";
// Response shapes come from the lib that builds them (types only, erased at build): the drawer
// used to hand-copy them, so every API change had to be made twice.
import type { ModelStatsResponse, ModelStatsRow } from "@/lib/model-class-stats";
import { z } from "zod";
import { MODEL_STATS_LIVE_MIN_SAMPLES } from "@/lib/model-stats";
// Pure curated-model DATA (no legacy UI components) — same import the strategy
// page already uses, so the drawer lists exactly what the dropdowns offer.
import { CURATED_LLM_MODEL_GROUPS, CURATED_LLM_MODEL_IDS } from "../../ui/llm-model-catalog";
// Reuse the SAME veto-value-add gates + tone the Results page 'Red Team veto efficacy'
// scorecard uses, so the drawer and the scorecard never drift apart. Do NOT redefine these.
import {
  redTeamReturnTone,
  redTeamSampleGate,
  redTeamSampleTier // encapsulates the 20/50 (MIN/SOLID) matured-veto thresholds
} from "../lib/red-team-efficacy";
import { SENTENCE_GAP } from "../lib/format";
import { Chip, Dash, IconButton, Segmented, TONE_VAR, Tooltip } from "../ui/primitives";
import { Sheet } from "../ui/sheet";
import { ModelClassStatsSection, fmtCost, fmtLatency, fmtSignedPct, fmtTokens, sourceSlugsText } from "./model-class-stats-view";

type PickerRole = "proposer" | "red-team" | "strategist";

/** One per-model row of the API (own numbers plus the served-model labels). */
type ModelRoleStats = ModelStatsRow;

/** Live figures need at least this many samples before they outrank the benchmark.  Same
 *  constant the API's estimate rule uses, so the two can never disagree. */
const LIVE_MIN_SAMPLES = MODEL_STATS_LIVE_MIN_SAMPLES;
/** Below this many closed trades, a model's own performance shows WITH a small-sample caveat. */
const PERF_SOLID_TRADES = 50;

/** Chip for a same-class predecessor estimate. Never shown next to a live chip for the same number. */
function EstimateChip({ from, n, what }: { from: string; n?: number; what?: string }) {
  return (
    <Chip
      tone="muted"
      title={`Estimated from predecessor model ${from} (same class); not this model's own calls.${n ? `${SENTENCE_GAP}Based on its ${n} ${what ?? "live calls"}.` : ""}`}
    >
      est. from {from}
    </Chip>
  );
}

/** The hover of a per-model live cost chip (D9: calls with no cost on record are left out and counted). */
export function costChipTitle(s: Pick<ModelRoleStats, "liveCalls" | "uncostedCalls" | "lateCalls" | "lateCostUsd" | "failedCalls" | "failedCostUsd">): string {
  const costed = s.liveCalls - (s.uncostedCalls ?? 0);
  const parts = [`Average cost per call over your ${costed} real calls in this role in the window that have a cost on record.`];
  if ((s.uncostedCalls ?? 0) > 0) {
    parts.push(
      `${s.uncostedCalls} more ${s.uncostedCalls === 1 ? "call has" : "calls have"} no cost on record (billed through your own provider key and stored at OpenRouter's fee only, a Code CLI call, or a model that billed $0 for it) and ${s.uncostedCalls === 1 ? "is" : "are"} left out.`
    );
  }
  if (s.lateCalls > 0) {
    parts.push(`Not in that average: ${s.lateCalls} late ${s.lateCalls === 1 ? "reply" : "replies"} the run did not use, billed ${fmtCost(s.lateCostUsd)}.`);
  }
  if ((s.failedCalls ?? 0) > 0) {
    parts.push(`Not in that average: ${s.failedCalls} ${s.failedCalls === 1 ? "reply" : "replies"} with no usable content, billed ${fmtCost(s.failedCostUsd ?? 0)}.`);
  }
  return parts.join(SENTENCE_GAP);
}

function CostCell({ s }: { s: ModelRoleStats | undefined }) {
  const costed = s ? s.liveCalls - (s.uncostedCalls ?? 0) : 0;
  if (s && costed >= LIVE_MIN_SAMPLES && s.avgCostUsd !== null) {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <span className="con-num">{fmtCost(s.avgCostUsd)}</span>
        <Chip tone="accent" title={costChipTitle(s)}>
          live · n={costed}
        </Chip>
      </span>
    );
  }
  if (s && s.liveCalls >= LIVE_MIN_SAMPLES && costed === 0) {
    // D9: a cost that is not on record is never shown as $0.
    return (
      <span className="whitespace-nowrap text-[color:var(--con-faint)]" title={costChipTitle(s)}>
        — no cost on record (n={s.liveCalls})
      </span>
    );
  }
  if (s && s.costInheritedFrom && s.inheritedCostPerCall != null) {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <span className="con-num">{fmtCost(s.inheritedCostPerCall)}</span>
        <EstimateChip from={s.costInheritedFrom} n={s.inheritedCalls} what="live calls with a cost on record" />
      </span>
    );
  }
  if (s && s.benchmarkCostUsd !== null) {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <span className="con-num">{fmtCost(s.benchmarkCostUsd)}</span>
        <Chip title="Estimated cost per call from a standardized offline benchmark run — not your live traffic.">benchmark</Chip>
      </span>
    );
  }
  return <Dash />;
}

function TokensCell({ s }: { s: ModelRoleStats | undefined }) {
  if (s && !(s.avgTokensPerCall != null && s.avgTokensPerCall > 0) && s.costInheritedFrom && s.inheritedAvgTokensPerCall) {
    const prompt = s.inheritedPromptTokensPerCall;
    const comp = s.inheritedCompletionTokensPerCall;
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <span className="con-num">{fmtTokens(s.inheritedAvgTokensPerCall)}</span>
        {prompt != null && comp != null && (
          <span className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
            ({fmtTokens(prompt)}/{fmtTokens(comp)})
          </span>
        )}
        <EstimateChip from={s.costInheritedFrom} n={s.inheritedTokenCalls} what="calls that reported token usage" />
      </span>
    );
  }
  if (s && s.avgTokensPerCall != null && s.avgTokensPerCall > 0) {
    const tokenCalls = s.callsWithTokens && s.callsWithTokens > 0 ? s.callsWithTokens : s.liveCalls;
    const prompt = s.promptTokens != null && tokenCalls > 0 ? Math.round(s.promptTokens / tokenCalls) : null;
    const comp = s.completionTokens != null && tokenCalls > 0 ? Math.round(s.completionTokens / tokenCalls) : null;
    const tooltip =
      prompt !== null && comp !== null
        ? `Avg ${fmtTokens(s.avgTokensPerCall)} tokens/call (~${fmtTokens(prompt)} in / ~${fmtTokens(comp)} out).${SENTENCE_GAP}Total: ${fmtTokens(s.totalTokens ?? 0)} tokens across ${tokenCalls} calls with reported usage.`
        : `Avg ${fmtTokens(s.avgTokensPerCall)} tokens/call.${SENTENCE_GAP}Total: ${fmtTokens(s.totalTokens ?? 0)} tokens across ${tokenCalls} calls with reported usage.`;

    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap" title={tooltip}>
        <span className="con-num">{fmtTokens(s.avgTokensPerCall)}</span>
        {prompt !== null && comp !== null && (
          <span className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
            ({fmtTokens(prompt)}/{fmtTokens(comp)})
          </span>
        )}
      </span>
    );
  }
  return <Dash />;
}

/** Strategist-only: call count over the window (Runs column). */
function RunsCell({ s }: { s: ModelRoleStats | undefined }) {
  if (!s || s.liveCalls === 0) return <Dash />;
  return <span className="con-num whitespace-nowrap">{s.liveCalls}</span>;
}

/** Strategist-only: TOTAL cost over the window — the owner's explicit ask for historical spend
 *  on running AI review, per model (distinct from the per-call CostCell above). */
function TotalCostCell({ s }: { s: ModelRoleStats | undefined }) {
  if (!s || s.totalCostUsd === null) return <Dash />;
  return <span className="con-num whitespace-nowrap">{fmtCost(s.totalCostUsd)}</span>;
}

function LatencyCell({ s }: { s: ModelRoleStats | undefined }) {
  if (s && s.latencySamples >= LIVE_MIN_SAMPLES && s.p50LatencyMs !== null) {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <span className="con-num">{fmtLatency(s.p50LatencyMs)}</span>
        <Chip tone="accent" title={`Median (p50) of your ${s.latencySamples} successful real calls in this role in the window, timed by this app.`}>
          live · n={s.latencySamples}
        </Chip>
      </span>
    );
  }
  if (s && s.latencyInheritedFrom && s.inheritedP50LatencyMs != null) {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <span className="con-num">{fmtLatency(s.inheritedP50LatencyMs)}</span>
        <EstimateChip from={s.latencyInheritedFrom} n={s.inheritedLatencySamples} what="successful live calls" />
      </span>
    );
  }
  if (s && s.benchmarkColdP50Ms !== null) {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <span className="con-num">{fmtLatency(s.benchmarkColdP50Ms)}</span>
        <Chip title="Cold-start p50 from a standardized offline benchmark run — not your live traffic.">benchmark</Chip>
      </span>
    );
  }
  return <Dash />;
}

/** Which figure a performance cell shows: the model's OWN results whenever it has any (even a
 *  small sample, flagged as an early read), the same-class predecessor ESTIMATE only when it has
 *  none of its own, else nothing.  Real own results are never hidden behind an estimate.  Pure so
 *  it is unit-testable without rendering (test/model-stats-drawer.test.ts). */
export type PerfSource = "own" | "estimate" | "none";

export function greenPerfSource(
  s: Pick<ModelRoleStats, "closedTrades" | "perf" | "inheritedPerf" | "perfInheritedFrom"> | undefined
): PerfSource {
  if (s && (s.closedTrades ?? 0) > 0 && s.perf) return "own";
  if (s && s.inheritedPerf && s.perfInheritedFrom) return "estimate";
  return "none";
}

export function vetoPerfSource(
  s: Pick<ModelRoleStats, "reviewerPerf" | "inheritedReviewerPerf" | "vetoInheritedFrom"> | undefined
): PerfSource {
  if (s?.reviewerPerf && s.reviewerPerf.maturedVetoes > 0) return "own";
  if (s?.inheritedReviewerPerf && s.vetoInheritedFrom) return "estimate";
  return "none";
}

/** Reviewer (Red Team) veto value-add — the RED-role 4th column. NOT win-rate: it reports the
 *  counterfactual outcome of the proposals this model vetoed. HIGHER good-veto % is better, and
 *  a NEGATIVE avg counterfactual return is GOOD (the veto avoided losses), so the avg is toned
 *  via redTeamReturnTone (negative → the positive/"pos" tone).  Below the 20 matured-veto gate the
 *  model's own figure still shows, flagged as an early read; the predecessor estimate shows only
 *  when the model has no matured vetoes of its own. */
function ReviewerPerfCell({ s }: { s: ModelRoleStats | undefined }) {
  const source = vetoPerfSource(s);
  const n = s?.reviewerPerf?.maturedVetoes ?? 0;
  if (source === "estimate" && s?.inheritedReviewerPerf && s.vetoInheritedFrom) {
    const est = s.inheritedReviewerPerf;
    const estTone = redTeamReturnTone(est.avgReturnPct);
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <span className="con-num">
          {est.vetoValueAddRate.toFixed(0)}% good vetoes · avg{" "}
          <span style={estTone === "muted" ? undefined : { color: TONE_VAR[estTone] }}>{fmtSignedPct(est.avgReturnPct)}</span>
        </span>
        <EstimateChip from={s.vetoInheritedFrom} n={est.maturedVetoes} what="matured vetoes" />
      </span>
    );
  }
  if (source !== "own" || !s?.reviewerPerf) {
    // A model's own figure shows from its first resolved veto, so with none there is simply no result yet.
    return <span className="whitespace-nowrap text-[color:var(--con-faint)]">— no resolved vetoes in this window</span>;
  }
  const { vetoValueAddRate, avgReturnPct } = s.reviewerPerf;
  const avgTone = redTeamReturnTone(avgReturnPct);
  const tier = redTeamSampleTier(n);
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span className="con-num">
        {vetoValueAddRate.toFixed(0)}% good vetoes · avg{" "}
        <span style={avgTone === "muted" ? undefined : { color: TONE_VAR[avgTone] }}>{fmtSignedPct(avgReturnPct)}</span>
      </span>
      {tier === "ready" ? (
        <Chip title={`${n} matured blocking vetoes attributed to this reviewer model; negative avg = losses avoided.`}>
          {redTeamSampleGate(n)}
        </Chip>
      ) : (
        <Chip tone="warn" title={`Only ${n} matured vetoes — treat this as an early read, not an established edge.`}>
          small sample (n={n})
        </Chip>
      )}
    </span>
  );
}

function PerfCell({ s, role }: { s: ModelRoleStats | undefined; role: Exclude<PickerRole, "strategist"> }) {
  if (role === "red-team") return <ReviewerPerfCell s={s} />;
  const source = greenPerfSource(s);
  const n = s?.closedTrades ?? 0;
  if (source === "estimate" && s?.inheritedPerf && s.perfInheritedFrom) {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <span className="con-num">
          {s.inheritedPerf.winRate.toFixed(0)}% win · avg {fmtSignedPct(s.inheritedPerf.avgPnlPct)}
        </span>
        <EstimateChip from={s.perfInheritedFrom} n={s.inheritedClosedTrades} what="closed trades" />
      </span>
    );
  }
  if (source !== "own" || !s?.perf) {
    // A model's own results show from its first closed trade, so with none there is no result yet.
    return <span className="whitespace-nowrap text-[color:var(--con-faint)]">— no closed trades in this window</span>;
  }
  const { winRate, avgPnlPct } = s.perf;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span className="con-num">
        {winRate.toFixed(0)}% win · avg {fmtSignedPct(avgPnlPct)}
      </span>
      {n < PERF_SOLID_TRADES ? (
        <Chip tone="warn" title={`Only ${n} closed trades — treat this as an early read, not an established edge.`}>
          small sample (n={n})
        </Chip>
      ) : (
        <Chip title={`${n} closed trades attributed to entries this model proposed.`}>n={n}</Chip>
      )}
    </span>
  );
}

/** Model ids with recorded stats that are not offered in the curated catalog: earlier models
 *  (gemini-3.5-flash), retired rows, aliases and custom ids, each with its own numbers (D7).
 *  Derived as ids-with-stats MINUS ids-in-the-catalog, never a hardcoded list, so this keeps
 *  working after any future catalog edit without a matching change here.  Pure so it's
 *  unit-testable without rendering: see test/model-stats-drawer.test.ts.  `statsModelIds` are the
 *  rows' own ids (`s.model`), so routing spellings of one model are already one entry. */
export function deriveRetiredModelIds(statsModelIds: Iterable<string>, catalogModelIds: Iterable<string>): string[] {
  const known = new Set(catalogModelIds);
  const retired = new Set<string>();
  for (const model of statsModelIds) {
    if (!known.has(model)) retired.add(model);
  }
  return Array.from(retired).sort();
}

/** Heading of the trailing group of model ids that are not offered today (D7). */
export const EARLIER_MODEL_IDS_LABEL = "Earlier Model Ids";

/** What a row of the Individual Models table is (D7).  It must be true as written: rows are keyed
 *  by each model's own id, so a current model never shows an earlier model's calls as its own. */
export const INDIVIDUAL_MODELS_NOTE =
  `Each row is one model id's own numbers: only the calls, trades and vetoes recorded under that exact model, never an earlier model's.${SENTENCE_GAP}` +
  `A -latest alias row covers every version served under that name.${SENTENCE_GAP}` +
  `${EARLIER_MODEL_IDS_LABEL}, at the bottom, lists every other id this seat has run as (earlier versions, retired models and custom ids), each with its own numbers.`;

/** How By Class and Individual Models time calls (class-stats-7, cs-v1): a class row starts when
 *  every call of the seat was timed; a model's own row keeps every timed call. */
export const CLASS_VS_MODEL_TIMING_NOTE =
  "By Class measures Response Time and Failure Rate only from when every call of this seat was timed; Individual Models include every call that was timed, earlier ones too.";

/** How By Class and Individual Models differ, so nobody adds one up to the other (ui-copy-intent-5). */
export function classVsModelNote(role: "green" | "red"): string {
  const decisions =
    role === "green"
      ? "By Class counts decisions by when they were made (a win is an executed proposal with a final outcome); Individual Models count closed trades by when they closed."
      : "By Class grades a veto right when the rejected idea did not make money (0% or less), counting a setup once per class within 7 days, by when the veto was made; Individual Models use the Results page scorecard: a loss below 0%, repeats collapsed across all reviewers, by when the veto was issued.";
  return [decisions, CLASS_VS_MODEL_TIMING_NOTE, "The two use different measures, so a class does not add up to the rows below."].join(SENTENCE_GAP);
}

/** True when a per-model row has anything of its own (or a benchmark) to show in this role.  An
 *  earlier id with nothing in this role is left out of the trailing group instead of listed empty. */
export function modelRowHasOwnData(
  s: Pick<ModelRoleStats, "liveCalls" | "lateCalls" | "failedCalls" | "latencySamples" | "closedTrades" | "reviewerPerf" | "benchmarkCostUsd" | "benchmarkColdP50Ms"> | undefined
): boolean {
  if (!s) return false;
  return (
    s.liveCalls > 0 ||
    s.lateCalls > 0 ||
    (s.failedCalls ?? 0) > 0 ||
    s.latencySamples > 0 ||
    s.closedTrades > 0 ||
    (s.reviewerPerf?.maturedVetoes ?? 0) > 0 ||
    s.benchmarkCostUsd !== null ||
    s.benchmarkColdP50Ms !== null
  );
}

// ---- window fetch state (ui-copy-intent-9, -18) ------------------------------------------------
// The sheet must never show one window's numbers under another window's control.  The state
// machine is pure so it is tested without a DOM (test/model-stats-drawer.test.ts); the component
// below only dispatches into it.

export interface ModelStatsFetchState {
  /** The window the control shows (days; 0 = all time). */
  requestedDays: number;
  /** Generation of the newest request; responses of older generations are ignored. */
  gen: number;
  /** Shown only when it is the requested window's payload. */
  data: ModelStatsResponse | null;
  error: string | null;
  loading: boolean;
}

export type ModelStatsFetchEvent =
  | { type: "request"; days: number; gen: number }
  | { type: "success"; gen: number; payload: ModelStatsResponse }
  | { type: "failure"; gen: number; message: string };

export const INITIAL_MODEL_STATS_FETCH_STATE: ModelStatsFetchState = { requestedDays: 0, gen: 0, data: null, error: null, loading: false };

export function modelStatsFetchReducer(state: ModelStatsFetchState, event: ModelStatsFetchEvent): ModelStatsFetchState {
  switch (event.type) {
    case "request":
      return {
        requestedDays: event.days,
        gen: event.gen,
        // Another window's figures never stay on screen under the new control.
        data: state.data && state.data.sinceDays === event.days ? state.data : null,
        error: null,
        loading: true
      };
    case "success":
      // A stale response (an older request, or a payload for another window) is dropped.
      if (event.gen !== state.gen || event.payload.sinceDays !== state.requestedDays) return state;
      return { ...state, data: event.payload, error: null, loading: false };
    case "failure":
      if (event.gen !== state.gen) return state;
      return {
        ...state,
        data: state.data && state.data.sinceDays === state.requestedDays ? state.data : null,
        error: event.message,
        loading: false
      };
    default:
      return state;
  }
}

/** An error message as a sentence: the sheet puts the sentence gap after it. */
export function asSentence(message: string): string {
  const trimmed = message.trim() || "Stats unavailable";
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** The payload the sheet may render: only the selected window's, and only once it has loaded. */
/** The model-stats response as it arrives over the wire: validated with Zod at the trust
 *  boundary instead of cast (Kody finding, ST-4692).  The envelope and every field the sheet
 *  branches on are checked; row internals pass through untouched (loose objects), and the
 *  parsed result is then read as the lib's response type, the same pattern as
 *  parsePersistedAdversaryContext in src/lib/red-team.ts. */
const ModelStatsResponseSchema = z.looseObject({
  sinceDays: z.number(),
  benchmark: z.looseObject({ runAt: z.string(), source: z.string() }),
  stats: z.array(z.looseObject({})),
  classes: z.array(z.looseObject({})),
  manual: z.looseObject({}),
  systemRules: z.number(),
  unattributed: z.looseObject({ green: z.number(), red: z.number() }),
  latencySources: z.looseObject({
    green: z.looseObject({ usageSince: z.string().nullable() }),
    red: z.looseObject({ usageSince: z.string().nullable() })
  }),
  latencyAuditTruncated: z.boolean()
});

function parseModelStatsResponse(value: unknown): ModelStatsResponse | undefined {
  const parsed = ModelStatsResponseSchema.safeParse(value);
  if (!parsed.success) return undefined;
  return parsed.data as ModelStatsResponse;
}

export function visibleModelStats(state: ModelStatsFetchState): ModelStatsResponse | null {
  if (state.loading || !state.data) return null;
  return state.data.sinceDays === state.requestedDays ? state.data : null;
}

/** Small stats button + drawer for ONE picker. `role` picks which side of the
 *  per-(model, role) stats to show: proposer = green, red-team = red, strategist = strategist
 *  (the AI review / strategy-tune seat — no benchmark, no perf/efficacy join, just live cost/call,
 *  run count, and total cost over the window). */
export function ModelStatsButton({ role }: { role: PickerRole }) {
  const [open, setOpen] = useState(false);
  // One state machine for the window fetch (modelStatsFetchReducer): a generation number per
  // request plus an AbortController, so a slow All-Time response cannot overwrite a newer
  // 30/90-day result, and a failed switch never leaves the previous window's figures on screen.
  const [fetchState, dispatch] = useReducer(modelStatsFetchReducer, INITIAL_MODEL_STATS_FETCH_STATE);
  const fetchGenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const fetchStats = useCallback((days: number) => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    const gen = ++fetchGenRef.current;
    dispatch({ type: "request", days, gen });
    const query = days > 0 ? `?sinceDays=${days}` : "";
    fetch(`/api/llm-usage/model-stats${query}`, { signal: ac.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`Stats unavailable (${res.status}).`);
        const payload = parseModelStatsResponse(await res.json());
        if (!payload) throw new Error("Stats unavailable (malformed response).");
        dispatch({ type: "success", gen, payload });
      })
      .catch((err) => {
        // A request this component aborted was replaced by a newer one: nothing to report.
        if (err instanceof DOMException && err.name === "AbortError") return;
        dispatch({ type: "failure", gen, message: asSentence(err instanceof Error ? err.message : String(err)) });
      });
  }, []);

  const { requestedDays: sinceDays, error, loading } = fetchState;
  const data = visibleModelStats(fetchState);

  const openDrawer = useCallback(() => {
    setOpen(true);
    if (!fetchState.data && !fetchState.loading) {
      fetchStats(fetchState.requestedDays);
    }
  }, [fetchState.data, fetchState.loading, fetchState.requestedDays, fetchStats]);

  const statsRole = role === "proposer" ? "green" : role === "red-team" ? "red" : "strategist";
  const byModel = new Map((data?.stats ?? []).filter((s) => s.role === statsRole).map((s) => [s.model, s]));
  // Every other model id with its own numbers in this role (earlier generations, retired rows,
  // aliases, custom ids) — a trailing group so no history disappears from the sheet when a
  // catalog cleanup removes a row (owner 2026-09-18) or a model is replaced (D7).
  const retiredModelIds = deriveRetiredModelIds(
    [...byModel.entries()].filter(([, s]) => modelRowHasOwnData(s)).map(([model]) => model),
    CURATED_LLM_MODEL_IDS
  );
  // Naming follows the owner-directed convention from PR #1466 (Green Team / Red Team).
  const roleLabel = role === "proposer" ? "Green Team (proposer)" : role === "red-team" ? "Red Team (reviewer)" : "Strategist (AI review)";
  const roleTitle = role === "proposer" ? "Green Team (Proposer)" : role === "red-team" ? "Red Team (Reviewer)" : "Strategist (AI Review)";
  const isStrategist = role === "strategist";
  const windowLabel = data ? (data.sinceDays > 0 ? `last ${data.sinceDays} days` : "all time") : "";
  const sectionHeading = "mb-2 text-[length:var(--con-fs-sm)] font-semibold text-[color:var(--con-fg)]";

  return (
    <>
      <IconButton
        label={
          isStrategist
            ? `Model stats — cost per call and total spend for every ${roleLabel} option.`
            : `Model stats — cost, latency and realized performance for every ${roleLabel} option.`
        }
        onClick={openDrawer}
      >
        <BarChart2 size={15} />
      </IconButton>
      <Sheet open={open} onClose={() => setOpen(false)} title={`Model Stats — ${roleTitle}`} wide>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)] flex-1 min-w-[200px]">
            {isStrategist ? (
              <>
                Cost per call, token usage, run count, and total spend for every model in this picker, from your own recent AI review
                runs{windowLabel ? ` (${windowLabel})` : ""}.{SENTENCE_GAP}There is no offline benchmark for AI review — a model with
                no runs in the window shows no data.
              </>
            ) : (
              <>
                Cost, response time, token usage, and results in this role{windowLabel ? ` (${windowLabel})` : ""}, first by model class and then for each
                individual model.{SENTENCE_GAP}The window applies to every figure on this sheet.
              </>
            )}
          </p>
          <Segmented
            ariaLabel="Window"
            value={String(sinceDays)}
            onChange={(val) => fetchStats(Number(val))}
            options={[
              { value: "0", label: "All Time" },
              { value: "90", label: "90 Days" },
              { value: "30", label: "30 Days" }
            ]}
          />
        </div>
        {loading && <p className="py-4 text-center text-[length:var(--con-fs-sm)] text-[color:var(--con-faint)]">Loading model stats…</p>}
        {error && !loading && (
          <p className="rounded-control border border-[color:var(--con-warn-border)] bg-[color:var(--con-warn-soft)] p-2.5 text-[length:var(--con-fs-xs)]">
            {error}
            {SENTENCE_GAP}
            {data
              ? "The figures below are the last ones that loaded for this window."
              : `No figures are shown for ${sinceDays > 0 ? `the last ${sinceDays} days` : "all time"} until they load.`}
          </p>
        )}
        {data && !isStrategist && (
          <section aria-label="By Class" className="mb-5">
            <h3 className={sectionHeading}>By Class</h3>
            <ModelClassStatsSection
              rows={data.classes ?? []}
              role={statsRole === "red" ? "red" : "green"}
              manual={data.manual}
              systemRules={data.systemRules}
              unattributed={statsRole === "red" ? data.unattributed?.red : data.unattributed?.green}
            />
            <p className="mt-3 text-[length:var(--con-fs-xs)] leading-snug text-[color:var(--con-faint)]">
              A class figure includes every model the class has run as, current and earlier.{SENTENCE_GAP}Hover or tap a figure to
              see which models it is made of.{SENTENCE_GAP}Every rate shows the number of results behind it (n); a muted figure is
              an early read.{SENTENCE_GAP}Response Time (Ours) is timed by this app and Generation Time (OpenRouter) is
              OpenRouter&apos;s own record of the full generation: they measure different things and are not comparable.
              {SENTENCE_GAP}
              {classVsModelNote(role === "proposer" ? "green" : "red")}
              {data.latencyAuditTruncated
                ? `${SENTENCE_GAP}The oldest response-time samples are missing here because the history exceeded the read limit.`
                : ""}
            </p>
          </section>
        )}
        {data && (
          <section aria-label="Individual Models">
            {!isStrategist && <h3 className={sectionHeading}>Individual Models</h3>}
            {!isStrategist && (
              <p className="mb-2 text-[length:var(--con-fs-xs)] leading-snug text-[color:var(--con-faint)]">
                {INDIVIDUAL_MODELS_NOTE}
                {SENTENCE_GAP}Figures marked <strong>live</strong> come from your own calls in this role; an offered model without
                enough of its own shows an estimate from its same-class predecessor&apos;s own row (labelled <strong>est.</strong>) or
                a standardized offline <strong>benchmark</strong> run (most recently updated{" "}
                {new Date(data.benchmark.runAt).toLocaleDateString("en-US", { timeZone: "America/Chicago" })}).{SENTENCE_GAP}Hover or
                tap a model name for the ids recorded under it.
              </p>
            )}
            <div className="overflow-x-auto">
              <table className="con-table w-full">
                <thead>
                  <tr>
                    <th className="text-left">Provider</th>
                    <th className="text-left">Model</th>
                    <th className="text-left">Cost / Call</th>
                    {isStrategist ? (
                      <>
                        <th className="text-left">Tokens / Call</th>
                        <th className="text-left">Runs</th>
                        <th className="text-left">Total Cost{data.sinceDays > 0 ? ` (${data.sinceDays}d)` : " (All Time)"}</th>
                      </>
                    ) : (
                      <>
                        <th className="text-left">Response Time (p50)</th>
                        <th className="text-left">Tokens / Call</th>
                        <th className="text-left">{role === "proposer" ? "Realized Performance" : "Veto Value-Add"}</th>
                      </>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {CURATED_LLM_MODEL_GROUPS.map((group) => (
                    <ProviderRows key={group.provider} label={group.label} models={group.options.map((o) => o.value)} byModel={byModel} role={role} />
                  ))}
                  {retiredModelIds.length > 0 && (
                    <ProviderRows key="retired" label={EARLIER_MODEL_IDS_LABEL} models={retiredModelIds} byModel={byModel} role={role} />
                  )}
                </tbody>
              </table>
            </div>
          </section>
        )}
        {data && (
          <p className="mt-3 text-[length:var(--con-fs-xs)] leading-snug text-[color:var(--con-faint)]">
            {isStrategist ? (
              <>
                Total cost = the sum of every AI review call&apos;s actual cost over the window shown above, per model; Runs =
                the number of AI review calls this model made in that window.{SENTENCE_GAP}Figures are live-only — there is no offline
                benchmark for AI review.
              </>
            ) : role === "proposer" ? (
              <>
                Realized performance = closed trades whose ENTRY this model proposed and that closed in the window (win rate and
                average return per closed lot, all your accounts).{SENTENCE_GAP}A model&apos;s own results show from its first closed
                trade, with a small-sample caveat until 50; with none of its own it shows its predecessor&apos;s as an estimate.
              </>
            ) : (
              <>
                Veto value-add = of the risk-adding proposals this model vetoed in the window, the share whose counterfactual
                (had-it-run) outcome was a loss — a good veto avoids a loser — and the average counterfactual return
                (negative = value added).{SENTENCE_GAP}A veto resolves ~5 trading days after it&apos;s made; a model&apos;s own figure
                shows from its first resolved veto, with a small-sample caveat until 50.{SENTENCE_GAP}Same measure as the Results
                page &apos;Red Team veto efficacy&apos; scorecard, per model.
              </>
            )}
          </p>
        )}
      </Sheet>
    </>
  );
}

function ProviderRows({
  label,
  models,
  byModel,
  role
}: {
  label: string;
  models: string[];
  byModel: Map<string, ModelRoleStats>;
  role: PickerRole;
}) {
  return (
    <>
      {models.map((model, idx) => {
        const s = byModel.get(model);
        const slugTip = sourceSlugsText(s?.sourceSlugs);
        return (
          <tr key={model} className={idx === 0 ? "border-t border-[color:var(--con-line)]" : ""}>
            {idx === 0 && (
              <td
                rowSpan={models.length}
                className="align-middle pr-4 text-[length:var(--con-fs-xs)] font-semibold text-[color:var(--con-muted)]"
              >
                <div className="max-sm:[writing-mode:vertical-rl] max-sm:rotate-180 sm:whitespace-nowrap flex items-center justify-center min-h-[4rem] sm:min-h-0 sm:block sm:h-auto">
                  {label}
                </div>
              </td>
            )}
            <td className="whitespace-nowrap font-medium">
              {/* Raw ids recorded under this row (requested and served), so a figure can be traced
                  to the exact model versions behind it.  No tooltip when nothing was recorded. */}
              <Tooltip content={slugTip ? <span className="block text-left">{slugTip}</span> : null} align="left">
                <span>{model}</span>
              </Tooltip>
              {s?.modelClassLabel ? (
                <span className="block text-[length:10px] text-[color:var(--con-muted)] font-normal">
                  class: {s.modelClassLabel}
                </span>
              ) : (
                modelRowHasOwnData(s) && (
                  // D12: an id no class rule places is shown under a plain label, never a guessed class.
                  <span className="block text-[length:10px] text-[color:var(--con-muted)] font-normal">class: Unclassified</span>
                )
              )}
              {(s?.servedModel || s?.expectedModel) && (
                <span className="block text-[length:10px] text-[color:var(--con-muted)] font-normal">
                  {s.servedModel ? `currently → ${s.servedModel}` : `expected → ${s.expectedModel}`}
                </span>
              )}
            </td>
            <td>
              <CostCell s={s} />
            </td>
            {role === "strategist" ? (
              <>
                <td>
                  <TokensCell s={s} />
                </td>
                <td>
                  <RunsCell s={s} />
                </td>
                <td>
                  <TotalCostCell s={s} />
                </td>
              </>
            ) : (
              <>
                <td>
                  <LatencyCell s={s} />
                </td>
                <td>
                  <TokensCell s={s} />
                </td>
                <td>
                  <PerfCell s={s} role={role} />
                </td>
              </>
            )}
          </tr>
        );
      })}
    </>
  );
}
