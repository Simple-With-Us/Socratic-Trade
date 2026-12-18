# 2026-12-16 - zc-4741-session-trade-date

Lane branch `zc/4741-session-trade-date` (based on main `e7f292ad8`).  Implements the session-labeling cluster of the December 2026 improvement report (sections 4 iOS and 5 web console; owner order of Dec 16: "fix all the session and trade date issues").  Report: `docs/reports/2026-12-16-app-improvement-report.md` (read-only lane copy at `apps/lanes/Socratic-Trade/zc-improvement-report/`).

## Summary

Server, web console, and iOS now all show WHICH SESSION an order or fill belongs to, and fills executed inside the overnight session carry their broker TRADE DATE.  The shared gap named in the report ("both missing: session/trade-date labeling on orders and fills") is closed end to end.

- **Server.  ** Placement already stamped `marketHours` on `EquityOrderInput` (src/lib/types.ts:3049) and the broker echoed it back, but the snapshot dropped it.  Now:
  - `mapAlpacaOrder` reads the broker's `extended_hours` order flag into `EquityOrder.marketHours` (true  ->  `extended_hours`, false  ->  `regular_hours`, absent/null  ->  undefined  -  never invented).
  - `mapTradierOrder` reads Tradier's `duration` (`pre`/`post`  ->  `extended_hours`; `day`/`gtc`  ->  `regular_hours` per Tradier's own contract that extended-session fills need a pre/post duration; unknown stays undefined).  Robinhood sends no signal and stays undefined.
  - Fill rows get two derived display fields attached at snapshot build time (`src/lib/fill-session-fields.ts`, applied to `performance.fills` in `src/lib/dashboard.ts`): `marketHours` from the fill's linked proposal, and `tradeDateEt`  -  the broker trade date for fills inside the overnight window, derived from `filledAt` under the 23/5 rollover documented in `src/lib/market-hours.ts` and mirrored in `ios/SocraticTrade/NYSEMarketSession.swift` (the 21:00-24:00 ET evening leg keys to the NEXT ET calendar day, the 00:00-04:00 leg to the same day).  Fills outside the overnight window carry no `tradeDateEt`  -  their trade date is just their own ET calendar day.
  - Both flows reach the web (`/api/dashboard`) and the phone (`/api/mobile/snapshot`) because the snapshot passes the enriched rows through.  The FIFO/P&L math reads the unenriched rows; only the display tail is rewritten.
- **Web console.  **
  - Orders: a session chip (Overnight / Regular) now renders beside the TIF chip on working-order desktop rows, the finished-order desktop row, and both mobile cards (the working card also gains the TIF chip it never had).  `app/console/orders/page.tsx`.
  - Approval card: the placement-time session chip renders in the header beside the reality chip.  `app/console/components/approval-card.tsx`.
  - Fill receipts (Activity fills tab): session chip + a "Trade date Tue" sub-label when `tradeDateEt` is present; day groups stay Central per owner ruling.  `app/console/activity/order-fills-list.tsx`.
  - Run-state chip: `StateChip` and `RunStateButton` now evaluate the market window on the shared `useNow(30s)` clock (`app/console/lib/use-now.ts`) so crossing 16:00/20:00/21:00 ET with no incoming snapshot cannot leave "Running" on screen (report 5b).  `app/console/components/chrome.tsx`.
  - FreshnessStrip maps the raw session enum to words: Pre-market / Regular session / Post-market / Overnight session / Settlement pause / Closed (report 5c).  Shared word tables live in `app/console/lib/session-labels.tsx`.
