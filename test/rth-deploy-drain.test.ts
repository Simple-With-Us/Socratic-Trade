// OPS-1150 — the RTH deploy drain's RANGE detection and its TRIGGER EVIDENCE.
//
// The drain runs after the US equity close to nudge Coolify when a merge landed during regular
// hours.  It asks the latch twice: once on the HEAD commit (before it knows the serving
// revision) and once on the PENDING RANGE (serving revision -> origin/main).  The latch resolves
// the changed files of ONE commit when CHANGED_FILES is unset, so a docs-only HEAD on top of a
// queued runtime change must NOT skip the drain: the pending range is what decides.
//
// The nudge is a REQUEST, not a deployment.  The drain reports a deploy only after production is
// seen serving a commit that contains the expected one, so a 202 that never became a build fails
// the job instead of reporting a green recovery.
//
// These cases run the drain with a stubbed latch, health probe, trigger and delivery list, so
// nothing leaves the machine: no webhook, no deploy, no network, and no live Coolify call.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/** The repository's Coolify webhook, as the stubbed hook lookup answers it. */
const COOLIFY_HOOK = JSON.stringify([
  { id: 7, config: { url: "https://host.jays.services/webhooks/source/github" } }
]);

/** A revision that is not a commit in the fixture repo. */
const MISSING_REVISION = "0123456789abcdef0123456789abcdef01234567";

/**
 * A delivery as the single-delivery endpoint answers it: the push body sits under
 * `request.payload`, beside `request.headers`, not at the top level of the body.  A string handed
 * in is delivered as a JSON string, which the drain's parser also accepts.
 */
function deliveryBody(payload: unknown): string {
  return JSON.stringify({
    event: "push",
    request: {
      headers: { "Content-Type": "application/json", "X-GitHub-Event": "push" },
      payload
    }
  });
}

function run(cmd: string, cwd: string, env: Record<string, string> = {}): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("bash", ["-c", cmd], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env }
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function must(cmd: string, cwd: string): string {
  const result = run(cmd, cwd);
  if (result.status !== 0) throw new Error(`${cmd} failed (${result.status}): ${result.stderr}`);
  return result.stdout.trim();
}

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body, "utf8");
  chmodSync(path, 0o755);
}

interface Fixture {
  /** The temp repo the drain runs in (its ROOT). */
  dir: string;
  /** The serving revision: the sha production is still running. */
  serving: string;
  /** A queued runtime change on top of the serving revision. */
  runtime: string;
  /** A docs-only head on top of the runtime change. */
  docsHead: string;
  /** A side revision carrying the SAME TREE as the docs head (so the range computes to empty). */
  sameTree: string;
  /** The stub bin directory (npx, curl, gh). */
  bin: string;
  /** Where the stubbed trigger records its calls. */
  triggerLog: string;
  /** Where the stubbed gh records its calls. */
  ghLog: string;
  /** Where the stubbed npx records the latch evaluator's calls. */
  npxLog: string;
  /** Where the stubbed curl records the stdin config of --config - calls. */
  stdinLog: string;
  /** Where the stubs count their calls. */
  countDir: string;
  /** The stubbed latch's exit code for the HEAD evaluation. */
  headRc: string;
  /** The stubbed latch's exit code for the pending-range evaluation. */
  pendingRc: string;
  /** The stubbed latch's exit codes for the per-delivery evaluations, comma separated. */
  deliveryRcs: string;
}

interface RunOptions {
  /** The health payload served from the second probe on: the serving sha moved. */
  healthAfter?: string;
  /** Extra environment for the drain. */
  env?: Record<string, string>;
}

/**
 * A repo with three commits: a serving base (runtime tree), a queued runtime change, and a
 * docs-only head.  The drain, the latch and the trigger are all stubs.
 */
