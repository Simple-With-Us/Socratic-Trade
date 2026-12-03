/**
 * ST-4692, owner ruling 7 (Dec 2, 2026), the run-time half:
 *
 *   "can still have named fallbacks optionally though should fallback to other options within the
 *   list before the fallback options that are optionally listed."  If no chosen model can run at
 *   all (no key, no route), the chain starts at the named fallbacks, in the order the owner listed
 *   them.  Red keeps D1: a named fallback on the proposer's model line is skipped, with a recorded
 *   reason.  Nothing outside the chosen models and the named fallbacks is ever used.
 *
 * And the owner's rule of the same day: "never silently ignore anything for every single part of
 * the app, I hate it when things are silently ignored."  Every run-time skip is on the seat receipt
 * (`unservableMembers`, `coolingMembers`, `coolingFailOpen`, `historyUnavailable`,
 * `skippedFallbacks`, `setTruncated`), bounded, and the ledger and the per-run ops view keep them.
 *
 * Unit level: the model draw (`resolveModelRotationForRun`), the review outside a run
 * (`resolveRotatingRedSeatOutsideRun`), the Run-once precheck helper, the note helpers, the ledger
 * parser, the ops projection and the usage-budget run notes.  The full-run behaviour is in
 * test/st-4692-named-fallback-run.test.ts.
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
  process.env.DATABASE_URL = `file:${join(tmpdir(), `agentic-named-fallback-start-${randomUUID()}.db`)}`;
});

afterEach(() => {
  resetDbForTesting();
  vi.resetModules();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** The sentence gap the app writes between sentences (U+00A0 then a space). */
const GAP = "  ";

const LLM_ENV = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "XAI_API_KEY", "GEMINI_API_KEY", "MISTRAL_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY"];

function noEnvKeys(): void {
  vi.stubEnv("LLM_OPERATOR_FALLBACK", "off");
  for (const key of LLM_ENV) vi.stubEnv(key, "");
}

/** A user holding only an OpenAI key: the gpt models can run, the other families have no key. */
async function openAiOnlyUser(prefix: string): Promise<{ userId: string; keyed: string[]; unkeyed: string[] }> {
  noEnvKeys();
  const userId = `${prefix}-${randomUUID()}`;
  const { upsertUserApiKey } = await import("../src/lib/db");
  upsertUserApiKey(userId, "openai", "sk-test", "test");
  const { eligibleRotationPool } = await import("../src/lib/model-rotation");
  const { LLM_MODEL_CATALOG } = await import("../src/lib/llm-model-catalog");
  const { isSameModelLine } = await import("../src/lib/model-identity");
  const { pool } = await eligibleRotationPool(userId);
  // Keyed models on distinct model lines, so a proposer-line test is not confused by a sibling.
  const keyed: string[] = [];
  for (const model of pool.filter((slug) => slug.startsWith("gpt-"))) {
    if (!keyed.some((other) => isSameModelLine(other, model))) keyed.push(model);
  }
  const unkeyed = LLM_MODEL_CATALOG.map((row) => row.displaySlug).filter((slug) => !pool.includes(slug) && /^(claude|gemini|mistral|deepseek)/.test(slug));
  expect(keyed.length).toBeGreaterThan(2);
  expect(unkeyed.length).toBeGreaterThan(2);
  return { userId, keyed, unkeyed };
}

/** A user holding an OpenRouter key: every catalog model can run. */
async function openRouterUser(prefix: string): Promise<string> {
  noEnvKeys();
  const userId = `${prefix}-${randomUUID()}`;
  const { upsertUserApiKey } = await import("../src/lib/db");
  upsertUserApiKey(userId, "openrouter", "sk-test-openrouter", "test");
  return userId;
}

async function pickAudits(userId: string, runId: string): Promise<Array<Record<string, unknown>>> {
  const { getDb } = await import("../src/lib/db");
  return (
    getDb()
      .prepare("SELECT payload FROM audit_events WHERE kind = 'model_rotation_pick' AND user_id = ?")
      .all(userId) as Array<{ payload: string }>
  )
    .map((row) => JSON.parse(row.payload) as Record<string, unknown>)
    .filter((row) => row.runId === runId);
}

