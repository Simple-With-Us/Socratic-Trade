# 2026-12-17 - zc-4741-cascade-sources

## Summary

Data-cascade campaign batch (lane `zc/4741-cascade-sources`, items 1, 6, 11 and one new free source of the 2026-12-16 improvement report, section 3):

- **Item 1 — nightly rolling fundamentals backfill.**  New scheduler lane walks the demand-first universe overnight (America/Chicago off-peak window, default 20:00-08:00 CT), refetches each symbol's Yahoo quoteSummary through the EXISTING shared Yahoo pacer (400 ms, concurrency 2 — `withProviderLimit("yahoo-finance")`, no new pacer), and writes the durable `symbol_field_latest` store via the existing db-fundamentals write path.  Bounds: nightly cap (default 2000 symbols/night, `FUNDAMENTALS_BACKFILL_MAX_PER_NIGHT`), per-tick batch (default 50), freshness skip against the existing 6h fundamentals-TTL semantics, and a durable resume cursor that only wraps when the universe is exhausted.  One "night" = the window that starts on a CT calendar date (morning-side runs belong to the previous date's night, so one window shares one cap/cursor).  Failures back off 30 min.  Audit row (`fundamentals_backfill`) + `journalLane` health row per run.  The lane is skipped while a strategy run is in flight (trading paths first).  Env flag `FUNDAMENTALS_BACKFILL_ENABLED` (default ON).
- **Item 6 — FINRA bi-monthly short interest (keyless).**  New connector ingests FINRA's consolidated equity short-interest dataset via the keyless public data API (`api.finra.org` `consolidatedShortInterest`, CSV in the flat-file layout), caches it market-wide in the settings KV (weekly re-check TTL; bi-monthly file), and feeds `shortPercentOfFloat` through the EXISTING scan overlay path as a free origin: gap fill when a candidate has no primary value (approximate % of shares outstanding, honestly labeled — float is not freely available), and an advisory disagreement bulletin vs the primary above the cascade's threshold.  **Massive stays fully registered as the tie-breaker in data-providers.ts — that file's cascade logic is untouched.**  Raw shares are stored; the % approximation is computed only at the overlay where the quote's `sharesOutstanding` lives.
- **Item 11a — insider-bulk quarterly cadence (re-verified premise).**  The report said "nothing schedules it"; re-verification shows main ALREADY schedules the quarterly ZIP download inside every daily `refreshInsider` (PR #4661) — the real gap is that it re-downloaded both quarterly ZIPs EVERY daily refresh.  Added the natural quarterly rhythm: the PRIOR quarter ZIP is complete/static and now loads once per quarter; the CURRENT quarter ZIP refreshes at most once per interval (`WEB_SOURCE_INSIDER_BULK_REFRESH_MS`, default weekly) via persisted per-quarter markers.  The daily Form 4 XML delta still covers the tail; rolling-window semantics unchanged.
- **Item 11b — daily NasdaqTrader membership refresh.**  New connector pulls both official listing directories daily (`nasdaqlisted.txt` + `otherlisted.txt` — the same files `nasdaq-universe-fallback.ts` uses only as an emergency fallback), persists the membership map with listing metadata (market category / exchange, financial-status markers, ETF flag, test-issue exclusion), captures the files' own "File Creation Time" stamp, and computes DELISTING MARKERS: symbols that disappear from the files get a bounded, dated marker (history kept, re-listings retire their marker).  Read APIs: `getNasdaqMembershipDataset`, `getRecentlyDelistedSymbols`, plus a `getWebSourcesStatus` entry.  Flag `WEB_SOURCE_NASDAQ_MEMBERSHIP` (default ON).
- **Item 11c — Cboe VIX history CSVs.**  `market-signals/cboe.ts` now also ingests the daily close-history CSVs (VIX/VVIX/VIX9D from `cdn.cboe.com/api/global/us_indices/daily_prices/*_History.csv`) at a daily TTL (`CBOE_HISTORY_TTL_MS`, default 24h): last/previous close + 20-day mean per index, carried on `CboeVolStats.history`, and used as the dated fallback fill for vvix/vix9d when the delayed-quotes JSON path fails (never SKEW — no history file exists for it).  `MarketSignals`/prompt contracts unchanged.
- **Item 4 (new free source) — SEC EDGAR full-text search (efts.sec.gov).**  New self-contained catalyst-search client (`web-sources/sec-fts.ts`): symbol-scoped 8-K/press-release hits (default `q="press release"`, forms `8-K`, 14-day window, first page) resolved through the company's own CIK (the ticker-CIK map from sec8k — `entityName` prefix matching is ambiguous, e.g.  "APPLE" also matches Apple Hospitality REIT).  Pacing reuses the encoded SEC conventions: every request goes through `politeFetchText` (shared `sec-limiter` 4 req/s + 429 Retry-After + descriptive UA) plus 300 ms per-symbol spacing; results cached 6h (`EDGAR_FTS_TTL_MS`); pool bounded to 25 symbols/call; entry point `collectEdgarCatalystContext(symbols)`.  **Integration seam documented, deliberately not wired:** `retrievedFinancialContext` is budgeted RAG content assembled inside strategy.ts (strategy.ts:7248); folding a live provider there changes the prompt evidence contract, so this landing ships the client + cache + tests and leaves the one-line filings-pack hook documented for the follow-up.

## Why

Owner directive: "fix every aspect of the data cascade and add new approaches and new free data sources of any kind if deemed beneficial."  These are the big items 1/6/11 of the ranked plan plus one new keyless source.  Constraints honored: no new keys, no spend, all sources keyless/free; existing pacer/quota machinery intact (the backfill rides the shared Yahoo pacer; EDGAR FTS rides the shared SEC limiter); every behavior change has a test that fails without it.

## Files

New:
- `src/lib/fundamentals-backfill.ts` — the nightly lane (window/cap/cursor/freshness logic, single-flight, audit).
- `src/lib/web-sources/finra-short-interest.ts` — FINRA SI parser + cache + overlay decision (`planFinraShortInterestOverlay`).
- `src/lib/web-sources/nasdaq-membership.ts` — daily listing-file membership + delisting markers.
- `src/lib/web-sources/sec-fts.ts` — EDGAR FTS client + per-symbol 6h cache + bounded collection.
- `test/fundamentals-backfill.test.ts`, `test/web-sources-finra-short-interest.test.ts`, `test/web-sources-nasdaq-membership.test.ts`, `test/web-sources-insider-bulk-cadence.test.ts`, `test/cboe-history.test.ts`, `test/sec-fts.test.ts`.

Modified:
- `src/lib/scheduler.ts` — one gated lane (`fundamentals-backfill`) next to the sec-companyfacts sweep; skipped while a strategy run is in flight.
- `src/lib/market.ts` — overlay applies `planFinraShortInterestOverlay` (gap fill + source stamp `finra-short-interest` + advisory bulletin; guarded so nothing runs when a symbol has no FINRA row).
- `src/lib/web-sources/index.ts` — cadence registration (FINRA SI + nasdaq membership), `SymbolWebSignal.shortInterest`, status entries, re-exports.
- `src/lib/web-sources/types.ts` — optional `shortInterest` on the overlay signal.
- `src/lib/web-sources/insider-bulk.ts` — `fetchInsiderBulkFilings` gained an optional `skipQuarterKeys` option + reports `loadedQuarters` (default behavior unchanged).
- `src/lib/web-sources/sec.ts` — per-quarter bulk markers + skip decision in `scrapeRecentForm4s`; exported `insiderBulkRefreshMs` / `insiderBulkSkipQuarterKeys`.
- `src/lib/market-signals/cboe.ts` — history CSV series (parse/fetch/TTL cache) + dated fallback fills.
- `src/lib/source-settings-catalog.ts` — two new default-ON source toggles (`WEB_SOURCE_FINRA_SHORT_INTEREST`, `WEB_SOURCE_NASDAQ_MEMBERSHIP`).
- `test/web-sources-sec.test.ts` — beforeEach now clears the new quarterly markers (test isolation for the cadence gate).
- `test/market-preselection.test.ts` — web-sources mock gains a no-op `planFinraShortInterestOverlay`.
- `test/cboe-vol-stats.test.ts` — BD-06 stalled-body test: history CSV lanes fail fast and the fetch count is now 6; the quote-lane budget assertions are unchanged.

## Decisions & Trade-offs

- **FINRA keyless reality (verified live 2026-12-17):** the anonymous tier serves a fixed snapshot window capped at 5000 rows and ignores sort/filter — today that is an older settlement snapshot, not the freshest bi-monthly file.  The connector therefore records the ACTUAL `settlementDate` it received and the overlay only publishes rows inside a 45-day settlement-freshness window (`FINRA_SHORT_INTEREST_MAX_SETTLEMENT_AGE_DAYS`), with every bulletin carrying the settlement date.  When FINRA serves fresher data keylessly, the same parser picks it up with no code change; if the owner later supplies FINRA credentials, that is a one-URL change (no new code path).  Stale data is never presented as current, and the gap fill is explicitly labeled "shares outstanding used as the denominator, so the true % of float is at least this high."
- **No `data-providers.ts` changes at all** — item 6 is implemented as overlay + bulletin so it cannot conflict with sibling campaign PR #5613 (which touches data-providers/market/scheduler) or disturb the Yahoo-vs-Massive disagreement cross-check (kept intact and covered by the preselection/quote suites).
- The night-cap + resume-cursor design trades "cover everything every night" for "never hammer Yahoo": at the default cap, a >2000-symbol universe rotates coverage across nights, and freshness skips make steady-state nearly free for recently swept names.
- EDGAR FTS default query `"press release"` scoped to `forms=8-K` + own CIK is a precise catalyst net (a press-release 8-K names its own press release); a caller-supplied `q` widens it without code changes.
- The insider-bulk quarterly gate reuses the rolling-window dataset as the store: a skipped quarter contributes no rows in that call but the previously merged filings stay in the persisted dataset, and the current-quarter ZIP still refreshes weekly so mid-quarter submissions land.

## Verification State

- `npx tsc --noEmit` — clean.
- `npx eslint` on all touched files — 0 errors (5 warnings, all pre-existing unused-import warnings on files I touched but did not introduce).
- Targeted vitest, all green:
  - `test/fundamentals-backfill.test.ts` (14), `test/web-sources-finra-short-interest.test.ts` (14), `test/web-sources-nasdaq-membership.test.ts` (7), `test/web-sources-insider-bulk-cadence.test.ts` (6), `test/cboe-history.test.ts` (7), `test/sec-fts.test.ts` (7), `test/cboe-vol-stats.test.ts` + `test/macro-live-vix.test.ts` (30)
  - Existing suites around every touched surface: `test/web-sources*.test.ts`, `test/sec-companyfacts-sweep.test.ts`, `test/source-settings-catalog.test.ts` (68), `test/market-*.test.ts` + `test/copy-rules-lint.test.ts` (258), scheduler batch `test/scheduler-*.test.ts` + lane-attribution + deep-safety (118), dashboard + scan batch (186).
- `git fetch origin main` before finishing: origin/main is still `25a6dd284` (PR #5613 unmerged) — the branch base IS current main; nothing to merge, no conflicts.
- Live-source verification (real network, 2026-12-17): FINRA `consolidatedShortInterest` keyless POST returns the CSV (verified + captured fixture shape); Cboe `VIX/VVIX/VIX9D_History.csv` return fresh rows through 2026-12-16 (307 -> cdn-api.cboe.com redirect is followed by default fetch); `efts.sec.gov/LATEST/search-index` returns real 8-K hits (Citigroup fixture captured; `ciks=` filter verified selective, `symbols=` verified ignored).

## Next Steps & Blockers

- Fold `collectEdgarCatalystContext(activeScanPool)` into the filings-pack builder that feeds `retrievedFinancialContext` (one seam, documented in sec-fts.ts header) — needs a prompt-contract review, so it was deliberately left out of this landing.
- If the owner wants FINRA's freshest bi-monthly file, FINRA requires a free registered API key for full/sorted access; per the no-new-keys rule, this landing uses the keyless anonymous tier and surfaces the settlement date honestly instead.
- `getWebSourcesStatus` gained `finraShortInterest` + `nasdaqMembership` sections; a console Settings/sources card can read them (UI deliberately untouched here).

## Zero-Code Findings

- Report item 8's premise ("insider-bulk exists but nothing schedules it") is stale on current main: PR #4661 already calls `fetchInsiderBulkFilings` from every daily insider refresh.  The remaining waste (full quarterly ZIP re-download every day) is what this landing fixes.
- EDGAR FTS `entityName=` is prefix/alias matching (APPLE -> Apple Hospitality REIT) and `symbols=` is silently ignored; only `ciks=<padded>` scopes precisely.  The repo's `loadTickerCikMap` is the right resolver.
- FINRA anonymous API: `limit` >5000 caps, `sort`/`filters`/pagination are all ignored without a key — documented above rather than papered over.
