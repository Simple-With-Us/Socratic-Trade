// Option labels for the Strategy page's Green Team / Red Team model pickers (ST-4693).
//
// Owner ruling (2026-11-30):  no recommendations and no descriptive words.  Each option reads
// "<model> — <average cost per run>" from the user's own recorded runs, or "TBD" when there are
// none, plus the model's closed-trade results once there are enough of them to mean something.
// Pure, so it is unit-tested without rendering (test/model-picker-label.test.ts).

import { MODEL_STATS_PERF_MIN } from "@/lib/model-stats";

/** Closed trades a model needs in a seat before its results show in the picker.  The same floor
 *  as the stats drawer's realized-performance column:  below it a win rate is noise. */
export const PICKER_RESULTS_MIN_CLOSED_TRADES = MODEL_STATS_PERF_MIN;

export type PickerSeat = "green" | "red";

/** The slice of a /api/llm-usage/model-stats row the picker label needs. */
export interface PickerModelStat {
  model: string;
  role: string;
  runs?: number;
  avgCostPerRunUsd?: number | null;
  closedTrades?: number;
  perf?: { closedTrades: number; winRate: number; avgPnlPct: number } | null;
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

/** "<n> trades: <win>% win, <±avg>% avg" once the model has enough closed trades; else "". */
export function formatPickerResults(stat: Pick<PickerModelStat, "perf"> | undefined): string {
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
  const results = formatPickerResults(stat);
  return `${name} — ${cost}${results ? ` · ${results}` : ""}`;
}