- **iOS.  **
  - `MobileModels.swift`: `EquityOrder.marketHours`, `FillEvent.marketHours`, `FillEvent.tradeDateEt` decode as optional strings  -  absent fields are nil, no chip, no crash.
  - `MarketsView` order rows: uppercase TIF pill (the web pattern), broker-reported session pill (Overnight / Regular), and a policy x broker session-eligibility line (`DeskCopy.orderSessionEligibilityLine`, mirroring the web Guardrails overnight line, from `policy.permitExtendedHours` + broker; unknown policy renders no line).
  - `ProposalsView` proposal cards: uppercase TIF pill in the header beside the side pill.
  - Fill receipts render Central via the existing `AppFormat.dateTimeCentral` and gain a "Trade date" line (`AppFormat.tradeDateLabel`) when `tradeDateEt` is present: `SymbolInfoSheet` `FillDetailCard`, `ActivityView` `FillActivityRow`, `ResultsView` `FillReceiptRow`.
  - Audit Log day grouping defaults to the Central calendar (`AuditDayGrouping.centralCalendar()`), matching the web's CT day groups; `AppFormat.dayHeading` formats Central to match.
  - A shared `MarketClock30s` (`TimelineView(.periodic(by: 30))`, the freshness banner's exact pattern) re-evaluates the session/run-state words on `HomeView` (`ReadyHomeHero`, `AgentOverviewCard`, `StrategyControlsCard`), `ActivityView` (`SchedulerActivityCard`), `GuardrailsView` (`authorityCard`), and `InsightsView` (portfolio brief) instead of freezing at body-render (report 4, Jet's stale-pill case).
- **Contract pin.  ** `test/snapshot-session-fields.test.ts` builds fixture rows with the REAL mappers/enricher and pins `ios/SocraticTradeTests/Fixtures/order-fill-session-contract.json`; the new `ios/SocraticTradeTests/SessionTradeDateContractTests.swift` decodes that fixture with the real Swift types.  Regenerate with `UPDATE_SESSION_CONTRACT_FIXTURE=1 npx vitest run snapshot-session-fields`.

## Why

The Dec 16 owner order and the report's acceptance-case answers (5a/5b/5c and the iOS stale-pill/orders/receipt items): a resting GTC order's overnight eligibility was invisible on every surface, an overnight fill at 00:30 ET Tuesday rendered under "Monday", receipts used the device clock, and session words froze at body-render.  Placement and the broker already knew the session; the snapshot simply dropped it.

## Files

Server:
- `src/lib/types.ts`  -  `EquityOrder.marketHours`, `FillEvent.marketHours`, `FillEvent.tradeDateEt` (all optional).
- `src/lib/market-hours.ts`  -  `overnightFillTradeDateEt(filledAt)` with a shared (memoized) ET wall-clock formatter.
- `src/lib/fill-session-fields.ts`  -NEW pure `enrichSnapshotFillRow(fill, proposal)`.
- `src/lib/alpaca.ts`  -  `mapAlpacaMarketHoursRead` wired into `mapAlpacaOrder`.
- `src/lib/tradier.ts`  -  `mapTradierMarketHoursRead` wired into `mapTradierOrder`.
- `src/lib/dashboard.ts`  -  `performance.fills` enriched after the batched proposal lookup.

Web console:
- `app/console/lib/session-labels.tsx`  -NEW session words, chip titles, `SessionChip`, trade-date weekday.
- `app/console/orders/page.tsx`, `app/console/components/approval-card.tsx`, `app/console/activity/order-fills-list.tsx`, `app/console/components/chrome.tsx`.

iOS:
- `ios/SocraticTrade/MobileModels.swift`, `MarketsView.swift`, `ProposalsView.swift`, `DeskModels.swift`, `AppComponents.swift` (`AppFormat.tradeDateLabel`, Central `dayHeading`, `MarketClock30s`), `ActivityView.swift`, `ResultsView.swift`, `SymbolInfoSheet.swift`, `GuardrailsView.swift`, `InsightsView.swift`, `AuditDayGrouping.swift`.

Tests:
- `test/snapshot-session-fields.test.ts`  -NEW (11 cases).
- `ios/SocraticTradeTests/Fixtures/order-fill-session-contract.json`  -NEW fixture.
- `ios/SocraticTradeTests/SessionTradeDateContractTests.swift`  -NEW (2 cases).
- `ios/SocraticTradeTests/MobileModelsTests.swift`  -  snapshot fixture rows + decode assertions for the new fields.
- `ios/SocraticTradeTests/AuditDayGroupingTests.swift`  -  default-Central grouping case.

## Decisions & Trade-offs

