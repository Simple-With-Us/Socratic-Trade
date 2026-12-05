import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The runtime stage copies the whole builder tree, so anything the build
 * context carries ships in the image.  These trees are read by nothing in
 * the image build or at run time, so .dockerignore keeps them out (ST-4729).
 *
 * .design-sync is deliberately NOT in the list.  Tailwind's class scanner
 * reads it during `next build`, and leaving it out removes three utility rules
 * from the production stylesheet, which is a visible change that needs a
 * rendered check rather than a context tweak.
 */

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/** Trees that must stay out of the build context. */
const NON_RUNTIME_TREES = ["graphics", "reference", "server/code-cli-broker", "marketing", "ci-pending"];

function patterns(dockerignore: string): string[] {
  return dockerignore
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

/**
 * Decides for one path with Docker's rules for plain path patterns: a pattern
 * covers the path itself and everything below it, `!` re-includes, and the
 * last matching pattern wins.  Glob patterns other than a trailing `/**`
 * are not interpreted, which is enough for whole trees.
 */
function isExcluded(allPatterns: readonly string[], path: string): boolean {
  let excluded = false;
  for (const raw of allPatterns) {
    const negated = raw.startsWith("!");
    const pattern = (negated ? raw.slice(1) : raw).replace(/\/\*+$/, "").replace(/\/+$/, "");
    if (path === pattern || path.startsWith(`${pattern}/`)) excluded = !negated;
  }
  return excluded;
}

describe(".dockerignore non-runtime trees (ST-4729)", () => {
  const dockerignore = readFileSync(join(repoRoot, ".dockerignore"), "utf8");
  const allPatterns = patterns(dockerignore);

  it("keeps each non-runtime tree and everything below it out of the build context", () => {
    for (const tree of NON_RUNTIME_TREES) {
      expect(isExcluded(allPatterns, tree), tree).toBe(true);
      expect(isExcluded(allPatterns, `${tree}/nested/file.txt`), `${tree}/...`).toBe(true);
    }
  });

  it("still ships the trees the image is built and booted from", () => {
    for (const path of [
      "Dockerfile",
      "src/lib/db.ts",
      "app/api/live/route.ts",
      "public/icon.png",
      "scripts/coolify-prod-start.sh",
      "scripts/infisical-run.mjs",
      // Kept on purpose: Next imports these JSON files at build time.
      "docs/benchmarks/model-stats.json"
    ]) {
      expect(isExcluded(allPatterns, path), path).toBe(false);
    }
  });

  it("keeps the host-side favicon generators out of the image, where nothing runs them", () => {
    // They read graphics/ (now out of the context) and are invoked by no
    // package script, Dockerfile step, boot path or workflow; their outputs
    // are committed under public/ and ship from there.
    for (const script of ["scripts/generate-favicon-st.mjs", "scripts/generate-pwa-icons.mjs"]) {
      expect(isExcluded(allPatterns, script), script).toBe(true);
    }
  });

  it("does not exclude .design-sync, which Tailwind's class scanner reads at build time", () => {
    expect(NON_RUNTIME_TREES).not.toContain(".design-sync");
    expect(isExcluded(allPatterns, ".design-sync/conventions.md")).toBe(false);
  });

  it("applies re-inclusion with last match wins, the way Docker does", () => {
    const docs = ["docs/**", "!docs/benchmarks/", "!docs/benchmarks/**"];
    expect(isExcluded(docs, "docs/rollouts/note.md")).toBe(true);
    expect(isExcluded(docs, "docs/benchmarks")).toBe(false);
    expect(isExcluded(docs, "docs/benchmarks/model-stats.json")).toBe(false);
    expect(isExcluded(["scripts/**", "!scripts/eval/**", "scripts/eval"], "scripts/eval/x.ts")).toBe(true);
  });
});
