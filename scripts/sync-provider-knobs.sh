#!/usr/bin/env bash
# sync-provider-knobs.sh - make the API-Usage-Monitor app the source of truth for
# market-data subscription plans by syncing each plan's env-knob values into
# Infisical prod (where the trading app reads ALL provider quotas).
#
# PURE ASCII ONLY. This runs on the owner's Mac (bash 3.2.57), which mis-parses a
# non-ASCII byte placed directly next to a $VAR. Use '-', '->', '...'. Never add
# smart quotes / em dashes / arrows. Check: grep -nP '[^\x00-\x7F]' scripts/*.sh
#
# WHAT IT DOES
#   1. GET https://usage.jays.services/api/subscriptions  (using this job's OWN
#      scoped service token for a REST read of the Fleet-OPS prod /usage-monitor
#      folder, else USAGE_READ_TOKEN from the environment as a fallback; there
#      is no ingest-token fallback).
#      Prod UM denies ingest-token reads (Wave C), so the ingest token can never
#      answer this read.  Bare JSON array; each element has
#      provider{id,name,displayName}, name, status, knobEnv (obj|null),
#      freeTierKnobEnv (obj|null).
#   2. Desired knobs per plan (scripts/provider-knob-diff.mjs, unit-tested):
#        active            -> knobEnv
#        canceled | paused -> freeTierKnobEnv
#        considering       -> skip     (not bought)
#        null map          -> skip
#      Guarded to an allow-list of provider keys + a safe value charset; anything
#      else the payload asks for is refused (defense vs a buggy/compromised monitor).
#   3. Read current values from Infisical prod (proven SSH + universal-auth CLI
#      path on the Coolify box) and WRITE ONLY DIFFS.
#      KNOWN LIMIT (open, separate from this change):  that box read needs the
#      Socratic-Trade Coolify app uuid (not the string "socratic-trade"), an
#      account that can read /data/coolify (root), and a universal-auth machine
#      identity on the box, which the fleet has retired.  Until it is replaced
#      with a scoped write token, the read fails, the run logs "could not read
#      current Infisical state", and an apply with changes to write exits 1
#      instead of writing blind.  A run with nothing to change exits 0.
#   4. Journal every applied change to stderr; no fleet message is sent.
#
# Knob writes land in Infisical; the trading app reads them at boot, so a change
# takes effect on the next prod deploy/restart ("rides next deploy").
#
# USAGE
#   scripts/sync-provider-knobs.sh            # DRY RUN: print the diff, write nothing, exit 0
#   scripts/sync-provider-knobs.sh --apply    # write changed keys to Infisical + journal changes
#
# SAFETY
#   - No token available -> exit 1 (fail loudly).  Monitor unreachable / empty payload -> exit 0, no writes, no Zulip post (launchd-safe).
#   - This job runs headless.  It never uses the Infisical CLI session: the login
#     keychain is locked to non-GUI callers, so a headless CLI falls back to
#     trying to sign in.  It passes its own scoped token to the REST reader in
#     INFISICAL_TOKEN instead, and the reader never touches the keychain.
#   - Dry run never writes and never posts to #Work-In-Progress.
#   - --apply refuses to write if it could not first read current Infisical state
#     (never writes blind).
#
# ENV OVERRIDES (defaults in [brackets])
#   USAGE_API            [https://usage.jays.services/api/subscriptions]
#   USAGE_READ_TOKEN     []  the monitor's READ token.  FALLBACK ONLY: it is used
#                          only when this job's own scoped Infisical read
#                          returns nothing.  The approved source always wins.
#   KNOB_SYNC_INFISICAL_TOKEN_FILE
#                       [~/.config/infisical/tokens/usage-monitor-knob-sync-ro.token]
#                          this job's own scoped, read-only Infisical service token.
#                          A 0600 file inside a 0700 directory.  It is the only
#                          place the job's token comes from.
#   KNOB_SYNC_INFISICAL_PROJECT_ID
#                       []  the Infisical project that holds the folder.  Empty
#                          means the reader resolves its own default project, the
#                          same way every other fleet consumer does.  Set it only
#                          to override that default.
#   KNOB_SYNC_INFISICAL_PATH
#                       [/usage-monitor]  the one folder the scoped token covers
#   KNOB_SYNC_FLEET_READER
#                       [~/apps/lanes/_managed/fleet/simple-tools-runtime/scripts/fleet_infisical_cli.py]
#                          the shared REST reader (never the Infisical CLI)
#   KNOB_SYNC_PYTHON     [python3]
#   KNOB_SYNC_SSH_KEY    [~/.ssh/hetzner]
#   KNOB_SYNC_SSH_HOST   [coolify]   (see private fleet-ops:ATTACK-MAP.md)
#   KNOB_SYNC_BOX_ENV    [/data/coolify/applications/${COOLIFY_APP_UUID:-socratic-trade}/.env]
#     Infisical ST machine identity lives in that host .env.
set -u

