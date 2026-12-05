import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// IC-20 (2026-12-04 audit): AGENTS.md requires operator scripts to stay ASCII-only
// because a non-ASCII byte directly adjacent to a shell variable is swallowed into the
// identifier by Apple's /bin/bash 3.2, and the script then dies under set -u with a
// cryptic "unbound variable". Nothing in CI enforced that, so ops-scripts.yml now
// fails the adjacency pattern and warns on any other non-ASCII line, and this file
// runs the same adjacency rule locally so a bad byte cannot hide behind CI.
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const adjacencyPattern = /\$\{?\w+\}?[^\x00-\x7F]/;
const yamlPatternLiteral = "\\$\\{?\\w+\\}?[^\\x00-\\x7F]";

function scriptFiles(directory: string): string[] {
  const paths: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      paths.push(...scriptFiles(path));
    } else if (entry.name.endsWith(".sh")) {
      paths.push(path);
    }
  }
  return paths.sort();
}

describe("ops-scripts ASCII guard", () => {
  it("fails every scripts/**/*.sh file carrying a non-ASCII byte adjacent to a variable", () => {
    const offenders: string[] = [];
    for (const path of scriptFiles(join(repoRoot, "scripts"))) {
      const source = readFileSync(path, "utf8");
      if (adjacencyPattern.test(source)) {
        offenders.push(relative(repoRoot, path).split(sep).join("/"));
      }
    }
    expect(
      offenders,
      "files with a non-ASCII byte next to a shell variable",
    ).toEqual([]);
  });

  it("keeps the ops-scripts.yml enforcement step wired to the adjacency pattern", () => {
    const workflow = readFileSync(
      join(repoRoot, ".github", "workflows", "ops-scripts.yml"),
      "utf8",
    );
    expect(workflow).toContain("ASCII-only rule for operator scripts");
    expect(workflow).toContain(yamlPatternLiteral);
    expect(workflow).toMatch(/::error::.*non-ASCII/);
    expect(workflow).toMatch(/::warning::.*non-ASCII/);
    // A grep that cannot scan a file (exit >= 2) fails the check instead of reading
    // as clean, and the truncated listing tolerates SIGPIPE instead of killing the
    // scan under pipefail (review fixes on the enforcement step).
    expect(workflow).toMatch(/grep could not scan the file/);
    expect(workflow).toMatch(/\| head -5 \|\| true/);
  });
});