describe("ruling 7: Green starts at its named fallbacks when no chosen model can start", () => {
  it("starts at the first named fallback that can run, records the skipped ones, and keeps the stored effort", async () => {
    const { userId, keyed, unkeyed } = await openAiOnlyUser("named-start-green");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const runId = randomUUID();
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-named-green",
      runId,
      policy: {
        llmModel: LLM_MODEL_ROTATION_SENTINEL,
        llmRotationModels: [unkeyed[0]!, unkeyed[1]!],
        // A blank entry, a chosen model, an unkeyed model, then two that can run: the first wins.
        llmFallbackModels: ["", unkeyed[0]!, unkeyed[2]!, keyed[0]!, keyed[1]!],
        llmReasoningEffort: "low"
      },
      random: () => 0
    });
    expect(out.llmModel).toBe(keyed[0]);
    // A named fallback was not drawn: no curated effort override, the stored effort runs.
    expect(out.llmReasoningEffort).toBeUndefined();
    expect(out.emptyReason).toBeUndefined();
    expect(out.greenUnavailable).toBeUndefined();
    expect(out.greenSeat).toMatchObject({ ownerSet: true, set: [], failoverOrder: [], startedAtNamedFallback: true });
    expect(out.greenSeat?.notes?.unservableMembers).toEqual([
      { model: unkeyed[0], reason: "no API key" },
      { model: unkeyed[1], reason: "no API key" }
    ]);
    expect(out.greenSeat?.notes?.skippedFallbacks).toEqual([
      { model: "(blank)", reason: "blank entry, not a model" },
      { model: unkeyed[0], reason: "one of the chosen models" },
      { model: unkeyed[2], reason: "no API key" }
    ]);
    out.commit();
    const audits = await pickAudits(userId, runId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ seat: "green", model: keyed[0], startedAtNamedFallback: true, servedFrom: "named-fallback", weight: 0 });
  });

  it("fails closed naming the chosen models AND the named fallbacks with reasons when none can run", async () => {
    const { userId, unkeyed } = await openAiOnlyUser("named-start-green-none");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const runId = randomUUID();
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-named-green-none",
      runId,
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [unkeyed[0]!], llmFallbackModels: [unkeyed[1]!, "__rotate__"] },
      random: () => 0
    });
    expect(out.llmModel).toBe("");
    expect(out.emptyReason).toBe("model_set_unservable");
    expect(out.greenUnavailable?.reason).toBe("no_servable_member");
    expect(out.greenUnavailable?.message).toContain(`No model in the Green Model(s) list can run: ${unkeyed[0]} (no API key).`);
    expect(out.greenUnavailable?.message).toContain(
      `No named fallback can run either: ${unkeyed[1]} (no API key), (old entry) (an old setting, not a model).`
    );
    expect(out.greenUnavailable?.message).not.toMatch(/model set|rotation|sentinel/i);
    expect(out.greenUnavailable?.notes).toEqual({
      unservableMembers: [{ model: unkeyed[0], reason: "no API key" }],
      skippedFallbacks: [
        { model: unkeyed[1], reason: "no API key" },
        { model: "(old entry)", reason: "an old setting, not a model" }
      ]
    });
    // The receipt is written at once (the run fails before it would commit), with the named skips.
    const audits = await pickAudits(userId, runId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ outcome: "model_set_unservable" });
    expect((audits[0]!.greenUnavailable as { notes?: unknown }).notes).toMatchObject({ skippedFallbacks: [{ model: unkeyed[1] }, { model: "(old entry)" }] });
  });

  it("without a named list the fail-closed sentence names only the chosen models", async () => {
    const { userId, unkeyed } = await openAiOnlyUser("named-start-green-nolist");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-named-green-nolist",
      runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [unkeyed[0]!] },
      random: () => 0
    });
    // Sentences are separated by the repo's sentence gap (a no-break space and a space).
    expect(out.greenUnavailable?.message).toBe(
      `No model in the Green Model(s) list can run: ${unkeyed[0]} (no API key).${GAP}Add an API key under Connections → API keys or change the Green Model(s) under Strategy → Models.`
    );
  });

  it("a Green named start stays off the one line Red can review with when another named fallback can run (D1)", async () => {
    const { userId, keyed, unkeyed } = await openAiOnlyUser("named-start-green-avoid");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-named-green-avoid",
      runId: randomUUID(),
      policy: {
        llmModel: LLM_MODEL_ROTATION_SENTINEL,
        llmRotationModels: [unkeyed[0]!],
        llmFallbackModels: [keyed[0]!, keyed[1]!],
        redTeamLlmModel: keyed[0]!
      },
      random: () => 0
    });
    expect(out.llmModel).toBe(keyed[1]);
    expect(out.greenSeat?.startedAtNamedFallback).toBe(true);
  });

  // ST-4692 final review (money-path-2): the F2 repair kept Green's NAMED start off the one line
  // Red's usable named fallbacks are on; Green's DRAW from its chosen models must stay off it too.
  // Red's chosen models have no key, so Red starts at its named fallback, which is Green's member A:
  // had Green drawn A, Red would skip it as the proposer's line and the opening would be held.
  it("Green's draw stays off the one line Red's named start can review with, whatever the draw", async () => {
    const { userId, keyed, unkeyed } = await openAiOnlyUser("named-start-green-draw-avoid");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const memberA = keyed[0]!;
    const memberB = keyed[1]!;
    for (const r of [0, 0.25, 0.5, 0.75, 0.99]) {
      const out = await resolveModelRotationForRun({
        userId,
        accountId: "acct-green-draw-avoid",
        runId: randomUUID(),
        policy: {
          llmModel: LLM_MODEL_ROTATION_SENTINEL,
          llmRotationModels: [memberA, memberB],
          llmRotationMode: "random",
          redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
          redTeamRotationModels: [unkeyed[0]!],
          redTeamFallbackModels: [memberA]
        },
        random: () => r
      });
      expect(out.llmModel).toBe(memberB);
      expect(out.redTeamLlmModel).toBe(memberA);
      expect(out.redUnavailable).toBeUndefined();
      expect(out.redSeat?.startedAtNamedFallback).toBe(true);
      // The member Green skipped is on its receipt, with why.
      expect(out.greenSeat?.notes?.unservableMembers).toContainEqual({ model: memberA, reason: "same model line the Red Team reviews with" });
    }
  });
});

