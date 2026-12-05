import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The agent-landing guards decide where an agent may commit and push by naming
 * the main integration worktree.<<GAP>> They used to name it with a hardcoded
 * path from a machine the repo no longer lives on, so the guard silently
 * stopped firing everywhere the repo moved to (ST-4729).<<GAP>> The main
 * worktree is now derived from git itself: `git worktree list --porcelain`
 * lists the main worktree first, by definition, and the scripts take that
 * entry.
 *
 * The functional cases run the real hooks in a throwaway repository, the way
 * scripts/verify-deploy-sha.selftest.sh runs the real gate: the scratch repo
 * IS the main worktree of its own little universe, so a commit on an agent
 * branch there must be refused and the same commit in a linked worktree must
 * go through.<<GAP>> No production, no network, no secrets.
 */

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const HOOKS_DIR = resolve(repoRoot, "scripts", "githooks");

function readRepoFile(relativePath: string): string {
  return readFileSync(join(repoRoot, relativePath), "utf8");
}

describe("agent worktree guards derive the main worktree from git (ST-4729)", () => {
  it("names no hardcoded machine path in any guard script", () => {
    for (const file of ["scripts/land.sh", "scripts/githooks/pre-push", "scripts/githooks/pre-commit"]) {
      const source = readRepoFile(file);
      expect(source, file).not.toContain("Agentic Trading");
      expect(source, file).not.toContain("/Users/jay/Code");
    }
  });

  it.each(["scripts/land.sh", "scripts/githooks/pre-push", "scripts/githooks/pre-commit"])(
    "%s takes the main worktree from git worktree list --porcelain",
    (file) => {
      const source = readRepoFile(file);
      // The first `worktree` entry is the main worktree; substr(…, 10) keeps
      // paths with spaces whole.
      expect(source).toContain("git worktree list --porcelain");
      expect(source).toMatch(/awk '\/\^worktree \/.*substr\(\$0, 10\)/);
      // An empty derivation must skip the guard, never match an empty
      // comparison against it.
      expect(source).toMatch(/-n "\$(MAIN_INTEGRATION_WORKTREE|MAIN_TREE)"/);
    }
  );

  it("runs the suite the way CI runs it, with no dead threading knob", () => {
    // VITEST_MAX_THREADS is a no-op: vitest never reads it, and maxWorkers: 1
    // in vitest.config.ts is the real pin (IC-18).  `-- --run` duplicates the
    // run mode the "test" script already sets.
    const land = readRepoFile("scripts/land.sh");
    expect(land).not.toContain("VITEST_MAX_THREADS");
    expect(land).toContain("if ! npm test 2>&1; then");
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.test).toBe("vitest run");
  });

  it("treats a standalone clone as having no separate main tree", () => {
    // A repo with no linked worktrees has one porcelain entry: the checkout
    // itself.  Taking it as the review base blocked honest standalone clones,
    // so the guards empty the derivation there; a lane or the integration tree
    // always carries at least two entries and keeps its guard.
    for (const file of ["scripts/land.sh", "scripts/githooks/pre-push", "scripts/githooks/pre-commit"]) {
      const source = readRepoFile(file);
      expect(source, file).toMatch(/awk '\/\^worktree \/\{n\+\+\} END\{print n\+0\}'/);
      expect(source, file).toMatch(/-le 1 \]; then\n\s*(MAIN_INTEGRATION_WORKTREE|MAIN_TREE)=""/);
      // The stand-down is not silent: an operator sees why the guard skipped.
      expect(source, file).toContain("the main-integration-tree guard is disabled here");
    }
  });

  it("blocks zc agent branches in the main integration tree, like the other seats", () => {
    // Z Code is a full seat with zc/ branches; the pre-commit regex predates
    // the seat and let a zc/ branch commit into the review base.
    const preCommit = readRepoFile("scripts/githooks/pre-commit");
    expect(preCommit).toMatch(/\^\(agent\|claude\|codex\|cursor\|monet\|grok\|kimi\|zc\)\//);
  });
});

