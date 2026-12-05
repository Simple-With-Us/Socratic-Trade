# 2026-12-03 — OPS-1150: the RTH deploy drain decides on the pending range, not on the head commit

**Context & Objective.**  The 21:20 UTC RTH drain (`scripts/rth-deploy-drain.sh`) nudges Coolify after the US equity close when a merge landed during regular hours.  On Dec 3 it could not nudge anything (all three of its levers are closed — see OPS-1150 and the fleet report), and while diagnosing it Jet reported a second, independent defect: the drain can skip a queued runtime change and still report success.  This note covers that defect.

## Changes Made

- `scripts/rth-deploy-drain.sh` — the first latch evaluation no longer decides on the HEAD commit's diff alone.  The latch resolves the changed files of ONE commit when `CHANGED_FILES` is unset, so a docs-only HEAD on top of a queued runtime change made the drain exit 0 with "HEAD is image-noop / docs-only; not nudging Coolify" — a silent no-op with the runtime change still undeployed.  A docs-only HEAD is now only a note; the PENDING RANGE (serving revision → `origin/main`) is what decides, and that is evaluated below against the live sha.  The RTH-hours exit (code 2) still short-circuits, and an evaluator failure still exits 1.
- `scripts/rth-deploy-drain.sh` — the PENDING-RANGE evaluation now handles all three of the latch's exit codes instead of only the image-noop one.  A pending range of exit code 2 is a HOLD (the build would be refused during regular hours, so the drain must not trigger it) and any other nonzero exit is an error (exit 1), so an in-hours runtime range can never fall through to the deployment trigger.  Jet's must-fix edge on the first version of this PR: the latch checks image-noop BEFORE market hours, so a docs-only head over a queued runtime change during regular hours is head exit 3 and pending exit 2 — and the pending branch handled only 3.
- `scripts/rth-deploy-drain.sh` — the pending RANGE is now computed fail-closed.  The `git diff` between the serving revision and the expected one had its failure swallowed, so an unfetchable serving revision made the range look EMPTY, which skipped the pending-latch evaluation entirely and reached the trigger with nothing checked (Jet's finding on #5550).  A range that cannot be computed now fails the job, and a range that computes to EMPTY (two revisions with the same tree) is a skip rather than a nudge.
- `scripts/rth-deploy-drain.sh` — one stray em-dash replaced with `--`.  The file's own header says to keep it ASCII, and the repo's operator-script rule says the same.
- `test/rth-deploy-drain.test.ts` — the mixed-range regression, in seven cases: a docs-only head over a queued runtime change reaches the trigger; a docs-only pending range skips; an in-hours runtime range stays latched; a mixed range during regular hours holds (head exit 3, pending exit 2) without reaching the trigger; an unresolvable serving revision fails the job without reaching the trigger; a range that computes to empty is skipped; and a broken pending-range evaluation fails the job.

## Decisions & Trade-offs

- The fix is in the drain, not in the latch.  The latch judges one commit by design (it runs inside the image build, where only the build's own commit exists); the drain is the only place that knows both the serving revision and the pending range, so the drain is where the range decision belongs.
- The head evaluation is kept, because its RTH answer (exit 2) is about the clock and is correct for the head.  Only its image-noop answer is dropped, and only because the range answer supersedes it.
- The regression runs the real script against stubs rather than asserting on its text: the previous drain test was a text check (`expect(drain).toMatch(...)`), which cannot fail when the control flow is wrong.  The mixed-range case fails against the unfixed script with the drain stopping before any trigger call, and passes with the fix.

## Verification State

```
npx vitest run test/rth-deploy-drain.test.ts     # 7 passed
bash -n scripts/rth-deploy-drain.sh              # ok
npx tsc --noEmit                                 # (see the PR's verify run)
npm run lint                                     # (see the PR's verify run)
```

The mixed-range case fails against the unfixed script (the drain stops at the head evaluation, before any HTTP call) and passes with the fix.  ShellCheck runs in the `verify-ops-scripts` CI job, which is authoritative for the shell lint.

## Next Steps & Blockers

- This PR restores the drain's ability to SKIP correctly; it does not give the drain a working credential.  Lever 3's `COOLIFY_DEPLOY` secret exists in the repo but answers 401 on Coolify's deploy endpoint, `COOLIFY_DEPLOY_WEBHOOK_URL` is unset, and lever 1 needs `GH_PAT` with `admin:repo_hook`.  That is credential administration and it is the owner's: it is on OPS-1150 with tonight's evidence.
- The deploy that the drain could not deliver is landing through a watched-path merge instead (PR #5549).

## Zero-Code Findings

- With `CHANGED_FILES` unset, the latch resolves the changed files of a SINGLE commit (the head), so its image-noop answer is a statement about that commit, never about the range between the serving revision and `origin/main`.  Any caller that treats it as a range answer will skip work it should have done.
- The drain's own second latch evaluation (over `CHANGED_FILES`) was already correct — the range answer existed and was simply unreachable when the head evaluation exited first.
- The range itself has to be computed before it can be judged: swallowing the `git diff` failure turned "unknown" into "empty", and an empty range is the one answer that skips every check.
- The latch checks image-noop BEFORE the market-hours check, so its exit codes are not in the order a reader would guess: a docs-only change during regular hours exits 3 (image-noop), never 2.  Every caller that branches on the latch's exit code has to handle 3 and 2 separately, because either can be the answer for the same clock.

---

## Trigger evidence (2026-12-04)

**Context & Objective.**  A second defect in the drain came from Jet while OPS-1150 was being diagnosed, and the coordinator confirmed it.  Lever 1 redelivered the NEWEST push delivery of the repository's GitHub webhook, through the wrong endpoint (`.../deliveries/<id>/redeliver`), and the drain treated GitHub's 202 as success and exited 0.  The newest push is often a docs-only or wrong-branch push: Coolify's `watch_paths` ignore a docs-only push, and the image latch refuses to build for it.  So a green drain proved nothing about what production served.  This section covers which delivery is replayed and how the drain proves that the deploy landed; the range decision above is unchanged.  A second pass the same day added four points to this section, each marked `Second pass (2026-12-04)`.

### Changes Made

- `scripts/rth-deploy-drain.sh` (which delivery lever 1 replays):
  - It lists the Coolify hook's recent push deliveries (30 at most, redeliveries skipped), fetches each one's payload, and keeps the ones pushed to `refs/heads/main` whose `after` contains the serving revision and is an ancestor of the expected commit.  For each survivor it runs the latch on the delivery's own `before..after` range and selects the first one that carries a runtime change.  A docs-only delivery is logged (`carries only docs/image-noop changes; looking further back`) and never replayed.
  - Second pass (2026-12-04), failing closed per delivery: every push to `main` that sits inside the pending range is now exactly one of a runtime change, docs-only, or uncomputable.  A delivery is uncomputable when its payload names no `before` or `after` revision, when a revision it names is not a commit in the checkout, or when `git diff` on its range fails; an `after` the checkout cannot resolve cannot be placed at all, so it counts as uncomputable rather than out of range.  Each is logged by id with its reason (`warn: cannot classify delivery <id>: <reason>`) and nothing from `git`'s stderr is printed.  When any delivery carries the runtime change the newest one is still replayed and an uncomputable one no longer matters, because the redelivery builds current `main` whatever the other deliveries held.  When none does and at least one candidate was uncomputable, the drain logs `error: cannot compute the pending range for delivery <id> (<before>..<after>)` and exits 1 without nudging.  Only a fully computable, docs-only list yields nothing to the next lever.
  - The redelivery goes to the documented endpoint, `POST repos/<owner>/<repo>/hooks/<hook_id>/deliveries/<delivery_id>/attempts`.  The hook list, the delivery list and each payload are parsed with `python3` rather than `gh --jq`, so integer ids stay exact whatever number handling the installed `jq` has.  Delivery ids are large integers: a list captured on Dec 3 holds 19-digit ids, above 2^53, where a double stops being exact.
- `scripts/rth-deploy-drain.sh` (the proof loop):
  - A nudge is a request, not a deployment, so after a lever accepts one the drain polls `GET /api/health` every `DRAIN_VERIFY_INTERVAL_SECONDS` (20 by default) until production serves a commit that CONTAINS the expected one, or until `DRAIN_VERIFY_TIMEOUT_SECONDS` (1500 by default) has passed since a lever accepted the nudge (until the second pass on 2026-12-04 it was counted from the start of the run).  Landed: `production is serving <sha>, which contains <sha>; the deploy landed after <n>s`, exit 0.  Timed out: `the nudge was accepted but production still serves <sha> after <n>s; the deploy did not land`, exit 1, so the scheduled job is red instead of a green drain that deployed nothing.
  - `read_release_sha` is now a function shared by the first read of the serving revision and the proof loop.  Unchanged from Dec 3 and only re-commented: a serving commit the checkout does not have is fetched once, and a serving revision that still cannot be resolved fails closed at the pending-range computation.
- `test/rth-deploy-drain.test.ts`:
  - Three trigger-evidence cases at first, so ten in all: a nudge that never lands fails the job; a nudge that lands is reported only once production serves the expected commit; the newest delivery being docs-only, the older runtime delivery is the one replayed, through `/deliveries/<id>/attempts`.  The fixture grew what those cases need: a health probe that can change its answer after the nudge, a latch stub that answers the per-delivery evaluations in order, and a `gh` stub that serves the hook, the delivery list and one delivery's payload from the fixture's JSON and records a redelivery as the nudge attempt.  The drain now runs under `bash -c`; the earlier `-lc` started a login shell first, which sources the profile files and can change `PATH` before the stubs are found.
  - Second pass (2026-12-04): three more cases, thirteen in all.  A candidate whose `before` revision is not a commit fails the job before any lever nudges; lever 2 is configured in that fixture, so the exit is seen to come before it.  A hook lookup that exits nonzero names every skipped lever (`could not list repository webhooks (rc 3; ...`, `coolify webhook url is not configured`, `coolify deploy token is not configured`) and the job ends at `could not nudge Coolify` with nothing attempted.  Newer deliveries that cannot be read (`gh` exits nonzero, or the payload is not JSON) or classified are each logged and do not stop the drain from replaying the older runtime delivery.  The `gh` stub can now fail the hook lookup (`DRAIN_HOOKS_RC`) or one payload (`DRAIN_PAYLOAD_RC_<id>`) on request.  Third pass (2026-12-04): three more cases, sixteen in all, nine of them evidence cases.  A delivery whose payload cannot be read (a failed read, or a body the parser rejects) is counted, and lever 1's summary line says so; its zero-count form is unchanged.  The fixtures now model the delivery body as GitHub returns it (`request: { headers, payload }`), with one legacy top-level-shape case and one JSON-string case.
- `docs/deployment.md`: the after-close drain paragraphs (what is replayed, how the deploy is proved) and the pointer to this note.
- `STATUS.md`: the OPS-1150 entry.

### Decisions & Trade-offs

- Containment, not equality, in the proof loop: `main` can advance while a build queues, so the drain succeeds when the serving commit contains the expected one, the rule `scripts/verify-deploy-sha.sh` uses.
- The proof loop is reached only after a lever accepts a nudge.  When no lever does, the drain still exits 1 at `could not nudge Coolify`, before the loop.
- A delivery whose `after` sits outside the pending range is not a candidate: a push to another branch, or one from before the serving revision, is not the change production is missing.
- Second pass (2026-12-04), four points:
  - An uncomputable candidate fails the job only when no delivery carries the runtime change, since a redelivery builds current `main` whatever the other deliveries held.  A delivery whose payload cannot be read is logged and left out rather than counted uncomputable: it cannot be placed on `main` at all, so it follows the rule for a failed lookup, and the next lever gets its turn.
  - The proof window opens when a lever accepts the nudge, not when the script starts.  The existing case that reports the deploy once the serving sha moves still covers the loop, so no case was added for the moved start; the deadline arithmetic was checked by hand with a scripted clock instead (see Verification State).
  - `DEPLOY_VERIFY_NO_FETCH=1` skips only the upfront `git fetch origin`, because the workflow's checkout (`fetch-depth: 0`) already holds `origin/main`.  A serving revision the checkout is missing still triggers a targeted fetch (once before the range is computed, and in the proof loop's `resolve_live_commit`), so the pending range can be computed rather than failing closed on a shallow clone.  Behaviour is unchanged; the script says so in a comment at the fetch.
  - Every lever the drain does not use logs its reason in one line, with the exit code or the HTTP status where there is one and never a body or a token.  Until this pass a hook lookup that failed and one that listed nothing printed the same line (`no Coolify GitHub webhook found via gh`), because `gh` runs with its stderr discarded, and a delivery list that could not be read parsed as an empty one.  The lines a skipped or failed lever, a delivery left out, or a delivery that cannot be classified can print, each after the `[rth-deploy-drain] ` prefix, are:
    - `warn: hook redelivery unavailable: gh is not installed`
    - `warn: hook redelivery unavailable: could not list repository webhooks (rc <rc>; listing hooks takes a token that can read them, and the Actions token cannot)`
    - `warn: hook redelivery unavailable: the repository webhook list could not be read`
    - `warn: hook redelivery unavailable: no repository webhook for this repository was listed`
    - `warn: hook redelivery unavailable: none of the <n> repository webhooks points at the Coolify webhook endpoint`
    - `warn: hook redelivery unavailable: could not list the deliveries of hook <id> (rc <rc>)`
    - `warn: hook redelivery unavailable: the delivery list of hook <id> could not be read`
    - `warn: hook redelivery unavailable: no push delivery on hook <id> carries the pending runtime change (after <sha>)`
    - `warn: hook redelivery unavailable: no push delivery on hook <id> carries the pending runtime change (after <sha>; 1 delivery's payload could not be read, so this list is incomplete)`, and the same line with `<n> deliveries' payloads` when more than one could not be read
    - `warn: hook redeliver failed (rc <rc>; GITHUB_TOKEN often cannot write hooks); trying deploy webhook`
    - `warn: could not read the push payload of delivery <id> (rc <rc>); it is left out of the selection`
    - `warn: could not read the push payload of delivery <id>; it is left out of the selection`
    - `warn: cannot classify delivery <id>: its push payload names no before/after revision`
    - `warn: cannot classify delivery <id>: its after revision <sha> is not a commit in this checkout`
    - `warn: cannot classify delivery <id>: its before revision <sha> is not a commit in this checkout`
    - `warn: cannot classify delivery <id>: git diff of <before>..<after> exited <rc>`
    - `error: cannot compute the pending range for delivery <id> (<before>..<after>)`
    - `warn: coolify webhook url is not configured`
    - `warn: coolify deploy token is not configured`
    - Unchanged from before this pass, listed for completeness: `warn: COOLIFY_DEPLOY_WEBHOOK_URL POST failed`, `warn: Coolify deploy API failed (http <code>)`, and `COOLIFY_ST_APP_UUID not set; skipping Coolify deploy API trigger` (then exit 0; see Next Steps).
- The failing case was a fixture bug, not a script bug.  The `gh` stub looked its payload up with `eval "printf ...` and that line had lost its closing double quote, so `/bin/sh` (dash on this host) could not parse the stub: it wrote its first line (the hooks call) to the log, stopped with `Unterminated quoted string` (exit 2), and printed nothing.  The drain hides `gh`'s stderr, python turned the empty input into an empty hook id, and the drain fell through to lever 2 and exited 0, which is why only the selection case could see it.  The hand reproduction passed because its stubs were written by hand and had the quote.  The lookup is now `printenv "DRAIN_PAYLOAD_${id}" || true`: no `eval`, and no nested quotes to lose.
- Fixture hygiene: `DRAIN_GH_LOG` stays, because the selection case asserts on it.  The `gh` stub no longer records an unmodelled call as a nudge attempt, a branch no case exercised, so an unmodelled call simply fails, as the original stub made every call fail.  The `gh` log sits beside the trigger log instead of in the counters' directory.
- No case was weakened or skipped, and the seven range cases are unchanged.

### Verification State

```
git stash; git fetch origin && git merge origin/main; git stash pop   # fast-forward to 7d23d30d6, no conflict
bash -n scripts/rth-deploy-drain.sh                                   # ok
grep -nP '[^\x00-\x7F]' scripts/rth-deploy-drain.sh                   # no output
npx vitest run test/rth-deploy-drain.test.ts                          # 10 passed (10), twice in a row
npx eslint test/rth-deploy-drain.test.ts                              # no output, exit 0
npx tsc --noEmit                                                      # exit 0, no errors (1m16s)
```

Before the fixture fix the file gave `9 passed | 1 failed`, the selection case.  The cause was confirmed three ways: an xtrace of the drain under vitest showed the hooks call followed by an empty `HOOK_ID`; the stub run directly printed `stub-bin/gh: 25: Syntax error: Unterminated quoted string`; and the stubs were generated from the fixture's source into a scratch copy of the hand reproduction, where the stub from the old source fails `dash -n` and `bash -n`, logs the hooks call alone and ends at lever 2, while the stub from the fixed source logs delivery 1001 as docs-only, replays 1002 through `/deliveries/1002/attempts` and reports that the deploy landed.  The drain was run by hand there under `env -i`, with only the stubs' directory and the system paths, so that pass does not depend on this shell's environment.  Not run in this session: the full `npm test` (about 65 minutes), `npm run build`, and the whole-repo `npm run lint` (only the test file was linted).  ShellCheck is not installed on this host; the `verify-ops-scripts` CI job stays authoritative for the shell lint.  Nothing here was exercised against the real GitHub API, Coolify or production: this session made no network call beyond `git fetch origin`.

Second pass (2026-12-04):

```
bash -n scripts/rth-deploy-drain.sh                                   # ok
grep -nP '[^\x00-\x7F]' scripts/rth-deploy-drain.sh                   # no output
npx vitest run test/rth-deploy-drain.test.ts                          # 16 passed (16)
npx eslint test/rth-deploy-drain.test.ts                              # no output, exit 0
npx tsc --noEmit                                                      # exit 0, no errors (13s)
```

Where the proof window opens was checked by hand with a scripted clock (stubs for `date`, `sleep`, `npx`, `curl` and `gh`, no network): the latch stub advanced the clock by 200 s on each of its three calls, the health probe never moved, and the window was 1000 s.  The first-pass script gave up 400 s after its nudge while logging `after 1000s`; the second-pass script waited the full 1000 s and logged the same elapsed time.  As in the first pass, the full `npm test`, `npm run build` and the whole-repo `npm run lint` were not run, and nothing was exercised against the real GitHub API, Coolify or production.

Fourth pass (2026-12-05 UTC, during review):  CI's `verify-ops-scripts` job failed the head with ShellCheck SC2034: the per-delivery latch evaluation captured its output into `DELIVERY_OUT` and never used it.  The variable is now logged on that evaluation's hard-error path, the same treatment the pending-range evaluation gives `NOOP_OUT`, so a latch that exits unexpectedly prints its own words before the job fails.  The inclusive-boundary question Sentry raised on this PR is answered in review rather than in code: deliveries are walked newest first, so the push that produced the serving revision is reached only when nothing newer in the list carries the runtime change (it sits more than 30 deliveries back, or it was itself a redelivery), replaying that delivery is accepted as the last-resort nudge, and if Coolify does not move, the proof loop fails the job after its window exactly as it would for any accepted redelivery.  Follow-up, recorded and left open: the delivery list reads the newest 30 entries without pagination, so on a day busy enough to hold 30 or more `main` pushes the runtime delivery could fall off the list; lever 1 cannot be exercised against the real endpoint without the owner credential (OPS-1150), so the pagination fix belongs with the first real run.

Verification (fourth pass):

```
npx vitest run test/rth-deploy-drain.test.ts                          # 16 passed (16)
bash -n scripts/rth-deploy-drain.sh                                   # ok
grep -nP '[^\x00-\x7F]' scripts/rth-deploy-drain.sh                   # no output
npx tsc --noEmit                                                      # exit 0, no errors
```

ShellCheck is not installed on this host, so the CI job stays authoritative for the shell lint.  As in every earlier pass, the full `npm test`, `npm run build` and the whole-repo `npm run lint` were not run, and nothing was exercised against the real GitHub API, Coolify or production.

Fifth pass (2026-12-05, Jet's two review findings on the merged head): the first finding was the upfront health fetch.  It used `curl -f`, so a 503 answer that carries a full JSON body - which `/api/health` does whenever a dependency is degraded, and which still names the release - was discarded and read as "did not answer".  The fetch now keeps the body whatever the code, in one call that also captures the code, so the baseline revision a degraded body names is preserved in the log; a non-200 that still identifies itself is an explicit hold (exit 1, no nudge, the code and the revision both in the message), and a non-200 without a usable identity keeps the fail-closed "sha is missing" error with the code named.  The second finding was the parser: `read_release_sha` promised that a malformed body prints nothing, but its extraction ran outside the try, so `{"checks":null}` raised `AttributeError` inside the caller's `set -e` and killed the drain before the next probe.  Every step now stays inside the try and each level is type-checked, so a wrong-shaped body prints nothing wherever the parser is called: the proof loop keeps polling, and the upfront fetch fails closed on the missing sha.

Verification (fifth pass):

```
npx vitest run test/rth-deploy-drain.test.ts                          # 21 passed (21)
bash -n scripts/rth-deploy-drain.sh                                   # ok
grep -nP '[^\x00-\x7F]' scripts/rth-deploy-drain.sh                   # no output
npx tsc --noEmit                                                      # exit 0, no errors
```

The five new cases pin both findings: the proof loop survives one `{"checks":null}` probe answer and lands on the next, a degraded 503 that names the serving revision holds with the code and the revision in the message, a degraded 503 without a usable identity fails closed, a structurally invalid upfront answer fails closed, and an unreachable host names its code.  The curl stub answers with `-o`/`-w` codes now, so the tests model the status line the real call carries.  The five fail against the fourth-pass script (verified by control run before this push).  As in every earlier pass, the full `npm test`, `npm run build` and the whole-repo `npm run lint` were not run, and nothing was exercised against the real GitHub API, Coolify or production.

Sixth pass (2026-12-05, on Kody's completed review of the fifth pass): five findings, all fixed.  The parser narrows `release.sha` to a nonblank string, so a body naming a non-string sha (`{"checks":{"release":{"sha":[]}}}`) reads as a missing identity and fails closed instead of carrying junk toward the range;  the upfront answer is written to an `mktemp` file under `${RUNNER_TEMP:-${TMPDIR:-/tmp}}` and removed by an EXIT trap, replacing the shared `/tmp/rth-drain-health.out` path two overlapping runs could delete out from under each other;  the upfront fetch drops its `2>/dev/null`, so curl's `-sS` diagnostic (DNS, TLS or timeout, the public URL only) reaches the job log that a failed scheduled run is diagnosed from;  the proof-loop stub restores its fallback to `DRAIN_HEALTH_JSON` when no post-nudge body is set, so the case whose nudge never lands again exercises the branch that keeps polling while production still serves the old revision;  and the malformed-probe regression asserts the health probe count (three: upfront, malformed, expected), so it cannot pass with the malformed fixture ignored.

Verification (sixth pass):

```
npx vitest run test/rth-deploy-drain.test.ts                          # 22 passed (22)
bash -n scripts/rth-deploy-drain.sh                                   # ok
grep -nP '[^\x00-\x7F]' scripts/rth-deploy-drain.sh                   # no output
npx tsc --noEmit                                                      # exit 0, no errors
```

As in every earlier pass, the full `npm test`, `npm run build` and the whole-repo `npm run lint` were not run, and nothing was exercised against the real GitHub API, Coolify or production.

Seventh pass (2026-12-05, on Kody's completed review of the sixth pass): two findings, both fixed, and they are the two the sixth pass left open.  The critical one: the sixth pass narrowed `release.sha` to a nonblank string but not to an OBJECT ID, and whatever survives the parser is handed to git as an argument (`git cat-file -e`, `git fetch origin <sha>`, `git diff <sha>..`, `git merge-base --is-ancestor <sha>`); git parses a value that begins with `-` as an option there, so a health body naming `--upload-pack=...` could have altered the fetch and `--output=<path>` could have written a file.  The parser now narrows the identity to a 7-64 character hex string, so only a string of hex characters can pass, and anything else reads as a missing identity and fails closed at the same place the non-string sha now does.  The low one: the `mktemp` assignment was the one failure path that aborted under `set -e` without a drain log line, so `mktemp` joins the prerequisite guard and the assignment is wrapped, logging `cannot create a temporary file for the health answer` before exiting.  Two regression cases were added (24 total): the option-injection body and a non-hex value both fail closed with `live release sha is missing`, and a failing `mktemp` stub (the fixture's stub delegates to the real tool unless `MKTEMP_FAIL=1`) produces the logged failure.  Both new cases fail against the sixth-pass script (control run before this push).

Verification (seventh pass):

```
npx vitest run test/rth-deploy-drain.test.ts                          # 24 passed (24)
bash -n scripts/rth-deploy-drain.sh                                   # ok
grep -nP '[^\x00-\x7F]' scripts/rth-deploy-drain.sh                   # no output
npx tsc --noEmit                                                      # exit 0, no errors
```

As in every earlier pass, the full `npm test`, `npm run build` and the whole-repo `npm run lint` were not run, and nothing was exercised against the real GitHub API, Coolify or production.

### Next Steps & Blockers

- The drain still has no working deployment credential, and that is credential administration, the owner's task on OPS-1150.  The Dec 3 findings, none of them addressed here: lever 1 needs `GH_PAT` with `admin:repo_hook`, `COOLIFY_DEPLOY_WEBHOOK_URL` is unset, and lever 3's `COOLIFY_DEPLOY` answers 401.  Until one lever works, every scheduled run that has a runtime change to deliver ends in exit 1 without deploying: `could not nudge Coolify` when no lever accepts the nudge, or the proof loop's `the deploy did not land` when one accepts it and production never moves.  The proof loop has therefore never run against production, and its 1500 s window has never been measured against a real build.
- Open the PR from `zc/ops-1150-drain-trigger-evidence` with `Refs OPS-1150` (the credential half stays open), get a completed Kody review, merge, and then read the log of the next 21:20 UTC weekday run.  Once a credential works, two things the stubs cannot show will show up there: whether a PAT with `admin:repo_hook` lists the hook and redelivers through `/attempts`, and how far a real build runs into the 1500 s window.
- Second pass (2026-12-04), found and left alone: lever 3 exits 0 when `COOLIFY_DEPLOY` is set and neither `COOLIFY_ST_APP_UUID` nor `COOLIFY_APP_UUID` is (`COOLIFY_ST_APP_UUID not set; skipping Coolify deploy API trigger`), so that run is green and nudged nothing.  The workflow takes the uuid from a secret of the same name, so it bites only if that secret goes missing.  It is older than this branch and was not one of the second pass's four points, so it stays open.

### Zero-Code Findings

- The old lever 1 could go green without a deploy in at least three ways: the newest push was docs-only, it was a push to another branch, or GitHub accepted the redelivery and Coolify still did not build.  The old drain exited 0 after all three and printed `nudge sent; verify with bash scripts/verify-deploy-sha.sh`, leaving the proof to whoever read the log.
- A stub that cannot be parsed looks exactly like an API that answered nothing, once the caller hides the stub's stderr; `dash -n` on the generated stub finds it in a second.  The other nine cases were blind to it: six exit before the trigger and never call `gh`, and the three that reach the trigger fall through to lever 2, because lever 1 yielding nothing is a normal path.
- List entries of the deliveries endpoint carry no payload (the Dec 3 capture holds id, event, status, delivery time and request metadata), so the `before` and `after` of each delivery cost one more request.  In the Dec 3 capture GitHub answered with the most recent deliveries first, to within a second or two, so the first qualifying delivery in list order is the newest one to that tolerance.  The single-delivery body was verified against the live endpoint in review on 2026-12-04 (key names and types only, never a value): it has no top-level `payload`, and the push body is `request.payload`, an object or a JSON string, beside `request.headers`; the fixtures on this branch had modeled it with a top-level `payload`, so lever 1 read the wrong key for every real delivery until the parser and the fixtures were corrected.
- A hand reproduction is only evidence about the script when its stubs are the fixture's stubs: here they differed by one character.
- Second pass (2026-12-04): the moved proof window was verified without a new case.  With a scripted clock the first-pass script gave up 400 s after its nudge while logging `after 1000s`, and the second-pass script waits the full window (see Verification State).  One defect was found and deliberately left open, lever 3's exit 0 without an app uuid (see Next Steps).