describe("Chosen entries that are not models (ST-4692 final review, console-ui-3)", () => {
  it("records the old marker as an old entry, non-model text as not a model ID and an over-long id as longer than 64 characters, never as no longer offered", async () => {
    const { userId, keyed } = await openAiOnlyUser("chosen-not-models");
    const { resolveModelRotationForRun, ignoredChosenEntryNote, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { seatModelNoteLines } = await import("../src/lib/model-note-lines");
    const { OVER_LENGTH_MODEL_ID_REASON } = await import("../src/lib/model-rotation-selection");
    // ST-4692 final repair (R-A): the Strategy page and the save name such an id by its length.
    expect(OVER_LENGTH_MODEL_ID_REASON).toBe("longer than 64 characters");
    const longId = `vendor/${"m".repeat(70)}`;
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-chosen-not-models",
      runId: randomUUID(),
      policy: {
        llmModel: LLM_MODEL_ROTATION_SENTINEL,
        // Stored on main, which accepted any id of at most 64 characters (and older data more).
        llmRotationModels: [LLM_MODEL_ROTATION_SENTINEL, "bad id", "custom:", `custom:${longId}`, "gpt-5.6-luna", keyed[0]!]
      },
      random: () => 0
    });
    expect(out.llmModel).toBe(keyed[0]);
    const cut = `${longId.slice(0, 61)}...`;
    expect(cut).toHaveLength(64);
    expect(out.greenSeat?.notes?.unservableMembers).toEqual([
      { model: "(old entry)", reason: "an old setting, not a model" },
      { model: "bad id", reason: "not a model ID" },
      { model: cut, reason: "longer than 64 characters" },
      { model: "gpt-5.6-luna", reason: "no longer offered" }
    ]);
    // The cut is shown by its "...", so the receipt is not marked as having lost entries.
    expect(out.greenSeat?.notes?.setTruncated).toBeUndefined();
    const lines = seatModelNoteLines({ mode: "set-thin-history", ...out.greenSeat?.notes });
    expect(lines).toEqual([
      "Chosen models that could not run: gpt-5.6-luna (no longer offered).",
      `Chosen models left out: (old entry) (an old setting, not a model), bad id (not a model ID), ${cut} (longer than 64 characters).`
    ]);
    for (const line of lines) {
      expect(line).not.toContain(LLM_MODEL_ROTATION_SENTINEL);
      expect(line).not.toContain("custom:");
    }
    // The single-entry helper, each case.
    expect(ignoredChosenEntryNote(`custom:${LLM_MODEL_ROTATION_SENTINEL}`)).toEqual({ model: "(old entry)", reason: "an old setting, not a model" });
    expect(ignoredChosenEntryNote("custom:bad\nid")).toEqual({ model: "bad\nid", reason: "not a model ID" });
    expect(ignoredChosenEntryNote(`x${"y".repeat(64)}`)).toEqual({ model: `x${"y".repeat(60)}...`, reason: "longer than 64 characters" });
    // Text that is not a model id stays "not a model ID" whatever its length, cut the same way.
    expect(ignoredChosenEntryNote(`a b${"c".repeat(70)}`)).toEqual({ model: `a b${"c".repeat(58)}...`, reason: "not a model ID" });
    expect(ignoredChosenEntryNote("gpt-5.6-luna")).toEqual({ model: "gpt-5.6-luna", reason: "no longer offered" });
  });

  it("the held Red message names the same words, not the raw marker", async () => {
    const { userId, keyed, unkeyed } = await openAiOnlyUser("chosen-not-models-red");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-chosen-not-models-red",
      runId: randomUUID(),
      policy: { llmModel: keyed[0]!, redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: [LLM_MODEL_ROTATION_SENTINEL, unkeyed[0]!] },
      random: () => 0
    });
    expect(out.redUnavailable?.message).toContain(`No model in the Red Model(s) list can run: ${unkeyed[0]} (no API key), (old entry) (an old setting, not a model).`);
    expect(out.redUnavailable?.message).not.toContain(LLM_MODEL_ROTATION_SENTINEL);
  });
});

