# Runbook: Inspecting Production Runs Without A Browser

## Why This Exists

Agents cannot log in to the website.  They reach production through token-gated, read-only ops routes.  This runbook shows how to list recent strategy runs, open one run, read every LLM failure with its specific message, and read model performance.  It covers ST-4692 (owner request, November 30, 2026: "make sure it is easy for agents to inspect how runs are going or how they have performed with all specific error messages").

Every time in these responses is ISO 8601 UTC.  Convert to America/Chicago, 12-hour time, when you write to the owner.

## Where The Token Comes From

- The ops GET routes except account-activity and fill-reconcile accept `OPS_READ_TOKEN`.  Every ops route accepts `OPS_DIAGNOSTIC_TOKEN`.
- `OPS_READ_TOKEN` is in Infisical: project `socratic-trade`, environment `prod`, path `/` (set December 2, 2026, ST-4712).  Production accepts it (checked December 8, 2026: the read routes answer 200 with it, and account-activity refuses it with 401).  No agent read route for it exists yet (only the app reads that project root); until the owner picks one, an agent that cannot read it uses `OPS_DIAGNOSTIC_TOKEN`.
- `OPS_DIAGNOSTIC_TOKEN` also opens the control routes (account control, high-water-mark recompute, fill reconcile).  Use it only for reads here.
- Get the value from your own secret store (Infisical, or Cursor Cloud Secrets as a Runtime Secret).  Never print it, paste it into chat, or put it on a command line.  Never mint a new token.
- `ADMIN_REINDEX_TOKEN` is not a fallback.

The scripts read the token from the environment and hand it to curl on standard input, so it never appears in a process list or a shell history.

### Routes That Stay On The Diagnostic Token

Two GET routes still accept only `OPS_DIAGNOSTIC_TOKEN`, by decision, not by oversight.

- `GET /api/ops/account-activity` makes a live broker call on every request: it reads the account's non-trade ledger from the broker.
- `GET /api/ops/fill-reconcile` (the dry run) shares one handler and one token check with the `POST`, which runs per-order broker lookups and books fills.  The dry run itself makes no broker lookup, but it builds the account's broker gateway.  The spec moved only the snapshot and performance routes to the read token.

Use these two only when the read routes cannot answer the question.

The read token does not mean "never leaves the app".  By default the read routes read only the app's own records, but two opt-in parameters on them make outside calls:

- `GET /api/ops/snapshot?orders=1` (or `ordersDetail=1`) reads each account's order list from its broker.
- `GET /api/ops/performance?marks=live` fetches one batch of live market-data prices to mark open positions.

Leave both off unless the question needs live broker or market data.

## The Scripts

```bash
# Recent runs (default: the last 48 hours, newest first, 20 runs)
bash scripts/fetch-prod-ops-runs.sh runs
bash scripts/fetch-prod-ops-runs.sh runs --account "Roth IRA" --status failed --since 2026-11-30T14:00:00Z --limit 50

# One run in full
bash scripts/fetch-prod-ops-runs.sh run <runId>

# Every LLM failure in a window, grouped
bash scripts/fetch-prod-ops-runs.sh errors --since 2026-11-29T00:00:00Z --context red-team

# Model performance
bash scripts/fetch-prod-ops-runs.sh model-stats --days 30
bash scripts/fetch-prod-ops-runs.sh llm-stats --role red

# The older snapshot and performance rollups
bash scripts/fetch-prod-ops-snapshot.sh
bash scripts/fetch-prod-ops-performance.sh

# The same scripts through npm
npm run ops:runs -- run <runId>
npm run ops:snapshot
npm run ops:performance
```

- `OPS_BASE_URL` overrides the production base URL.  Plain http is refused except for localhost.
- `OPS_OUT=FILE` writes the body to a file.  `OPS_RAW=1` prints it without pretty-printing.
- Output is pretty-printed with `jq`, else `python3 -m json.tool`.  A body that is not JSON prints as it came.
- A non-2xx answer prints the HTTP status and the response body to stderr and exits 1.  A usage error exits 2.
- Flag to parameter: `--user` is `userId`, `--days` is `sinceDays`, `--account` is `account`, `--status` is `status`, `--since` and `--until` are `since` and `until`, `--limit` is `limit`, `--context`, `--model` and `--kind` keep their names, and `--role` is `role`.
- The scripts start curl with `-q`, so your own `~/.curlrc` is not read.  A `verbose` or `trace` line there would otherwise print or log the token header.

