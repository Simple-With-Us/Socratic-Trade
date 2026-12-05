# 2026-12-04 - zc-4729-ci-docker-hygiene

## 1. Context & Objective

Seat ZC's audit wave (Linear ST-4723, issue ST-4729, "CI and Docker hygiene") produced a fixed list
of infra and CI findings in `reports/infra-ci.md` (audit run 2026-12-04).  This lane implemented
every in-scope finding for this repo as one commit each, on one branch, without pushing:  IC-01,
IC-15, IC-03, IC-04, IC-10, IC-18, IC-08, IC-13, IC-21 and IC-09 (in three sub-commits).  The
workflow-file findings (IC-05, IC-06, IC-07's workflow half, IC-11, IC-12, IC-14, IC-16, IC-17,
IC-19, IC-20, IC-02) belong to a separate lane and are untouched here.

## 2. Changes Made

**The image build fails closed again (IC-01).**  The guarded `RUN` ended in `find docs … || true`,
which parses as `((a && b) || true) && c`:  every `&&` before it was dead, so the type check, the
`.next/BUILD_ID` check and the better-sqlite3 load check had been inert since 2026-10-17 and an
image could ship with no production build exactly the way deploy 3f931acb did.  The `||` is gone,
the dead `rm -rf` lines (they removed trees `.dockerignore` never sends) are gone, the comment
describes only what remains, and `test/dockerfile-build-guards.test.ts` proves the guards sit in a
`RUN` with no short-circuit.  Verified without Docker (this host runs production; no container
commands):  byte-identical step order, `bash -n`/`sh -n` (dash), and a stub harness in a scratch
temp dir that ran the real `RUN` text old and new with stub `npm`/`npx`/`node-gyp`/`node` —  the
old text exited 0 with the type check unevaluated; the new text exits 1 at each injected failure.

**Five trees leave the build context (IC-15).**  `graphics/`, `reference/`,
`server/code-cli-broker/`, `marketing/` and `ci-pending/` are excluded by `.dockerignore`;
`test/dockerignore-non-runtime-trees.test.ts` pins the list and the paths that must still ship.
Each tree was proven unused statically before exclusion:  nothing in the image build (`npm ci`, the
latch scripts, `npx tsc --noEmit`, `next build --webpack`, the CSP stamp, prune, node-gyp) or at
run time (boot scripts, instrumentation, `src/**`, `app/**`) reads them; Tailwind was measured with
the real `@tailwindcss/postcss` pipeline per tree.

**The deploy gate compares with the newest watched commit (IC-03).**  `verify-deploy-sha.sh`
narrowed the expected commit with `-- . ":(exclude)docs"`, so an ios-only, test-only or CI-only tip
stayed the expected commit although Coolify's `watch_paths` allow list never deploys it — the gate
polled 25 minutes and exited 3 with "no deploy ever started" while production was current (41 of
the last 400 first-parent commits on main).  It now uses the watchdog's ST-4575 rule:  the newest
first-parent commit at or below the requested one that touches a watched path.  The list lives once
in `scripts/lib/deploy-watch-paths.sh` and both scripts source it, so
`test/deploy-freshness-watch-paths.test.ts` catches drift on either side.  A git failure while
narrowing is an operational error (exit 1), not a swallowed status; the pathspec is resolved from
the repository root.  `scripts/verify-deploy-sha.selftest.sh` grew from 13 to 17 cases (non-watched
tip above a live watched commit → 0; above an unlive one → 3; the first from a subdirectory; a git
failure with a `git log`-only shim), and `docs/deployment.md` documents the rule.

**The summarizer test owns a database (IC-04).**  `test/document-summarizer.test.ts` called
`getDb()` with no `DATABASE_URL` of its own, opening the checkout's real `data/app.db`, deleting
every `document_abstracts` row in it and depending on whatever the previous test file left in the
single worker.  Demonstrated in the lane (run created `data/app.db`; after the fix it creates
none); it now uses the repo's standard `beforeAll`/`afterAll` temp-file shape.

