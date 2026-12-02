# Model Classes, Model Sets, Decision Ledger And OpenRouter Records (2026-11-29, ST-4692)

## 1. Context & Objective

A read-only audit of production and of OpenRouter's own records (`docs/reports/2026-11-29-llm-model-records-audit.md`) showed that the app could not answer which model class proposes and reviews best: the same model appears under dozens of spellings, timing was missing or measured the wrong thing for long stretches, Red latency has been invisible since Aug 31, vetoes had no durable decision-to-outcome record, and post-mortem lessons stopped whenever a seat rotated.  This change makes model performance measurable and keeps the record permanently.

The owner's intent, in plain words: model classes can evolve or be renamed and must carry every earlier model's history (Gemini Pro was Argon and is now Carbon and Neon; Flash was replaced by Hydrogen); statistics can be read for the past 30 days, 90 days or all time, with a hover that shows which models each figure is made of and a per-model table underneath; only the latest models of each class are offered, and a custom model id can still be typed; each team can use a set of models, picked at random or weighted toward models with little history here, and with a set an error first tries another model of the set (Nov 29), with any named fallbacks only after every model of the set (owner ruling 7, Dec 2, which replaced "no named fallbacks with a set"); every decision is stored permanently with its model, options, verdict and eventual market outcome, including vetoed and halved ideas, and past recommendations feed the decision memory; OpenRouter's records may be used for any call that went through OpenRouter.

## 2. Changes Made

**Model classes and the catalog.**  New `src/lib/model-classes.ts` is the one class registry for every surface (`modelClassIdFor`, `modelClassInfo`, `listModelClasses`, `modelClassLabelFor`, `isSameModelClass`).  It resolves a model id through the catalog row's lineage, then a historical membership map for ids with real history and no catalog row (`HISTORICAL_CLASS_MEMBERS`), then family rules, and otherwise returns `unclassified:<canonical id>` so an unknown model is never folded into a real class.  Class ids are now stable family ids that do not change when a codename changes: `google-hydrogen` became `google-flash`, and `google-neon` and `google-argon` became `google-pro`.  There are 25 classes.  The catalog gains one offered row, `gemini-4-carbon` (OpenRouter `google/gemini-4-carbon`, $2 / $10 per 1M, tier `$$$`, class `google-pro`, placed next to Neon), with its price, reasoning recommendation (medium), display name and budget downgrade arrow to `gemini-4-hydrogen`.  Argon stays retired and now sits in the Pro class, so Gemini Pro holds 2.5 Pro, 3.1 Pro, Argon, Carbon and Neon.  `MODEL_CLASS_LABELS` gives each class its label ("Gemini Pro", "GPT Terra", "Claude Sonnet", "MiniMax M-Series", ...), and the model picker now takes its provider order and labels from the registry.

