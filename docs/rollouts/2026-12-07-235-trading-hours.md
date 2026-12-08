# 23/5 Trading Hours — Rollout (2026-12-07)

## What changed

US exchanges (Nasdaq, NYSE Arca, Cboe EDGX, MEMX, 24X) went live with 23/5 trading on Sunday, December 6, 2026.  The app's session model now matches that schedule:

- Trading week: Sunday 9:00 PM ET through Friday 8:00 PM ET, near-continuous.
- Overnight session: 9:00 PM – 4:00 AM ET, Sunday–Thursday evenings.  Trades from 9:00 PM to midnight ET carry the next trading day's trade date; the SIP session rolls over at 9:00 PM ET.
- Day session: 4:00 AM – 8:00 PM ET (pre-market 4:00–9:30 AM, core 9:30 AM–4:00 PM, late 4:00–8:00 PM).
- Daily pause: 8:00 PM – 9:00 PM ET, Monday–Thursday.  No exchange trading in the pause.
- Core regular hours are unchanged: 9:30 AM – 4:00 PM ET, with the official open/close auctions unchanged.  NYSE itself did not extend; NYSE-listed names trade overnight on NYSE Arca and the other participating exchanges.
- Holiday rule: an overnight session exists only when its trade date is a trading day.  The session preceding a full-close holiday does not run, and the session starting on the holiday evening itself (trade date = the next trading day) does.

## Code changes

- `src/lib/market-hours.ts` — `MarketSession` gains `"overnight"` and `"pause"`.  `currentMarketSession` classifies the full 23/5 week, keyed to the trade date for both overnight legs.  New `currentTradeDateEt` exposes the 9:00 PM ET rollover.  `getBrokerMarketHours` gains an `overnight` field per broker (below).
- `src/lib/market-calendar.ts` — new `isExchangeSessionLive` (any 23/5 session).  `isMarketOpen` is unchanged and stays core-session-only; its callers (RTH deploy latch, run staleness, delayed-tape reading) are regular-hours semantics by design.
- `src/lib/mobile-api.ts` — mobile brief session words gain Overnight and Daily Pause.
- `ios/SocraticTrade/NYSEMarketSession.swift` — the device-side classifier mirrors the server, including both overnight legs, the pause, and the holiday trade-date rule.
- `ios/SocraticTrade/MobileModels.swift` — the run-state word treats every live session (overnight included) as running for automated runs, and the pause as paused (matching the server decision below).
- `ios/SocraticTrade/AppComponents.swift` — the session banner gains Overnight Session and Daily Pause labels.
- Tests: `test/market-hours.test.ts` and `ios/SocraticTradeTests/NYSEMarketSessionTests.swift` cover the Sunday open, the 8–9 PM pause, the 9 PM rollover and trade date, the after-midnight leg, the Friday close, and the holiday-evening rules.

## Decision: automated execution DOES run overnight (owner ruling, 2026-12-07)

The first pass of this change kept automated runs closed overnight on a guard the owner had not asked for.  The owner corrected it the same evening: the whole point of changing the app's hours is that automated execution orders work overnight, and under 23/5 the overnight session is a full national-exchange session (consolidated tape, standard clearing, exchange price bands), not the old off-exchange extended-hours arrangement.  There is no separate lesser "extended hours" market anymore: Nasdaq runs a Night session (9:00 PM – 4:00 AM ET) and a Day session (4:00 AM – 8:00 PM ET, with pre/core/late as subparts); NYSE Arca keeps its Overnight/Early/Core/Late labels.

What that means in code:

- `isRunAllowedNow` (`src/lib/market-hours.ts`) no longer gates on the legacy `runDuringExtendedHours` account flag at all.  Runs are allowed in every live session (overnight, pre, regular, post) and closed only when no session exists: the 8:00–9:00 PM ET pause, weekends, and full-close holidays.  Every consumer (scheduler, triggers, strategy-run retry, scheduler presentation, console run-state derivation) inherits this from the one gate.  New `nextRunAllowedMs` gives the next live-session start after a closure (the 9:00 PM ET overnight open), and the scheduler presentation uses it instead of the next day-session open.
- The iOS run-state word mirrors this: overnight, pre, and post read as running; pause and closed read as paused.
- `permitExtendedHours` still gates the OLD `extended_hours` order tag at policy review — that flag is a broker-side order permission, not a session gate.  The `all_day_hours` (23/5 overnight) tag is exempt from it in `src/lib/policy.ts`: a full-session tag is not an old extended-hours order.  Fractional/dollar orders remain regular-hours-only (overnight venues are whole-share).
- Protective exits: the marketable-limit routing that already existed for pre/post now also applies in the overnight session (`extendedHoursExitBufferBps` in `src/lib/protective-exit-routing.ts`), still behind the "App stops in extended hours" toggle and the limit-permission cage, with the same queue-to-open fallbacks.
- Exchange overnight order rules still apply and are enforced per broker at placement, below: limit orders only (no market/pegged orders on the night session), roughly 20% price bands off reference prices, and unfilled night orders expire at session end.

## Broker overnight support and routing (checked 2026-12-07)

