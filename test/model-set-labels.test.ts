/**
 * ST-4692 (owner rulings 1, 3, 4, 5 and 7, Dec 2, 2026): the shared labels and default method in
 * src/lib/model-set-labels.ts, and the dropped-entry reporting that the settings saves use
 * (src/lib/model-rotation-selection.ts, src/lib/strategy-model-settings.ts).  The route-level
 * contract (both routes, the audit row) is pinned in test/policy-ios-contract-fixture.test.ts.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DROPPED_MODEL_ENTRIES_MAX,
  DROPPED_MODEL_ENTRY_MAX_TEXT,
  boundDroppedModelEntries,
  droppedEntryReference,
  MODEL_LIST_FIELD_WORDS,
  normalizeRotationModelSelection,
  sameModelRepeatSentence,
  sameModelRepeats,
  withoutStoredLegacyModelEntries,
  type DroppedModelEntry
} from "../src/lib/model-rotation-selection";
import { SENTENCE_GAP as CONSOLE_SENTENCE_GAP } from "../app/console/lib/format";
import {
  MODEL_ENTRY_FIELD_LABELS,
  MODEL_SET_METHOD_LABELS,
  MODEL_SET_ORDER_SENTENCE,
  MODEL_SET_TEAM_LABELS,
  droppedDuplicateKeptEntry,
  droppedModelEntriesMoreSentence,
  droppedModelEntrySentence,
  effectiveModelSetMethod,
  modelEntryFieldLabel,
  modelSetMethodLabel
} from "../src/lib/model-set-labels";

/** Owner ruling 3: words that must never reach the screen (whole words, so "model" is fine). */
const BANNED = [/\bseats?\b/i, /\bmodes?\b/i, /\bthin[- ]history\b/i, /\bsentinel\b/i, /\brotations?\b/i, /\bmodel sets?\b/i];

function assertPlain(text: string) {
  for (const word of BANNED) expect(text, `${JSON.stringify(text)} has ${word}`).not.toMatch(word);
  // Single sentences only here, so no sentence gap is needed, and never two plain spaces.
  expect(text).not.toMatch(/ {2}/);
}