function makeFixture(headRc: string, pendingRc: string, deliveryRcs = "0"): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "zc-rth-drain-"));
  const bin = join(dir, "stub-bin");
  const countDir = join(dir, "counts");
  const triggerLog = join(dir, "trigger.log");
  const ghLog = join(dir, "gh.log");
  const npxLog = join(dir, "npx.log");
  const stdinLog = join(dir, "stdin.log");
  mkdirSync(bin, { recursive: true });
  mkdirSync(countDir, { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });

  // The drain runs from its own repo, so copy the script in: its ROOT is the temp repo.
  copyFileSync(join(repoRoot, "scripts/rth-deploy-drain.sh"), join(dir, "scripts/rth-deploy-drain.sh"));

  // The latch stub: the drain evaluates the HEAD, then the PENDING RANGE, then one commit per
  // candidate delivery.  The calls come in that order, so the counter answers each of them.
  writeExecutable(
    join(bin, "npx"),
    [
      "#!/bin/sh",
      'printf "%s\\n" "$*" >> "${DRAIN_NPX_LOG:?}"',
      'COUNT_FILE="${DRAIN_LATCH_COUNT_FILE:?}"',
      'n="$(cat "$COUNT_FILE" 2>/dev/null || echo 0)"',
      'n=$((n + 1))',
      'printf "%s" "$n" > "$COUNT_FILE"',
      'if [ "$n" -eq 1 ]; then exit "${DRAIN_HEAD_RC:-0}"; fi',
      'if [ "$n" -eq 2 ]; then exit "${DRAIN_PENDING_RC:-0}"; fi',
      'idx=$((n - 3))',
      'rc="$(printf "%s" "${DRAIN_DELIVERY_RCS:-0}" | cut -d"," -f$((idx + 1)))"',
      '[ -n "$rc" ] || rc=0',
      'exit "$rc"',
      ""
    ].join("\n")
  );
  // The trigger stub: the health probe answers with the serving revision (and, once the nudge
  // is out, with whatever DRAIN_HEALTH_JSON_AFTER says); anything else is a nudge attempt and
  // is recorded.
  writeExecutable(
    join(bin, "curl"),
    [
      "#!/bin/sh",
      'COUNT_FILE="${DRAIN_HEALTH_COUNT_FILE:?}"',
      "for arg in \"$@\"; do",
      '  case "$arg" in',
      "    */api/health)",
      '      n="$(cat "$COUNT_FILE" 2>/dev/null || echo 0)"',
      '      n=$((n + 1))',
      '      printf "%s" "$n" > "$COUNT_FILE"',
      '      if [ "$n" -gt 1 ]; then',
      '        body="${DRAIN_HEALTH_JSON_AFTER:-${DRAIN_HEALTH_JSON:-}}"',
      '        code="${DRAIN_HEALTH_CODE_AFTER:-200}"',
      '        if [ "$n" -eq 2 ] && [ -n "${DRAIN_HEALTH_JSON_PROBE2:-}" ]; then',
      '          body="${DRAIN_HEALTH_JSON_PROBE2}"',
      '          code="${DRAIN_HEALTH_CODE_PROBE2:-200}"',
      '        fi',
      '      else',
      '        body="${DRAIN_HEALTH_JSON:-}"',
      '        code="${DRAIN_HEALTH_CODE:-200}"',
      '      fi',
      '      out=""',
      '      prev=""',
      '      for farg in "$@"; do',
      '        if [ "$prev" = "-o" ]; then out="$farg"; fi',
      '        prev="$farg"',
      '      done',
      '      if [ -n "$out" ]; then',
      '        printf "%s" "$body" > "$out"',
      '        printf "%s" "$code"',
      '      else',
      '        printf "%s" "$body"',
      '      fi',
      "      exit 0;;",
      "  esac",
      "done",
      'printf "%s\\n" "$*" >> "${DRAIN_TRIGGER_LOG:?}"',
      "# A --config - call carries its secret (a webhook url or an Authorization header) on",
      "# stdin, never on argv: the stdin config is recorded in its own log so a case can",
      "# assert the secret moved off the command line.",
      'case " $* " in',
      '  *" --config -"*|*" -K "*)',
      '    config="$(cat)"',
      '    printf "%s\\n" "$config" >> "${DRAIN_STDIN_LOG:?}"',
      "    ;;",
      "esac",
      'printf "%s" "${DRAIN_CURL_HTTP_CODE:-200}"',
      "exit 0",
      ""
    ].join("\n")
  );
  // gh is stubbed so that this test can never touch a real webhook.  It answers the calls the
  // drain makes (the hook, the delivery list, one delivery) from the fixture's JSON,
  // and it records a POST to the redelivery endpoint as the nudge attempt.  Any other call
  // fails, so a call the fixture does not model cannot reach GitHub.  A case can make the hook
  // lookup or the read of one delivery fail on request (DRAIN_HOOKS_RC, DRAIN_PAYLOAD_RC_<id>),
  // because the drain has to tell a failed call from an empty one.
  writeExecutable(
    join(bin, "gh"),
    [
      "#!/bin/sh",
      'printf "%s\\n" "$*" >> "${DRAIN_GH_LOG:?}"',
      'case "$*" in',
      // The redelivery endpoint: it is checked first, because its path also matches the
      // single-delivery pattern below.
      '  *"/attempts"*)',
      '    printf "%s\\n" "$*" >> "${DRAIN_TRIGGER_LOG:?}"',
      "    exit 0;;",
      // One delivery: the id is what follows /deliveries/ in the call, and the body the fixture
      // parked in DRAIN_PAYLOAD_<id> is answered.  DRAIN_PAYLOAD_RC_<id> makes the call fail with
      // that status instead, as gh does when the API refuses it.
      '  *"/deliveries/"*)',
      '    id=""',
      '    for arg in "$@"; do',
      '      case "$arg" in',
      '        *"/deliveries/"*) id="${arg##*/deliveries/}";;',
      "      esac",
      "    done",
      '    rc="$(printenv "DRAIN_PAYLOAD_RC_${id}" || true)"',
      '    if [ -n "$rc" ]; then exit "$rc"; fi',
      '    printenv "DRAIN_PAYLOAD_${id}" || true',
      "    exit 0;;",
      // The delivery list: the ? after deliveries keeps this off the single-delivery endpoint.
      '  *"/deliveries"?*)',
      '    printf "%s" "${DRAIN_DELIVERIES_JSON:-[]}"',
      "    exit 0;;",
      // The hook lookup.  DRAIN_HOOKS_RC makes it fail with that status, as gh does when the
      // token cannot read hooks.
      '  *"/hooks"*)',
      '    if [ -n "${DRAIN_HOOKS_RC:-}" ]; then exit "$DRAIN_HOOKS_RC"; fi',
      '    printf "%s" "${DRAIN_HOOKS_JSON:-[]}"',
      "    exit 0;;",
      "esac",
      "exit 1",
      ""
    ].join("\n")
  );

  // mktemp is delegated to the real tool, except when a case asks it to fail
  // (MKTEMP_FAIL=1), so the drain's guarded assignment can be exercised without a
  // broken environment.
  writeExecutable(
    join(bin, "mktemp"),
    [
      "#!/bin/sh",
      'if [ -n "${MKTEMP_FAIL:-}" ]; then',
      '  echo "mktemp: cannot create a file" >&2',
      "  exit 1",
      "fi",
      'if [ -x /usr/bin/mktemp ]; then exec /usr/bin/mktemp "$@"; fi',
      'if [ -x /bin/mktemp ]; then exec /bin/mktemp "$@"; fi',
      "exit 127",
      ""
    ].join("\n")
  );

  must("git init -q -b main . && git config user.email zc@example.com && git config user.name zc", dir);
  must("mkdir -p src/lib && printf 'base\\n' > src/lib/app.ts && git add -A && git commit -q -m 'serving base'", dir);
  const serving = must("git rev-parse HEAD", dir);
  must("printf 'runtime\\n' > src/lib/other.ts && git add -A && git commit -q -m 'queued runtime change'", dir);
  const runtime = must("git rev-parse HEAD", dir);
  must("printf 'docs\\n' > STATUS.md && git add -A && git commit -q -m 'docs only head'", dir);
  const docsHead = must("git rev-parse HEAD", dir);
  // A side revision with the SAME TREE as the docs head: it is not a descendant of the
  // head, so the range between them computes to an empty file list.
  must(
    "git checkout -q -b side \"$(git rev-parse HEAD~1)\" && git checkout -q \"$(git rev-parse main)\" -- STATUS.md && git add -A && git commit -q -m 'side revision with the same tree'",
    dir
  );
  const sameTree = must("git rev-parse HEAD", dir);
  must("git checkout -q main", dir);

  return {
    dir,
    serving,
    runtime,
    docsHead,
    sameTree,
    bin,
    triggerLog,
    ghLog,
    npxLog,
    stdinLog,
    countDir,
    headRc,
    pendingRc,
    deliveryRcs
  };
}

