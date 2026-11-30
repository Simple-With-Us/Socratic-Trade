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
- New per-run spend query `getLlmUsageByStrategyRun` (`src/lib/llm-usage.ts`).  llm_usage has no
  run id, so a usage row belongs to a run when it was written for the same user and connected
  account (null matches null) between the run's `started_at` and `finished_at` (open while
  running).  Contexts:  `strategy`, `strategy-late` (Green);  `strategy-bear`, `red-team`,
  `red-team-late` (Red).  A failed call that cost nothing is excluded so a failover does not
  count as a run the failed model served.
- `aggregateModelStats` takes `runUsageRows` and adds `runs` and `avgCostPerRunUsd` to every
  (model, role) row.  `/api/llm-usage/model-stats` feeds it.  Own data only:  no benchmark or
  predecessor estimate stands in for a per-run cost.
- Picker option text (`app/console/strategy/model-picker-label.ts`):
  `<model name> — $0.042/run · 25 trades: 60% win, +0.80% avg`.  The model name keeps its
  version hint and drops the catalog description.  Cost reads `TBD` when the model has no
  recorded run in that seat (or the stats fetch fails);  results show only at 20+ closed trades
  (`MODEL_STATS_PERF_MIN`, the stats drawer's floor).  Green results are closed lots whose entry
  that model proposed;  Red results are closed lots whose entry that model reviewed.

Files:
- `src/lib/llm-model-catalog.ts`, `app/ui/llm-model-catalog.ts`
- `src/lib/llm-usage.ts`, `src/lib/model-stats.ts`, `app/api/llm-usage/model-stats/route.ts`
- `app/console/strategy/model-picker-label.ts` (new), `app/console/strategy/page.tsx`
- `test/model-picker-label.test.ts` (new), `test/model-stats-per-run.test.ts` (new),
  `test/openai-model-catalog.test.ts`
- `docs/manager-model-options.md`, `STATUS.md`, this note

## 3. Decisions & Trade-offs

- Results floor = 20 closed trades, the existing `MODEL_STATS_PERF_MIN`, so the picker and the
  stats drawer never disagree on when a win rate means something.
- Per-run, not per-call:  a run can make several calls per seat (failover retries, one Red
  debate per proposal, a late reply).  Spend outside any run window (a manual Red Team retry
  from the proposal page, a reply metered after its run finished) is not part of a run and is
  left out.
- Window attribution relies on runs serializing per account.  Two concurrent runs on the same
  account would both claim the same rows;  the run lease prevents that today.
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
- Optional follow-up:  persist a run id on llm_usage rows so per-run attribution no longer
  depends on the run window.
