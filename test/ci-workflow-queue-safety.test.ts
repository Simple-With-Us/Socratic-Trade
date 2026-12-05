import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function workflow(name: string): string {
  return readFileSync(join(repoRoot, ".github", "workflows", name), "utf8");
}

function topLevelBlock(source: string, key: string): string {
  return source.match(new RegExp(`^${key}:\\s*\\n((?:^[ \\t].*(?:\\n|$))*)`, "m"))?.[1] ?? "";
}

describe("CI queue safety", () => {
  it("preserves the active required verification run when a newer head arrives", () => {
    const concurrency = topLevelBlock(workflow("ci.yml"), "concurrency");

    // cancel-in-progress was the primary cause of the 2026-07-21 queue wedge
    // (docs/rollouts/2026-07-21-ci-queue-stuck-root-cause-fixes.md). macOS slot
    // pressure is handled by the classify iOS path gate instead (PR #4231).
    expect(concurrency).toMatch(/^  cancel-in-progress:\s*false\s*$/m);
    expect(concurrency).toMatch(/^  group: ci-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}\s*$/m);
    expect(concurrency).not.toContain("github.sha");
  });

  it("keeps the reusable iOS lane's cancel policy identical to its caller", () => {
    // ios-build.yml runs as ci.yml's verify-ios lane. A diverging predicate (e.g. keyed on
    // ref) tears down the iOS lane independently of the rest of the suite (PR #4231).
    const caller = topLevelBlock(workflow("ci.yml"), "concurrency").match(/^  cancel-in-progress:(.*)$/m)?.[1]?.trim();
    const callee = topLevelBlock(workflow("ios-build.yml"), "concurrency").match(/^  cancel-in-progress:(.*)$/m)?.[1]?.trim();
    expect(caller).toBe("false");
    expect(callee).toBe(caller);
  });

  it("path-gates verify-ios for merge_group runs too, failing closed", () => {
    const source = workflow("ci.yml");
    // classify must have a checkout on merge_group to diff the queue commit.
    // The ref may be a mutable tag or a commit-SHA pin (IC-11 pins by SHA, with a
    // version comment).
    expect(source).toMatch(
      /- uses: actions\/checkout@(?:v\d+|[0-9a-f]{40})(?:[ \t]+#[^\n]*)?\n\s+if: github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group'/,
    );
    expect(source).toMatch(
      /if \[ "\$\{\{ github\.event_name \}\}" = "merge_group" \]; then[\s\S]*?github\.event\.merge_group\.base_sha[\s\S]*?github\.event\.merge_group\.head_sha[\s\S]*?ios_changed=true[\s\S]*?ios_gate "\$mg_files"/,
    );
  });

  it("matches iOS paths regardless of git path quoting", () => {
    const source = workflow("ci.yml");
    // Every changed-files diff disables core.quotePath so non-ASCII paths are emitted raw.
    const diffs = source.match(/\$\(git (?:-c core\.quotePath=false )?diff --name-only[^\n]*/g) ?? [];
    expect(diffs.length).toBeGreaterThanOrEqual(2);
    for (const d of diffs) expect(d).toContain("-c core.quotePath=false");

    // git still C-quotes names with `"`, `\\` or control bytes; the gate must tolerate the
    // leading quote so such an iOS path still requires verify-ios (never fails open).
    const pattern = source.match(/grep -aE '(\^"\?\(ios\/[^']*)'/)?.[1];
    expect(pattern).toBeDefined();
    if (pattern === undefined) {
      throw new Error("expected ios path grep pattern in ci.yml");
    }
    const re = new RegExp(pattern);
    for (const hit of [
      "ios/App/A.swift",
      "ios/App/Café.swift",
      '"ios/App/Caf\\303\\251.swift"',
      '"ios/App/we\\"ird.swift"',
      ".github/workflows/ios-build.yml",
    ]) {
      expect(re.test(hit), hit).toBe(true);
    }
    for (const miss of ["src/ios/x.ts", "docs/ios.md", ".github/workflows/ios-build.yml.bak", "app/page.tsx"]) {
      expect(re.test(miss), miss).toBe(false);
    }
  });

  it("routes PR-adjacent security, pin, and smoke work to the live CI pool", () => {
    for (const name of ["security.yml", "shared-package-pin-check.yml", "e2e.yml"]) {
      const source = workflow(name);

      // The live CI pool is GitHub-hosted ubuntu-latest (self-hosted runners
      // retired 2026-07-29 via this PR; ubuntu-latest assignment is working again).
      expect(source).toContain("runs-on: ubuntu-latest");
      expect(source).not.toContain("runs-on: [self-hosted, trading-live]");
    }
  });

  it("does not target the retired trading-live runner from any workflow", () => {
    const workflowsDir = join(repoRoot, ".github", "workflows");
    const workflowFiles = readdirSync(workflowsDir).filter(
      (name) => name.endsWith(".yml") || name.endsWith(".yaml")
    );

    for (const name of workflowFiles) {
      expect(workflow(name)).not.toContain("runs-on: [self-hosted, trading-live]");
    }
  });

  it("does not schedule Playwright smoke for every pull request", () => {
    const triggers = topLevelBlock(workflow("e2e.yml"), "on");

    expect(triggers).not.toMatch(/^  pull_request:/m);
    expect(triggers).not.toMatch(/^  merge_group:/m);
  });

  it("keeps the per-PR cache delete and the Sentry gate narrow", () => {
    // IC-16 (2026-12-04 audit), as corrected in review: `cache: npm` on pull_request
    // jobs DOES write a PR-scoped cache entry whenever the exact lockfile-hash key
    // misses (a lockfile bump before main re-saves, or a merge-queue run), and
    // scripts/prune-stale-actions-caches.py keeps the newest entry per ref, so the
    // closed-event delete of refs/pull/<n>/merge is the only thing that reclaims
    // them - the job stays, gated to closed PRs. The Sentry reporter for a non-main
    // head still has nothing to verify, so its gate stays narrow.
    const cleanup = workflow("cleanup-caches.yml");
    expect(cleanup).toContain("delete-pr-caches");
    const cleanupTriggers = topLevelBlock(cleanup, "on");
    expect(cleanupTriggers).toMatch(/^  pull_request:\n    types: \[closed\]/m);

    const sentryDeploy = workflow("sentry-deploy.yml");
    const testReporter = sentryDeploy.match(/^  test-reporter:\n((?:^[ \t].*(?:\n|$))+)/m)?.[1];
    expect(testReporter).toBeDefined();
    expect(testReporter).toMatch(
      /if: github\.event_name == 'pull_request' \|\| github\.event\.workflow_run\.head_branch == 'main'/,
    );
  });

  it("reclaims the PR's one-shot merge-queue cache refs when the PR closes", () => {
    // 4809774080 (Kody, #5560): a merge-queue attempt saves its `cache: npm` entry under
    // gh-readonly-queue/pr-<n>-<sha> - a ref that exists once and is deleted after the
    // attempt, so nothing can ever read that entry again and only a close-time reclaim
    // deletes it. Option (a) of the two fixes offered: the delete job lists and deletes the
    // whole gh-readonly-queue/pr-<n>-* prefix beside the refs/pull/<n>/merge entry. Option
    // (b), gating ci.yml's npm cache key, was declined because PR merge-ref entries ARE
    // reused by later runs of the same PR, so gating the key would discard that reuse
    // without reclaiming anything already written.
    const cleanup = workflow("cleanup-caches.yml");
    const deleteJob = cleanup.match(/^  delete-pr-caches:\n((?:^[ \t].*(?:\n|$))+)/m)?.[1];
    expect(deleteJob).toBeDefined();
    if (deleteJob === undefined) {
      throw new Error("cleanup-caches.yml lost the delete-pr-caches job");
    }
    // The prefix is derived from the closing PR's own number, never a wildcard sweep.
    expect(deleteJob).toContain(
      "QUEUE_PREFIX: gh-readonly-queue/pr-${{ github.event.pull_request.number }}-",
    );
    expect(deleteJob).toMatch(/startswith\(prefix\)/);
    expect(deleteJob).toContain("gh cache delete");
  });

  it("keeps one checkout on the hosted jobs with no scrub or re-checkout pair", () => {
    // IC-05 (2026-12-04 audit): the scrub + re-checkout pair existed for the retired
    // long-lived runners; on ephemeral hosted runners it is a wasted clone, and in
    // ci.yml it sat between the .next/cache restore and the build that consumes it.
    for (const name of ["ci.yml", "e2e.yml", "shared-package-pin-check.yml"]) {
      const source = workflow(name);
      expect(source, name).not.toContain("Disable lingering sparse-checkout");
      expect(source, name).not.toContain("Refresh checkout before");
    }
  });

  it("restores the npm cache at every setup-node step of the install jobs", () => {
    // IC-06 (2026-12-04 audit): `cache: npm` was dropped along with the self-hosted
    // runner (its post-action wedged the retired Mac runner). Hosted runners cache
    // fine, and each of these jobs installs from the lockfile right after setup-node.
    // shared-package-pin-check.yml is deliberately absent (review fix): it never
    // installs from the lockfile, so its post-step could save a near-empty entry
    // under the same lockfile-hash key ci.yml uses, and whichever job saves first
    // owns the key - it must not claim the shared install cache.
    for (const name of ["ci.yml", "e2e.yml", "rth-deploy-latch.yml"]) {
      const lines = workflow(name).split("\n");
      const setupNodes = lines.reduce<number[]>(
        (acc, line, index) => (line.includes("uses: actions/setup-node@") ? [...acc, index] : acc),
        [],
      );
      expect(setupNodes.length, name).toBeGreaterThan(0);
      for (const start of setupNodes) {
        const step: string[] = [];
        for (let j = start + 1; j < lines.length && !/^\s*-\s/.test(lines[j]); j++) step.push(lines[j]);
        expect(step.join("\n"), `${name} setup-node at line ${start + 1}`).toMatch(/cache:\s*npm\b/);
      }
    }
    const pinCheck = workflow("shared-package-pin-check.yml");
    // The file may explain the absence in a comment; the YAML key itself must be gone.
    expect(pinCheck).not.toMatch(/^\s+cache:\s*npm\b/m);
  });

  it("version-pins every npx tsx call in the workflows", () => {
    // IC-07 (2026-12-04 audit): an unpinned `npx tsx` executes whatever tsx release
    // is newest in the registry at run time — and the RTH latch step runs under
    // contents:write. Same reason scripts/alert-deploy-freshness.sh pins
    // DEPLOY_FRESHNESS_TSX_VERSION. Both spellings are guarded (review fix): the
    // bare `npx tsx` in ci.yml's verify gate is pinned and the regex sees both.
    const workflowFiles = readdirSync(join(repoRoot, ".github", "workflows")).filter(
      (name) => name.endsWith(".yml") || name.endsWith(".yaml"),
    );
    let calls = 0;
    for (const name of workflowFiles) {
      const found = workflow(name).match(/npx (?:--yes )?tsx(?:@\d+\.\d+\.\d+)?\b/g) ?? [];
      for (const call of found) {
        expect(call, `${name}: ${call}`).toMatch(/^npx (?:--yes )?tsx@\d+\.\d+\.\d+$/);
        calls++;
      }
    }
    expect(calls).toBeGreaterThan(0);
  });

  it("pins every external action reference by commit SHA", () => {
    // IC-11 (2026-12-04 audit): a mutable tag can be moved by its owner — or by whoever
    // compromises it — to any commit, and the required gate and the RTH workflow
    // (contents:write) execute whatever it points to. Local reusable workflows (./...)
    // need no pin; this repo's own _merge-shepherd-impl reusable runs from main by
    // design (Renovate is told to leave it alone), so same-repo refs are allowed.
    const sameRepo = /^Simple-With-Us\/Socratic-Trade\//;
    const workflowFiles = readdirSync(join(repoRoot, ".github", "workflows")).filter(
      (name) => name.endsWith(".yml") || name.endsWith(".yaml"),
    );
    for (const name of workflowFiles) {
      const uses = [...workflow(name).matchAll(/uses:\s*(\S+)/g)].map((match) => match[1]);
      for (const ref of uses) {
        if (ref.startsWith("./")) continue;
        const at = ref.lastIndexOf("@");
        if (at === -1) {
          throw new Error(`${name}: uses "${ref}" carries no ref at all`);
        }
        const slug = ref.slice(0, at);
        const sha = ref.slice(at + 1);
        if (sameRepo.test(slug)) continue;
        expect(
          sha,
          `${name}: external action ${slug}@${sha} is not pinned to a commit SHA`,
        ).toMatch(/^[0-9a-f]{40}$/);
      }
    }
  });

  it("runs the shared-package pin check on every PR with Node available before comparison", () => {
    const source = workflow("shared-package-pin-check.yml");
    expect(source).toMatch(/^  pull_request:\s*$/m);
    expect(source).not.toMatch(/^  pull_request:\n(?:^[ \t]+.*\n)*^[ \t]+paths:/m);

    const nodeSetup = source.search(/uses: actions\/setup-node@/);
    const comparison = source.search(/Compare (ST \/ UM \/ CT shared-package pins|shared-package version against the peer consumer)/);
    expect(nodeSetup).toBeGreaterThan(-1);
    expect(nodeSetup).toBeLessThan(comparison);
  });
});