describe("model-set-labels: the words on screen", () => {
  it("names the two team fields and the two methods in plain words", () => {
    expect(MODEL_SET_TEAM_LABELS).toEqual({ green: "Green Model(s)", red: "Red Model(s)" });
    expect(MODEL_SET_METHOD_LABELS).toEqual({ random: "Equal odds", "thin-history": "Favor less-used models" });
    for (const text of [...Object.values(MODEL_SET_TEAM_LABELS), ...Object.values(MODEL_SET_METHOD_LABELS), ...Object.values(MODEL_ENTRY_FIELD_LABELS)]) {
      assertPlain(text);
    }
  });

  it("uses Favor less-used models when no method is saved, and the run's own rule for anything stored", () => {
    expect(effectiveModelSetMethod(undefined)).toBe("thin-history");
    expect(effectiveModelSetMethod(null)).toBe("thin-history");
    expect(effectiveModelSetMethod("weighted")).toBe("thin-history");
    expect(effectiveModelSetMethod("random")).toBe("random");
    expect(effectiveModelSetMethod("thin-history")).toBe("thin-history");
    expect(modelSetMethodLabel(undefined)).toBe("Favor less-used models");
    expect(modelSetMethodLabel("random")).toBe("Equal odds");
  });

  it("states the attempt order in one plain sentence", () => {
    assertPlain(MODEL_SET_ORDER_SENTENCE);
    expect(MODEL_SET_ORDER_SENTENCE.match(/[.!?]/g)).toEqual(["."]);
    expect(MODEL_SET_ORDER_SENTENCE.endsWith(".")).toBe(true);
    expect(MODEL_SET_ORDER_SENTENCE).toContain("other chosen models are tried first");
    expect(MODEL_SET_ORDER_SENTENCE).toContain("fallback models in the order listed");
    expect(MODEL_SET_ORDER_SENTENCE).toContain("nothing else is used");
  });

  it("uses the same field words in the server's per-entry save errors (ST-4692 repair web-12)", () => {
    expect(MODEL_LIST_FIELD_WORDS).toEqual(MODEL_ENTRY_FIELD_LABELS);
  });

  it("labels each list field a save can report, and falls back to the field name for an unknown one", () => {
    expect(modelEntryFieldLabel("llmRotationModels")).toBe("Green Model(s)");
    expect(modelEntryFieldLabel("redTeamRotationModels")).toBe("Red Model(s)");
    expect(modelEntryFieldLabel("llmFallbackModels")).toBe("Green Team Fallback Models");
    expect(modelEntryFieldLabel("redTeamFallbackModels")).toBe("Red Team Fallback Models");
    expect(modelEntryFieldLabel("somethingElse")).toBe("somethingElse");
  });

  // CHANGED (ST-4692 repair S3/C1, web-11): the reasons are the stable codes agreed with JET
  // (OWNER-RULINGS-2026-12-02 item 7), the over-40 count is its own sentence (no fake entry), the
  // old marker is "an old setting" and a hand-typed entry shows without "custom:".
  it("writes one plain sentence for each kind of left-out entry", () => {
    const sentences = [
      droppedModelEntrySentence({ field: "llmRotationModels", entry: "openai/gpt-6-luna", reason: "duplicate" }),
      droppedModelEntrySentence({ field: "redTeamFallbackModels", entry: "__rotate__", reason: "legacy_entry" }),
      droppedModelEntrySentence({ field: "redTeamRotationModels", entry: "custom:my-lab/x", reason: "duplicate" }),
      droppedModelEntriesMoreSentence(1, 11),
      droppedModelEntrySentence({ field: "llmFallbackModels", entry: "x", reason: "some_later_code" as DroppedModelEntry["reason"] })
    ];
    expect(sentences).toEqual([
      "Green Model(s): openai/gpt-6-luna is the same model as another entry, so the save kept only the other one.",
      "Red Team Fallback Models: an old setting (not a model) was removed because it is no longer allowed in a model list.",
      "Red Model(s): my-lab/x is the same model as another entry, so the save kept only the other one.",
      "10 more entries were also left out.",
      "Green Team Fallback Models: x was left out."
    ]);
    expect(droppedModelEntriesMoreSentence(2, 2)).toBe("");
    expect(droppedModelEntriesMoreSentence(1, undefined)).toBe("");
    expect(droppedModelEntriesMoreSentence(1, 2)).toBe("1 more entry was also left out.");
    for (const sentence of sentences) assertPlain(sentence);
  });

  // ST-4692 r3 (owner ruling 1: one wording on every surface): the web save sentence for a repeat
  // the save left out is the shared same-model sentence (`sameModelRepeatSentence`, the Strategy
  // page's and the run's Model Notes' words), naming the entry the save kept, read from the list
  // the save stored (`droppedDuplicateKeptEntry`), then "The save left it out." after the gap.
  it("says a repeat the save left out in the shared same-model words, naming the entry the save kept", () => {
    const GAP = "  ";
    const cases: Array<{ field: "llmRotationModels" | "redTeamRotationModels"; sent: string[]; sentences: string[] }> = [
      {
        field: "llmRotationModels",
        sent: ["gpt-6-1-sol", "gpt-6.1-sol", "gemini-4-neon"],
        sentences: [`Green Model(s): gpt-6-1-sol is the same model as gpt-6.1-sol, so a run uses it once.${GAP}The save left it out.`]
      },
      {
        field: "llmRotationModels",
        sent: ["gemini-4-neon", "gemini-4-neon", "gpt-6.1-sol"],
        sentences: [`Green Model(s): gemini-4-neon is listed more than once, so a run uses it once.${GAP}The save left it out.`]
      },
      {
        field: "redTeamRotationModels",
        sent: ["my-lab/model-a", "other-lab/model-a"],
        sentences: [`Red Model(s): other-lab/model-a is the same model as my-lab/model-a, so a run uses it once.${GAP}The save left it out.`]
      },
      {
        field: "redTeamRotationModels",
        sent: ["custom:my-lab/x", "custom:MY-LAB/X"],
        sentences: [`Red Model(s): MY-LAB/X is listed more than once, so a run uses it once.${GAP}The save left it out.`]
      },
      // Where the sent list's rule and the save differ, the sentence names what the save KEPT: the
      // save compares a hand-typed entry only with the other hand-typed entries...
      {
        field: "llmRotationModels",
        sent: ["gpt-6-luna", "custom:openai/gpt-6-luna", "custom:gpt-6-luna"],
        sentences: [`Green Model(s): gpt-6-luna is the same model as openai/gpt-6-luna, so a run uses it once.${GAP}The save left it out.`]
      },
      // ...and an unmarked entry is stored as its catalog name ("openai/gpt-6.1-sol" as "gpt-6.1-sol").
      {
        field: "llmRotationModels",
        sent: ["openai/gpt-6.1-sol", "gpt-6.1-sol"],
        sentences: [`Green Model(s): gpt-6.1-sol is listed more than once, so a run uses it once.${GAP}The save left it out.`]
      }
    ];
    for (const { field, sent, sentences } of cases) {
      const left: string[] = [];
      const saved = normalizeRotationModelSelection(field, sent, left);
      expect(saved.ok).toBe(true);
      const stored = saved.ok ? saved.value : [];
      const items: DroppedModelEntry[] = left.map((entry) => ({ field, entry: droppedEntryReference(entry), reason: "duplicate" }));
      expect(items.map((item) => droppedModelEntrySentence(item, droppedDuplicateKeptEntry(item, stored))), JSON.stringify(sent)).toEqual(sentences);
    }
    // The same words as the Strategy page's sentence for that list, where the save and the sent
    // list name the same kept entry.
    for (const sent of [["gpt-6-1-sol", "gpt-6.1-sol", "gemini-4-neon"], ["gemini-4-neon", "gemini-4-neon"]]) {
      const [repeat] = sameModelRepeats(sent);
      const left: string[] = [];
      const saved = normalizeRotationModelSelection("llmRotationModels", sent, left);
      const item: DroppedModelEntry = { field: "llmRotationModels", entry: left[0]!, reason: "duplicate" };
      expect(droppedModelEntrySentence(item, droppedDuplicateKeptEntry(item, saved.ok ? saved.value : []))).toBe(
        `Green Model(s): ${sameModelRepeatSentence(repeat!.entry, repeat!.sameAs)}${GAP}The save left it out.`
      );
    }
    // The gap is the console's sentence gap, U+00A0 then a space, byte for byte.
    const one = droppedModelEntrySentence({ field: "llmRotationModels", entry: "gpt-6-1-sol", reason: "duplicate" }, "gpt-6.1-sol");
    const gapAt = one.indexOf("once.") + "once.".length;
    expect([...Buffer.from(one.slice(gapAt, gapAt + 2), "utf8")]).toEqual([0xc2, 0xa0, 0x20]);
    expect(one.slice(gapAt, gapAt + 2)).toBe(CONSOLE_SENTENCE_GAP);
    expect(one).not.toMatch(/ {2}/);
  });

  it("keeps the generic sentence when the entry the save kept is not known", () => {
    const generic = "Green Model(s): gpt-6-1-sol is the same model as another entry, so the save kept only the other one.";
    const item: DroppedModelEntry = { field: "llmRotationModels", entry: "gpt-6-1-sol", reason: "duplicate" };
    // No stored list (an older server), an empty sameAs, or a stored list with no entry for it.
    expect(droppedDuplicateKeptEntry(item, undefined)).toBeUndefined();
    expect(droppedModelEntrySentence(item, droppedDuplicateKeptEntry(item, undefined))).toBe(generic);
    expect(droppedModelEntrySentence(item, "  ")).toBe(generic);
    expect(droppedDuplicateKeptEntry(item, ["gemini-4-neon"])).toBeUndefined();
    // A named fallback list never reports a repeat; were one to come, it has no kept entry.
    expect(droppedDuplicateKeptEntry({ field: "llmFallbackModels", entry: "gpt-6-1-sol", reason: "duplicate" }, ["gpt-6.1-sol"])).toBeUndefined();
    // Another reason code is untouched, whatever is passed.
    expect(droppedModelEntrySentence({ field: "llmRotationModels", entry: "foo_bar", reason: "legacy_entry" }, "gpt-6.1-sol")).toBe(
      "Green Model(s): foo_bar was removed because it is no longer allowed in a model list."
    );
    expect(droppedDuplicateKeptEntry({ field: "llmRotationModels", entry: "gpt-6-1-sol", reason: "legacy_entry" }, ["gpt-6.1-sol"])).toBeUndefined();
    // Two spellings of a retired row a run never serves: the save keeps one, and no run sentence
    // names it, so the generic sentence stays.
    const left: string[] = [];
    const saved = normalizeRotationModelSelection("llmRotationModels", ["gpt-5-6-sol", "gpt-5.6-sol", "gpt-5.6-sol"], left);
    expect(left).toEqual(["gpt-5.6-sol"]);
    const retired: DroppedModelEntry = { field: "llmRotationModels", entry: "gpt-5.6-sol", reason: "duplicate" };
    expect(droppedDuplicateKeptEntry(retired, saved.ok ? saved.value : [])).toBeUndefined();
    expect(droppedModelEntrySentence(retired, undefined)).toBe("Green Model(s): gpt-5.6-sol is the same model as another entry, so the save kept only the other one.");
  });
});