For a filtered list of runs, use `fetch-prod-ops-runs.sh runs`.  The snapshot script also sends `OPS_SNAPSHOT_ACCOUNT`, `OPS_SNAPSHOT_STATUS` and `OPS_SNAPSHOT_SINCE` as `account`, `status` and `since`, to narrow `recentRuns`.  The snapshot route applies them, and a malformed filter answers 400.  The snapshot's top-level `recentRunsFilters` echoes the filters it used, and it is `{}` when it used none.  The script prints a warning on stderr when you set a filter and the echo is empty: that means the server you reached predates the filters, so `recentRuns` is not filtered.

## What Each Route Returns

The four routes below are new in ST-4692.  The field names are those of the payload types in `src/lib/ops-runs.ts`.  If a live response differs, trust the response and fix this page.  The JSON fragments are illustrative, not real data.

The runs and llm-errors routes answer `ok: true`, the payload's fields, and `buildMeta` (`cacheHit`, `cacheTtlSeconds`).  A refused or malformed request answers `{ "ok": false, "error": "..." }` with status 401, 400 or 404.  Payloads are cached for 30 seconds, and the detail of a finished run for 5 minutes.

### `GET /api/ops/runs` (List Mode)

Parameters: `userId` (default every user), `account` (id or label), `status` (comma list), `origin`, `since` and `until` (ISO; default the last 48 hours; the span is capped at 31 days), `limit` (1 to 100, default 20).  An `account` that matches no connected account answers 404.

Top-level fields:

- `mode` (`"list"`), `generatedAt`, `filters` and `warnings`.
- `window`: `since`, `until`, and `clamped` (true when the span was cut to 31 days).
- `runs`: newest first.
- `truncated`: an object.  `runs` is true when `limit` cut the list.  `audits`, `usage` and `proposals` are true when a row cap cut what the run summaries were built from.

Each entry of `runs`:

- `id`, `userId`, `connectedAccountId`, `accountLabel`, `origin`, `ownerInstance`, `startedAt`, `finishedAt`, `durationMs`, `status`, `summary` (redacted, HTML stripped, capped).  A completed or failed run's summary ends with its model notes, each after a two-space gap: "Usage budget: ..." sentences (a budget downgrade applied, or withheld so Red keeps a reviewer) and, when the Green call kept no proposal, "Green Team: ..." lines from the Green receipt.  The structured form (`modelNotes`, `downgradeWithheld`) is in the `strategy_run` audit.
- `proposals`: counts by final status: `total`, `proposed`, `heldForHuman`, `placed`, `filled`, `blocked`, `rejectedByRed`, `rejectedByBroker`, `expired`, `other`, and `byStatus` (the raw status counts).  A Red rejection is stored as a `rejected_by_red_team` row and counts once, in `rejectedByRed`; a rejection whose row was never written (the insert is best-effort) is added from its `proposal_rejected_by_red_team` audit.
- `llm.green`: `triedModels` (in order), `servedModel`, `attempts`, `failovers`, `lastStatus` and `servedFrom`.  `servedFrom` is `"chosen"` (one of the team's chosen models served) or `"named-fallback"` (a named fallback served), read from the completed Green `llm_step`, else from the stored proposals.  It is absent, not null, when unknown, and for a team on a single model.
- `llm.red`: `reviews`, `verdicts` (`approve`, `approveAtHalf`, `reject`, `unavailable`), `failovers`, `selfReviewSkips`, `models` and `servedFrom`.  `servedFrom` is `{ chosen, namedFallback }`, counts of reviews that a chosen model or a named fallback served, and is absent when both are 0.  `selfReviewSkips` counts every `red_team_self_review_skipped` audit; since the Dec 2 rulings that audit is written whenever any reviewer was skipped as the proposer's own model line, even when the review then served, so the count is higher than before.
- `llm.calls`, `llm.failedAttempts`, `llm.costUsd` and `llm.lateCostUsd`, from the run's `llm_usage` rows, late rows included.  They follow the run receipts' finish rule: a row stamped with the run but written after the run finished, that is not a late reply (`strategy-late`, `red-team-late`), is a manual Red retry made later and is not the run's spend.
- `llm.uncostedCalls`: rows counted in `calls` that are not failed attempts and whose cost is not on record (no cost, or $0 although tokens were used).  When it is above 0, `costUsd` is a floor, not the whole cost.
- `llm.afterRunCalls` and `llm.afterRunCostUsd`: the rows left out by the finish rule, shown so they are never silently dropped.
- `llm.phaseReached`: `{ step, status, model, at }`, the last LLM step recorded for the run, or null.
- `firstError`: `{ at, source, kind, model, httpStatus, message }`, or null.

```json
{
  "ok": true,
  "mode": "list",
  "runs": [
    {
      "id": "<runId>",
      "status": "failed",
      "summary": "Green Team proposal failed using OpenRouter <model>: ...",
      "llm": { "phaseReached": { "step": "bull", "status": "failed", "model": "<model>", "at": "2026-11-30T15:02:11.000Z" } },
      "firstError": {
        "at": "2026-11-30T15:02:11.000Z",
        "source": "audit",
        "kind": "strategy_llm_failover",
        "model": "<model>",
        "httpStatus": 402,
        "message": "[provider detail: HTTP 402; ...; message \"...\"]"
      }
    }
  ],
  "truncated": { "runs": false, "audits": false, "usage": false, "proposals": false }
}
```

### `GET /api/ops/runs?runId=<id>` (Detail Mode)

Other filters are ignored.  An unknown run id answers 404.

Top-level fields: `mode` (`"detail"`), `generatedAt`, `run`, `errors`, `timeline`, `llmCalls`, `proposals`, `truncated` and `warnings`.

- `run`: the same object as one entry of `runs` in list mode.  So the status is `.run.status`, the first error is `.run.firstError`, and the furthest step is `.run.llm.phaseReached`.
- `errors`: every error found in the run, each `{ at, source, kind, seat, model, httpStatus, message }`.  `source` is `audit`, `llm_usage`, `run` or `proposal`.  Read this first.
- `timeline`: every audit row of the run, oldest first, each `{ at, kind, fields }`.  `fields` is the payload with strings redacted and capped, nested objects flattened one level, and arrays capped at 20 items.  `fieldsTruncated: true` marks a row whose fields were cut.  It never carries prompt text or a field named like a credential.
- `llmCalls`: the run's `llm_usage` rows: `createdAt`, `context`, `seat`, `model`, `servedModel`, `status`, `latencyMs`, `costUsd`, `costSource` (`billed`, else an estimate), `tokensIn`, `tokensOut`, `attemptIndex`, `selectionMode`, `reasoningEffort` and `providerRequestId`.
- `proposals`: each proposal of the run: `id`, `source`, `createdAt`, `symbol`, `side`, `status`, `thesisTag`, `proposedByModel`, `reviewedByModel`, `redVerdict`, `greenServedByFallback`, `holdReason`, `humanReviewReasons`, `modelSelection`, `errorMessage` and `ledger`.  `source` is `trade_proposals` for a stored row, or `audit` for a Red rejection whose row was never written (paired with stored rejections by symbol and side, so a rejection is listed once).
  - `redVerdict` is `{ verdict, reason, model, failureKind, trigger, overridden, humanOverrideApplied }`.  `verdict` is `approve`, `approve-at-half`, `reject`, `unavailable` or `not-reviewed`.
  - `modelSelection.green` and `modelSelection.red` carry `mode`, `set`, `effort`, `failoverFrom`, `attempt`, `ownerSet`, `ownerExplicitSameModel`, `sameModelFallback`, `demotedForFailures` and `unavailable` (`{ reason, message }`, or null), and the skip receipts added in ST-4692's Dec 2 round, so no skip is silent:
    - `servedFrom`: `"chosen"`, `"named-fallback"` or null (a single model, or nothing served).
    - `sameModelFallback` (Red, ST-4722): no independent reviewer could serve, so the review ran on the proposer's own model line as a last resort.  `ownerExplicitSameModel` is the other case, where the owner put both teams on one model.
    - `unservableMembers`: chosen models that could not run or were left out, each `{ model, reason }`.  Reasons include "no API key", "not offered for this API key", "not available on this route", "could not be resolved", "cooling down after an access error", "no longer offered", "same model line as the proposer" (Red), "same model line the Red Team reviews with" (Green) and "not tried: a run tries at most 12 other chosen models".
    - `skippedFallbacks`: named fallback entries passed over, each `{ model, reason }`.  A blank entry shows as `(blank)` and an old setting as `(old entry)`.  Reasons include "one of the chosen models", "same model line as the proposer", "no API key", "not available on this route", "could not be resolved", "provider paused after a rate or quota error", "not used after a Code CLI model", "listed more than once" and "budget downgrade not used: same model line as the proposer".  It is recorded even when the call served.
    - `coolingMembers` (members paused after an OpenRouter 403 or 404) and `coolingFailOpen` (every member was paused, so the draw used them anyway).
    - `historyUnavailable`: "Favor less-used models" could not read history and drew with equal odds.
    - `setTruncated`: a list was cut (20 notes per list, a model id cut to 64 characters, a reason to 80).
    - Each list is present only when non-empty.  In the ops view the lists are always arrays and the flags always booleans.
  - `ledger` holds the decision ledger's outcome fields when a ledger row exists.
- `truncated`: `{ timeline, llmCalls, proposals, errors }`, each true when its cap was hit.  The caps are 2,000 timeline rows, 500 calls, 200 proposals and 500 errors.

### `GET /api/ops/llm-errors`

Every LLM failure in a window, grouped.  Parameters: `since` (default 24 hours ago), `until` (default now; the span is capped at 31 days), `userId`, `context` (strategy, red-team, outcome-postmortem, rag-hyde, framework-review, tuning, chat and others), `model`, `kind`.

- Sources: the failure audit kinds in the glossary below, and `llm_usage` rows whose status is set and is not `success`.  The rare failure kinds are read first, then the `llm_usage` failures, then the kinds written for most calls or steps (`llm_step`, `llm_late_response`, and `llm_call_latency` last).  Each read takes a share of the 20,000-row cap, and a share one read leaves unused carries to the next, so a flood of one kind cannot starve a rarer one.
- Top-level fields: `generatedAt`, `window`, `filters`, `groups`, `totals`, `rowsRead`, `truncatedSources`, `truncated` and `warnings`.
  - `rowsRead` counts every row examined, failures or not.  With `userId`, it also counts other users' failed `llm_usage` rows, which are read and then dropped.
  - `truncatedSources` names each source whose read was cut: an audit kind, or `llm_usage`.
  - `truncated` is one boolean: true when any source was cut, or when there were more than 500 groups.
  - When `truncatedSources` names a kind, older failures of that kind are missing.  Narrow `since` and `until`, or add `userId`, and ask again.
- Each group is keyed by `context` (or `seat`), `model`, `errorKind` and `httpStatus`.  It also has `count`, `firstAt`, `lastAt`, `sources` (receipt counts by audit kind or `llm_usage`; one failure can leave several receipts), `sampleRunIds` (up to 5) and `messages` (up to 5 distinct messages, newest first, redacted and capped).
- `totals` is `{ receipts, byContext, byModel }`.

### `GET /api/ops/model-stats` And `GET /api/ops/llm-stats`

These two return the report itself, with no `ok` field.

- `/api/ops/model-stats?userId=&sinceDays=0|30|90` returns what the console's model stats page reads (`/api/llm-usage/model-stats`) for that user.  With one user, `userId` may be left out.  With several, leaving it out answers 400 with `{ error, userIds }`.  An unknown `userId` answers 404 with the same shape.
- `/api/ops/llm-stats?role=all|green|red` returns what the admin LLM stats page reads (`/api/admin/llm-stats`).  The route also takes `userId` and `sinceIso`.  The script does not pass them; use curl with the same stdin config if you need them.

### `GET /api/ops/snapshot` (Existing)

Per user: accounts, `recentRuns` and `recentAudit`.  Since ST-4692:

- `recentRuns[].summary` is HTML-stripped, redacted, one line and capped at 2,000 characters.
- `recentRuns` can be narrowed by `account` (id or label), `status` (comma list) and `since` (ISO).  A malformed filter answers 400.  The top-level `recentRunsFilters` echoes the filters the server applied, and is `{}` when it applied none.  If you asked for a filter and the echo is empty, the list is not filtered.  A filtered snapshot is cached apart from an unfiltered one.  `recentRunsTruncated` says the `runs` cap cut the list.
- With `account` or `status`, the server never looks back more than 31 days, the same cap `/api/ops/runs` has.  With no `since`, or a `since` older than that, it uses a floor of 31 days ago, rounded up to the hour, and the echo shows that `since`.  For older runs, use `/api/ops/runs` with a `since` and `until` window.
- `recentAudit` includes the LLM and Red Team kinds in the glossary, each `detail` keeping model, from and to, `httpStatus`, `providerDetail`, `errorMessage`, `cause`, `timedOut`, `timeoutMs`, `triedModels`, `phase` and `reason` when recorded.  `llm_step` rows appear only when failed or fallback, from the last 7 days.  The `strategy_run` detail ends with a summary of its LLM steps, and a failed run's detail adds `phase`, `errorName`, `cause` and `stackHead` when recorded.  Model reply text (`textSnippet`) never appears in the snapshot.  `recentAuditTruncated` says the `audit` cap cut the list.

### `GET /api/ops/performance` (Existing)

Realized and unrealized P&L, trade and round-trip stats, the Red Team scorecard, model attribution and the proposal funnel.  See `docs/runbooks/ops-performance-endpoint.md`.

## How To Explain A Bad Run

Work in this order.  Stop when you have the cause.

1. **Errors.**  Run `bash scripts/fetch-prod-ops-runs.sh run <runId>` and read the top-level `errors`.  The first entry is usually the cause.  `httpStatus` and `message` carry the provider's own text when it was recorded.  `run.firstError` (in list mode, each run's `firstError`) is the first error of the run, without its seat.  It usually matches the first entry of `errors`.
2. **Timeline.**  Read `timeline` oldest first.  Find the last `llm_step`, or read `run.llm.phaseReached`, to see how far the run got.  Follow `strategy_llm_failover` and `red_team_llm_failover` rows to see which models were tried and why each was left.  An `llm_fallback_skipped` row names a model that was never tried, and why.  A `llm_provider_cooldown_set` row means a provider was paused for later calls too.
3. **Proposals.**  Read `proposals` for what the run produced: the Red verdict and its reason, `holdReason`, `humanReviewReasons`, and the `modelSelection` receipts (which model served each seat, and why a seat had none).