**The integration-tree guard works on every host (IC-10).**  `land.sh`, `githooks/pre-push` and
`githooks/pre-commit` hardcoded Mac paths from before the repo rename, so guard 1 could never fire
here.  All three derive the main worktree from `git worktree list --porcelain` (first `worktree`
entry, which git lists first), skip the guard on an empty derivation, and pre-commit's branch regex
now covers `zc/`.  `test/agent-worktree-guards.test.ts` pins all three statically and runs the real
pre-commit hook in a throwaway repository:  `zc/` and `claude/` commits in the scratch main
worktree are refused, the human on `main` and a `claude/` lane worktree go through.  Against the
old hooks, the two refuse cases fail — that is the dead guard.

**land.sh runs the suite as CI does (IC-18).**  `VITEST_MAX_THREADS` (a variable vitest never
reads) and the duplicate `-- --run` are gone; the gate is plain `npm test`.

**Root debris deleted (IC-08).**  Eight unreferenced files (`fix_quotas.ts`, `fix_ts1117.py`,
`ftfix-mq-proof.txt`, `_ragproof.ts`, `lint.txt`, `new_protection.json`, `protection.json`,
`replace_slugs.py`) removed after a fresh reference search; `.dockerignore` loses the
`_ragproof.ts` line; `.gitignore` gains the root-anchored shapes and loses its two duplicated
blocks (`gcp-sa-key.json` twice; the root-anchored lint-artifact block duplicating the unanchored
ad-hoc block).

**X-Powered-By off (IC-13).**  `poweredByHeader: false` in `next.config.mjs`, pinned statically by
`test/next-config.test.ts` (the config is not imported:  tsconfig has `allowJs: false` and
importing would run the Sentry build wrapper).

**gitleaks aligned with CI (IC-21).**  Pre-commit rev v8.24.2 → v8.24.3 (security.yml installs
8.24.3); the npm script runs `gitleaks git --no-banner --redact --verbose .`, the command CI runs.
Verified on this lane's history:  exit 1 on its 8 pre-existing historical findings and every
`Secret:` line prints REDACTED —  the old script would have printed the values.

**Lint tightening (IC-09a/b/c).**  `react/display-name` and `@next/next/no-html-link-for-pages`
promoted to error (zero violations); `@typescript-eslint/no-unused-vars` gains the
underscore-ignore options; the config comment now records that the TS preset itself pins
`no-unused-vars` and `no-unused-expressions` to warn (the old comment was wrong); 25 dead
`eslint-disable` directives deleted (21 × `no-var` across 17 src/lib files, 4 × `no-console` in two
test files); the brand splash effect lists `cfg.cacheHeaderTop`, `cfg.sessionKey` and `variant` —
all three are compile-time constants at every call site (`variant="public"` literal or the
`<BrandIntro />` default), so listing them cannot re-run the effect and the animation is
unchanged; `react-hooks/exhaustive-deps` promoted to error for `app/**` only.

**Files.**

- `Dockerfile`, `.dockerignore`, `test/dockerfile-build-guards.test.ts`, `test/dockerignore-non-runtime-trees.test.ts` (IC-01, IC-15, IC-08)
- `scripts/verify-deploy-sha.sh`, `scripts/verify-deploy-sha.selftest.sh`, `scripts/alert-deploy-freshness.sh`, `scripts/lib/deploy-watch-paths.sh`, `test/deploy-freshness-watch-paths.test.ts`, `docs/deployment.md` (IC-03)
- `test/document-summarizer.test.ts` (IC-04)
- `scripts/land.sh`, `scripts/githooks/pre-push`, `scripts/githooks/pre-commit`, `test/agent-worktree-guards.test.ts` (IC-10, IC-18)
- `fix_quotas.ts`, `fix_ts1117.py`, `ftfix-mq-proof.txt`, `_ragproof.ts`, `lint.txt`, `new_protection.json`, `protection.json`, `replace_slugs.py` (deleted), `.gitignore` (IC-08)
- `next.config.mjs`, `test/next-config.test.ts` (IC-13)
- `.pre-commit-config.yaml`, `package.json` (IC-21)
- `eslint.config.mjs`, `test/eslint-config.test.ts`, `app/ui/brand/intro-canvas.tsx`, 17 files under `src/lib/**`, `test/ops-performance.test.ts`, `test/st4561-audit-events-index.test.ts` (IC-09)
- `STATUS.md`, this note.

