/**
 * ST-4692 r3 (owner ruling 1, Dec 2, 2026: the same entry is described in the same words on the
 * Strategy page, in the save response and in the run's Model Notes).
 *
 *   - W4: a chosen entry the run serves as the same model as another gets ONE wording, defined once
 *     (`sameModelRepeatReason` / `sameModelRepeatSentence` in src/lib/model-rotation-selection.ts)
 *     and used by the page's sentence and by the run's receipt.  The web page's save sentence for a
 *     left-out repeat uses the same words, naming the entry the save kept (read from the list the
 *     save stored, `droppedDuplicateKeptEntry`); where that is not known it says "another entry".
 *   - W8: the save refuses a NEW named fallback carrying the `custom:` marker (the web page's
 *     fallback field is free text), and drops a STORED one as `legacy_entry`.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resetDbForTesting } from "../src/lib/db";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import type { TradingPolicy } from "../src/lib/types";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  resetDbForTesting();
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-r3-wording-${randomUUID()}.db`)}`;
});

afterEach(() => {
  resetDbForTesting();
  vi.resetModules();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const LLM_ENV = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "XAI_API_KEY", "GEMINI_API_KEY", "MISTRAL_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY"];

function noEnvKeys(): void {
  vi.stubEnv("LLM_OPERATOR_FALLBACK", "off");
  for (const key of LLM_ENV) vi.stubEnv(key, "");
}

const CASES: Array<{ list: string[]; sentence: string; model: string; reason: string }> = [
  {
    list: ["gpt-6-1-sol", "gpt-6.1-sol", "gemini-4-neon"],
    sentence: "gpt-6-1-sol is the same model as gpt-6.1-sol, so a run uses it once.",
    model: "gpt-6-1-sol",
    reason: "the same model as gpt-6.1-sol, so a run uses it once"
  },
  {
    list: ["custom:gpt-6-1-sol", "gpt-6.1-sol", "gemini-4-neon"],
    sentence: "gpt-6-1-sol is the same model as gpt-6.1-sol, so a run uses it once.",
    model: "gpt-6-1-sol",
    reason: "the same model as gpt-6.1-sol, so a run uses it once"
  },
  {
    list: ["gpt-6-luna", "custom:gpt-6-luna", "gemini-4-neon"],
    sentence: "gpt-6-luna is listed more than once, so a run uses it once.",
    model: "gpt-6-luna",
    reason: "listed more than once, so a run uses it once"
  },
  // The save stores "openai/gpt-6-luna" as "gpt-6-luna", so the kept entry is spelled like the one
  // left out; the save sentence still names the spelling the page showed.
  {
    list: ["openai/gpt-6-luna", "gpt-6-luna", "gemini-4-neon"],
    sentence: "gpt-6-luna is the same model as openai/gpt-6-luna, so a run uses it once.",
    model: "gpt-6-luna",
    reason: "the same model as openai/gpt-6-luna, so a run uses it once"
  }
];

describe("W4: one wording for a same-model repeat, on the page and in Model Notes", () => {
  for (const { list, sentence, model, reason } of CASES) {
    it(`${JSON.stringify(list)}: the page sentence, the shared function and the run's Model Notes agree`, async () => {
      noEnvKeys();
      const { sameModelRepeats, sameModelRepeatReason, sameModelRepeatSentence, rotationSetSelection } = await import("../src/lib/model-rotation-selection");
      const { sameModelRepeatSentences, customRotationModelLabel } = await import("../app/console/strategy/rotation-models");
      const { eligibleRotationPool, modelSetUnservableBeforeRun, rotationSetExtraCandidates } = await import("../src/lib/model-rotation");
      const { seatModelNoteLines, CHOSEN_MODEL_CANNOT_RUN_REASONS } = await import("../src/lib/model-note-lines");

      const repeats = sameModelRepeats(list);
      expect(repeats).toHaveLength(1);
      const [repeat] = repeats;
      expect(rotationSetSelection(list).repeats).toEqual([repeat!.entry]);
      // The shared function.
      expect(sameModelRepeatReason(repeat!.entry, repeat!.sameAs)).toBe(reason);
      expect(sameModelRepeatSentence(repeat!.entry, repeat!.sameAs)).toBe(sentence);
      // The Strategy page's sentence outside the list, and the row's reason inside it.
      expect(sameModelRepeatSentences(list)).toEqual([sentence]);
      expect(customRotationModelLabel(repeat!.entry, repeat!.sameAs)).toContain(reason);

      // The run's receipt for that list (a user with no key: every model is listed with why), and
      // the Model Notes line built from it.
      const userId = `r3-wording-${randomUUID()}`;
      const eligible = await eligibleRotationPool(userId, rotationSetExtraCandidates(list));
      const refused = modelSetUnservableBeforeRun(list, "green", eligible, userId);
      const notes = refused?.notes?.unservableMembers ?? [];
      const note = notes.find((entry) => entry.model === model && entry.reason === reason);
      expect(note, JSON.stringify(notes)).toBeDefined();
      expect(`${note!.model} is ${note!.reason}.`).toBe(sentence);
      expect(CHOSEN_MODEL_CANNOT_RUN_REASONS.has(note!.reason)).toBe(false);
      const lines = seatModelNoteLines({ mode: "set-thin-history", unservableMembers: [note] });
      expect(lines).toEqual([`Chosen models left out: ${model} (${reason}).`]);

      // The web page's save sentence (ST-4692 r3): when the save leaves the repeat out, it says it in
      // the same words, then "The save left it out." after the sentence gap.  A save keeps an
      // unmarked entry and its hand-typed copy both (they are compared only among their own kind),
      // so for those lists nothing is left out and there is no save sentence.
      const { normalizeStrategyModelPools } = await import("../src/lib/strategy-model-settings");
      const { droppedEntrySentencesFor } = await import("../app/console/lib/dropped-model-entries");
      const policy: TradingPolicy = { ...DEFAULT_POLICY };
      const saved = normalizeStrategyModelPools({ llmRotationModels: list }, policy);
      const response = { ...policy, ...(saved.dropped.length > 0 ? { droppedEntries: saved.dropped } : {}) };
      const mixedKinds = list.some((entry) => entry.startsWith("custom:"));
      expect(droppedEntrySentencesFor("llmRotationModels", saved.dropped, response, list)).toEqual(mixedKinds ? [] : [`Green Model(s): ${sentence}  The save left it out.`]);

      // The same for Red Model(s).
      const redPolicy: TradingPolicy = { ...DEFAULT_POLICY };
      const redSaved = normalizeStrategyModelPools({ redTeamRotationModels: list }, redPolicy);
      const redResponse = { ...redPolicy, ...(redSaved.dropped.length > 0 ? { droppedEntries: redSaved.dropped } : {}) };
      expect(droppedEntrySentencesFor("redTeamRotationModels", redSaved.dropped, redResponse, list)).toEqual(
        mixedKinds ? [] : [`Red Model(s): ${sentence}  The save left it out.`]
      );
    });
  }

  it("a save that only respelled the kept entry still names it as the page did, never 'listed more than once'", async () => {
    const { normalizeStrategyModelPools } = await import("../src/lib/strategy-model-settings");
    const { droppedEntrySentencesFor } = await import("../app/console/lib/dropped-model-entries");
    const list = ["openai/gpt-6-luna", "gpt-6-luna"];
    const policy: TradingPolicy = { ...DEFAULT_POLICY };
    const saved = normalizeStrategyModelPools({ llmRotationModels: list }, policy);
    expect(policy.llmRotationModels).toEqual(["gpt-6-luna"]);
    expect(saved.dropped).toEqual([{ field: "llmRotationModels", entry: "gpt-6-luna", reason: "duplicate" }]);
    const [withSent] = droppedEntrySentencesFor("llmRotationModels", saved.dropped, policy, list);
    expect(withSent).toBe("Green Model(s): gpt-6-luna is the same model as openai/gpt-6-luna, so a run uses it once.  The save left it out.");
    expect(withSent).not.toContain("listed more than once");
  });

  it("the longest reason fits a receipt uncut", async () => {
    const { sameModelRepeatReason } = await import("../src/lib/model-rotation-selection");
    const { boundedSkipNotes } = await import("../src/lib/model-rotation");
    const longest = `lab/${"z".repeat(60)}`;
    expect(longest).toHaveLength(64);
    const reason = sameModelRepeatReason(`other/${"z".repeat(60)}`, longest);
    expect(reason).toBe(`the same model as ${longest}, so a run uses it once`);
    const bounded = boundedSkipNotes([{ model: "x", reason }]);
    expect(bounded.notes).toEqual([{ model: "x", reason }]);
    expect(bounded.cut).toBe(false);
  });

  it("the save's duplicate sentence never claims the entry was listed twice or saved", async () => {
    const { droppedModelEntrySentence } = await import("../src/lib/model-set-labels");
    // Without the entry the save kept (the iOS contract item carries none): "another entry".
    expect(droppedModelEntrySentence({ field: "llmRotationModels", entry: "gpt-6-1-sol", reason: "duplicate" })).toBe(
      "Green Model(s): gpt-6-1-sol is the same model as another entry, so the save kept only the other one."
    );
    // With it: the shared same-model sentence.
    expect(droppedModelEntrySentence({ field: "llmRotationModels", entry: "gpt-6-1-sol", reason: "duplicate" }, "gpt-6.1-sol")).toBe(
      "Green Model(s): gpt-6-1-sol is the same model as gpt-6.1-sol, so a run uses it once.  The save left it out."
    );
  });
});

describe("W8: a named fallback with the custom: marker", () => {
  it("a new one is refused with a 400 that names it; a stored one is dropped as legacy_entry", async () => {
    const { normalizeStrategyModelPools } = await import("../src/lib/strategy-model-settings");
    const { fallbackModelEntryError, isLegacyRefusedFallbackEntry } = await import("../src/lib/model-rotation-selection");
    expect(fallbackModelEntryError("llmFallbackModels", "custom:my-lab/model-z")).toBe(
      'Green Team Fallback Models: "custom:my-lab/model-z" starts with "custom:", which only Green Model(s) and Red Model(s) use; list a fallback model by its model ID alone ("my-lab/model-z").'
    );
    expect(fallbackModelEntryError("redTeamFallbackModels", "custom:")).toBe(
      'Red Team Fallback Models: "custom:" starts with "custom:", which only Green Model(s) and Red Model(s) use; list a fallback model by its model ID alone.'
    );
    // Only the exact marker: "Custom:x" is a plain id, as everywhere else.
    expect(fallbackModelEntryError("llmFallbackModels", "Custom:x")).toBeUndefined();
    expect(isLegacyRefusedFallbackEntry("llmFallbackModels", "custom:my-lab/model-z")).toBe(true);

    // New: refused, nothing saved.
    const fresh: TradingPolicy = { ...DEFAULT_POLICY, llmFallbackModels: ["claude-haiku-latest"] };
    const refused = normalizeStrategyModelPools({ llmFallbackModels: ["custom:my-lab/model-z", "claude-haiku-latest"] }, fresh, {
      llmFallbackModels: ["claude-haiku-latest"]
    });
    expect(refused.error).toContain('"custom:my-lab/model-z" starts with "custom:"');

    // Stored: dropped on resend and reported, the rest kept.
    const stored = ["custom:my-lab/model-z", "claude-haiku-latest"];
    const policy: TradingPolicy = { ...DEFAULT_POLICY, llmFallbackModels: stored };
    const saved = normalizeStrategyModelPools({ redTeamFallbackModels: [], llmFallbackModels: stored }, policy, { llmFallbackModels: stored });
    expect(saved.error).toBeUndefined();
    expect(policy.llmFallbackModels).toEqual(["claude-haiku-latest"]);
    expect(saved.dropped).toEqual([{ field: "llmFallbackModels", entry: "custom:my-lab/model-z", reason: "legacy_entry" }]);
  });
});
