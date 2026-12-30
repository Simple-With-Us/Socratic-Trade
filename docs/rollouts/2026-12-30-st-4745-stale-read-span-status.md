# 2026-12-30 ST-4745: expected stale 409 no longer counts as a failed request

## Context
PagerDuty #813 (ST production span failure rate) fired at 5:13 AM CT.  The raw Sentry sample behind it was tiny:  6 `http.server` rows, 2 of them errors, both 409 from the market price route at 5:07:17 and 5:07:19 AM CT.  Sentry's "20 of 60" figures are weighted estimates, not request counts.

409 `stale` is the designed answer when the newest close is behind the latest completed session (ST-3845).  Congress.Trade then tries its next provider.  The app log shows history providers failing for RYH and VRNS in the same seconds, which likely explains those two answers.

## Decision
Mark that one response `ok` in `beforeSendSpan`.  The HTTP contract is unchanged.  `beforeSendSpan` is used because SDK 11 streams spans and ignores `beforeSendTransaction`.

Stale series still count in `congress_share.stale_price_withheld`, and provider errors are still logged.

## Touched files
- `src/lib/sentry-expected-status.ts` (new)
- `sentry.server.config.ts`
- `test/sentry-expected-status.test.ts` (new)
- `STATUS.md` not updated: the relay could not write the 960 KB file (two tries, no change).

## Verification
- `npx vitest run` on the new test: 9 pass (isolated harness, not the full repo suite).
- Run against `@sentry/node` 11.29.0 with a capturing transport: a 409 from the price route was sent as `ok`; a 502 from it and a 409 from another route stayed `error`.
- Full suite and build: CI on the PR.

## Still open
- ST-4746: price history backups are failing (Tradier 401 from the Sandbox account's token, Yahoo and Marketstack 429).  Likely why some symbols lacked the latest close.
- ST-4747: `beforeSendTransaction` redaction is not running under span streaming.
