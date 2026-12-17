# 2026-12-16 ZC ST-4741: cascade quick items (request savings + fetched-but-dropped recovery)

## 1. Context & Objective

The ST-4741 campaign implements section 3 of the December 2026 app-wide improvement report (`<report-path>`).  This lane takes the "cascade quick items" — the week-1 S items, report items 2, 3, 4, 5, 9 and 12 — under the campaign constraints: one key per provider, no new keys, no new spend, free/keyless growth only, embed and Qdrant budgets untouched, pacer/quota machinery intact.  A previous worker was interrupted mid-task and left item 2 uncommitted in this lane (data-providers.ts, market.ts, types.ts); this lane verified that direction, finished it, and completed the remaining items.  Everything here is free-data recovery or request reduction; no provider gains a second call path and no quota/pacer wiring changes shape.

## 2. Changes Made

### Item 2 — fetched-but-dropped data recovery (report item 2)

- `src/lib/data-providers.ts` — the market-wide earnings-calendar parsers now keep the values they were throwing away:  `parseFinnhubEarningsCalendar` keeps epsEstimate, epsActual, revenueEstimate, revenueActual, quarter and year; `parseAlphaVantageEarningsCalendar` keeps the documented `estimate` column as the forward EPS estimate.  Both return a shared `EarningsCalendarEntry` (next / upcoming / lastCompleted rows) instead of the old `Map<string, number>`.  `entry.upcoming` holds the earliest row still in the future — without it, the common "reported this month, next report inside the window" case kept only the COMPLETED earliest row, whose estimate is last quarter's, and the forward estimate could never surface.  `next` still keeps the earliest row exactly as before, so `daysToEarnings` semantics are unchanged.  A new `applyEarningsEstimates` pass fills `epsEstimateThisQ` / `revenueEstimateThisQ` / `epsSurpriseLastQ` from the shared 24h calendar caches at ZERO marginal requests, deliberately OUTSIDE the needsEarningsCalendar gate (a symbol whose daysToEarnings is already covered still gets its estimate when the cache is warm).  The surprise is computed only from a completed row carrying BOTH values with a non-zero estimate — never fabricated from a partial row.  Bug fixed en route: AV's parser turned an EMPTY estimate cell into 0 via `Number("")` — the ABTC fixture caught it; empty/non-numeric cells now stay undefined.
- `src/lib/data-providers.ts` — the Yahoo quoteSummary mapper now maps `pegRatio` and `enterpriseToEbitda` (positive-only, mirroring peRatio/pbRatio sentinels) and `heldPercentInsiders` → `insiderOwnershipPct` (0–1 fraction → 0–100 pct, clamped like parseInstitutionOwnershipPct) from the SAME call's already-listed modules — zero additional requests.
- Full per-field sourcing checklist (AGENTS.md cross-file traps): `SymbolEnrichment` interface (six new optional fields), `EnrichmentSourcedField` union, `takeScalar` calls in `CascadingEnrichmentProvider.enrich`, the `EMPTY_SOURCED` marker map, and `FinnhubEnrichmentProvider` / `AlphaVantageEnrichmentProvider` suppliesFields.
- `src/lib/types.ts` — `EnrichmentSources` union plus `MarketQuote` / `MarketQuoteSummary` carry the six new fields.
- `src/lib/market.ts` — the `applyEnrichment` merge and `quotesBySymbol` propagate the six fields, and `persistedSlowEnrichment` now lists them as slow fundamentals so an interactive refresh does not drop the recovered values until the next full scan.

### Item 3 — nasdaq-quote pruning (report item 3)

- `NasdaqQuoteEnrichmentProvider.fetchSymbol` makes exactly ONE HTTP call per symbol (`/api/quote/{s}/info` only).  The `/summary` and `institutional-holdings` sub-calls duplicated Yahoo quoteSummary modules sitting in the SAME wave (sector/industry/yield/target/52w, institutionOwnershipPct) and cost ~1,500 extra keyless calls plus 3+ minutes of pacer latency per full scan.  The two orphaned parsers (`parseNasdaqQuoteSummary`, `parseNasdaqInstitutionalHoldings`) were deleted with their tests; the provider header, registration comment and `provider-rate-limit.ts` note the one-call contract.

### Item 4 — Tiingo news drop for the free key (report item 4)

