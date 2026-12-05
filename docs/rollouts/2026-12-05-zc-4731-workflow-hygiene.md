# 2026-12-05 ZC ST-4731: workflow and CI hygiene (IC-05, 06, 07, 11, 16, 17, 20)

## 1. Context & Objective

The ST-4723 app-wide audit split its infra-ci findings between the already-landed ST-4729 PR #5555 and this lane.  This lane takes the workflow/CI half: wasted jobs (IC-16), comments that contradict their own triggers (IC-17), the retired-runner workspace scrub between the `.next/cache` restore and the build that consumes it (IC-05), setup-node without an npm cache (IC-06), unpinned `npx --yes tsx` in the two latch workflows (IC-07, workflow side only), the 27 remaining mutable GitHub Actions tags (IC-11, plus making Renovate keep the pins current), and the unenforced ASCII-only rule for operator scripts (IC-20).  Everything here changes CI configuration, not product code.  Update (2026-12-05, after PR #5553 merged as a2c929918): the two items that had been deferred behind it landed in this lane too — the drain script's tsx pin (IC-07's drain half) and the drain's curl-config-on-stdin secret hardening for levers 2/3 — so this note now covers product-adjacent shell as well, with the drain's own stub harness carrying the proof.


## 2. Changes Made

- `.github/workflows/cleanup-caches.yml`: deleted the `delete-pr-caches` job and the `pull_request: types: [closed]` trigger (IC-16).  No workflow writes a PR-scoped cache since the 2026-07-04 split, so the job could only skip itself.  `prune-stale-caches` keeps running on schedule and dispatch.

- `.github/workflows/sentry-deploy.yml`: `test-reporter` is gated on `github.event_name == 'pull_request' || github.event.workflow_run.head_branch == 'main'` (IC-16), and its RTH latch call now runs `npx --yes tsx@4.23.15` (IC-07).

- `.github/workflows/ci.yml`: dropped the stale cleanup-caches comment (IC-16); deleted the classify scrub and the verify-hosted scrub + "Refresh checkout before package operations" pair (IC-05); `cache: npm` on verify-hosted's setup-node (IC-06); checkout and cache restore/save pinned by SHA (IC-11).

- `.github/workflows/e2e.yml`: header rewritten to match the real triggers (no PR trigger has existed since 2026-07-21; the claimed 2026-09-27 restoration never happened) (IC-17); the retired "Coolify Hetzner CI runner" claim and the stale 3 GiB heap-cap rationale rewritten (IC-17); scrub + re-checkout pair deleted, the package.json guard kept with a corrected message (IC-05); `cache: npm` (IC-06); checkout, setup-node, both cache steps and both upload-artifact steps pinned by SHA (IC-11).

- `.github/workflows/shared-package-pin-check.yml`: the false "required ruleset check" claims rewritten (the ruleset requires only `verify` and `gitleaks`; a note records that a future required `check-pin` needs a `merge_group` trigger first) (IC-17); refresh-checkout step deleted (IC-05); `cache: npm` (IC-06); checkout and setup-node pinned (IC-11).

- `.github/workflows/rth-deploy-latch.yml`: `cache: npm` on both setup-node steps (IC-06); the latch assertion pinned to `tsx@4.23.15` with a rationale comment (IC-07); both checkout and setup-node steps pinned by SHA (IC-11).

- IC-11 pins across the remaining workflows: `_merge-shepherd-impl.yml`, `auto-merge-rearm.yml` (download-artifact v8.0.2), `autofix.yml`, `claude-code-autofix.yml`, `kody-fleet-autofix.yml` (upload-artifact v7.0.2), `cleanup-caches.yml`, `deploy-freshness.yml`, `security.yml`, `sentry-ci-report.yml`, `no-env-files.yml` (checkout v7), and `ops-scripts.yml`'s checkout comment corrected to `# v7` (it claimed "v7.0.1 / actions/checkout v4" for the same SHA).

- `.github/workflows/ops-scripts.yml`: new step after `bash -n` that hard-fails the AGENTS.md adjacency pattern `\$\{?\w+\}?[^\x00-\x7F]` (a non-ASCII byte directly after a shell variable) and warns on any other non-ASCII line in `scripts/**/*.sh` (IC-20).

- `renovate.json`: extends `helpers:pinGitHubActionDigests` (config:recommended does not pin digests, so the SHA pins would otherwise drift forever), with a package rule disabling Renovate for the same-repo `Simple-With-Us/Socratic-Trade` self-reference so merge-shepherd keeps following main (IC-11 companion).