**Permanent decision ledger and the usage-row join columns.**  New table `model_decision_ledger`, one row per proposal, filled by `syncModelDecisionLedger` in `src/lib/model-decision-ledger.ts`.  Each row holds the account and environment, run, symbol, side, thesis, regime, confidence, notional, prompt version, the Green and Red model (as recorded, canonical id and class), reasoning effort and selection receipt, the Red verdict (`approve`, `approve-at-half`, `reject`, `unavailable`, `not-reviewed`), human override, final status, whether it executed, the realized outcome (status, return, alpha, P&L, the 15 minute, 1 hour, 1 day and 1 week returns and benchmark excess) and, for an untraded opening, the side-signed 5-day counterfactual return.  `attribution` says where the model came from: `recorded`, `inferred` (recovered from the run's own usage rows), `manual` (an owner-staged phone or chat trade) or `unknown`.  The sync is incremental, runs at the end of every outcome maturation pass (guarded, it never fails the pass) and before the stats view is read, never deletes, and never writes for an account whose deletion is in progress.  Every Green and Red `llm_usage` row now also records `latency_ms`, `status`, `run_id`, `seat`, `reasoning_effort`, `attempt_index` (1-based), `selection_mode` (`single`, `set-random`, `set-thin-history`) and `provider_request_id`; late rows record seat and run id.  Each proposal carries a `modelSelection` receipt per seat (mode, the set it could draw from, effort, the model it failed over from, the attempt that served).

**Class statistics and the stats screens.**  The model stats drawer (Green and Red) now opens on "By Class": one block per class with its current model(s), and figures for calls, cost (billed and estimated), cost per call, tokens, Response Time (Ours) p50 and p90, Generation Time (OpenRouter) where OpenRouter rows exist, failure rate, and the decision figures (Green: proposals, filled, vetoed, halved, graded win rate, average return and alpha, realized P&L, counterfactual results; Red: reviewed, approve / half / veto / unavailable counts, how often a veto was right, average forgone return, how often a halving saved money, approved win rate).  Hovering or tapping a figure lists the models it is made of, with each model's share.  Every rate shows its n.  A Manual Trades block keeps owner-staged trades out of every model and class.  Below it, "Individual Models" keeps the existing per-model table with strictly each model's own numbers, the labelled predecessor estimates, the retired models, and the raw ids behind each row on hover.  One window selector (All Time / 90 Days / 30 Days) now applies to every figure on the sheet: usage, late spend, latency, ledger decisions, closed lots and veto value.  Red latency written under step `red` is now read.  Late replies (`strategy-late`, `red-team-late`) count in total cost and are reported separately, never in live calls or cost per call.  The 10,000-row latency cap for All Time is replaced by a windowed read with a 250,000-row ceiling that is reported if ever reached.  The admin page `/admin/llm-stats` now groups by the same class registry (its separate alias taxonomy is gone), adds a Green Team / Red Team / All filter, shows per-id call counts in the class hover, and adds a 30-day window.

**Model sets at run time.**  Storage is unchanged (the seat model `__rotate__` plus `llmRotationModels` / `redTeamRotationModels`); the Strategy page presents it per seat as "Single Model" or "Model Set".  Model Set shows the provider checklist, a Custom Model IDs group with "Add Custom Model ID", and a choice of "Equal odds" or "Favor less-used models" (the default when unset; the names main's live pool settings use), stored as `llmRotationMode` / `redTeamRotationMode`.  Favor less-used models weighs each eligible member by its all-time history for this user and seat: the count of its successful `llm_usage` calls (status NULL or `success`; Green: context `strategy`; Red: `red-team` and `strategy-bear`), all of the user's accounts, counted by each model's own id (a model that never ran is thin even when its predecessors ran a lot), read in one grouped query per seat per run.  Against the median count of the set, a model with no history or under a quarter of the median gets weight 4, one under the median gets 2, the rest get 1; equal counts are uniform, and a rotation pin's weights still override.  While a seat draws from its own set, failover tries the other eligible members of that set first, in a weighted draw without replacement, and then the seat's named fallback list in the order the owner listed it (owner ruling 7, Dec 2, 2026); nothing outside the set and the named list is used.  A set with no eligible member never uses the whole pool (lead decision D2): Green's run stops with a message that names the set and Red's opening is held for a human; the audit's `selectionFallback` is kept for older rows and is always false.  A custom id in a set is served when its endpoint and key resolve, at the policy's reasoning effort.  The `model_rotation_pick` audit gains `mode` and `historyCount`; every Red hop writes a `red_team_llm_failover` audit like Green's `strategy_llm_failover`; Red latency audits carry the run id.  A stored `__rotate__` Red seat is now resolved outside a run (manual Red retry, approval-time re-review) instead of being sent to the provider as a model name: it reuses the earlier reviewer when eligible, otherwise draws from the Red set, never the proposer, and holds for a human when nothing is eligible.  The post-mortem lesson pass under a Model Set runs on the decision's own proposing model, or on the first servable member of the set.  The framework review and the strategy tuning review run on a set member (`representativeSeatModel`) instead of skipping when no seat holds a concrete model.

**Decision memory for RAG.**  The decision-case document now puts the header, identity lines, `red_verdict` and a compact `outcome` line before the long free-text fields, and caps those fields so the whole document fits the vector store's 2,400-character limit; the outcome is never cut, and the text changes whenever the outcome changes, so the re-index after maturity re-embeds.  Decision cases and closed-lot experiences carry model identity, class, Red verdict, executed flag and outcome as metadata only (never in the embedded text, so analogs are matched on situation, not model).  Analog cards gain four lines: `action` (EXECUTED, HALF SIZE (Red halved it), VETOED BY RED (not traded), BLOCKED, ...), `outcome` (realized or counterfactual, with the horizon ladder and benchmark excess), `critic` (Red's one-line argument) and `models` (proposer and reviewer class, or owner for a manual trade).  COUNTEREXAMPLE now means the card's outcome sign differs from most of the analogs shown, and it works for decision cases too.  At read time every retrieved decision-memory chunk is enriched from SQLite (the ledger by proposal id first, then `socratic_decisions`), in one batched query per source table per retrieval, so historical vectors show the richer card with no re-embedding.  The strategy prompt describes the new card lines, and `STRATEGY_PROMPT_VERSION` is now `agentic-strategy@2.20.0`.

**OpenRouter records and the BYOK cost fix.**  New `src/lib/openrouter-records.ts` copies OpenRouter's Analytics API records for the user's own OpenRouter key into our own tables and keeps them: per day and dated model (requests, USD, tokens) and per hour and dated model (requests, latency and generation-time percentiles, total requests including failures, USD).  The first run walks back month by month (newest first, at most 12 months); later runs refresh the last 3 days; a six-hour guard per user, a time budget, and soft handling of any non-200 reply apply.  It uses the management key (`OPENROUTER_MANAGEMENT_KEY`, then `OPENROUTER_ADMIN_KEY`) and filters on the SHA-256 of the user's key; neither key is stored, returned or logged.  Hourly rows are attributed to Green or Red only when every usage row of that class in the hour has one seat; mixed and unmatched hours are reported, never guessed.  An "OpenRouter Reconciliation" card on `/admin/llm-usage` compares OpenRouter requests and USD with our recorded calls and cost per class, lists the dated versions each class ran as on hover, has "Sync Now", and says plainly when no management key is set.  Separately, `extractLlmUsage` now records the real charge for a call OpenRouter routes through the owner's own provider key: when `usage.is_byok` is true, billed cost is `usage.cost` plus `usage.cost_details.upstream_inference_cost`.  Non-BYOK calls are unchanged.  Account erasure removes the user's OpenRouter rows by scope and the sync's progress row in `durable_state`.

**Migrations** (additive, idempotent, versioned only; none goes into the baseline `migrate()`).  They were 108 to 111 until main's ST-4693 migration 108 (`llm_usage_run_id`, which adds `llm_usage.run_id` and had already run in production) landed first, and then main's ST-4667 migration 109 (`audit_events_user_index`) landed too; they follow both as 110 to 113, and 110 adds each column only when it is missing:

- 110 `llm_usage_decision_join`: eight nullable `llm_usage` columns (`run_id`, `seat`, `reasoning_effort`, `attempt_index`, `selection_mode`, `provider_request_id`, `generation_time_ms`, `provider_checked_at`; `run_id` normally already exists from 108) and partial indexes on `run_id` and `provider_request_id`.
- 111 `model_decision_ledger`: the ledger table (48 columns) with indexes on `(user_id, decided_at)`, `(user_id, green_class, decided_at)` and `(user_id, red_class, decided_at)`.  It is erased with the user's account and is deliberately not purged when a broker account is disconnected.
- 112 `openrouter_activity_daily`: per-day, per-model OpenRouter usage, keyed by `scope` (`user:<userId>`), date, model permaslug and endpoint.
- 113 `openrouter_model_hourly`: per-hour, per-model OpenRouter timing and usage, keyed by scope, hour and model permaslug.

**API routes.**

- New `GET /api/admin/openrouter-records` (reconciliation plus last sync status; never contacts OpenRouter) and `POST` (sync; `{ force: false }` keeps the six-hour guard, `{ backfill: true }` restarts the history walk).  Admin only.
- `GET /api/llm-usage/model-stats`: `sinceDays` 0 / 30 / 90 now windows every figure.  The response keeps `stats` and adds `classes`, `manual`, `unattributed`, `latencySources` and `latencyAuditTruncated`; each per-model row adds `sourceSlugs` (raw requested and served ids with calls), `lateCalls` and `lateCostUsd`.  Per-model `totalCostUsd` now includes late-reply cost; `avgCostUsd` stays live-only.
- `GET /api/admin/llm-stats`: rows are now classes (`classId`, `label`, `provider`, `currentModels`, `retiredClass`, `unclassified`, and `sourceModels` / `servedModels` as `{ slug, calls }[]`); new `role` parameter and a `last30d` window.
- `PUT /api/policy` accepts `llmRotationMode` and `redTeamRotationMode` (`random` or `thin-history`; anything else is a 400).

**Ops scripts** (both dry run by default, neither has been run):

- `scripts/ops/backfill-model-decision-ledger.ts`: fills or rescans the ledger (`--db` required, `--apply`, `--user`, `--incremental`).
- `scripts/ops/reindex-decision-memory.ts`: rebuilds decision-case vectors in the new layout (`--apply`, `--since`, `--limit`, `--user`, `--delay-ms`), honours the embed budget and prints where to resume.

**Dropped on the merge with main.**  This branch pinned the clock in `test/economic-calendar-prompt-wiring.test.ts` (the keyless macro calendar synthesises real FOMC, CPI and Nonfarm Payrolls dates, so the test failed whenever one fell inside the 5-day horizon).  Main fixed the same flake in ST-4693 by pinning the ingest watermark instead, and the test passes on main's fix alone on 2026-11-30 (Dec 4 NFP inside the horizon), so the clock pin was removed and the file is main's.

**Merged with main's ST-4693 picker cost per run.**  The Strategy pickers' cost per run and results (`/api/llm-usage/model-picker-stats`) are keyed by the model's own id like the drawer (D7): the route now credits closed lots to the model ids their opening proposal recorded and regroups vetoes by the reviewer's own id, through `readOwnIdClosedLots` and `readReviewerVetoRecords` in `src/lib/model-stats-report.ts`, so a picker option never shows a predecessor's or alias's runs, trades or vetoes, and agrees with the drawer's All Time row.  Because this branch stamps `run_id` on every Green and Red row (main stamped only late replies), `getLlmUsageByStrategyRun` applies its finish rule to stamped rows too: a stamped row written after its run finished counts only when it is a late reply, so a manual Red Team retry (which carries the proposal's run id) stays out of every run's cost, as main documents.  `debateProposal` keeps one run id path (`RedTeamReviewOptions.runId`), and `recordLlmUsage` writes `run_id` once.

