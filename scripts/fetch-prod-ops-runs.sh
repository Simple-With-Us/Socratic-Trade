#!/usr/bin/env bash
# Read-only production run inspection for agents (ST-4692).  Wraps the token-gated GET routes
# /api/ops/runs, /api/ops/llm-errors, /api/ops/model-stats and /api/ops/llm-stats.
# Runbook: docs/runbooks/ops-run-inspection.md
#
# Usage:
#   bash scripts/fetch-prod-ops-runs.sh runs [--account A] [--status S] [--since ISO] [--until ISO] [--limit N] [--user U]
#   bash scripts/fetch-prod-ops-runs.sh run RUN_ID
#   bash scripts/fetch-prod-ops-runs.sh errors [--since ISO] [--until ISO] [--context C] [--model M] [--kind K] [--user U]
#   bash scripts/fetch-prod-ops-runs.sh model-stats [--user U] [--days 0|30|90]
#   bash scripts/fetch-prod-ops-runs.sh llm-stats [--role all|green|red]
#
# Environment:
#   OPS_READ_TOKEN   the token (required).  Loaded only through the approved fleet-secrets
#                    source (`fleet-secrets get OPS_READ_TOKEN`); never from the environment.
#   OPS_BASE_URL   default https://socratictrade.com (plain http is allowed only for localhost).
#   OPS_OUT        write the response body to this file instead of printing it.
#   OPS_RAW=1      print the body as received instead of pretty-printing it.
#
# The token never appears on a command line: the shell's printf builtin writes a curl config to
# curl's standard input (curl -K -).  A non-2xx answer prints the status and the body to stderr and
# exits 1.  Usage errors exit 2.  Keep this file ASCII only and runnable by Apple's bash 3.2.
set -euo pipefail

PROG="fetch-prod-ops-runs.sh"

usage() {
  cat <<'USAGE'
Usage:
  fetch-prod-ops-runs.sh runs [--account A] [--status S] [--since ISO] [--until ISO] [--limit N] [--user U]
  fetch-prod-ops-runs.sh run RUN_ID
  fetch-prod-ops-runs.sh errors [--since ISO] [--until ISO] [--context C] [--model M] [--kind K] [--user U]
  fetch-prod-ops-runs.sh model-stats [--user U] [--days 0|30|90]
  fetch-prod-ops-runs.sh llm-stats [--role all|green|red]

Token: OPS_READ_TOKEN, loaded through the approved fleet-secrets source only (never the environment).  Base URL: OPS_BASE_URL (default https://socratictrade.com).
OPS_OUT=FILE writes the body to FILE.  OPS_RAW=1 skips pretty-printing.
Runbook: docs/runbooks/ops-run-inspection.md
USAGE
}

usage_error() {
  echo "${PROG}: $1" >&2
  echo "Run with --help for usage." >&2
  exit 2
}

# Query parameters as name=value strings, URL-encoded by curl (--data-urlencode with -G).
PARAMS=()
add_param() {
  PARAMS+=("$1=$2")
}

need_value() {
  # $1 is the flag, $2 its value (when present).
  if [ $# -lt 2 ] || [ -z "$2" ]; then
    usage_error "$1 needs a value"
  fi
}

if [ $# -eq 0 ]; then
  usage >&2
  exit 2
fi

SUBCOMMAND="$1"
shift
ROUTE=""
case "$SUBCOMMAND" in
  -h|--help|help)
    usage
    exit 0
    ;;
  runs)
    ROUTE="/api/ops/runs"
    while [ $# -gt 0 ]; do
      case "$1" in
        --account) need_value "$@"; add_param account "$2"; shift 2 ;;
        --status) need_value "$@"; add_param status "$2"; shift 2 ;;
        --since) need_value "$@"; add_param since "$2"; shift 2 ;;
        --until) need_value "$@"; add_param until "$2"; shift 2 ;;
        --limit)
          need_value "$@"
          case "$2" in
            ''|*[!0-9]*) usage_error "--limit must be a number from 1 to 100" ;;
          esac
          if [ "$2" -lt 1 ] || [ "$2" -gt 100 ]; then
            usage_error "--limit must be a number from 1 to 100"
          fi
          add_param limit "$2"
          shift 2
          ;;
        --user) need_value "$@"; add_param userId "$2"; shift 2 ;;
        *) usage_error "runs: unknown option $1" ;;
      esac
    done
    ;;
  run)
    ROUTE="/api/ops/runs"
    if [ $# -ne 1 ]; then
      usage_error "run needs exactly one RUN_ID"
    fi
    case "$1" in
      ''|-*|*[!A-Za-z0-9_-]*) usage_error "RUN_ID must be a run id (letters, digits, - and _)" ;;
    esac
    add_param runId "$1"
    shift
    ;;
  errors)
    ROUTE="/api/ops/llm-errors"
    while [ $# -gt 0 ]; do
      case "$1" in
        --since) need_value "$@"; add_param since "$2"; shift 2 ;;
        --until) need_value "$@"; add_param until "$2"; shift 2 ;;
        --context) need_value "$@"; add_param context "$2"; shift 2 ;;
        --model) need_value "$@"; add_param model "$2"; shift 2 ;;
        --kind) need_value "$@"; add_param kind "$2"; shift 2 ;;
        --user) need_value "$@"; add_param userId "$2"; shift 2 ;;
        *) usage_error "errors: unknown option $1" ;;
      esac
    done
    ;;
  model-stats)
    ROUTE="/api/ops/model-stats"
    while [ $# -gt 0 ]; do
      case "$1" in
        --user) need_value "$@"; add_param userId "$2"; shift 2 ;;
        --days)
          need_value "$@"
          case "$2" in
            0|30|90) add_param sinceDays "$2" ;;
            *) usage_error "--days must be 0, 30 or 90" ;;
          esac
          shift 2
          ;;
        *) usage_error "model-stats: unknown option $1" ;;
      esac
    done
    ;;
  llm-stats)
    ROUTE="/api/ops/llm-stats"
    while [ $# -gt 0 ]; do
      case "$1" in
        --role)
          need_value "$@"
          case "$2" in
            all|green|red) add_param role "$2" ;;
            *) usage_error "--role must be all, green or red" ;;
          esac
          shift 2
          ;;
        *) usage_error "llm-stats: unknown option $1" ;;
      esac
    done
    ;;
  *)
    usage_error "unknown subcommand $SUBCOMMAND"
    ;;