USAGE_API="${USAGE_API:-https://usage.jays.services/api/subscriptions}"
KNOB_SYNC_INFISICAL_TOKEN_FILE="${KNOB_SYNC_INFISICAL_TOKEN_FILE:-$HOME/.config/infisical/tokens/usage-monitor-knob-sync-ro.token}"
KNOB_SYNC_INFISICAL_PROJECT_ID="${KNOB_SYNC_INFISICAL_PROJECT_ID:-}"
KNOB_SYNC_INFISICAL_PATH="${KNOB_SYNC_INFISICAL_PATH:-/usage-monitor}"
KNOB_SYNC_FLEET_READER="${KNOB_SYNC_FLEET_READER:-$HOME/apps/lanes/_managed/fleet/simple-tools-runtime/scripts/fleet_infisical_cli.py}"
KNOB_SYNC_PYTHON="${KNOB_SYNC_PYTHON:-python3}"
SSH_KEY="${KNOB_SYNC_SSH_KEY:-$HOME/.ssh/hetzner}"
SSH_HOST="${KNOB_SYNC_SSH_HOST:-coolify}"
COOLIFY_APP_UUID="${COOLIFY_APP_UUID:-socratic-trade}"
BOX_ENV="${KNOB_SYNC_BOX_ENV:-/data/coolify/applications/${COOLIFY_APP_UUID}/.env}"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HELPER="$SCRIPT_DIR/provider-knob-diff.mjs"

APPLY=0
for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    -h|--help) sed -n '2,/^set -u$/p' "$0" | sed '$d'; exit 0 ;;
    *) echo "[knob-sync] unknown arg: $arg" >&2; exit 64 ;;
  esac
done

log()  { echo "[knob-sync] $*" >&2; }

command -v node >/dev/null 2>&1 || { log "node not found on PATH; cannot run the diff helper."; exit 0; }
[ -f "$HELPER" ] || { log "diff helper missing: $HELPER"; exit 0; }

WORK="$(mktemp -d 2>/dev/null || mktemp -d -t knobsync)"
cleanup() { [ -n "${WORK:-}" ] && rm -rf "$WORK"; }
trap cleanup EXIT INT TERM

# -- 1) read the usage-monitor token (never echoed) ----------------------------
# Prod GET /api/subscriptions wants USAGE_READ_TOKEN.  The ingest token is
# write-only there (Wave C) and 401s as a read bearer, so there is no ingest
# fallback:  the read token is the only credential this read accepts.
#
# A HEADLESS caller must never depend on the Infisical CLI session.  The login
# keychain is locked to non-GUI callers, so the CLI cannot read its own session
# token outside the owner's GUI session and falls back to trying to sign in
# (that nag is what this job used to cause).  Instead this job carries its OWN
# scoped, read-only service token, reads it from the consumer's own store, and
# hands it to the shared REST reader in INFISICAL_TOKEN.  The reader is a plain
# HTTPS client:  it never runs the Infisical CLI and never touches the keychain.
#
#   The scoped Infisical read is the approved source and is authoritative.  A
#   USAGE_READ_TOKEN value that happens to be in the environment is only a
#   fallback, used when the scoped read returns nothing:  an unapproved
#   transport copy must never override the approved value.
_read_monitor_token() {
  # One named read through the shared REST client.  The scoped token travels in
  # the child environment only:  never in argv, never in a log line, never in
  # the plist.  The project id goes in the client's default-project slot, which
  # is how the shared client resolves a project (scripts/infisical-scoped.py).
  _tok_file="$KNOB_SYNC_INFISICAL_TOKEN_FILE"
  [ -f "$_tok_file" ] || return 1
  [ -r "$_tok_file" ] || return 1
  [ -f "$KNOB_SYNC_FLEET_READER" ] || return 1
  command -v "$KNOB_SYNC_PYTHON" >/dev/null 2>&1 || return 1
  _tok="$(cat "$_tok_file" 2>/dev/null)" || return 1
  [ -n "$_tok" ] || return 1
  (
    # The project id rides in the reader's default-project slot, which is how
    # the shared client resolves a project.  Empty means the reader's own
    # default applies.
    [ -n "$KNOB_SYNC_INFISICAL_PROJECT_ID" ] && \
      export INFISICAL_FLEET_OPS_PROJECT_ID="$KNOB_SYNC_INFISICAL_PROJECT_ID"
    INFISICAL_TOKEN="$_tok" \
    INFISICAL_READ_PATHS="$KNOB_SYNC_INFISICAL_PATH" \
    "$KNOB_SYNC_PYTHON" -I "$KNOB_SYNC_FLEET_READER" get "$1" \
      --path "$KNOB_SYNC_INFISICAL_PATH" --project fleet-ops 2>/dev/null
  )
}
USAGE_TOKEN="$(_read_monitor_token USAGE_READ_TOKEN)"
if [ -z "$USAGE_TOKEN" ]; then
  USAGE_TOKEN="${USAGE_READ_TOKEN:-}"