describe("A stored named fallback over 64 characters at run time (ST-4692 final review, settings-contract-2)", () => {
  it("is still served as typed when it has a key and a route (live behaviour unchanged)", async () => {
    const { userId, unkeyed } = await openAiOnlyUser("long-named-keyed");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    // 70 characters, model-id characters only; an OpenAI-family id, so this user's key resolves.
    const longKeyed = `some-lab/${"m".repeat(61)}`;
    expect(longKeyed).toHaveLength(70);
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-long-named-keyed",
      runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [unkeyed[0]!], llmFallbackModels: [longKeyed] },
      random: () => 0
    });
    expect(out.llmModel).toBe(longKeyed);
    expect(out.greenSeat?.startedAtNamedFallback).toBe(true);
  });

  it("skipped for another reason (no key), it is on the receipt, cut, and the receipt says it was cut", async () => {
    const { userId, keyed, unkeyed } = await openAiOnlyUser("long-named-unkeyed");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { seatModelNoteLines } = await import("../src/lib/model-note-lines");
    // An Anthropic-family id: this user holds no Anthropic key.
    const longUnkeyed = `claude-lab/${"m".repeat(59)}`;
    expect(longUnkeyed).toHaveLength(70);
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-long-named-unkeyed",
      runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [unkeyed[0]!], llmFallbackModels: [longUnkeyed, keyed[0]!] },
      random: () => 0
    });
    expect(out.llmModel).toBe(keyed[0]);
    const skipped = out.greenSeat?.notes?.skippedFallbacks ?? [];
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.reason).toBe("no API key");
    expect(skipped[0]!.model).toHaveLength(64);
    expect(skipped[0]!.model.startsWith(longUnkeyed.slice(0, 63))).toBe(true);
    expect(skipped[0]!.model.endsWith("…")).toBe(true);
    expect(out.greenSeat?.notes?.setTruncated).toBe(true);
    const lines = seatModelNoteLines({ mode: "set-thin-history", ...out.greenSeat?.notes });
    expect(lines).toContain(`Fallback models skipped: ${skipped[0]!.model} (no API key).`);
    expect(lines).toContain("Some entries were left off this record to keep it short.");
  });
});

