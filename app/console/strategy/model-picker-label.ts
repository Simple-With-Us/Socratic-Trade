// Option labels for the Strategy page's Green Team / Red Team model pickers (ST-4693).
//
// Owner ruling (2026-11-30):  no recommendations and no descriptive words.  Each option reads
// "<model> — <average cost per run>" from the user's own recorded runs, or "TBD" when there are
// none, plus the model's results once there are enough of them to mean something.  Results follow
// the stats drawer's convention per seat:  Green = closed trades it proposed (win rate, average
// return);  Red = its matured vetoes (share that avoided a loss), since a reviewer's effect is
// the trades it stopped.  Pure, so it is unit-tested without rendering
// (test/model-picker-label.test.ts).

import { z } from "zod";
import { MODEL_STATS_PERF_MIN } from "@/lib/model-stats";

/** Closed trades (Green) or matured vetoes (Red) a model needs in a seat before its results show.
 *  The same floor as the stats drawer:  below it a rate is noise. */
export const PICKER_RESULTS_MIN_CLOSED_TRADES = MODEL_STATS_PERF_MIN;

export type PickerSeat = "green" | "red";

/** One row of /api/llm-usage/model-picker-stats. */
export interface PickerModelStat {
  model: string;
  role: string;
  runs?: number;
  avgCostPerRunUsd?: number | null;
  perf?: { closedTrades: number; winRate: number; avgPnlPct: number } | null;
  reviewerPerf?: { maturedVetoes: number; vetoValueAddRate: number } | null;
}

/** /api/llm-usage/model-picker-stats is boundary data:  parsed, never trusted by annotation.  The
 *  route is ours, so every level is strict:  a key the route adds or renames fails the parse and
 *  the pickers fall back to TBD, rather than the drift being stripped silently. */
const PickerStatsResponseSchema = z
  .object({
    stats: z.array(
      z
        .object({
          model: z.string(),
          role: z.string(),
          runs: z.number().optional(),
          avgCostPerRunUsd: z.number().nullable().optional(),
          perf: z.object({ closedTrades: z.number(), winRate: z.number(), avgPnlPct: z.number() }).strict().nullable().optional(),
          reviewerPerf: z.object({ maturedVetoes: z.number(), vetoValueAddRate: z.number() }).strict().nullable().optional()
        })
        .strict()
    )
  })
  .strict();

/** Parse the picker-stats response into the seat + model index;  a malformed body yields an
 *  empty index, so every option reads TBD rather than a number built from a bad payload. */
export function parsePickerStatsResponse(raw: unknown): Map<string, PickerModelStat> {
  const parsed = PickerStatsResponseSchema.safeParse(raw);
  return indexPickerStats(parsed.success ? parsed.data.stats : []);
}

/** The model's name from a catalog label:  everything before the " — " description, so the
 *  version hint ("claude-haiku-latest (5.5)") stays and the descriptive words go. */
export function pickerModelName(catalogLabel: string): string {
  const cut = catalogLabel.indexOf(" — ");
  return (cut >= 0 ? catalogLabel.slice(0, cut) : catalogLabel).trim();
}

/** Average cost per run, or "TBD" when no run has recorded spend for this model in this seat. */
export function formatCostPerRun(usd: number | null | undefined): string {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) return "TBD";
  if (usd > 0 && usd < 0.001) return "<$0.001/run";
  return `$${usd >= 1 ? usd.toFixed(2) : usd.toFixed(3)}/run`;
}

/** Green:  "<n> trades: <win>% win, <±avg>% avg".  Red:  "<n> vetoes: <rate>% avoided a loss".
 *  Empty below the floor. */
export function formatPickerResults(stat: Pick<PickerModelStat, "perf" | "reviewerPerf"> | undefined, seat: PickerSeat): string {
  if (seat === "red") {
    const veto = stat?.reviewerPerf;
    if (!veto || veto.maturedVetoes < PICKER_RESULTS_MIN_CLOSED_TRADES) return "";
    return `${veto.maturedVetoes} vetoes: ${veto.vetoValueAddRate.toFixed(0)}% avoided a loss`;
  }
  const perf = stat?.perf;
  if (!perf || perf.closedTrades < PICKER_RESULTS_MIN_CLOSED_TRADES) return "";
  const avg = `${perf.avgPnlPct >= 0 ? "+" : ""}${perf.avgPnlPct.toFixed(2)}%`;
  return `${perf.closedTrades} trades: ${perf.winRate.toFixed(0)}% win, ${avg} avg`;
}

/** Index the stats rows by seat + model so each option is one lookup. */
export function indexPickerStats(rows: readonly PickerModelStat[]): Map<string, PickerModelStat> {
  const out = new Map<string, PickerModelStat>();
  for (const row of rows) {
    if (row.role === "green" || row.role === "red") out.set(`${row.role} ${row.model}`, row);
  }
  return out;
}

/**
 * The option text for one catalog model in one seat.  `stats` undefined means the numbers are
 * still loading:  the name shows alone rather than a TBD that would flip to a number a moment
 * later.  Once loaded (or failed), a model with no recorded runs reads TBD.
 */
export function pickerOptionLabel(
  catalogLabel: string,
  model: string,
  seat: PickerSeat,
  stats: ReadonlyMap<string, PickerModelStat> | undefined
): string {
  const name = pickerModelName(catalogLabel);
  if (!stats) return name;
  const stat = stats.get(`${seat} ${model}`);
  const cost = formatCostPerRun(stat && (stat.runs ?? 0) > 0 ? stat.avgCostPerRunUsd : null);
  const results = formatPickerResults(stat, seat);
  return `${name} — ${cost}${results ? ` · ${results}` : ""}`;
}