- `scripts/rth-deploy-drain.sh` (after #5553 merged): a `TSX_VERSION="4.23.15"` pin (the lockfile's version) now fronts all three latch-evaluator calls (IC-07's drain half), and levers 2/3 hand their secrets to curl on stdin — the webhook URL (which can carry a token) and the deploy token's `Authorization` header are built into a printf'd curl config piped to `curl --config -`, so nothing secret sits on argv, where `ps` prints it. Request semantics are unchanged (same flags, headers, URL and max-time).
- `test/rth-deploy-drain.test.ts`: the npx stub records its arguments and a new pin case fails when any latch evaluation is unpinned or when `TSX_VERSION` drifts from the lockfile's tsx; the curl stub records `--config -` stdin in its own log beside argv, the lever-2 cases now assert the webhook url reached stdin and never argv, and a new case exercises lever 3 end to end asserting the same for the deploy token (with the stub emulating curl's `-w` status).
- `test/ci-workflow-queue-safety.test.ts`: new guards for dead PR-close jobs and the sentry gate (IC-16), the single-checkout invariant (IC-05), `cache: npm` on every setup-node step of the four installing workflows (IC-06), an explicit `tsx@X.Y.Z` on every workflow tsx call (IC-07), and a commit-SHA pin on every external action reference (IC-11); the merge_group checkout pattern now accepts a SHA pin with a version comment.

- `test/toolchain-policy.test.ts`: new guard that keeps the Renovate digest-pin automation in place (extends entry, automerge rule covering pin + digest, the shepherd exclusion) (IC-11 companion).

- `test/ops-scripts-ascii-guard.test.ts` (new): runs the identical adjacency rule over `scripts/**/*.sh` with a portable JS regex and pins the workflow step to the pattern (IC-20).

- `STATUS.md`: one entry above the `## 2026-12-02 [JET] ST-4704: iOS event notification filters` anchor.


## 3. Decisions & Trade-offs

- IC-16: the `pull_request` trigger went with the job.  The fix text said delete the job and keep `prune-stale-caches`; leaving the trigger would have kept starting a run whose every job skips, which is exactly the waste the finding condemns.  The test pins both the job's absence and the trigger's.

- IC-16: `test-reporter` keeps running on config-edit PRs (the paths filter) while skipping non-main `workflow_run` heads, rather than the finding's literal head_branch-only gate, so validating the reporter script on its own PRs is not lost.  Deviation noted here deliberately.

- IC-05: e2e's "Assert package.json present" step stays as a pre-install sanity check with its message corrected; the classify scrub deletion is safe because on push/schedule events classify never checked out at all.

- IC-06: exact guard shape is "every setup-node step in the four named workflows carries cache: npm" rather than an exact-key comparison, so workflow tweaks do not churn the test.  Only CI can show the actual restore line before `npm ci`.

- IC-07 (workflows): the tsx guard demands a version pin, not equality with the lockfile, so a Renovate lockfile bump does not break CI; equality is what `scripts/alert-deploy-freshness.sh`'s default tracks by hand.  The drain script goes one step stricter: its test asserts `TSX_VERSION` equals the lockfile's tsx exactly, because that pin sits closest to the credentials (the GH_PAT hook-redeliver token and the Coolify deploy token) and the coordinator's fix names the lockfile version.
- The drain's curl hardening is the coordinator's triage item (never pass a secret on argv), not a numbered infra-ci finding: the audit's IC-19 is the separate error-body fix and drain credential breadth sits under owner decisions, so only the transport changed and nothing about which credentials the job holds.
- The drain's stdin config is built with printf and piped (`printf ... | curl --config -`) rather than a heredoc so the lever-3 call stays inside its command substitution; curl's acceptance of the exact generated syntax was proven locally against a refused local port (a parse error would have failed before the connection attempt).
- The test's curl stub emulates `-w '%{http_code}'` with a stubbed 200 for `--config -` calls so lever 3's success path is exercisable offline; `DRAIN_CURL_HTTP_CODE` can force a failure later.


