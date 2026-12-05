#!/usr/bin/env bash
# rth-deploy-drain.sh - After the US equity cash close, nudge Coolify to build
# origin/main when production is still behind (a weekday RTH merge was latched).
#
# The REAL block is the Dockerfile latch (failed image build; last healthy
# container stays up).  This drain is the evening retry so a 10:00 ET merge
# still ships without waiting for another human merge.
#
# It never triggers a rebuild during RTH unless HOTFIX=1 or
# RTH_DEPLOY_OVERRIDE=1 is already in THIS process environment.  A mid-session
# redeliver of a non-hotfix commit would only fail the Coolify build again.
#
# Trigger attempts, in order:
#   1. Redeliver the GitHub push webhook for the commit that carries the pending runtime
#      change (GitHub webhook IPs are allowlisted at the Cloudflare edge; Actions IPs are
#      not).  Needs GH_PAT with admin:repo_hook; GITHUB_TOKEN cannot do this.
#   2. POST COOLIFY_DEPLOY_WEBHOOK_URL when that secret is set.
#   3. POST Coolify /api/v1/deploy with COOLIFY_DEPLOY (deploy-only token).
# If none of them nudge, this script exits 1 so the 21:20 UTC job is red.
#
# A NUDGE IS NOT A DEPLOYMENT.  A webhook redelivery answers 202 (request accepted) and
# Coolify's deploy API answers 200/201 (queued); neither says an image was built, and
# neither says production serves the new commit.  So after a nudge this script polls the
# public health probe until production serves a commit that CONTAINS the expected one, and
# only then does it report the deploy.  A nudge that never lands fails the job (exit 1), so
# Sentry pages instead of a green drain that deployed nothing.
#
# The delivery lever 1 replays is CHOSEN, not guessed: it must be a push to main, its
# commit must sit inside the pending range, and the files it carries must actually change
# the runtime image.  The newest push delivery is often a docs-only push (Coolify's
# watch_paths ignore it, and the image latch refuses a build for it), so replaying "the
# newest push" can be a build of nothing.
#
# NOTHING IS SKIPPED IN SILENCE.  A lever that is not used logs its reason before the next one
# is tried.  Every push delivery of the hook that sits inside the pending range is classified as
# a runtime change, as docs-only, or as UNCOMPUTABLE.  An uncomputable delivery is logged by id,
# and while no delivery can be shown to carry the runtime change it fails the job, rather than
# letting the drain read "no change" and move on.
#
# 2026-11-27 night queue: the scheduled run failed with an EMPTY
# COOLIFY_DEPLOY_WEBHOOK_URL (repo secret unset or rotated away), and lever 1
# needs a GH_PAT with admin:repo_hook that the Actions token does not carry.
# A runtime-tree push (scripts/** is inside watch_paths) re-fires the webhook
# the sanctioned way -- which is exactly what this commit rides.  Restore or
# reset the COOLIFY_DEPLOY_WEBHOOK_URL repo secret before the next RTH window,
# or lever 3's COOLIFY_DEPLOY token must live in repo secrets instead.
#
# Keep this file ASCII (AGENTS.md operator-script rule).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

log() { printf '[rth-deploy-drain] %s\n' "$*" >&2; }

command -v git >/dev/null 2>&1 || { log "error: git is required"; exit 1; }
command -v curl >/dev/null 2>&1 || { log "error: curl is required"; exit 1; }
command -v python3 >/dev/null 2>&1 || { log "error: python3 is required"; exit 1; }

if ! command -v npx >/dev/null 2>&1; then
  log "error: npx is required to evaluate the latch"
  exit 1
fi
command -v mktemp >/dev/null 2>&1 || { log "error: mktemp is required"; exit 1; }

