// The deploy-freshness watchdog and the post-merge gate (verify-deploy-sha.sh)
// answer one question: is production missing a deployment that Coolify owed it. 
// Both answer it with Coolify's live `watch_paths` allow list, which is recorded
// in src/lib/deploy-image-impact.ts and mirrored into
// scripts/lib/deploy-watch-paths.sh, because the scripts are pure ASCII bash
// that has to run before any node toolchain exists.
//
// The copies drift silently.  When they do, the watchdog either pages on
// commits that can never deploy or stays quiet on commits that must, and the
// gate waits out its whole poll window for a commit that never deploys and then
// reports drift; both failures are silent.  This test fails on drift (ST-4575,
// ST-4729).
//
// The live list is the record of what ASC applied to socratic-app on
// 2026-08-18.  Do not PATCH it from a PR; it is applied out of band, and this
// test is how the repo learns that the live value moved.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { COOLIFY_WATCH_PATHS_LIVE } from "../src/lib/deploy-image-impact";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const scriptsDir = join(repoRoot, "scripts");
/** The one file under scripts/ that assigns WATCH_PATHS.  The scripts source it. */
const WATCH_PATHS_FILE = join("lib", "deploy-watch-paths.sh");
/** Scripts that read the list.  None of them may carry a copy of it. */
const READERS = ["alert-deploy-freshness.sh", "verify-deploy-sha.sh"];

function readScript(relativePath: string): string {
  return readFileSync(join(scriptsDir, relativePath), "utf8");
}

function watchPathsFromSharedFile(): string[] {
  const source = readScript(WATCH_PATHS_FILE);
  const match = source.match(/^WATCH_PATHS="([^"]*)"/m);
  if (!match) throw new Error(`WATCH_PATHS is not set in scripts/${WATCH_PATHS_FILE}`);
  return match[1].split(/\s+/).filter((entry) => entry.length > 0);
}

describe("deploy-freshness watch paths", () => {
  it("mirrors the live Coolify watch_paths", () => {
    // A git pathspec names a directory and everything under it, so `src`
    // covers `src/**`.  The live list carries both forms for every tree, so
    // the mirror carries the bare directory name once.
    const expected = [
      ...new Set(COOLIFY_WATCH_PATHS_LIVE.map((entry) => entry.replace(/\/\*\*$/, "")))
    ].sort();
    expect([...watchPathsFromSharedFile()].sort()).toEqual(expected);
  });

  it("does not watch a path that Coolify does not watch", () => {
    // The false positive behind ST-4575 was a CI workflow file being treated
    // as image-affecting.  These are the trees the watchdog must never age.
    for (const path of [".github", "docs", "ios", "test", "STATUS.md", "PLAN.md"]) {
      expect(watchPathsFromSharedFile()).not.toContain(path);
    }
  });

  it("watches the runtime trees the image is built from", () => {
    for (const path of ["src", "app", "public", "scripts", "Dockerfile", "package-lock.json"]) {
      expect(watchPathsFromSharedFile()).toContain(path);
    }
  });

  it("defines the list once, in a shared file that does nothing but assign it", () => {
    // The file is sourced by two scripts, so a second statement in it would
    // run in both.  Operator shell scripts also have to stay pure ASCII, because
    // Apple's bash 3.2 mis-parses a non-ASCII byte next to a variable.
    const source = readScript(WATCH_PATHS_FILE);
    expect(source).toMatch(/^[\x00-\x7f]*$/);
    const statements = source
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^WATCH_PATHS="[^"]*"$/);
  });

  it.each(READERS)("%s sources the shared list and keeps no copy of its own", (script) => {
    // A list pasted into a script is how the two copies drifted before
    // ST-4729: the watchdog had the allow list and the gate had an exclusion
    // list, and no test could see the difference.
    const source = readScript(script);
    expect(source).toContain(`WATCH_PATHS_FILE="\${SCRIPT_DIR}/${WATCH_PATHS_FILE}"`);
    expect(source).toMatch(/^\. "\$WATCH_PATHS_FILE"$/m);
    expect(source).not.toMatch(/^WATCH_PATHS=/m);
  });

  it("uses the first-parent chain so a merge is judged by what landed on main", () => {
    // Without --first-parent a merge is compared against the PR branch tip,
    // so it looks like it changed every path main gained since the branch
    // point and a docs-only PR reads as image-affecting.
    const source = readScript("alert-deploy-freshness.sh");
    const revList = source.match(/^UNDEPLOYED_LIST=.*$/m);
    expect(revList).not.toBeNull();
    expect(revList?.[0]).toContain("--first-parent");
    expect(revList?.[0]).toContain("-- $WATCH_PATHS");
  });

  it("narrows the gate's expected commit with the same list on the same chain", () => {
    // The gate compares production with the newest commit that touches a
    // watched path, so a tip that cannot deploy is never waited for.  With a
    // different list, or without --first-parent, it would disagree with the
    // watchdog about which commit is owed.
    const source = readScript("verify-deploy-sha.sh");
    const newest = source.match(/^WATCHED_SHA=.*$/m);
    expect(newest).not.toBeNull();
    expect(newest?.[0]).toContain("--first-parent");
    expect(newest?.[0]).toContain("-- $WATCH_PATHS");
  });
});
