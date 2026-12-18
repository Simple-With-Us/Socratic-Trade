# GB-PUBLISHER: peer EOD cascade stale fallthrough

## Context & Objective

Congress.Trade pulls `GET /api/market/prices/{symbol}` for ADR/OTC/fund tickers and was getting HTTP 502 `{ ok: false, error: "stale" }` even when Yahoo Finance had current closes. Earlier cascade tiers (broker APIs) could return bars one to three sessions behind and short-circuit before Yahoo ran; those stale tails were also cached in memory until the next market close.

## Changes Made

- `fetchDailyOHLC` now accepts a live provider only when `isBarSeriesFresh` passes; stale ≥2-bar responses are held as candidates and the cascade continues to later tiers (Yahoo).
- Stale live fallbacks use `STALE_SERIES_MEMORY_CACHE_MS` (5 minutes) in the in-memory cache instead of `expiresAtRespectingMarketClose`.
- In-memory cache hits are ignored when the cached series is not session-fresh, so retries re-walk the cascade.
- Tests for cascade fallthrough, stale cache TTL, peer `fetchPriceSeries` integration, and fixture clocks aligned with session freshness.

**Files**

- `src/lib/history.ts`
- `test/history.test.ts`
- `test/history-peer-price-route.integration.test.ts`

## Decisions & Trade-offs

- Prefer fresher bars over minimizing provider calls: ADR/OTC symbols where brokers lag are the main beneficiaries; symbols where only stale data exists still return the best available tail (peer route may still 502).
- Stale cache skip applies to all callers, not only `congress-read`, so internal consumers do not pin obsolete broker tails for a full session either.

## Verification State

```bash
npx vitest run test/history.test.ts test/history-peer-price-route.integration.test.ts test/market-read-routes.test.ts
npm run lint
npx tsc --noEmit
npm test
npm run build
```

(Vitest subset above passed in the GB-PUBLISHER cloud seat; full gate run at commit time.)

## Next Steps & Blockers

- Merge to main; Congress.Trade peer retries should observe fewer persistent 502 stale tails on ADR/OTC symbols once fresher Yahoo-backed bars are live.
- No fleet posts from this lane (GB-PUBLISHER owns Zulip/Linear).

## Zero-Code Findings

- Hypothesis confirmed: `acceptLiveBars` previously ran on any ≥2-bar live response without a freshness gate, and memory cache used session-extended TTL even for stale tails.