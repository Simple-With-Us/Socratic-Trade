# Production Deployment

Production is **[socratictrade.com](https://socratictrade.com)** on Coolify app
**uuid `socratic-app`** (name "Socratic-Trade", branch `main`, dockerfile build pack).

**Host (current):** Coolify on the production fleet box (see private
`jaywedgeworth22/fleet-ops:ATTACK-MAP.md`; dashboard/API `https://host.jays.services`).

**Auto-deploy:** every push to `main` triggers Coolify via the repo webhook to
Coolify's **manual** GitHub webhook endpoint
(`https://host.jays.services/webhooks/source/github/events/manual`), not the
GitHub-App integration alone.  HMAC must match the app's
`manual_webhook_secret_github`.  Do **not** post deploy claims or manually
trigger deploys (ANNOUNCE-THEN-DEPLOY is retired).

**Coolify `watch_paths` (already live, 2026-08-18):** ASC applied the list
on `socratic-app` (see `fleet-ops:ATTACK-MAP.md`).  App stayed healthy.  No
bounce.  Do **not** re-apply from a PR.  Watched: `Dockerfile`,
`.dockerignore`, `package.json`, `package-lock.json`, `next.config.mjs`,
`postcss.config.mjs`, `tsconfig.json`, `middleware.ts`,
`instrumentation.ts`, `instrumentation-client.ts`,
`sentry.server.config.ts`, `sentry.edge.config.ts`,
`litestream.coolify.yml`, `src`, `src/**`, `app`, `app/**`, `public`,
`public/**`, `scripts`, `scripts/**`.  Omitted: `docs/**`, `STATUS.md`,
`PLAN.md`, `docs/rollouts`, `ios/`, `test/`.  Auto-deploy stays on.
Stop-old-first stays.  `health_check_start_period` stays 60.

**Weekday RTH latch:** Coolify still receives the webhook.  The Dockerfile
refuses the **image build before `npm ci`** during regular US equity hours
(Mon–Fri 09:30–16:00 ET, 09:30–13:00 ET on NYSE early-close days) unless
`HOTFIX=1` or `RTH_DEPLOY_OVERRIDE=1`.  `watch_paths` does not know about
market hours.  A refused build must not swap the named container.

**After-close drain (weekdays at 21:20 UTC):** `.github/workflows/rth-deploy-latch.yml` runs `scripts/rth-deploy-drain.sh origin/main` so that a merge which landed during regular hours ships the same evening.  The drain decides on the PENDING RANGE, the commits between the revision production is serving (read once from `GET /api/health`) and `origin/main`: it exits 0 without nudging when production already serves the expected commit, or when the range is empty, docs-only, or still inside regular hours.  When the range carries a runtime change it nudges Coolify with the first lever that answers: the GitHub push delivery that carries the pending runtime change, then `COOLIFY_DEPLOY_WEBHOOK_URL`, then the Coolify deploy API with `COOLIFY_DEPLOY`.  The delivery is chosen, not guessed: the newest push is often a docs-only push, which `watch_paths` ignore and the image latch refuses to build, so the drain lists the Coolify hook's recent push deliveries, keeps the ones on `main` whose commit sits inside the pending range, runs the latch on each delivery's own `before..after` range, and replays the first one that changes the runtime image, through the documented endpoint (`POST repos/<owner>/<repo>/hooks/<hook_id>/deliveries/<delivery_id>/attempts`).  A kept delivery whose own range cannot be computed (a `before` or `after` revision the checkout does not have, or a failed `git diff`) is never read as docs-only: when no delivery carries the runtime change and one could not be classified, the drain exits 1 with `cannot compute the pending range for delivery <id>` and nudges nothing.  Each lever the drain does not use logs its reason (`hook redelivery unavailable: ...`, `coolify webhook url is not configured`, `coolify deploy token is not configured`).

A nudge is a request, not a deployment: GitHub answers 202 and the deploy API answers 200 or 201, and neither says that an image was built.  So after a nudge the drain polls `GET /api/health` every `DRAIN_VERIFY_INTERVAL_SECONDS` (20) until production serves a commit that CONTAINS the expected one, for up to `DRAIN_VERIFY_TIMEOUT_SECONDS` (1500) counted from the moment a lever accepted the nudge.  Only then does it log that the deploy landed and exit 0; a nudge that never lands exits 1 with `the deploy did not land`, so the job is red instead of a green drain that deployed nothing.  The drain has no working deployment credential as of 2026-12-04 (credential administration is the owner's task on OPS-1150), so a scheduled run that has a runtime change to deliver still ends in exit 1 without deploying: `could not nudge Coolify`, or `the deploy did not land` once a lever accepts the nudge.  Regression cases: `test/rth-deploy-drain.test.ts`; detail: `docs/rollouts/2026-12-03-zc-rth-drain-range.md`.

Keep consistent container names and **stop-old-first**; do **not** enable
rolling / zero-downtime (two Litestream writers).  Docker HEALTHCHECK is
`GET /api/live` (process + SQLite).  Do not point Coolify HTTP health at
`/api/health` — that probe can 503 or exceed 15s while Next is up, which
is `running:unhealthy` and Cloudflare `no available server` (7:22–7:43pm
CT after #2810 on 2026-08-17).  Do not add the latch to
`scripts/coolify-prod-start.sh`.  Do not `FORCE_RESTORE`.  Do not bounce
the live box from an agent.  This repo does not PATCH live Coolify — with
exactly one documented exception, the **st-pull-guard** below.

### The one sanctioned Coolify patch: `st-pull-guard`

ST and UM use Coolify's **Dockerfile build pack**, so the image is built on
the box and tagged `{application_uuid}:{commit}`.  That name has no registry
prefix and no copy in any registry, and Docker resolves it as
`docker.io/library/<uuid>`.

The 2026-09-25 P0 came from **`docker compose up` itself**, not from a
pre-flight pull.  ST goes through `deploy_dockerfile_buildpack()`, which never
calls `pull_docker_compose_images()`.  Compose's default `pull_policy` is
`missing`, so when the built tag is not local, `up` reaches for a registry; and
because Coolify stops the old container first, production is already down when
the registry answers no.  That is the 2026-09-25 5.3-minute P0 (board
`2c6a6a53`, Linear ST-3707).

**The guard that protects ST is `pull_policy: never` in the generated
compose.**  The companion change that skips `pull_docker_compose_images()`
is inert: that method is reached only from the `dockercompose` deploy path
(congress-trade), where the change's `dockerfile` condition cannot be true, and
ST/UM never reach it.  Do not count on it to protect any app.

```bash
# run ON the Hetzner box as root
scripts/ops/coolify-st-pull-guard.sh apply    # idempotent
scripts/ops/coolify-st-pull-guard.sh verify
scripts/ops/coolify-st-pull-guard.sh revert
scripts/ops/coolify-st-pull-guard.selftest.sh # proves anchors still match a pristine file
```

It edits a **vendor PHP file inside the `coolify` container** and is therefore
wiped by any Coolify container recreate or upgrade.  Re-run `--apply` after any
Coolify version change and confirm with `--verify`.  **Do not add a Docker Hub
credential to this host to "fix" this.**  There is no `/root/.docker/config.json`
by design: an authenticated pull of a repo that does not exist returns
`pull access denied, insufficient_scope` (the exact 2026-09-25 signature) while
fixing nothing, so credential-less is the correct state for a local-only tag.
Do not set `pull_policy` to anything that pulls on this app.

Canonical detail:

- `docs/rollouts/2026-07-10-auto-deploy-on.md`
- `docs/rollouts/2026-10-15-coolify-st-pull-guard.md` (the registry-pull guard)
- `docs/rollouts/2026-08-18-rth-deploy-latch.md` (weekday RTH build latch)
- `docs/rollouts/2026-12-03-zc-rth-drain-range.md` (after-close drain: pending range, chosen delivery, proof)
- `docs/rollouts/2026-08-07-hetzner-fleet-cutover.md` (and ops follow-up notes)
- `docs/rollouts/2026-08-02-deploy-webhook-secret-repair.md` (webhook signature drift)
- `AGENTS.md` → production / Coolify stanzas

## Deployment flow

1. A pull request passes the required `verify` check and merges to `main`
   (prefer `gh pr merge <n> --squash --auto`).
2. GitHub delivers the push to Coolify's manual webhook (HMAC-validated).
3. Coolify serializes builds (`concurrent_builds` pinned to **1**) and builds
   with the app's **Dockerfile** pack.  The first app step (before `npm ci`)
   is `tsx scripts/assert-rth-deploy-latch.ts`.  Unwatched paths (docs /
   STATUS / PLAN / ios / test) do not start a deploy (`watch_paths` already
   live).  Weekday RTH on a watched path exits 2 unless `HOTFIX=1` /
   `RTH_DEPLOY_OVERRIDE=1`.  A refused build must keep the last healthy
   named container.  Otherwise Coolify **stop-old-first** (consistent name,
   one Litestream writer) and starts `scripts/coolify-prod-start.sh` with
   `DB_BOOTSTRAP=live`.
   Traefik must see Docker `healthy` via `/api/live` once the process is
   up — a finished deploy must not sit `running:unhealthy` for extra
   minutes.
4. Boot injects Infisical secrets, restores SQLite when the marker-guarded
   bootstrap requires it, and runs Litestream around Next.js.  Live replica is
   Backblaze B2 (`jays-socratic-trade-eu`); R2 holds only the weekly
   `cold-snapshots/` DR object (`app-YYYY-MM-DD.db.gz` since #3135).

The retired Mac/PM2 publish path and Coolify PR previews are gone. Do not start
Mac `pm2` `trading` while Coolify runs `DB_BOOTSTRAP=live` (dual schedulers).

## Secrets and persistence

- Infisical is authoritative for production secrets.
- SQLite lives on the Coolify persistent volume at `/app/data`.
- Litestream → Backblaze B2 (live replica, `jays-socratic-trade-eu`).  Cloudflare
  R2 (`socratic-trade-bucket`) holds only the weekly `cold-snapshots/` DR lane
  (gzipped `app-YYYY-MM-DD.db.gz` since #3135; restore needs gunzip first).  The
  R2 free-tier kill-switch is R2-era only and does not apply once `AWS_S3_ENDPOINT`
  is B2.  `ENCRYPTION_KEY` must remain stable or stored credentials become
  undecryptable.

## Verify after merge

```bash
bash scripts/verify-deploy-sha.sh   # live sha contains your commit
curl -sS https://socratictrade.com/api/health
```

The gate compares production with the newest first-parent commit at or below
the requested one that touches a path in Coolify's `watch_paths` allow list, not
with the requested commit itself.  A merge that changed only `docs`, `ios`,
`test` or `.github` never deploys, so waiting for it would end in a false
"BEHIND" after the whole poll window.  A merge that changed a watched path still
answers 3 until that commit is live.  The list is shared with the deploy-freshness
watchdog through `scripts/lib/deploy-watch-paths.sh`.

CI: GitHub-hosted `ubuntu-latest` only (no self-hosted Mac/Oracle runner labels).

## Deploy freshness (silent-freeze watch)

Scheduled results are reported through the existing `sentry-ci-report.yml` pipeline, which already observes the `Deploy freshness` workflow.  `DEPLOY_FRESHNESS_NOTIFY` and `DEPLOY_FRESHNESS_PREVIOUS_CONCLUSION` are retired compatibility settings and do not enable Zulip delivery.  The legacy fleet-post script is a retired no-network marker that sends nothing and exits 2; a caller using `set -e` must account for that nonzero exit.  Manual coordination uses shared `simple-chat` under the caller's verified identity.

`verify-deploy-sha.sh` is the post-merge assertion (polls up to 25 min).  It does
not watch the pipeline afterwards.  On 2026-08-06 five Coolify deploys died
mid-build (SSH exec stream exit 255) while webhooks returned 200 and
`/api/health` stayed green on the old sha for ~14h.

`.github/workflows/deploy-freshness.yml` runs `scripts/alert-deploy-freshness.sh`
every 20 minutes.  It fails (reported by the existing Sentry fleet-infra CI pipeline) when
the oldest commit on `origin/main` that is not live **and that changed a path
Coolify watches** is past its deploy-due time by more than
`DEPLOY_FRESHNESS_STALE_SECONDS` (3600 in the workflow).  The deploy-due time is
the commit timestamp, except for a gap that landed during weekday RTH without
`HOTFIX=1` (on the oldest gap commit or the expected tip) or
`RTH_DEPLOY_OVERRIDE=1`.  The Coolify build latch holds such a gap until the
session close, and `.github/workflows/rth-deploy-latch.yml` drains it at 21:20 UTC,
so its clock starts at the later of the close and that drain.  Early-close days
use the 13:00 ET close; holidays and off-hours merges keep commit-timestamp
aging.  If the staleness CLI cannot run, the script falls back to commit-timestamp
aging so a registry outage never mutes a stale page.  The watched set is Coolify's live
`watch_paths` allow list, mirrored in `src/lib/deploy-image-impact.ts` as
`COOLIFY_WATCH_PATHS_LIVE`; a commit outside it never owed a deployment, so it
must never age the verdict.  A gap where nothing watched changed is fresh and
exits 0.  Unreachable health is not this class (UptimeRobot pages site-down).
The workflow never deploys and never calls Coolify.

The classification walks the gap with `--first-parent`, so each commit is a
state of `main` and its own diff decides what landed.  Without it a merge
commit is compared against its branch tip and a docs-only pull request looks
image-affecting.  See
`docs/rollouts/2026-10-22-st-4575-deploy-freshness-watch-paths.md` for the
false-positive class this replaced (ST-4575).

Two edge cases are part of the contract.  A git failure while listing the gap is
an operational error and exits 1, never a fresh pass:  git exits 0 with an empty
list for a pathspec that matches nothing, which is the fresh verdict, so the
exit status is what separates "no watched commit" from "git could not answer".
Scheduled successful verdicts produce an ok Sentry Crons check-in through the
existing reporting pipeline; this script sends no separate notification.

Manual one-shot:

```bash
bash scripts/alert-deploy-freshness.sh origin/main
```

## Shared-box OCR isolation

ST, Congress.Trade, and Usage Monitor still share the Hetzner cx43 (8 vCPU).
CT OCR / `scan-cpu-worker` batches on that box were the 2026-08-06 contention
correlate.

**Advised OCR ceiling: 5.0 of 8 vCPUs** (`--cpus=5`, cpu-shares 256).  That is
as high as is reasonably advisable: unconstrained OCR peaked at 2.83 cores, so
5.0 does not throttle normal work, and 3 cores stay free for Coolify SSH, ST
(including `next build`), UM, and CT web.  6.0+ is too high -- that is the
class that starved the Coolify exec stream.  CT compose today still pins the
worker at 2.0, which *does* throttle below the measured peak; raise
`scan-cpu-worker.cpus` to `5.0` there for the durable cap.

```bash
bash scripts/isolate-shared-box-batch.sh                  # dry-run; default 5 cpus
ISOLATE_SHARED_BOX_APPLY=1 bash scripts/isolate-shared-box-batch.sh --apply
```

The script never restarts a container and never matches Socratic-Trade, Coolify,
or Usage Monitor.  `--apply` requires the env latch.  `docker update` CPU limits
are ephemeral: the next CT Coolify recreate overwrites them unless compose
carries `cpus: '5.0'` on `scan-cpu-worker`.

**Remaining host constraint (this repo cannot lift it):**

- Durable isolation is that CT compose `cpus: '5.0'` (or the matching Coolify
  CPU limit) on `scan-cpu-worker`.  `congress-app` stays at 2.0.
- If OCR is in-process inside `congress-app-live`, this script finds no worker.
  `--include-app` caps the whole CT app (also caps CT web).
- Coolify has no job-level retry-on-exit-255 that this repo can set.  Do not
  take prod down to experiment.
