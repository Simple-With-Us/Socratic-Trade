#!/usr/bin/env bash
# Fetch the production ops diagnostic snapshot (strategy runs, per-account state, audit).
# Token: OPS_READ_TOKEN, loaded only through the approved fleet-secrets source
# (`fleet-secrets get OPS_READ_TOKEN`); the process environment is not an approved source, and
# the script fails closed when fleet-secrets is unavailable.  The same value must be set in production (see
# docs/rollouts/2026-06-29-ops-diagnostic-snapshot.md).  Per-run drill-down and LLM errors:
# scripts/fetch-prod-ops-runs.sh and docs/runbooks/ops-run-inspection.md.
#
# The token never appears on a command line: the shell's printf builtin writes a curl config to
# curl's standard input (curl -K -).  A non-2xx answer prints the status and the body to stderr and
# exits 1.  Keep this file ASCII only and runnable by Apple's bash 3.2.
set -euo pipefail

HOST="${OPS_SNAPSHOT_HOST:-${OPS_BASE_URL:-https://socratictrade.com}}"
HOST="${HOST%/}"
RUNS="${OPS_SNAPSHOT_RUNS:-20}"
AUDIT="${OPS_SNAPSHOT_AUDIT:-40}"
# Opt-in broker order-list breakdown (live vs listed vs done_for_day). Off by default --
# getEquityOrders can paginate large Alpaca histories and slow the snapshot.
ORDERS="${OPS_SNAPSHOT_ORDERS:-}"
# Opt-in per-working-order role classification (protective stop, bracket leg, app-tracked
# entry/exit, external, ...) with a one-sentence whyResting. Implies ORDERS=1. Off by default
# for the same reason as ORDERS.
ORDERS_DETAIL="${OPS_SNAPSHOT_ORDERS_DETAIL:-}"
# Optional recentRuns filters (ST-4692): an account id or label, a comma list of run statuses,
# and an ISO 8601 start time.  The response echoes the filters the server applied in
# recentRunsFilters; this script warns on stderr when one you set was not applied.
RUN_ACCOUNT="${OPS_SNAPSHOT_ACCOUNT:-}"
RUN_STATUS="${OPS_SNAPSHOT_STATUS:-}"
RUN_SINCE="${OPS_SNAPSHOT_SINCE:-}"
OUT="${OPS_SNAPSHOT_OUT:-}"

TOKEN_NAME="OPS_READ_TOKEN"
if ! command -v fleet-secrets >/dev/null 2>&1; then
  echo "error: OPS_READ_TOKEN is unavailable: the approved fleet-secrets source is not installed in this environment." >&2
  echo "Reading OPS_READ_TOKEN from the process environment is not an approved source, so this script fails closed instead." >&2
  echo "Install the fleet-secrets helper and retry.  See docs/runbooks/ops-run-inspection.md." >&2
  exit 1
fi
TOKEN="$(fleet-secrets get OPS_READ_TOKEN 2>/dev/null || true)"
if [ -z "$TOKEN" ]; then
  echo "error: fleet-secrets returned no OPS_READ_TOKEN, so this script cannot run." >&2
  echo "Reading OPS_READ_TOKEN from the process environment is not an approved source, so this script fails closed instead." >&2
  exit 1
fi
case "$TOKEN" in
  *[!A-Za-z0-9._~+/=-]*)
    echo "error: ${TOKEN_NAME} contains characters this script will not pass to curl (allowed: letters, digits and . _ ~ + / = -)." >&2
    exit 1
    ;;
esac
case "$HOST" in
  https://*) ;;
  http://localhost|http://localhost:*|http://127.0.0.1|http://127.0.0.1:*|http://\[::1\]|http://\[::1\]:*) ;;
  *)
    echo "error: the host must start with https:// (plain http only for localhost): $HOST" >&2
    exit 1
    ;;
esac

PARAMS=("runs=${RUNS}" "audit=${AUDIT}")
if [ "${ORDERS}" = "1" ] || [ "${ORDERS}" = "true" ]; then
  PARAMS+=("orders=1")
fi
if [ "${ORDERS_DETAIL}" = "1" ] || [ "${ORDERS_DETAIL}" = "true" ]; then
  PARAMS+=("ordersDetail=1")
fi
if [ -n "$RUN_ACCOUNT" ]; then
  PARAMS+=("account=${RUN_ACCOUNT}")
fi
if [ -n "$RUN_STATUS" ]; then
  PARAMS+=("status=${RUN_STATUS}")
fi
if [ -n "$RUN_SINCE" ]; then
  PARAMS+=("since=${RUN_SINCE}")
fi

URL="${HOST}/api/ops/snapshot"
BODY_FILE="$(mktemp "${TMPDIR:-/tmp}/ops-snapshot.XXXXXX")"
cleanup() {
  rm -f "$BODY_FILE"
}
trap cleanup EXIT

curl_config() {
  # printf is a shell builtin: the token is written to curl's stdin, never to an argv.
  printf 'header = "x-ops-token: %s"\n' "$TOKEN"
}

# -q must stay the FIRST argument: it stops curl from reading ~/.curlrc (or CURL_HOME /
# XDG_CONFIG_HOME), where a "verbose" or "trace" line would print or log the token header.
CURL_ARGS=(-q -sS -G -K - --connect-timeout 15 --max-time 300 -o "$BODY_FILE" -w '%{http_code}')
SHOWN=""
for param in "${PARAMS[@]}"; do
  CURL_ARGS+=(--data-urlencode "$param")
  SHOWN="${SHOWN:+${SHOWN} }${param}"
done
echo "==> GET ${URL} (${SHOWN}) [token from ${TOKEN_NAME}]" >&2

set +e
HTTP_CODE="$(curl_config | curl "${CURL_ARGS[@]}" "$URL")"
CURL_RC=$?
set -e

if [ "$CURL_RC" -ne 0 ]; then
  echo "error: curl exit ${CURL_RC} reaching ${URL} (HTTP ${HTTP_CODE:-none})." >&2
  if [ -s "$BODY_FILE" ]; then
    cat "$BODY_FILE" >&2
    echo >&2
  fi
  exit 1
fi

case "$HTTP_CODE" in
  2[0-9][0-9]) ;;
  *)
    echo "error: HTTP ${HTTP_CODE} from GET ${URL}" >&2
    cat "$BODY_FILE" >&2
    echo >&2
    exit 1
    ;;
esac

# The snapshot echoes the recentRuns filters it applied in its top-level recentRunsFilters object
# ({} when none).  When a filter was asked for here but the echo is empty or missing, the server
# ignored it and recentRuns is NOT filtered: say so instead of letting it pass for a filtered list.
if [ -n "${RUN_ACCOUNT}${RUN_STATUS}${RUN_SINCE}" ]; then
  if ! grep -q '"recentRunsFilters"[[:space:]]*:[[:space:]]*[{][[:space:]]*"' "$BODY_FILE"; then
    echo "warning: the server did not apply OPS_SNAPSHOT_ACCOUNT, OPS_SNAPSHOT_STATUS or OPS_SNAPSHOT_SINCE (recentRunsFilters is empty or missing), so recentRuns is NOT filtered.  For a filtered run list use: bash scripts/fetch-prod-ops-runs.sh runs" >&2
  fi
fi

if [ -n "$OUT" ]; then
  cp "$BODY_FILE" "$OUT"
  echo "==> wrote ${OUT}" >&2
else
  cat "$BODY_FILE"
fi