fi
if [ -z "$USAGE_TOKEN" ]; then
  log "missing USAGE_READ_TOKEN: this job's scoped Infisical read token is not usable at $KNOB_SYNC_INFISICAL_TOKEN_FILE, and the job environment carries no read token. Install this job's own read-only service token at that path (file mode 0600, directory mode 0700) so the script can read Infisical $KNOB_SYNC_INFISICAL_PATH for it, or provide USAGE_READ_TOKEN in the job environment as a fallback."
  exit 1
fi

# -- 2) fetch subscriptions (token via 0600 curl config, kept out of argv/ps) ---
umask 177
CURLCFG="$WORK/curl.cfg"
printf 'header = "Authorization: Bearer %s"\n' "$USAGE_TOKEN" > "$CURLCFG"
umask 022
USAGE_TOKEN=""  # dropped from the shell; it lives only in the 0600 config now

SUBS_JSON="$WORK/subs.json"
if ! curl -fsS --max-time 25 -K "$CURLCFG" "$USAGE_API" -o "$SUBS_JSON" 2>/dev/null; then
  log "monitor unreachable ($USAGE_API) - exit 0, no changes."
  exit 0
fi
if [ ! -s "$SUBS_JSON" ]; then
  log "monitor returned an empty body - exit 0, no changes."
  exit 0
fi

# -- 3) read current allowed knob values from Infisical prod (via the box) ------
# The remote reads the Infisical universal-auth creds from the Coolify app .env,
# mints a short-lived token, exports prod secrets, and returns ONLY the allowed
# knob keys (the grep mirrors ALLOWED_KEY_RE in provider-knob-diff.mjs so no
# unrelated secret ever leaves the box). Creds never leave the box; they are
# never printed.
CURRENT_ENV="$WORK/current.env"
READ_OK=0
if ssh -i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new \
     "$SSH_HOST" "BOX_ENV='$BOX_ENV' bash -s" > "$CURRENT_ENV" 2>"$WORK/read.err" <<'REMOTE_READ'
set -u
ENVF="${BOX_ENV:?}"
[ -f "$ENVF" ] || { echo "box env file not found: $ENVF" >&2; exit 11; }
get_env() { grep -E "^(export )?$1=" "$ENVF" 2>/dev/null | tail -1 | sed -E "s/^(export )?$1=//; s/^\"(.*)\"$/\1/; s/^'(.*)'$/\1/"; }
CID="$(get_env INFISICAL_CLIENT_ID)"
CSECRET="$(get_env INFISICAL_CLIENT_SECRET)"
PID="$(get_env INFISICAL_PROJECT_ID)"
ENVN="$(get_env INFISICAL_ENV)"; ENVN="${ENVN:-prod}"
[ "$ENVN" = "prod" ] || { echo "INFISICAL_ENV in $ENVF is not prod (dev and staging are retired)" >&2; exit 15; }
SPATH="$(get_env INFISICAL_PATH)"; SPATH="${SPATH:-/}"
[ -n "$CID" ] && [ -n "$CSECRET" ] && [ -n "$PID" ] || { echo "missing Infisical creds in $ENVF" >&2; exit 12; }
BIN="$(command -v infisical || true)"
if [ -z "$BIN" ]; then
  for c in /usr/local/bin/infisical /usr/bin/infisical /root/.local/bin/infisical /app/data/.bin/infisical /data/.bin/infisical; do
    [ -x "$c" ] && BIN="$c" && break
  done
