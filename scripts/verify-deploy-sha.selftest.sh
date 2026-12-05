#!/usr/bin/env bash
# verify-deploy-sha.selftest.sh - hermetic exit-code matrix for scripts/verify-deploy-sha.sh.
#
# The deploy gate is a shell script, so the vitest suite cannot cover it, and "we will find out
# after the next merge" is not verification. This builds a throwaway git repo with a known history
# and serves a stub /api/health from localhost, then asserts the exact exit code for every state
# the gate is supposed to distinguish. No network, no production, no secrets - safe in CI.
#
# It exists because the first draft of the gate had a silent parsing bug this matrix caught: the
# obvious `jq '[...] | @tsv'` + `IFS=$'\t' read` idiom collapses empty fields (tab is IFS
# whitespace), so a MISSING release sha shifted the next field into place and the gate believed
# production had published a release id it never published. That is the exact failure mode - a
# check that reports success on absent data - this whole effort is about eliminating, so the case
# is pinned here permanently.
#
# The matrix also pins the watched-path rule (ST-4729).  Coolify `watch_paths` is an
# allow list, so a commit that touched only `ios`, `test`, `.github` or `docs` never
# deploys; the gate must compare production with the newest watched commit below it,
# not with the tip itself, and a real gap must still answer 3.
#
# Usage: bash scripts/verify-deploy-sha.selftest.sh
# Keep this file pure ASCII (AGENTS.md: operator shell scripts, Apple bash 3.2).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
UNDER_TEST="${SCRIPT_DIR}/verify-deploy-sha.sh"
[ -f "$UNDER_TEST" ] || { echo "error: ${UNDER_TEST} not found." >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "error: python3 is required for the stub server." >&2; exit 1; }
command -v jq >/dev/null 2>&1 || { echo "error: jq is required." >&2; exit 1; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/verify-deploy-sha-selftest.XXXXXX")"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

cat > "${WORK}/stub.py" <<'PY'
import os, sys
from http.server import BaseHTTPRequestHandler, HTTPServer

BODY = os.environ.get("STUB_BODY", "{}").encode()
STATUS = int(os.environ.get("STUB_STATUS", "200"))


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(STATUS)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(BODY)))
        self.end_headers()
        self.wfile.write(BODY)

    def log_message(self, *args):
        pass


server = HTTPServer(("127.0.0.1", 0), Handler)
with open(sys.argv[1], "w") as fh:
    fh.write(str(server.server_port))
server.serve_forever()
PY

# A throwaway history so the matrix never depends on real commits (which the fleet rewrites and
# the janitor prunes): C1 -> C2 -> C3 on the trunk, plus D branching off C1 so there is a pair of
# commits where neither contains the other.
REPO="${WORK}/repo"
mkdir -p "$REPO"
git init -q "$REPO"
gitc() { git -C "$REPO" -c user.email=selftest@example.invalid -c user.name=selftest "$@"; }
# $1 message, $2 path (optional).  The default path is outside Coolify's watch_paths,
# so the original thirteen cases keep a history with no watched commit at all.
mkcommit() {
  local msg="$1" path="${2:-file.txt}"
  mkdir -p "${REPO}/$(dirname "$path")"
  echo "$msg" > "${REPO}/${path}"
  gitc add "$path"
  gitc commit -q -m "$msg"
  gitc rev-parse HEAD
}

C1="$(mkcommit c1)"
C2="$(mkcommit c2)"
C3="$(mkcommit c3)"
: "${C2:?need middle commit for sidebranch history}"
gitc checkout -q -b sidebranch "$C1"
D="$(mkcommit d)"
gitc checkout -q "$C3"

# ST-4729 fixtures.  W is the newest commit that touches a watched path
# (src/app.ts).  N sits on top of it and touches only `ios`, like the ios-only
# merge a90524624: Coolify owes no deployment for N, so N is never live.
W="$(mkcommit w src/app.ts)"
N="$(mkcommit n ios/SocraticTrade/App.swift)"
mkdir -p "${REPO}/sub"

PASSES=0
FAILURES=0

# The directory the script under test runs from, relative to the fixture repo.
# Empty means the repo root.  Git resolves a pathspec against the working
# directory, so a run from a subdirectory proves the gate anchors to the root.
RUN_CWD=""
# A directory prepended to PATH for one run (a git shim).  Empty means none.
EXTRA_PATH=""
# A substring the run must print.  Empty means no check.  Several guards exit 1,
# so the exit code alone cannot show which one fired.
EXPECT_OUTPUT=""

# $1 name, $2 expected exit, $3 expected-ref argument, $4 stub http status, $5 stub body
run_case() {
  local name="$1" want="$2" expect_ref="$3" status="$4" body="$5"
  local portfile="${WORK}/port"
  rm -f "$portfile"
  STUB_BODY="$body" STUB_STATUS="$status" python3 "${WORK}/stub.py" "$portfile" >/dev/null 2>&1 &
  local pid=$!

  local waited=0
  while [ ! -s "$portfile" ]; do
    waited=$((waited + 1))
    [ "$waited" -gt 100 ] && { echo "FAIL  ${name} (stub server never bound a port)"; FAILURES=$((FAILURES + 1)); kill "$pid" 2>/dev/null; return; }
    sleep 0.1
  done
  local port
  port="$(cat "$portfile")"

  local out code
  local cwd="$REPO"
  [ -n "$RUN_CWD" ] && cwd="${REPO}/${RUN_CWD}"
  local path="${PATH}"
  [ -n "$EXTRA_PATH" ] && path="${EXTRA_PATH}:${PATH}"
  out="$(cd "$cwd" && PATH="$path" DEPLOY_VERIFY_HOST="http://127.0.0.1:${port}" \
    DEPLOY_VERIFY_TIMEOUT_SECONDS=0 DEPLOY_VERIFY_NO_FETCH=1 bash "$UNDER_TEST" "$expect_ref" 2>&1)"
  code=$?
  kill "$pid" 2>/dev/null
  wait "$pid" 2>/dev/null

  if [ "$code" != "$want" ]; then
    echo "FAIL  ${name} (exit ${code}, wanted ${want})"
    printf '%s\n' "$out" | sed 's/^/      /'
    FAILURES=$((FAILURES + 1))
    return
  fi
  # A case pattern, not `printf | grep -q`: grep quits at the first match, and
  # under pipefail a writer that then takes SIGPIPE would fail the case.
  if [ -n "$EXPECT_OUTPUT" ]; then
    case "$out" in
      *"$EXPECT_OUTPUT"*) ;;
      *)
        echo "FAIL  ${name} (exit ${code}, output missing '${EXPECT_OUTPUT}')"
        printf '%s\n' "$out" | sed 's/^/      /'
        FAILURES=$((FAILURES + 1))
        return
        ;;
    esac
  fi
  echo "PASS  ${name} (exit ${code})"
  PASSES=$((PASSES + 1))
}

