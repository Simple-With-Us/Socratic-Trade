# Model Classes, Model Sets, Decision Ledger And OpenRouter Records (2026-11-29, ST-4692)

## 1. Context & Objective

A read-only audit of production and of OpenRouter's own records (`docs/reports/2026-11-29-llm-model-records-audit.md`) showed that the app could not answer which model class proposes and reviews best: the same model appears under dozens of spellings, timing was missing or measured the wrong thing for long stretches, Red latency has been invisible since Aug 31, vetoes had no durable decision-to-outcome record, and post-mortem lessons stopped whenever a seat rotated.  This change makes model performance measurable and keeps the record permanently.

The owner's intent, in plain words: model classes can evolve or be renamed and must carry every earlier model's history (Gemini Pro was Argon and is now Carbon and Neon; Flash was replaced by Hydrogen); statistics can be read for the past 30 days, 90 days or all time, with a hover that shows which models each figure is made of and a per-model table underneath; only the latest models of each class are offered, and a custom model id can still be typed; each team can use a set of models, picked at random or weighted toward models with little history here, and with a set an error first tries another model of the set (Nov 29), with any named fallbacks only after every model of the set (owner ruling 7, Dec 2, which replaced "no named fallbacks with a set"); every decision is stored permanently with its model, options, verdict and eventual market outcome, including vetoed and halved ideas, and past recommendations feed the decision memory; OpenRouter's records may be used for any call that went through OpenRouter.

## 2. Changes Made

**Model classes and the catalog.**  New `src/lib/model-classes.ts` is the one class registry for every surface (`modelClassIdFor`, `modelClassInfo`, `listModelClasses`, `modelClassLabelFor`, `isSameModelClass`).  It resolves a model id through the catalog row's lineage, then a historical membership map for ids with real history and no catalog row (`HISTORICAL_CLASS_MEMBERS`), then family rules, and otherwise returns `unclassified:<canonical id>` so an unknown model is never folded into a real class.  Class ids are now stable family ids that do not change when a codename changes: `google-hydrogen` became `google-flash`, and `google-neon` and `google-argon` became `google-pro`.  There are 25 classes.  The catalog gains one offered row, `gemini-4-carbon` (OpenRouter `google/gemini-4-carbon`, $2 / $10 per 1M, tier `$$$`, class `google-pro`, placed next to Neon), with its price, reasoning recommendation (medium), display name and budget downgrade arrow to `gemini-4-hydrogen`.  Argon stays retired and now sits in the Pro class, so Gemini Pro holds 2.5 Pro, 3.1 Pro, Argon, Carbon and Neon.  `MODEL_CLASS_LABELS` gives each class its label ("Gemini Pro", "GPT Terra", "Claude Sonnet", "MiniMax M-Series", ...), and the model picker now takes its provider order and labels from the registry.

**Permanent decision ledger and the usage-row join columns.**  New table `model_decision_ledger`, one row per proposal, filled by `syncModelDecisionLedger` in `src/lib/model-decision-ledger.ts`.  Each row holds the account and environment, run, symbol, side, thesis, regime, confidence, notional, prompt version, the Green and Red model (as recorded, canonical id and class), reasoning effort and selection receipt, the Red verdict (`approve`, `approve-at-half`, `reject`, `unavailable`, `not-reviewed`), human override, final status, whether it executed, the realized outcome (status, return, alpha, P&L, the 15 minute, 1 hour, 1 day and 1 week returns and benchmark excess) and, for an untraded opening, the side-signed 5-day counterfactual return.  `attribution` says where the model came from: `recorded`, `inferred` (recovered from the run's own usage rows), `manual` (an owner-staged phone or chat trade) or `unknown`.  The sync is incremental, runs at the end of every outcome maturation pass (guarded, it never fails the pass) and before the stats view is read, never deletes, and never writes for an account whose deletion is in progress.  Every Green and Red `llm_usage` row now also records `latency_ms`, `status`, `run_id`, `seat`, `reasoning_effort`, `attempt_index` (1-based), `selection_mode` (`single`, `set-random`, `set-thin-history`) and `provider_request_id`; late rows record seat and run id.  Each proposal carries a `modelSelection` receipt per seat (mode, the set it could draw from, effort, the model it failed over from, the attempt that served).

**Class statistics and the stats screens.**  The model stats drawer (Green and Red) now opens on "By Class": one block per class with its current model(s), and figures for calls, cost (billed and estimated), cost per call, tokens, Response Time (Ours) p50 and p90, Generation Time (OpenRouter) where OpenRouter rows exist, failure rate, and the decision figures (Green: proposals, filled, vetoed, halved, graded win rate, average return and alpha, realized P&L, counterfactual results; Red: reviewed, approve / half / veto / unavailable counts, how often a veto was right, average forgone return, how often a halving saved money, approved win rate).  Hovering or tapping a figure lists the models it is made of, with each model's share.  Every rate shows its n.  A Manual Trades block keeps owner-staged trades out of every model and class.  Below it, "Individual Models" keeps the existing per-model table with strictly each model's own numbers, the labelled predecessor estimates, the retired models, and the raw ids behind each row on hover.  One window selector (All Time / 90 Days / 30 Days) now applies to every figure on the sheet: usage, late spend, latency, ledger decisions, closed lots and veto value.  Red latency written under step `red` is now read.  Late replies (`strategy-late`, `red-team-late`) count in total cost and are reported separately, never in live calls or cost per call.  The 10,000-row latency cap for All Time is replaced by a windowed read with a 250,000-row ceiling that is reported if ever reached.  The admin page `/admin/llm-stats` now groups by the same class registry (its separate alias taxonomy is gone), adds a Green Team / Red Team / All filter, shows per-id call counts in the class hover, and adds a 30-day window.

**Model sets at run time.**  Storage is unchanged (the seat model `__rotate__` plus `llmRotationModels` / `redTeamRotationModels`); the Strategy page now gives each team one "Green Model(s)" or "Red Model(s)" field (owner ruling 4, Dec 2; the first build's Single Model | Model Set switch is gone, see "Owner Rulings Of Dec 2" below).  With two or more models chosen it shows the provider checklist, a Custom Model IDs group with "Add Custom Model ID", and a choice of "Equal odds" or "Favor less-used models" (the default when unset; the names main's live pool settings use), stored as `llmRotationMode` / `redTeamRotationMode`.  Favor less-used models weighs each eligible member by its all-time history for this user and seat: the count of its successful `llm_usage` calls (status NULL or `success`; Green: context `strategy`; Red: `red-team` and `strategy-bear`), all of the user's accounts, counted by each model's own id (a model that never ran is thin even when its predecessors ran a lot), read in one grouped query per seat per run.  Against the median count of the set, a model with no history or under a quarter of the median gets weight 4, one under the median gets 2, the rest get 1; equal counts are uniform, and a rotation pin's weights still override.  While a team draws from its chosen models, failover tries the other eligible chosen models first, in a weighted draw without replacement, and then the team's named fallback list in the order the owner listed it; if no chosen model can start, the chain starts at the named fallbacks; nothing outside the chosen models and the named list is ever used (owner ruling 7, Dec 2, 2026).  A team with no eligible chosen model never uses the whole pool (lead decision D2): it starts at its named fallbacks, and when none of those can run either, Green's run stops with a message that names the chosen models and the named fallbacks and Red's opening is held for a human; the audit's `selectionFallback` is kept for older rows and is always false.  A custom id in a set is served when its endpoint and key resolve, at the policy's reasoning effort.  The `model_rotation_pick` audit gains `mode` and `historyCount`; every Red hop writes a `red_team_llm_failover` audit like Green's `strategy_llm_failover`; Red latency audits carry the run id.  A stored `__rotate__` Red seat is now resolved outside a run (manual Red retry, approval-time re-review) instead of being sent to the provider as a model name: it reuses the earlier reviewer when eligible, otherwise draws from the Red set, never the proposer, and holds for a human when nothing is eligible.  The post-mortem lesson pass under a Model Set runs on the decision's own proposing model, or on the first servable member of the set.  The framework review and the strategy tuning review run on a set member (`representativeSeatModel`) instead of skipping when no seat holds a concrete model.

**Decision memory for RAG.**  The decision-case document now puts the header, identity lines, `red_verdict` and a compact `outcome` line before the long free-text fields, and caps those fields so the whole document fits the vector store's 2,400-character limit; the outcome is never cut, and the text changes whenever the outcome changes, so the re-index after maturity re-embeds.  Decision cases and closed-lot experiences carry model identity, class, Red verdict, executed flag and outcome as metadata only (never in the embedded text, so analogs are matched on situation, not model).  Analog cards gain four lines: `action` (EXECUTED, HALF SIZE (Red halved it), VETOED BY RED (not traded), BLOCKED, ...), `outcome` (realized or counterfactual, with the horizon ladder and benchmark excess), `critic` (Red's one-line argument) and `models` (proposer and reviewer class, or owner for a manual trade).  COUNTEREXAMPLE now means the card's outcome sign differs from most of the analogs shown, and it works for decision cases too.  At read time every retrieved decision-memory chunk is enriched from SQLite (the ledger by proposal id first, then `socratic_decisions`), in one batched query per source table per retrieval, so historical vectors show the richer card with no re-embedding.  The strategy prompt describes the new card lines, and `STRATEGY_PROMPT_VERSION` is now `agentic-strategy@2.20.0`.

