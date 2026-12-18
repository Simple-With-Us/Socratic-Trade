# 2026-12-16 - zc-4741-kalshi-execution-halt

## Summary

- Kalshi is now an INFORMATION-ONLY venue (owner ruling, Dec 16, 2026: "kalshi is really for getting information to help make market decisions mainly so for now if this is about traded execution with kalshi then just stop anything like that and actually use it for intended uses").  Every Kalshi order-placement path refuses before any broker network call — no synthesized order ids and no fabricated fills, ever.  Existing Kalshi connected accounts, positions, and orders keep rendering read-only from broker-truth fields only.  The information feeds (Kalshi market/event data, Kalshi macro context in strategy prompts) are untouched and keep working.

## Why

- The Dec 2026 app-improvement report (section 2.1) found the Kalshi gateway fabricated execution truth: `placeEquityOrder` returned `filledQuantity: count` and `averagePrice: limitPrice ?? 0.5` unconditionally, and a failed POST fell through to a synthesized `kalshi-<timestamp>` order id with `state: "placed"` — the app reported orders the broker may never have received, and the invented estimates consumed the daily cap.  The owner then ruled Kalshi out as an execution venue entirely, so the fix is refusal at the source rather than a repaired fill mapping.

## Files

- `src/lib/kalshi-broker.ts` — gateway.  `placeEquityOrder` now audits `kalshi_order_placement_refused` and throws the information-only refusal (`KALSHI_INFORMATION_ONLY_MESSAGE`) BEFORE any network call; the old synthesized-id / fabricated-fill body is deleted.  `reviewEquityOrder` keeps its estimate but carries the information-only alert.  `cancelEquityOrder` stays available (risk-reducing) but is broker-truth: a failed/unknown cancel reports `state: "failed"` instead of a fabricated `"canceled"` (new `kalshi_order_cancel_failed` audit).  `getEquityPositions` computes exposure/average cost only from broker-reported `market_exposure*` fields; when the broker reports none, the row keeps its quantity and marks `marketValueSource: "unknown"` instead of a fabricated price.  `getPortfolio` no longer invents a 10,000 demo cash balance when the balance read fails (unknown -> 0).  Removed three pre-existing unused imports.
- `src/lib/kalshi-trading.ts` — event-contract sleeve module.  `placeKalshiEventOrder` is disabled at the source: it returns `{ status: "blocked" }` with `KALSHI_INFORMATION_ONLY_BLOCK_REASON` before input validation, policy evaluation, credential checks, or fetch — dry-run receipts included.  `cancelKalshiEventOrder` stays available for leftover resting orders.  Dead `kalshiBodyFor` removed.  `evaluateKalshiOrderPolicy` / `assertKalshiOrderInput` kept for the cancel path and tests.
- `src/lib/venue-contract.ts` — a kalshi account now derives `sides: []` (same shape as the parked-Public state) and an information-only prompt line, so the LLM gate rejects every proposal side for a kalshi active account.
- `src/lib/venue-contract-pure.ts` — `buildPromptLines` Kalshi branch rewritten: no more "autonomous event-contract trading agent / Propose Yes contracts" invitation; Kalshi lines now say information-only, never propose.
- `app/api/connected-accounts/route.ts` — POST refuses new Kalshi connections with an honest 400 (information-only venue); "kalshi" removed from the accepted broker list and its dead credential/label/baseUrl branches deleted.  GET keeps listing existing kalshi rows read-only.
- `app/console/settings/brokers.tsx` — "Connect Kalshi" button, `KalshiConnectSheet`, and connect state removed; the Kalshi capabilities sheet stays for existing accounts and now carries an information-only notice.  Row/capability rendering for existing kalshi accounts untouched.
- `app/console/settings/lib.ts` — `connectKalshiAccount` helper removed (the API refuses the call it made).
- `app/console/guardrails/field-defs.ts` — the two `eventContractsEnabled` hints now say the toggle is retained for history and can no longer permit placement (real U+00A0 sentence gaps preserved in bytes).
- `src/lib/types.ts` — `EquityPosition.marketValueSource` gains the `"unknown"` member (broker reported no usable value; the number is a placeholder zero, not a price).
- `src/lib/order-position-invariant.ts` — any non-quote `marketValueSource` (`"cost_basis"`, now `"unknown"`) marks the held position unpriced so a dollar exit can never size off it.
- `test/kalshi-broker.test.ts` — pins refusal-before-network (fetch spy never called, including with live credentials and including through the composed `getBrokerGateway` with a kalshi active account), truth-only position mapping (priced / dollars / unknown rows), cash-unknown, failed-cancel honesty, review alert, and the unchanged capability surface.
- `test/kalshi-trading.test.ts` — pins that EVERY placement is blocked (dry-run policy and fully-armed live policy) before validation and fetch, cancel dry-run still works, input-validation tests kept.
- `test/venue-contract.test.ts` — new case: kalshi venue contract has no order sides, carries the information-only lines, and no "Propose Yes contracts" invitation survives.