HOST="${DEPLOY_VERIFY_HOST:-https://socratictrade.com}"
# tsx is version-pinned to the lockfile's version (the same rule scripts/alert-deploy-freshness.sh
# follows with DEPLOY_FRESHNESS_TSX_VERSION): an unpinned tsx call installs and executes whatever
# release is newest in the registry at run time, under this job's credentials.  Bump this in the
# same commit as the lockfile's tsx.
TSX_VERSION="4.23.15"
# How long to wait for a nudged deploy to land.  Builds serialize on the box, so the window is
# deliberately generous -- the same reasoning as scripts/verify-deploy-sha.sh.
VERIFY_TIMEOUT_SECONDS="${DRAIN_VERIFY_TIMEOUT_SECONDS:-1500}"
VERIFY_INTERVAL_SECONDS="${DRAIN_VERIFY_INTERVAL_SECONDS:-20}"
LIVE_SHA=""

# read_release_sha <health json> -> the live release sha, or nothing.
# The payload is untrusted input: a malformed body must print nothing, not fail the caller.
# Every extraction step stays inside the try, because a body that is valid JSON with the
# wrong shape ({"checks":null}, checks as a list, release as a string) raises OUTSIDE the
# json.load failure, and a raise here would kill the caller under set -e before the next
# probe.  (Jet's finding on #5553.)  The result is narrowed to a hex object id of 7-64
# characters, because whatever survives is handed to git as an ARGUMENT (cat-file, fetch,
# diff, merge-base), and git parses a value that begins with "-" as an option there rather
# than a revision -- so only a string of hex characters can be an identity.  (Kody's
# finding on the health-body pass.)
read_release_sha() {
  printf '%s' "$1" | python3 -c 'import json,sys
try:
    body=json.load(sys.stdin)
    checks=body.get("checks") if isinstance(body, dict) else None
    release=checks.get("release") if isinstance(checks, dict) else None
    sha=release.get("sha") if isinstance(release, dict) else None
    if isinstance(sha, str):
        sha=sha.strip()
        if len(sha) < 7 or len(sha) > 64 or any(c not in "0123456789abcdefABCDEF" for c in sha):
            sha=None
    else:
        sha=None
except Exception:
    sys.exit(0)
print(sha or "")'
}

# fetch_health -> the health payload, or nothing.
# Deliberately NOT `curl -f`: /api/health answers 503 with a full JSON body when a dependency
# is degraded, and that body still carries the release identity (the same rule as
# scripts/verify-deploy-sha.sh).
fetch_health() {
  curl -sS --max-time 20 "${HOST%/}/api/health" 2>/dev/null || true
}

# resolve_live_commit <sha> -> true when the sha is a commit object this repo can resolve.
# A live sha we cannot resolve cannot be classified, so it is fetched once before giving up.
resolve_live_commit() {
  git cat-file -e "${1}^{commit}" 2>/dev/null && return 0
  git fetch --quiet origin "$1" >/dev/null 2>&1 || true
  git cat-file -e "${1}^{commit}" 2>/dev/null
}

set +e
LATCH_OUT="$(npx --yes "tsx@${TSX_VERSION}" scripts/assert-rth-deploy-latch.ts 2>&1)"
LATCH_RC=$?
set -e
log "$LATCH_OUT"
if [ "$LATCH_RC" -eq 2 ]; then
  log "still regular US equity hours; not nudging Coolify"
  exit 0
fi
if [ "$LATCH_RC" -eq 3 ]; then
  # A docs-only HEAD is NOT a reason to skip: the latch resolves the changed files of ONE
  # commit when CHANGED_FILES is unset, so a docs-only head on top of a queued runtime change
  # would skip the drain and report success while the runtime change sat undeployed.  The
  # PENDING RANGE (serving revision -> origin/main) is what decides, and that is evaluated
  # below against the live sha.  (Jet's finding on the 2026-12-03 drain.)
  log "HEAD is image-noop / docs-only; deciding on the pending range instead"
elif [ "$LATCH_RC" -ne 0 ]; then
  log "error: latch evaluator exited $LATCH_RC"
  exit 1
fi