**OpenRouter records and the BYOK cost fix.**  New `src/lib/openrouter-records.ts` copies OpenRouter's Analytics API records for the user's own OpenRouter key into our own tables and keeps them: per day and dated model (requests, USD, tokens) and per hour and dated model (requests, latency and generation-time percentiles, total requests including failures, USD).  The first run walks back month by month (newest first, at most 12 months); later runs refresh the last 3 days; a six-hour guard per user, a time budget, and soft handling of any non-200 reply apply.  It uses the management key (`OPENROUTER_MANAGEMENT_KEY`, then `OPENROUTER_ADMIN_KEY`) and filters on the SHA-256 of the user's key; neither key is stored, returned or logged.  Hourly rows are attributed to Green or Red only when every usage row of that class in the hour has one seat; mixed and unmatched hours are reported, never guessed.  An "OpenRouter Reconciliation" card on `/admin/llm-usage` compares OpenRouter requests and USD with our recorded calls and cost per class, lists the dated versions each class ran as on hover, has "Sync Now", and says plainly when no management key is set.  Separately, `extractLlmUsage` now records the real charge for a call OpenRouter routes through the owner's own provider key: when `usage.is_byok` is true, billed cost is `usage.cost` plus `usage.cost_details.upstream_inference_cost`.  Non-BYOK calls are unchanged.  Account erasure removes the user's OpenRouter rows by scope and the sync's progress row in `durable_state`.

**Migrations** (additive, idempotent, versioned only; none goes into the baseline `migrate()`).  They were 108 to 111 until main's ST-4693 migration 108 (`llm_usage_run_id`, which adds `llm_usage.run_id` and had already run in production) landed first, and then main's ST-4667 migration 109 (`audit_events_user_index`) landed too; they follow both as 110 to 113, and 110 adds each column only when it is missing:

- 110 `llm_usage_decision_join`: eight nullable `llm_usage` columns (`run_id`, `seat`, `reasoning_effort`, `attempt_index`, `selection_mode`, `provider_request_id`, `generation_time_ms`, `provider_checked_at`; `run_id` normally already exists from 108) and partial indexes on `run_id` and `provider_request_id`.
- 111 `model_decision_ledger`: the ledger table (48 columns) with indexes on `(user_id, decided_at)`, `(user_id, green_class, decided_at)` and `(user_id, red_class, decided_at)`.  It is erased with the user's account and is deliberately not purged when a broker account is disconnected.
- 112 `openrouter_activity_daily`: per-day, per-model OpenRouter usage, keyed by `scope` (`user:<userId>`), date, model permaslug and endpoint.
- 113 `openrouter_model_hourly`: per-hour, per-model OpenRouter timing and usage, keyed by scope, hour and model permaslug.

**API routes.**

- New `GET /api/admin/openrouter-records` (reconciliation plus last sync status; never contacts OpenRouter) and `POST` (sync; `{ force: false }` keeps the six-hour guard, `{ backfill: true }` restarts the history walk).  Admin only.
- `GET /api/llm-usage/model-stats`: `sinceDays` 0 / 30 / 90 now windows every figure.  The response keeps `stats` and adds `classes`, `manual`, `unattributed`, `latencySources` and `latencyAuditTruncated`; each per-model row adds `sourceSlugs` (raw requested and served ids with calls), `lateCalls` and `lateCostUsd`.  Per-model `totalCostUsd` now includes late-reply cost; `avgCostUsd` stays live-only.
- `GET /api/admin/llm-stats`: rows are now classes (`classId`, `label`, `provider`, `currentModels`, `retiredClass`, `unclassified`, and `sourceModels` / `servedModels` as `{ slug, calls }[]`); new `role` parameter and a `last30d` window.
- `PUT /api/policy` accepts `llmRotationMode` and `redTeamRotationMode` (`random` or `thin-history`; anything else is a 400).

**Ops scripts** (both dry run by default, neither has been run):

- `scripts/ops/backfill-model-decision-ledger.ts`: fills or rescans the ledger (`--db` required, `--apply`, `--user`, `--incremental`).
- `scripts/ops/reindex-decision-memory.ts`: rebuilds decision-case vectors in the new layout (`--apply`, `--since`, `--limit`, `--user`, `--delay-ms`), honours the embed budget and prints where to resume.

**Dropped on the merge with main.**  This branch pinned the clock in `test/economic-calendar-prompt-wiring.test.ts` (the keyless macro calendar synthesises real FOMC, CPI and Nonfarm Payrolls dates, so the test failed whenever one fell inside the 5-day horizon).  Main fixed the same flake in ST-4693 by pinning the ingest watermark instead, and the test passes on main's fix alone on 2026-11-30 (Dec 4 NFP inside the horizon), so the clock pin was removed and the file is main's.

**Merged with main's ST-4693 picker cost per run.**  The Strategy pickers' cost per run and results (`/api/llm-usage/model-picker-stats`) are keyed by the model's own id like the drawer (D7): the route now credits closed lots to the model ids their opening proposal recorded and regroups vetoes by the reviewer's own id, through `readOwnIdClosedLots` and `readReviewerVetoRecords` in `src/lib/model-stats-report.ts`, so a picker option never shows a predecessor's or alias's runs, trades or vetoes, and agrees with the drawer's All Time row.  Because this branch stamps `run_id` on every Green and Red row (main stamped only late replies), `getLlmUsageByStrategyRun` applies its finish rule to stamped rows too: a stamped row written after its run finished counts only when it is a late reply, so a manual Red Team retry (which carries the proposal's run id) stays out of every run's cost, as main documents.  `debateProposal` keeps one run id path (`RedTeamReviewOptions.runId`), and `recordLlmUsage` writes `run_id` once.

Files touched:

<!-- FILES:START -->
- `app/admin/llm-stats/llm-stats-client.tsx`
- `app/admin/llm-stats/page.tsx`
- `app/admin/llm-usage/openrouter-reconcile.tsx` (new)
- `app/admin/llm-usage/page.tsx`
- `app/api/admin/llm-stats/route.ts`
- `app/api/admin/openrouter-records/route.ts` (new)
- `app/api/llm-usage/model-picker-stats/route.ts`
- `app/api/llm-usage/model-stats/route.ts`
- `app/api/mobile/strategy-models/route.ts`
- `app/api/ops/llm-errors/route.ts` (new)
- `app/api/ops/llm-stats/route.ts` (new)
- `app/api/ops/model-stats/route.ts` (new)
- `app/api/ops/performance/route.ts`
- `app/api/ops/runs/route.ts` (new)
- `app/api/ops/snapshot/route.ts`
- `app/api/policy/route.ts`
- `app/api/socratic/decisions/[id]/route.ts`
- `app/api/strategy/run/route.ts`
- `app/api/strategy/tune/route.ts`
- `app/console/activity/strategy-runs-list.tsx`
- `app/console/components/approval-card.tsx`
- `app/console/components/chrome.tsx`
- `app/console/components/model-class-stats-view.tsx` (new)
- `app/console/components/model-notes.tsx` (new)
- `app/console/components/model-stats-drawer.tsx`
- `app/console/decisions/[id]/page.tsx`
- `app/console/lib/api.ts`
- `app/console/lib/dropped-model-entries.ts` (new)
- `app/console/lib/evidence-rows.ts`
- `app/console/lib/model-credentials.ts` (new)
- `app/console/lib/model-notes.ts` (new)
- `app/console/lib/models.ts`
- `app/console/lib/red-team.ts`
- `app/console/lib/thesis.ts`
- `app/console/page.tsx`
- `app/console/strategy/page.tsx`
- `app/console/strategy/reasoning-control.ts`
- `app/console/strategy/rotation-models.tsx`
- `app/console/strategy/seat-mode.ts` (new)
- `app/ui/llm-model-catalog.ts`
- `src/lib/account-deletion.ts`
- `src/lib/auto-tune-scheduler.ts`
- `src/lib/db-socratic.ts`
- `src/lib/db.ts`
- `src/lib/decision-memory-facts.ts` (new)
- `src/lib/decision-memory-hydration.ts` (new)
- `src/lib/experience-memory.ts`
- `src/lib/finalized-sizing-review.ts`
- `src/lib/framework-review.ts`
- `src/lib/llm-errors.ts`
- `src/lib/llm-late-usage.ts`
- `src/lib/llm-model-catalog.ts`
- `src/lib/llm-provider-cooldown.ts`
- `src/lib/llm-reasoning.ts`
- `src/lib/llm-request.ts`
- `src/lib/llm-required.ts`
- `src/lib/llm-stats.ts`
- `src/lib/llm-usage.ts`
- `src/lib/mobile-strategy-model-contract.ts`
- `src/lib/model-class-stats.ts` (new)
- `src/lib/model-classes.ts` (new)
- `src/lib/model-decision-ledger.ts` (new)
- `src/lib/model-identity.ts`
- `src/lib/model-note-lines.ts` (new)
- `src/lib/model-own-id.ts` (new)
- `src/lib/model-reasoning-recommendations.ts`
- `src/lib/model-rotation-failure-streak.ts` (new)
- `src/lib/model-rotation-pin.ts`
- `src/lib/model-rotation-selection.ts`
- `src/lib/model-rotation.ts`
- `src/lib/model-set-labels.ts` (new)
- `src/lib/model-stats-report.ts` (new)
- `src/lib/model-stats.ts`
- `src/lib/openrouter-records.ts` (new)
- `src/lib/ops-auth.ts`
- `src/lib/ops-runs.ts` (new)
- `src/lib/ops-snapshot.ts`
- `src/lib/outcome-engine.ts`
- `src/lib/policy-update-schema.ts`
- `src/lib/post-mortem.ts`
- `src/lib/rag/multi-query.ts`
- `src/lib/red-team-routing.ts`
- `src/lib/red-team.ts`
- `src/lib/red-veto-decision.ts`
- `src/lib/retry-red-team.ts`
- `src/lib/run-summary-notes.ts` (new)
- `src/lib/socratic-memory.ts`
- `src/lib/strategy-model-settings.ts`
- `src/lib/strategy-prompts.ts`
- `src/lib/strategy-run-failure.ts`
- `src/lib/strategy-tuning.ts`
- `src/lib/strategy.ts`
- `src/lib/types.ts`
- `src/lib/usage-budget.ts`
- `scripts/fetch-prod-ops-performance.sh`
- `scripts/fetch-prod-ops-runs.sh` (new)
- `scripts/fetch-prod-ops-snapshot.sh`
- `scripts/ops/backfill-model-decision-ledger.ts` (new)
- `scripts/ops/backfill-veto-decision-cases.ts` (new)
- `scripts/ops/reindex-decision-memory.ts` (new)
- `test/account-deletion-coverage.test.ts`
- `test/account-deletion.test.ts`
- `test/approval-card-fallback-receipt.test.ts`
- `test/backfill-veto-decision-cases.test.ts` (new)
- `test/console-evidence-rows.test.ts`
- `test/console-model-notes.test.tsx` (new)
- `test/console-red-hold-receipt-screens.test.ts` (new)
- `test/decision-memory-outcome.test.ts` (new)
- `test/decision-memory-store-hash.test.ts` (new)
- `test/experience-memory.test.ts`
- `test/fetch-prod-ops-scripts.test.ts` (new)
- `test/llm-billed-cost.test.ts`
- `test/llm-errors-w7.test.ts` (new)
- `test/llm-late-usage-decision-join.test.ts` (new)
- `test/llm-late-usage-w6.test.ts` (new)
- `test/llm-model-catalog.test.ts`
- `test/llm-provider-cooldown-detail.test.ts` (new)
- `test/llm-request-outcome-w5.test.ts` (new)
- `test/llm-stats-alias-aggregator.test.ts`
- `test/llm-stats-client-stale-response.test.ts` (new)
- `test/llm-usage-decision-join.test.ts` (new)
- `test/middleware-auth.test.ts`
- `test/model-class-stats.test.ts` (new)
- `test/model-classes.test.ts` (new)
- `test/model-decision-ledger.test.ts` (new)
- `test/model-identity.test.ts`
- `test/model-own-id.test.ts` (new)
- `test/model-picker-stats-cache.test.ts` (new)
- `test/model-rotation-pin.test.ts`
- `test/model-rotation.test.ts`
- `test/model-set-labels.test.ts` (new)
- `test/model-set-member-helpers.test.ts` (new)
- `test/model-set-nonrun-consumers.test.ts` (new)
- `test/model-set-run-refusal-copy.test.ts` (new)
- `test/model-set-selection.test.ts` (new)
- `test/model-stats-drawer.test.ts`
- `test/model-stats.test.ts`
- `test/od9-seams.test.ts`
- `test/openrouter-reconcile-card.test.tsx` (new)
- `test/openrouter-records.test.ts` (new)
- `test/openrouter-slug-cooldown-audit.test.ts` (new)
- `test/ops-llm-errors.test.ts` (new)
- `test/ops-model-stats-routes.test.ts` (new)
- `test/ops-npm-aliases.test.ts` (new)
- `test/ops-part-w-kind-registration.test.ts` (new)
- `test/ops-read-auth.test.ts` (new)
- `test/ops-run-inspection-runbook.test.ts` (new)
- `test/ops-runs-projection.test.ts` (new)
- `test/ops-runs-yield.test.ts` (new)
- `test/ops-runs.test.ts` (new)
- `test/ops-snapshot-llm-kinds.test.ts` (new)
- `test/ops-snapshot-route-filters.test.ts` (new)
- `test/outcome-engine-lesson-model-set.test.ts` (new)
- `test/outcome-engine-openrouter-refresh.test.ts` (new)
- `test/persistence-hardening.test.ts`
- `test/policy-ios-contract-fixture.test.ts`
- `test/policy-rotation-models.test.ts`
- `test/rag-hyde-audits.test.ts` (new)
- `test/red-team-analog-persistence.test.ts` (new)
- `test/red-team-empty-failover.test.ts`
- `test/red-team-error-capture.test.ts` (new)
- `test/red-team-no-independent-reviewer.test.ts` (new)
- `test/red-team-openrouter-access-error-failover.test.ts`
- `test/red-team-retry-late-attribution.test.ts` (new)
- `test/red-team-retry-late-stats-context.test.ts` (new)
- `test/red-team-self-review.test.ts` (new)
- `test/red-team-set-failover.test.ts` (new)
- `test/red-team.test.ts`
- `test/retry-red-team.test.ts`
- `test/rotation-models-set-mode-copy.test.ts` (new)
- `test/rotation-models-stale-ticks.test.tsx`
- `test/socratic-db.test.ts`
- `test/socratic-memory.test.ts`
- `test/st-4692-auto-tune-failure-scope.test.ts` (new)
- `test/st-4692-error-capture-invariance.test.ts` (new)
- `test/st-4692-exit-outcome-selection.test.ts` (new)
- `test/st-4692-lesson-prompt-scrub.test.ts` (new)
- `test/st-4692-named-fallback-run.test.ts` (new)
- `test/st-4692-named-fallback-start.test.ts` (new)
- `test/st-4692-red-review-final-size-capture.test.ts` (new)
- `test/st-4692-repair-red-review.test.ts` (new)
- `test/st-4692-repair-run-notes.test.ts` (new)
- `test/st-4692-repair-runtime.test.ts` (new)
- `test/st-4692-rereview-read-side.test.ts` (new)
- `test/st-4692-run-id-threading.test.ts` (new)
- `test/st-4692-run-receipt-ops-agreement.test.ts` (new)
- `test/st-4692-side-call-failures.test.ts` (new)
- `test/strategy-episodic-injection.test.ts`
- `test/strategy-error-capture.test.ts` (new)
- `test/strategy-llm-failover.test.ts`
- `test/strategy-model-set-failover.test.ts` (new)
- `test/strategy-production-shape.test.ts` (new)
- `test/strategy-prompt-safety.test.ts`
- `test/strategy-run-precheck-model-set.test.ts` (new)
- `test/strategy-seat-mode.test.ts` (new)
- `test/strategy-team-models-page-render.test.tsx` (new)
- `test/strategy-team-models-put.test.ts` (new)
- `test/usage-budget-same-line.test.ts` (new)
- `docs/manager-model-options.md`
- `docs/phase-7-strategy.md`
- `docs/reports/2026-11-29-llm-model-records-audit.md` (new)
- `docs/rollouts/2026-11-29-st-4692-model-classes-sets-ledger.md` (new)
- `docs/runbooks/ops-run-inspection.md` (new)
- `docs/trading-framework.md`
- `.cursor/rules/ops-diagnostics.mdc`
- `AGENTS.md`
- `PLAN.md`
- `STATUS.md`
- `middleware.ts`
- `package.json`
<!-- FILES:END -->

## 3. Decisions & Trade-offs

**Classes and the catalog**

- **Classes never mix, and a model's own row shows only its own numbers.**  Terra, Sol, Luna and Astra are four classes; Flash, Flash Lite and Pro are three.  The class rows are an added layer that sums the members and shows the breakdown; the per-model rows stay own-only, with a predecessor's figures only as a labelled estimate (earlier owner rulings).
- **Stable class ids.**  A class id names the family, not the current codename, so a future rename adds a member instead of splitting history.  The class of a ledger row is recomputed from its model at read time, so a later registry change re-maps history too.
- **Carbon offered, Argon retired.**  The owner named Carbon; its facts (wire slug, $2 / $10 price) come from OpenRouter's public model list as recorded in the build spec and were not re-checked by a live call during the build.  Argon stays as a retired row so its history resolves, and Neon's predecessors gain Argon.  Carbon joins the default rotation pool automatically, which is new possible spend on the owner's capped key.  Carbon and Neon are one class but two models, so Carbon may review a Neon proposal; the standing rule only requires a different model.
- **Closest matched prior class for ids with no catalog row.**  `gpt-4o` sits in GPT Terra, and `gpt-5.4`, the mini and nano ids and `gpt-4o-mini` sit in GPT Luna; `deepseek-r1` and `deepseek-reasoner` sit in DeepSeek Pro.  These are judgement calls in one table (`HISTORICAL_CLASS_MEMBERS`) and are one-line moves if the owner disagrees.

