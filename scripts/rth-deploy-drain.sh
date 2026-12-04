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
#   1. Redeliver the latest GitHub push webhook to Coolify (GitHub webhook IPs
#      are allowlisted at the Cloudflare edge; Actions IPs are not).  Needs
#      GH_PAT with admin:repo_hooks; GITHUB_TOKEN cannot do this.
#   2. POST COOLIFY_DEPLOY_WEBHOOK_URL when that secret is set.
#   3. POST Coolify /api/v1/deploy with COOLIFY_DEPLOY (deploy-only token).
# If none of them nudge, this script exits 1 so the 21:20 UTC job is red.
#
# 2026-11-27 night queue: the scheduled run failed with an EMPTY
# COOLIFY_DEPLOY_WEBHOOK_URL (repo secret unset or rotated away), and lever 1
# needs a GH_PAT with admin:repo_hooks that the Actions token does not carry.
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

set +e
LATCH_OUT="$(npx --yes tsx scripts/assert-rth-deploy-latch.ts 2>&1)"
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

HOST="${DEPLOY_VERIFY_HOST:-https://socratictrade.com}"
EXPECTED_REF="${1:-${DEPLOY_VERIFY_EXPECTED_SHA:-origin/main}}"
if [ "${DEPLOY_VERIFY_NO_FETCH:-0}" != "1" ]; then
  git fetch --quiet origin >/dev/null 2>&1 || log "warn: git fetch origin failed; using local refs"
fi
if ! git rev-parse --verify "$EXPECTED_REF" >/dev/null 2>&1; then
  log "error: cannot resolve $EXPECTED_REF"
  exit 1
fi
EXPECTED_SHA="$(git rev-parse "$EXPECTED_REF")"

HEALTH_JSON="$(curl -fsS --max-time 20 "${HOST%/}/api/health" || true)"
if [ -z "$HEALTH_JSON" ]; then
  log "error: ${HOST%/}/api/health did not answer; not nudging Coolify"
  exit 1
fi
LIVE_SHA="$(printf '%s' "$HEALTH_JSON" | python3 -c 'import json,sys
try:
    body=json.load(sys.stdin)
except Exception:
    sys.exit(0)
release=body.get("checks",{}).get("release") or {}
sha=release.get("sha") if isinstance(release, dict) else None
print(sha or "")')"
if [ -z "$LIVE_SHA" ]; then
  log "error: live release sha is missing; not nudging Coolify"
  exit 1
fi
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
NOOP_OUT="$(CHANGED_FILES="$PENDING_FILES" npx --yes tsx scripts/assert-rth-deploy-latch.ts 2>&1)"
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

nudge_ok=0

if command -v gh >/dev/null 2>&1; then
  REPO="${GITHUB_REPOSITORY:-Simple-With-Us/Socratic-Trade}"
  HOOK_ID="$(gh api "repos/${REPO}/hooks" --jq '.[] | select(.config.url != null and (.config.url | test("host.jays.services/webhooks"))) | .id' 2>/dev/null | head -n 1 || true)"
  if [ -n "${HOOK_ID:-}" ]; then
    DELIVERY_ID="$(gh api "repos/${REPO}/hooks/${HOOK_ID}/deliveries?per_page=30" --jq '[.[] | select(.event == "push" and .redelivery == false)] | .[0].id // empty' 2>/dev/null || true)"
    if [ -n "${DELIVERY_ID:-}" ]; then
      if gh api -X POST "repos/${REPO}/hooks/${HOOK_ID}/deliveries/${DELIVERY_ID}/redeliver" >/dev/null 2>&1; then
        log "redelivered GitHub push delivery ${DELIVERY_ID} on hook ${HOOK_ID}"
        nudge_ok=1
      else
        log "warn: hook redeliver failed (GITHUB_TOKEN often cannot write hooks); trying deploy webhook"
      fi
    else
      log "warn: no recent push delivery on Coolify hook ${HOOK_ID}"
    fi
  else
    log "warn: no Coolify GitHub webhook found via gh"
  fi
else
  log "warn: gh is not installed; skipping webhook redeliver"
fi

if [ "$nudge_ok" -eq 0 ] && [ -n "${COOLIFY_DEPLOY_WEBHOOK_URL:-}" ]; then
  if curl -fsS --max-time 20 -X POST "$COOLIFY_DEPLOY_WEBHOOK_URL" >/dev/null; then
    log "posted COOLIFY_DEPLOY_WEBHOOK_URL"
    nudge_ok=1
  else
    log "warn: COOLIFY_DEPLOY_WEBHOOK_URL POST failed"
  fi
fi

if [ "$nudge_ok" -eq 0 ] && [ -n "${COOLIFY_DEPLOY:-}" ]; then
  APP_UUID="${COOLIFY_ST_APP_UUID:-${COOLIFY_APP_UUID:-}}"
  if [ -z "$APP_UUID" ]; then
    log "COOLIFY_ST_APP_UUID not set; skipping Coolify deploy API trigger"
    exit 0
  fi
  DEPLOY_HOST="${COOLIFY_API_HOST:-https://host.jays.services}"
  http_code="$(curl -sS --max-time 20 -o /tmp/rth-drain-deploy.out -w '%{http_code}' \
    -X POST \
    -H "Authorization: Bearer ${COOLIFY_DEPLOY}" \
    -H "Accept: application/json" \
    "${DEPLOY_HOST%/}/api/v1/deploy?uuid=${APP_UUID}" || true)"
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
log "nudge sent; verify with bash scripts/verify-deploy-sha.sh"
exit 0
