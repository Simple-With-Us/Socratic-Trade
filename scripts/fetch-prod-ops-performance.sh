#!/usr/bin/env bash
# Fetch the production ops diagnostic PERFORMANCE rollup (realized P&L, win rate, profit
# factor, expectancy, thesis/Red-Team/model attribution, proposal funnel, equity curve).
# Token: OPS_READ_TOKEN, loaded only through the approved fleet-secrets source
# (`fleet-secrets get OPS_READ_TOKEN`); the process environment is not an approved source, and
# the script fails closed when fleet-secrets is unavailable -- the same token /api/ops/snapshot uses.  See docs/runbooks/ops-performance-endpoint.md.
#
# The token never appears on a command line: the shell's printf builtin writes a curl config to
# curl's standard input (curl -K -).  A non-2xx answer prints the status and the body to stderr and
# exits 1.  Keep this file ASCII only and runnable by Apple's bash 3.2.
set -euo pipefail

HOST="${OPS_SNAPSHOT_HOST:-${OPS_BASE_URL:-https://socratictrade.com}}"
HOST="${HOST%/}"
# Optional: narrow to one connectedAccountId.  Omitted = every account the ops snapshot covers.
ACCOUNT="${OPS_PERFORMANCE_ACCOUNT:-}"
DAYS="${OPS_PERFORMANCE_DAYS:-90}"
OUT="${OPS_PERFORMANCE_OUT:-}"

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

PARAMS=("days=${DAYS}")
if [ -n "$ACCOUNT" ]; then
  PARAMS+=("account=${ACCOUNT}")
fi

URL="${HOST}/api/ops/performance"
BODY_FILE="$(mktemp "${TMPDIR:-/tmp}/ops-performance.XXXXXX")"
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

if [ -n "$OUT" ]; then
  cp "$BODY_FILE" "$OUT"
  echo "==> wrote ${OUT}" >&2
else
  cat "$BODY_FILE"
fi