Untouched by design: `src/lib/kalshi.ts` (market/event data feeds), `src/lib/kalshi-macro.ts` + `policy.kalshiMacroEnabled` (default ON; macro context injection), `src/lib/strategy.ts` event-line consumption (`fetchKalshiMacroContext` at the prompt builder), `src/lib/mobile-api.ts` and `ios/**` (no Kalshi broker-selection surface exists on either).

## Decisions & Trade-offs

- Refusal is a THROWN error at the gateway rather than a failed receipt: callers already classify gateway throws as blocked proposals, so nothing consumes the daily-notional cap and no order row is persisted for a trade that never reached a broker.
- Cancels deliberately stay reachable on both paths (gateway + `cancelKalshiEventOrder`): cancelling is risk-reducing and must be able to clean up resting orders placed before the halt.  The cancel receipt is now broker-truth instead of a fabricated "canceled".
- The `eventContractsEnabled` policy flag and its Guardrails UI are retained (honest hint text) rather than deleted: historical rows and per-account settings keep rendering, and the flag is inert for execution because both execution paths block first.
- Kalshi raw order statuses (`resting`/`executed`) are NOT mapped into the shared order-state vocabulary (report 2.1's mapping suggestion).  With placement disabled there are no new orders, historical rows render their broker-truth status read-only, and no reconciliation booking can occur because the gateway never fabricates fills.  Declined as dead-scope for this halt; revisit only if execution ever returns.
- The keyless-demo 10,000 cash default was removed rather than kept behind a demo guard: an invented balance is exactly the fabrication class the owner ruled out, and unknown renders as 0.
- No live broker calls anywhere — tests stub `fetch` (spy or canned responses); nothing in the change exercises real Kalshi endpoints.

## Verification

- `npm ci --no-audit --no-fund` — exit 0 (lane install).
- `npx tsc --noEmit` — clean.
- `npx eslint <all 13 touched files>` — exit 0; only pre-existing grandfathered warnings remain (`react-hooks/set-state-in-effect` x2 in brokers.tsx, on code this change does not touch).
- `npx vitest run test/kalshi-broker.test.ts test/kalshi-trading.test.ts test/kalshi.test.ts test/kalshi-macro.test.ts test/venue-contract.test.ts test/venue-contract-pure-boundary.test.ts` — 6 files / 63 tests passed.
- `npx vitest run test/order-position-invariant.test.ts test/order-position-invariant-properties.test.ts test/order-position-invariant-lanes.test.ts test/connected-accounts-route.test.ts test/connected-account-performance-route.test.ts test/settings-definitions.test.ts test/copy-rules-lint.test.ts test/strategy-prompt-safety.test.ts test/console-client-import-boundary.test.ts` — 9 files / 119 tests passed.
- `npx vitest run test/guardrails-essentials.test.ts test/guardrail-copy.test.ts test/mobile-trade-commands.test.ts test/quote-observation.test.ts` — 4 files / 41 tests passed.
- Final re-run after import cleanups: 8 suites / 125 tests passed (kalshi, venue-contract, order-position-invariant, connected-accounts-route).
- Full suite + build runs in CI (`verify`); targeted suites were run locally per lane convention.

## Follow-ups

- iOS/console surfaces that display Kalshi positions could later surface the `marketValueSource: "unknown"` marker visually (today the number renders 0); display change only, no behavior dependency.
- The `KALSHI_LIVE_ORDERS` env kill switch and `kalshiLiveOrdersEnabled` policy knob are now moot for placement; a future cleanup can retire them (and the `cancelKalshiEventOrder` live leg) once the owner confirms the halt is permanent.

## Blockers

- None.

## Replaced Docs

- None.  This note supersedes nothing; it partially dispositions the gateway findings in the Dec 2026 improvement report (section 2.1) per the owner's information-only ruling.