Files touched:

<!-- FILES:START -->
- `app/admin/llm-stats/llm-stats-client.tsx`
- `app/admin/llm-stats/page.tsx`
- `app/admin/llm-usage/openrouter-reconcile.tsx` (new)
- `app/admin/llm-usage/page.tsx`
- `app/api/admin/llm-stats/route.ts`
- `app/api/admin/openrouter-records/route.ts` (new)
- `app/api/llm-usage/model-stats/route.ts`
- `app/api/policy/route.ts`
- `app/api/strategy/run/route.ts`
- `app/console/components/model-class-stats-view.tsx` (new)
- `app/console/components/model-stats-drawer.tsx`
- `app/console/lib/models.ts`
- `app/console/strategy/page.tsx`
- `app/console/strategy/rotation-models.tsx`
- `app/ui/llm-model-catalog.ts`
- `src/lib/account-deletion.ts`
- `src/lib/db.ts`
- `src/lib/decision-memory-facts.ts` (new)
- `src/lib/decision-memory-hydration.ts` (new)
- `src/lib/experience-memory.ts`
- `src/lib/finalized-sizing-review.ts`
- `src/lib/framework-review.ts`
- `src/lib/llm-late-usage.ts`
- `src/lib/llm-model-catalog.ts`
- `src/lib/llm-reasoning.ts`
- `src/lib/llm-stats.ts`
- `src/lib/llm-usage.ts`
- `src/lib/model-class-stats.ts` (new)
- `src/lib/model-classes.ts` (new)
- `src/lib/model-decision-ledger.ts` (new)
- `src/lib/model-identity.ts`
- `src/lib/model-reasoning-recommendations.ts`
- `src/lib/model-rotation-pin.ts`
- `src/lib/model-rotation-selection.ts`
- `src/lib/model-rotation.ts`
- `src/lib/model-stats-report.ts` (new)
- `src/lib/model-stats.ts`
- `src/lib/openrouter-records.ts` (new)
- `src/lib/outcome-engine.ts`
- `src/lib/policy-update-schema.ts`
- `src/lib/red-team.ts`
- `src/lib/retry-red-team.ts`
- `src/lib/socratic-memory.ts`
- `src/lib/strategy-prompts.ts`
- `src/lib/strategy-tuning.ts`
- `src/lib/strategy.ts`
- `src/lib/types.ts`
- `src/lib/usage-budget.ts`
- `scripts/ops/backfill-model-decision-ledger.ts` (new)
- `scripts/ops/reindex-decision-memory.ts` (new)
- `test/account-deletion.test.ts`
- `test/cash-request-persistence.test.ts`
- `test/decision-memory-outcome.test.ts` (new)
- `test/experience-memory.test.ts`
- `test/llm-billed-cost.test.ts`
- `test/llm-late-usage-decision-join.test.ts` (new)
- `test/llm-model-catalog.test.ts`
- `test/llm-stats-alias-aggregator.test.ts`
- `test/llm-usage-decision-join.test.ts` (new)
- `test/model-class-stats.test.ts` (new)
- `test/model-classes.test.ts` (new)
- `test/model-decision-ledger.test.ts` (new)
- `test/model-identity.test.ts`
- `test/model-rotation-pin.test.ts`
- `test/model-rotation.test.ts`
- `test/model-set-nonrun-consumers.test.ts` (new)
- `test/model-set-selection.test.ts` (new)
- `test/model-stats-drawer.test.ts`
- `test/model-stats.test.ts`
- `test/openrouter-reconcile-card.test.tsx` (new)
- `test/openrouter-records.test.ts` (new)
- `test/outcome-engine-lesson-model-set.test.ts` (new)
- `test/persistence-hardening.test.ts`
- `test/policy-rotation-models.test.ts`
- `test/red-team-openrouter-access-error-failover.test.ts`
- `test/red-team-set-failover.test.ts` (new)
- `test/red-team.test.ts`
- `test/retry-red-team.test.ts`
- `test/rotation-models-set-mode-copy.test.ts` (new)
- `test/rotation-models-stale-ticks.test.tsx`
- `test/socratic-memory.test.ts`
- `test/strategy-llm-failover.test.ts`
- `test/strategy-model-set-failover.test.ts` (new)
- `test/strategy-prompt-safety.test.ts`
- `test/strategy-run-precheck-model-set.test.ts` (new)
- `docs/reports/2026-11-29-llm-model-records-audit.md` (new)
- `docs/rollouts/2026-11-29-st-4692-model-classes-sets-ledger.md` (new, this note)
- `docs/manager-model-options.md`
- `docs/trading-framework.md`
- `docs/phase-7-strategy.md`
- `STATUS.md`
- `PLAN.md`
<!-- FILES:END -->

