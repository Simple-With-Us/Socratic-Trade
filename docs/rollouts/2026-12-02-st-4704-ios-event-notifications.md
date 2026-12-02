# ST-4704: Native notification event filters

## Context & Objective
Let the iPhone edit the website’s Event notifications filter for the signed-in user across broker accounts.

## Changes Made
- `app/api/mobile/notification-events/route.ts`: authenticated GET and revision-checked PUT for known event toggles only, returning labels from the web’s event catalog. Audits the event patch without including other settings.
- `ios/SocraticTrade/HomeView.swift`, `ios/SocraticTrade/NotificationEventSettings.swift`, `ios/SocraticTrade/MobileAPIClient.swift`: native Alerts subpage, explicit Save and Reload, session scoping, and HTTP state.
- `test/mobile-notification-events-route.test.ts`, `ios/SocraticTradeTests/NotificationEventSettingsTests.swift`: isolated HTTP/storage and Swift patch regressions.
- `STATUS.md`, `PLAN.md`, and this note.

## Decisions & Trade-offs
The saved filter remains shared, not a broker setting or a device registration. Unknown saved IDs and the delivery-only watchlist digest are untouched. The editor neither changes notification channels nor sends alerts. It does not introduce a second setting or trigger orders or model calls.

The PUT starts an immediate SQLite transaction before reading the revision. This keeps stale edits on the conflict path rather than attempting to upgrade a potentially invalid WAL read snapshot.

## Verification State
- `NODE_ENV=test node_modules/.bin/vitest run test/mobile-notification-events-route.test.ts`: three tests using an isolated temporary database, including stale revision rejection. Also ran the existing two-connection WAL regression suite at `test/sqlite-peer-read-busy-snapshot.test.ts`.
- `node_modules/.bin/eslint app/api/mobile/notification-events/route.ts test/mobile-notification-events-route.test.ts` and `node_modules/.bin/tsc --noEmit --incremental false`.
- Hosted unsigned Swift/XCTest, server deployment and TestFlight distribution are separate gates; no live edits or notification sends were made.

## Next Steps & Blockers
Verify hosted iOS compilation and tests and complete normal release. In a non-live fixture, save a filter on iPhone and read it from the web without sending an alert. iOS delivery-channel editing remains independently scoped.

## Zero-Code Findings
The daily watchlist digest already has a dedicated Delivery preference; it does not consume this event filter. Keep it out of the event toggle list.