EXPECTED_REF="${1:-${DEPLOY_VERIFY_EXPECTED_SHA:-origin/main}}"
# DEPLOY_VERIFY_NO_FETCH=1 skips only this upfront fetch: the workflow's checkout (fetch-depth 0)
# already holds origin/main.  A revision the checkout is missing still triggers a targeted fetch
# (the live sha below, and resolve_live_commit in the proof loop), so a range can be computed
# rather than failing closed on a shallow clone.
if [ "${DEPLOY_VERIFY_NO_FETCH:-0}" != "1" ]; then
  git fetch --quiet origin >/dev/null 2>&1 || log "warn: git fetch origin failed; using local refs"
fi
if ! git rev-parse --verify "$EXPECTED_REF" >/dev/null 2>&1; then
  log "error: cannot resolve $EXPECTED_REF"
  exit 1
fi
EXPECTED_SHA="$(git rev-parse "$EXPECTED_REF")"

# The upfront answer is read the way the proof loop reads its probes: the body is kept
# whatever the HTTP code, because /api/health answers 503 with a full JSON body when a
# dependency is degraded and that body still carries the release identity (the same rule as
# scripts/verify-deploy-sha.sh).  The code decides what the drain says about the answer.
# The mktemp assignment is guarded, not bare: it was the one failure path that aborted under
# set -e without a drain log line, and the log of a failed scheduled run is what a human
# diagnoses from.  (Kody's finding on the health-body pass.)
if ! HEALTH_FILE="$(mktemp "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/rth-drain-health.XXXXXX")"; then
  log "error: cannot create a temporary file for the health answer; not nudging Coolify"
  exit 1
fi
trap 'rm -f "$HEALTH_FILE"' EXIT
# curl's -sS diagnostic reaches the log on purpose: it names DNS, TLS or timeout, which is
# the only why a failed scheduled run carries, and it carries the public URL only.
HEALTH_CODE="$(curl -sS --max-time 20 -o "$HEALTH_FILE" -w '%{http_code}' "${HOST%/}/api/health" || true)"
HEALTH_JSON="$(cat "$HEALTH_FILE" 2>/dev/null || true)"
if [ -z "$HEALTH_JSON" ]; then
  log "error: ${HOST%/}/api/health did not answer (http ${HEALTH_CODE:-none}); not nudging Coolify"
  exit 1
fi
LIVE_SHA="$(read_release_sha "$HEALTH_JSON")"
if [ -z "$LIVE_SHA" ]; then
  log "error: live release sha is missing (http ${HEALTH_CODE:-none}); not nudging Coolify"
  exit 1
fi
if [ "$HEALTH_CODE" != "200" ]; then
  # A degraded app still identifies its revision, so the baseline above is the real serving
  # one.  Hold rather than nudge on top of it: a rebuild is refused or stacked on a
  # half-serving container, and the state a human should look at is not the drain's to fix.
  # Fail-closed, so Sentry pages.  (Jet's finding on #5553.)
  log "hold: production answers http ${HEALTH_CODE} while identifying ${LIVE_SHA}; not nudging Coolify on top of it"
  exit 1
fi
# A live sha this repo cannot resolve is fetched once, but it is not fatal here: the pending
# range below cannot be computed without it either, and that check reports the drift.
if ! git cat-file -e "${LIVE_SHA}^{commit}" 2>/dev/null; then
  git fetch --quiet origin "$LIVE_SHA" >/dev/null 2>&1 || true
fi
if git merge-base --is-ancestor "$EXPECTED_SHA" "$LIVE_SHA" 2>/dev/null; then
  log "live $LIVE_SHA already contains $EXPECTED_SHA; nothing to drain"
  exit 0