describe("dropped-entry reporting helpers", () => {
  it("normalizeRotationModelSelection reports each repeat as sent, and keeps its result shape", () => {
    const duplicates: string[] = [];
    const result = normalizeRotationModelSelection(
      "llmRotationModels",
      ["gpt-6-luna", " openai/gpt-6-luna ", "my-lab/a", "MY-LAB/A", "custom:old-x", "custom:OLD-X", "my-lab/a"],
      duplicates
    );
    expect(result).toEqual({ ok: true, value: ["gpt-6-luna", "my-lab/a", "custom:old-x"] });
    expect(duplicates).toEqual(["openai/gpt-6-luna", "MY-LAB/A", "custom:OLD-X", "my-lab/a"]);
    // Without a collector the call is exactly as before.
    expect(normalizeRotationModelSelection("llmRotationModels", ["my-lab/a", "my-lab/a"])).toEqual({ ok: true, value: ["my-lab/a"] });
  });

  it("withoutStoredLegacyModelEntries reports what it drops, and drops only a stored legacy entry", () => {
    const dropped: string[] = [];
    const kept = withoutStoredLegacyModelEntries(["gpt-6-luna", " __rotate__ ", "foo bar", "new bad"], ["__rotate__", "foo bar"], dropped);
    expect(kept).toEqual(["gpt-6-luna", "new bad"]);
    expect(dropped).toEqual(["__rotate__", "foo bar"]);
    expect(withoutStoredLegacyModelEntries("not a list", [], dropped)).toBe("not a list");
    expect(dropped).toHaveLength(2);
  });

  // CHANGED (ST-4692 repair S3/C1/C2/C3): at most 40 REAL entries (the total travels beside the
  // list, never as a fake "N more" entry); `entry` is model-id characters only ("_" for any other,
  // "..." for a cut); the 64-character bound is measured after a stored custom: marker.
  it("boundDroppedModelEntries keeps up to 40 real entries as model references, and cuts visibly", () => {
    const make = (n: number): DroppedModelEntry[] =>
      Array.from({ length: n }, (_, i) => ({ field: i < 30 ? "llmRotationModels" : "redTeamFallbackModels", entry: `m-${i}`, reason: "duplicate" }));
    expect(DROPPED_MODEL_ENTRIES_MAX).toBe(40);
    expect(DROPPED_MODEL_ENTRY_MAX_TEXT).toBe(64);
    expect(boundDroppedModelEntries([])).toEqual([]);
    expect(boundDroppedModelEntries(make(40))).toEqual(make(40));
    expect(boundDroppedModelEntries(make(45))).toEqual(make(40));
    const long = "x".repeat(100);
    const [shortened] = boundDroppedModelEntries([{ field: "llmFallbackModels", entry: long, reason: "legacy_entry" }]);
    expect(shortened!.entry).toBe(`${"x".repeat(61)}...`);
    expect(shortened!.entry).toHaveLength(64);
    const exact = "y".repeat(64);
    expect(boundDroppedModelEntries([{ field: "f", entry: exact, reason: "duplicate" }])[0]!.entry).toBe(exact);
    // A valid hand-typed id of 64 characters keeps its marker and is not cut (C3).
    const custom = `custom:${"z".repeat(64)}`;
    expect(boundDroppedModelEntries([{ field: "llmRotationModels", entry: custom, reason: "duplicate" }])[0]!.entry).toBe(custom);
    // Pasted text is never echoed back as sent (C2).
    expect(droppedEntryReference("foo bar\tbaz <b>x</b>")).toBe("foo_bar_baz__b_x_/b_");
    for (const item of boundDroppedModelEntries([{ field: "f", entry: "Bearer sk-abc def", reason: "legacy_entry" }])) {
      expect(item.entry).toMatch(/^[A-Za-z0-9._:/~-]+$/);
    }
  });
});