- IC-11: pins resolve each tag to the commit it points to today (queried through the GitHub API on 2026-12-05): checkout v7 = `3d3c42e5aac5ba805825da76410c181273ba90b1`, setup-node v7 = `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` (v7.2.0; the repo's older `949feb24` v7.1.0 pins stay and Renovate will align them), upload-artifact v7 = `cf430e030ddbb5b0abf93d22962f4752f3646cd9` (v7.0.2), download-artifact v8 = `9000827ccba6bdab643e8b6fd33ac0654aef8333` (v8.0.2), the cache family v6.1.0 = `55cc8345863c7cc4c66a329aec7e433d2d1c52a9`.  The setup-node pin moves past the repo's existing v7.1.0 digest on purpose (the finding pins to what the tag resolves to today).  The same-repo `merge-shepherd.yml` reusable at `@main` is left alone by test exemption and by the Renovate exclusion.

- IC-20: the step warns rather than errors on non-adjacent non-ASCII bytes (66 warn-level lines exist across 11 scripts today; promoting them is an owner call the audit itself flags).  The fail path was exercised locally on a scratch file, not against the repo.

- No new dependencies, no secret material, no pushes, no docker, and no production contact anywhere in the wave.


## 4. Verification State

Commands run from the lane (Node v22; `test/cpuprofile-summary.test.ts` excluded by rule):

```
npx vitest run test/ci-workflow-queue-safety.test.ts test/sentry-ci-report-workflows.test.ts test/ci-wise-admission.test.ts   # IC-16: 22 passed
npx vitest run test/ci-workflow-queue-safety.test.ts test/ci-wise-admission.test.ts test/branch-protection-gate.test.ts       # IC-17: 30 passed
npx vitest run test/ci-workflow-queue-safety.test.ts test/ci-wise-admission.test.ts test/branch-protection-gate.test.ts test/rth-deploy-latch.test.ts   # IC-05: 55 passed
npx vitest run test/ci-workflow-queue-safety.test.ts test/ci-wise-admission.test.ts test/rth-deploy-latch.test.ts test/toolchain-policy.test.ts   # IC-06: 50 passed
npx vitest run test/ci-workflow-queue-safety.test.ts test/rth-deploy-latch.test.ts                                           # IC-07: 36 passed
npx vitest run test/ci-workflow-queue-safety.test.ts test/toolchain-policy.test.ts test/automerge-reusable-pin.test.ts test/ci-wise-admission.test.ts test/branch-protection-gate.test.ts test/deploy-freshness-staleness.test.ts   # IC-11: 52 passed, 1 skipped (token-gated live pin check)
npx vitest run test/ops-scripts-ascii-guard.test.ts                                                                          # IC-20: 2 passed
git merge origin/main                                                        # merge of a2c929918 (#5553): clean, STATUS.md auto-merged
npx vitest run test/rth-deploy-drain.test.ts                                 # drain tsx pin + curl stdin: 18 passed
bash -n scripts/rth-deploy-drain.sh                                          # clean
grep -cP '[^\x00-\x7F]' scripts/rth-deploy-drain.sh                          # 0 (ASCII-only holds)
printf 'header = "Authorization: Bearer t"\nurl = "https://127.0.0.1:1/x"\nrequest = "POST"\n' | curl -sS --max-time 2 --config -   # parse OK, connection refused (exit 7)
npx tsc --noEmit                                             # clean after every finding
npx eslint <each changed/new test file>                      # clean
python3 -c "import json; json.load(open('renovate.json'))"   # valid JSON
```

Negative controls: the new guards fail on the pre-change files (the IC-16 guard trips on the old cleanup-caches job, the IC-05 guard on the scrub steps, the IC-06 guard on the missing cache key, the IC-07 guard on the unpinned tsx calls, the IC-11 guard on any `@v7` tag, the renovate guard on the missing extends entry, the drain pin case on an unpinned call, and the stdin cases on a url or token that reappears on argv).  The IC-20 fail path was simulated on a scratch dir: the step's exact grep exits 1 on a planted `$FOO<non-ASCII byte>` and 0 on clean scripts.


Not provable locally (hosted-runners only): that the cache actually restores before `npm ci`, that the 27 pinned SHAs execute correctly in every touched workflow, that `test-reporter` skips per-PR pushes, that cleanup-caches no longer starts on PR close, and that ops-scripts.yml's warning/fail split behaves on real runner grep.  The first CI run of each touched workflow is the receipt.


## 5. Next Steps & Blockers

- Coordinator: review, squash and push; the branch is `zc/4731-workflow-hygiene` with one commit per finding plus this docs commit.

- Watch the first PR run for: cache-restore lines in ci.yml/e2e.yml/shared-package-pin-check.yml/rth-deploy-latch.yml, one checkout per job, and the ops-scripts ASCII step green (warnings expected on the 11 known scripts).

- Landed in this update: the drain-script tsx pin (now at a `TSX_VERSION` variable at the top of the script, not the old line numbers) and the lever-2/3 curl stdin transport; both are commits on this branch, pushed to PR #5560 as normal commits after the coordinator's squash.
- Still open elsewhere: IC-19 (the drain logs Coolify's error body on a refused deploy) was never part of this lane's scope; the lever-3 body still goes to `/tmp/rth-drain-deploy.out` and is deleted unread.

- Owner-held: Dockerfile `tsx@4.23.1` alignment to the lockfile (IC-07's boot-path half).

- Follow-up candidates (not started): the remaining self-hosted-era comments in `ci.yml`/`e2e.yml` classify steps ("monopolize the single self-hosted runner"), and promoting IC-20's warnings to errors once the 66 lines are cleaned.


## 6. Zero-Code Findings

Not applicable: every finding in scope changed configuration or tests.  The only pure-research note is the Renovate discovery: this repo's `config:recommended` base never pinned digests, so the audit's assumption that "renovate.json already allows pin and digest updates" covered only the automerge side; without `helpers:pinGitHubActionDigests` no pin PR would ever have been opened.