fi
if ! PENDING_FILES="$(git diff --name-only --no-renames "$LIVE_SHA" "$EXPECTED_SHA" 2>/dev/null)"; then
  # The range could not be computed (an unfetchable serving revision, for one).  Swallowing that
  # failure made the range look EMPTY, which skipped the pending-latch evaluation entirely and
  # reached the trigger with nothing checked -- so fail closed instead (Jet's finding on #5550).
  log "error: cannot compute the pending range between $LIVE_SHA and $EXPECTED_SHA; not nudging Coolify"
  exit 1
fi
if [ -z "$PENDING_FILES" ]; then
  # The range computed and it is empty: the two revisions carry the same tree, so there is
  # nothing to rebuild (Jet's finding on #5550).
  log "live $LIVE_SHA is behind $EXPECTED_SHA, but the pending range is empty; not nudging Coolify"
  exit 0
fi
set +e
NOOP_OUT="$(CHANGED_FILES="$PENDING_FILES" npx --yes "tsx@${TSX_VERSION}" scripts/assert-rth-deploy-latch.ts 2>&1)"
NOOP_RC=$?
set -e
if [ "$NOOP_RC" -eq 3 ]; then
  log "live is behind, but the pending diff is image-noop / docs-only; not nudging Coolify"
  log "$NOOP_OUT"
  exit 0
fi
if [ "$NOOP_RC" -eq 2 ]; then
  # The latch checks image-noop BEFORE market hours, so a RUNTIME pending range during regular
  # hours exits 2 here.  That is a hold, not a go: the build would be refused anyway, and the
  # drain must not trigger it (Jet's finding on #5550).
  log "live is behind and the pending diff is a runtime change, but it is still regular US equity hours; not nudging Coolify"
  log "$NOOP_OUT"
  exit 0
fi
if [ "$NOOP_RC" -ne 0 ]; then
  log "error: latch evaluator exited $NOOP_RC for the pending range; not nudging Coolify"
  log "$NOOP_OUT"
  exit 1
fi
log "live $LIVE_SHA is behind $EXPECTED_SHA; nudging Coolify"

# uncomputable <reason> -> the candidate delivery being examined cannot be classified.  It is
# logged here, and the newest such delivery is kept for the error that fails the job when nothing
# else carries the runtime change.
uncomputable() {
  log "warn: cannot classify delivery ${DELIVERY_ID}: $1"
  if [ -z "$UNCOMPUTABLE_ID" ]; then
    UNCOMPUTABLE_ID="$DELIVERY_ID"
    UNCOMPUTABLE_BEFORE="$DELIVERY_BEFORE"
    UNCOMPUTABLE_AFTER="$DELIVERY_AFTER"
  fi
}

