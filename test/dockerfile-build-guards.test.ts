import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The image build carries three steps that must FAIL it: the type check, the
 * `.next/BUILD_ID` check and the better-sqlite3 load check.   They were
 * added after deploy 3f931acb (2026-10-16) shipped an image with no production
 * build, because `next build` had printed "Failed to type check." and still
 * exited 0.
 *
 * In a shell list `a && b || true && c` parses as `((a && b) || true) && c`, so
 * POSIX evaluates the chain left to right and one `|| true` anywhere in the
 * same `RUN` masks every failure before it: the guards run, and when one fails
 * the list jumps to `|| true`, returns 0, and the `RUN` succeeds and ships
 * anyway - no production build, devDependencies un-pruned and better-sqlite3
 * unverified.   That is how the guards sat masked from
 * 2026-10-17 to 2026-12-04 (ST-4729): the `|| true` belonged to a `find docs`
 * cleanup line and outlived its purpose.
 *
 * The host that runs production allows no `docker build`, so this test is what
 * proves the guards can still fire.
 */

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/** Text that marks a `RUN` as carrying a fail-closed image-build guard. */
const FAIL_CLOSED_STEPS = ["npx tsc --noEmit", "test -f .next/BUILD_ID", "better_sqlite3.node"];

type Instruction = { keyword: string; text: string };

/**
 * Splits a Dockerfile into instructions the way Docker's parser does: a line
 * ending in `\` continues the instruction, and blank or `#` lines are dropped
 * even between continuation lines, so a comment can never become part of a
 * `RUN`.
 */
function instructions(dockerfile: string): Instruction[] {
  const out: Instruction[] = [];
  let open: Instruction | null = null;
  for (const raw of dockerfile.split("\n")) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const continues = line.endsWith("\\");
    const body = continues ? line.slice(0, -1).trimEnd() : line;
    if (open) {
      open.text += ` ${body}`;
    } else {
      const match = body.match(/^(\S+)\s*([\s\S]*)$/);
      if (!match) continue;
      open = { keyword: match[1].toUpperCase(), text: match[2] };
      out.push(open);
    }
    if (!continues) open = null;
  }
  return out;
}

/** Guarded `RUN` instructions that contain `||`, returned with their full text. */
function shortCircuitedGuards(dockerfile: string): string[] {
  return instructions(dockerfile)
    .filter(
      (instruction) =>
        instruction.keyword === "RUN" &&
        FAIL_CLOSED_STEPS.some((step) => instruction.text.includes(step))
    )
    .filter((instruction) => instruction.text.includes("||"))
    .map((instruction) => instruction.text);
}

describe("Dockerfile image-build guards (ST-4729)", () => {
  const dockerfile = readFileSync(join(repoRoot, "Dockerfile"), "utf8");

  it("still carries each guard inside a RUN, so the next test cannot pass on an empty list", () => {
    const runs = instructions(dockerfile).filter((instruction) => instruction.keyword === "RUN");
    for (const step of FAIL_CLOSED_STEPS) {
      expect(runs.some((run) => run.text.includes(step)), `no RUN contains "${step}"`).toBe(true);
    }
  });

  it("never short-circuits a guarded RUN with `||`", () => {
    expect(shortCircuitedGuards(dockerfile)).toEqual([]);
  });

  it("joins continuation lines and drops comments the way Docker's parser does", () => {
    const parsed = instructions(
      [
        "FROM node:26-bookworm-slim AS build",
        "# RUN this-is-only-a-comment \\",
        "RUN first-step \\",
        "    # a comment that mentions || true \\",
        "    && guarded-step \\",
        "    && last-step",
        "",
        "HEALTHCHECK --interval=30s \\",
        "  CMD curl -fsS http://127.0.0.1:4000/api/live >/dev/null || exit 1",
        ""
      ].join("\n")
    );
    expect(parsed.map((instruction) => [instruction.keyword, instruction.text])).toEqual([
      ["FROM", "node:26-bookworm-slim AS build"],
      ["RUN", "first-step && guarded-step && last-step"],
      ["HEALTHCHECK", "--interval=30s CMD curl -fsS http://127.0.0.1:4000/api/live >/dev/null || exit 1"]
    ]);
  });

  it("flags the trailing `|| true` that kept the guards inert until 2026-12-04", () => {
    const masked = [
      "RUN rm -rf scripts/eval test \\",
      "    && npx tsc --noEmit \\",
      "    && npm run build \\",
      "    && test -f .next/BUILD_ID \\",
      "    && npm prune --omit=dev --ignore-scripts \\",
      "    && find docs -exec rm -rf {} + 2>/dev/null || true \\",
      "    && rm -rf node_modules/.cache"
    ].join("\n");
    // One instruction is flagged, and the message carries the whole RUN so the
    // offending `||` can be found without opening the file.
    expect(shortCircuitedGuards(masked)).toEqual([
      "rm -rf scripts/eval test && npx tsc --noEmit && npm run build && test -f .next/BUILD_ID " +
        "&& npm prune --omit=dev --ignore-scripts && find docs -exec rm -rf {} + 2>/dev/null || true " +
        "&& rm -rf node_modules/.cache"
    ]);
    // The same chain with only `|| true` removed is clean.
    const fixed = masked.replace("2>/dev/null || true \\", "2>/dev/null \\");
    expect(fixed).not.toBe(masked);
    expect(shortCircuitedGuards(fixed)).toEqual([]);
  });
});