esac

# --- token (read from the environment, never printed) ------------------------------------------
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
# Only token-safe characters go into the curl config (hex, base64 and base64url all qualify), so
# no quoting or escaping can be broken by the value.
case "$TOKEN" in
  *[!A-Za-z0-9._~+/=-]*)
    echo "error: ${TOKEN_NAME} contains characters this script will not pass to curl (allowed: letters, digits and . _ ~ + / = -)." >&2
    exit 1
    ;;
esac

# --- base URL -------------------------------------------------------------------------------------
BASE="${OPS_BASE_URL:-https://socratictrade.com}"
BASE="${BASE%/}"
case "$BASE" in
  https://*) ;;
  http://localhost|http://localhost:*|http://127.0.0.1|http://127.0.0.1:*|http://\[::1\]|http://\[::1\]:*) ;;
  *)
    echo "error: OPS_BASE_URL must start with https:// (plain http only for localhost): $BASE" >&2
    exit 1
    ;;
esac
URL="${BASE}${ROUTE}"

# --- request --------------------------------------------------------------------------------------
BODY_FILE="$(mktemp "${TMPDIR:-/tmp}/ops-fetch.XXXXXX")"
PRETTY_FILE="$(mktemp "${TMPDIR:-/tmp}/ops-fetch.XXXXXX")"
cleanup() {
  rm -f "$BODY_FILE" "$PRETTY_FILE"
}
trap cleanup EXIT

curl_config() {
  # printf is a shell builtin: the token is written to curl's stdin, never to an argv.
  printf 'header = "x-ops-token: %s"\n' "$TOKEN"
}

# -q must stay the FIRST argument: it stops curl from reading ~/.curlrc (or CURL_HOME /
# XDG_CONFIG_HOME), where a "verbose" or "trace" line would print or log the token header.
CURL_ARGS=(-q -sS -G -K - --connect-timeout 15 --max-time 300 -o "$BODY_FILE" -w '%{http_code}')
for param in ${PARAMS[@]+"${PARAMS[@]}"}; do
  CURL_ARGS+=(--data-urlencode "$param")
done

SHOWN=""
for param in ${PARAMS[@]+"${PARAMS[@]}"}; do
  SHOWN="${SHOWN:+${SHOWN} }${param}"
done
if [ -n "$SHOWN" ]; then
  echo "==> GET ${URL} (${SHOWN}) [token from ${TOKEN_NAME}]" >&2
else
  echo "==> GET ${URL} [token from ${TOKEN_NAME}]" >&2
fi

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

if [ -n "${OPS_OUT:-}" ]; then
  cp "$BODY_FILE" "$OPS_OUT"
  echo "==> wrote ${OPS_OUT}" >&2
  exit 0
fi

if [ "${OPS_RAW:-}" = "1" ]; then
  cat "$BODY_FILE"
  exit 0
fi

# Pretty-print with jq, else python3; a body that is not JSON (an HTML error page) prints as is.
if command -v jq >/dev/null 2>&1 && jq . "$BODY_FILE" >"$PRETTY_FILE" 2>/dev/null; then
  cat "$PRETTY_FILE"
elif command -v python3 >/dev/null 2>&1 && python3 -m json.tool "$BODY_FILE" >"$PRETTY_FILE" 2>/dev/null; then
  cat "$PRETTY_FILE"
else
  cat "$BODY_FILE"
fi