describe("ruling 7: Red starts at its named fallbacks before the opening is held", () => {
  it("only_proposer: the named fallback reviews; one on the proposer's line is skipped with a reason (D1)", async () => {
    const { userId, keyed } = await openAiOnlyUser("named-start-red-proposer");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const runId = randomUUID();
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-named-red-proposer",
      runId,
      policy: {
        llmModel: keyed[0]!,
        redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
        // Green's own model and an unmarked retired tick: two stored lines, not the owner's pair.
        redTeamRotationModels: [keyed[0]!, "gpt-5.6-luna"],
        redTeamFallbackModels: [keyed[0]!, keyed[1]!]
      },
      random: () => 0
    });
    expect(out.llmModel).toBeUndefined();
    expect(out.redTeamLlmModel).toBe(keyed[1]);
    expect(out.redUnavailable).toBeUndefined();
    expect(out.redSeat).toMatchObject({ ownerSet: true, startedAtNamedFallback: true, failoverOrder: [] });
    expect(out.redSeat?.notes?.unservableMembers).toEqual([
      { model: keyed[0], reason: "same model line as the proposer" },
      { model: "gpt-5.6-luna", reason: "no longer offered" }
    ]);
    // keyed[0] is one of the chosen models, judged with them.
    expect(out.redSeat?.notes?.skippedFallbacks).toEqual([{ model: keyed[0], reason: "one of the chosen models" }]);
    out.commit();
    expect((await pickAudits(userId, runId)).find((row) => row.seat === "red")).toMatchObject({
      model: keyed[1],
      startedAtNamedFallback: true,
      servedFrom: "named-fallback"
    });
  });

  it("a named fallback on the proposer's model line is skipped with that reason, and the opening is held naming both lists", async () => {
    const { userId, keyed, unkeyed } = await openAiOnlyUser("named-start-red-held");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const runId = randomUUID();
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-named-red-held",
      runId,
      policy: {
        llmModel: keyed[0]!,
        redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
        redTeamRotationModels: [unkeyed[0]!],
        // Green's own model as Red's only named fallback: never a reviewer of Green's trade (D1).
        redTeamFallbackModels: [keyed[0]!]
      },
      random: () => 0
    });
    expect(out.redTeamLlmModel).toBe("");
    expect(out.redSeat).toBeUndefined();
    expect(out.redUnavailable?.reason).toBe("no_servable_member");
    expect(out.redUnavailable?.message).toBe(
      `No model in the Red Model(s) list can run: ${unkeyed[0]} (no API key).${GAP}` +
        `No named fallback can review either: ${keyed[0]} (same model line as the proposer).${GAP}` +
        `Add an API key under Connections → API keys or change the Red Model(s) under Strategy → Models.${GAP}` +
        `The opening is held for your approval.`
    );
    expect(out.redUnavailable?.notes?.skippedFallbacks).toEqual([{ model: keyed[0], reason: "same model line as the proposer" }]);
    // Neither seat drew (Green is a single model): the one early receipt carries Red's notes.
    const audits = await pickAudits(userId, runId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      redUnavailable: { reason: "no_servable_member", notes: { skippedFallbacks: [{ model: keyed[0], reason: "same model line as the proposer" }] } }
    });
  });

  it("only_proposer with a named entry that is the proposer's own chosen model: held, with the entry noted as one of the chosen models", async () => {
    const { userId, keyed } = await openAiOnlyUser("named-start-red-only");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { openRouterSlugFor } = await import("../src/lib/llm-model-catalog");
    // The wire spelling of a chosen model is the same model by its own id (lead decision D4).
    const wireSpelling = openRouterSlugFor(keyed[0]!);
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-named-red-only",
      runId: randomUUID(),
      policy: {
        // Green's stored list is two model lines (one an unmarked retired tick), so this is not the
        // owner's explicit same-model pair; Green can only serve keyed[0].
        llmModel: LLM_MODEL_ROTATION_SENTINEL,
        llmRotationModels: [keyed[0]!, "gpt-5.6-luna"],
        redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
        redTeamRotationModels: [keyed[0]!],
        redTeamFallbackModels: [wireSpelling]
      },
      random: () => 0
    });
    expect(out.llmModel).toBe(keyed[0]);
    expect(out.redTeamLlmModel).toBe("");
    expect(out.redUnavailable?.reason).toBe("only_proposer");
    expect(out.redUnavailable?.message).toContain("The Red Model(s) list holds no model other than the one that proposed this trade");
    expect(out.redUnavailable?.message).toContain(`No named fallback can review either: ${wireSpelling} (one of the chosen models).`);
    expect(out.redUnavailable?.notes).toEqual({
      unservableMembers: [{ model: keyed[0], reason: "same model line as the proposer" }],
      skippedFallbacks: [{ model: wireSpelling, reason: "one of the chosen models" }]
    });
  });

  it("others_unservable: the other chosen line has no key, so Red starts at its named fallback", async () => {
    const { userId, keyed, unkeyed } = await openAiOnlyUser("named-start-red-others");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-named-red-others",
      runId: randomUUID(),
      policy: {
        llmModel: keyed[0]!,
        redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
        redTeamRotationModels: [keyed[0]!, unkeyed[0]!],
        redTeamFallbackModels: [unkeyed[1]!, keyed[2]!]
      },
      random: () => 0
    });
    expect(out.redTeamLlmModel).toBe(keyed[2]);
    expect(out.redSeat?.startedAtNamedFallback).toBe(true);
    expect(out.redSeat?.notes?.unservableMembers).toEqual([
      { model: keyed[0], reason: "same model line as the proposer" },
      { model: unkeyed[0], reason: "no API key" }
    ]);
    expect(out.redSeat?.notes?.skippedFallbacks).toEqual([{ model: unkeyed[1], reason: "no API key" }]);
  });

  it("no_servable_member with a fixed Green: the early exit is not taken while a Red named fallback can review", async () => {
    const { userId, keyed, unkeyed } = await openAiOnlyUser("named-start-red-none");
    const { resolveModelRotationForRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-named-red-none",
      runId: randomUUID(),
      policy: {
        llmModel: keyed[0]!,
        redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
        redTeamRotationModels: [unkeyed[0]!],
        redTeamFallbackModels: [keyed[1]!]
      },
      random: () => 0
    });
    expect(out.redTeamLlmModel).toBe(keyed[1]);
    expect(out.emptyReason).toBeUndefined();
    expect(out.redSeat?.startedAtNamedFallback).toBe(true);
  });

  it("a live Green pin that forces Red's only line: Red starts at its named fallback instead of being held", async () => {
    const userId = await openRouterUser("named-start-red-pin");
    const { resolveModelRotationForRun, eligibleRotationPool, greenFirstPickPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { isSameModelLine } = await import("../src/lib/model-identity");
    const { rotationSetSelection } = await import("../src/lib/model-rotation-selection");
    const { pool } = await eligibleRotationPool(userId);
    const candidates = greenFirstPickPool(rotationSetSelection(pool).catalog);
    const shared = candidates[0]!;
    const other = candidates.find((id) => !isSameModelLine(id, shared))!;
    const third = candidates.find((id) => !isSameModelLine(id, shared) && !isSameModelLine(id, other))!;
    const base = {
      llmModel: LLM_MODEL_ROTATION_SENTINEL,
      redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
      llmRotationModels: [shared, other],
      redTeamRotationModels: [shared],
      llmRotationMode: "random" as const,
      redTeamRotationMode: "random" as const,
      rotationPin: { green: shared, label: "live on Red's line" }
    };
    const held = await resolveModelRotationForRun({ userId, accountId: "acct-pin", runId: randomUUID(), policy: base, random: () => 0 });
    expect(held.llmModel).toBe(shared);
    expect(held.redTeamLlmModel).toBe("");
    const started = await resolveModelRotationForRun({
      userId,
      accountId: "acct-pin",
      runId: randomUUID(),
      policy: { ...base, redTeamFallbackModels: [shared, third] },
      random: () => 0
    });
    expect(started.llmModel).toBe(shared);
    expect(started.redTeamLlmModel).toBe(third);
    expect(started.redSeat?.notes?.skippedFallbacks).toEqual([{ model: shared, reason: "one of the chosen models" }]);
  });

  it("the review outside a run starts at the named fallback too, and says which entries are named", async () => {
    const { userId, keyed, unkeyed } = await openAiOnlyUser("named-start-red-outside");
    const { resolveRotatingRedSeatOutsideRun, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const resolved = await resolveRotatingRedSeatOutsideRun({
      userId,
      policy: {
        llmModel: keyed[0]!,
        redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
        redTeamRotationModels: [unkeyed[0]!],
        redTeamFallbackModels: [unkeyed[1]!, keyed[1]!, keyed[2]!]
      },
      proposerModel: keyed[0]!
    });
    expect(resolved?.model).toBe(keyed[1]);
    // The rest of the named list follows in its order; the unkeyed entry is judged again (and
    // skipped with its reason) at call time.
    expect(resolved?.fallbacks).toEqual([unkeyed[1], keyed[2]]);
    expect(resolved?.namedFallbacks).toEqual([keyed[1], unkeyed[1], keyed[2]]);
    expect(resolved?.seat).toMatchObject({ ownerSet: true, startedAtNamedFallback: true, set: [] });
    expect(resolved?.seat.notes?.skippedFallbacks).toEqual([{ model: unkeyed[1], reason: "no API key" }]);
    // Nothing can review: held, the receipt names the named fallbacks too.
    const reasons: Array<{ reason: string; notes?: unknown }> = [];
    const none = await resolveRotatingRedSeatOutsideRun({
      userId,
      policy: {
        llmModel: keyed[0]!,
        redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
        redTeamRotationModels: [unkeyed[0]!],
        redTeamFallbackModels: [unkeyed[1]!]
      },
      proposerModel: keyed[0]!,
      onUnavailable: (why) => reasons.push(why)
    });
    expect(none).toBeUndefined();
    expect(reasons[0]).toMatchObject({ reason: "no_servable_member", notes: { skippedFallbacks: [{ model: unkeyed[1], reason: "no API key" }] } });
    // A review that draws from its chosen models records blank and old named entries too (they are
    // dropped from its chain before any call could note them).
    const drawn = await resolveRotatingRedSeatOutsideRun({
      userId,
      policy: {
        llmModel: keyed[0]!,
        redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL,
        redTeamRotationModels: [keyed[1]!],
        redTeamFallbackModels: ["", LLM_MODEL_ROTATION_SENTINEL, keyed[2]!]
      },
      proposerModel: keyed[0]!
    });
    expect(drawn?.model).toBe(keyed[1]);
    expect(drawn?.fallbacks).toEqual([keyed[2]]);
    expect(drawn?.namedFallbacks).toEqual([keyed[2]]);
    expect(drawn?.seat.notes?.skippedFallbacks).toEqual([
      { model: "(blank)", reason: "blank entry, not a model" },
      { model: "(old entry)", reason: "an old setting, not a model" }
    ]);
  });

  it("the owner's explicit same-model pair lets a named fallback on that line start (D1's one exception)", async () => {
    const { userId, keyed, unkeyed } = await openAiOnlyUser("named-start-pair");
    const { planNamedFallbackStart } = await import("../src/lib/model-rotation");
    const skipped = planNamedFallbackStart({ named: [keyed[0]!], storedSet: [unkeyed[0]!], seat: "red", userId, proposer: keyed[0]! });
    expect(skipped).toEqual({ skipped: [{ model: keyed[0], reason: "same model line as the proposer" }] });
    const paired = planNamedFallbackStart({ named: [keyed[0]!], storedSet: [unkeyed[0]!], seat: "red", userId, proposer: keyed[0]!, allowProposerLine: true });
    expect(paired).toEqual({ model: keyed[0], skipped: [] });
  });
});