Common patterns:

- `strategy_run_crashed` with reason `process_restarted_mid_run` and no `llm_step` means the process restarted (usually a deploy) before any LLM call.  Nothing in the run itself failed.
- A summary of "strategy gather timeout" means the data-gathering phase ran out of time before Green was called.
- A Red outage on an opening (buy or short) holds the proposal for a human.  The reason is in `strategy_red_team_unavailable` and on the proposal's Red verdict.
- An HTTP 402, or "credits" or "billing" in the provider text, is a billing problem with the provider or OpenRouter, not a code bug.
- "TypeError" or a short minified message such as "k.warnings is not iterable" is an app bug, not a provider error.

## Glossary

### Run-Scoped Audit Kinds

| Kind | What it records |
| --- | --- |
| `strategy_run` | The run's final record: status, summary, proposals and `llmSteps`.  A failed run may also carry `errorName`, `phase`, `cause` (the error in one line) and `stackHead`. |
| `strategy_run_crashed` | The restart sweep marked a still-running run failed.  `reason` says why, for example `process_restarted_mid_run`.  The sweep does not record the run's last LLM step yet: find it in the run's `timeline`, or in `run.llm.phaseReached`. |
| `llm_step` | One Green step state: `started`, `completed`, `skipped`, `fallback` or `failed`, with provider, model, `finishReason`, `truncated`, `completionTokens` and `reason`.  A `completed` step that carries a `reason` (an unparseable reply) counts as an error. |
| `llm_call_latency` | The outcome of every Green and Red call: `durationMs`, `ok`, `status` (HTTP) and `error`, plus `retryAfter` and `providerRequestId` when the failed response had them. |
| `llm_late_response` | A reply that arrived after the soft timeout.  `ok`, `status`, `error` and, when recorded, `providerDetail` say how it ended. |
| `strategy_llm_failover` | Green moved to its next model.  The hop carries `httpStatus` and `providerDetail`, or a `reason` code.  When recorded: `errorMessage` for `transport_or_timeout`; `finishReason`, `completionTokens`, `reasoningTokens` and `servedModel` for `empty_response`; `bodySnippet` for `malformed_response`; and `providerRequestId` and `retryAfter`.  A receipt with `action: "skip"` names a fallback that could not be used at all. |
| `red_team_llm_failover` | Red moved to its next reviewer, with `httpStatus` or a `reason` code, and `providerDetail`, `errorMessage`, `providerRequestId` and `retryAfter` when recorded. |
| `strategy_red_team_unavailable` | Red could not review a proposal: `reason`, `failureKind` and `heldForHuman`, and when recorded `triedModels`, the last model, provider and `httpStatus`, `cause`, `timedOut` and `billing`. |
| `proposal_rejected_by_red_team` | Red vetoed a proposal: `reason` and the reviewing `model`. |
| `red_team_approved_at_half` | Red approved a proposal at half size. |
| `red_team_self_review_skipped` | A Red reviewer was skipped because it is the proposer's own model line.  Written whenever any reviewer was skipped, also when the review then served: `proposerModel`, `primarySkipped`, `reviewMovedPastPrimary` and `skipped`.  The same skips are on the Red receipt's `skippedFallbacks`. |
| `red_team_rereview_after_broker_minimum` | Red re-reviewed a proposal at its final size after a broker-minimum bump: `verdict`, `available`, `model`, the notionals, `ownerApprovalRequired` and `ownerApprovalReason`.  A run writes it with `runId`; approval-time execution writes it with `proposalId` and `action: "approval"`, so only the run's row reaches a run's timeline.  When `available` is false, the run's row also carries the review's diagnostics when recorded: `triedModels`, the last model, `provider`, `httpStatus`, `providerDetail`, `errorName`, `errorMessage`, `timedOut`, `timeoutMs`, `billing` and `cause`.  The approval-time row records no diagnostics yet.  A row with `available` false is an error: it is listed in the run's `errors` and is an llm-errors source, grouped as `billing`, `http_error`, `timeout` or `unavailable`, and its message leads with `ownerApprovalReason`, after the error name when one was recorded.  A row with `available` true is not an error.  It also appears in the snapshot's `recentAudit`. |
| `llm_provider_cooldown_set` | A provider lane was paused: `kind` (`billing`, 60 minutes, or `transient`, 5 minutes), `until`, `httpStatus`, `model` and, when recorded, `providerDetail`. |
| `llm_provider_cooldown_skip` | A call skipped a provider that was cooling down. |
| `llm_provider_cooldown_exhausted` | Every provider for a step was cooling down. |
| `model_rotation_pick` | Which chosen model a team drew, or why none could (`empty_pool`, `availability_unavailable`, `model_set_unservable`).  Also records `startedAtNamedFallback` and `servedFrom: "named-fallback"` when no chosen model could start and the chain began at the named fallbacks, and `skippedFallbacks`, `coolingFailOpen`, `historyUnavailable` and `setTruncated`.  A `seat_unavailable` row adds `skippedFallbacks`. |
| `policy_model_entries_dropped` | A settings save (web or phone) left model-list entries out: `fields`, `dropped` (up to 40 items `{ field, entry, reason }`, with `reason` `legacy_entry` or `duplicate`) and `total`.  Not in the snapshot's `recentAudit` kinds or an llm-errors source yet. |
| `usage_budget_enforced` | A usage budget refused or trimmed work. |
| `rag_hyde_failed` | The retrieval helper's LLM call failed.  When recorded: `providerDetail`, `provider`, `model`, `kind` (`http`, `timeout`, `parse`, `network` or `other`) and `runId`. |
| `rag_hyde_skipped` | The retrieval helper skipped its LLM rewrite without a call: `reason` (`no_key` or `over_budget`), and `provider`, `model` and `runId` when known.  Not an error (written from ST-4692 on). |
| `socratic_lessons_skipped` | The lesson pass skipped decisions; `reason` says why.  For `llm_error`, `httpStatus` and `detail` when recorded. |
| `strategy_bull_unparseable` | Green replied with text that could not be parsed into proposals: `provider`, `model`, `finishReason` and `textSnippet` (written from ST-4692 on). |
| `llm_side_call_failed` | A background LLM job failed (framework review, the scheduled auto-tune, post-mortem, the tune screen): `job`, `context`, `model`, `provider`, `httpStatus`, `kind` and `detail`, and `runId` when known (written from ST-4692 on).  Proposal revalidation is owner-gated code, so its capture lands in a separate follow-up PR; until then a revalidation failure reaches the server log only. |
| `llm_fallback_skipped` | A fallback or Model Set member was passed over without a call, once per run per model: `seat`, `model`, `step` and `reason`: `no_key` (no key resolves for its provider) or `route_unavailable` (its route is not ready).  The names `over_budget` and `cooling` are reserved, but no skip of either kind is recorded yet.  Not an error, but it explains why a model you expected was never tried (written from ST-4692 on). |
| `openrouter_slug_cooldown_set` | An OpenRouter model slug was put on cooldown, so a Model Set stops drawing it for a while: `model`, `status` (the HTTP status), `until`, `scope` (`user` for this user only, `catalog` for everyone) and, when recorded, `providerDetail`.  It carries a `runId` only when it was set during a run, and only then appears in that run's timeline, where its HTTP `status` (400 or more) also lists it in the run's `errors`.  It also appears in the snapshot's `recentAudit`.  It is not an llm-errors source (written from ST-4692 on). |

