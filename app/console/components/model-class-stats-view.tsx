"use client";

/** "By Class" section of the model stats drawer (ST-4692).
 *
 *  Owner intent: a class statistic includes every model the class has ever run as (Gemini Pro
 *  was Argon, then Carbon and Neon), and a hover shows which models a figure is made of.  Each
 *  class is one block of labelled figures; every figure carries its sample size and a tooltip
 *  with the member breakdown.  The figures are tiles in a wrapping grid rather than table
 *  columns, so the same block reads at phone width (two per line) and lines up across classes on
 *  a wide screen.  Tooltips use the console Tooltip, which opens on tap and on keyboard focus:
 *  a plain `title` would be unreachable in the mobile web view.
 *
 *  Every list of models in a hover is keyed by each model's OWN id (lead decision D7): routing
 *  spellings of one model are one line, and an earlier model is never folded onto the current one.
 *
 *  The figure builders below are pure (strings in, strings out) so the breakdown text is
 *  unit-tested without rendering: test/model-stats-drawer.test.ts. */

import type {
  GreenDecisionStats,
  ModelClassMemberStats,
  ModelClassRoleStats,
  RedDecisionStats
} from "@/lib/model-class-stats";
import { modelClassRowHasData, modelClassSampleTier } from "@/lib/model-class-stats";
import { ownModelId } from "@/lib/model-own-id";
import { SENTENCE_GAP } from "../lib/format";
import { Chip, Tooltip } from "../ui/primitives";

/** Most breakdown lines listed in one tooltip before the rest is summarised. */
const BREAKDOWN_MAX_LINES = 10;

export function fmtCost(v: number): string {
  return v >= 0.1 ? `$${v.toFixed(2)}` : `$${v.toFixed(4)}`;
}

