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
  // CHANGED (ST-4692 repair S7/web-3; owner, Dec 2, 2026: "how about "Green Model(s)" or "Red
  // Model(s)" instead of model set?"): the messages said "The Green Team is on Model Set" and told
  // the owner to "switch the Green Team to Single Model", a switch the Strategy page no longer has.
  it("says Green Model(s), never Model Set, Single Model or rotation, and separates sentences with the owner's gap", () => {
    for (const message of [LLM_ROTATION_EMPTY_POOL_STRATEGY_MESSAGE, LLM_ROTATION_AVAILABILITY_UNAVAILABLE_STRATEGY_MESSAGE]) {
      expect(message).toContain("Green Model(s)");
      expect(message).not.toContain("Model Set");
      expect(message).not.toContain("Single Model");
      expect(message).not.toMatch(/\b(seat|mode)\b/i);
      expect(message).not.toMatch(/rotat/i);
      expect(message).not.toMatch(/[.!?] {2}/);
      expect(message).toContain(`.${GAP}`);
    }
  });

  // CHANGED (owner, Dec 2, 2026: "how about "Green Model(s)" or "Red Model(s)" instead of model
  // set?"): the Run sheet titles were "Model Set Has No Model With a Key" and "Model Set Couldn't
  // Check Models".  The server's own messages above (src/lib/llm-required.ts) now say Green Model(s)
  // too (ST-4692 repair S7/web-3).
  it("titles each refusal in Title Case with Green Model(s) wording, and sends it to the screen that fixes it", () => {
    const empty = classifyRunFailure(LLM_ROTATION_EMPTY_POOL_STRATEGY_MESSAGE, 412);
    expect(empty.title).toBe("No Green Model Has a Key");
    expect(empty.fixHref).toBe("/console/connections#api-keys");
    expect(empty.detail).toBe(LLM_ROTATION_EMPTY_POOL_STRATEGY_MESSAGE);

    const unchecked = classifyRunFailure(LLM_ROTATION_AVAILABILITY_UNAVAILABLE_STRATEGY_MESSAGE, 412);
    expect(unchecked.title).toBe("Green Model(s) Couldn't Be Checked");
    expect(unchecked.fixHref).toBe("/console/strategy#models");

    // The model-choice refusal keeps its own title: no message is a substring of another.
    expect(classifyRunFailure(LLM_MODEL_REQUIRED_STRATEGY_MESSAGE, 412).title).toBe("Choose your team models");
    for (const title of [empty.title, unchecked.title]) {
      expect(title).not.toMatch(/rotat/i);
      expect(title).not.toContain("Model Set");
    }
  });

  it("still matches a refusal the server wrapped in other text", () => {
    expect(classifyRunFailure(`Run failed: ${LLM_ROTATION_EMPTY_POOL_STRATEGY_MESSAGE}`).title).toBe("No Green Model Has a Key");
  });

  it("never lets a run's model notes decide the title (ST-4692 repair web-1)", () => {
    const failure = "Green Team proposal failed: HTTP 429 Too Many Requests from openrouter.";
    const withNotes = `${failure}${GAP}Usage budget: the Green Team runs on gpt-6-astra instead of gpt-6.1-sol.${GAP}Green Team: Fallback models skipped: claude-haiku-latest (no API key).`;
    expect(classifyRunFailure(withNotes).title).toBe(classifyRunFailure(failure).title);
    expect(classifyRunFailure(withNotes).title).not.toBe("The daily LLM budget is used up");
    // The detail still shows the notes.
    expect(classifyRunFailure(withNotes).detail).toBe(withNotes);
  });

  it("titles the ruling-7 precheck (no chosen model and no fallback can start) as no model can run, not a missing key", () => {
    // The 412 names each model and its reason, which may be a route or a retired model, not a key.
    const message =
      "No model in the Green Model(s) list can run: gpt-5.6-sol (no longer offered).  No named fallback can run either: claude-haiku-latest (no API key).";
    const block = classifyRunFailure(message, 412);
    expect(block.title).toBe("No Green Model Can Run");
    expect(block.fixHref).toBe("/console/strategy#models");
    expect(block.detail).toBe(message);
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