describe("the Run-once precheck helper (ruling 7)", () => {
  it("lets the run through when a named fallback can start, and names them when none can", async () => {
    const { userId, keyed, unkeyed } = await openAiOnlyUser("named-start-precheck");
    const { eligibleRotationPool, modelSetUnservableBeforeRun, rotationSetExtraCandidates } = await import("../src/lib/model-rotation");
    const set = [unkeyed[0]!];
    const eligible = await eligibleRotationPool(userId, rotationSetExtraCandidates(set));
    expect(modelSetUnservableBeforeRun(set, "green", eligible, userId, [unkeyed[1]!, keyed[0]!])).toBeUndefined();
    const refused = modelSetUnservableBeforeRun(set, "green", eligible, userId, [unkeyed[1]!]);
    expect(refused?.reason).toBe("no_servable_member");
    expect(refused?.message).toContain(`No named fallback can run either: ${unkeyed[1]} (no API key).`);
    // Without a named list: unchanged (the chosen models only).
    expect(modelSetUnservableBeforeRun(set, "green", eligible, userId)?.message).not.toContain("named fallback");
  });
});

describe("named list helpers", () => {
  it("after a named start, the rest of the named list follows in its order (an entry judged unable to start is judged again at call time)", async () => {
    const { namedFallbacksAfterSet } = await import("../src/lib/model-rotation");
    expect(namedFallbacksAfterSet({ named: ["a-1", "b-1", "c-1", "d-1"], storedSet: ["x-1"], pick: "b-1" })).toEqual(["a-1", "c-1", "d-1"]);
  });

  it("namedFallbackEntryNotes records a blank, a non-text value and the old marker; a model id is not a note", async () => {
    const { namedFallbackEntryNotes } = await import("../src/lib/model-rotation");
    expect(namedFallbackEntryNotes(["gpt-6-luna", "", "  ", 7, "__rotate__"])).toEqual([
      { model: "(blank)", reason: "blank entry, not a model" },
      { model: "(blank)", reason: "blank entry, not a model" },
      { model: "(blank)", reason: "blank entry, not a model" },
      { model: "(old entry)", reason: "an old setting, not a model" }
    ]);
    expect(namedFallbackEntryNotes(undefined)).toEqual([]);
  });

  it("seatRunNotes bounds every list, merges duplicates, and says so with setTruncated", async () => {
    const { seatRunNotes, boundedSkipNotes } = await import("../src/lib/model-rotation");
    expect(seatRunNotes({})).toEqual({});
    const many = Array.from({ length: 25 }, (_, i) => ({ model: `vendor/model-${i}`, reason: "no API key" }));
    const bounded = seatRunNotes({ unservableMembers: many });
    expect(bounded.unservableMembers).toHaveLength(20);
    expect(bounded.setTruncated).toBe(true);
    const longId = `vendor/${"x".repeat(80)}`;
    const cut = boundedSkipNotes([{ model: longId, reason: "no API key" }, { model: longId, reason: "no API key" }]);
    expect(cut.notes).toHaveLength(1);
    expect(cut.notes[0]!.model).toHaveLength(64);
    expect(cut.notes[0]!.model.endsWith("…")).toBe(true);
    expect(cut.cut).toBe(true);
    expect(seatRunNotes({ coolingMembers: ["a"], coolingFailOpen: true, historyUnavailable: true })).toEqual({
      coolingMembers: ["a"],
      coolingFailOpen: true,
      historyUnavailable: true
    });
  });
});

