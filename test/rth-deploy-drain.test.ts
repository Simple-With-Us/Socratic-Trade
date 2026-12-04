// OPS-1150 — the RTH deploy drain's RANGE detection.
//
// The drain runs after the US equity close to nudge Coolify when a merge landed during regular
// hours.  It asks the latch twice: once on the HEAD commit (before it knows the serving
// revision) and once on the PENDING RANGE (serving revision -> origin/main).  The latch resolves
// the changed files of ONE commit when CHANGED_FILES is unset, so a docs-only HEAD on top of a
// queued runtime change must NOT skip the drain: the pending range is what decides.
//
// These cases run the drain with a stubbed latch and a stubbed trigger, so nothing leaves the
// machine: no webhook, no deploy, no network, and no live Coolify call.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function run(cmd: string, cwd: string, env: Record<string, string> = {}): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("bash", ["-lc", cmd], {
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
  /** The stubbed latch's exit code for the HEAD evaluation. */
  headRc: string;
  /** The stubbed latch's exit code for the pending-range evaluation. */
  pendingRc: string;
}

/**
 * A repo with three commits: a serving base (runtime tree), a queued runtime change, and a
 * docs-only head.  The drain, the latch and the trigger are all stubs.
 */
function makeFixture(headRc: string, pendingRc: string): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "zc-rth-drain-"));
  const bin = join(dir, "stub-bin");
  const triggerLog = join(dir, "trigger.log");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });

  // The drain runs from its own repo, so copy the script in: its ROOT is the temp repo.
  copyFileSync(join(repoRoot, "scripts/rth-deploy-drain.sh"), join(dir, "scripts/rth-deploy-drain.sh"));

  // The latch stub: the drain calls it with no CHANGED_FILES for the HEAD evaluation and with
  // CHANGED_FILES for the pending-range evaluation.
  writeExecutable(
    join(bin, "npx"),
    ['#!/bin/sh', 'if [ -n "${CHANGED_FILES:-}" ]; then exit "${DRAIN_PENDING_RC:-0}"; fi', 'exit "${DRAIN_HEAD_RC:-0}"', ""].join("\n")
  );
  // The trigger stub: the health probe answers with the serving revision, anything else is a
  // nudge attempt and is recorded.
  writeExecutable(
    join(bin, "curl"),
    [
      "#!/bin/sh",
      'for arg in "$@"; do',
      '  case "$arg" in',
      '    */api/health) printf \'%s\' "${DRAIN_HEALTH_JSON:-}"; exit 0;;',
      "  esac",
      "done",
      'printf \'%s\\n\' "$*" >> "${DRAIN_TRIGGER_LOG:?}"',
      "exit 0",
      ""
    ].join("\n")
  );
  // gh is stubbed to fail so lever 1 (hook redelivery) is skipped: this test must never touch
  // a real webhook.
  writeExecutable(join(bin, "gh"), "#!/bin/sh\nexit 1\n");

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

  return { dir, serving, runtime, docsHead, sameTree, bin, triggerLog, headRc, pendingRc };
}

function runDrain(fixture: Fixture, liveSha: string, expectedSha: string): { status: number; stderr: string; triggers: string } {
  const result = run(`bash scripts/rth-deploy-drain.sh ${expectedSha}`, fixture.dir, {
    PATH: `${fixture.bin}:${process.env.PATH ?? ""}`,
    DEPLOY_VERIFY_NO_FETCH: "1",
    DEPLOY_VERIFY_HOST: "https://stub.invalid",
    COOLIFY_DEPLOY_WEBHOOK_URL: "https://stub.invalid/hook",
    DRAIN_HEALTH_JSON: JSON.stringify({ checks: { release: { sha: liveSha } } }),
    DRAIN_TRIGGER_LOG: fixture.triggerLog,
    DRAIN_HEAD_RC: fixture.headRc,
    DRAIN_PENDING_RC: fixture.pendingRc
  });
  let triggers = "";
  try {
    triggers = readFileSync(fixture.triggerLog, "utf8");
  } catch {
    triggers = "";
  }
  return { status: result.status, stderr: result.stderr, triggers };
}

describe("rth-deploy-drain.sh range detection (OPS-1150)", () => {
  it("reaches the trigger when the head is docs-only but the pending range carries a runtime change", () => {
    // The head is docs-only (latch rc 3) on top of a queued runtime change: the drain must not
    // stop there, and it must decide on the pending range (serving revision -> head).
    const fixture = makeFixture("3", "0");
    const result = runDrain(fixture, fixture.serving, fixture.docsHead);
    expect(result.stderr).toContain("deciding on the pending range instead");
    expect(result.stderr).toContain("nudging Coolify");
    expect(result.triggers).toContain("stub.invalid/hook");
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
