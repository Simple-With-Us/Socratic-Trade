# Socratic-Trade — app-wide improvement report (December 2026)

**Basis.**  Six read-only analysts over `main` @ `e7f292ad8` (Dec 15, 2026): iOS, web console, rest-of-web, data cascade, backend money path, and cross-cutting settings/CI/docs.  The cascade analyst read the Dec 11 integration snapshot (the cascade files are unchanged between the two).  ~120 findings total; the strongest are here with file:line evidence.  Findings already fixed by the ST-4723 audit wave (merged Dec 5–8) are excluded.

**Method note.**  Every finding was verified in code by its analyst before listing; nothing is speculative.  Sizes are S/M/L; controversy is low (uncontroversial polish/correctness), med (behavior change), high (product/owner decision).

---

## 1. Executive summary — the twelve items that matter most

| # | Finding | Area | Severity | Size | Controversy |
|---|---|---|---|---|---|
| 1 | The Kalshi gateway fabricates execution truth: invented fills at invented prices, failed POSTs masked as "placed" | Backend money path | Highest (money correctness) | M | Low |
| 2 | Notification I/O (APNs + webhook, 5s timeout) is awaited inside the account-mutation lease on every blocked/filled/uncertain path — a webhook hiccup stalls stops, exits and reconcile for seconds | Backend | High | S-M | Low |
| 3 | The console never uses the `fields=` snapshot slice the API already supports — the hottest endpoint ships full payload to every route, every poll | Web perf | High | M | Low |
| 4 | Session labeling is absent on orders/fills on BOTH platforms: `marketHours` is stamped at placement but dropped before display; neither platform shows the broker trade date; iOS session pills go stale across session boundaries (Jet's Dec 6 acceptance case) | Parity/correctness | High | M+S | Low |
| 5 | Daily-cap and red-team aggregates JSON.parse every proposal blob of the window, repeatedly per run, on the event loop the money path shares | Backend perf | High | M | Low |
| 6 | Five settings surfaces remain web-only after the Dec 15 parity merge: delivery channels, watchlist digest, auto-resume, provider API keys, broker add/edit | iOS parity | High | L | Med |
| 7 | Sentence-gap rule violated at scale: the whole guardrails hint corpus (`field-defs.ts`, which feeds BOTH platforms) collapses to one space on the web, and 36 Swift strings on 17 screens use plain double spaces | Copy compliance | High (owner's most-enforced rule) | M | Low |
| 8 | The pending-fill reconcile lane's failures are console-only while its two sibling protective lanes escalate — a days-long silent reconciliation outage is possible | Backend | High | S | Low |
| 9 | Nightly rolling fundamentals backfill for the whole ~7k universe would remove thousands of per-scan requests and extend fundamentals from the 500-name pool to everything | Cascade | High impact | M | Low |
| 10 | The enrichment cache thrashes: caps (2000/4000) sit below the ~6,000-entry warm working set, evicting live rows every set, and every deploy cold-refetches the universe (caches are process-local) | Cascade | High | S/M | Low |
| 11 | No console-scoped error boundary: any console render crash ejects the owner out of the desk shell into the legacy-styled global page mid-session | Web polish | Med-High | S | Low |
| 12 | FINRA short-interest flat files (keyless, bi-monthly) are uningested — short float today rests on a per-symbol Yahoo scrape plus the one paid lane (Massive) | Cascade | Med-High | M | Low |

---

## 2. Backend money path (reliability and correctness)

Verified already fixed by the recent wave (not re-listed): bounded audit reads, scrubbed provider errors, truthful 409 `placement_not_confirmed`, bounded dashboard caches, scheduler watchdog/leader-lease/jitter, lane in-flight guards, LLM timeout split, provider cooldowns, Anthropic prompt caching, SQLite pragmas, Central-time day boundaries, and consistent adapter idempotency keys (Alpaca `client_order_id`, Robinhood `ref_id`, Tradier `tag`; placement POSTs never blindly retried).

**2.1 — Kalshi gateway fabricates execution truth (do first).**  `src/lib/kalshi-broker.ts:349-367` returns `filledQuantity: count` and `averagePrice: input.limitPrice ?? 0.5` unconditionally — a resting limit books as a priced fill at the limit price, a market order books at an invented 50¢.  Worse, `authenticatedFetch` returns null on every non-OK status and any throw (`:126-142`), so a failed placement falls through to a synthesized `kalshi-${Date.now()}` order id with `state: "placed"` (`:344-345`) — the app reports an order accepted that the broker may never have received, and the fabricated estimate becomes the persisted `estimated_notional` consuming the daily cap.  The order mapping never sets fill fields (`:219-265`, only `:375-376` assign them), so reconciliation can never verify or re-book a real fill; and Kalshi's `"resting"`/`"executed"` statuses are absent from `LIVE_ORDER_STATES`/`TERMINAL_DECLINE_STATES` (`src/lib/broker-side.ts:41-73`), routing every Kalshi order into the "terminal state with unusable data" escalation.  The gateway is live (`src/lib/broker.ts:41`).  Fix: throw on a failed placement instead of synthesizing an id; report fills only from Kalshi's own fields; map statuses into the shared vocabularies; add the reconciliation surface.  Size M, controversy low — but owner should confirm Kalshi remains an intended rail.

**2.2 — Notification I/O holds the mutation lease.**  All 14+ blocked/recovered/uncertain paths in `executeProposal`'s `withAccountMutation` callback await `sendNotification` before returning (`src/lib/strategy-execution.ts:1329-1752`, many sites), and the autonomous lane does the same ~35 times (`src/lib/strategy.ts:5105+`).  `sendNotification` awaits APNs delivery and a legacy webhook POST with a 5s timeout (`src/lib/notifications.ts:344-362`).  The lease spans the whole callback (`src/lib/account-mutation.ts:19-33`), so a slow webhook serializes the stop-monitor, stale-exit and fill-reconcile lanes for that account for seconds, and the Approve HTTP response waits on push delivery.  The durable status write and audit row already precede the notify — make delivery fire-and-forget (`void sendNotification(...).catch(...)`) or move it after lease release.  Size S-M, low.

**2.3 — Cap aggregates re-parse every proposal blob.**  `dailyExecutionStats` and `notionalInLastMinutes` (`src/lib/db-execution.ts:75-143`) select and `JSON.parse` every matching proposal payload, and are called from planning, execution and per-proposal bump planning (`strategy-execution.ts:477,584`; `strategy.ts:1126,4074,4476`) — repeated full scans of multi-KB payloads per run.  Migration 72's precedent (dedicated `symbol` column) applies: persist `side` and cap-notional as columns so the aggregate becomes an indexed SQL SUM.  Size M, low.

**2.4 — Red-team stats scan inside dashboard snapshot compute.**  `getRedTeamCriticFailureStats` (`src/lib/db-proposals.ts:753-793`) reads 30 days of full proposal payloads per snapshot compute and parses each for `redTeamVerdict` (`dashboard.ts:1914`).  Stamp `red_team_*` columns at insert; aggregate in SQL.  Size S-M, low.

**2.5 — Stuck-fill writes amplify forever.**  The unresolved branch of fill reconciliation rewrites the full raw blob every 60s tick, byte-identical (`strategy-execution.ts:2067-2071`) — ~1,440 identical writes/day per stuck fill.  Compare before writing; skip when unchanged.  Size S, low.

**2.6 — Reconcile-lane failures never escalate.**  The `pending-fill-reconcile` lane's `onError` is bare `console.error` (`src/lib/scheduler.ts:1687`) while stop-monitor and stale-exit use `recordLaneFailure` streak alarms (`:1619,1651`); the in-pass catch is console-only too (`strategy-execution.ts:2109-2111`) even though the sibling sweep logs broker failures to Sentry (`:2427-2433`).  Wire the same escalation.  Size S, low.

**2.7 — Repeat-dedup parses up to 200 payload blobs per notification.**  `recentRepeatNotificationSent` (`notifications.ts:220-254`) reads and parses 200 full payloads before every send, compounding 2.2.  Persist the already-computed fingerprint (`:317-321`) as an indexed column.  Size S, low.

**2.8 — Smaller items.**  `reconcilePlacementError` sleeps a fixed 1s while holding the strategy lock (`strategy-execution.ts:2325-2327`); 250-400ms with one adaptive re-listing preserves the race guard.  `escalateAgedPendingFills` re-queries the pending list it already holds (`:2242`).  Sector-cap policy does per-position `imported_securities_ref` lookups when scans lack sectors (`policy.ts:1209-1323`) — prefetch one `IN (…)`.  The stale-run sweep runs per-row `json_extract` scans over audit_events (`db-execution.ts:795-811`) — write `run_id` to a real column.

---

## 3. Data cascade — obtaining the most market data, optimally, on free resources

**Inventory shape.**  The enrichment cascade (`src/lib/data-providers.ts:1330-2289`) is a per-field first-wins merge over 24+ providers in three waves: Wave A keyless/free over the full pool batch, Wave B keyed non-scarce for gap fields only, Wave C quota-scarce RapidAPI failover.  Execution-grade quotes have their own L1-L7 cascade (`quotes-cascade.ts:825-1310`, 6s budget, freshness gates, delayed-fallback stamps), EOD history has an eight-provider cascade with permanent SQLite caching (`history.ts:455-510`), and macro/signals/web datasets (FRED, BLS, Treasury, Cboe, CFTC, Fama-French, congress, insider Form 4, 13F, ARK, FINRA regsho, 8-K, SEC XBRL nightly sweep) run scheduler-driven with single-flight on macro.  Rate/quota machinery is durable across redeploys; per-lane circuit breakers exist.  The floor is genuinely good; the waste is in redundancy and unused free supply.

**Demand map.**  The Green prompt's evidence contract (`strategy-prompts.ts:435-452`) and candidate builder (`strategy.ts:8680-8755`) consume: price/bid/ask/volume, market cap, pe/eps/div/pb/beta/52w, fcf/debt/epsGrowth/revenueGrowth/margins, targets and ratings, shortFloat (squeeze thesis), daysToEarnings, institutional ownership, options IV/put-call, ATR stops, headlines + sentiment, insider/senate/smart-money, technical score, sector and relative strength, Polymarket/Kalshi event lines, and the macro suite.  Red Team consumes the same fields plus the filings pack.  Key finding: fundamentals coverage extends only to the ~500-name enrichment pool, not the ~7k screener tape — most of the universe has no fundamentals for outlier screening.

**Coverage gaps (fetched-but-dropped first — zero new calls):**

1. Finnhub and Alpha Vantage market-wide earnings calendars return estimates/actuals; the parsers keep only `symbol → date` (`data-providers.ts:3580-3595`, `:4392-4412`).  Forward EPS estimates — the one gap the in-repo research doc calls unobtainable free elsewhere — are thrown away daily.
2. Yahoo quoteSummary already returns 7 modules; PEG, EV/EBITDA, insider-ownership %, short ratio are on the same call and unmapped (`:3357-3423`).
3. Finnhub free `/stock/insider-transactions` and `/calendar/ipo` entirely unused.
4. Tiingo daily endpoint's fundamentals metadata unread (`:5903-5906`).
5. Massive Starter (already paid) exposes far more than the two endpoints consumed (`:4057-4059`).
6. FINRA short-interest flat files (bi-monthly, keyless) uningested — only the daily regsho volume file is read (`web-sources/finra.ts:19`).  Today's shortFloat rests on a per-symbol Yahoo scrape + paid Massive.
7. SEC EDGAR full-text search (`efts.sec.gov`) unused — would feed catalyst search into `retrievedFinancialContext`.
8. The SEC insider bulk quarterly ZIP module exists (`web-sources/insider-bulk.ts`) but nothing schedules it; the daily Form 4 scrape re-walks EDGAR instead.
9. Nasdaq IPO/dividend calendars partially unused; Cboe VIX history/VVIX/VIX9D CSVs unused; NasdaqTrader listing files used only as an emergency fallback universe, not as daily membership/delisting hygiene.

**Structural gaps:** true float never fetched from a free source (shares outstanding ≠ float; float only via paid Massive); options volume/OI aggregates never fetched (only near-money IV and put/call); headlines carry no timestamps end-to-end (`strategy-prompts.ts:436`), limiting Red Team staleness checks; analyst revisions unmodeled (`:70-77`).

**Efficiency waste (with receipts):**  Nasdaq-quote makes 3 HTTP calls per pool symbol (~1,500 keyless calls per full scan) with two sub-calls duplicating Yahoo modules in the same wave (`:3243-3246` vs `:3323-3414`).  Wave A price-family redundancy is unguarded — the short-circuit only activates with congress.trade enabled, which is default-OFF (`:452-455,1388`).  Finnhub fires 5 per-symbol sub-calls even when Alpaca news and Alpaca snapshots already filled the fields (`:3685-3691`).  The enrichment cache caps (2000/4000, `:533-540`) sit below the ~6,000-entry warm working set, so eviction thrashes live rows; all hot caches are process-local, so every auto-deploy cold-refetches the universe (quota state was made durable; data caches were not).  No conditional requests anywhere (SEC, Treasury, BLS, CFTC all support ETags).  Yahoo and nasdaq-quote never negative-cache, so persistently-empty symbols retry at full rate every scan (`:3303-3313`, `:3197-3206`).  Tiingo burns a third of its 50/hr free budget on a news endpoint that 403s on free keys (`TIINGO_DROP_NEWS` exists but is not defaulted).  Alpha Vantage's whole 25/day is forfeited when Alpaca news is configured (`:1425-1429`) — including its 1-call/day market-wide calendar the code itself flags as an unresolved tradeoff (`:1412-1424`).  Concurrent scans race on misses (single-flight exists only for the on-demand quote route).  `provider-field-cache` duplicates what `symbol_field_latest` already persists durably.

**Ranked optimization plan** (constraints honored: one key per provider, no new spend, free/keyless growth only; embed and Qdrant budgets untouched):

| # | Item | Impact | Effort | Controversy |
|---|---|---|---|---|
| 1 | Nightly rolling fundamentals backfill into `symbol_field_latest` for the whole ~7k universe (existing nightly-lane pattern, Yahoo pacer ≈ 23 min/night) — scans then serve fundamentals from last night; pool fan-out degrades to price+news | Removes ~500×(1 Yahoo + 3 Nasdaq) calls per scan; universe-wide fundamentals | M | Low |
| 2 | Extend the calendar parsers to keep estimates/actuals; map Yahoo's already-fetched PEG/insider%/EV-EBITDA | Forward estimates at zero request cost | S | Low |
| 3 | Kill nasdaq-quote's `summary` + `institutional-holdings` sub-calls (gap-gate or drop) | ~1,000 keyless calls and 3+ min of pacing per scan | S | Low |
| 4 | Default `TIINGO_DROP_NEWS=on` for free keys; consider reserving Tiingo for the history cascade only | Up to 150 req/hr; simpler cascade | S | Med |
| 5 | Re-enable Alpha Vantage in calendar-only mode (1-2 calls/day of 25; skip NEWS_SENTIMENT when Alpaca news covers it) | Recovers a free daily budget for earnings + corp actions | S | Low |
| 6 | Ingest FINRA short-interest flat files as the free origin for `shortPercentOfFloat`; Massive becomes tie-breaker or deregisters | Market-wide short interest; paid lane off the critical path | M | Low |
| 7 | Raise enrichment cache caps to the working set (or proper LRU) and mirror provider rows into SQLite so deploys warm-start | Kills cache thrash + post-deploy request storms | S/M | Low |
| 8 | Generalize single-flight to per (provider, symbol) enrichment misses | Dedupes concurrent duplicate fetches | M | Low |
| 9 | Finnhub sub-call pruning: skip `/quote` when Alpaca snapshot filled price <30s ago; default drop recommendation when ≥2 analyst votes | ~40% of Finnhub volume | S | Med |
| 10 | ETags on government endpoints (SEC sweeps, Treasury, BLS, CFTC) | Bandwidth + CPU nightly | S | Low |
| 11 | Schedule the fetched-but-dropped gold off-peak: insider-bulk quarterly ZIP, NasdaqTrader membership refresh, EDGAR EFTS catalyst search | New datasets at ~0 marginal requests | M | Low |
| 12 | Prompt-field pruning caps in `compactCandidateForPrompt` | Token savings inside the LLM budget | S | Low |
| 13 | Keep numeric field history in SQLite (`symbol_field_latest` + `fundamental_history`); never move it into Qdrant — the vector budget stays for disclosures/embeddings | Protects the point budget | S | Low |

**What NOT to do:** no second Yahoo fundamentals path (harden, don't expand); don't enable the enrichment-level circuit breaker alongside transport breakers without owner review (silent lane blackouts); don't touch Massive before item 6 lands (it is the only float source); don't chase Alpaca SIP/movers or TwelveData fundamentals (100 credits/symbol — explicitly poor value).

**Sequencing:** week 1 the S items (2, 3, 4, 5, 9, 10) — pure request savings and free-data recovery; weeks 2-3: 7, then 1 behind the existing sweep flags, then 6 and 8; 11-13 after 1 proves the nightly-lane pattern.

---

## 4. iOS app

Context: unusually far along — skeleton loading, per-section empty states, stale-data banner with device-side session classifier fallback, partial-decode approvals gate, typed live-order confirmation, idempotency keys, SSE coalescing, haptics on money paths, dense VoiceOver labels all verified present.  53 test files / 621 test functions.

**Stale session/run-state pills (Jet's case, answered).**  The freshness banner re-evaluates every 30s via `TimelineView` (`AppComponents.swift:1127-1153`), but the Home session line, run-state pills on Home/Activity/Guardrails, and the Insights VoiceOver summary all evaluate at body-render with no clock (`HomeView.swift:494,221,438,512`; `ActivityView.swift:486`; `GuardrailsView.swift:47`; `InsightsView.swift:502`) — crossing 16:00/20:00 ET with no incoming events leaves "Market Open"/"Running" on screen until the next snapshot.  Fix: hoist the ticking clock.  Size S, low.

**Orders show no time-in-force and no session eligibility.**  `EquityOrder.timeInForce` and `Proposal.timeInForce` are decoded (`MobileModels.swift:684,720`) but never rendered; the web renders a TIF chip with per-value explanations (`app/console/orders/page.tsx:61-77`).  No order on iOS carries any session/overnight-eligibility marker, so a regular-hours order cannot be actively mislabeled — but nothing distinguishes an overnight-eligible order either.  Fix: render TIF; add a session-eligibility line from `policy.permitExtendedHours` + broker (copy already exists at `DeskModels.swift:1075-1086`).  Size S/M, low.

**Receipt timestamps are device-local; no broker trade date.**  `AppFormat.dateTime` renders device-local (`AppComponents.swift:98-101`); only SymbolInfoSheet labels Central (`SymbolInfoSheet.swift:208`).  The console pins America/Chicago for everything by owner ruling (`app/console/lib/format.ts:12-18`) and groups days by CT (`app/console/activity/day-groups.tsx:21`); iOS groups the audit log by device calendar (`AuditDayGrouping.swift:20`).  An overnight-session fill (server trade date = next ET day) never shows its trade date on either platform.  Fix: render receipts in CT with the existing `dateTimeCentral` helper and/or an explicit "Trade date" line.  Size M, med (matches an existing owner ruling, so likely uncontroversial here).

**Silent failure paths (fastest way to lose trust in a trading app).**  Alert-center mutes wrap in `try?` — a failed mute POST leaves the button unchanged with no error (`ActivityView.swift:267-279`); learning-inbox sharing/pending fetches render as permanently empty on failure (`InsightsView.swift:320-321`); guardrail advanced-definitions have no retry after the one-shot task fails (`GuardrailsView.swift:246`).  Fix: mirror the InsightsView error/toast pattern.  Size S each, low.

**Raw error strings bypass the error taxonomy.**  Seven screens surface `error.localizedDescription` directly (`ProposalsView.swift:292`; `HomeView.swift:1649,1753,1799`; `StrategyModelSettingsView.swift:216,245`; `GuardrailsView.swift:237`; `InsightsView.swift:349`).  One `AppFormat.userFacingError(_:)` helper fixes all.  Size S, low.

**Bigger surfaces:** unified price-alerts list (alerts fire once, never re-arm, and the phone has no cross-symbol place to review them — the data is already in the snapshot; commands exist); Coach pull-to-refresh + retry; Macro board and Decisions journal are two whole console destinations with no iOS path (both read-only, would slot in cheaply); Home lacks the thesis/dissent/evidence card the web leads with; Results lacks thesis scorecards and model-class stats; Lessons lacks the framework-proposals review list; settings lacks the delivery digest toggle and glossary; orders desk lacks replace-at-market, estimated closing P/L, and price provenance (the web has all three); positions lack the Protection column (is the stop resting at the broker?).

**Performance/correctness details:** `proposalActionFeedback` refolds `recentCommands` per card per render — quadratic on busy accounts (`ProposalsView.swift:90`, `MobileStore.swift:1093-1104`); audit-log day grouping recomputed every render (`ActivityView.swift:667` — the proposals list already fixed this exact pattern); retry/terminal classification of money actions keys on English message needles (`MobileStore.swift:345-392`) — request structured outcome codes and demote needles to logged fallback; watchlist chips lack per-quote age/delayed-fallback stamps the web has; no proposal text search (`.searchable`, mirroring ScanView); the 23/5 schedule is duplicated client-side by mirror-comment contract — a server change drifts the fallback classifier silently.

---

## 5. Web console

Context: this console has been through many audit waves; the classic gaps (slice-subscribed store, route-aware polling, coalesced refresh with deadlines/backoff, serialized policy writes, optimistic autosave, dirty-guards, virtualized scan table, typed confirmations, per-route skeletons) are all present and were not re-listed.

**Acceptance-case answers (session labeling).**  (a) No wrong label is possible — but only because the console renders no session at all: placement stamps `marketHours` (`src/lib/types.ts:3049`) and the snapshot's `EquityOrder`/`FillEvent` drop it (`types.ts:1098-1154`, `:3391-3411`), so a resting GTC order's overnight eligibility is invisible.  Fix: thread `marketHours` onto snapshot order/fill rows and render a chip beside TIF.  Size M, low.  (b) The run-state chip's market window is computed at render via `new Date()` (`app/console/lib/derive.ts:145-146`) — recomputed only on the 15/30s snapshot replace, and stale indefinitely when refreshes fail (only the small "refresh failing" strip counters it).  Fix: consume the existing `useNow(30s)` clock or the snapshot-stamped session with an as-of age.  Size S, low.  (c) No broker trade date anywhere; all console times pinned to hardcoded Central (`format.ts:12`), day groups by CT wall-clock — an overnight fill at 00:30 ET Tuesday renders under "Monday".  Fix: ET trade-date sub-label inside the overnight window.  Size M, med.

**Top efficiency item: use the `fields=` slice the API already supports.**  `/api/dashboard` accepts `?fields=` with a 400 on unknown names (`app/api/dashboard/route.ts:16-26`), but `readDashboard` always fetches the full payload (`app/console/lib/api.ts:176-194`) — equity curves, audit feed, notifications, scan quotes on every poll of every route, on the shared 8-vCPU box.  Give each RouteDataProfile a field list and append it.  Size M, low.  Next: cross-tab leader election via BroadcastChannel — today every open tab polls independently and the server coalesce TTL (8s) is shorter than the poll interval (`dashboard-request.ts:2`, `dashboard-coalesce.ts:22`).  Size M-L, med.

**Reliability/polish:** add `app/console/error.tsx` (a render crash today ejects the owner from the entire desk shell into the legacy-styled global page); honesty caps — order-fills silently cap at 100 with no notice (`order-fills-list.tsx:32`; iOS shows the honest truncation sentence), audit feed caps 60/40 silently (`audit-feed.tsx:53-54`), finished orders hard-cap 20 (`orders/lib.ts:94-99`); EquityChart rebuilds full SVG path strings on every mousemove (`equity-chart.tsx:88-125`) — memoize; positions/orders tables lack the scan table's sort/column affordances; bulk reject collapses per-item failures to a count while bulk approve shows details (`approvals/page.tsx:248-273`); watchlist polling has no in-flight guard or slow backoff (`watchlist/page.tsx:66-105`); JSX text collapses the ASCII double-space sentence gaps ("Hang tight." in `shell.tsx:217`, `{info.detail}` in `chrome.tsx:504-509`) — render through the same SENTENCE_GAP replace; FreshnessStrip prints the raw session enum ("Market: pre") (`chrome.tsx:1404`); ellipsis inconsistency ("Approving..." vs "Working…" ); mixed casing ("select visible", "reset", "adv"); dead code on Home (`deriveThesisHeadline`, `deriveDissentRows`, a garbled `%%` comment, a stray marker); no browser notifications while the console is open (server-side channels exist; a tab-open toggle for `pending_approval`/`kill_switch`/`price_alert` is the cheap version); chat is non-streaming on both platforms (SSE streaming, console first, is the L fix).

---

## 6. Web public/admin

1. No root `app/not-found.tsx` — the only public-surface page rendering unstyled; four gated public routes and any signed-in typo reach it.  Size S, low.
2. Twitter/OG metadata claims `summary_large_image` with no image anywhere — every link share renders blank (`app/layout.tsx:55`); a source image already exists at `public/icon.png`.  Size S, low.
3. `LlmUsageClient` window-change race: no abort/generation ticket, so a slow older response can render another window's spend numbers under the selected control — on the operator's primary spend page; the fix pattern already exists twice in the same directory (`openrouter-reconcile.tsx:226-264`, `llm-stats-client.tsx:330-346`).  Size S, low.
4. Admin probe-failure copy drift: llm-stats shows raw "HTTP 403"; operations shows a truncated chip string dropping the remediation sentence the shared `describeProbeStatus` module provides.  Size S, low.
5. Three coexisting API error envelopes; bare machine codes (`"unauthorized"`) can land verbatim in user toasts (`app/console/lib/api.ts:101-108`).  Standardize on `{ ok, error, message }` additively.  Size M, med.
6. Admin nav labels disagree with the pages they open ("Retrieval Stages" opens "Retrieval Telemetry"); the codebase's own rule (h1 matches rail label) is implemented on one page only.  Size S, med.
7. Stale gate comment + missing probe key for the now-admin-gated transcript probe (`app/admin/page.tsx:207-218`).  Size S, low.
8. Root error boundaries disagree on casing ("Try Again" vs "Try again"); admin h1 style tokens drift.  Size S, low.
9. Window-label inconsistency on one admin screen ("24h/7d" vs "30 Days/All Time").  Size S, low.
10. No export/copy path on any admin diagnostics surface (the numbers get pasted into tickets by retyping).  Size M, med.
11. The defense-in-depth admin gate bounces to `/console` with no reason while the edge gate renders readable denial copy (`app/admin/layout.tsx:15-16`).  Size S, low.

---

## 7. Cross-cutting (settings parity, contracts, copy, CI, docs)

Context: the Dec 15 settings-parity pair (#5606 server + #5607 iOS, ~5,000 lines) landed a single-definition-source pipeline — web `app/console/guardrails/field-defs.ts` (79 policy paths, pinned by test) + `src/lib/settings-definitions.ts`, served at `GET /api/mobile/settings-definitions`, rendered natively by `GuardrailsView` + `SettingsDefinitions.swift`.  Most of the old "phone can't change X" class is fixed.  What remains:

1. **Five web-only settings surfaces:** delivery channels (email/phone/Pushover/Twilio/push targets), the watchlist digest switch, auto-resume-on-boot, provider API keys + per-key route, and connected-account add/edit.  Delivery channels and digest first — they gate whether the phone owner receives anything at all.  Keys and broker credentials may stay web-only deliberately by credential policy — if so, say so in a parity ledger instead of leaving it implicit.  Size L total (M for channels+digest), med.
2. **Sentence-gap sweep (the owner's most-enforced rule, violated at scale):** `field-defs.ts` uses `".&nbsp;&nbsp;"` between sentences in every hint — JSX collapses that to one space on the web, and the identical strings ship to the phone where `Text` preserves them, so the two surfaces render the same sentence differently.  36 Swift `Text` strings across 17 screens use plain double spaces.  Mechanical sweep to `"\u00A0 "` / `"\u{00A0} "`, starting with `field-defs.ts`, plus a CI grep test forbidding `[a-z].  [A-Z]` inside user-facing literals.  Size M, low.
3. **Casing drift between the two definition sources, on the same phone screen:** web guardrail defs follow the fleet standard (Title Case labels, sentence-case values); the supplementary defs invert both ("Holding horizon" label, "Annotate Only" value).  Normalize `settings-definitions.ts` and pin with a casing assertion.  Size S-M, med (shipped Dec 15 — owner sign-off on wording).
4. **Three unpinned contract seams:** snapshot↔`PolicySummary` is hand-duplicated on both sides with a dead field (`proposalExpiryMinutes` documented as never serialized); `SettingsDefinitionsTests` decodes a hand-written inline JSON instead of the real builder output; `normalizePolicyPatch`'s numeric table is pinned one-representative-per-class.  Fix: golden fixtures written by vitest into the iOS test bundle + a totality test.  Size M, low.
5. **`src/lib/money.ts` — the rounding primitive 89 modules import, with a documented broker-422 history — has no unit test.**  One boundary-case test file.  Size S, low.
6. **CI gaps:** (a) the ST-4727 server-fault→400 class was fixed per-route; nothing stops route #13 regressing — a shared route-error wrapper defaulting to 500 plus an allowlist test is the systemic fix; (b) same shape for the unbounded-read class with a shared `parseLimit()`; (c) vitest sharding across 2-3 hosted runners would halve PR feedback while keeping the single `verify` gate (single-lane policy is deliberate — owner call); (d) a dedicated `quote-cascade-budget` test.  Size S-M each.
7. **Scheduled CI failures alert nobody:** nightly e2e (9:17) and the nightly canary have no failure watcher — a red nightly Playwright run (the only end-to-end web gate) can sit unnoticed for days.  One small watcher job posting to the existing Zulip webhook, mirroring the two alert scripts the repo already runs.  Size S-M, low.
8. **Docs drift:** STATUS.md last touched Dec 9 and PLAN.md Dec 3, yet Dec 15 merged ~5,000 lines of settings pipeline + Sentry attribution with no rollout note — a future lane cannot reconstruct the parity design from docs; and `docs/architecture-blueprint.md` still frames RAG around Pinecone with no superseded banner (reality: Qdrant default since ST-4598).  Write the handoff entries; add the banner.  Size S, low.

**Settings matrix (summary).**  Now at parity: guardrails policy fields (same source, test-pinned), model selection, strategy authority/state, profiles, LLM budget, proxy, data-source toggles, sharing, notification events, webhook, price alerts, mutes, consent, deletion/session revoke.  iOS-only by design: app lock, APNs push, theme forced light.  Web-only (the gap): delivery channels, digest, auto-resume, API keys, broker add/edit.  Cosmetic web-only: ticker-logo style, appearance.

**Verified clean:** light-theme default on both platforms (storage-denied stays light; iOS forces light); Coolify `watch_paths` complete and honest; health endpoint honest (release sha, scheduler-stale alerting, degraded projections); policy-field UI totality genuinely pinned by test.

---

## 8. Parity summary (iOS ↔ web console)

Web ahead: orders (replace-at-market, est closing P/L, price provenance, TIF column), Results (thesis scorecards, model-class stats, signal health, lookahead audit), Strategy page depth, Macro as a dedicated board, admin diagnostics.  iOS ahead: push notifications, app lock, tab pinning, offline snapshot cache, partial-data approve gate.  Both missing (shared gap): session/trade-date labeling on orders and fills.  Deliberate, documented: broker/API-key management stays a Safari handoff (worth an explicit parity ledger line).  Bottom line: parity is close; the remaining gaps are the orders-desk cluster, the five web-only settings surfaces, and the two missing read-only surfaces (Macro, Decisions).

---

## 9. Owner decisions requested

1. **Kalshi rail:** fix the gateway per 2.1, or disable/gate it until fixed — it currently fabricates fills and masks failed placements.
2. **iOS replace-at-market** (typed live confirm parity with web) — behavior addition on the money path.
3. **Browser notifications while the console tab is open** — new notification channel.
4. **Chat streaming (SSE)** — server route + iOS follow-up.
5. **Display timezone setting** (Device / New York / Chicago / UTC) vs the current hardcoded Central — the owner ruling pins CT today; a setting changes that.
6. **Tiingo in the enrichment cascade:** drop for free keys (news 403s) and reserve for history, or keep as a Yahoo fallback; same call on defaulting Finnhub's recommendation drop.
7. **Keys/broker credentials staying web-only** — confirm and record in the parity ledger.
8. **Massive after FINRA short interest lands:** keep as paid tie-breaker or deregister (stops 2 paid calls/symbol).
9. **CI sharding** (keeps one logical `verify` gate; single-lane policy is deliberate today).
10. **M4 per-model capability** (already the open ST-4723 item): one shared read-only per-model capability used by web and iPhone, with Flash-only / exact-M4 / capability-unknown fixtures; unknown never renders as verified and never hides the explicit M4 opt-in; M4 stays out of defaults and Select All.  Current main confirmed to have no capability fields in the mobile contract (`src/lib/mobile-strategy-model-contract.ts`), so the gap is real and buildable.

---

## 10. Suggested landing waves (uncontroversial first, each with its own rollout note)

- **Wave 1 — correctness/polish sweep (S items, low controversy):** console error boundary; root not-found; OG image; llm-usage race; probe-error copy; admin gate redirect; casing/ellipsis/dead-code; FreshnessStrip label mapping; caps honesty lines; EquityChart memo; iOS silent-failure trio + error helper + day-grouping memo + searchable proposals; `money.ts` test; quote-cascade-budget test; scheduled-CI failure watcher; docs handoff entries + blueprint banner.
- **Wave 2 — session/trade-date labeling cluster:** thread `marketHours` onto snapshot orders/fills; session chips on both platforms; `useNow`/TimelineView ticks for run-state and pills; CT receipts on iOS; overnight trade-date sub-label.  This closes Jet's acceptance case on both platforms.
- **Wave 3 — cascade efficiency (the S/M request-savings items):** calendar parser field recovery; nasdaq-quote sub-call pruning; TIINGO_DROP_NEWS default; AV calendar-only mode; Finnhub pruning; cache caps + durable seeds; ETags; single-flight generalization.
- **Wave 4 — backend reliability:** Kalshi fix (after the owner's rail decision); fire-and-forget notifications; cap-aggregate columns; red-team columns; stuck-fill write skip; reconcile-lane escalation; fingerprint dedup column; 1s sleep; N+1s; run-id column.
- **Wave 5 — parity build-out:** delivery channels + digest on iOS; unified price alerts; Macro + Decisions read-only surfaces; Home thesis card; positions Protection; nightly universe backfill + FINRA short interest; then the owner-decision items.