## 3. Decisions & Trade-offs

**Classes and the catalog**

- **Classes never mix, and a model's own row shows only its own numbers.**  Terra, Sol, Luna and Astra are four classes; Flash, Flash Lite and Pro are three.  The class rows are an added layer that sums the members and shows the breakdown; the per-model rows stay own-only, with a predecessor's figures only as a labelled estimate (earlier owner rulings).
- **Stable class ids.**  A class id names the family, not the current codename, so a future rename adds a member instead of splitting history.  The class of a ledger row is recomputed from its model at read time, so a later registry change re-maps history too.
- **Carbon offered, Argon retired.**  The owner named Carbon; its facts (wire slug, $2 / $10 price) come from OpenRouter's public model list as recorded in the build spec and were not re-checked by a live call during the build.  Argon stays as a retired row so its history resolves, and Neon's predecessors gain Argon.  Carbon joins the default rotation pool automatically, which is new possible spend on the owner's capped key.  Carbon and Neon are one class but two models, so Carbon may review a Neon proposal; the standing rule only requires a different model.
- **Closest matched prior class for ids with no catalog row.**  `gpt-4o` sits in GPT Terra, and `gpt-5.4`, the mini and nano ids and `gpt-4o-mini` sit in GPT Luna; `deepseek-r1` and `deepseek-reasoner` sit in DeepSeek Pro.  These are judgement calls in one table (`HISTORICAL_CLASS_MEMBERS`) and are one-line moves if the owner disagrees.

