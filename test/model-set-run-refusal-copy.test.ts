/**
 * ST-4692 review (wave3-07 handoff 4, ui-copy-intent-14): the run refusals for a Green seat on
 * Model Set said "Rotation is selected..." and the Run sheet titled them "Rotation has no keyed
 * model to serve".  The screens say Model Set, not rotation.  The sheet still matches each refusal
 * on the server's own string, so the two must keep agreeing.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { classifyRunFailure } from "../app/console/components/chrome";
import {
  LLM_MODEL_REQUIRED_STRATEGY_MESSAGE,
  LLM_ROTATION_AVAILABILITY_UNAVAILABLE_STRATEGY_MESSAGE,
  LLM_ROTATION_EMPTY_POOL_STRATEGY_MESSAGE
} from "../src/lib/llm-required";

const GAP = "\u00A0 ";

describe("Model Set run refusal copy", () => {
  it("says Model Set, never rotation, and separates sentences with the owner's gap", () => {
    for (const message of [LLM_ROTATION_EMPTY_POOL_STRATEGY_MESSAGE, LLM_ROTATION_AVAILABILITY_UNAVAILABLE_STRATEGY_MESSAGE]) {
      expect(message).toContain("Model Set");
      expect(message).toContain("Single Model");
      expect(message).not.toMatch(/rotat/i);
      expect(message).not.toMatch(/[.!?] {2}/);
      expect(message).toContain(`.${GAP}`);
    }
  });

  it("titles each refusal in Title Case with Model Set wording, and sends it to the screen that fixes it", () => {
    const empty = classifyRunFailure(LLM_ROTATION_EMPTY_POOL_STRATEGY_MESSAGE, 412);
    expect(empty.title).toBe("Model Set Has No Model With a Key");
    expect(empty.fixHref).toBe("/console/connections#api-keys");
    expect(empty.detail).toBe(LLM_ROTATION_EMPTY_POOL_STRATEGY_MESSAGE);

    const unchecked = classifyRunFailure(LLM_ROTATION_AVAILABILITY_UNAVAILABLE_STRATEGY_MESSAGE, 412);
    expect(unchecked.title).toBe("Model Set Couldn't Check Models");
    expect(unchecked.fixHref).toBe("/console/strategy#models");

    // The model-choice refusal keeps its own title: no message is a substring of another.
    expect(classifyRunFailure(LLM_MODEL_REQUIRED_STRATEGY_MESSAGE, 412).title).toBe("Choose your team models");
    for (const title of [empty.title, unchecked.title]) expect(title).not.toMatch(/rotat/i);
  });

  it("still matches a refusal the server wrapped in other text", () => {
    expect(classifyRunFailure(`Run failed: ${LLM_ROTATION_EMPTY_POOL_STRATEGY_MESSAGE}`).title).toBe("Model Set Has No Model With a Key");
  });

  it("writes each sentence gap in the source as the \\u00A0 escape, never an invisible literal character", () => {
    // AGENTS.md: TS string literals carry the gap as "  ".  A literal U+00A0 renders the same
    // at runtime but is invisible in review and can be normalized away by an editor or formatter.
    const source = readFileSync(join(__dirname, "../src/lib/llm-required.ts"), "utf8");
    expect(source.includes(String.fromCharCode(0xa0))).toBe(false);
    for (const name of ["LLM_ROTATION_EMPTY_POOL_STRATEGY_MESSAGE", "LLM_ROTATION_AVAILABILITY_UNAVAILABLE_STRATEGY_MESSAGE"]) {
      const literal = source.slice(source.indexOf(`export const ${name}`)).split(";")[0];
      expect(literal).toContain(".\\u00A0 ");
    }
  });
});
