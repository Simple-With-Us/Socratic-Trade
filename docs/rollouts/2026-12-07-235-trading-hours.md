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
- `ios/SocraticTrade/MobileModels.swift` — the run-state word treats overnight and pause as paused for automated runs (matching the server decision below).
- `ios/SocraticTrade/AppComponents.swift` — the session banner gains Overnight Session and Daily Pause labels.
- Tests: `test/market-hours.test.ts` and `ios/SocraticTradeTests/NYSEMarketSessionTests.swift` cover the Sunday open, the 8–9 PM pause, the 9 PM rollover and trade date, the after-midnight leg, the Friday close, and the holiday-evening rules.

## Decision: automated execution does NOT expand overnight

Session, status, and data awareness move to the full 23/5 schedule.  Automated strategy runs do not: `isRunAllowedNow` keeps overnight and pause run-closed even when an account's extended-hours policy is on, because the overnight session is thin, is limit-only at the venues that support it, and is not offered by every broker this app routes to.  Protective-exit routing is likewise unchanged — synthetic stops keep their pre/post marketable-limit routing and otherwise queue to the next open rather than routing into the overnight session.  Widening automated execution into the overnight session is an owner decision for a later change, not a side effect of this one.

## Broker overnight support (checked 2026-12-07)

- Alpaca: yes.  24/5 overnight (8:00 PM – 4:00 AM ET via ATS venues plus the 9:00 PM – 4:00 AM ET exchange session), limit orders only, day/gtc, overnight-tradable NMS symbols, and the account must be enabled for overnight trading.  This app does not enable overnight order routing in this change; the hours metadata records the capability only.
- Robinhood: yes, for a subset.  The 24 Hour Market runs Sunday 8:00 PM – Friday 8:00 PM ET for select stocks and ETFs, whole-share limit orders only, ATS execution.  This app's Robinhood order path is not changed to route overnight in this change.
- Tradier: no.  Tradier offers pre-market and after-hours only; it does not route to the overnight session.  Overnight order routing is NOT enabled for Tradier.
- Public / eToro / Webull defaults: no overnight session is recorded for them in this app.

## What did not change

- Regular-hours order flow, time-in-force handling, and the `extended_hours` broker flag (which still means the 4:00 AM – 8:00 PM ET extended day, not the overnight session).
- Scheduler cadences and background jobs: they key off the session classifier and the run gate above, so no job starts running overnight as a side effect.
- Quote staleness that is regular-hours by design (`isMarketOpen` callers) keeps its prior meaning.