function runDrain(
  fixture: Fixture,
  liveSha: string,
  expectedSha: string,
  options: RunOptions = {}
): { status: number; stderr: string; triggers: string; ghLog: string; npxCalls: string; stdins: string } {
  const result = run(`bash scripts/rth-deploy-drain.sh ${expectedSha}`, fixture.dir, {
    PATH: `${fixture.bin}:${process.env.PATH ?? ""}`,
    DEPLOY_VERIFY_NO_FETCH: "1",
    DEPLOY_VERIFY_HOST: "https://stub.invalid",
    COOLIFY_DEPLOY_WEBHOOK_URL: "https://stub.invalid/hook",
    DRAIN_HEALTH_JSON: JSON.stringify({ checks: { release: { sha: liveSha } } }),
    DRAIN_HEALTH_JSON_AFTER: options.healthAfter ?? "",
    DRAIN_HEALTH_COUNT_FILE: join(fixture.countDir, "health.count"),
    DRAIN_LATCH_COUNT_FILE: join(fixture.countDir, "latch.count"),
    DRAIN_TRIGGER_LOG: fixture.triggerLog,
    DRAIN_GH_LOG: fixture.ghLog,
    DRAIN_NPX_LOG: fixture.npxLog,
    DRAIN_STDIN_LOG: fixture.stdinLog,
    DRAIN_HEAD_RC: fixture.headRc,
    DRAIN_PENDING_RC: fixture.pendingRc,
    DRAIN_DELIVERY_RCS: fixture.deliveryRcs,
    // The post-condition polls for the deploy; keep the window short so the suite stays quick.
    DRAIN_VERIFY_TIMEOUT_SECONDS: "1",
    DRAIN_VERIFY_INTERVAL_SECONDS: "1",
    ...(options.env ?? {})
  });
  let triggers = "";
  try {
    triggers = readFileSync(fixture.triggerLog, "utf8");
  } catch {
    triggers = "";
  }
  let ghLog = "";
  try {
    ghLog = readFileSync(fixture.ghLog, "utf8");
  } catch {
    ghLog = "";
  }
  let npxCalls = "";
  try {
    npxCalls = readFileSync(fixture.npxLog, "utf8");
  } catch {
    npxCalls = "";
  }
  let stdins = "";
  try {
    stdins = readFileSync(fixture.stdinLog, "utf8");
  } catch {
    stdins = "";
  }
  return { status: result.status, stderr: result.stderr, triggers, ghLog, npxCalls, stdins };
}

