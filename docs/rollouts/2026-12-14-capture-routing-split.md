# 2026-12-14 - capture-routing-split

Jay's thorough-fix ruling (2026-12-14) on the observability drive's two Socratic Trade
capture classes.  Alerting/capture routing only — no trading behavior changes.

## Item 4 — Liveness / Run-Failure / Restart Alerts (SOCRATIC-TRADE-3V, -2R, -2T, -2M)

Before: `alertLivenessWarning` captured every liveness warning type at Sentry `error`,
and `reportRestartLoop` captured at `fatal`, so diagnostic streaks minted error issues
(226 restart-loop events on -2M alone).

After — a deliberate split in `src/lib/db-health.ts` and `src/lib/boot-ledger.ts`:

- Diagnostic by default: liveness warnings capture at `warning` with
  `health.failure_class: persistent-degradation`, and every warning also lands as a
  structured `liveness.warning` log (`logWarn`) carrying warning type, degraded hours,
  state signature, and account label.  Restart loops likewise always write a structured
  `boot.restart_loop` warning log with the full assessment context.
- Paging class only: `run_failure_streak_halted` (trading auto-halted) and episodes that
  reach the escalation window keep one `error` capture, now tagged
  `health.failure_class: paging` plus `health.paging: true`.  That is the established
  PagerDuty route in this codebase — Sentry alert rules routing on level plus the
  `health.failure_class` tag to Firefighter/PagerDuty, the same route the downtime and
  scheduler alerts use; there is no direct PagerDuty client in the repo, and dropping the
  paging class below `error` would silently stop halted-trading pages.  The restart-loop
  capture drops from untagged `fatal` to the same tagged paging class.

## Item 5 — Transient Upstream Provider Failures (13 synthetic issues)

The capture helper is `alertConnectionFailure` in `src/lib/db-health.ts` (the RAG lanes
have the parallel `alertRagConnectionFailure` in `src/lib/vector-db.ts`, which already
classifies the same way).  The streak walk in `flushApiHealthBuffer` already classified
transient blips, but direct callers of the helper never passed that classification, so a
first transport blip or a 429 captured at `error` and paged like a hard outage.

- The helper now classifies the failure text itself when the caller did not classify the
  streak: transient-network texts (connection failures, provider timeouts —
  `isTransientHealthFailure`) and expected-limit texts (429 / quota —
  `isSoftHealthFailure`) are record-only: audit row plus a `warning` capture tagged
  `transient-network` / the `connectionHealthFailureClass` value, no operator push.
- Genuine failures stay `error` / `hard`: HTTP 5xx (the provider answered and is down —
  the deliberate negative-side invariant in
  `test/health-transient-network-classification.test.ts`) and 401/403 auth/config.
- The streak walk passes a new `escalated` opt so an aged transient streak or a
  hard-poisoned streak still ends at `error`; a persistent transport outage still pages.

Dispositions by evidence:

- SOCRATIC-TRADE-2E (RAG ingest text budget) is NOT an upstream transient and NOT an
  error capture: it is our own deliberate daily ingest cap
  (`RAG_INGEST_MAX_TEXTS_PER_DAY`), already captured at `warning` behind a 6h cooldown
  with an unthrottled per-batch audit line.  No change.
- SOCRATIC-TRADE-3C (twelvedata 429 → 502 "Failed HTTP Operation") is a browser-side
  Sentry HTTP-integration capture (platform `javascript`), not emitted by either server
  helper.  No change here; it needs an SDK-integration decision, not a helper edit.
- SOCRATIC-TRADE-1X (OpenRouter embed) goes through the RAG helper, which already
  routes embed timeouts and transport blips to `warning` inside the escalation window
  and escalates persistent outages to `error` by design.

## Tests

New: `test/capture-routing-split.test.ts` — direct-caller transient/429 → warning with
no page; 5xx/401 → error/hard; escalated transient → error; plain run-failure streak →
warning diagnostic; halted streak → error tagged paging.