payload() {
  # $1 release-sha JSON literal (already quoted, or the bare word null), $2 processUptimeSeconds
  printf '{"ok":true,"checks":{"db":"ok","schedulerAgeSeconds":25,"release":{"sha":%s,"processUptimeSeconds":%s}}}' "$1" "$2"
}

run_case "live == expected"                0 "$C3" 200 "$(payload "\"${C3}\"" 9000)"
run_case "live AHEAD of expected"          0 "$C1" 200 "$(payload "\"${C3}\"" 9000)"
run_case "live ahead, SHORT sha published" 0 "$C1" 200 "$(payload "\"$(printf '%.7s' "$C3")\"" 9000)"
run_case "live BEHIND expected"            3 "$C3" 200 "$(payload "\"${C1}\"" 9000)"
run_case "divergent commit"                4 "$D"  200 "$(payload "\"${C3}\"" 10)"
run_case "release sha null"                2 "$C3" 200 "$(payload null 9000)"
# The discriminating case for the field-shift bug described in the header. A container that has
# been up more than ~11.6 days reports a 7-digit processUptimeSeconds, and 7 decimal digits are
# also valid hex - so a collapsing parser slides the uptime into the sha slot and the gate reports
# "production is running 1200000, which is not a commit in this repo" (exit 5) instead of the true
# and actionable "the app publishes no release sha" (exit 2). Same failure either way, but one of
# them sends the operator hunting a phantom commit.
run_case "sha null, uptime looks like hex" 2 "$C3" 200 "$(payload null 1200000)"
run_case "release section absent"          2 "$C3" 200 '{"ok":true,"checks":{"db":"ok"}}'
run_case "release id is not a sha"         2 "$C3" 200 "$(payload '"not-a-commit"' 9000)"
run_case "commit unknown to this repo"     5 "$C3" 200 "$(payload '"0123456789abcdef0123456789abcdef01234567"' 10)"
run_case "degraded 503 body still parsed"  0 "$C3" 503 "$(payload "\"${C3}\"" 50)"
run_case "non-JSON edge error page"        1 "$C3" 200 '<html>502 Bad Gateway</html>'
run_case "expected ref unresolvable"       1 "no-such-ref" 200 "$(payload "\"${C3}\"" 9000)"

# ST-4729.  A tip that touches no watched path never deploys, so production is
# current once the newest watched commit below it is live.  The gate used to
# narrow with an exclusion list (only `docs`), took N itself as image-affecting,
# polled the whole window for it and exited 3 with "no deploy ever started".
run_case "non-watched tip above a LIVE watched commit" 0 "$N" 200 "$(payload "\"${W}\"" 9000)"
# The narrowing must not go too far: W is unlive, so the gap is real and the
# verdict stays behind.
run_case "non-watched tip above an UNLIVE watched commit" 3 "$N" 200 "$(payload "\"${C3}\"" 9000)"
# The first case again, from a subdirectory.  Without anchoring to the repository
# root the pathspec matches nothing, the tip stays expected, and the gate answers 3.
RUN_CWD="sub"
run_case "non-watched tip above a LIVE watched commit, run from a subdirectory" 0 "$N" 200 "$(payload "\"${W}\"" 9000)"
RUN_CWD=""

# A git failure while narrowing is an operational error, not a quieter gate,
# and it exits 6 - not the generic 1 - so the watchdog cannot read it as
# reachable-site-down and swallow it into the unreachable-OK path.  The rule
# this replaced swallowed the exit status (2>/dev/null || true), so a git that
# could not read the history left the tip as the expected commit and the gate
# answered 3 for a gap that did not exist.  The shim fails only for `git log`;
# the other git calls run for real.
REAL_GIT="$(command -v git)"
mkdir -p "${WORK}/shim-log"
cat > "${WORK}/shim-log/git" <<SH
#!/usr/bin/env bash
for arg in "\$@"; do
  if [ "\$arg" = "log" ]; then
    echo "fatal: simulated git log failure" >&2
    exit 128
  fi
done
exec "${REAL_GIT}" "\$@"
SH
chmod +x "${WORK}/shim-log/git"
EXTRA_PATH="${WORK}/shim-log"
EXPECT_OUTPUT="git log failed while finding the newest commit"
run_case "a git failure while narrowing exits the dedicated code" 6 "$N" 200 "$(payload "\"${W}\"" 9000)"
EXPECT_OUTPUT=""
EXTRA_PATH=""

echo "---- ${PASSES} passed, ${FAILURES} failed ----"
[ "$FAILURES" = "0" ]