describe("rth-deploy-drain.sh range detection (OPS-1150)", () => {
  it("reaches the trigger when the head is docs-only but the pending range carries a runtime change", () => {
    // The head is docs-only (latch rc 3) on top of a queued runtime change: the drain must not
    // stop there, and it must decide on the pending range (serving revision -> head).
    const fixture = makeFixture("3", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead, {
      healthAfter: JSON.stringify({ checks: { release: { sha: fixture.docsHead } } })
    });
    expect(result.stderr).toContain("deciding on the pending range instead");
    expect(result.stderr).toContain("nudging Coolify");
    // The webhook URL is a secret (it can carry a token), so lever 2 must hand it to curl on
    // stdin, and it must not appear anywhere on the command line (`ps` prints argv).
    expect(result.stdins).toContain("stub.invalid/hook");
    expect(result.triggers).not.toContain("stub.invalid/hook");
    expect(result.status).toBe(0);
  });

  it("skips when the pending range is docs-only", () => {
    // The serving revision is the runtime commit, so the only pending change is the docs head.
    const fixture = makeFixture("3", "3");
    const result = runDrain(fixture, fixture.runtime, fixture.docsHead);
    expect(result.stderr).toContain("docs-only");
    expect(result.triggers).toBe("");
    expect(result.status).toBe(0);
  });

  it("stays latched during regular US equity hours", () => {
    const fixture = makeFixture("2", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead);
    expect(result.stderr).toContain("still regular US equity hours");
    expect(result.triggers).toBe("");
    expect(result.status).toBe(0);
  });

  it("holds a mixed range during regular US equity hours without reaching the trigger", () => {
    // The latch checks image-noop BEFORE market hours, so a docs-only head over a queued runtime
    // change during regular hours is: head rc 3 (the head commit is docs-only) and pending rc 2
    // (the pending range is a runtime change and it is still regular hours).  The pending rc 2 is a
    // HOLD, not a go — the build would be refused anyway, and the drain must not trigger it.
    const fixture = makeFixture("3", "2");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead);
    expect(result.stderr).toContain("still regular US equity hours");
    expect(result.triggers).toBe("");
    expect(result.status).toBe(0);
  });

  it("fails closed when the serving revision cannot be resolved, without reaching the trigger", () => {
    // The serving revision is not in the repo and cannot be fetched, so `git diff` cannot compute
    // the range.  Swallowing that failure made the range look EMPTY, which skipped the
    // pending-latch evaluation entirely and reached the trigger with nothing checked.
    const fixture = makeFixture("0", "0");
    const result = runDrain(fixture, "0123456789abcdef0123456789abcdef01234567", fixture.docsHead);
    expect(result.stderr).toContain("cannot compute the pending range");
    expect(result.triggers).toBe("");
    expect(result.status).toBe(1);
  });

  it("skips when the pending range computes to empty", () => {
    // Two revisions with the same tree: there is nothing to rebuild, so the drain must not
    // trigger a deploy.
    const fixture = makeFixture("0", "0");
    const result = runDrain(fixture, fixture.sameTree, fixture.docsHead);
    expect(result.stderr).toContain("the pending range is empty");
    expect(result.triggers).toBe("");
    expect(result.status).toBe(0);
  });

  it("fails when the pending-range latch evaluation breaks", () => {
    const fixture = makeFixture("3", "1");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead);
    expect(result.stderr).toContain("latch evaluator exited 1");
    expect(result.triggers).toBe("");
    expect(result.status).toBe(1);
  });
});