- `tiingoDropNewsEnabled()` makes TIINGO_DROP_NEWS default ON: `/tiingo/news` 403s on the free key and each news call burned a third of the 50/hr budget (up to ~150 req/hr of pure failures on a 30-symbol scan).  Explicit `TIINGO_DROP_NEWS=off` restores the news sub-call (empty string counts as unset).  There is no tier detection, so a genuinely-paid Tiingo key must opt back out via the env — documented in the helper.  History-cascade Tiingo usage is untouched.  `callsPerSymbol` and the `RATE_QUOTAS` tiingo row now describe 2 req/symbol default (3 with news).

### Item 5 — Alpha Vantage calendar-only mode (report item 5)

- Registration is now unconditional whenever an AV key exists: the old gate deregistered AV whenever Alpaca news was configured, which forfeited the ENTIRE 25/day budget including the 1-call/day market-wide EARNINGS_CALENDAR the code itself flagged as an unresolved tradeoff.  Wave-B targeting still sends AV only symbols missing a WAVE_B_GAP_FIELD (daysToEarnings for AV), so registration alone costs zero requests when nothing is missing.
- Inside AV's enrich, the per-symbol NEWS_SENTIMENT call is skipped for any symbol the coveredFields hint shows sentiment+headlines-covered (Alpaca news — the usual Wave A tier), conserving the daily budget; the shared calendar fallback and estimate pass still run for the whole batch.  Skipped symbols write no cache row, so every scan re-evaluates the hint at zero request cost, and the gate self-disables when the news tier returns nothing usable.

### Item 9 — Finnhub /quote skip (report item 9, preferred plumbing path)

- Finnhub skips the per-symbol `/quote` sub-call when `coveredFields` shows price already filled THIS RUN (the Alpaca snapshot tier fills price/volume fresh in Wave A): the main per-symbol loop resolves the quote to null without dispatching (4 calls instead of 5), the warm-cache `/quote`-only refetch path skips identically, and NO quote-cache row is written on a skip so a later run without that coverage still fetches on its own cadence.  The fundamentals row content is unaffected (quote-family fields live in the split quote cache), and the skip self-disables whenever no coverage hint exists (legacy path unchanged).

### Item 12 — prompt caps (report item 12)

- `src/lib/strategy.ts` — `compactCandidateForPrompt` caps smartMoney at the first 3 entries (unchanged) with a NEW 240-char per-entry cap and ellipsis marker (`compactSmartMoneyForPrompt`) — the one sanctioned mid-item cut, because bulletins are diagnostic provenance lines with no length contract; headlines gain the `HEADLINES_MAX_TOTAL_CHARS` (600) whole-item budget.
- `src/lib/prompt-headlines.ts` — `compactHeadlinesForPrompt` takes an optional `maxTotalChars` that DROPS whole headlines once the budget is exceeded (never truncates mid-claim; an oversized first headline is always kept).
- The prompt-clone seam uses the same helper + budget so clone == injection for headlines; the injection-scan mirror keeps its raw superset for reviewability and its comments say exactly that.

### Tests

- `test/data-providers.test.ts` — parser tests moved to the entry shape with estimate/actual/quarter assertions, new upcoming-vs-earliest and no-actual-never-fabricates cases, enrich-level estimate/surprise cases (including the warm-cache zero-extra-call case with daysToEarnings covered), three Finnhub /quote-skip cases, AV calendar-only (NEWS_SENTIMENT skipped, calendar still fetched) and estimate cases, AV registration now asserted BOTH ways, Tiingo budget/namespace tests updated to the new default, AV suppliesFields updated.
- `test/nasdaq-quote-enrichment.test.ts` — rewritten: deleted-parser tests removed, new regression asserting exactly ONE HTTP call per symbol and /info-only URL shape.
- `test/tiingo-news-drop.test.ts` (new) — default drop (2 calls/symbol, no news URL), empty-string counts as unset, explicit off restores news, and the dropped mode still fills price/meta.
- `test/enrichment-recovered-fields.test.ts` (new) — checklist wiring proof: cascade takeScalar/sources attribution for all six fields incl. the first-wins race, applyEnrichment merge, persistedSlowEnrichment retention, quotesBySymbol view.
- `test/strategy-prompt-caps.test.ts` (new) — bulletin count + per-entry truncation + omission-when-empty, headline whole-item budget drop, oversized-first kept, and the compactor-seam wiring.

## 3. Decisions & Trade-offs