fi
[ -n "$BIN" ] || { echo "infisical CLI not found on the box" >&2; exit 13; }
export INFISICAL_DISABLE_UPDATE_CHECK=true
TOKEN="$(env -u INFISICAL_TOKEN INFISICAL_UNIVERSAL_AUTH_CLIENT_ID="$CID" INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET="$CSECRET" "$BIN" login --method=universal-auth --plain --silent 2>/dev/null)"
[ -n "$TOKEN" ] || { echo "infisical universal-auth login failed" >&2; exit 14; }
INFISICAL_TOKEN="$TOKEN" "$BIN" export --projectId "$PID" --env "$ENVN" --path "$SPATH" --format dotenv 2>/dev/null \
  | grep -E '^(export )?(PROVIDER_QUOTA_|PROVIDER_RATE_LIMIT_|MASSIVE_|TIINGO_DROP_NEWS=|FINNHUB_DROP_RECOMMENDATION=|ALPACA_DATA_FEED=)' \
  || true
REMOTE_READ
then
  READ_OK=1
else
  log "could not read current Infisical state from the box: $(tr '\n' ' ' < "$WORK/read.err" 2>/dev/null)"
fi

# -- 4) compute the plan (pure helper; current may be empty if the read failed) -
PLAN="$WORK/plan.tsv"
if ! node "$HELPER" --plan "$CURRENT_ENV" < "$SUBS_JSON" > "$PLAN" 2>"$WORK/plan.err"; then
  log "diff helper failed: $(tr '\n' ' ' < "$WORK/plan.err" 2>/dev/null)"
  # A malformed monitor payload is a monitor problem -> stay quiet, exit 0.
  exit 0
fi

# Surface non-change diagnostics (rejects/conflicts/skips/summary) to stderr.
grep -E '^(REJECT|CONFLICT|SKIP|SUMMARY)' "$PLAN" 2>/dev/null | while IFS= read -r rec; do
  log "$rec"
done

CHANGES="$(grep -c '^CHANGE' "$PLAN" 2>/dev/null || echo 0)"
CHANGES="$(printf '%s' "$CHANGES" | tr -dc '0-9')"; CHANGES="${CHANGES:-0}"
if [ "$CHANGES" -eq 0 ]; then
  log "in sync - no knob changes to apply."
  exit 0
fi

# -- 5) act on the changes -----------------------------------------------------
if [ "$APPLY" -eq 0 ]; then
  echo "[knob-sync] DRY RUN - $CHANGES change(s) would be written to Infisical prod (env prod, path /):"
  # print each change as: KEY: old -> new (plan <name> <status>)
  grep '^CHANGE' "$PLAN" | while IFS= read -r rec; do
    k="$(printf '%s' "$rec" | cut -f2)"
    old="$(printf '%s' "$rec" | cut -f3)"
    new="$(printf '%s' "$rec" | cut -f4)"
    plan="$(printf '%s' "$rec" | cut -f5)"
    st="$(printf '%s' "$rec" | cut -f6)"
    echo "  $k: $old -> $new (plan $plan $st)"
  done
  echo "[knob-sync] re-run with --apply to write these and journal each applied change."
  exit 0
fi

# --apply: never write blind.
if [ "$READ_OK" -eq 0 ]; then
  log "--apply refused: could not read current Infisical state (would be writing blind). Fix the box read and re-run."
  exit 1
fi

