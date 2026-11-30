# 2026-11-30 — Strategy Green/Red pickers:  cost per run and results, no recommendations (DUET, ST-4693)

## 1. Context & Objective

Owner ruling (2026-11-30):  the Strategy → Models Green Team and Red Team dropdowns showed
"(Rec Green Team)" / "(Rec Red Team)" tags and descriptive copy that did not hold up (Sol and
Haiku both "recommended" for Green).  Every recommendation and every description goes;  each
option shows the model's average cost per run from recorded runs ("TBD" when none) and its
closed-trade results once there are enough closed trades.

## 2. Changes Made

- Recommendation flags (`recommendedGreen` / `recommendedRed`) removed from the canonical catalog,
  the picker catalog type and the picker.  Nothing else read them.
- Migration 108 (`llm_usage_run_id`) adds a nullable `run_id` column to llm_usage.  Late replies
  (`strategy-late`, `red-team-late`) now stamp the run that issued the call:  the Green seat
  already carried its run id, and the Red Team review now receives it from the strategy loop.
- New per-run spend query `getLlmUsageByStrategyRun` (`src/lib/llm-usage.ts`).  A row stamped with
  its run belongs to that run (same account only), so a late reply that lands after the next run
  started is still charged to the run that made the call.  Every other row gets exactly one
  owner:  the latest run on the same user and connected account (null matches null) that started
  at or before it.  A row after the owner finished counts
  only when it is a late reply (`strategy-late`, `red-team-late`), which is metered when the
  abandoned reply lands.  Contexts:  `strategy`, `strategy-late` (Green);  `strategy-bear`,
  `red-team`, `red-team-late` (Red).  A failed call that cost nothing is excluded so a failover
  does not count as a run the failed model served.  Two indexed range reads and an in-memory
  sweep, so a run left open by a crash never claims later runs' spend.
- `aggregateModelStats` takes `runUsageRows` and adds `runs` and `avgCostPerRunUsd` to every
  (model, role) row.  Own data only:  no benchmark or predecessor estimate stands in for a per-run
  cost.
- New narrow route `GET /api/llm-usage/model-picker-stats`:  per (model, seat) `runs`,
  `avgCostPerRunUsd`, Green `perf` and Red `reviewerPerf` only, so a Strategy page visit does not
  pay the stats drawer's full rollup.  The page parses it with a zod schema.
- Picker option text (`app/console/strategy/model-picker-label.ts`):
  `<model name> — $0.042/run · 25 trades: 60% win, +0.80% avg` (Green) or
  `<model name> — $0.081/run · 21 vetoes: 52% avoided a loss` (Red).  The model name keeps its
  version hint and drops the catalog description.  Cost reads `TBD` when the model has no
  recorded run in that seat (or the stats fetch fails);  results show only at 20+ closed trades
  (Green) or matured vetoes (Red), `MODEL_STATS_PERF_MIN`, the stats drawer's floor and per-seat
  convention.

Files:
- `src/lib/llm-model-catalog.ts`, `app/ui/llm-model-catalog.ts`
- `src/lib/llm-usage.ts`, `src/lib/model-stats.ts`, `app/api/llm-usage/model-picker-stats/route.ts` (new)
- `app/console/strategy/model-picker-label.ts` (new), `app/console/strategy/page.tsx`
- `test/model-picker-label.test.ts` (new), `test/model-stats-per-run.test.ts` (new),
  `test/openai-model-catalog.test.ts`
- `docs/manager-model-options.md`, `STATUS.md`, this note

## 3. Decisions & Trade-offs

- Results floor = 20, the existing `MODEL_STATS_PERF_MIN`, and the drawer's per-seat measure
  (Green closed trades, Red matured vetoes), so the picker and the drawer never disagree.
- Per-run, not per-call:  a run can make several calls per seat (failover retries, one Red
  debate per proposal, a late reply).  Spend outside any run window (a manual Red Team retry
  from the proposal page, a reply metered after its run finished) is not part of a run and is
  left out.
- While the stats load, options show the model name alone rather than a TBD that flips a moment
  later.

## 4. Verification State

Authored in a Claude Duet cloud session without a local `node_modules` (installing the
project's dependencies there needs the owner's yes), so lint / tsc / vitest / build run in CI on
the PR.  New unit tests:  `test/model-picker-label.test.ts`, `test/model-stats-per-run.test.ts`
(the per-run query runs against a real temp SQLite DB).

## 5. Next Steps & Blockers

- After deploy, open Strategy → Models and confirm the Green and Red dropdowns read
  `<model> — $x/run` or `<model> — TBD`, with no "Rec" text.
- On-time calls are still matched to their run by time.  Stamping `run_id` on every strategy and
  Red Team ledger row would remove the window rule entirely;  optional follow-up.
- Migration 108 is the next version after main's 107.  If another PR lands 108 first, renumber
  before merge.