- Alpaca: yes.  24/5 overnight (8:00 PM – 4:00 AM ET via ATS venues plus the 9:00 PM – 4:00 AM ET exchange session), limit orders only, day/gtc, overnight-tradable NMS symbols, and the account must be enabled for overnight trading.  In code: the adapter maps the `all_day_hours` tag to Alpaca's `extended_hours=true` flag (REST, MCP, and time-in-force resolution in `src/lib/alpaca.ts`) — that flag is Alpaca's overnight-eligibility mechanism.  The constraint table blocks non-limit overnight entries (`alpaca-overnight-limit-only`) and re-queues non-limit overnight exits to regular hours (`alpaca-overnight-exit-requeue`), mirroring the existing extended-hours rows.  The venue contract offers the session (`knownBrokerLimits` in `venue-contract-pure.ts`: `overnightHours: true`, `marketHours: ALL_SESSIONS`), so the proposal schema can carry the tag — before this change the contract stopped at `REGULAR_AND_EXTENDED` and the adapter and constraint paths could never fire.
- Robinhood: yes, for a subset.  The 24 Hour Market runs Sunday 8:00 PM – Friday 8:00 PM ET for select stocks and ETFs, whole-share limit orders only, ATS execution.  In code: the constraint table blocks any overnight-tagged ENTRY that is not a whole-share limit (`robinhood-overnight-whole-share-limit-only`) and re-queues a non-conforming EXIT to regular hours (`robinhood-overnight-exit-requeue`), under the same never-block-an-exit rule as the Alpaca rows; symbol eligibility stays broker-side, as the table has no market data.
- Tradier: no.  Tradier offers pre-market and after-hours only; it does not route to the overnight session.  In code: the constraint table re-queues every `all_day_hours` order to `regular_hours` with an audited reshape receipt (`tradier-no-overnight-requeue`) — the order rests and becomes eligible at the next session Tradier serves instead of being sent overnight or failed — and the adapter's `durationFor` documents the same fall-back for extended-hours limits placed overnight.
- Public / eToro / Webull defaults: no overnight session is recorded for them in this app.

## What did not change

- Core regular hours, the official open/close auctions, and quote staleness that is regular-hours by design (`isMarketOpen` callers) keep their prior meaning.
- `nextSessionOpenMs` keeps its 9:30 AM / 4:00 AM session-open semantics — that is a cache-TTL contract (`expiresAtRespectingMarketClose`), not the run gate; the run gate's resume math is `nextRunAllowedMs`.
- Scheduler cadences themselves are unchanged; what changed is which sessions the run gate lets them fire in.

## Deploy time gate removed (owner ruling, December 7, 2026)

Merges and deploys for Socratic Trade are no longer gated for time at all.  With the market running 23/5 there is no closed-market window to wait for, so the RTH deploy latch and every clock-based hold around it were removed in this same PR:

- `src/lib/rth-deploy-latch.ts` — `evaluateRthDeployLatch` no longer blocks during regular hours; a weekday RTH build is allowed with the new `rth-allowed` reason.  The build guard that remains refuses only image-noop (docs-only / dockerignored) builds, at any hour, so a no-op cannot swap the named container (#2811).  `HOTFIX=1` and `RTH_DEPLOY_OVERRIDE=1` are still accepted and no longer gate anything time-shaped.
- `.github/workflows/rth-deploy-latch.yml` — deleted.  It carried the push annotation for refused builds and the scheduled 21:20 UTC weekday drain job.
- `scripts/rth-deploy-drain.sh` and `test/rth-deploy-drain.test.ts` — deleted.  The after-close re-trigger job existed only to ship merges the latch had refused.
- `.github/workflows/sentry-deploy.yml` — the Sentry Deploy reporter no longer defers during weekday RTH and no longer re-runs on the deleted latch workflow; it follows CI completions only, and its build-guard step maps only the image-noop skip.
- `src/lib/deploy-freshness-staleness.ts` — the freshness watchdog ages every undeployed commit from its commit time; the latch-lift / drain anchor and the drain cron constants are gone.
- `docs/deployment.md` and the repo `AGENTS.md` — the latch and drain protocol text is replaced with this ruling.
- Tests updated to the new behavior: `test/rth-deploy-latch.test.ts`, `test/deploy-freshness-staleness.test.ts`, `test/ci-workflow-queue-safety.test.ts`, and `scripts/sentry-report-deploy.node-test.mjs`.

Verification recorded at the time of this edit: the updated unit tests in `test/rth-deploy-latch.test.ts` assert the allowed (`rth-allowed`) decision for a weekday RTH instant, and the drain workflow and script are deleted in this same commit (both verifiable from the commit diff).  CI results for the final head and the post-merge deploy verification had not yet run when this note was written, so neither is claimed here; they are recorded in the PR close-out after they happen.

Stale run-state tests corrected in the same PR: `ios/SocraticTradeTests/RunStateDerivationTests.swift`, `test/console-live-data-derive.test.ts`, and `test/scheduler-presentation.test.ts` still encoded the retired extended-hours session gate (paused in pre/post when the legacy flag was off, next run deferred to the next 9:30 AM open); all three now assert the 23/5 behavior.
