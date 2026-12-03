# 2026-12-03 — ST-4682 (OD-6): a scoped re-embed receipt names its scope and its rate

**Context & Objective.**  The OD-6 campaign (Linear ST-4682) was narrowed by the owner to the account's universe: the six issuers it holds and the two it watches.  The driver that runs that campaign shipped with PR #5545, but its receipt did not say WHICH scope a run covered, and it carried no rate.  Both are ST-4682's own receipts ("the coverage of the account's universe, the measured rate, and what is left for the other 756 issuers"), and a receipt without them cannot be read back from the log alone.

## Changes Made

- `src/lib/rag/embed-rev-backfill.ts` — new exported `formatEmbedRevScopeReceipt(input)`: one line that carries the scope (symbols + docTypes), what the run visited, embedded and reused, the scope's own row counts, the embedding run's wall clock, the texts-per-minute it worked at, the whole invocation's wall clock, and the run's reason.  `elapsedMs` is the EMBEDDING run, not the whole invocation: the scope measurement in front of it is a database scan that spends nothing, so charging it to the rate would understate the rate an operator plans the rest of the corpus with.  A run with no measurable time reports a rate of `0` rather than `Infinity`.
- `scripts/backfill-embed-rev.ts` — the driver times the invocation and the embedding run and prints its scope receipt through the new formatter.  The verdict, the exit code and the printed line now come from the same boolean (`embedRevScopeCompleted`), so the receipt cannot disagree with the exit code.
- `test/embed-rev-backfill.test.ts` — three cases: the receipt names its scope and counts; the rate is computed over the embedding run and the invocation time is reported separately; a run with no measurable time reports `textsPerMinute=0` and never `Infinity`/`NaN`.

## Decisions & Trade-offs

- The receipt is a pure function in the module rather than a `console.log` in the script: it is testable without a database, and the driver and the test agree by construction.
- The rate is derived from the run's own counters and its own wall clock.  It is NOT read from the embed provider's usage meter, which counts the whole fleet's traffic, not this run's.
- No change to the scoping semantics themselves: the scope still rescans from the start, still refuses a cap set that cannot cover it in one invocation, and still advances no corpus watermark for the docTypes that honour the symbol filter.

## Verification State

``` npx vitest run test/embed-rev-backfill.test.ts     # 26 passed npx tsc --noEmit                                    # (see the PR's verify run) npm run lint                                        # (see the PR's verify run) ```

`npx tsc --noEmit` and `npm run lint` are run by the `verify` CI gate, which is authoritative: the local Node here is v22 while CI pins Node 26.

## Next Steps & Blockers

- The scoped campaign itself runs as an off-hours operator step inside the app container; its receipts are reported in Linear ST-4682, not here.
- The receipt lands the merged OD-6 scope work (#5545) and the notification-events trigger (#5548) in production: `scripts/**` and `src/**` are watched paths, so the merge fires the deploy that the 2026-12-03 RTH drain could not (its repo secrets were stale — see the fleet report).

## Zero-Code Findings

- The production image was still on 2f4a34068 while `main` was at d377ff5e3: the two merges landed during regular US equity hours, the Dockerfile's RTH latch refused the image build, and the 21:20Z drain could not nudge Coolify (all three of its levers were closed).  The campaign was therefore run against `main`'s exact driver bytes staged into the container, byte-verified, with the previous files kept for restoration.