### Error Fields

These fields are added to audit rows written from ST-4692 on, when the failure had them.  Older rows do not have them.  The routes redact and cap every one before they return it.

| Field | Meaning |
| --- | --- |
| `providerDetail` | The provider's own error text: HTTP status, provider code, upstream provider and message, at most 500 characters. |
| `errorMessage` | A thrown error, as its name, message and cause code, for example `TypeError: fetch failed (UND_ERR_CONNECT_TIMEOUT)`. |
| `cause` | The cause the error carried: a code, or a code and message. |
| `timedOut`, `timeoutMs` | Which of our own timeouts fired (`soft` or `hard`), and after how many milliseconds. |
| `httpStatus` | The provider's HTTP status. |
| `billing` | True when the failure was HTTP 402 or a credit or billing message.  Groups as `billing` in llm-errors. |
| `bodySnippet` | The start of a malformed response body, at most 300 characters, never prompt text. |
| `textSnippet` | The start of an unparseable Green reply, at most 300 characters.  Shown in a run's `errors` and `timeline`, never in the snapshot. |
| `finishReason`, `completionTokens`, `reasoningTokens`, `servedModel` | What an empty reply said about itself: why it stopped, how many tokens it used, and which model served it. |
| `providerRequestId`, `retryAfter` | The provider's request id and its retry hint, for a support ticket or a backoff. |
| `triedModels` | The models a Red review tried, in order. |
| `errorName`, `phase`, `stackHead` | A failed run's error name, the phase it reached (gather, green, red, sizing, placement), and the first stack frames, file names only. |