export function fmtLatency(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

export function fmtSignedPct(v: number): string {
  return `${v > 0 ? "+" : ""}${v.toFixed(2)}%`;
}

const COUNT_FORMAT = new Intl.NumberFormat("en-US");
const USD_FORMAT = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function fmtTokens(v: number): string {
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return COUNT_FORMAT.format(Math.round(v));
}

function fmtCount(n: number): string {
  return COUNT_FORMAT.format(n);
}

function fmtSignedUsd(v: number): string {
  return `${v < 0 ? "-" : v > 0 ? "+" : ""}$${USD_FORMAT.format(Math.abs(v))}`;
}

function fmtRate(v: number): string {
  return `${v.toFixed(0)}%`;
}

function plural(n: number, one: string, many: string): string {
  return `${fmtCount(n)} ${n === 1 ? one : many}`;
}

function share(part: number, whole: number): string {
  return whole > 0 ? ` (${Math.round((part / whole) * 100)}%)` : "";
}

function capLines(lines: string[]): string[] {
  if (lines.length <= BREAKDOWN_MAX_LINES) return lines;
  return [...lines.slice(0, BREAKDOWN_MAX_LINES), `and ${lines.length - BREAKDOWN_MAX_LINES} more`];
}

/** Join sentences with the fleet sentence gap. */
function sentences(...parts: Array<string | false | null | undefined>): string {
  return parts.filter((part): part is string => typeof part === "string" && part.length > 0).join(SENTENCE_GAP);
}

/** Join tooltip paragraphs: the Tooltip renders newlines as line breaks. */
function paragraphs(...parts: Array<string | false | null | undefined>): string {
  return parts.filter((part): part is string => typeof part === "string" && part.length > 0).join("\n");
}

/** The caveat every thin-sample figure carries in its tooltip (same thresholds as the per-model rows). */
function earlyRead(n: number, kind: "live" | "perf", one: string, many: string): string | undefined {
  return modelClassSampleTier(n, kind) === "thin" ? `Early read: only ${plural(n, one, many)} behind it.` : undefined;
}

/** Calls per model across the whole class, by each model's OWN id (D7), most-used first.  Counts
 *  every recorded call: live, late and failed replies. */
export function classSlugTotals(row: Pick<ModelClassRoleStats, "members">, kind: "requested" | "served"): Array<{ slug: string; calls: number }> {
  const totals = new Map<string, number>();
  for (const member of row.members) {
    for (const entry of member.slugCounts) {
      if (entry.kind !== kind || entry.calls <= 0) continue;
      const id = ownModelId(entry.slug) || entry.slug;
      totals.set(id, (totals.get(id) ?? 0) + entry.calls);
    }
  }
  return [...totals.entries()].map(([slug, calls]) => ({ slug, calls })).sort((a, b) => b.calls - a.calls || a.slug.localeCompare(b.slug));
}

/** "since Sep 1, 2026" when the seat's coverage start (every call timed from then on) cuts into the
 *  class's activity in the window (class-stats-7, cs-v1). */
function timedSinceNote(row: Pick<ModelClassRoleStats, "timedSince">): string | undefined {
  return row.timedSince ? `since ${fmtDate(row.timedSince)}` : undefined;
}

/** "what is this number made of": one line per member that contributes to the figure. */
function memberLines(members: ModelClassMemberStats[], line: (member: ModelClassMemberStats) => string | null): string[] {
  const lines: string[] = [];
  for (const member of members) {
    const text = line(member);
    if (text) lines.push(text);
  }
  return capLines(lines);
}

export interface ClassFigure {
  key: string;
  /** Title Case label of the figure. */
  label: string;
  /** The headline value; an em dash when nothing is behind it. */
  value: string;
  /** Second line: always carries the sample size when the value is a rate or an average. */
  sub?: string;
  /** Tooltip: what the figure means and which models it is made of (newline-separated). */
  tip: string;
  /** Sample-size honesty: `thin` renders muted, `none` renders as a dash. */
  tier: "none" | "thin" | "ok";
}

const DASH = "—";

/** The reason a call can have no cost on record (D9), said once wherever such calls are counted.
 *  A $0 reply with tokens can also be a model that truly billed nothing; the record cannot tell
 *  the two apart, so it is named as a possibility too. */
const UNCOSTED_REASON =
  "a call billed through your own provider key that was stored at OpenRouter's fee only, a Code CLI call, which has no per-call price, or a model that billed $0 for it";

function usageFigures(row: ModelClassRoleStats): ClassFigure[] {
  const figures: ClassFigure[] = [];
  const requested = classSlugTotals(row, "requested");
  const served = classSlugTotals(row, "served");
  const totalCalls = row.calls + row.lateCalls + row.failedCalls;
  const costedCalls = row.calls - row.uncostedCalls;
  const anyCostOnRecord = costedCalls > 0 || row.lateCostUsd > 0 || row.failedCostUsd > 0;
  const since = timedSinceNote(row);

  const callsSub = [
    row.lateCalls > 0 && `+${plural(row.lateCalls, "late reply", "late replies")}`,
    row.failedCalls > 0 && `+${plural(row.failedCalls, "failed reply", "failed replies")}`,
    // class-stats-7: the share of Calls inside the period Response Time and Failure Rate cover.
    row.timedSince && `${fmtCount(row.timedCalls)} ${since}`
  ].filter((part): part is string => typeof part === "string" && part.length > 0);
  figures.push({
    key: "calls",
    label: "Calls",
    value: fmtCount(row.calls),
    sub: callsSub.length > 0 ? callsSub.join(" · ") : undefined,
    tip: paragraphs(
      sentences(
        "Calls this class answered in this seat.",
        row.timedSince &&
          `${plural(row.timedCalls, "call was", "calls were")} made on or after ${fmtDate(row.timedSince)}, since when every call of this seat has been timed: Response Time and Failure Rate cover that period only.`,
        row.lateCalls > 0 && `${plural(row.lateCalls, "late reply", "late replies")} arrived after the run had moved on: billed, not used.`,
        row.failedCalls > 0 &&
          `${plural(row.failedCalls, "reply", "replies")} came back with no usable content and ${
            row.failedCalls === 1 ? "is counted as a failed attempt" : "are counted as failed attempts"
          }, not as calls.`
      ),
      requested.length > 0 && "Requested as:",
      ...capLines(requested.map((entry) => `${entry.slug}: ${plural(entry.calls, "call", "calls")}${share(entry.calls, totalCalls)}`)),
      served.length > 0 && "Served as (where recorded):",
      ...capLines(served.map((entry) => `${entry.slug}: ${plural(entry.calls, "call", "calls")}`))
    ),
    tier: row.calls > 0 ? "ok" : "none"
  });

  figures.push({
    key: "cost",
    label: "Cost / Call",
    value: row.avgCostUsd !== null ? fmtCost(row.avgCostUsd) : DASH,
    // D9: a dollar figure only where some cost is on record; never "$0.0000" for an unknown cost.
    sub: anyCostOnRecord
      ? `${fmtCost(row.totalCostUsd)} total · n=${fmtCount(costedCalls)}`
      : row.calls > 0
        ? "no cost on record"
        : undefined,
    tip: paragraphs(
      sentences(
        anyCostOnRecord
          ? `Total ${fmtCost(row.totalCostUsd)}: ${fmtCost(row.billedCostUsd)} billed by the transport, ${fmtCost(row.estimatedCostUsd)} estimated from the price table.`
          : row.calls > 0 && "No call in this window has a cost on record.",
        row.lateCalls > 0 && row.lateCostUsd > 0 && `Includes ${fmtCost(row.lateCostUsd)} for ${plural(row.lateCalls, "late reply", "late replies")}.`,
        row.failedCalls > 0 && row.failedCostUsd > 0 && `Includes ${fmtCost(row.failedCostUsd)} for ${plural(row.failedCalls, "failed reply", "failed replies")}.`,
        "Cost per call is over live calls that have a cost on record.",
        row.uncostedCalls > 0 &&
          `${plural(row.uncostedCalls, "call has", "calls have")} no cost on record (${UNCOSTED_REASON}) and ${row.uncostedCalls === 1 ? "is" : "are"} left out.`,
        earlyRead(costedCalls, "live", "call", "calls")
      ),
      ...memberLines(row.members, (member) => {
        const recorded = member.calls + member.lateCalls + member.failedCalls;
        if (recorded <= 0) return null;
        const memberCosted = member.calls - member.uncostedCalls;
        if (memberCosted <= 0 && member.costUsd === 0) return `${member.model}: no cost on record (${plural(recorded, "call", "calls")})`;
        return `${member.model}: ${fmtCost(member.costUsd)} over ${plural(recorded, "call", "calls")}${
          member.uncostedCalls > 0 ? `, ${fmtCount(member.uncostedCalls)} with no cost on record` : ""
        }`;
      })
    ),
    tier: row.avgCostUsd !== null ? modelClassSampleTier(costedCalls, "live") : "none"
  });

  figures.push({
    key: "tokens",
    label: "Tokens / Call",
    value: row.avgTokensPerCall !== null ? fmtTokens(row.avgTokensPerCall) : DASH,
    sub: row.callsWithTokens > 0 ? `n=${fmtCount(row.callsWithTokens)}` : undefined,
    tip: paragraphs(
      sentences(`Average over ${plural(row.callsWithTokens, "call", "calls")} that reported token usage.`, earlyRead(row.callsWithTokens, "live", "call", "calls")),
      ...memberLines(row.members, (member) =>
        member.avgTokensPerCall !== null ? `${member.model}: ${fmtTokens(member.avgTokensPerCall)} (n=${fmtCount(member.callsWithTokens)})` : null
      )
    ),
    tier: row.avgTokensPerCall !== null ? modelClassSampleTier(row.callsWithTokens, "live") : "none"
  });

  figures.push({
    key: "latency",
    label: "Response Time (Ours)",
    value:
      row.p50LatencyMs !== null
        ? `${fmtLatency(row.p50LatencyMs)}${row.p90LatencyMs !== null ? ` · p90 ${fmtLatency(row.p90LatencyMs)}` : ""}`
        : DASH,
    sub: row.latencySamples > 0 ? [`p50 · n=${fmtCount(row.latencySamples)}`, since].filter(Boolean).join(" · ") : undefined,
    tip: paragraphs(
      sentences(
        `Median and 90th percentile of ${plural(row.latencySamples, "successful call", "successful calls")}, timed by this app.`,
        row.latencySamples > 0 &&
          `${fmtCount(row.latencyUsageSamples)} timed on the usage record, ${fmtCount(row.latencyAuditSamples)} from the earlier latency audit.`,
        row.latencyAuditSamples > 0 && "Before October 2026 the audit timed many models to the first byte, so older samples can read short.",
        "Replies after the soft timeout and failed attempts are not samples: they are in Failure Rate.",
        row.timedSince &&
          `Every call of this seat has been timed since ${fmtDate(row.timedSince)}, so this covers that period only; earlier calls are in Calls, and any earlier timing is on the model's own row below.`,
        earlyRead(row.latencySamples, "live", "sample", "samples")
      ),
      ...memberLines(row.members, (member) =>
        member.latencySamples > 0 && member.p50LatencyMs !== null
          ? `${member.model}: p50 ${fmtLatency(member.p50LatencyMs)} (n=${fmtCount(member.latencySamples)})`
          : null
      )
    ),
    tier: row.p50LatencyMs !== null ? modelClassSampleTier(row.latencySamples, "live") : "none"
  });

  if (row.openRouter) {
    const or = row.openRouter;
    figures.push({
      key: "openrouter",
      label: "Generation Time (OpenRouter)",
      value:
        or.p50GenerationMs !== null
          ? `${fmtLatency(or.p50GenerationMs)}${or.p90GenerationMs !== null ? ` · p90 ${fmtLatency(or.p90GenerationMs)}` : ""}`
          : DASH,
      sub: `p50 · n=${fmtCount(or.requests)}`,
      tip: paragraphs(
        sentences(
          `Reported by OpenRouter: full generation time for ${plural(or.requests, "request", "requests")} over ${plural(or.hours, "hour", "hours")} that could be tied to this seat alone.`,
          "OpenRouter reports percentiles per hour; these are the request-weighted medians of those hourly values.",
          "It measures the whole generation, so it is not comparable to Response Time (Ours).",
          earlyRead(or.requests, "live", "request", "requests")
        ),
        ...capLines(or.models.map((entry) => `${entry.slug}: ${plural(entry.requests, "request", "requests")}`))
      ),
      tier: or.p50GenerationMs !== null ? modelClassSampleTier(or.requests, "live") : "none"
    });
  }

  figures.push({
    key: "failure",
    label: "Failure Rate",
    value: row.failureRate !== null ? `${row.failureRate.toFixed(1)}%` : DASH,
    sub: row.attempts > 0 ? [`${fmtCount(row.failures)} of ${fmtCount(row.attempts)}`, since].filter(Boolean).join(" · ") : undefined,
    tip: paragraphs(
      sentences(
        "Failed attempts over all timed attempts (successes plus failures).",
        "A failure is a call the provider refused, a reply after the soft timeout, or a reply with no usable content.",
        row.timedOut > 0 && `${plural(row.timedOut, "failure was a reply", "failures were replies")} after the soft timeout.`,
        row.timedSince &&
          `Attempts are counted from ${fmtDate(row.timedSince)}, since when every call of this seat has been timed, so Calls can be higher than attempts.`,
        earlyRead(row.attempts, "live", "attempt", "attempts")
      ),
      ...memberLines(row.members, (member) =>
        member.attempts > 0 ? `${member.model}: ${fmtCount(member.failures)} of ${plural(member.attempts, "attempt", "attempts")}` : null
      )
    ),
    tier: row.failureRate !== null ? modelClassSampleTier(row.attempts, "live") : "none"
  });

  return figures;
}

/** The Green (proposer) decision figures.  `members` may be empty (the Manual bucket has none). */
export function greenDecisionFigures(green: GreenDecisionStats, members: ModelClassMemberStats[]): ClassFigure[] {
  const scenarioNote = `Repeat proposals of one setup within 7 days count once${
    green.counterfactualRepeats > 0 ? ` (${plural(green.counterfactualRepeats, "repeat", "repeats")} left out)` : ""
  }.`;
  return [
    {
      key: "proposals",
      label: "Proposals",
      value: fmtCount(green.proposals),
      sub: green.proposals > 0 ? `${fmtCount(green.filled)} filled · ${fmtCount(green.vetoed)} vetoed · ${fmtCount(green.halved)} halved` : undefined,
      tip: paragraphs(
        sentences(
          "Trades proposed in this window, and what became of them: filled, rejected by the Red Team, or cut to half size.",
          "Filled counts openings and exits (sells and covers) that executed.",
          "An order that is partly filled and still working counts as filled once its fill is recorded.",
          green.inferred > 0 &&
            `${plural(green.inferred, "proposal was", "proposals were")} matched to the model from the run's usage records, not stamped on the proposal.`
        ),
        ...memberLines(members, (member) =>
          member.green && member.green.proposals > 0
            ? `${member.model}: ${plural(member.green.proposals, "proposal", "proposals")} (${fmtCount(member.green.filled)} filled, ${fmtCount(member.green.vetoed)} vetoed, ${fmtCount(member.green.halved)} halved)`
            : null
        )
      ),
      tier: green.proposals > 0 ? "ok" : "none"
    },
    {
      key: "win-rate",
      label: "Win Rate",
      value: green.winRate !== null ? fmtRate(green.winRate) : DASH,
      sub:
        green.executedGraded > 0
          ? `n=${fmtCount(green.executedGraded)}${green.avgReturnPct !== null ? ` · avg ${fmtSignedPct(green.avgReturnPct)}` : ""}`
          : undefined,
      tip: paragraphs(
        sentences(
          `Share of the ${plural(green.executedGraded, "executed proposal", "executed proposals")} with a final outcome that made money.`,
          "An executed exit (a sell or a cover) is not graded: it shows as an exit filled, not as a result.",
          green.avgReturnPct !== null && `Average return ${fmtSignedPct(green.avgReturnPct)}.`,
          green.avgAlphaPct !== null && `Average return over the benchmark ${fmtSignedPct(green.avgAlphaPct)} (n=${fmtCount(green.alphaGraded)}).`,
          earlyRead(green.executedGraded, "perf", "graded trade", "graded trades")
        ),
        ...memberLines(members, (member) =>
          member.green && member.green.executedGraded > 0 && member.green.winRate !== null
            ? `${member.model}: ${fmtRate(member.green.winRate)} (n=${fmtCount(member.green.executedGraded)})`
            : null
        )
      ),
      tier: green.winRate !== null ? modelClassSampleTier(green.executedGraded, "perf") : "none"
    },
    {
      key: "pnl",
      label: "Realized P&L",
      value: green.totalPnlUsd !== null ? fmtSignedUsd(green.totalPnlUsd) : DASH,
      sub: green.pnlCount > 0 ? `n=${fmtCount(green.pnlCount)}` : undefined,
      tip: paragraphs(
        sentences(`Sum of realized profit and loss over ${plural(green.pnlCount, "executed proposal", "executed proposals")} that report one.`),
        ...memberLines(members, (member) =>
          member.green && member.green.totalPnlUsd !== null
            ? `${member.model}: ${fmtSignedUsd(member.green.totalPnlUsd)} (n=${fmtCount(member.green.pnlCount)})`
            : null
        )
      ),
      tier: green.totalPnlUsd !== null ? modelClassSampleTier(green.pnlCount, "perf") : "none"
    },
    {
      key: "counterfactual",
      label: "Not Executed, In Hindsight",
      value: green.counterfactualWinRate !== null ? `${fmtRate(green.counterfactualWinRate)} would have won` : DASH,
      sub:
        green.counterfactualGraded > 0
          ? `n=${fmtCount(green.counterfactualGraded)}${green.avgCounterfactualReturnPct !== null ? ` · avg ${fmtSignedPct(green.avgCounterfactualReturnPct)}` : ""}`
          : undefined,
      tip: paragraphs(
        sentences(
          // D10: only what is actually graded.  An opening that simply expired, was withdrawn or was
          // never placed has no hindsight return and is in no n here.  One that was blocked or vetoed
          // in its run first carries that run's existing hindsight on the ledger, so it is scored.
          "Proposals that were vetoed, blocked or refused by the broker, scored on what the idea did afterwards (about 5 trading days).",
          "An idea that was blocked or vetoed in its run is scored here even if it later expired, was withdrawn or was never placed.",
          "Openings that simply expired, were withdrawn or were never placed are not graded.",
          scenarioNote,
          earlyRead(green.counterfactualGraded, "perf", "graded idea", "graded ideas")
        ),
        ...memberLines(members, (member) =>
          member.green && member.green.counterfactualGraded > 0 && member.green.counterfactualWinRate !== null
            ? `${member.model}: ${fmtRate(member.green.counterfactualWinRate)} (n=${fmtCount(member.green.counterfactualGraded)})`
            : null
        )
      ),
      tier: green.counterfactualWinRate !== null ? modelClassSampleTier(green.counterfactualGraded, "perf") : "none"
    }
  ];
}

/** The Red (reviewer) decision figures. */
export function redDecisionFigures(red: RedDecisionStats, members: ModelClassMemberStats[]): ClassFigure[] {
  return [
    {
      key: "reviews",
      label: "Reviews",
      value: fmtCount(red.reviewed),
      sub:
        red.reviewed + red.unavailable > 0
          ? `${fmtCount(red.approved)} approved · ${fmtCount(red.halved)} half · ${fmtCount(red.rejected)} rejected${red.unavailable > 0 ? ` · ${fmtCount(red.unavailable)} unavailable` : ""}`
          : undefined,
      tip: paragraphs(
        sentences(
          "Reviews that produced a verdict, by verdict.",
          red.unavailable > 0 && `${plural(red.unavailable, "review", "reviews")} could not be answered and held the trade for a person.`,
          "A proposal reviewed more than once counts under its last reviewer."
        ),
        ...memberLines(members, (member) =>
          member.red && member.red.reviewed + member.red.unavailable > 0
            ? `${member.model}: ${plural(member.red.reviewed, "review", "reviews")} (${fmtCount(member.red.approved)} approved, ${fmtCount(member.red.halved)} half, ${fmtCount(member.red.rejected)} rejected${member.red.unavailable > 0 ? `, ${fmtCount(member.red.unavailable)} unavailable` : ""})`
            : null
        )
      ),
      tier: red.reviewed > 0 ? "ok" : "none"
    },
    {
      key: "veto-right",
      label: "Vetoes Proved Right",
      value: red.vetoRightRate !== null ? fmtRate(red.vetoRightRate) : DASH,
      sub:
        red.vetoGraded > 0
          ? `n=${fmtCount(red.vetoGraded)}${red.avgForgoneReturnPct !== null ? ` · avg ${fmtSignedPct(red.avgForgoneReturnPct)}` : ""}`
          : undefined,
      tip: paragraphs(
        sentences(
          "Share of rejected ideas that did not make money afterwards (about 5 trading days).",
          red.avgForgoneReturnPct !== null &&
            `Average return of the rejected ideas ${fmtSignedPct(red.avgForgoneReturnPct)}; negative means losses avoided.`,
          `Repeat vetoes of one setup within 7 days count once${red.vetoRepeats > 0 ? ` (${plural(red.vetoRepeats, "repeat", "repeats")} left out)` : ""}.`,
          earlyRead(red.vetoGraded, "perf", "graded veto", "graded vetoes")
        ),
        ...memberLines(members, (member) =>
          member.red && member.red.vetoGraded > 0 && member.red.vetoRightRate !== null
            ? `${member.model}: ${fmtRate(member.red.vetoRightRate)} (n=${fmtCount(member.red.vetoGraded)})`
            : null
        )
      ),
      tier: red.vetoRightRate !== null ? modelClassSampleTier(red.vetoGraded, "perf") : "none"
    },
    {
      key: "half-saved",
      label: "Half Size Saved Money",
      value: red.halfSavedRate !== null ? fmtRate(red.halfSavedRate) : DASH,
      sub:
        red.halfGraded > 0
          ? `n=${fmtCount(red.halfGraded)}${red.avgHalfReturnPct !== null ? ` · avg ${fmtSignedPct(red.avgHalfReturnPct)}` : ""}`
          : undefined,
      tip: paragraphs(
        sentences(
          "Share of half-size positions that lost money, where the smaller size cut the loss.",
          red.avgHalfReturnPct !== null && `Average return of all graded half-size positions ${fmtSignedPct(red.avgHalfReturnPct)}.`,
          earlyRead(red.halfGraded, "perf", "graded trade", "graded trades")
        ),
        ...memberLines(members, (member) =>
          member.red && member.red.halfGraded > 0 && member.red.halfSavedRate !== null
            ? `${member.model}: ${fmtRate(member.red.halfSavedRate)} (n=${fmtCount(member.red.halfGraded)})`
            : null
        )
      ),
      tier: red.halfSavedRate !== null ? modelClassSampleTier(red.halfGraded, "perf") : "none"
    },
    {
      key: "approved-win",
      label: "Approved Win Rate",
      value: red.approvedWinRate !== null ? fmtRate(red.approvedWinRate) : DASH,
      sub:
        red.approvedGraded > 0
          ? `n=${fmtCount(red.approvedGraded)}${red.avgApprovedReturnPct !== null ? ` · avg ${fmtSignedPct(red.avgApprovedReturnPct)}` : ""}`
          : undefined,
      tip: paragraphs(
        sentences(
          "Share of approved trades with a final outcome that made money.",
          red.avgApprovedReturnPct !== null && `Average return ${fmtSignedPct(red.avgApprovedReturnPct)}.`,
          earlyRead(red.approvedGraded, "perf", "graded trade", "graded trades")
        ),
        ...memberLines(members, (member) =>
          member.red && member.red.approvedGraded > 0 && member.red.approvedWinRate !== null
            ? `${member.model}: ${fmtRate(member.red.approvedWinRate)} (n=${fmtCount(member.red.approvedGraded)})`
            : null
        )
      ),
      tier: red.approvedWinRate !== null ? modelClassSampleTier(red.approvedGraded, "perf") : "none"
    }
  ];
}

/** Every figure of one class row, in display order. */
export function buildClassFigures(row: ModelClassRoleStats): ClassFigure[] {
  const figures = usageFigures(row);
  if (row.role === "green" && row.green) figures.push(...greenDecisionFigures(row.green, row.members));
  if (row.role === "red" && row.red) figures.push(...redDecisionFigures(row.red, row.members));
  return figures;
}

/** Calls per own id (D7), in the order the ids first appear.  Display only: the API keeps the raw
 *  spellings in `sourceSlugs`. */
function byOwnId(entries: ReadonlyArray<{ slug: string; calls: number }>): Array<{ slug: string; calls: number }> {
  const totals = new Map<string, number>();
  for (const entry of entries) {
    const id = ownModelId(entry.slug) || entry.slug;
    totals.set(id, (totals.get(id) ?? 0) + entry.calls);
  }
  return [...totals.entries()].map(([slug, calls]) => ({ slug, calls }));
}

/** The ids behind a per-model row, for its hover, each under its own id (D7): what was requested,
 *  then the concrete models the provider answered with. */
export function sourceSlugsText(slugs: ReadonlyArray<{ slug: string; calls: number; kind?: "requested" | "served" }> | undefined): string {
  const list = slugs ?? [];
  const requested = byOwnId(list.filter((entry) => entry.kind !== "served"));
  const served = byOwnId(list.filter((entry) => entry.kind === "served"));
  if (requested.length === 0 && served.length === 0) return "";
  return paragraphs(
    requested.length > 0 && "Requested as:",
    ...capLines(requested.map((entry) => `${entry.slug}: ${plural(entry.calls, "call", "calls")}`)),
    served.length > 0 && "Served as (where recorded):",
    ...capLines(served.map((entry) => `${entry.slug}: ${plural(entry.calls, "call", "calls")}`))
  );
}

function FigureTile({ figure }: { figure: ClassFigure }) {
  const faint = figure.tier === "none";
  return (
    // The breakdown is a list, so it reads left-aligned (the tooltip itself centres its text).  A
    // long model id has no natural break point, so it may break anywhere rather than widen the
    // sheet at phone width (ui-copy-intent-17).
    <Tooltip content={<span className="block text-left [overflow-wrap:anywhere]">{figure.tip}</span>} align="left" className="min-w-0">
      <span className="flex min-w-0 flex-col items-start text-left">
        <span className="text-[length:10px] font-semibold uppercase tracking-wide text-[color:var(--con-faint)]">{figure.label}</span>
        <span
          className={
            faint
              ? "text-[color:var(--con-faint)]"
              : figure.tier === "thin"
                ? "con-num text-[color:var(--con-muted)]"
                : "con-num font-medium"
          }
        >
          {figure.value}
        </span>
        {figure.sub && <span className="text-[length:10px] leading-tight text-[color:var(--con-muted)]">{figure.sub}</span>}
      </span>
    </Tooltip>
  );
}

function FigureGrid({ figures }: { figures: ClassFigure[] }) {
  return (
    <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2.5 sm:grid-cols-3 lg:grid-cols-5">
      {figures.map((figure) => (
        <FigureTile key={figure.key} figure={figure} />
      ))}
    </div>
  );
}

/** Calendar day in Central Time, with the year: a class's history can span generations. */
function fmtDate(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return DASH;
  return date.toLocaleDateString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", year: "numeric" });
}

function ClassBlock({ row }: { row: ModelClassRoleStats }) {
  const hasData = modelClassRowHasData(row);
  return (
    <div className="min-w-0 rounded-control border border-[color:var(--con-line)] px-3 py-2.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {/* An unclassified block is titled by its model id, which may have no break point. */}
        <span className="min-w-0 font-semibold [overflow-wrap:anywhere]">{row.classLabel}</span>
        {row.retiredClass && !row.unclassified && (
          <Chip title={`No model of this class is offered today.${SENTENCE_GAP}Its history is kept.`}>Retired Class</Chip>
        )}
        {row.currentModels.length > 0 && (
          <span className="min-w-0 text-[length:var(--con-fs-xs)] text-[color:var(--con-muted)] [overflow-wrap:anywhere]">
            {row.currentModels.length === 1 ? "Current Model" : "Current Models"}: {row.currentModels.join(", ")}
          </span>
        )}
        {row.firstSeen && row.lastSeen && (
          <span className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
            Activity in This Window: {fmtDate(row.firstSeen)} to {fmtDate(row.lastSeen)}
          </span>
        )}
      </div>
      {hasData ? (
        <FigureGrid figures={buildClassFigures(row)} />
      ) : (
        <p className="mt-1 text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">No activity in this window.</p>
      )}
    </div>
  );
}

/** Group heading for model ids no class rule places (D12): they stand alone, under a plain label. */
export const UNCLASSIFIED_GROUP_LABEL = "Unclassified";

export interface ClassSectionLayout {
  /** Classes with activity in the window, grouped by provider in the order the API returns them;
   *  unclassified ids last, under UNCLASSIFIED_GROUP_LABEL. */
  groups: Array<{ label: string; rows: ModelClassRoleStats[] }>;
  /** Offered classes with no activity in the window, in the same order, folded into one line so
   *  the first figure is not below a wall of empty blocks (ui-copy-intent-17). */
  idle: ModelClassRoleStats[];
}

/** How the By Class section lays out one seat's rows.  Pure, so it is tested without rendering. */
export function layoutClassSection(rows: readonly ModelClassRoleStats[], role: "green" | "red"): ClassSectionLayout {
  const groups: ClassSectionLayout["groups"] = [];
  const unclassified: ModelClassRoleStats[] = [];
  const idle: ModelClassRoleStats[] = [];
  for (const row of rows) {
    if (row.role !== role) continue;
    if (!modelClassRowHasData(row)) {
      idle.push(row);
      continue;
    }
    if (row.unclassified) {
      unclassified.push(row);
      continue;
    }
    const last = groups[groups.length - 1];
    if (last && last.label === row.providerLabel) last.rows.push(row);
    else groups.push({ label: row.providerLabel, rows: [row] });
  }
  if (unclassified.length > 0) groups.push({ label: UNCLASSIFIED_GROUP_LABEL, rows: unclassified });
  return { groups, idle };
}

/** The one line that lists the idle classes. */
export function idleClassesNote(idle: readonly Pick<ModelClassRoleStats, "classLabel">[]): string {
  return `No activity in this window (${plural(idle.length, "class", "classes")}): ${idle.map((row) => row.classLabel).join(", ")}.`;
}

/** Heading of the line for proposals the app's own rules wrote (ST-4692). */
export const SYSTEM_RULES_LABEL = "App Rules (No Model)";

/** The App Rules line: how many proposals in the window a rule wrote.  They are not a model's
 *  and nothing is missing, so the count stands apart from the "no recorded model" gap. */
export function systemRulesNote(count: number): string {
  return sentences(
    `${plural(count, "proposal", "proposals")} in this window ${count === 1 ? "was" : "were"} written by the app's own rules: protective exits, funding sells and synthetic stops.`,
    `No model proposed ${count === 1 ? "it" : "them"}, so ${count === 1 ? "it is" : "they are"} in no class and no model row.`
  );
}

/** The gap line: decisions a model made whose model was never recorded. */
export function unattributedNote(count: number, role: "green" | "red"): string {
  return `${plural(count, role === "green" ? "proposal" : "review", role === "green" ? "proposals" : "reviews")} in this window ${
    count === 1 ? "has" : "have"
  } no recorded model and ${count === 1 ? "is" : "are"} in no row above.`;
}

/** Class rows of one seat, grouped by provider in the order the API returns them. */
export function ModelClassStatsSection({
  rows,
  role,
  manual,
  systemRules,
  unattributed
}: {
  rows: ModelClassRoleStats[];
  role: "green" | "red";
  /** Owner-staged trades (Green side only): their own bucket, never a model. */
  manual?: GreenDecisionStats;
  /** Proposals the app's own rules wrote (Green side only): their own line, never a gap. */
  systemRules?: number;
  /** Decisions in the window with no recorded model for this seat. */
  unattributed?: number;
}) {
  const { groups, idle } = layoutClassSection(rows, role);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {groups.length === 0 && (
        <p className="text-[length:var(--con-fs-sm)] text-[color:var(--con-faint)]">No class has any activity in this window.</p>
      )}
      {groups.map((group, index) => (
        <section key={`${group.label}-${index}`} aria-label={group.label} className="flex min-w-0 flex-col gap-2">
          <h4 className="text-[length:var(--con-fs-xs)] font-semibold uppercase tracking-wide text-[color:var(--con-muted)]">{group.label}</h4>
          {group.label === UNCLASSIFIED_GROUP_LABEL && (
            <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
              Model ids that match no class.{SENTENCE_GAP}Each stands alone and is never added into a class.
            </p>
          )}
          {group.rows.map((row) => (
            <ClassBlock key={`${row.role}-${row.classId}`} row={row} />
          ))}
        </section>
      ))}
      {idle.length > 0 && <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">{idleClassesNote(idle)}</p>}
      {role === "green" && manual && manual.proposals > 0 && (
        <section aria-label="Manual Trades" className="flex flex-col gap-2">
          <h4 className="text-[length:var(--con-fs-xs)] font-semibold uppercase tracking-wide text-[color:var(--con-muted)]">Manual Trades</h4>
          <div className="rounded-control border border-[color:var(--con-line)] px-3 py-2.5">
            <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-muted)]">
              Trades you staged yourself from the phone or chat.{SENTENCE_GAP}No model proposed them, so they are in no class and no
              model row.
            </p>
            <FigureGrid figures={greenDecisionFigures(manual, [])} />
          </div>
        </section>
      )}
      {role === "green" && typeof systemRules === "number" && systemRules > 0 && (
        <section aria-label={SYSTEM_RULES_LABEL} className="flex flex-col gap-2">
          <h4 className="text-[length:var(--con-fs-xs)] font-semibold uppercase tracking-wide text-[color:var(--con-muted)]">{SYSTEM_RULES_LABEL}</h4>
          <p className="rounded-control border border-[color:var(--con-line)] px-3 py-2.5 text-[length:var(--con-fs-xs)] text-[color:var(--con-muted)]">
            {systemRulesNote(systemRules)}
          </p>
        </section>
      )}
      {typeof unattributed === "number" && unattributed > 0 && (
        <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">{unattributedNote(unattributed, role)}</p>
      )}
    </div>
  );
}