describe("the pre-commit hook in a scratch repository (functional)", () => {
  let repo = "";
  let linked = "";
  const soloRepos: string[] = [];

  function git(args: string[], cwd: string): { status: number; stderr: string } {
    const run = spawnSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd,
      encoding: "utf8"
    });
    return { status: run.status ?? -1, stderr: `${run.stderr ?? ""}` };
  }

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "agentic-worktree-guards-"));
    // -b main: the default branch name is a local git-config accident.
    git(["init", "-q", "-b", "main"], repo);
    git(["config", "user.email", "selftest@example.invalid"], repo);
    git(["config", "user.name", "selftest"], repo);
    // The scratch repo IS the main worktree of its universe, so the hook's
    // derivation must land on it.  Its own core.hooksPath points at the real
    // hook files this repo ships.
    git(["config", "core.hooksPath", HOOKS_DIR], repo);
    writeFileSync(join(repo, "seed.txt"), "seed\n");
    expect(git(["add", "seed.txt"], repo).status).toBe(0);
    expect(git(["commit", "-q", "-m", "seed"], repo).status).toBe(0);
    linked = join(repo, "linked");
    expect(git(["worktree", "add", "-q", linked, "-b", "claude/lane-test"], repo).status).toBe(0);
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
    for (const extra of soloRepos) rmSync(extra, { recursive: true, force: true });
  });

  it("refuses a zc/ branch committed in the main worktree", () => {
    expect(git(["checkout", "-q", "-b", "zc/4729-test"], repo).status).toBe(0);
    writeFileSync(join(repo, "zc.txt"), "nope\n");
    expect(git(["add", "zc.txt"], repo).status).toBe(0);
    const commit = git(["commit", "-m", "agent work in the wrong tree"], repo);
    expect(commit.status).toBe(1);
    expect(commit.stderr).toContain("AGENTS MUST NOT WORK IN THE MAIN INTEGRATION TREE");
  });

  it("refuses a claude/ branch committed in the main worktree", () => {
    expect(git(["reset", "--hard", "-q"], repo).status).toBe(0);
    expect(git(["checkout", "-q", "-B", "claude/somewhere", "main"], repo).status).toBe(0);
    writeFileSync(join(repo, "claude.txt"), "nope\n");
    expect(git(["add", "claude.txt"], repo).status).toBe(0);
    const commit = git(["commit", "-m", "agent work in the wrong tree"], repo);
    expect(commit.status).toBe(1);
    expect(commit.stderr).toContain("AGENTS MUST NOT WORK IN THE MAIN INTEGRATION TREE");
  });

  it("lets the human commit on main in the main worktree", () => {
    expect(git(["reset", "--hard", "-q"], repo).status).toBe(0);
    expect(git(["checkout", "-q", "main"], repo).status).toBe(0);
    writeFileSync(join(repo, "owner.txt"), "fine\n");
    expect(git(["add", "owner.txt"], repo).status).toBe(0);
    const commit = git(["commit", "-q", "-m", "owner edit"], repo);
    expect(commit.status).toBe(0);
    expect(commit.stderr).not.toContain("AGENTS MUST NOT WORK");
  });

  it("lets a zc/ branch commit in a standalone clone with no linked worktrees", () => {
    // The scratch repos above carry a linked lane worktree, so their main
    // tree is derivable; this one has none, and the guard must stand down
    // instead of treating the clone as the review base.
    const solo = mkdtempSync(join(tmpdir(), "agentic-worktree-solo-"));
    soloRepos.push(solo);
    git(["init", "-q", "-b", "main"], solo);
    git(["config", "user.email", "selftest@example.invalid"], solo);
    git(["config", "user.name", "selftest"], solo);
    git(["config", "core.hooksPath", HOOKS_DIR], solo);
    writeFileSync(join(solo, "seed.txt"), "seed\n");
    expect(git(["add", "seed.txt"], solo).status).toBe(0);
    expect(git(["commit", "-q", "-m", "seed"], solo).status).toBe(0);
    expect(git(["checkout", "-q", "-b", "zc/standalone"], solo).status).toBe(0);
    writeFileSync(join(solo, "zc.txt"), "fine\n");
    expect(git(["add", "zc.txt"], solo).status).toBe(0);
    const commit = git(["commit", "-q", "-m", "standalone lane work"], solo);
    expect(commit.status).toBe(0);
    expect(commit.stderr).toContain("the main-integration-tree guard is disabled here");
    expect(commit.stderr).not.toContain("AGENTS MUST NOT WORK");
  });

  it("lets a claude/ branch commit in its own linked worktree", () => {
    writeFileSync(join(linked, "lane.txt"), "fine\n");
    expect(git(["add", "lane.txt"], linked).status).toBe(0);
    const commit = git(["commit", "-q", "-m", "lane work"], linked);
    expect(commit.status).toBe(0);
    expect(commit.stderr).not.toContain("AGENTS MUST NOT WORK");
  });
});