describe("normalizeStrategyModelPools reports every entry it leaves out", () => {
  // The helper's module imports the database module; keep any open on a per-run temp file.
  let originalDatabaseUrl: string | undefined;
  beforeAll(() => {
    originalDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = `file:${join(tmpdir(), `st-model-set-labels-${randomUUID()}.db`)}`;
  });
  afterAll(() => {
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  it("returns the dropped entries with field and reason, the total, and the fields, and nothing on a refusal", async () => {
    const { normalizeStrategyModelPools } = await import("../src/lib/strategy-model-settings");
    const { DEFAULT_POLICY } = await import("../src/lib/defaults");
    const policy = { ...DEFAULT_POLICY };
    const current = { llmRotationModels: ["gpt-6-luna", "__rotate__"], llmFallbackModels: ["foo bar"] };
    const result = normalizeStrategyModelPools(
      {
        llmRotationModels: ["gpt-6-luna", "__rotate__", "gpt-6-luna"],
        redTeamRotationModels: ["my-lab/a", "My-Lab/A"],
        llmFallbackModels: ["foo bar", "mistral-small-latest", "mistral-small-latest"],
        llmRotationMode: "random"
      },
      policy,
      current
    );
    // CHANGED (ST-4692 repair S3/C1/C2): stable reason codes, model-id characters only.
    expect(result).toEqual({
      dropped: [
        { field: "llmRotationModels", entry: "__rotate__", reason: "legacy_entry" },
        { field: "llmRotationModels", entry: "gpt-6-luna", reason: "duplicate" },
        { field: "redTeamRotationModels", entry: "My-Lab/A", reason: "duplicate" },
        { field: "llmFallbackModels", entry: "foo_bar", reason: "legacy_entry" }
      ],
      droppedTotal: 4,
      droppedFields: ["llmRotationModels", "redTeamRotationModels", "llmFallbackModels"]
    });
    expect(policy.llmRotationModels).toEqual(["gpt-6-luna"]);
    expect(policy.redTeamRotationModels).toEqual(["my-lab/a"]);
    // A named fallback list is the owner's ordered list: a repeat there is kept, not reported.
    expect(policy.llmFallbackModels).toEqual(["mistral-small-latest", "mistral-small-latest"]);
    expect(policy.llmRotationMode).toBe("random");

    const refused = normalizeStrategyModelPools({ llmRotationModels: ["a", "a", "bad entry"] }, { ...DEFAULT_POLICY }, {});
    // CHANGED (ST-4692 repair web-12): the refusal names the field in the owner's words.
    expect(refused.error).toBe('Green Model(s): "bad entry" is not a model ID (use only letters, digits and . _ : / ~ -).');
    expect(refused.dropped).toEqual([]);
    expect(refused.droppedTotal).toBe(0);
    // A body that touches no model list reports nothing.
    expect(normalizeStrategyModelPools({ maxDailyOrders: 3 }, { ...DEFAULT_POLICY }, {})).toEqual({ dropped: [], droppedTotal: 0, droppedFields: [] });
  });
});