# select_delivery -> walks the hook's push deliveries (DELIVERY_IDS, newest first) and sets
# SELECTED_DELIVERY and SELECTED_AFTER to the newest one whose own before..after range carries a
# runtime change.  A push to main that sits inside the pending range is a candidate, and every
# candidate is one of three things: a runtime change, docs-only, or uncomputable.  An
# uncomputable candidate must not read as "no change", so when no delivery carries the runtime
# change and at least one candidate could not be classified, the job fails here without nudging
# (Jet's finding on the pending range, applied delivery by delivery).  A runtime delivery that is
# found first makes the rest moot: the redelivery builds current main whatever the others held.
select_delivery() {
  SELECTED_DELIVERY=""
  SELECTED_AFTER=""
  UNCOMPUTABLE_ID=""
  UNCOMPUTABLE_BEFORE=""
  UNCOMPUTABLE_AFTER=""
  UNREADABLE_COUNT=0
  for DELIVERY_ID in $DELIVERY_IDS; do
    PAYLOAD_RC=0
    PAYLOAD="$(gh api "repos/${REPO}/hooks/${HOOK_ID}/deliveries/${DELIVERY_ID}" 2>/dev/null)" || PAYLOAD_RC=$?
    if [ "$PAYLOAD_RC" -ne 0 ]; then
      log "warn: could not read the push payload of delivery ${DELIVERY_ID} (rc ${PAYLOAD_RC}); it is left out of the selection"
      UNREADABLE_COUNT=$((UNREADABLE_COUNT + 1))
      continue
    fi
    # The delivery body carries the push payload under request.payload (an object, or a JSON
    # string); a top-level payload is still accepted.  The parser prints "<ref>|<after>|<before>"
    # and exits 3 when the answer is not a push payload.
    PAYLOAD_PARSE_RC=0
    FIELDS="$(printf '%s' "$PAYLOAD" | python3 -c 'import json,sys
try:
    body=json.load(sys.stdin)
except Exception:
    sys.exit(3)
if not isinstance(body, dict):
    sys.exit(3)
req=body.get("request")
pl=req.get("payload") if isinstance(req, dict) else None
if pl is None:
    pl=body.get("payload")
if isinstance(pl, str):
    try:
        pl=json.loads(pl)
    except Exception:
        sys.exit(3)
if not isinstance(pl, dict):
    sys.exit(3)
print("%s|%s|%s" % (pl.get("ref") or "", pl.get("after") or "", pl.get("before") or ""))')" || PAYLOAD_PARSE_RC=$?
    if [ "$PAYLOAD_PARSE_RC" -ne 0 ]; then
      log "warn: could not read the push payload of delivery ${DELIVERY_ID}; it is left out of the selection"
      UNREADABLE_COUNT=$((UNREADABLE_COUNT + 1))
      continue
    fi
    DELIVERY_REF="${FIELDS%%|*}"
    DELIVERY_REST="${FIELDS#*|}"
    DELIVERY_AFTER="${DELIVERY_REST%%|*}"
    DELIVERY_BEFORE="${DELIVERY_REST#*|}"
    if [ "$DELIVERY_REF" != "refs/heads/main" ]; then
      continue
    fi
    if [ -z "$DELIVERY_AFTER" ] || [ -z "$DELIVERY_BEFORE" ]; then
      uncomputable "its push payload names no before/after revision"
      continue
    fi
    # The delivery must sit inside the pending range: a push to another branch, or one from
    # before the serving revision, is not the change production is missing.  An "after" the
    # checkout cannot resolve cannot be placed at all, so it is uncomputable, not out of range.
    if ! git merge-base --is-ancestor "$LIVE_SHA" "$DELIVERY_AFTER" 2>/dev/null; then
      if git cat-file -e "${DELIVERY_AFTER}^{commit}" 2>/dev/null; then
        continue
      fi
      uncomputable "its after revision ${DELIVERY_AFTER} is not a commit in this checkout"
      continue
    fi
    git merge-base --is-ancestor "$DELIVERY_AFTER" "$EXPECTED_SHA" 2>/dev/null || continue
    # A candidate from here on: its own range decides.
    if ! git cat-file -e "${DELIVERY_BEFORE}^{commit}" 2>/dev/null; then
      uncomputable "its before revision ${DELIVERY_BEFORE} is not a commit in this checkout"
      continue
    fi
    DIFF_RC=0
    DELIVERY_FILES="$(git diff --name-only --no-renames "$DELIVERY_BEFORE" "$DELIVERY_AFTER" 2>/dev/null)" || DIFF_RC=$?
    if [ "$DIFF_RC" -ne 0 ]; then
      uncomputable "git diff of ${DELIVERY_BEFORE}..${DELIVERY_AFTER} exited ${DIFF_RC}"
      continue
    fi
    if [ -z "$DELIVERY_FILES" ]; then
      log "delivery ${DELIVERY_ID} changes no file; looking further back"
      continue
    fi
    set +e
    DELIVERY_OUT="$(CHANGED_FILES="$DELIVERY_FILES" npx --yes "tsx@${TSX_VERSION}" scripts/assert-rth-deploy-latch.ts 2>&1)"
    DELIVERY_RC=$?
    set -e
    if [ "$DELIVERY_RC" -eq 3 ]; then
      log "delivery ${DELIVERY_ID} carries only docs/image-noop changes; looking further back"
      continue
    fi
    if [ "$DELIVERY_RC" -eq 2 ]; then
      log "delivery ${DELIVERY_ID}: still regular US equity hours; not nudging Coolify"
      exit 0
    fi
    if [ "$DELIVERY_RC" -ne 0 ]; then
      log "error: latch evaluator exited ${DELIVERY_RC} for delivery ${DELIVERY_ID}; not nudging Coolify"
      log "$DELIVERY_OUT"
      exit 1
    fi
    SELECTED_DELIVERY="$DELIVERY_ID"
    SELECTED_AFTER="$DELIVERY_AFTER"
    break
  done
  if [ -z "$SELECTED_DELIVERY" ] && [ -n "$UNCOMPUTABLE_ID" ]; then
    log "error: cannot compute the pending range for delivery ${UNCOMPUTABLE_ID} (${UNCOMPUTABLE_BEFORE}..${UNCOMPUTABLE_AFTER})"
    exit 1
  fi
}