describe("run-time notes of the draw", () => {
  it("cooling members and the all-cooling fail open are on the seat receipt", async () => {
    const userId = await openRouterUser("notes-cooling");
    const { resolveModelRotationForRun, recordOpenRouterModelNotFound, clearOpenRouterModelCooldowns, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } =
      await import("../src/lib/model-rotation");
    const { openRouterSlugFor } = await import("../src/lib/llm-model-catalog");
    const { isSameModelLine } = await import("../src/lib/model-identity");
    clearOpenRouterModelCooldowns();
    const { pool } = await eligibleRotationPool(userId);
    const a = pool[0]!;
    const b = pool.find((model) => !isSameModelLine(model, a))!;
    try {
      // This user's 403 on `a`: paused, `b` serves.
      recordOpenRouterModelNotFound(openRouterSlugFor(a), { status: 403, userId, detail: "access denied" });
      const one = await resolveModelRotationForRun({
        userId,
        accountId: "acct-cooling",
        runId: randomUUID(),
        policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [a, b] },
        random: () => 0
      });
      expect(one.llmModel).toBe(b);
      expect(one.greenSeat?.notes?.coolingMembers).toEqual([a]);
      expect(one.greenSeat?.notes?.coolingFailOpen).toBeUndefined();
      // Both paused: the draw uses them anyway, and says so.
      recordOpenRouterModelNotFound(openRouterSlugFor(b), { status: 403, userId, detail: "access denied" });
      const both = await resolveModelRotationForRun({
        userId,
        accountId: "acct-cooling",
        runId: randomUUID(),
        policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [a, b] },
        random: () => 0
      });
      expect([a, b]).toContain(both.llmModel);
      expect(both.greenSeat?.notes).toMatchObject({ coolingMembers: [a, b], coolingFailOpen: true });
    } finally {
      clearOpenRouterModelCooldowns();
    }
  });

  it("a history read that fails draws with equal odds and says so (Favor less-used models only)", async () => {
    const userId = await openRouterUser("notes-history");
    const { resolveModelRotationForRun, modelSetHistoryRead, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { getDb } = await import("../src/lib/db");
    const { pool } = await eligibleRotationPool(userId);
    const set = pool.slice(0, 2);
    const db = getDb();
    db.exec("ALTER TABLE llm_usage RENAME TO llm_usage_hidden_for_test");
    try {
      expect(modelSetHistoryRead(userId, "green").unavailable).toBe(true);
      const thin = await resolveModelRotationForRun({
        userId,
        accountId: "acct-history",
        runId: randomUUID(),
        policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: set },
        random: () => 0
      });
      expect(thin.greenSeat?.notes?.historyUnavailable).toBe(true);
      const random = await resolveModelRotationForRun({
        userId,
        accountId: "acct-history",
        runId: randomUUID(),
        policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: set, llmRotationMode: "random" },
        random: () => 0
      });
      // Equal odds was the method anyway: nothing was lost.
      expect(random.greenSeat?.notes?.historyUnavailable).toBeUndefined();
    } finally {
      db.exec("ALTER TABLE llm_usage_hidden_for_test RENAME TO llm_usage");
    }
    expect(modelSetHistoryRead(userId, "green").unavailable).toBe(false);
  });

  it("a set with nothing to skip stamps exactly today's receipt (no notes field)", async () => {
    const userId = await openRouterUser("notes-none");
    const { resolveModelRotationForRun, eligibleRotationPool, LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/model-rotation");
    const { pool } = await eligibleRotationPool(userId);
    const out = await resolveModelRotationForRun({
      userId,
      accountId: "acct-none",
      runId: randomUUID(),
      policy: { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: [pool[0]!] },
      random: () => 0
    });
    expect(out.greenSeat).toEqual({ selectionMode: "set-thin-history", set: [pool[0]], ownerSet: true, failoverOrder: [] });
  });
});