describe("rth-deploy-drain.sh trigger evidence (OPS-1150)", () => {
  it("fails the job when the nudge is accepted but no deployment lands", () => {
    // A 202 says the request was accepted.  The production serving sha never moves, so the
    // drain must not report a recovery: it fails, so Sentry pages.
    const fixture = makeFixture("3", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead);
    expect(result.stdins).toContain("stub.invalid/hook");
    expect(result.triggers).not.toContain("stub.invalid/hook");
    expect(result.stderr).toContain("the deploy did not land");
    expect(result.stderr).not.toContain("the deploy landed");
    expect(result.status).toBe(1);
  });

  it("reports the deploy once production serves the expected commit", () => {
    const fixture = makeFixture("3", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead, {
      healthAfter: JSON.stringify({ checks: { release: { sha: fixture.docsHead } } })
    });
    expect(result.stderr).toContain("the deploy landed");
    expect(result.status).toBe(0);
  });

  it("replays the delivery that carries the pending runtime change, not the newest push", () => {
    // The newest push delivery is a docs-only commit (Coolify's watch_paths ignore it, and the
    // image latch refuses a build for it).  The drain must look further back and replay the
    // delivery whose payload carries the runtime change, through the documented endpoint.
    const fixture = makeFixture("0", "0", "3,0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead, {
      healthAfter: JSON.stringify({ checks: { release: { sha: fixture.docsHead } } }),
      env: {
        DRAIN_HOOKS_JSON: JSON.stringify([{ id: 7, config: { url: "https://host.jays.services/webhooks/source/github" } }]),
        DRAIN_DELIVERIES_JSON: JSON.stringify([
          { id: 1001, event: "push", redelivery: false },
          { id: 1002, event: "push", redelivery: false }
        ]),
        DRAIN_PAYLOAD_1001: deliveryBody({ ref: "refs/heads/main", after: fixture.docsHead, before: fixture.runtime }),
        DRAIN_PAYLOAD_1002: deliveryBody({ ref: "refs/heads/main", after: fixture.runtime, before: fixture.serving })
      }
    });
    expect(result.ghLog).toContain("deliveries/1001");
    expect(result.stderr).toContain("delivery 1001 carries only docs/image-noop changes");
    expect(result.triggers).toContain("/deliveries/1002/attempts");
    expect(result.triggers).not.toContain("/deliveries/1001/attempts");
    expect(result.status).toBe(0);
  });

  it("fails closed when a candidate delivery's range cannot be computed, without nudging", () => {
    // The delivery is a push to main inside the pending range, but its `before` revision is not a
    // commit in this repo, so `git diff` cannot say what the delivery carries.  Skipped in
    // silence it read as "no delivery carries the runtime change", and lever 2, which IS
    // configured in this fixture, nudged instead.  The drain must fail before any lever does.
    const fixture = makeFixture("3", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead, {
      env: {
        DRAIN_HOOKS_JSON: COOLIFY_HOOK,
        DRAIN_DELIVERIES_JSON: JSON.stringify([{ id: 1002, event: "push", redelivery: false }]),
        DRAIN_PAYLOAD_1002: deliveryBody({
          ref: "refs/heads/main",
          after: fixture.runtime,
          before: MISSING_REVISION
        })
      }
    });
    expect(result.stderr).toContain(
      `cannot classify delivery 1002: its before revision ${MISSING_REVISION} is not a commit`
    );
    expect(result.stderr).toContain(
      `cannot compute the pending range for delivery 1002 (${MISSING_REVISION}..${fixture.runtime})`
    );
    expect(result.triggers).toBe("");
    expect(result.status).toBe(1);
  });

  it("names every skipped lever when the hook lookup fails", () => {
    // gh cannot list the repository's webhooks, so it exits nonzero.  The drain discards gh's
    // stderr, and that used to read exactly like a lookup that listed nothing.  No other lever is
    // configured here: the job must fail, and the log must say why each lever was not used.
    const fixture = makeFixture("3", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead, {
      env: { DRAIN_HOOKS_RC: "3", COOLIFY_DEPLOY_WEBHOOK_URL: "", COOLIFY_DEPLOY: "" }
    });
    expect(result.stderr).toContain("hook redelivery unavailable: could not list repository webhooks (rc 3;");
    expect(result.stderr).toContain("coolify webhook url is not configured");
    expect(result.stderr).toContain("coolify deploy token is not configured");
    expect(result.stderr).toContain("could not nudge Coolify");
    expect(result.triggers).toBe("");
    expect(result.status).toBe(1);
  });

  it("still replays the runtime delivery when newer deliveries cannot be read or classified", () => {
    // Newest first: a delivery whose body gh cannot deliver, one whose body is not JSON, and one
    // inside the pending range whose `before` revision is missing.  None of the three can
    // be placed or classified, and none is replayed.  An older delivery does carry the runtime
    // change, and the redelivery builds current main whatever those three held, so each one is
    // logged and none stops the drain.
    const fixture = makeFixture("3", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead, {
      healthAfter: JSON.stringify({ checks: { release: { sha: fixture.docsHead } } }),
      env: {
        DRAIN_HOOKS_JSON: COOLIFY_HOOK,
        DRAIN_DELIVERIES_JSON: JSON.stringify([
          { id: 1004, event: "push", redelivery: false },
          { id: 1003, event: "push", redelivery: false },
          { id: 1002, event: "push", redelivery: false },
          { id: 1001, event: "push", redelivery: false }
        ]),
        DRAIN_PAYLOAD_RC_1004: "2",
        DRAIN_PAYLOAD_1003: "not json",
        DRAIN_PAYLOAD_1002: deliveryBody({
          ref: "refs/heads/main",
          after: fixture.runtime,
          before: MISSING_REVISION
        }),
        DRAIN_PAYLOAD_1001: deliveryBody({
          ref: "refs/heads/main",
          after: fixture.runtime,
          before: fixture.serving
        })
      }
    });
    expect(result.stderr).toContain("could not read the push payload of delivery 1004 (rc 2)");
    expect(result.stderr).toContain("could not read the push payload of delivery 1003;");
    expect(result.stderr).toContain(`cannot classify delivery 1002: its before revision ${MISSING_REVISION}`);
    expect(result.stderr).not.toContain("cannot compute the pending range for delivery");
    expect(result.stderr).toContain("redelivered GitHub push delivery 1001");
    expect(result.triggers).toContain("/deliveries/1001/attempts");
    expect(result.triggers).not.toContain("/deliveries/1002/attempts");
    expect(result.status).toBe(0);
  });

  it("says when its delivery list is incomplete, and still goes on to the deploy webhook", () => {
    // One delivery's payload cannot be read (gh exits nonzero) and the other is docs-only.  Lever 1
    // finds nothing to replay, and its summary must say that the list it searched is incomplete,
    // instead of reading as a complete "the change is not there".  Nothing else changes: lever 2
    // is nudged exactly as before and the deploy is proved the same way.
    const fixture = makeFixture("3", "0", "3");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead, {
      healthAfter: JSON.stringify({ checks: { release: { sha: fixture.docsHead } } }),
      env: {
        DRAIN_HOOKS_JSON: COOLIFY_HOOK,
        DRAIN_DELIVERIES_JSON: JSON.stringify([
          { id: 1003, event: "push", redelivery: false },
          { id: 1002, event: "push", redelivery: false }
        ]),
        DRAIN_PAYLOAD_RC_1003: "2",
        DRAIN_PAYLOAD_1002: deliveryBody({
          ref: "refs/heads/main",
          after: fixture.docsHead,
          before: fixture.runtime
        })
      }
    });
    expect(result.stderr).toContain(
      `no push delivery on hook 7 carries the pending runtime change (after ${fixture.docsHead}; ` +
        "1 delivery's payload could not be read, so this list is incomplete)"
    );
    expect(result.stderr).toContain("could not read the push payload of delivery 1003 (rc 2)");
    expect(result.stderr).toContain("posted COOLIFY_DEPLOY_WEBHOOK_URL");
    expect(result.stdins).toContain("stub.invalid/hook");
    expect(result.triggers).not.toContain("stub.invalid/hook");
    expect(result.triggers).not.toContain("/attempts");
    expect(result.stderr).toContain("the deploy landed");
    expect(result.status).toBe(0);
  });

  it("still reads a delivery whose body carries the push body as a top-level payload", () => {
    // The single-delivery endpoint answers with the push body under request.payload, which the
    // other cases use.  The top-level shape this file's fixtures had modeled before is still
    // accepted, so a body of that shape is classified and replayed, not left out as unreadable.
    const fixture = makeFixture("3", "0", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead, {
      healthAfter: JSON.stringify({ checks: { release: { sha: fixture.docsHead } } }),
      env: {
        DRAIN_HOOKS_JSON: COOLIFY_HOOK,
        DRAIN_DELIVERIES_JSON: JSON.stringify([{ id: 1002, event: "push", redelivery: false }]),
        DRAIN_PAYLOAD_1002: JSON.stringify({
          payload: { ref: "refs/heads/main", after: fixture.runtime, before: fixture.serving }
        })
      }
    });
    expect(result.stderr).not.toContain("could not read the push payload");
    expect(result.stderr).toContain("redelivered GitHub push delivery 1002");
    expect(result.triggers).toContain("/deliveries/1002/attempts");
    expect(result.triggers).not.toContain("stub.invalid/hook");
    expect(result.stdins).not.toContain("stub.invalid/hook");
    expect(result.status).toBe(0);
  });

  it("reads a delivery whose push body is delivered as a JSON string", () => {
    // The same body with the push body as a JSON string instead of an object: it is parsed, then
    // classified and replayed like the object.
    const fixture = makeFixture("3", "0", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead, {
      healthAfter: JSON.stringify({ checks: { release: { sha: fixture.docsHead } } }),
      env: {
        DRAIN_HOOKS_JSON: COOLIFY_HOOK,
        DRAIN_DELIVERIES_JSON: JSON.stringify([{ id: 1002, event: "push", redelivery: false }]),
        DRAIN_PAYLOAD_1002: deliveryBody(
          JSON.stringify({ ref: "refs/heads/main", after: fixture.runtime, before: fixture.serving })
        )
      }
    });
    expect(result.stderr).not.toContain("could not read the push payload");
    expect(result.stderr).toContain("redelivered GitHub push delivery 1002");
    expect(result.triggers).toContain("/deliveries/1002/attempts");
    expect(result.triggers).not.toContain("stub.invalid/hook");
    expect(result.stdins).not.toContain("stub.invalid/hook");
    expect(result.status).toBe(0);
  });
});