nudge_ok=0

# A lever that is not used says why, in one line, before the next one is tried.  gh runs with its
# stderr discarded (an API error message can quote the response), so without these lines a failed
# lookup and an empty one read the same, and the drain moved on as if there were nothing to
# replay.
REPO="${GITHUB_REPOSITORY:-Simple-With-Us/Socratic-Trade}"
HOOK_ID=""
HOOK_SKIP=""
if ! command -v gh >/dev/null 2>&1; then
  HOOK_SKIP="gh is not installed"
else
  HOOKS_RC=0
  HOOKS_OUT="$(gh api "repos/${REPO}/hooks" 2>/dev/null)" || HOOKS_RC=$?
  if [ "$HOOKS_RC" -ne 0 ]; then
    HOOK_SKIP="could not list repository webhooks (rc ${HOOKS_RC}; listing hooks takes a token that can read them, and the Actions token cannot)"
  else
    # The lookup answers one line: "hook <id>", "unlisted <how many hooks were listed>", or
    # "unreadable".  No hook url is printed: one can carry a token.
    HOOK_LOOKUP="$(printf '%s' "$HOOKS_OUT" | python3 -c 'import json,sys
try:
    hooks=json.load(sys.stdin)
except Exception:
    print("unreadable")
    sys.exit(0)
if not isinstance(hooks, list):
    print("unreadable")
    sys.exit(0)
found=False
for hook in hooks:
    if not isinstance(hook, dict):
        continue
    config=hook.get("config")
    if not isinstance(config, dict):
        continue
    url=config.get("url")
    if isinstance(url, str) and "host.jays.services/webhooks" in url:
        hid=hook.get("id")
        if isinstance(hid, int):
            print("hook %d" % hid)
            found=True
            break
if not found:
    print("unlisted %d" % len(hooks))')" || true
    case "$HOOK_LOOKUP" in
      "hook "*) HOOK_ID="${HOOK_LOOKUP#hook }" ;;
      "unlisted 0") HOOK_SKIP="no repository webhook for this repository was listed" ;;
      "unlisted "*) HOOK_SKIP="none of the ${HOOK_LOOKUP#unlisted } repository webhooks points at the Coolify webhook endpoint" ;;
      *) HOOK_SKIP="the repository webhook list could not be read" ;;
    esac
  fi
fi

if [ -z "$HOOK_ID" ]; then
  log "warn: hook redelivery unavailable: ${HOOK_SKIP}"
else
  # Delivery ids are exact integers: jq rounds ids above 2^53 and a rounded id 404s on redelivery,
  # so the list is parsed with python (which keeps big integers exact).  The parser exits 3 when
  # the answer is not a list.
  DELIVERIES_RC=0
  DELIVERIES_OUT="$(gh api "repos/${REPO}/hooks/${HOOK_ID}/deliveries?per_page=30" 2>/dev/null)" || DELIVERIES_RC=$?
  DELIVERIES_PARSE_RC=0
  DELIVERY_IDS=""
  if [ "$DELIVERIES_RC" -eq 0 ]; then
    DELIVERY_IDS="$(printf '%s' "$DELIVERIES_OUT" | python3 -c 'import json,sys