- WAVE_B_GAP_FIELDS deliberately NOT extended with epsEstimateThisQ: every symbol misses it initially, so adding it would widen the wave-B core-gap set to the whole universe and wake the full keyed fanout — the opposite of zero request cost.  Estimates surface opportunistically from the shared 24h calendar caches whenever Finnhub/AV run for any wave-B gap (including daysToEarnings).
- `entry.upcoming` added to the calendar entry rather than changing `next` semantics: the inherited design kept only the earliest row, which silently dropped forward estimates in the most common window shape; `next` keeps feeding daysToEarnings exactly as before.
- Item 9 uses the preferred coverage-hint plumbing; the report's other half (default FINNHUB_DROP_RECOMMENDATION "when the analyst blend has ≥2 votes") is left as follow-up because coveredFields cannot count analyst votes at Finnhub's layer — noted in Next Steps.
- AV registration is unconditional with a key: wave-B targeting means zero marginal requests in the default deployment, and the coveredFields gate makes its news spend conditional on real gaps only.
- Item 12 caps bulletins by truncation and headlines by whole-item drops, matching each text's trust role; the injection-scan mirror intentionally scans raw (superset) text, unchanged.
- STATUS.md got one entry above the previous anchor; Linear and the PR are the coordinator's steps per the task brief (this lane does not open the PR).
- `enrichment-coverage` COVERAGE_TRACKED_FIELDS / `source-capability-matrix` / `data-catalog` rows for the six fields were NOT added — they are reporting/documentation surfaces with no silent-drop risk (values flow regardless); recorded as follow-up to keep this lane's diff behavior-only.

## 4. Verification State

- `npm ci --no-audit --no-fund` — clean install in the lane (648 packages).
- `npx tsc --noEmit` — clean (exit 0).
- `npx eslint` on every touched file — 0 errors; the 11 warnings are byte-identical to pristine `origin/main` (verified by linting a checkout of the main blob in-lane; the grandfathered warn-only backlog is intentional per AGENTS.md).
- Targeted `npx vitest run` (all green): `test/data-providers.test.ts` (164), `test/nasdaq-quote-enrichment.test.ts` (5), `test/tiingo-news-drop.test.ts` (4), `test/enrichment-recovered-fields.test.ts` (4), `test/strategy-prompt-caps.test.ts` (9), `test/strategy-headlines-prompt.test.ts` (8), `test/market.test.ts` (62), then one combined run of the remaining ten suites — `test/quote-observation.test.ts`, `test/provider-rate-limit.test.ts`, `test/enrichment-coverage.test.ts`, `test/enrichment-scarce-tier-gate.test.ts`, `test/enrichment-abort.test.ts`, `test/alpha-vantage-key-pool.test.ts`, `test/alpha-vantage-quota-alert-cooldown.test.ts`, `test/provenance-stamps.test.ts`, `test/strategy-prompt-data-age.test.ts`, `test/strategy-prompt-wiring-counterfactuals.test.ts`, `test/strategy-active-protection-wiring.test.ts`, `test/strategy-bull-truncation.test.ts`, `test/dashboard-agentic-fallback.test.ts`, `test/dashboard-price-fallback.test.ts` — 197 tests across those files.
- `npm test` (full ~967-file suite) and `npm run build` were NOT run in-lane — the brief's verify set is tsc + eslint + targeted vitest, and the repo's required `verify` CI gate runs the full trio on the PR.  No iOS paths were touched.
- Commit author email verified: `12656028+jaywedgeworth22@users.noreply.github.com`.

## 5. Next Steps & Blockers

- Coordinator opens the PR for `zc/4741-cascade-quick`; `verify` + Kody review are the merge gates per repo policy.
- Follow-ups (each deliberately out of this lane's scope): a vote-gated FINNHUB_DROP_RECOMMENDATION default (needs vote-count plumbing the coverage hint does not carry); register the six recovered fields in `enrichment-coverage` / `source-capability-matrix` / `data-catalog`; product consumption of the recovered fields (prompt evidence lines, drill-down rows) is a separate decision.
- No blockers.  Nothing in this lane touches infra, deploy timing or spend.

## 6. Zero-Code Findings

- The inherited uncommitted diff contained a stray closing brace in `FinnhubEnrichmentProvider.enrich` (a syntax error from the interruption) — fixed and covered by the suite run.
- The inherited AV parser fabricated `epsEstimate: 0` from empty CSV cells (`Number("")` is 0) — caught by the ABTC fixture and fixed in the parser.
- The inherited calendar entry kept only the earliest row, which in the common "completed report + next scheduled in-window" case could never surface a forward estimate — fixed with the `upcoming` slot and pinned by tests.

CI trigger note: the original push to this branch rode a workflow-token credential that suppresses Actions triggers (the ST-4551/ST-4568 pattern), so this line is the triggering push that lets verify-hosted run on the head.