In a run's `errors` and in llm-errors `messages`, these fields are joined into one message: the phase and error name first, then the reason, the error text, `providerDetail`, `cause: ...`, which timeout fired, `tried: ...`, `at: ...` (the stack head) and `body: ...`.

### Failover Reason Codes

| Code | Meaning |
| --- | --- |
| (an `httpStatus`) | The provider answered with an HTTP error.  `providerDetail` carries its own text when recorded. |
| `malformed_response` | The reply body was not valid JSON. |
| `empty_response` | The reply had no text. |
| `empty_truncated_response` | The reply was cut at the output cap before any text (Green). |
| `ambiguous_verdict`, `unparseable_response`, `malformed_verdict` | Red's reply had no single usable verdict. |
| `transport_or_timeout` | The call failed in transit or timed out.  From ST-4692 on, `errorMessage` says how. |
| `model_unavailable`, `code_cli_unavailable` | A configured fallback cannot be used at all (Green skip receipt). |

### LLM Usage Status

`llm_usage.status` is `success`, `error`, `timeout` or `canceled`.  Rows written before the status was recorded have none, and the statistics count those as successes.  So failure counts from older history are too low.

### Red Team Failure Kinds

`failureKind` on a Red verdict or on `strategy_red_team_unavailable`:

- `not_configured`: no usable Red model, including a seat with no independent reviewer.
- `timeout`: the review ran out of time.
- `provider_error`: the provider answered with an error.  A billing failure (HTTP 402, or credits or billing in the provider text) may show as `provider_error`.  Look for `billing: true` or read the provider text.
- `rate_limited`: HTTP 429.
- `malformed_response`: no usable verdict came back.

