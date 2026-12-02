/**
 * ST-4692 final repair, run-time receipts (owner ruling 1: "never silently ignore anything", and
 * the same entry is described with the same words on the Settings page, in the save response and
 * in the run's Model Notes):
 *
 *   - R-A: a stored chosen entry of model-id characters longer than 64 is "longer than 64
 *     characters" (`OVER_LENGTH_MODEL_ID_REASON`), not "not a model ID"; text that is not a model
 *     id keeps "not a model ID".  Both list under "Chosen models left out".
 *   - R-B: an entry of Green Model(s) / Red Model(s) that the run serves as the same model as
 *     another (`rotationSetSelection(...).repeats`) is on the receipt with the Strategy page's
 *     reason (`sameModelRepeatReason`, ST-4692 r3 W4: "listed more than once, so a run uses it
 *     once" for one model id twice, else "the same model as <id>, so a run uses it once"), named
 *     without the `custom:` marker, under "Chosen models left out", one note per name.  What the
 *     run serves is unchanged.
 *   - R-C: a held Red Team drawing from every offered model records each named listing as not
 *     tried (a second spelling of one model too), never as "listed more than once".
 *
 * The draw (`resolveModelRotationForRun`), the review outside a run
 * (`resolveRotatingRedSeatOutsideRun`) and the Run-once precheck helper.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resetDbForTesting } from "../src/lib/db";

// Put back every environment variable this file changes once it finishes (Kody rule: restore
// mutated test configuration).  Captured here, before anything in this file changes it.
const ORIGINAL_DATABASE_URL = process.env.DATABASE_URL;
afterAll(() => {
  if (ORIGINAL_DATABASE_URL === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = ORIGINAL_DATABASE_URL;
});

beforeAll(() => {
  resetDbForTesting();
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-r2-chosen-repeats-${randomUUID()}.db`)}`;
});

afterEach(() => {
  resetDbForTesting();
  vi.resetModules();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const LLM_ENV = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "XAI_API_KEY", "GEMINI_API_KEY", "MISTRAL_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY"];
const REPEAT = "listed more than once";
// ST-4692 r3 (W4, changed expectations): a chosen repeat's reason is now the Strategy page's
// `sameModelRepeatReason`: an exact repeat (one model id twice) reads EXACT_REPEAT, another spelling
// of a served entry names that entry.
const EXACT_REPEAT = "listed more than once, so a run uses it once";
const SAME_AS_LUNA = "the same model as gpt-6-luna, so a run uses it once";
const LUNA = "gpt-6-luna";
const LUNA_BY_HAND = "custom:openai/gpt-6-luna";

function noEnvKeys(): void {
  vi.stubEnv("LLM_OPERATOR_FALLBACK", "off");
  for (const key of LLM_ENV) vi.stubEnv(key, "");
}

/** A user holding only an OpenAI key: gpt-6-luna and the other gpt models can run. */
async function openAiOnlyUser(prefix: string): Promise<{ userId: string; keyed: string[]; unkeyed: string[] }> {
  noEnvKeys();
  const userId = `${prefix}-${randomUUID()}`;
  const { upsertUserApiKey } = await import("../src/lib/db");
  upsertUserApiKey(userId, "openai", "sk-test", "test");
  const { eligibleRotationPool } = await import("../src/lib/model-rotation");
  const { LLM_MODEL_CATALOG } = await import("../src/lib/llm-model-catalog");
  const { isSameModelLine } = await import("../src/lib/model-identity");
  const { pool } = await eligibleRotationPool(userId);
  expect(pool).toContain(LUNA);
  // Keyed models on lines other than gpt-6-luna's, so the repeat is the only collapse.
  const keyed: string[] = [];
  for (const model of pool.filter((slug) => slug.startsWith("gpt-") && !isSameModelLine(slug, LUNA))) {
    if (!keyed.some((other) => isSameModelLine(other, model))) keyed.push(model);
  }
  const unkeyed = LLM_MODEL_CATALOG.map((row) => row.displaySlug).filter((slug) => !pool.includes(slug) && /^(claude|gemini|mistral|deepseek)/.test(slug));
  expect(keyed.length).toBeGreaterThan(1);
  expect(unkeyed.length).toBeGreaterThan(1);
  return { userId, keyed, unkeyed };
}