- **Derive, do not migrate.  ** The `fill_events` ledger stores no placement-session column; attaching the two display fields at snapshot build time avoids a schema migration and many insert-site changes, and both fields are pure derivations over data the snapshot already has.  If a future feature needs a persisted value (e.g. history queries by trade date), that is the moment to add the column.
- **Broker-reported, not re-derived, for order sessions.  ** The order chip reflects what the BROKER holds (Alpaca's `extended_hours` flag, Tradier's duration), not the placement input  -  that is the truth about what the broker will actually do, and it survives replaces and owner-placed orders.  Alpaca folds both `extended_hours` and `all_day_hours` inputs into one boolean, so the read side reports the wider `extended_hours`  -  the chip word is "Overnight" either way.
- **`tradeDateEt` only inside the overnight window.  ** Day-session fills get undefined because their trade date equals their own ET calendar day  -  the sub-label would be noise.  The convention function mirrors the trade-date rule in one place (`market-hours.ts`).
- **Tradier `day`/`gtc` map to `regular_hours`.  ** Tradier's own order contract (documented in `tradier.ts`'s `durationFor`) fills extended sessions ONLY on a pre/post duration, so a day/gtc row is factually regular-session-only  -  not an invented value.  Tradier's overnight fallback case (extended-hours limit placed outside its windows gets duration `day`) reads as Regular, which is exactly what the broker will do.
- **Fill sessions come from the linked proposal; stops/external orders show nothing.  ** Those fills have no placement-time session recorded, so no chip renders.
- **Swift conservative.  ** No local Swift build exists in this lane; every Swift change follows an existing in-file pattern exactly (`TimelineView(.periodic(from:by:))` from `SnapshotStatusBanner`, `StatusPill`, `LabeledContent`, `Bundle(for:)` fixture loading), and the hosted `ios-build` workflow is the compiler.
- **Declined (out of cluster):** `AppChromeModifier`'s `deriveRunState` (AppComponents.swift ~1927) also reads the default clock, but it only distinguishes stopped/not-stopped, which is systemState-driven and never market-gated  -  no staleness to fix.  Web `deriveStateInfo` callers on Home/approvals pages re-render on every snapshot replace and were not named by the report.  The report's day-group recomputation perf note (`AuditDayGrouping.groups` per render, ActivityView ~667) is a separate efficiency item, untouched here.

## Verification State

- `npm ci --no-audit --no-fund`  -  clean (648 packages).
- `npx tsc --noEmit`  -  clean.
- `npx eslint` on all touched TS/TSX files  -  0 errors (29 pre-existing grandfathered warnings; verified the two unused-var warnings exist on the base commit via `git stash`).
- Targeted vitest: `test/snapshot-session-fields.test.ts` (11 passed), `test/market-hours.test.ts`, `test/alpaca-order-mapping.test.ts`, `test/no-env-loader-or-dotenv-yaml.test.ts` (96 passed combined), `test/console-live-data-derive.test.ts`, `test/console-orders-lib.test.ts`, `test/console-use-now.test.tsx`, `test/dashboard-coalesce.test.ts`, `test/dashboard-connected-account-pending-counts.test.ts`, `test/activity-tabs.test.ts`, `test/activity-audit-ops-window.test.ts`, `test/policy-ios-contract-fixture.test.ts` (114 passed combined), `test/dashboard-fill-batching.test.ts`, `test/dashboard-order-role-api.test.ts`, `test/dashboard-halt-cause.test.ts` (6 passed), and the iOS-shape suite `test/ios-fleet-sync-project-yml.test.mjs`, `test/ios-manual-signing.test.ts`, `test/apns-deep-link-contract.test.ts` (42 passed).
- Swift has NO local build in this lane (repo rule): the hosted `ios-build` workflow on `macos-latest` is the compiler.  All Swift edits mirror existing in-file patterns exactly; the new test + fixture ride the existing folder-glob test target in `ios/project.yml`.

## Next Steps

- Merge gate: the PR lane opens the PR and waits for `verify` + hosted `ios-build` (this lane pushes the branch only, per its brief; PR opening is the follow-up lane's step).
- After the iOS build lands, confirm `SessionTradeDateContractTests` passes on the hosted runner (it compiles against the same checked-in fixture this branch pins).
- Follow-up (not this cluster): persisted trade-date column on `fill_events` if history queries ever need it; the day-group memoization efficiency item from the report.

## Blockers

- None.  Fleet recall and the report lane were both readable; the fixture regenerated once and pinned on the second run.
