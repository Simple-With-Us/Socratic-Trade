#!/usr/bin/env bash
# Behavioral contract for the sentry-cli version guard in the ship tooling.
#
# The ship tooling pins sentry-cli 3.4.0 (v4 renamed the command to `sentry`,
# and a v4 binary invoked as sentry-cli exits rc=1 at startup).  The version
# probe must run inside the branch condition:  as a standalone assignment
# under errexit + pipefail, a binary that exits rc=1 aborts the ship before
# the telemetry-failure branch can run, so a telemetry problem kills the
# Apple phase.  These tests execute the guard block itself, extracted from
# each guarded file, against a fake sentry-cli:
#
#   Case A:  sentry-cli exits rc=1            -> telemetry-failure branch; the ship continues
#   Case B:  sentry-cli reports 4.x with rc=0 -> telemetry-failure branch; the ship continues
#   Case C:  sentry-cli reports 3.4.0, rc=0   -> the guard passes; the upload phase is reached
#
# No real sentry-cli runs and no Apple upload happens here.

set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "pass: $*"; }

make_fake_cli() {
  # $1: fail | v4 | v3
  local dir="$WORK/fake-$1"
  mkdir -p "$dir"
  case "$1" in
    fail) printf '#!/bin/sh\nexit 1\n' >"$dir/sentry-cli" ;;
    v4) printf '#!/bin/sh\necho "sentry-cli 4.2.0"\n' >"$dir/sentry-cli" ;;
    v3) printf '#!/bin/sh\necho "sentry-cli 3.4.0"\n' >"$dir/sentry-cli" ;;
    *) fail "unknown fake sentry-cli mode $1" ;;
  esac
  chmod +x "$dir/sentry-cli"
  printf '%s' "$dir"
}

# --- Function-form guard (the ship scripts) --------------------------------
# Extract the guard block: the `local <var>` line through the closing `fi`.
extract_function_guard() {
  awk -v var="$2" '
    $0 == "  local " var { found = 1 }
    found { print }
    found && $0 == "  fi" { exit }
  ' "$1"
}

run_function_guard_cases() {
  # $1: ship script path (relative to repo root), $2: version variable name
  local file="$ROOT/$1" var="$2" block="$WORK/block-function.sh"
  [[ -f "$file" ]] || fail "$1 is missing"
  extract_function_guard "$file" "$var" >"$block"
  grep -q "if ! ${var}=" "$block" \
    || fail "$1: the version probe does not run inside the branch condition"
  local mode out rc
  for mode in fail v4 v3; do
    {
      echo 'set -euo pipefail'
      echo 'log() { printf "STUB_LOG %s\n" "$*"; }'
      echo 'sentry_report_failure() { printf "STUB_FAILURE %s\n" "$*"; }'
      echo 'guard_probe() {'
      cat "$block"
      echo '  echo GUARD_PASSED'
      echo '}'
      echo 'guard_probe'
      echo 'echo SHIP_CONTINUES'
    } >"$WORK/probe.sh"
    out="$(PATH="$(make_fake_cli "$mode"):$PATH" bash "$WORK/probe.sh" 2>&1)"
    rc=$?
    if [[ "$mode" == "v3" ]]; then
      [[ $rc -eq 0 ]] || fail "$1 case C (valid v3): the probe script exited rc=$rc: $out"
      grep -q 'GUARD_PASSED' <<<"$out" || fail "$1 case C (valid v3): the guard did not pass: $out"
      grep -q 'SHIP_CONTINUES' <<<"$out" || fail "$1 case C (valid v3): the ship did not continue: $out"
      grep -q 'STUB_FAILURE' <<<"$out" && fail "$1 case C (valid v3): a telemetry failure was reported: $out"
    else
      [[ $rc -eq 0 ]] || fail "$1 case $mode: the ship aborted with rc=$rc instead of taking the telemetry-failure branch: $out"
      grep -q '3\.x' <<<"$out" || fail "$1 case $mode: the telemetry-failure branch did not report the version problem: $out"
      grep -q 'SHIP_CONTINUES' <<<"$out" || fail "$1 case $mode: the ship did not continue past the guard: $out"
      grep -q 'GUARD_PASSED' <<<"$out" && fail "$1 case $mode: the guard passed on an unusable sentry-cli: $out"
    fi
    pass "$1 function guard, fake sentry-cli mode $mode"
  done
}

run_function_guard_cases "scripts/ios-fleet/ship-testflight.sh" sentry_cli_version

echo "all tests passed"