describe("R-B: a chosen entry the run serves as the same model as another", () => {
  it("a tick and its hand-typed copy: the copy is listed more than once under Chosen models left out, once, and the draw is unchanged", async () => {
    const { userId, keyed } = await openAiOnlyUser("chosen-repeat");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { rotationSetSelection } = await import("../src/lib/model-rotation-selection");
    const { seatModelNoteLines } = await import("../src/lib/model-note-lines");
    // The hand-typed copy is stored twice: the save collapses that, older data may not have.
    const list = [LUNA, LUNA_BY_HAND, keyed[0]!, LUNA_BY_HAND];
    // The settings writer's contract: the run serves gpt-6-luna once and reports the copies.
    const selection = rotationSetSelection(list);
    expect([...selection.catalog].sort()).toEqual([LUNA, keyed[0]!].sort());
    expect(selection.custom).toEqual([]);
    expect(selection.ignored).toEqual([]);
    expect(selection.repeats).toEqual([LUNA_BY_HAND, LUNA_BY_HAND]);
    for (const draw of [0, 0.99]) {
      const out = await resolveModelRotationForRun({
        userId,
        accountId: "acct-chosen-repeat",
        runId: randomUUID(),
        policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: list },
        random: () => draw
      });
      // Two members, as before: the copies add no member and no extra draw.
      expect([LUNA, keyed[0]]).toContain(out.llmModel);
      expect([...(out.greenSeat?.set ?? [])].sort()).toEqual([LUNA, keyed[0]!].sort());
      expect(out.greenSeat?.notes?.unservableMembers).toEqual([{ model: "openai/gpt-6-luna", reason: SAME_AS_LUNA }]);
      const lines = seatModelNoteLines({ mode: "set-thin-history", ...out.greenSeat?.notes });
      expect(lines).toEqual([`Chosen models left out: openai/gpt-6-luna (${SAME_AS_LUNA}).`]);
      for (const line of lines) expect(line).not.toContain("custom:");
    }
  });

  it("merges with the other notes: an exact repeat, a not-a-model entry and an unkeyed model each read once", async () => {
    const { userId, keyed, unkeyed } = await openAiOnlyUser("chosen-repeat-merge");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-chosen-repeat-merge",
      runId: randomUUID(),
      policy: {
        llmModel: LLM_MODEL_ROTATION_SENTINEL,
        llmRotationModels: [keyed[0]!, unkeyed[0]!, "bad id", keyed[0]!, unkeyed[0]!, keyed[0]!, "bad id"]
      },
      random: () => 0
    });
    expect(out.llmModel).toBe(keyed[0]);
    expect(out.greenSeat?.notes?.unservableMembers).toEqual([
      { model: unkeyed[0], reason: "no API key" },
      { model: "bad id", reason: "not a model ID" },
      { model: keyed[0], reason: EXACT_REPEAT },
      { model: unkeyed[0], reason: EXACT_REPEAT }
    ]);
  });

  it("a list with nothing that can run names the repeat in the held sentence and the precheck, as it names an ignored entry", async () => {
    const { userId, keyed, unkeyed } = await openAiOnlyUser("chosen-repeat-held");
    const { eligibleRotationPool, modelSetUnservableBeforeRun, rotationSetExtraCandidates, resolveRotatingRedSeatOutsideRun, LLM_MODEL_ROTATION_SENTINEL } =
      await import("../src/lib/model-rotation");
    const set = [unkeyed[0]!, unkeyed[0]!];
    const eligible = await eligibleRotationPool(userId, rotationSetExtraCandidates(set));
    const refused = modelSetUnservableBeforeRun(set, "green", eligible, userId);
    expect(refused?.reason).toBe("no_servable_member");
    expect(refused?.message).toContain(`No model in the Green Model(s) list can run: ${unkeyed[0]} (no API key), ${unkeyed[0]} (${EXACT_REPEAT}).`);
    expect(refused?.notes?.unservableMembers).toEqual([
      { model: unkeyed[0], reason: "no API key" },
      { model: unkeyed[0], reason: EXACT_REPEAT }
    ]);
    // The review outside a run: the same receipt for a Red set.
    const reasons: Array<{ reason: string; message: string; notes?: { unservableMembers?: unknown } }> = [];
    const held = await resolveRotatingRedSeatOutsideRun({
      userId,
      policy: { llmModel: keyed[0]!, redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: set },
      proposerModel: keyed[0]!,
      onUnavailable: (why) => reasons.push(why)
    });
    expect(held).toBeUndefined();
    expect(reasons[0]?.notes?.unservableMembers).toEqual([
      { model: unkeyed[0], reason: "no API key" },
      { model: unkeyed[0], reason: EXACT_REPEAT }
    ]);
  });

  it("the review outside a run records the repeat of a Red set that serves", async () => {
    const { userId, keyed } = await openAiOnlyUser("chosen-repeat-red-outside");
    const { resolveRotatingRedSeatOutsideRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const resolved = await resolveRotatingRedSeatOutsideRun({
      userId,
      policy: { llmModel: keyed[0]!, redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: [LUNA, LUNA_BY_HAND, keyed[1]!] },
      proposerModel: keyed[0]!,
      random: () => 0
    });
    expect([LUNA, keyed[1]]).toContain(resolved?.model);
    // The other member is the only in-set failover: the copy is not a second member.
    expect(resolved?.fallbacks).toHaveLength(1);
    expect(resolved?.seat.notes?.unservableMembers).toEqual([{ model: "openai/gpt-6-luna", reason: SAME_AS_LUNA }]);
  });

  it("the note helper names the entry without the marker, cut to 64 characters, with the page's reason", async () => {
    const { repeatedChosenEntryNote } = await import("../src/lib/model-rotation");
    expect(repeatedChosenEntryNote({ entry: LUNA_BY_HAND, sameAs: LUNA })).toEqual({ model: "openai/gpt-6-luna", reason: SAME_AS_LUNA });
    expect(repeatedChosenEntryNote({ entry: "  gpt-6-luna ", sameAs: "custom:GPT-6-LUNA" })).toEqual({ model: LUNA, reason: EXACT_REPEAT });
    const long = `lab/${"z".repeat(80)}`;
    expect(repeatedChosenEntryNote({ entry: `custom:${long}`, sameAs: long })).toEqual({ model: `${long.slice(0, 61)}...`, reason: EXACT_REPEAT });
  });
});

