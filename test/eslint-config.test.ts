import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The lint gate is green because a handful of rules are pinned to "warn" over a
 * pre-existing backlog, and AGENTS.md asks for the pinned ones to be promoted
 * back to "error" as the backlog burns down (ST-4729).<<GAP>> This pins the
 * promotions and the unused-variable options so a revert is visible.
 *
 * The config itself is not imported here: tsconfig has allowJs: false, and its
 * export style trips import/no-anonymous-default-export, one of the warnings
 * the gate still carries.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(repoRoot, "eslint.config.mjs"), "utf8");

function rulesBlock(): string {
  const start = source.indexOf("    rules: {");
  const end = source.indexOf("  },\n  {\n    // Client/server bundle boundary");
  expect(start, "no rules block found").toBeGreaterThan(-1);
  expect(end, "rules block end not found").toBeGreaterThan(-1);
  return source.slice(start, end);
}

describe("eslint config tightening (ST-4729)", () => {
  it("has zero-violation rules at error, so the gate blocks new ones", () => {
    const block = rulesBlock();
    expect(block).toMatch(/"react\/display-name": "error"/);
    expect(block).toMatch(/"@next\/next\/no-html-link-for-pages": "error"/);
  });

  it("keeps the backlog rules at warn", () => {
    const block = rulesBlock();
    expect(block).toMatch(/"@typescript-eslint\/no-explicit-any": "warn"/);
    expect(block).toMatch(/"react-hooks\/set-state-in-effect": "warn"/);
    expect(block).toMatch(/"react\/no-unescaped-entities": "warn"/);
  });

  it("narrows no-unused-vars to names that are genuinely forgotten", () => {
    // The typescript-eslint preset already pins this rule to "warn"; the
    // options exclude the deliberate `_unused` convention from the backlog
    // (~160 of the 382 baseline warnings).
    const block = rulesBlock();
    expect(block).toMatch(/"@typescript-eslint\/no-unused-vars": \[\s*"warn",\s*\{\s*argsIgnorePattern: "\^_",\s*varsIgnorePattern: "\^_"\s*\},\s*\]/);
  });

  it("makes a missing hook dependency an error in the product UI", () => {
    // The brand splash was the only exhaustive-deps finding in app/; with its
    // deps listed, the rule is "error" for app/** so the gate blocks new ones.
    // src/, test/ and scripts/ keep the preset's warn.
    const appBlock = source.match(/files: \["app\/\*\*\/\*\{\.js,jsx,mjs,ts,tsx\}\"],[\s\S]*?\},\n/);
    expect(appBlock, "no app/** rule block found").not.toBeNull();
    expect(appBlock?.[0]).toContain('"react-hooks/exhaustive-deps": "error"');
  });

  it("has the brand splash list the dependencies its effect reads", () => {
    // The splash's mount effect read cfg.cacheHeaderTop, cfg.sessionKey and
    // variant with an empty dep array.  All three are compile-time constants at
    // every call site (variant="public" literal or the <BrandIntro /> default),
    // so listing them cannot re-run the effect - it only tells the rule and the
    // reader what the loop depends on.
    const canvas = readFileSync(join(repoRoot, "app", "ui", "brand", "intro-canvas.tsx"), "utf8");
    expect(canvas).toContain("}, [cfg.cacheHeaderTop, cfg.sessionKey, variant]);");
    expect(canvas).not.toContain("}, []);");
  });

  it("documents that the TS preset itself warns on unused vars and expressions", () => {
    // The old comment claimed every unpinned rule defaults to "error", which
    // is wrong for the two rules eslint-config-next/typescript sets to
    // "warn" itself.  The corrected comment is the record of that fact.
    expect(source).toContain("eslint-config-next/typescript sets");
    expect(source).toContain("@typescript-eslint/no-unused-expressions");
    expect(source).not.toContain("Everything else from the Next/TS presets stays at its");
  });
});