try:
    items=json.load(sys.stdin)
except Exception:
    sys.exit(3)
if not isinstance(items, list):
    sys.exit(3)
for item in items:
    if not isinstance(item, dict):
        continue
    if item.get("event") != "push":
        continue
    if item.get("redelivery"):
        continue
    did=item.get("id")
    if isinstance(did, int):
        print(did)')" || DELIVERIES_PARSE_RC=$?
  fi
  if [ "$DELIVERIES_RC" -ne 0 ]; then
    log "warn: hook redelivery unavailable: could not list the deliveries of hook ${HOOK_ID} (rc ${DELIVERIES_RC})"
  elif [ "$DELIVERIES_PARSE_RC" -ne 0 ]; then
    log "warn: hook redelivery unavailable: the delivery list of hook ${HOOK_ID} could not be read"
  else
    select_delivery
    if [ -z "$SELECTED_DELIVERY" ]; then
      UNREAD_NOTE=""
      if [ "$UNREADABLE_COUNT" -eq 1 ]; then
        UNREAD_NOTE="; 1 delivery's payload could not be read, so this list is incomplete"
      elif [ "$UNREADABLE_COUNT" -gt 1 ]; then
        UNREAD_NOTE="; ${UNREADABLE_COUNT} deliveries' payloads could not be read, so this list is incomplete"
      fi
      log "warn: hook redelivery unavailable: no push delivery on hook ${HOOK_ID} carries the pending runtime change (after ${EXPECTED_SHA}${UNREAD_NOTE})"
    else
      REDIRECT_RC=0
      gh api -X POST "repos/${REPO}/hooks/${HOOK_ID}/deliveries/${SELECTED_DELIVERY}/attempts" >/dev/null 2>&1 || REDIRECT_RC=$?
      if [ "$REDIRECT_RC" -eq 0 ]; then
        log "redelivered GitHub push delivery ${SELECTED_DELIVERY} (after ${SELECTED_AFTER}) on hook ${HOOK_ID}"
        nudge_ok=1
      else
        log "warn: hook redeliver failed (rc ${REDIRECT_RC}; GITHUB_TOKEN often cannot write hooks); trying deploy webhook"
      fi
    fi
  fi
fi

if [ "$nudge_ok" -eq 0 ] && [ -z "${COOLIFY_DEPLOY_WEBHOOK_URL:-}" ]; then
  log "warn: coolify webhook url is not configured"
fi

# curl's config parser applies escape processing inside double quotes (\\" becomes ",
# \\\\ becomes \\), so a token or URL carrying either character would arrive corrupted
# or terminate the value early. Both values are escaped before they reach the stdin
# config (review fix on the drain hardening).
curl_config_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

if [ "$nudge_ok" -eq 0 ] && [ -n "${COOLIFY_DEPLOY_WEBHOOK_URL:-}" ]; then
  # The webhook URL itself is a secret (it can carry a token in its query), so it reaches curl
  # through stdin config and never sits on argv: `ps` prints a command line to every user on
  # the box, and the hook lookup above refuses to print a hook url for the same reason.
  if printf 'url = "%s"\nrequest = "POST"\n' "$(curl_config_escape "${COOLIFY_DEPLOY_WEBHOOK_URL}")" \
    | curl -fsS --max-time 20 --config - >/dev/null; then
    log "posted COOLIFY_DEPLOY_WEBHOOK_URL"
    nudge_ok=1
  else
    log "warn: COOLIFY_DEPLOY_WEBHOOK_URL POST failed"
  fi
fi

if [ "$nudge_ok" -eq 0 ] && [ -z "${COOLIFY_DEPLOY:-}" ]; then
  log "warn: coolify deploy token is not configured"
fi