describe("rth-deploy-drain.sh health answers (OPS-1150)", () => {
  it("keeps polling through a structurally invalid probe answer", () => {
    // Jet's finding on #5553: {"checks":null} crashed the parser outside its try, and under
    // set -e the probe assignment killed the drain before the next probe could run.  The
    // parser now prints nothing for a wrong-shaped body, and the loop keeps polling until a
    // probe identifies the expected revision.
    const fixture = makeFixture("3", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead, {
      env: {
        DRAIN_HEALTH_JSON_PROBE2: '{"checks":null}',
        DRAIN_HEALTH_JSON_AFTER: JSON.stringify({ checks: { release: { sha: fixture.docsHead } } }),
        DRAIN_VERIFY_TIMEOUT_SECONDS: "3",
        DRAIN_VERIFY_INTERVAL_SECONDS: "1"
      }
    });
    expect(result.stderr).not.toContain("Traceback");
    expect(result.stderr).toContain("the deploy landed");
    expect(result.status).toBe(0);
    // The control: three probes were served (upfront, the malformed one, the expected one),
    // so the case cannot pass with the malformed fixture ignored.
    expect(readFileSync(join(fixture.countDir, "health.count"), "utf8").trim()).toBe("3");
  });

  it("holds when the upfront answer is degraded but still identifies the revision", () => {
    // Jet's finding on #5553: the upfront curl used -f, so a 503 body carrying
    // checks.release.sha was discarded and read as "did not answer".  The body is now kept
    // the way the proof loop keeps its probes, the baseline revision it names is preserved,
    // and a degraded answer is an explicit hold instead of a misleading one.
    const fixture = makeFixture("3", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead, {
      env: { DRAIN_HEALTH_CODE: "503" }
    });
    expect(result.stderr).toContain("hold: production answers http 503 while identifying");
    expect(result.stderr).toContain(fixture.serving);
    expect(result.triggers).toBe("");
    expect(result.status).toBe(1);
  });

  it("fails closed when a degraded answer names no sha", () => {
    // Unknown SHAs stay fail-closed: a degraded body without a usable release identity is
    // an error, not a hold, and nothing reaches the trigger.
    const fixture = makeFixture("3", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead, {
      env: { DRAIN_HEALTH_CODE: "503", DRAIN_HEALTH_JSON: '{"oops":1}' }
    });
    expect(result.stderr).toContain("live release sha is missing (http 503)");
    expect(result.triggers).toBe("");
    expect(result.status).toBe(1);
  });

  it("fails closed when the upfront answer is structurally invalid", () => {
    // The parser prints nothing for a wrong-shaped body; without a baseline revision the
    // drain cannot compute the range, so it fails closed instead of nudging blind.
    const fixture = makeFixture("3", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead, {
      env: { DRAIN_HEALTH_JSON: '{"checks":null}' }
    });
    expect(result.stderr).toContain("live release sha is missing");
    expect(result.triggers).toBe("");
    expect(result.status).toBe(1);
  });

  it("fails closed when the upfront answer names a non-string sha", () => {
    // A sha that is not a string (an array, a number) is not an identity: the parser
    // narrows it away, and the drain fails closed instead of carrying junk forward.
    const fixture = makeFixture("3", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead, {
      env: { DRAIN_HEALTH_JSON: '{"checks":{"release":{"sha":[]}}}' }
    });
    expect(result.stderr).toContain("live release sha is missing");
    expect(result.triggers).toBe("");
    expect(result.status).toBe(1);
  });

  it("names the http code when health does not answer", () => {
    // curl answers 000 when the host itself is unreachable; the message says so instead of
    // a bare "did not answer".
    const fixture = makeFixture("3", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead, {
      env: { DRAIN_HEALTH_CODE: "000", DRAIN_HEALTH_JSON: "" }
    });
    expect(result.stderr).toContain("did not answer (http 000)");
    expect(result.status).toBe(1);
  });

  it("fails closed when the upfront answer names a value that is not a git object id", () => {
    // Kody's finding on the health-body pass: whatever the parser survives reaches git as
    // an ARGUMENT (cat-file, fetch, diff, merge-base), and git parses a value that begins
    // with "-" as an option there rather than a revision -- so the parser narrows the
    // identity to a 7-64 hex string, and anything else is a missing identity.  Both
    // failures land in the same fail-closed error, before the value can reach git.
    const fixture = makeFixture("3", "0");
    const injection = runDrain(fixture, "--upload-pack=touch /tmp/pwn", fixture.docsHead);
    expect(injection.stderr).toContain("live release sha is missing");
    expect(injection.triggers).toBe("");
    expect(injection.status).toBe(1);
    const nonHex = runDrain(fixture, "not-a-sha", fixture.docsHead);
    expect(nonHex.stderr).toContain("live release sha is missing");
    expect(nonHex.triggers).toBe("");
    expect(nonHex.status).toBe(1);
  });

  it("logs and fails closed when it cannot create its health temp file", () => {
    // Kody's finding on the health-body pass: the mktemp assignment was the one failure
    // path that aborted under set -e without a drain log line, and the log of a failed
    // scheduled run is what a human diagnoses from.  The assignment is guarded now.
    const fixture = makeFixture("3", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead, {
      env: { MKTEMP_FAIL: "1" }
    });
    expect(result.stderr).toContain("cannot create a temporary file for the health answer");
    expect(result.triggers).toBe("");
    expect(result.status).toBe(1);
  });
});
describe("rth-deploy-drain.sh secret transport (lever 2/3 curl)", () => {
  it("passes the deploy token to curl on stdin, never on argv", () => {
    // `ps` prints a command line to every user on the box, so the deploy token's
    // Authorization header reaches curl through `--config -` on stdin (the URL carries only
    // the non-secret app uuid and rides the same config).  The recorded argv must hold only
    // flags: neither the token nor the deploy endpoint may appear in it.
    const fixture = makeFixture("3", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead, {
      env: {
        DRAIN_HOOKS_RC: "3",
        COOLIFY_DEPLOY_WEBHOOK_URL: "",
        COOLIFY_DEPLOY: "testtoken123",
        COOLIFY_ST_APP_UUID: "stub-app-uuid"
      }
    });
    expect(result.stderr).toContain("hook redelivery unavailable: could not list repository webhooks");
    expect(result.stderr).toContain("coolify webhook url is not configured");
    expect(result.stderr).toContain("posted Coolify deploy API for stub-app-uuid (http 200)");
    expect(result.stdins).toContain('header = "Authorization: Bearer testtoken123"');
    expect(result.stdins).toContain("api/v1/deploy?uuid=stub-app-uuid");
    expect(result.triggers).not.toContain("testtoken123");
    expect(result.triggers).not.toContain("api/v1/deploy");
    expect(result.stderr).toContain("the deploy did not land");
    expect(result.status).toBe(1);
  });
});