**Model sets**

- **Thin-history weights replace the 30-day pick-audit basis.**  Weights 4 / 2 / 1 now come from all-time `llm_usage` rows per model per seat, across accounts, instead of 30 days of pick audits.  Pick audits stopped on Oct 15 when the seats were fixed, so the old basis would have treated every model as equally fresh; the old comment about 90-day audit retention was also stale (audits are kept forever).  History is counted per model, not per class, so a new model in an old class starts as thin history.  Calls made under a rotation pin now count as ordinary history.
- **Named fallbacks come after the set (owner ruling 7, Dec 2, 2026).**  On Nov 29 the owner asked that a set have no named fallbacks; on Dec 2 he replaced that: "can still have named fallbacks optionally though should fallback to other options within the list before the fallback options that are optionally listed."  A failed call tries the other chosen models first, in the draw order of the method, then the named fallbacks in the owner's order (`namedFallbacksAfterSet`).  A named entry that is itself a chosen model is not tried twice.  Green's named tail keeps the D1 order (an entry on Red's only line goes last); Red skips a named reviewer on the proposer's line, with an audit and a note on the verdict.  A one-model team saves as a single model, so its named fallbacks follow it.  When no chosen model can run at all (no key, no route), the chain starts at the named fallbacks (applied on Dec 2, see "Owner Rulings Of Dec 2").
- **No whole-pool fallback for a set (lead decision D2).**  A team whose chosen models include no eligible member at pick time (no key, unavailable) never draws from the whole pool: it starts at its named fallbacks (owner ruling 7), and only when none of those can run does it end with no model; members cooling down after a 403/404 are skipped unless every member is cooling (fail open inside the set).  This settles the owner decision the first draft of this note listed.
- **Custom ids in sets.**  A typed id with no catalog row is a candidate when its endpoint and key resolve; it has no catalog class (it shows as its own unclassified class) and runs at the policy's reasoning effort.  When it is reached by in-set failover it runs at the run's effort, which may be the first pick's recommended effort.  Retired catalog ids in a saved set are never served and show under "No Longer Offered".
- **Red rules.**  Red never draws the model Green drew in the same run when the set has another choice; a fallback reviewer is never the proposer; an exhausted Red chain is unavailable and the opening is held for a human; Code CLI primaries keep their no-failover rule; budget downgrade rules are unchanged.  Outside a run (manual retry, approval-time re-review) Red never reviews as the proposer even when the Red set holds only that model: it fails closed to a human.  Inside a run the same rule holds (lead decision D1, which replaced the ST-4589 edge): if the Red set holds only the model Green drew, the opening is held for a human, unless the owner put both teams on that one model (the owner's explicit same-model pairing).
- **Lesson pass and other non-run consumers.**  Under a Model Set the lesson runs on the decision's own proposer only when that model is still offered or in the owner's set, otherwise on the first servable set member, because a retired model would fail the call and one failed call ends the lesson batch for that pass.  Strategy tuning still prefers a concrete seat model; a set member is used only where the review used to fall back to local rules.
- **The Rotate Eligible Models dropdown entry is gone.**  The team's Green Model(s) / Red Model(s) field carries that choice now: "Every Offered Model" is an explicit, confirmed action inside its checklist.

**Merge with main (JET's #5525 custom model pool modes, ST-4700 run receipts, ST-4701 picker spend)**

JET's #5525 (live) uses the same policy fields and values (`llmRotationMode` / `redTeamRotationMode`, `random` / `thin-history`), so one definition of each is kept.  JET's rollout note (`docs/rollouts/2026-12-01-custom-model-pool-modes.md`) is left as history; these parts of it were replaced:

- 30 days of served counts on one account became all-time history of the owner's own successful calls, per team, by each model's own id (owner, Dec 2: "want all of ST's history").
- A pool with no method saved no longer keeps "Existing rotation (recent picks)": it runs as Favor less-used models, and that option is no longer offered on screen (owner, Dec 2: "favor less use models but that should be an option in settings of course").  Such accounts now show "Favor less-used models" pressed, and nothing is written until the owner picks a method (owner ruling 5, Dec 2).
- Named fallbacks under a pool: on main a pool seat with a named list went from its pick straight to that list (no other pool model was tried), and only a seat with no named list retried inside the pool.  Ruling 7 sets one order for both: the pool's other models first, then the named list; the branch's earlier "named list not used" is gone too.
- No backup pool beyond the chosen models (JET's "no broad implicit backup" and lead decision D2 agree).
- Both teams' stored sets holding only one same model: JET held Red; here Red reviews with that model, the owner's explicit same-model pairing (lead decision D1; the owner revision of 2026-07-07 in `docs/single-adversary-consolidation.md`).  The lead accepted this change of live behaviour on Dec 2.
- A hand-typed id an OpenRouter key can route: JET left the seat with no model; here it is served as typed (lead decision D3).  The lead accepted this change of live behaviour on Dec 2.
- A live controlled-experiment pin that forces Green onto Red's only line while Red draws from its own set: the pin serves and Red is held, as in JET's feasible-pair test.  Any other pin (Red-only, weights-only, expired or refused, or a Green pin on another line) keeps Green off Red's only line, as with no pin.
- "Random (equal odds)" is shown as "Equal odds".

ST-4700's run receipts and ST-4701's picker average are kept and follow this branch's rules: a usage row with status `error` is a failed attempt, not a call, and the picker no longer counts it as a run that model served (its cost stays in the model's failed-attempt figures); a call with no cost on record ($0 with tokens) is never summed as $0.  The run inspector (`/api/ops/runs`) now applies the receipts' finish rule: a row stamped with the run but written after the run finished that is not a late reply (a manual Red retry made later) is not the run's spend and shows apart as `afterRunCalls` / `afterRunCostUsd`; `uncostedCalls` counts the calls whose cost is not on record.  `test/st-4692-run-receipt-ops-agreement.test.ts` checks that both views describe one run the same way.

**The ledger**

- **Incremental rule.**  The spec's rule re-read every non-final row from the last 60 days on every pass (56 to 64 ms per pass on a synthetic 1,400-proposal database).  The sync instead selects rows by change signals: no ledger row yet, status moved, proposal still in flight, a graded decision case or a counterfactual row appeared, proposer unknown and under a day old (3.5 to 4 ms per pass).  The cost: a change to a settled proposal's JSON that does not move its status is picked up only by a full rescan (`full: true` or the backfill script).  Open outcomes are watched at any age, so a position held past 60 days still gets its result.
- **Attribution recovery.**  A missing proposer or reviewer is recovered only when the user's usage rows in the window from 5 s before the run started to 120 s after it finished name exactly one canonical model, for the same connected account, after the run window has closed.  Two or more candidates are never guessed, a recorded value is never overwritten, rule-written proposals (Risk-Exit, Sell-to-Fund, Synthetic Stop) are never inferred, and no reviewer is inferred for a proposal that carries no verdict.
- **Manual trades bucket.**  Proposals whose run id starts with `mobile:` or `chat:` were staged by the owner.  They are `manual`, have no Green model, and appear in a separate Manual Trades block, never as a model or class.  A Red review of a manual trade still counts for the reviewing Red class.
- **Last Red review only.**  A proposal can be reviewed more than once (in-run final-size review, approval-time re-review, manual retry) and keeps only its last reviewer and receipt.  The ledger stores that last review and does not invent earlier ones.
- **Outcome fields.**  `outcomeBasis` stays empty until something is graded or measured (an order still working is not a counterfactual).  Counterfactual fields are filled only for untraded openings (buy or short), side-signed so a positive value means the idea would have made money; a vetoed exit is never joined.  When a secondary source row disappears the values already on the ledger are kept.
- **The ledger survives a connected-account purge.**  Disconnecting a broker account deletes that account's proposals, fills, runs and audits; the ledger row stays and reads never join through those tables.  It is erased only with the user's account.
- **Audit payloads are never updated.**  Audit rows are hash-chained per user, so derived data goes into the new columns and tables only.

**Statistics**

- **Latency source cutover.**  From now on every successful Green and Red call writes `llm_usage.latency_ms`, and the audit is still written.  Per role, successes come from the usage rows from the first such row onward, and from the audit before it; failures always come from the audit, so no call is counted twice.  Our pre-October audit durations were time to first byte for many models, so our figure is labelled "Response Time (Ours)" and OpenRouter's full generation time is a separate "Generation Time (OpenRouter)" figure that never replaces ours.  OpenRouter's class figure is a request-weighted median of hourly percentiles, not a pooled percentile.
- **Scenario de-duplication in class hindsight scores.**  Repeat proposals or vetoes of one symbol and side within 7 days count once per deciding class, so one setup re-proposed every run does not dominate a class's score.  Raw counts and the number of repeats left out are still reported.  Class veto figures therefore will not match the per-model veto value exactly (that one de-duplicates user-wide from the audit).

**Decision memory**

- **Read-time hydration instead of re-embedding history.**  The richer card is laid over each retrieved chunk from SQLite, so every historical vector benefits at once with no embedding spend and no vector writes.  The new text layout and metadata are written going forward; the reindex script is there for when the owner wants the stored vectors themselves rebuilt.  An outcome measured after the retrieval's as-of stamp is not hydrated.
- **Fit-to-limit decision-case text.**  The document is built to fit the store limit with the outcome intact: free-text fields are capped in value order, grow when there is spare room, and the lowest-value tail fields shrink first.  The store limit and its date prefix are mirrored from `src/lib/vector-db.ts` (not exported there) and a test pins the mirror against that file's source.
- **Cards are larger.**  A typical card grows from about 650 to about 950 characters and the analog block cap (`ANALOG_BLOCK_MAX_CHARS`) is 9,600 characters, so the richer cards still fit.

**OpenRouter**

- **Only the user's own OpenRouter key is synced.**  The operator-funded failover key carries every tenant's traffic, so copying it under one user's scope would attribute other users' calls to that user.  For the owner the key is user-sourced, so nothing is lost.
- **Reconciliation includes embedding and rerank rows** from `rag_usage`, shown separately, because those bill through OpenRouter but are metered there; without them every embedding model would read as a pure gap.
- **BYOK cost applies to new rows only.**  Historical BYOK rows stay at or near $0; the reconciliation card shows the historical gap.  Totals that mix old and new rows will step up from the deploy date.

**Scope limits**

- **No CODEOWNERS-gated money-path file was touched.**  `src/lib/strategy-execution.ts` was deliberately left alone, so the approval-time final-size re-review still records no run id on its Red usage row, latency audit and failover audits.  The prior reviewer for that re-review is kept in memory in `src/lib/finalized-sizing-review.ts` so the sentinel guard can prefer it without a change to the gated file.
- **No iOS change in this branch** (JET's phone settings, ST-4704 and #5534, came in through the merge from main).  iOS decodes the seat models and the proposal's model fields as strings and ignores the new keys; the new receipt fields, the optional `droppedEntries` field and class statistics are web only for now.

### Owner Rulings Of Dec 2

On Dec 2, 2026 the owner gave seven rulings in the ST-4692 chat; they are quoted in the scratch copy `/mnt/fleet-extra/apps/scratch/claude/st-4692/OWNER-RULINGS-2026-12-02.md`.  Their effect, in the owner's plain words and in the code:

**One field per team (ruling 4).**  The Strategy page shows "Green Model(s)" and "Red Model(s)"; the Single Model | Model Set switch is gone and the number of chosen models decides how a team is saved.  It is built on the existing reducer and storage in `app/console/strategy/seat-mode.ts`.

- One model or none: the one-model select, with picker stats and Custom Model ID.  It saves as a single model (`llmModel` is the plain id), so its named fallbacks follow it.
- "Add Another Model" (or "Choose Several Models" for a team with no model) opens the checklist with the current model ticked.  Nothing is saved until a second model is ticked; on a team with no model the first tick is saved at once and the checklist stays open.  Two or more ticked saves `{ llmModel: "__rotate__", llmRotationModels: [...] }`.  Unticking back to one saves the plain id and clears the list.  Zero models is refused with a sentence.  A hand-typed id shows without `custom:`, is stored with it in a list and is saved as the plain id when it becomes the single model.
- "Every Offered Model" stays an explicit, confirmed action in the checklist, while Select All saves at once with no confirmation, as on main (every tick it makes shows in the list and can be unticked).
- A one-model list saved under the draw marker before today shows as one model.  A single model with an older list saved shows "A list of N models saved earlier is not used", with "Use This List" (two or more models) or "Clear This List".
- Stored entries the newer rules refuse (`__rotate__`, ids with a space) no longer block an edit.  They go to the server, which drops and reports them; the checklist labels them "not a model ID, never used; the next save leaves it out" and the draw marker reads "An old setting".
- Both named fallback fields are always shown and editable.  With two or more models the pick method appears, and the help carries one sentence of order: the team's other chosen models are tried first, then its fallback models in the order listed, and nothing else is used.  Red's fallback hint adds that a fallback on the Green proposal's model line is skipped (unless one model is on both teams) and that the trade's card says so.  Past 13 chosen models the checklist adds that a run tries at most 12 other chosen models (see Failover below).

**Method shown, never hidden (ruling 5).**  The method on screen is the saved one, else "Favor less-used models" (`effectiveModelSetMethod`, which reuses the run-time resolver so screen and run cannot disagree).  Nothing is written until the owner picks a method.  Stored values stay `random` and `thin-history`; a stored legacy method value runs as `thin-history`, comes back unchanged on the phone and web receipts, and an unrelated save never resends or rejects it.

**Plain words (ruling 3).**  The labels live in the new client-safe `src/lib/model-set-labels.ts`: "Green Model(s)", "Red Model(s)", "Equal odds", "Favor less-used models", and the field names for the two named lists.  No "seat", "mode", "rotation", "thin history", "sentinel", "Model Set" or "Single Model" appears in visible text, aria-labels, titles, toasts or server messages on these screens (the two empty-pool messages in `src/lib/llm-required.ts` and the per-entry 400 messages were reworded; the stored values and storage fields are unchanged).  Toast titles are now "Green Model(s) Not Saved", "Green Model(s) Pick Method Not Saved" and the Red equivalents.  The reasoning summary shows "Several Models" instead of "Rotating Models".  The help for "Favor less-used models" says it counts this team's answered calls over all time (ruling 2), and the note on failing models says they get lower odds until they answer again and that the count starts over when the app restarts.

**Failover order and the start at the named fallbacks (ruling 7).**  Chosen models first, then the named list in the owner's order, nothing else.

- A failed call tries the other chosen models first, in the draw order of the method.  A run tries at most 12 other chosen models (`IN_SET_FAILOVER_LIMIT`): a failed call can wait 60 seconds, Red runs a chain for each proposal, and the stale-run sweep in the owner-gated `db-execution.ts` closes a run after 30 minutes.  Every chosen model past the limit is recorded on the receipt (`unservableMembers`, reason "not tried: a run tries at most 12 other chosen models") and the checklist says so; for a list of 14 or more, "every chosen model is tried" is therefore not literally true; the lead kept the limit (it predates this PR), and the PR body says so.
- If no chosen model can start (no key, no route), the chain starts at the named fallbacks.  Green: the first named fallback that can run, in the listed order, skipping blank and old entries, entries that are chosen models and entries with no key or route; it prefers one that is not on the line Red reviews with (D1); the rest of the named list follows; the start runs at the stored effort.  Red: every held case starts at Red's named fallbacks first (`only_proposer`, `others_unservable`, `no_servable_member`, a live Green pin forcing Red's only line), in a run and outside one; a named entry on the proposer's line is skipped with the reason "same model line as the proposer", unless the owner explicitly put one model on both teams.
- If nothing can start, Green fails closed with a sentence naming the chosen models and the named fallbacks, each with its reason, and Red's opening is held for a human.  The Run Once precheck in `app/api/strategy/run/route.ts` answers 412 only when neither a chosen model nor a named fallback can start (the empty-pool gate applies only to a team with no chosen list).
- Named fallbacks are judged by key and route only (the same `resolveLlmEndpoint` probe the call-time chain uses), so a retired id typed by hand still runs as typed (D3).  On screen the "can run" notes use keys from `/api/chat/providers` (`app/console/lib/model-credentials.ts`), never the offered catalog; a model is marked "No key" only when neither the OpenRouter key nor its own provider's key resolves, and anything undecidable is never marked.
- Unchanged decisions: D1 (Red never reviews the actual proposer's model line unless the owner put one model on both teams), D3, D4, D5, D16 (a budget downgrade never makes Red review the proposer) and no broad implicit backup.
- Not extended to a team on "every offered model" with a named list, or to a single Red model with no key: those still hold or stop, but the hold, the run failure and the 412 now name the untried named fallbacks and the receipt records each ("not tried: ...").  ST-4716 extends ruling 7 to them.

**`servedFrom` (ruling 7).**  "chosen" or "named-fallback" is stamped for any team drawing from models, never for a single model and never when nothing served.  Green: on the proposal's receipt and on the completed Green step's `llm_step` audit.  Red: on the review receipt, only when a reviewer served.  It reflects the attempt that actually served and a budget-downgraded start reads as the kind it replaced.  The decision ledger keeps it, the per-run ops view shows it in the run detail and the run list, and the approval card says "served by another chosen model X" or "served by fallback model X".

**Every skip is recorded and shown (ruling 1).**  New optional receipt fields on `SeatModelSelection` (each present only when non-empty, so an unaffected receipt is unchanged; at most 20 notes per list, a model id cut to 64 characters and a reason to 80, any cut sets `setTruncated`):

- `unservableMembers`: chosen models that could not run or were left out, each with a reason ("no API key", "not offered for this API key", "not available on this route", "could not be resolved", "cooling down after an access error", "no longer offered", "same model line as the proposer", "same model line the Red Team reviews with", and the 12-model limit above).
- `coolingMembers` and `coolingFailOpen`: members paused after an OpenRouter 403 or 404, and the case where every member was paused so the draw used them anyway.
- `historyUnavailable`: "Favor less-used models" read no history and drew with equal odds.
- `skippedFallbacks`: named entries passed over at call time ("blank entry, not a model", "an old setting, not a model", "one of the chosen models", "same model line as the proposer", "no API key", "not available on this route", "could not be resolved", "provider paused after a rate or quota error", "not used after a Code CLI model", "listed more than once", moved behind later entries, and the D16 exception "budget downgrade not used: same model line as the proposer").  Recorded even when the call served; duplicates merge.
- `setTruncated`: the stamp left out or cut something.
- The `red_team_self_review_skipped` audit is now written whenever any reviewer was skipped, with a new `reviewMovedPastPrimary` field.  The `model_rotation_pick` audit gains `startedAtNamedFallback`, `servedFrom`, `skippedFallbacks`, `coolingFailOpen`, `historyUnavailable` and `setTruncated`; `seat_unavailable` rows add `skippedFallbacks`; the Green `llm_step` audit records `skippedFallbacks` and `unservableMembers`, including blank and old named entries.
- Budget: `StrategyResult` has `modelNotes` and `downgradeWithheld`.  The "Usage budget: ..." sentences, and "Green Team: ..." lines for a run whose Green call kept no proposal, are appended to the run `summary` after the sentence gap, so the Activity list and the Run Once poll show them; the `strategy_run` audit and the stored run result carry the structured fields.  There is no typed note field on the run row (owner-gated `db-execution.ts`).  `src/lib/run-summary-notes.ts` splits the notes off before any failure text is classified.
- Shown: a "Model Notes" list on the approval card (and a chip on the collapsed card), on the decision page (the decision trace route now sends `modelSelection` and `linkedProposalFound`), as one "Model Notes" row on the Home evidence rows, and as a "Model Notes:" line on the Strategy run list.  The note text comes from `src/lib/model-note-lines.ts` and `app/console/lib/model-notes.ts`.
- Known gaps: members a rotation pin weights to 0 appear only in the pin audit (no setting to attach them to); a repeat inside a named list is reported on each run receipt ("listed more than once") but not at save; entries passed over before a named start are judged again at call time, so an audit may hold two rows for one skip (receipts merge them).

**Dropped entries on save, and the shared web and iOS contract (rulings 1 and 6).**  A model-list save no longer leaves entries out silently.

- `normalizeStrategyModelPools` returns `{ error?, dropped, droppedTotal, droppedFields }`.  It reports a stored legacy entry dropped on resend (reason code `legacy_entry`) and a repeat of an earlier entry by catalog alias or letter case, `custom:` entries included (reason code `duplicate`).
- Both `PUT /api/policy` and `PUT /api/mobile/strategy-models` write one `policy_model_entries_dropped` audit per successful save that left something out (payload `{ fields, dropped, total }`) and return the list.  The field is `droppedEntries`: top-level, optional, present only when something was dropped, outside `settings` and outside the revision hash, on PUT only (GET is unchanged).  The iOS receipt keeps `accountId`, `revision` and `settings`.  Each item is `{ field, entry, reason }`: `field` is one of the four list fields; `entry` is the model reference only, model-id characters (any other character becomes `_`), the id after a kept `custom:` marker at most 64 characters, a longer legacy entry cut to 61 characters plus "..."; at most 40 items, and `droppedEntriesTotal` is added only when more than 40 were dropped (not part of the agreement with JET, so he must acknowledge it).
- The web save shows a "Left Out When Saving" notice next to its field with a Dismiss button, and then shows the list the server saved.  The sentences come from `droppedModelEntrySentence` in `model-set-labels.ts`.
- One fixture test pins the shared contract through the real helper and both real routes: `test/policy-ios-contract-fixture.test.ts` items a) to g) (labels and values, default method, hand-typed ids, receipt shapes with and without `droppedEntries`, the 40-item bound, the 71-character `custom:` entry, and a stored legacy method).  The fixture file under `ios/**` was not touched (that tree was out of scope here), so the receipt shapes are pinned in the test and the fixture file's location needs agreeing with JET.
- Wording conflict for JET: item 4 of the agreement measures the 64 characters after `custom:`, item 7 says at most 64 characters with the prefix kept; the code follows item 4.

**Changed test expectations, with the reason for each.**  All were changed on the owner's words of Dec 2 ("never silently ignore anything", "how about Green Model(s) or Red Model(s) instead of model set?", the plain-labels and one-field rulings, and ruling 7) or on the review repairs that follow from them.  No expectation was loosened to make a test pass.

- `test/model-rotation.test.ts`: the unservable-set message says "No model in the Green Model(s) list can run" (was "Green Team model set"; ruling 3 and 4 wording).  The 404 chain test now also expects `redInSetLeftOut: [{ model: "gemini-4-hydrogen", reason: "cooling down after an access error" }]` (was `[]` only; a paused chosen model is now recorded).
- `test/strategy-run-precheck-model-set.test.ts`: the 412 text says "Green Model(s) list" (same wording rule).
- `test/llm-usage-decision-join.test.ts`: the seat-unavailable message cap is 9,000 (a 12,000 character message is cut to 9,000; was 9,000 cut to 5,000) and the real longest message, 40 chosen models plus 40 named fallbacks that could not start, is kept whole in the new wording.  Reason: a held team's sentence now also names every named fallback that could not start (ruling 7).
- `test/red-team-set-failover.test.ts`: two tests.  The "does not prefer a prior reviewer that is the proposer" test expects "Red Model(s)" and not "model set" (wording).  "A stored set with no servable member is unavailable: no whole-pool draw and no named fallback" became "starts at the named fallback": the reviewer is now available, the named fallback D reviews, `servedFrom: "named-fallback"` and `unservableMembers: [{ model: "gpt-5.6-sol", reason: "no longer offered" }]`; a new sibling test pins the held case (the only named entry is on the proposer's line).  Reason: ruling 7 (the chain starts at the named fallbacks).
- `test/red-team-self-review.test.ts`: "a Red fallback list that names Green's model changes nothing when nothing fails" now also expects one `red_team_self_review_skipped` audit (`primarySkipped: false`, `reviewMovedPastPrimary: false`, `skipped: [A]`) and `selection.skippedFallbacks` of `[{ model: A, reason: "same model line as the proposer" }]`, still one reviewer call (was no audit; console warning only).  Reason: ruling 1.
- `test/strategy-seat-mode.test.ts`: the switch tests were rewritten for one field per team.  Adding another model saves nothing until a second is ticked; the first tick on a team with no model saves a single model and keeps the checklist open (was the draw marker plus a one-model list, and a `use-stored-set` action, now removed); unticking from two models to one saves the plain id and clears the list (was `earlierSingle` and `singlePending`, removed); the refusal messages use "Green Model(s)" and the id without `custom:`; two stale ticks can still be cleaned up to two, but one stale tick alone is refused ("is no longer offered, so it cannot be the only model"); the single-model no-key note adds that fallbacks are not tried; a single Red model on Green's line gives "explicit-pair"; the reasoning note says "this team's".  Reasons: rulings 3, 4, 1 and 7.
- `test/rotation-models-stale-ticks.test.tsx`: plain-word copy (the team label as heading, "2 added by hand", "Every Offered Model", "Yes, Use Every Offered Model", "That model ID is already chosen.", "At most 40 models can be chosen.", props `teamLabel`, `method`, `onMethodChange`), the ruling 7 order sentences, and the marker label "An old setting (not a model ID, never used; the next save leaves it out)".  Reasons: rulings 3, 4 and 7.
- `test/rotation-models-set-mode-copy.test.ts`: rewritten to pin the single field per team, both named fallback fields always editable with their notes (blank, old setting, space, repeat), the method shown only for draws with `effectiveModelSetMethod`, key-based notes, the left-out-entries notices with Dismiss labels, the toast titles, and no "Model Set", "Single Model" or "seat" wording.  Reasons: rulings 3, 4 and 7.
- `test/approval-card-fallback-receipt.test.ts`: the prefix "Model Set" became "Drawn from the Green Model(s)" ("Drawn from the Green Model(s); gpt-5.6-terra failed (HTTP 400); served by fallback gemini-flash-latest").  Reason: ruling 4 wording.
- `test/model-set-run-refusal-copy.test.ts`: titles are "No Green Model Has a Key" and "Green Model(s) Couldn't Be Checked" (were "Model Set Has No Model With a Key" and "Model Set Couldn't Check Models"); a new title "No Green Model Can Run" for the ruling 7 precheck; the empty-pool messages contain "Green Model(s)" and not "Model Set", "Single Model", seat or mode.  Reasons: rulings 3 and 4.
- `test/model-set-member-helpers.test.ts`: the per-entry 400 messages name the field in plain words (for example `Green Model(s): "foo bar" is not a model ID (...)`, `Green Model(s) cannot hold the old "every offered model" setting; list model IDs only.`), not the storage field name or "rotation" (ruling 3: the save toast shows them).
- `test/policy-rotation-models.test.ts`: 400 texts contain the label ("Green Team Fallback Models"), not the field name and not "rotat"; the legacy-entry resend test also expects `droppedEntries` with reason `legacy_entry` and entry `foo_bar`.  Reason: rulings 1 and 3.
- `test/policy-ios-contract-fixture.test.ts`: the receipt tests expect `droppedEntries` absent on a clean save (keys `accountId`, `revision`, `settings`), codes instead of sentences, 40 real items plus `droppedEntriesTotal` 49, model-id characters only, a 71-character `custom:` entry, and the new item g) for a stored legacy method.  Reason: contract items 6 to 9 agreed with JET.
- `test/strategy-team-models-put.test.ts` (new in this round): expects no `droppedEntries` field on a clean save (contract item 6).
- `test/console-model-notes.test.tsx` (new in this round): the notes render "Chosen models that could not run" and "Chosen models left out" as two lines (a model left out by a rule could run), say "so the pick drew from them anyway" for the all-paused case, and the decision page says "Model notes for this decision are not loaded on this page" when the trace carries none.
- `test/model-set-labels.test.ts` (new in this round): sentences keyed on the codes `legacy_entry` and `duplicate`, 40 real items with the count in `droppedModelEntriesMoreSentence`, and model-id characters with `_` and "...".
- `test/usage-budget-same-line.test.ts` (final review): a Red fallback with no key for the user is no longer counted as a reviewer, so that budget decision stays `not_downgraded` and names the unusable model; a keyed fallback still lets Green move onto Red's line, and the exception names the reviewer it expects (`redReviewer`).  Reason: counting an unkeyed fallback put Green on Red's line and held every opening.
- `test/strategy-seat-mode.test.ts` and `test/strategy-team-models-page-render.test.tsx` (final review): the fallback help says "With two or more models chosen above, listing one of them here adds nothing, because it is tried first.", and a one-model team that lists its own model reads "is the model chosen above, so a run calls it again after it fails."  Reason: "adds nothing" was false for a team holding one model.
- `test/st-4692-named-fallback-start.test.ts` (round 2): a chosen id longer than 64 characters is "longer than 64 characters" in Model Notes, not "not a model ID".  Reason: the page's words for the same entry (owner ruling 1).
- `test/model-set-selection.test.ts` (round 3): `rotationSetSelection` also reports `repeats`; what a run serves is unchanged.
- `test/model-set-labels.test.ts` and `test/console-model-notes.test.tsx` (round 3): a left-out duplicate no longer reads "was listed more than once, so it was saved once", which was false when the save kept another spelling.  On the web page it is the shared same-model sentence followed by "The save left it out."; where the kept entry is not known (iOS, a named fallback list) it reads "is the same model as another entry, so the save kept only the other one."
- `test/st-4692-r2-runtime-chosen-repeats.test.ts` (round 3): chosen-list repeats use the shared reasons ("the same model as X, so a run uses it once", "listed more than once, so a run uses it once").
- `test/console-red-hold-receipt-screens.test.ts` (Kody round): `redSeatReceipt` returns an equal copy of the receipt instead of the same object, and a receipt with a reason code this build does not know is refused.  Reason: the receipt is now parsed with zod (Kody finding).

### Files Left Alone In The Dec 2 Round

No owner-gated file was edited in the Dec 2 round (`strategy-execution.ts`, `strategy-run-execution-registry.ts`, `proposal-revalidation.ts`, `db-execution.ts`, `db-proposals.ts`, `broker*.ts`, `order-*.ts`, `execution*`, `scheduler.ts`, `app/api/orders/**`, `app/api/proposals/**`) and `ios/**` was not touched.

## 4. Verification State

Verification is recorded in the PR (#5537) after the final gate.

## 5. Next Steps & Blockers

**Operator steps after deploy.**

1. Ledger backfill: the first `syncModelDecisionLedger` call per user after deploy is a one-time synchronous backfill (about 0.3 s per 1,400 proposals in a synthetic benchmark), so this step is optional.  To pre-run it and see the split first: `scripts/ops/backfill-model-decision-ledger.ts --db <app.db>` (dry run; prints the recorded / inferred / manual / unknown split), then the same with `--apply`.  The script opens the database through the app's db module, which applies pending migrations, so point a pre-deploy dry run at a copy.
2. Decision memory reindex, off-hours and only with the owner's go-ahead: `NODE_OPTIONS="--conditions react-server" npx tsx scripts/ops/reindex-decision-memory.ts --db <app.db>` (dry run, prints how many documents would change), then `--apply` inside the app's secret context.  Expect nearly every one of the about 963 decision cases to change, because the layout changed; that is a one-time embedding cost under the existing embed budget.  The default `--limit` is 500, so two passes; the summary prints the `--since` value to resume from.  Read-time hydration already gives the richer cards without this step.
3. OpenRouter copy: `OPENROUTER_MANAGEMENT_KEY` (or `OPENROUTER_ADMIN_KEY`) must be present in the app's Infisical project for the sync to run.  It is an owner-supplied key; none was created.  Whether it is present there has not been checked.  Without it the card shows its empty state.  A sync started from the card stops after 45 s, so the first backfill may take several presses of Sync Now; each continues where the last stopped.
4. After deploy, confirm new `llm_usage` rows keep appearing: `recordLlmUsage` swallows errors, so a column mismatch would lose rows silently.

**Final Review Rounds (Dec 2).**  Three repair rounds closed what the final review of the owner-rulings commit found.  Production held no chosen lists and no named fallback lists on Dec 2 (a read-only look at every stored policy: each account draws from every offered model on both teams or uses single models), so the rounds fixed what changes which model runs or says something false, and ST-4717 holds the stored-list shapes that do not exist today.

- D1 is counted on what a save keeps.  `storedSeatModelLines` skips the entries a save drops (legacy entries, and same-model repeats found by position), so a save that only drops a repeat never changes whether Red may review on the proposer's model line.  Pinned by `test/st-4692-r3-d1-save-invariant.test.ts`; an 80,000-list probe found 0 changes, where the earlier line rule changed 9,266.
- A same-model repeat in a chosen list reads the same on the Strategy page, in the web save sentence and in Model Notes: "X is the same model as Y, so a run uses it once." or, for one id listed twice, "X is listed more than once, so a run uses it once." (`sameModelRepeatReason` / `sameModelRepeatSentence` in `src/lib/model-rotation-selection.ts`).  The web save adds "The save left it out."; the iOS receipt item stays `{ field, entry, reason: duplicate }`.  Receipt reasons may run to 112 characters (`SEAT_NOTE_REASON_MAX`, was 80) so the longest one is never cut.
- A named fallback that is not model-ID text ("foo bar", or two ids with a missing comma) is skipped in every chain and recorded as "not a model ID"; before, it was sent to the provider.  Every catalog id passes the same check (pinned by a test), and the usage budget no longer counts or names such an entry.
- A new named fallback written with the `custom:` marker gets a 400 that names it; a stored one is dropped on resend and reported as `legacy_entry`.
- A repeated named fallback no longer produces a false "tried after the other fallbacks: same model line the Red Team reviews with" note (`movedNamedFallbackNotes` matches occurrences).  A team drawing from every offered model is told that a run calls a repeated named fallback once for each listing.
- The single select and the reasoning and custom-cost notes name the model a run serves, never a typed twin of it.

**Kody's first review (Dec 2).**  Four findings were fixed and two answered with reasons in their threads.

- `POST /api/admin/openrouter-records` checks its body with a strict zod schema (`force`, `backfill`, each true or false); a blank body still means no options, and anything else gets a 400 naming what was wrong.  The only caller, `app/admin/llm-usage/openrouter-reconcile.tsx`, always sends a boolean `force`.
- Every shared in-process map this PR adds is pinned on `globalThis`, so separate route bundles share one copy: the failure streaks, the HyDE skip dedupe, the model stats caches, Red's recorded fallback skips, the ops read cache and its single-flight, and the prior-reviewer map strategy writes and Red reads.  The reset hooks clear the pinned copies.
- Test fixtures are typed through their fields instead of being cast whole.  That surfaced two fixture errors the casts hid (a receipt mode `set` that is not a mode, now `set-thin-history`, and an old `dailyStats` shape in the Strategy page snapshot helper); no assertion changed.
- MA (another seat) pushed its own fixes for the same six findings to this branch on Dec 2 (2:36 to 2:56 PM).  They were merged on the old branch head as the base: the zod receipt check, PLAN.md's ST-4704 line and one test's environment restore were kept, and where both seats fixed the same lines this branch's fixes were kept.  MA's change of the ops scripts to read `OPS_READ_TOKEN` only through `fleet-secrets` was not kept: that reader was retired fleet-wide on Nov 17 and is not installed on the server, so every script would have failed closed, and the change also dropped the documented `OPS_DIAGNOSTIC_TOKEN` fallback and the scripts' execute bit.
- Kody's second review (after MA's push and this branch's push) flagged values read through a type assertion.  Fixed: provider usage and cost details (`src/lib/llm-usage.ts`), response bodies in `framework-review.ts`, `outcome-engine.ts`, `model-credentials.ts` and `model-notes.ts`, stored audit payloads (`model-stats.ts`, the veto backfill script), the stored Red verdict and outcome that decision memory reads (`decision-memory-hydration.ts`, zod schemas listing every field), the stored outcome the ledger reads (`outcomeFactsOf`), and the parsed JSON in tests (`test/helpers/checked-json.ts`).  A new `src/lib/is-record.ts` holds the shared guard.  For well-formed data nothing changes (30,017 provider bodies and 960,000 decision-memory reads compared with the previous code); a stored outcome whose status is not one of the known values, or a horizon row without a valid horizon, now reads as absent, and production's 808 stored outcomes and 2,728 horizon rows (read-only, Dec 2) all pass.  Declined with reasons in the threads: typed SQLite rows whose columns are fixed by the SELECT (the repo's convention), and test helpers that feed deliberately malformed stored data.
- Kody's third review flagged an audit payload read in `model-stats-report.ts` and fixtures cast to their row types.  Fixed with the same guards: the audit payloads in `model-stats-report.ts`, `ops-snapshot.ts` and `experience-memory.ts` (a top-level array payload, which nothing writes, now gives an empty detail), the admin LLM Stats reply (a zod schema; a reply of another shape shows an error on the page), and the ledger, audit and policy fixtures in tests (typed builders over `Partial<T>`).  Declined: typed SQLite rows fixed by their SELECT or PRAGMA.  Kody could not review `src/lib/model-rotation.ts` on any push: GitHub does not return that file's diff because the change is too large, so its check reports a failure; it is not a required check, Sentry's Seer reviewed the head with no issues, and the file was covered by the three repair rounds' checkers.
- 79 test files capture every environment variable they set at module scope and put it back in `afterAll`.
- Declined: reading `OPS_READ_TOKEN` from the caller's environment stays (the `fleet-secrets` reader Kody suggests was retired fleet-wide on Nov 17; the scripts print the variable's name, never its value; ST-4712 tracks the scoped token).  The receipt finding in `app/console/lib/thesis.ts` is fixed: `redSeatReceipt` parses the receipt with a zod schema of its two fields (MA's commit on this branch), so an unknown reason code is refused.  Declined: the other response casts Kody lists read this app's own same-origin routes, typed by the shared types those routes return; a zod check of the stats drawer's response that only covered its outer fields still cast the rows and did not type-check, so it was not kept.

Files added or changed in the final review rounds and not named above: `src/lib/db-notifications.ts` (a run failure with and without run notes, or with a trailing period, is one Attention item) with `test/notification-lifecycle.test.ts`, `test/helpers/strategy-page-snapshot.ts`, `test/openrouter-records-post-body.test.ts`, and the round tests `test/st-4692-final-console-ui.test.tsx`, `test/st-4692-final-runtime-budget-receipts.test.ts`, `test/st-4692-final-settings-contract.test.ts`, `test/st-4692-r2-console-model-lists.test.tsx`, `test/st-4692-r2-runtime-chosen-repeats.test.ts`, `test/st-4692-r2-runtime-named-repeats.test.ts`, `test/st-4692-r2-settings-model-lists.test.ts`, `test/st-4692-r3-console.test.tsx`, `test/st-4692-r3-d1-save-invariant.test.ts`, `test/st-4692-r3-runtime.test.ts` and `test/st-4692-r3-wording.test.ts`.

**Owner decisions still open.**

- How `gpt-4o` and the mini and nano ids map to classes (today: Terra and Luna, as the closest matched prior classes).
- iOS support for Model Sets and class statistics.
- Whether disconnecting a broker account should also keep its timing audits and policy history, as the ledger now is kept.
- Whether to restate historical cost from OpenRouter (the July estimate era and the BYOK rows), labelled as restated.

**Follow-up work not built.**

- Pass the proposal's run id on the approval-time final-size Red re-review in `src/lib/strategy-execution.ts` (CODEOWNERS; a human merge).  `RedTeamReviewOptions.runId` is already optional.
- A periodic full ledger rescan (the script or a scheduled `full: true` call), to pick up JSON-only edits on settled proposals.
- An index on `llm_usage (user_id, context, model)` if the thin-history count grows slow; today it reads the user's rows through the `(user_id, created_at)` index once per rotating seat per run.
- Export the vector store limit and date prefix from `src/lib/vector-db.ts` so `socratic-memory.ts` stops mirroring them.
- Playwright baselines for the By Class drawer, the admin class table, the Model Set editor and the OpenRouter Reconciliation card.  None of these screens has been opened in a browser.
- Export one counterfactual side-sign helper from `src/lib/performance.ts` instead of repeating the two-line rule in the ledger.
- Store every Red review as its own ledger event, not only the last.
- A finer OpenRouter seat match by canonical model, to recover hours that are mixed at class level (for example Carbon as Green and Neon as Red in one hour, or HyDE traffic on a Luna-class model).
- From the audit's ranked recommendations (section 8): per-trade analogs for Red from the ledger; each class's own graded record and calibration in the prompt; evidence citations in both schemas; thesis-aware filings queries with a reserved candidate share; fixed-arm comparison of sets on identical candidates; one-month and three-month grading; grading expired, withdrawn and not-placed proposals; full macro values every call and counterexamples exempt from the soft archive; seeded picks so a set's draw can be replayed.

### Integration And Review Follow-Ups

- Owner-gated follow-up PR (a human merge): the proposal-revalidation error capture and run id (`src/lib/proposal-revalidation.ts`), and the `strategy-execution.ts` receipts (the run id and the served-from receipt on the approval-time final-size Red re-review).
- iOS parity (JET, `ios/**`): decode the new receipt fields (`servedFrom`, `unservableMembers`, `coolingMembers`, `coolingFailOpen`, `historyUnavailable`, `skippedFallbacks`, `setTruncated`) and the optional `droppedEntries` field and `droppedEntriesTotal`; the phone screen still uses its old labels and still shows the `custom:` prefix; agree where the receipt fixture files live.
- Grading of exits and of unplaced ideas, so every decision has an outcome.
- `src/lib/performance.ts`: canonical model ids, so performance figures use the same ids as the class registry.
- The audit report's ranked recommendations (section 8 of `docs/reports/2026-11-29-llm-model-records-audit.md`, listed above).
- Done (ST-4712): `OPS_READ_TOKEN` is in Infisical, and production accepts it on the read routes (checked December 8, 2026).
- `lastStep` on the `strategy_run_crashed` audit (the restart sweep is in owner-gated `db-execution.ts`; the runbook says it is not recorded yet).
- `CriticFailureStat` on the results page.
- `firstError` for a Red re-review in the ops run view.
- A typed note field on the run row for the budget notes (they reach the Activity list only as text in `summary`; `db-execution.ts` is owner-gated).
- Lead decisions from the Dec 2 round, now settled: the 12-model limit on in-set failover stays (it predates this PR, and Settings and the receipt say so); ruling 7's start at the named fallbacks for a single Red model with no key and for a team on "every offered model" is ST-4716; Select All saves at once again, with no confirmation, as on main.

Seen as not yet in the tree when this note was written:

- A fifth ledger attribution value `system` for proposals the app's own rules wrote (Risk-Exit, Sell-to-Fund, Synthetic Stop); today they are `unknown`.
- A narrower skip in the lesson pass: today an undefined lesson is reported as `no_llm_key` and ends that pass's batch, so under whole-pool rotation a decision whose proposer is no longer offered can hold up later decisions.
- A guarded periodic call to `syncOpenRouterRecords` from the outcome maturation pass; today the copy refreshes only when an admin opens `/admin/llm-usage` or presses Sync Now.

## 6. Zero-Code Findings

From the audit (tables and method in `docs/reports/2026-11-29-llm-model-records-audit.md`):

- **Cost history is complete.**  Every Green and Red call since Jun 23 has a cost row: $110.22 Green, $52.59 Red, $190.70 across every context.
- **Timing was not.**  It lived only in the `llm_call_latency` audit, with holes for Green before Jul 6, Red from Jul 13 to Aug 30, and every failed call.  `latency_ms` and `status` were empty on all 11,049 usage rows.  OpenRouter's hourly records recover timing for 229 of 249 OpenRouter-routed Red calls in the Jul 13 to Aug 30 gap.
- **Our July to September timings were time to first byte for many models**, against OpenRouter's full generation time (Grok Build 0.9 s against 43 s, DeepSeek Pro 3.4 s against 71 s).  From October the two agree.
- **Red latency has been invisible on the stats page since Aug 31.**  Red writes its latency under step `red` and the reader accepted only `bull` and `bear`, so 431 good Red samples were stored and never shown.
- **BYOK calls were recorded at the fee, not the charge.**  2,333 query-expansion rows and 60 Green and Red rows are stored at $0; November shows $4.02 in our ledger against $11.98 at OpenRouter.  July was overstated instead (price-table estimates, $49.53 against $35.26 billed).
- **Vetoes had no decision rows.**  None of the 328 Red vetoes before Nov 24 has one; joining each proposal to its counterfactual by run and symbol recovers hindsight for 214 matured vetoes.  Across them Red was right 43.5% of the time and the vetoed ideas returned +0.75% on average over five trading days; 113 filled trades carry a half approval that no statistic read.
- **One model, many names.**  68 Green and 57 Red spellings for about 24 classes.
- **194 early proposals carry no proposing model**; the audit pinned 144 to exactly one model from the run's own cost rows.  The ledger's stricter rules (same account, rule-written trades excluded) may change that count; the backfill dry run will show it.
- **Rotation ran from Jul 8 to Oct 15** and the seats have been fixed since, so the last 30 days hold three models only and no offered OpenAI, Anthropic, Google, Mistral, DeepSeek, Kimi or Grok model has run in that window.