if [ "$nudge_ok" -eq 0 ] && [ -n "${COOLIFY_DEPLOY:-}" ]; then
  APP_UUID="${COOLIFY_ST_APP_UUID:-${COOLIFY_APP_UUID:-}}"
  if [ -z "$APP_UUID" ]; then
    log "COOLIFY_ST_APP_UUID not set; skipping Coolify deploy API trigger"
    exit 0
  fi
  DEPLOY_HOST="${COOLIFY_API_HOST:-https://host.jays.services}"
  # The deploy token must never sit on argv either (the URL carries only the non-secret app
  # uuid), so the Authorization header reaches curl through stdin config, exactly like the
  # lever-2 webhook URL above.
  http_code="$(printf 'header = "Authorization: Bearer %s"\nheader = "Accept: application/json"\nurl = "%s"\nrequest = "POST"\n' \
    "$(curl_config_escape "${COOLIFY_DEPLOY}")" \
    "$(curl_config_escape "${DEPLOY_HOST%/}/api/v1/deploy?uuid=${APP_UUID}")" \
    | curl -sS --max-time 20 -o /tmp/rth-drain-deploy.out -w '%{http_code}' --config - || true)"
  if [ "$http_code" = "200" ] || [ "$http_code" = "201" ]; then
    log "posted Coolify deploy API for ${APP_UUID} (http ${http_code})"
    nudge_ok=1
  else
    log "warn: Coolify deploy API failed (http ${http_code:-curl-error})"
  fi
  rm -f /tmp/rth-drain-deploy.out
fi

if [ "$nudge_ok" -eq 0 ]; then
  log "error: could not nudge Coolify.  Need GH_PAT hook redeliver, COOLIFY_DEPLOY_WEBHOOK_URL, or COOLIFY_DEPLOY.  Failing the drain job so Sentry pages instead of a silent-green freeze."
  exit 1
fi

# The nudge is a REQUEST.  Prove the deploy before calling it a recovery: poll the public health
# probe until production serves a commit that CONTAINS the expected one.  Containment, not
# equality: main advances while a build queues (the rule scripts/verify-deploy-sha.sh uses).
# The window opens when a lever has accepted the nudge, not when the script started: the latch
# evaluations above can take a while, and that time is not the deploy's.
NUDGE_EPOCH="$(date +%s)"
log "nudge accepted; waiting up to ${VERIFY_TIMEOUT_SECONDS}s for production to serve ${EXPECTED_SHA}"
DEADLINE_EPOCH=$((NUDGE_EPOCH + VERIFY_TIMEOUT_SECONDS))
while :; do
  BODY="$(fetch_health)"
  if [ -n "$BODY" ]; then
    CANDIDATE_SHA="$(read_release_sha "$BODY")"
    if [ -n "$CANDIDATE_SHA" ] && resolve_live_commit "$CANDIDATE_SHA"; then
      LIVE_SHA="$CANDIDATE_SHA"
      if git merge-base --is-ancestor "$EXPECTED_SHA" "$LIVE_SHA" 2>/dev/null; then
        ELAPSED=$(( $(date +%s) - NUDGE_EPOCH ))
        log "production is serving ${LIVE_SHA}, which contains ${EXPECTED_SHA}; the deploy landed after ${ELAPSED}s"
        exit 0
      fi
    fi
  fi
  NOW_EPOCH="$(date +%s)"
  if [ "$NOW_EPOCH" -ge "$DEADLINE_EPOCH" ]; then
    break
  fi
  sleep "$VERIFY_INTERVAL_SECONDS"
done

ELAPSED=$(( $(date +%s) - NUDGE_EPOCH ))
log "error: the nudge was accepted but production still serves ${LIVE_SHA:-unknown} after ${ELAPSED}s; the deploy did not land"
log "  a 202 or a 200 from the trigger only says the request was accepted -- the deploy-freshness"
log "  watchdog (scripts/alert-deploy-freshness.sh) owns the drift alarm from here."
exit 1