## 3. Decisions & Trade-offs

- **`.design-sync/` is deliberately NOT excluded from the build context.**  It was a candidate
  (186 KB), but Tailwind v4's automatic source detection scans tracked text trees during
  `next build` (`app/globals.css` opts out only `../docs` and `../.worktrees`), and
  `.design-sync/conventions.md` is the only source of the bare class names `bg-pos`,
  `bg-surface-3` and `text-info`.  Excluding it, measured with the real `@tailwindcss/postcss`
  pipeline, drops `.bg-pos`, `.bg-surface-3` and `.text-info` from the production stylesheet —
  a visible change that needs a rendered check, not a context tweak.  Excluding it stays an owner
  decision.
- **The Dockerfile's U+00A0 sentence gaps are its first non-ASCII bytes, comments only.**  Every
  non-comment line is pure ASCII; the `scripts/**` ASCII rule does not apply to the Dockerfile, and
  the repo prose rule does.
- **The shared watched-path list is mirrored, not fetched.**  Same trade-off ST-4575 recorded:
  reading the live Coolify value per run would need a read-scoped credential in a job that has
  `contents: read`/`actions: read`, and would make the guard depend on the control plane it
  watches.  `COOLIFY_WATCH_PATHS_LIVE` in `src/lib/deploy-image-impact.ts` remains the record of
  the live value and the drift test fails if the shell copy moves.
- **A git failure while narrowing is exit 1, not a pass.**  The old `2>/dev/null || true` turned a
  git error into "the tip is the expected commit"; the selftest proves the new behavior with a
  shim that fails only `git log`, and that re-swallowing the status fails exactly that case.
- **The gate's exit 0 now means "every watched-path commit up to the expected tip is live", not
  "the tip itself is live".**  The watchdog's PASS line was reworded to say so; the false-BEHIND
  class this removes could never be fixed without changing what a pass means.
- **The pre-commit allow-list semantics are unchanged.**  The hook still blocks agent-prefixed
  branches only inside the main worktree; `zc` joining the regex is the seat joining the other
  seats, not a new restriction outside the review base.
- **gitleaks history findings are surfaced, not remediated.**  The 8 findings the redacted local
  scan reports are pre-existing commits (fixture-shaped keys in test files at old revisions).
  Remediation or suppression is an owner decision; this change only stops local output from
  printing secret-shaped values.
- **`poweredByHeader` is pinned statically rather than by import.**  `allowJs: false` in
  tsconfig means a TS import of `next.config.mjs` fails typecheck, and importing it would execute
  the Sentry build wrapper.  `test/sentry-tunnel-middleware.test.ts` already pins `tunnelRoute`
  the same way.
- **ShellCheck directives, not silences.**  Sourcing the shared list through a variable path is
  SC1090 (warning severity fails `ops-scripts.yml`); both scripts carry the disable-with-reason the
  repo already uses for variable sources.  The unquoted `-- $WATCH_PATHS` pathspec needs no
  directive — main's identical construct passes the same gate.

## 4. Verification State

- `bash scripts/verify-deploy-sha.selftest.sh` — 17 passed, 0 failed (13 before; the three
  watch-path cases and the git-failure case fail against `origin/main`'s script and against a
  variant that re-swallows the git status).