**Model sets**

- **Thin-history weights replace the 30-day pick-audit basis.**  Weights 4 / 2 / 1 now come from all-time `llm_usage` rows per model per seat, across accounts, instead of 30 days of pick audits.  Pick audits stopped on Oct 15 when the seats were fixed, so the old basis would have treated every model as equally fresh; the old comment about 90-day audit retention was also stale (audits are kept forever).  History is counted per model, not per class, so a new model in an old class starts as thin history.  Calls made under a rotation pin now count as ordinary history.
- **Named fallbacks come after the set (owner ruling 7, Dec 2, 2026).**  On Nov 29 the owner asked that a set have no named fallbacks; on Dec 2 he replaced that: "can still have named fallbacks optionally though should fallback to other options within the list before the fallback options that are optionally listed."  A failed call tries the other chosen models first, in the draw order of the method, then the named fallbacks in the owner's order (`namedFallbacksAfterSet`).  A named entry that is itself a chosen model is not tried twice.  Green's named tail keeps the D1 order (an entry on Red's only line goes last); Red skips a named reviewer on the proposer's line, with an audit and a note on the verdict.  A one-model set's named fallbacks follow it, as for a single model.  Not applied yet: when no chosen model can run at all, ruling 7 starts the chain at the named fallbacks; today Green's run stops and Red's opening is held, and the Strategy page says the saved fallback models are not used in that case.
- **No whole-pool fallback for a set (lead decision D2).**  A set with no eligible member at pick time (no key, unavailable) leaves the seat with no model instead of drawing from the whole pool; members cooling down after a 403/404 are skipped unless every member is cooling (fail open inside the set).  This settles the owner decision the first draft of this note listed.
- **Custom ids in sets.**  A typed id with no catalog row is a candidate when its endpoint and key resolve; it has no catalog class (it shows as its own unclassified class) and runs at the policy's reasoning effort.  When it is reached by in-set failover it runs at the run's effort, which may be the first pick's recommended effort.  Retired catalog ids in a saved set are never served and show under "No Longer Offered".
- **Red rules.**  Red never draws the model Green drew in the same run when the set has another choice; a fallback reviewer is never the proposer; an exhausted Red chain is unavailable and the opening is held for a human; Code CLI primaries keep their no-failover rule; budget downgrade rules are unchanged.  Outside a run (manual retry, approval-time re-review) Red never reviews as the proposer even when the Red set holds only that model: it fails closed to a human.  Inside a run the same rule holds (lead decision D1, which replaced the ST-4589 edge): if the Red set holds only the model Green drew, the opening is held for a human, unless the owner put both teams on that one model (the owner's explicit same-model pairing).
- **Lesson pass and other non-run consumers.**  Under a Model Set the lesson runs on the decision's own proposer only when that model is still offered or in the owner's set, otherwise on the first servable set member, because a retired model would fail the call and one failed call ends the lesson batch for that pass.  Strategy tuning still prefers a concrete seat model; a set member is used only where the review used to fall back to local rules.
- **The Rotate Eligible Models dropdown entry is gone.**  The seat's Single Model | Model Set control carries that choice now.

**Merge with main (JET's #5525 custom model pool modes, ST-4700 run receipts, ST-4701 picker spend)**

JET's #5525 (live) uses the same policy fields and values (`llmRotationMode` / `redTeamRotationMode`, `random` / `thin-history`), so one definition of each is kept.  JET's rollout note (`docs/rollouts/2026-12-01-custom-model-pool-modes.md`) is left as history; these parts of it were replaced:

- 30 days of served counts on one account became all-time history of the owner's own successful calls, per team, by each model's own id (owner, Dec 2: "want all of ST's history").
- A pool with no method saved no longer keeps "Existing rotation (recent picks)": it runs as Favor less-used models, and that option is no longer offered on screen (owner, Dec 2: "favor less use models but that should be an option in settings of course").  What such accounts show is the owner's call in the team field rework.
- Named fallbacks under a pool: on main a pool seat with a named list went from its pick straight to that list (no other pool model was tried), and only a seat with no named list retried inside the pool.  Ruling 7 sets one order for both: the pool's other models first, then the named list; the branch's earlier "named list not used" is gone too.
- No backup pool beyond the chosen models (JET's "no broad implicit backup" and lead decision D2 agree).
- Both teams' stored sets holding only one same model: JET held Red; here Red reviews with that model, the owner's explicit same-model pairing (lead decision D1; the owner revision of 2026-07-07 in `docs/single-adversary-consolidation.md`).  This change of live behaviour needs the lead's acceptance before merge.
- A hand-typed id an OpenRouter key can route: JET left the seat with no model; here it is served as typed (lead decision D3).  This change of live behaviour needs the lead's acceptance before merge.
- A live controlled-experiment pin that forces Green onto Red's only line while Red draws from its own set: the pin serves and Red is held, as in JET's feasible-pair test.  Any other pin (Red-only, weights-only, expired or refused, or a Green pin on another line) keeps Green off Red's only line, as with no pin.
- "Random (equal odds)" is shown as "Equal odds".

ST-4700's run receipts and ST-4701's picker average are kept and follow this branch's rules: a usage row with status `error` is a failed attempt, not a call, and the picker no longer counts it as a run that model served (its cost stays in the model's failed-attempt figures); a call with no cost on record ($0 with tokens) is never summed as $0.  The run inspector (`/api/ops/runs`) now applies the receipts' finish rule: a row stamped with the run but written after the run finished that is not a late reply (a manual Red retry made later) is not the run's spend and shows apart as `afterRunCalls` / `afterRunCostUsd`; `uncostedCalls` counts the calls whose cost is not on record.  `test/st-4692-run-receipt-ops-agreement.test.ts` checks that both views describe one run the same way.

**The ledger**

- **Incremental rule.**  The spec's rule re-read every non-final row from the last 60 days on every pass (56 to 64 ms per pass on a synthetic 1,400-proposal database).  The sync instead selects rows by change signals: no ledger row yet, status moved, proposal still in flight, a graded decision case or a counterfactual row appeared, proposer unknown and under a day old (3.5 to 4 ms per pass).  The cost: a change to a settled proposal's JSON that does not move its status is picked up only by a full rescan (`full: true` or the backfill script).  Open outcomes are watched at any age, so a position held past 60 days still gets its result.
- **Attribution recovery.**  A missing proposer or reviewer is recovered only when the user's usage rows in the window from 5 s before the run started to 120 s after it finished name exactly one canonical model, for the same connected account, after the run window has closed.  Two or more candidates are never guessed, a recorded value is never overwritten, rule-written proposals (Risk-Exit, Sell-to-Fund, Synthetic Stop) are never inferred, and no reviewer is inferred for a proposal that carries no verdict.
- **Manual trades bucket.**  Proposals whose run id starts with `mobile:` or `chat:` were staged by the owner.  They are `manual`, have no Green model, and appear in a separate Manual Trades block, never as a model or class.  A Red review of a manual trade still counts for the reviewing Red class.
- **Last Red review only.**  A proposal can be reviewed more than once (in-run final-size review, approval-time re-review, manual retry) and keeps only its last reviewer and receipt.  The ledger stores that last review and does not invent earlier ones.
- **Outcome fields.**  `outcomeBasis` stays empty until something is graded or measured (an order still working is not a counterfactual).  Counterfactual fields are filled only for untraded openings (buy or short), side-signed so a positive value means the idea would have made money; a vetoed exit is never joined.  When a secondary source row disappears the values already on the ledger are kept.
- **The ledger survives a connected-account purge.**  Disconnecting a broker account deletes that account's proposals, fills, runs and audits; the ledger row stays and reads never join through those tables.  It is erased only with the user's account.
- **Audit payloads are never updated.**  Audit rows are hash-chained per user, so derived data goes into the new columns and tables only.

**Statistics**

- **Latency source cutover.**  From now on every successful Green and Red call writes `llm_usage.latency_ms`, and the audit is still written.  Per role, successes come from the usage rows from the first such row onward, and from the audit before it; failures always come from the audit, so no call is counted twice.  Our pre-October audit durations were time to first byte for many models, so our figure is labelled "Response Time (Ours)" and OpenRouter's full generation time is a separate "Generation Time (OpenRouter)" figure that never replaces ours.  OpenRouter's class figure is a request-weighted median of hourly percentiles, not a pooled percentile.
- **Scenario de-duplication in class hindsight scores.**  Repeat proposals or vetoes of one symbol and side within 7 days count once per deciding class, so one setup re-proposed every run does not dominate a class's score.  Raw counts and the number of repeats left out are still reported.  Class veto figures therefore will not match the per-model veto value exactly (that one de-duplicates user-wide from the audit).

**Decision memory**

- **Read-time hydration instead of re-embedding history.**  The richer card is laid over each retrieved chunk from SQLite, so every historical vector benefits at once with no embedding spend and no vector writes.  The new text layout and metadata are written going forward; the reindex script is there for when the owner wants the stored vectors themselves rebuilt.  An outcome measured after the retrieval's as-of stamp is not hydrated.
- **Fit-to-limit decision-case text.**  The document is built to fit the store limit with the outcome intact: free-text fields are capped in value order, grow when there is spare room, and the lowest-value tail fields shrink first.  The store limit and its date prefix are mirrored from `src/lib/vector-db.ts` (not exported there) and a test pins the mirror against that file's source.
- **Cards are larger.**  A typical card grows from about 650 to about 950 characters and the analog block cap stays at 6,000, so about 5 to 6 cards fit where up to 8 did.

**OpenRouter**

- **Only the user's own OpenRouter key is synced.**  The operator-funded failover key carries every tenant's traffic, so copying it under one user's scope would attribute other users' calls to that user.  For the owner the key is user-sourced, so nothing is lost.
- **Reconciliation includes embedding and rerank rows** from `rag_usage`, shown separately, because those bill through OpenRouter but are metered there; without them every embedding model would read as a pure gap.
- **BYOK cost applies to new rows only.**  Historical BYOK rows stay at or near $0; the reconciliation card shows the historical gap.  Totals that mix old and new rows will step up from the deploy date.

**Scope limits**

- **No CODEOWNERS-gated money-path file was touched.**  `src/lib/strategy-execution.ts` was deliberately left alone, so the approval-time final-size re-review still records no run id on its Red usage row, latency audit and failover audits.  The prior reviewer for that re-review is kept in memory in `src/lib/finalized-sizing-review.ts` so the sentinel guard can prefer it without a change to the gated file.
- **No iOS change.**  iOS decodes the seat models and the proposal's model fields as strings and ignores the new keys; Model Sets and class statistics are web only for now.

## 4. Verification State

<!-- VERIFY:PENDING -->

## 5. Next Steps & Blockers

**Operator steps after deploy.**

1. Ledger backfill: the first `syncModelDecisionLedger` call per user after deploy is a one-time synchronous backfill (about 0.3 s per 1,400 proposals in a synthetic benchmark), so this step is optional.  To pre-run it and see the split first: `scripts/ops/backfill-model-decision-ledger.ts --db <app.db>` (dry run; prints the recorded / inferred / manual / unknown split), then the same with `--apply`.  The script opens the database through the app's db module, which applies pending migrations, so point a pre-deploy dry run at a copy.
2. Decision memory reindex, off-hours and only with the owner's go-ahead: `NODE_OPTIONS="--conditions react-server" npx tsx scripts/ops/reindex-decision-memory.ts --db <app.db>` (dry run, prints how many documents would change), then `--apply` inside the app's secret context.  Expect nearly every one of the about 963 decision cases to change, because the layout changed; that is a one-time embedding cost under the existing embed budget.  The default `--limit` is 500, so two passes; the summary prints the `--since` value to resume from.  Read-time hydration already gives the richer cards without this step.
3. OpenRouter copy: `OPENROUTER_MANAGEMENT_KEY` (or `OPENROUTER_ADMIN_KEY`) must be present in the app's Infisical project for the sync to run.  It is an owner-supplied key; none was created.  Whether it is present there has not been checked.  Without it the card shows its empty state.  A sync started from the card stops after 45 s, so the first backfill may take several presses of Sync Now; each continues where the last stopped.
4. After deploy, confirm new `llm_usage` rows keep appearing: `recordLlmUsage` swallows errors, so a column mismatch would lose rows silently.

**Owner decisions still open.**

- How `gpt-4o` and the mini and nano ids map to classes (today: Terra and Luna, as the closest matched prior classes).
- iOS support for Model Sets and class statistics.
- Whether disconnecting a broker account should also keep its timing audits and policy history, as the ledger now is kept.
- Whether to restate historical cost from OpenRouter (the July estimate era and the BYOK rows), labelled as restated.

**Follow-up work not built.**

- Pass the proposal's run id on the approval-time final-size Red re-review in `src/lib/strategy-execution.ts` (CODEOWNERS; a human merge).  `RedTeamReviewOptions.runId` is already optional.
- A periodic full ledger rescan (the script or a scheduled `full: true` call), to pick up JSON-only edits on settled proposals.
- An index on `llm_usage (user_id, context, model)` if the thin-history count grows slow; today it reads the user's rows through the `(user_id, created_at)` index once per rotating seat per run.
- Export the vector store limit and date prefix from `src/lib/vector-db.ts` so `socratic-memory.ts` stops mirroring them.
- Playwright baselines for the By Class drawer, the admin class table, the Model Set editor and the OpenRouter Reconciliation card.  None of these screens has been opened in a browser.
- Approval card wording: it still says "configured to rotate" and "rotation pick" rather than "Model Set" (pinned by `test/approval-card-fallback-receipt.test.ts`).
- Owner ruling 7's last case: when no chosen model can run at all (no key, no route), start the chain at the named fallbacks instead of stopping the run (Green) or holding the opening (Red).
- Owner ruling 7's receipts: the run record and the per-run ops view should say whether the model that served was a chosen model or a named fallback.
- Export one counterfactual side-sign helper from `src/lib/performance.ts` instead of repeating the two-line rule in the ledger.
- Store every Red review as its own ledger event, not only the last.
- A finer OpenRouter seat match by canonical model, to recover hours that are mixed at class level (for example Carbon as Green and Neon as Red in one hour, or HyDE traffic on a Luna-class model).
- From the audit's ranked recommendations (section 8): per-trade analogs for Red from the ledger; each class's own graded record and calibration in the prompt; evidence citations in both schemas; thesis-aware filings queries with a reserved candidate share; fixed-arm comparison of sets on identical candidates; one-month and three-month grading; grading expired, withdrawn and not-placed proposals; full macro values every call and counterexamples exempt from the soft archive; seeded picks so a set's draw can be replayed.

### Integration And Review Follow-Ups

<!-- FOLLOWUPS:PENDING -->

Seen as not yet in the tree when this note was written:

- A fifth ledger attribution value `system` for proposals the app's own rules wrote (Risk-Exit, Sell-to-Fund, Synthetic Stop); today they are `unknown`.
- A narrower skip in the lesson pass: today an undefined lesson is reported as `no_llm_key` and ends that pass's batch, so under whole-pool rotation a decision whose proposer is no longer offered can hold up later decisions.
- A guarded periodic call to `syncOpenRouterRecords` from the outcome maturation pass; today the copy refreshes only when an admin opens `/admin/llm-usage` or presses Sync Now.
- Raising the analog block cap (`ANALOG_BLOCK_MAX_CHARS`, 6,000) so 8 of the richer cards still fit.

## 6. Zero-Code Findings

From the audit (tables and method in `docs/reports/2026-11-29-llm-model-records-audit.md`):

- **Cost history is complete.**  Every Green and Red call since Jun 23 has a cost row: $110.22 Green, $52.59 Red, $190.70 across every context.
- **Timing was not.**  It lived only in the `llm_call_latency` audit, with holes for Green before Jul 6, Red from Jul 13 to Aug 30, and every failed call.  `latency_ms` and `status` were empty on all 11,049 usage rows.  OpenRouter's hourly records recover timing for 229 of 249 OpenRouter-routed Red calls in the Jul 13 to Aug 30 gap.
- **Our July to September timings were time to first byte for many models**, against OpenRouter's full generation time (Grok Build 0.9 s against 43 s, DeepSeek Pro 3.4 s against 71 s).  From October the two agree.
- **Red latency has been invisible on the stats page since Aug 31.**  Red writes its latency under step `red` and the reader accepted only `bull` and `bear`, so 431 good Red samples were stored and never shown.
- **BYOK calls were recorded at the fee, not the charge.**  2,333 query-expansion rows and 60 Green and Red rows are stored at $0; November shows $4.02 in our ledger against $11.98 at OpenRouter.  July was overstated instead (price-table estimates, $49.53 against $35.26 billed).
- **Vetoes had no decision rows.**  None of the 328 Red vetoes before Nov 24 has one; joining each proposal to its counterfactual by run and symbol recovers hindsight for 214 matured vetoes.  Across them Red was right 43.5% of the time and the vetoed ideas returned +0.75% on average over five trading days; 113 filled trades carry a half approval that no statistic read.
- **One model, many names.**  68 Green and 57 Red spellings for about 24 classes.
- **194 early proposals carry no proposing model**; the audit pinned 144 to exactly one model from the run's own cost rows.  The ledger's stricter rules (same account, rule-written trades excluded) may change that count; the backfill dry run will show it.
- **Rotation ran from Jul 8 to Oct 15** and the seats have been fixed since, so the last 30 days hold three models only and no offered OpenAI, Anthropic, Google, Mistral, DeepSeek, Kimi or Grok model has run in that window.