describe("ledger and ops keep the new receipt fields, bounded", () => {
  it("normalizeSeatModelSelection keeps servedFrom and the notes, and marks a cut with setTruncated", async () => {
    const { normalizeSeatModelSelection } = await import("../src/lib/model-decision-ledger");
    const full = {
      mode: "set-thin-history",
      servedFrom: "named-fallback",
      unservableMembers: [{ model: "claude-sonnet-latest", reason: "no API key" }],
      coolingMembers: ["gemini-4-hydrogen"],
      coolingFailOpen: true,
      historyUnavailable: true,
      skippedFallbacks: [{ model: "gpt-6-luna", reason: "same model line as the proposer" }]
    };
    expect(normalizeSeatModelSelection(full)).toEqual(full);
    expect(normalizeSeatModelSelection({ mode: "single", servedFrom: "pool" })).toEqual({ mode: "single" });
    expect(normalizeSeatModelSelection({ mode: "single", skippedFallbacks: [{ model: "", reason: "x" }, 7, null] })).toEqual({ mode: "single" });
    const many = normalizeSeatModelSelection({
      mode: "set-random",
      skippedFallbacks: Array.from({ length: 30 }, (_, i) => ({ model: `m-${i}`, reason: "no API key" }))
    });
    expect(many?.skippedFallbacks).toHaveLength(20);
    expect(many?.setTruncated).toBe(true);
    // An over-long set member is dropped from the stamp, and the stamp says it lost something.
    const long = normalizeSeatModelSelection({ mode: "set-random", set: ["gemini-4-neon", "x".repeat(65)] });
    expect(long).toEqual({ mode: "set-random", set: ["gemini-4-neon"], setTruncated: true });
    expect(normalizeSeatModelSelection({ mode: "set-random", setTruncated: true })).toEqual({ mode: "set-random", setTruncated: true });
  });

  it("the ops run list reads servedFrom from the completed Green step and counts Red's reviews by kind", async () => {
    const { summarizeRunLlm } = await import("../src/lib/ops-runs");
    const audits = [
      { kind: "llm_step", at: "2026-12-02T15:00:00.000Z", payload: { step: "bull", status: "completed", model: "openai/gpt-6-luna", servedFrom: "named-fallback" } }
    ];
    const proposals = [
      { runId: "r", status: "proposed", held: false, redVerdict: "approve", reviewedByModel: "x", greenServedFrom: "named-fallback" as const, redServedFrom: "chosen" as const },
      { runId: "r", status: "proposed", held: false, redVerdict: "approve", reviewedByModel: "y", greenServedFrom: "named-fallback" as const, redServedFrom: "named-fallback" as const },
      { runId: "r", status: "proposed", held: true, redVerdict: "unavailable", reviewedByModel: null, greenServedFrom: "named-fallback" as const, redServedFrom: null }
    ];
    const summary = summarizeRunLlm(audits as never, proposals, null);
    expect(summary.green.servedFrom).toBe("named-fallback");
    expect(summary.red.servedFrom).toEqual({ chosen: 1, namedFallback: 1 });
    // Older runs carry neither: the fields are absent.
    const older = summarizeRunLlm([] as never, [{ runId: "r", status: "proposed", held: false, redVerdict: "approve", reviewedByModel: "x" }], null);
    expect(older.green.servedFrom).toBeUndefined();
    expect(older.red.servedFrom).toBeUndefined();
  });
});

describe("usage budget: the run-level note (D16, never silent)", () => {
  it("names a downgrade kept off for the Red Team's sake, for each team, and a plain downgrade", async () => {
    const { budgetRunModelNotes } = await import("../src/lib/usage-budget");
    const green = budgetRunModelNotes(
      {
        downgraded: false,
        sameModelLineException: { seat: "green", wouldHaveUsed: "claude-haiku-latest", uses: "claude-sonnet-latest", outcome: "not_downgraded", otherSeatModel: "claude-haiku-latest" }
      },
      { llmModel: "claude-sonnet-latest", redTeamLlmModel: "claude-haiku-latest" }
    );
    expect(green.downgradeWithheld).toEqual({
      team: "green",
      reason:
        "Usage budget: the Green Team kept claude-sonnet-latest instead of the cheaper claude-haiku-latest, because that is the Red Team's model line (claude-haiku-latest) and the Red Team has no other reviewer."
    });
    expect(green.notes).toEqual([green.downgradeWithheld!.reason]);
    const red = budgetRunModelNotes(
      {
        downgraded: true,
        llmModel: "claude-haiku-latest",
        sameModelLineException: { seat: "red", wouldHaveUsed: "claude-haiku-latest", uses: "claude-sonnet-latest", outcome: "not_downgraded", otherSeatModel: "claude-haiku-latest" }
      },
      { llmModel: "claude-opus-latest", redTeamLlmModel: "claude-sonnet-latest" }
    );
    expect(red.downgradeWithheld?.team).toBe("red");
    expect(red.notes).toEqual([
      "Usage budget: the Green Team runs on claude-haiku-latest instead of claude-opus-latest.",
      red.downgradeWithheld!.reason
    ]);
    expect(budgetRunModelNotes({ downgraded: false }, { llmModel: "a" })).toEqual({ notes: [] });
  });
});