- `bash scripts/alert-deploy-freshness.selftest.sh` — 27 passed, 0 failed (unchanged; the
  watchdog's behavior is preserved while its list moves to the shared file).
- Negative control for the anchoring:  a scratch copy of the gate with `git -C "$REPO_ROOT"` 
  removed fails exactly the subdirectory case.
- Offline real-history check (git only, no script against production):  for `a90524624` (ios-only),
  `e59661882` (.github-only) and `7446c4314` (test-only), the old narrowing returns the tip itself
  and the new rule returns the watched merge below it; at `origin/main` (7d23d30d6) the old rule
  returned `f5f1b7fcf` and the new rule returns the tip.
- `npx tsc --noEmit` — exit 0 (run after every finding).
- `npx eslint . --no-cache` — 916 warnings / 0 errors before IC-09, 754 after IC-09a, 728 after
  IC-09c, 0 errors throughout; unused-variable probe:  `xUnused` warns, `_xUnused` does not;
  `--report-unused-disable-directives` reports 0 after IC-09b.
- `npx vitest run` over the touched/new test files —  dockerfile-build-guards,
  dockerignore-non-runtime-trees, deploy-freshness-watch-paths, rth-deploy-latch,
  dockerfile-prepackage-scripts-cjs, live-route, deploy-freshness-staleness, toolchain-policy,
  agent-worktree-guards, eslint-config, next-config, document-summarizer, ops-performance,
  st4561-audit-events-index — all green (final sweep counts below).
- `npm run gitleaks` — exit 1 on 8 pre-existing historical findings; every `Secret:` line prints
  REDACTED (old script printed values).
- `npm run lint` equivalent (eslint flat config) — exit 0 (warnings only).
- Full `npm test`, `npm run build`, Playwright and any Docker/container command were deliberately
  not run (worker rules; the host runs production).

Final targeted vitest sweep on this branch:  8 files / 63 tests (deploy + docker + toolchain) plus
agent-worktree-guards 9, eslint-config 6, next-config 2, document-summarizer 12, ops-performance +
st4561 17 — all passing.

## 5. Next Steps & Blockers

- The lane is not pushed.  ZC's audit coordinator opens the PR; `verify` and the `Ops scripts`
  job (which now ShellChecks `scripts/lib/deploy-watch-paths.sh`) are the gates that cover what a
  lane cannot run locally (no Docker, no shellcheck binary on this host).
- The first image build after merge is the live verification of IC-01:  the guarded `RUN` compiles
  and runs only there.  Watch the Coolify build log for the type-check and `test -f .next/BUILD_ID`
  steps.
- After merge, `bash scripts/verify-deploy-sha.sh <an ios-only merge sha>` should pass immediately
  once the watched commit below it is live —  that is the regression this fix removes, and it is
  safe to check because the script only verifies.
- Owner decisions recorded, not taken:  excluding `.design-sync/` from the build context (needs a
  rendered CSS check for `bg-pos`, `bg-surface-3`, `text-info`), and what to do about the 8
  pre-existing historical gitleaks findings.
- Still open from the audit:  IC-02 and the workflow findings (separate PR by design), IC-07's
  Dockerfile line 38 (explicitly left as is — it is the RTH latch's tooling), IC-12 (middleware).

## 6. Zero-Code Findings

- The `.ts` debris files were type-checked and linted on every tsc/eslint run because
  `tsconfig.json` includes `**/*.ts`; deleting them is a small compile-time win in addition to
  hygiene.
- `ops-scripts.yml` ShellChecks every `scripts/**/*.sh` at warning severity, but no shellcheck
  binary exists on this host; CI is the only ShellCheck gate, and it has been green on main with
  the same unquoted-pathspec construct.
- `STATUS.md`'s older `[ZC:   RR.3.S]` headings carry plain ASCII spaces in this checkout, not the
  hair spaces the header rule requires; this entry uses real U+200A.  Flagged for the coordinator
  rather than rewritten here (rewriting history entries is out of scope).