## Red Hold Reasons

When Red cannot review, an opening (buy or short) is always held for a human.  An exit (sell or cover) proceeds by default, because blocking a risk-reducing order is itself a risk.  An account that sets `deRiskExitsOnAdversaryUnavailable` to false holds exits too.

Why a Red seat had no model (`modelSelection.red.unavailable.reason`):

- `only_proposer`: the chosen models hold no model line other than the proposer's.
- `others_unservable`: the chosen models hold other lines, but none can be served right now (no key, not offered for this key, not on this route).
- `no_servable_member`: no chosen model can be served at all.

Every one of these holds only after Red's named fallback models were tried first (owner ruling 7, Dec 2, 2026): a named fallback on the proposer's model line is skipped with the reason "same model line as the proposer", unless the owner explicitly put one model on both teams, and each skip is on the Red receipt's `skippedFallbacks`.  The hold sentence names the named fallbacks that could not review, and when the chosen reviewer has no key it also names the named fallbacks that were not tried.
- `no_eligible_model`: a seat drawing from every offered model found none it may use.

These keep `failureKind` as `not_configured`, so the proposal is still routed to a human.  When the run passes the seat's receipt, the stored hold note says "no independent reviewer".  A stored text may still say "not configured" (older rows, and any writer not yet passing the receipt); read `modelSelection.red.unavailable` to tell the two apart.