describe("R-A: a stored chosen model id over 64 characters", () => {
  it("reads longer than 64 characters in the receipt and in Model Notes, under Chosen models left out, the words the Strategy page uses", async () => {
    const { userId, keyed } = await openAiOnlyUser("chosen-over-long");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { OVER_LENGTH_MODEL_ID_REASON } = await import("../src/lib/model-rotation-selection");
    const { seatModelNoteLines, CHOSEN_MODEL_CANNOT_RUN_REASONS } = await import("../src/lib/model-note-lines");
    expect(OVER_LENGTH_MODEL_ID_REASON).toBe("longer than 64 characters");
    expect(CHOSEN_MODEL_CANNOT_RUN_REASONS.has(OVER_LENGTH_MODEL_ID_REASON)).toBe(false);
    expect(CHOSEN_MODEL_CANNOT_RUN_REASONS.has(REPEAT)).toBe(false);
    expect(CHOSEN_MODEL_CANNOT_RUN_REASONS.has(EXACT_REPEAT)).toBe(false);
    expect(CHOSEN_MODEL_CANNOT_RUN_REASONS.has(SAME_AS_LUNA)).toBe(false);
    const longEntry = `custom:some-lab/${"m".repeat(61)}`;
    const shown = `some-lab/${"m".repeat(52)}...`;
    expect(shown).toHaveLength(64);
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-chosen-over-long",
      runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [longEntry, keyed[0]!] },
      random: () => 0
    });
    expect(out.llmModel).toBe(keyed[0]);
    // The shared reason words the Strategy page and the save use, and the page's cut (61 + "...").
    expect(out.greenSeat?.notes?.unservableMembers).toEqual([{ model: shown, reason: OVER_LENGTH_MODEL_ID_REASON }]);
    expect(seatModelNoteLines({ mode: "set-thin-history", ...out.greenSeat?.notes })).toEqual([
      `Chosen models left out: ${shown} (longer than 64 characters).`
    ]);
  });
});

describe("R-C: a held Red Team drawing from every offered model", () => {
  it("records every named listing as not tried, a second spelling of one model too, and never as listed more than once", async () => {
    noEnvKeys();
    const userId = `held-every-offered-${randomUUID()}`;
    const { resolveRotatingRedSeatOutsideRun, LLM_MODEL_ROTATION_SENTINEL, EVERY_OFFERED_NAMED_NOT_TRIED_REASON } = await import("../src/lib/model-rotation");
    const reasons: Array<{ reason: string; message: string; notes?: { skippedFallbacks?: unknown } }> = [];
    const held = await resolveRotatingRedSeatOutsideRun({
      userId,
      policy: { llmModel: "claude-haiku-latest", redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamFallbackModels: [LUNA, "openai/gpt-6-luna", LUNA] },
      proposerModel: "claude-haiku-latest",
      onUnavailable: (why) => reasons.push(why)
    });
    expect(held).toBeUndefined();
    expect(reasons[0]?.reason).toBe("no_eligible_model");
    // The sentence names the model once.
    expect(reasons[0]?.message).toContain(`The fallback models are not tried when the Red Team draws from every offered model: ${LUNA}.`);
    // The receipt: each spelling once, with the reason it was not tried.
    expect(reasons[0]?.notes?.skippedFallbacks).toEqual([
      { model: LUNA, reason: EVERY_OFFERED_NAMED_NOT_TRIED_REASON },
      { model: "openai/gpt-6-luna", reason: EVERY_OFFERED_NAMED_NOT_TRIED_REASON }
    ]);
  });
});