describe("rth-deploy-drain.sh latch evaluator pin (IC-07)", () => {
  it("runs every latch evaluation through the lockfile's pinned tsx", () => {
    // An unpinned `npx --yes tsx` installs and executes whatever tsx release is newest in the
    // registry at run time, under the drain job's credentials (IC-07, 2026-12-04 audit).  The
    // drain evaluates the latch on the head and on the pending range (plus once per candidate
    // delivery), so every recorded npx call must carry the pinned version, the script's pin
    // variable must equal the lockfile's version, and no unpinned call may remain in the file.
    const lock = JSON.parse(readFileSync(join(repoRoot, "package-lock.json"), "utf8")) as {
      packages?: Record<string, { version?: string }>;
    };
    const version = lock.packages?.["node_modules/tsx"]?.version;
    if (version === undefined) {
      throw new Error("package-lock.json has no node_modules/tsx entry");
    }
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);

    const source = readFileSync(join(repoRoot, "scripts/rth-deploy-drain.sh"), "utf8");
    expect(source).not.toMatch(/npx --yes tsx(?!@)/);
    expect(source).toContain(`TSX_VERSION="${version}"`);

    const fixture = makeFixture("3", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead, {
      healthAfter: JSON.stringify({ checks: { release: { sha: fixture.docsHead } } })
    });
    expect(result.status).toBe(0);
    const calls = result.npxCalls.trim() ? result.npxCalls.trim().split("\n") : [];
    expect(calls.length).toBeGreaterThanOrEqual(2);
    const pinPattern = new RegExp(`--yes tsx@${version.replace(/\./g, "\\.")}\\b`);
    for (const call of calls) {
      expect(call, `npx call: ${call}`).toMatch(pinPattern);
    }
  });
});