The proposal's `holdReason` code is `red_team_unavailable`, `funding_sell`, `policy_revert` or `other`.

## How To Read Model Performance

- `model-stats` has one row per model (`stats`) and one per model class (`classes`), with Green and Red numbers kept apart.  Owner-staged trades are under `manual`, rule-written proposals are counted in `systemRules`, and decisions with no recorded model are counted in `unattributed`.
  - Green: proposals, filled, vetoed and halved counts, then win rate, average return, alpha and total P&L over graded decisions, and counterfactual results for proposals that never traded.
  - Red: reviewed, approved, halved, rejected and unavailable counts, then how often a veto was right, how often a half-size saved money, and how approved trades did.
  - Class rows add calls, failed calls, late calls, cost and p50 and p90 latency.
  - `latencyAuditTruncated` true means the oldest latency samples are missing.
- `llm-stats` has three windows (`allTime`, `last90d`, `last30d`).  Each row is one model class: `calls`, `failedCalls`, `errorCalls`, `timeoutCalls`, `canceledCalls`, tokens, `billedCostUsd`, `estimatedCostUsd`, `latencyP50`, `latencyP95`, `latencyP99`, and the requested (`sourceModels`) and served (`servedModels`) model ids.
- Read rates with their sample sizes.  A win rate over five graded trades says little.

## Read-Only Queries Inside The Container

Prefer the routes.  Most agents have no shell on the production container, and the routes already bound their work.  If you do have a shell, the database is large (tens of gigabytes) and the trading process shares it.  A heavy query can stall live trading.

Rules:

1. Open the database read-only.
2. Filter on `kind` and a `created_at` window first.  `idx_audit_events_kind_created` serves `kind IN (...) AND created_at >= ? AND created_at < ?`.
3. Only then test `json_extract(payload, '$.runId')`.  Never run an unbounded `json_extract` scan over `audit_events`.
4. Always add a `LIMIT`.
5. Run `EXPLAIN QUERY PLAN` first.  If it says `SCAN audit_events` or `SCAN llm_usage`, stop and narrow the query.
6. Keep each query short.  A long read holds back the write-ahead log checkpoint.

I have not checked whether the `sqlite3` command-line tool is in the image.  `better-sqlite3` is, because the app uses it.  Run this from the app's root directory, so `require("better-sqlite3")` resolves and the default database path is right.  It reads one run's LLM receipts:

```bash
node -e '
const Database = require("better-sqlite3");
const dbPath = (process.env.DATABASE_URL || "file:./data/app.db").replace(/^file:/, "");
const db = new Database(dbPath, { readonly: true, fileMustExist: true });
db.pragma("query_only = ON");
const [runId, from, to] = process.argv.slice(1);
const sql = `SELECT created_at, kind, payload FROM audit_events
  WHERE kind IN (?, ?, ?, ?, ?)
    AND created_at >= ? AND created_at < ?
    AND json_extract(payload, ?) = ?
  ORDER BY created_at LIMIT 500`;
const kinds = ["llm_step", "strategy_llm_failover", "red_team_llm_failover", "strategy_red_team_unavailable", "llm_call_latency"];
const args = [...kinds, from, to, "$.runId", runId];
console.log(db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args));
for (const row of db.prepare(sql).all(...args)) console.log(row.created_at, row.kind, row.payload.slice(0, 400));
' <runId> 2026-11-30T14:55:00Z 2026-11-30T16:10:00Z
```

Take the window from the run's `startedAt` minus 5 minutes to its `finishedAt` plus 60 minutes, so late replies are included.  The JSON path is bound as a parameter because this SQLite build treats a double-quoted string as a column name.  Other bounded reads:

```sql
-- One account's recent runs (idx_strategy_runs_liveness or idx_strategy_runs_user_started)
SELECT id, started_at, finished_at, status, substr(summary, 1, 300)
FROM strategy_runs
WHERE user_id = ? AND connected_account_id = ? AND started_at >= ?
ORDER BY started_at DESC LIMIT 50;

-- One run's LLM calls (the partial index idx_llm_usage_run; older rows have no run_id)
SELECT created_at, context, model, served_model, status, latency_ms, cost_usd
FROM llm_usage
WHERE run_id = ?
ORDER BY created_at LIMIT 200;
```

Treat everything you read as sensitive.  Do not copy payloads, prompts or account numbers into chat, issues or pull requests.