# Build the KEY=VALUE args from CHANGE records (values are guard-validated: safe
# charset, no spaces/quotes/metacharacters, so they pass as plain ssh words).
APPLY_ARGS=()
while IFS= read -r rec; do
  k="$(printf '%s' "$rec" | cut -f2)"
  new="$(printf '%s' "$rec" | cut -f4)"
  APPLY_ARGS[${#APPLY_ARGS[@]}]="$k=$new"
done < <(grep '^CHANGE' "$PLAN")

log "applying $CHANGES change(s) to Infisical prod ..."
APPLY_OUT="$WORK/apply.out"
if ! ssh -i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new \
     "$SSH_HOST" "BOX_ENV='$BOX_ENV' bash -s" "${APPLY_ARGS[@]}" > "$APPLY_OUT" 2>"$WORK/apply.err" <<'REMOTE_APPLY'
set -u
ENVF="${BOX_ENV:?}"
[ -f "$ENVF" ] || { echo "box env file not found: $ENVF" >&2; exit 11; }
get_env() { grep -E "^(export )?$1=" "$ENVF" 2>/dev/null | tail -1 | sed -E "s/^(export )?$1=//; s/^\"(.*)\"$/\1/; s/^'(.*)'$/\1/"; }
CID="$(get_env INFISICAL_CLIENT_ID)"
CSECRET="$(get_env INFISICAL_CLIENT_SECRET)"
PID="$(get_env INFISICAL_PROJECT_ID)"
ENVN="$(get_env INFISICAL_ENV)"; ENVN="${ENVN:-prod}"
[ "$ENVN" = "prod" ] || { echo "INFISICAL_ENV in $ENVF is not prod (dev and staging are retired)" >&2; exit 15; }
SPATH="$(get_env INFISICAL_PATH)"; SPATH="${SPATH:-/}"
[ -n "$CID" ] && [ -n "$CSECRET" ] && [ -n "$PID" ] || { echo "missing Infisical creds in $ENVF" >&2; exit 12; }
BIN="$(command -v infisical || true)"
if [ -z "$BIN" ]; then
  for c in /usr/local/bin/infisical /usr/bin/infisical /root/.local/bin/infisical /app/data/.bin/infisical /data/.bin/infisical; do
    [ -x "$c" ] && BIN="$c" && break
  done
fi
[ -n "$BIN" ] || { echo "infisical CLI not found on the box" >&2; exit 13; }
export INFISICAL_DISABLE_UPDATE_CHECK=true
TOKEN="$(env -u INFISICAL_TOKEN INFISICAL_UNIVERSAL_AUTH_CLIENT_ID="$CID" INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET="$CSECRET" "$BIN" login --method=universal-auth --plain --silent 2>/dev/null)"
[ -n "$TOKEN" ] || { echo "infisical universal-auth login failed" >&2; exit 14; }
# Re-apply the key allow-list ON THE BOX (defense in depth) before every write.
ALLOW='^(PROVIDER_QUOTA_|PROVIDER_RATE_LIMIT_|MASSIVE_|TIINGO_DROP_NEWS=|FINNHUB_DROP_RECOMMENDATION=|ALPACA_DATA_FEED=)'
for kv in "$@"; do
  key="${kv%%=*}"
  if ! printf '%s' "$kv" | grep -Eq "$ALLOW"; then
    printf 'FAIL\t%s\t%s\n' "$key" "refused by box allow-list" ; continue
  fi
  if INFISICAL_TOKEN="$TOKEN" "$BIN" secrets set "$kv" --projectId "$PID" --env "$ENVN" --path "$SPATH" >/dev/null 2>&1; then
    printf 'OK\t%s\n' "$key"
  else
    printf 'FAIL\t%s\t%s\n' "$key" "infisical secrets set failed"
  fi
done
REMOTE_APPLY
then
  :
else
  log "apply session error: $(tr '\n' ' ' < "$WORK/apply.err" 2>/dev/null)"
fi

# -- 6) preserve the applied-change journal ---------------------------------
FAILN=0
while IFS= read -r out; do
  [ -z "$out" ] && continue
  tag="$(printf '%s' "$out" | cut -f1)"
  key="$(printf '%s' "$out" | cut -f2)"
  if [ "$tag" = "OK" ]; then
    # Look up the change record for the existing write journal.
    rec="$(awk -F'\t' -v k="$key" '$1=="CHANGE" && $2==k {print; exit}' "$PLAN")"
    old="$(printf '%s' "$rec" | cut -f3)"
    new="$(printf '%s' "$rec" | cut -f4)"
    plan="$(printf '%s' "$rec" | cut -f5)"
    st="$(printf '%s' "$rec" | cut -f6)"
    log "wrote $key: $old -> $new (plan $plan $st)"
  else
    msg="$(printf '%s' "$out" | cut -f3)"
    log "FAILED $key: $msg"
    FAILN=$((FAILN + 1))
  fi
done < "$APPLY_OUT"

if [ "$FAILN" -gt 0 ]; then
  log "$FAILN change(s) failed to write - see above. Will retry on the next run."
  exit 1
fi
log "done."
exit 0
