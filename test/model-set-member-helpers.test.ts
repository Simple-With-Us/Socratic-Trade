// ST-4692 review: two small contracts in src/lib/model-rotation-selection.ts that the fix workers
// build on.
//
// (a) Hand-typed set members (sets-runtime-5, ui-copy-intent-1).  The owner wants to type an older
//     model id into a Model Set.  A plain stored entry cannot tell an id typed by hand from a tick
//     the catalog retired later; a marked entry ("custom:gpt-5.6-sol") can.  Only the save
//     normaliser changes behaviour here, and only for marked entries.
//
// (b) The owner-explicit same-model pair (sets-runtime-1, -2, -4).  Red must not review with the
//     model that proposed, EXCEPT when the owner explicitly put the same single model on both seats.
//
// Pure helpers: no database is opened.
import { describe, expect, it } from "vitest";
import { LLM_MODEL_CATALOG, RETIRED_LLM_MODEL_CATALOG, displaySlugFor } from "../src/lib/llm-model-catalog";
import { canonicalModelId, isSameModelLine } from "../src/lib/model-identity";
import {
  HAND_TYPED_SET_MEMBER_MAX_ID_LENGTH,
  HAND_TYPED_SET_MEMBER_PREFIX,
  ROTATION_SELECTION_MAX_ENTRIES,
  ROTATION_SELECTION_MAX_ID_LENGTH,
  handTypedSetMember,
  isHandTypedSetMember,
  isOwnerExplicitSameModelPair,
  normalizeRotationModelSelection,
  plainSetMemberIds,
  setMemberModelId,
  storedSeatModelLines,
  type StoredSeatModelPolicy
} from "../src/lib/model-rotation-selection";

const SENTINEL = "__rotate__";

/** Stored data that bypassed the route: the helpers must tolerate it without a cast at the call site. */
function junk(value: unknown): StoredSeatModelPolicy {
  // Deliberately malformed stored data: this cast is the helper's whole purpose (the readers under test must tolerate it).
  return value as StoredSeatModelPolicy;
}

describe("hand-typed set member marker", () => {
  it("is the literal prefix custom:", () => {
    expect(HAND_TYPED_SET_MEMBER_PREFIX).toBe("custom:");
    // CHANGED (lead decision D3): the 64-character bound applies to the model id, not the marker.
    expect(HAND_TYPED_SET_MEMBER_MAX_ID_LENGTH).toBe(ROTATION_SELECTION_MAX_ID_LENGTH);
  });

  it("isHandTypedSetMember recognises a marked entry and nothing else", () => {
    expect(isHandTypedSetMember("custom:gpt-5.6-sol")).toBe(true);
    expect(isHandTypedSetMember("  custom:gpt-5.6-sol  ")).toBe(true);
    expect(isHandTypedSetMember("custom:openai/gpt-5.6-sol")).toBe(true);
    expect(isHandTypedSetMember("custom:")).toBe(true);
    expect(isHandTypedSetMember("gpt-5.6-sol")).toBe(false);
    expect(isHandTypedSetMember("")).toBe(false);
    // Case-sensitive, and only at the start of the entry.
    expect(isHandTypedSetMember("Custom:gpt-5.6-sol")).toBe(false);
    expect(isHandTypedSetMember("my-custom:thing")).toBe(false);
    expect(isHandTypedSetMember("custom-model-id")).toBe(false);
    expect(isHandTypedSetMember("openai/custom:x")).toBe(false);
    expect(isHandTypedSetMember(SENTINEL)).toBe(false);
    expect(isHandTypedSetMember(42 as unknown as string)).toBe(false);
  });

  it("setMemberModelId returns the model id without the marker, trimmed", () => {
    expect(setMemberModelId("custom:gpt-5.6-sol")).toBe("gpt-5.6-sol");
    expect(setMemberModelId("  custom:   gpt-5.6-sol  ")).toBe("gpt-5.6-sol");
    // The id is kept as typed: letter case and vendor prefix survive.
    expect(setMemberModelId("custom:OpenAI/GPT-5.6-Sol")).toBe("OpenAI/GPT-5.6-Sol");
    // A plain entry comes back trimmed and otherwise unchanged.
    expect(setMemberModelId("  gpt-6-luna ")).toBe("gpt-6-luna");
    expect(setMemberModelId("my-lab/custom-1")).toBe("my-lab/custom-1");
    // A repeated marker never leaves a marker behind.
    expect(setMemberModelId("custom:custom:x")).toBe("x");
    expect(setMemberModelId("custom: custom: x")).toBe("x");
    expect(setMemberModelId("custom:")).toBe("");
    expect(setMemberModelId("   ")).toBe("");
    expect(setMemberModelId(undefined as unknown as string)).toBe("");
  });

  it("handTypedSetMember adds the marker once and never double-marks", () => {
    expect(handTypedSetMember("gpt-5.6-sol")).toBe("custom:gpt-5.6-sol");
    expect(handTypedSetMember("  gpt-5.6-sol  ")).toBe("custom:gpt-5.6-sol");
    expect(handTypedSetMember("custom:gpt-5.6-sol")).toBe("custom:gpt-5.6-sol");
    expect(handTypedSetMember("custom:custom:gpt-5.6-sol")).toBe("custom:gpt-5.6-sol");
    expect(handTypedSetMember(handTypedSetMember(handTypedSetMember("gpt-5.6-sol")))).toBe("custom:gpt-5.6-sol");
    // Nothing to mark: never a bare marker.
    expect(handTypedSetMember("")).toBe("");
    expect(handTypedSetMember("   ")).toBe("");
    expect(handTypedSetMember("custom:")).toBe("");
  });

  it("round-trips every id", () => {
    const ids = [
      "gpt-5.6-sol",
      "gemini-4-argon",
      "claude-opus-4-8",
      "openai/gpt-5.6-sol",
      "~google/gemini-flash-latest",
      "My-Lab/Custom-1",
      "claude-3-5-sonnet-20241022",
      ...RETIRED_LLM_MODEL_CATALOG.map((row) => row.displaySlug),
      ...LLM_MODEL_CATALOG.map((row) => row.displaySlug)
    ];
    for (const id of ids) {
      const marked = handTypedSetMember(id);
      expect(marked, id).toBe(`custom:${id}`);
      expect(isHandTypedSetMember(marked), id).toBe(true);
      expect(setMemberModelId(marked), id).toBe(id);
      expect(handTypedSetMember(marked), id).toBe(marked);
      expect(isHandTypedSetMember(setMemberModelId(marked)), id).toBe(false);
    }
  });
});

describe("plainSetMemberIds", () => {
  it("strips the marker, drops blanks and the sentinel, keeps order and removes duplicates", () => {
    expect(
      plainSetMemberIds([
        "gpt-6-luna",
        "custom:gpt-5.6-sol",
        "   ",
        SENTINEL,
        "custom:__rotate__",
        "custom:",
        "  my-lab/custom-1  ",
        // A tick and a hand-typed copy of one id count once; so do letter-case twins.
        "custom:gpt-6-luna",
        "MY-LAB/custom-1",
        "custom:custom:gemini-4-argon",
        "gpt-5.6-sol"
      ])
    ).toEqual(["gpt-6-luna", "gpt-5.6-sol", "my-lab/custom-1", "gemini-4-argon"]);
  });

  it("does not canonicalise: two spellings of one model stay two entries", () => {
    expect(plainSetMemberIds(["gpt-6-luna", "openai/gpt-6-luna", "custom:gemini-3.1-pro-preview"])).toEqual([
      "gpt-6-luna",
      "openai/gpt-6-luna",
      "gemini-3.1-pro-preview"
    ]);
  });

  it("tolerates a missing list and stored junk", () => {
    expect(plainSetMemberIds(undefined)).toEqual([]);
    expect(plainSetMemberIds(null)).toEqual([]);
    expect(plainSetMemberIds([])).toEqual([]);
    expect(plainSetMemberIds("gpt-6-luna" as unknown as string[])).toEqual([]);
    expect(plainSetMemberIds({} as unknown as string[])).toEqual([]);
    expect(plainSetMemberIds(["gpt-6-luna", 42, null, { id: "x" }, "custom:x"] as unknown as string[])).toEqual(["gpt-6-luna", "x"]);
  });
});

describe("normalizeRotationModelSelection keeps a hand-typed entry hand-typed", () => {
  const normalize = (list: unknown) => normalizeRotationModelSelection("llmRotationModels", list);

  it("keeps a marked id that equals a retired catalog row as marked", () => {
    for (const row of RETIRED_LLM_MODEL_CATALOG) {
      const marked = handTypedSetMember(row.displaySlug);
      expect(normalize([marked]), row.displaySlug).toEqual({ ok: true, value: [marked] });
    }
    expect(normalize(["custom:gpt-5.6-sol", "custom:gemini-4-argon"])).toEqual({
      ok: true,
      value: ["custom:gpt-5.6-sol", "custom:gemini-4-argon"]
    });
  });

  it("keeps the id exactly as typed instead of canonicalising it to a catalog row", () => {
    // Before the marker was understood, the catalog's leaf lookup rewrote these three to
    // "gpt-5.6-sol", "gemini-4-neon" and "gpt-6-luna" and so lost the marker.
    expect(displaySlugFor("custom:openai/gpt-5.6-sol")).toBe("gpt-5.6-sol");
    expect(displaySlugFor("custom:google/gemini-3.1-pro-preview")).toBe("gemini-4-neon");
    expect(normalize(["custom:openai/gpt-5.6-sol", "custom:google/gemini-3.1-pro-preview", "custom:openai/gpt-6-luna"])).toEqual({
      ok: true,
      value: ["custom:openai/gpt-5.6-sol", "custom:google/gemini-3.1-pro-preview", "custom:openai/gpt-6-luna"]
    });
    // An alias of an offered row keeps its own older id too.
    expect(normalize(["custom:claude-opus-4-8", "custom:gemini-3.5-flash"])).toEqual({
      ok: true,
      value: ["custom:claude-opus-4-8", "custom:gemini-3.5-flash"]
    });
    // Letter case is the owner's.
    expect(normalize(["custom:My-Lab/Custom-1"])).toEqual({ ok: true, value: ["custom:My-Lab/Custom-1"] });
  });

  it("stores one normal form: trimmed, one marker, first of two marked twins", () => {
    expect(normalize(["  custom:   gpt-5.6-sol  "])).toEqual({ ok: true, value: ["custom:gpt-5.6-sol"] });
    expect(normalize(["custom:custom:gpt-5.6-sol"])).toEqual({ ok: true, value: ["custom:gpt-5.6-sol"] });
    expect(normalize(["custom:gpt-5.6-sol", " custom:gpt-5.6-sol", "custom:GPT-5.6-Sol", "custom:custom:gpt-5.6-sol"])).toEqual({
      ok: true,
      value: ["custom:gpt-5.6-sol"]
    });
  });

  it("never merges a marked entry into an unmarked entry of the same id", () => {
    // The retired tick stays what it was (a tick that is not served); the hand-typed entry is the
    // owner's explicit choice.  Order is the stored order.
    expect(normalize(["gpt-5.6-sol", "custom:gpt-5.6-sol", "gpt-6-luna", "custom:gpt-6-luna"])).toEqual({
      ok: true,
      value: ["gpt-5.6-sol", "custom:gpt-5.6-sol", "gpt-6-luna", "custom:gpt-6-luna"]
    });
  });

  // CHANGED (lead decision D3): was "bounds the whole entry at 64 characters".  The bound now
  // measures the model id, so a hand-typed id may be as long as a ticked one.
  it("refuses a bare marker like a blank entry, and bounds the model id (not the marker) at 64 characters", () => {
    const blank = normalize(["   "]);
    expect(blank.ok).toBe(false);
    expect(normalize(["custom:"])).toEqual(blank);
    expect(normalize(["custom:   "])).toEqual(blank);
    expect(normalize(["custom:custom:"])).toEqual(blank);
    expect(normalize([`custom:${"x".repeat(ROTATION_SELECTION_MAX_ID_LENGTH)}`])).toEqual({
      ok: true,
      value: [`custom:${"x".repeat(ROTATION_SELECTION_MAX_ID_LENGTH)}`]
    });
    expect(normalize([`custom:${"x".repeat(ROTATION_SELECTION_MAX_ID_LENGTH + 1)}`])).toEqual(blank);
    expect(normalize(["x".repeat(ROTATION_SELECTION_MAX_ID_LENGTH + 1)])).toEqual(blank);
  });

  it("refuses the rotation sentinel and ids with spaces or control characters, and keeps one of two custom case twins (sets-runtime-11)", () => {
    for (const bad of ["__rotate__", "custom:__rotate__", "foo bar", "foo\nbar", "custom:foo bar", "tab\tid", "émoji-model"]) {
      expect(normalize(["gpt-6-luna", bad]).ok, JSON.stringify(bad)).toBe(false);
    }
    // CHANGED (ST-4692 repair web-12; owner ruling 3, Dec 2, 2026): the save toast shows these, so
    // they name the field in the owner's words ("Green Model(s)") and never say "rotation".
    expect(normalize(["__rotate__"])).toEqual({ ok: false, error: 'Green Model(s) cannot hold the old "every offered model" setting; list model IDs only.' });
    expect(normalize(["foo bar"])).toEqual({
      ok: false,
      error: 'Green Model(s): "foo bar" is not a model ID (use only letters, digits and . _ : / ~ -).'
    });
    // Every catalog spelling passes the character check.
    expect(normalize(["~google/gemini-4-hydrogen", "google/gemini-4-hydrogen:batch", "MiniMax-M3.1-Flash"]).ok).toBe(true);
    // Custom ids are compared without regard to letter case; the first spelling is kept.
    expect(normalize(["My-Lab/Custom-1", "my-lab/custom-1", "MY-LAB/CUSTOM-1"])).toEqual({ ok: true, value: ["My-Lab/Custom-1"] });
  });

  it("counts marked entries toward the 40-entry bound", () => {
    const marked = Array.from({ length: ROTATION_SELECTION_MAX_ENTRIES }, (_, i) => `custom:older-${i}`);
    expect(normalize(marked)).toEqual({ ok: true, value: marked });
    expect(normalize([...marked, "gpt-6-luna"]).ok).toBe(false);
    // Duplicates collapse before the bound is checked, for marked entries too.
    expect(normalize([...marked, "custom:older-0"]).ok).toBe(true);
  });
});

describe("normalizeRotationModelSelection leaves every unmarked entry as it was", () => {
  /** The normaliser exactly as it was before the marker existed. */
  function normalizeBeforeMarker(raw: unknown): { ok: true; value: string[] } | { ok: false; error: string } {
    const field = "llmRotationModels";
    if (!Array.isArray(raw) || raw.some((m) => typeof m !== "string")) {
      return { ok: false, error: `${field} must be an array of model-id strings.` };
    }
    const seen = new Set<string>();
    const value: string[] = [];
    for (const entry of raw as string[]) {
      const trimmed = entry.trim();
      if (trimmed.length === 0 || trimmed.length > ROTATION_SELECTION_MAX_ID_LENGTH) {
        // CHANGED (ST-4692 repair web-12): the same refusal, in the owner's words (was
        // `${field} entries must be non-empty model ids of at most 64 characters.`).
        return { ok: false, error: `Green Model(s): each entry must be a model ID of 1 to ${ROTATION_SELECTION_MAX_ID_LENGTH} characters.` };
      }
      const canonical = displaySlugFor(trimmed) || trimmed;
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      value.push(canonical);
    }
    if (value.length > ROTATION_SELECTION_MAX_ENTRIES) {
      return { ok: false, error: `${field} may list at most ${ROTATION_SELECTION_MAX_ENTRIES} models.` };
    }
    return { ok: true, value };
  }

  const rows = [...LLM_MODEL_CATALOG, ...RETIRED_LLM_MODEL_CATALOG];
  const CATALOG_SPELLINGS = rows.flatMap((row) => [row.displaySlug, row.openRouterSlug, row.nativeSlug, ...row.aliases]).filter(Boolean);
  // CHANGED (sets-runtime-11): "MY-LAB/custom-1" (a case twin of a custom id), "foo bar" (a space)
  // and the sentinel used to be stored as sent.  The first now collapses into its twin and the other
  // two are refused; that is pinned in the test above, so they are left out of this comparison.
  const CUSTOM = ["my-lab/custom-1", "  second-custom  ", "o9-experimental-preview", "Custom:not-a-marker"];

  it("gives the same result as before for catalog spellings, retired rows and custom ids", () => {
    const lists: unknown[] = [
      [],
      [...CATALOG_SPELLINGS],
      [...CATALOG_SPELLINGS].reverse(),
      [...CATALOG_SPELLINGS.map((id) => `  openrouter/${id} `), ...CUSTOM],
      [...CUSTOM, ...CATALOG_SPELLINGS.slice(0, 30), ...CUSTOM],
      ["gemini-4-argon", "gpt-5.6-sol", "claude-opus-4-8", "gemini-3.1-pro-preview", "gpt-6-luna", "openai/gpt-6-luna"],
      ["x".repeat(64)],
      // Refusals.
      ["x".repeat(65)],
      ["gpt-6-luna", "   "],
      "gpt-6-luna",
      [1, 2],
      Array.from({ length: ROTATION_SELECTION_MAX_ENTRIES + 1 }, (_, i) => `custom-${i}`)
    ];
    for (const list of lists) {
      expect(normalizeRotationModelSelection("llmRotationModels", list)).toEqual(normalizeBeforeMarker(list));
    }
  });

  it("gives the unmarked entries the same result when marked entries sit among them", () => {
    // CHANGED (sets-runtime-11): the sentinel that used to close this list is now refused.
    const unmarked = ["  gpt-6-luna ", "openai/gpt-6-luna", "gemini-4-argon", "my-lab/custom-1", "claude-opus-4-8", "my-lab/custom-1"];
    const before = normalizeBeforeMarker(unmarked);
    expect(before.ok).toBe(true);
    const mixed = ["custom:gpt-5.6-sol", unmarked[0], unmarked[1], "custom:gemini-4-argon", ...unmarked.slice(2), "custom:my-lab/custom-1"];
    const after = normalizeRotationModelSelection("llmRotationModels", mixed);
    expect(after.ok).toBe(true);
    if (!after.ok || !before.ok) return;
    expect(after.value.filter((entry) => !isHandTypedSetMember(entry))).toEqual(before.value);
    expect(after.value.filter((entry) => isHandTypedSetMember(entry))).toEqual(["custom:gpt-5.6-sol", "custom:gemini-4-argon", "custom:my-lab/custom-1"]);
    expect(after.value).toEqual([
      "custom:gpt-5.6-sol",
      "gpt-6-luna",
      "custom:gemini-4-argon",
      "gemini-4-argon",
      "my-lab/custom-1",
      "claude-opus-latest",
      "custom:my-lab/custom-1"
    ]);
  });
});

describe("storedSeatModelLines", () => {
  it("gives a Single Model seat its one model line", () => {
    const policy: StoredSeatModelPolicy = { llmModel: "gpt-6-luna", redTeamLlmModel: "  ~google/gemini-4-neon  " };
    expect(storedSeatModelLines(policy, "green")).toEqual(["gpt-6-luna"]);
    expect(storedSeatModelLines(policy, "red")).toEqual(["gemini-4-neon"]);
    // A line is canonicalModelId: an older spelling is on the line of the current catalog row.
    expect(storedSeatModelLines({ llmModel: "openrouter/google/gemini-flash-latest" }, "green")).toEqual(["gemini-4-hydrogen"]);
    expect(storedSeatModelLines({ redTeamLlmModel: "claude-3-5-sonnet-20241022" }, "red")).toEqual(["claude-sonnet-latest"]);
    // A retired row keeps its own line, and a custom id is its own line.
    expect(storedSeatModelLines({ llmModel: "gpt-5.6-sol" }, "green")).toEqual(["gpt-5.6-sol"]);
    expect(storedSeatModelLines({ llmModel: "my-lab/custom-1" }, "green")).toEqual([canonicalModelId("my-lab/custom-1")]);
    // A stored set is not read while the seat is on a single model.
    expect(storedSeatModelLines({ llmModel: "gpt-6-luna", llmRotationModels: ["gemini-4-hydrogen", "gemini-4-neon"] }, "green")).toEqual(["gpt-6-luna"]);
  });

  it("gives an unset seat no line", () => {
    expect(storedSeatModelLines({}, "green")).toEqual([]);
    expect(storedSeatModelLines({ llmModel: "", redTeamLlmModel: "   " }, "green")).toEqual([]);
    expect(storedSeatModelLines({ llmModel: "", redTeamLlmModel: "   " }, "red")).toEqual([]);
    expect(storedSeatModelLines(undefined, "green")).toEqual([]);
    expect(storedSeatModelLines(null, "red")).toEqual([]);
    expect(storedSeatModelLines(junk({ llmModel: 7, redTeamLlmModel: {} }), "green")).toEqual([]);
    // Each seat reads its own fields only.
    expect(storedSeatModelLines({ llmModel: "gpt-6-luna" }, "red")).toEqual([]);
    expect(storedSeatModelLines({ redTeamLlmModel: "gpt-6-luna" }, "green")).toEqual([]);
  });

  it("gives a Model Set seat the distinct lines of its stored members, in stored order", () => {
    const policy: StoredSeatModelPolicy = {
      llmModel: SENTINEL,
      llmRotationModels: ["gemini-4-hydrogen", "custom:gpt-5.6-sol", "gpt-6-luna", "openai/gpt-6-luna", "custom:gemini-3.5-flash", "   ", SENTINEL],
      redTeamLlmModel: ` ${SENTINEL} `,
      redTeamRotationModels: ["custom:claude-opus-4-8", "claude-opus-latest"]
    };
    // gemini-3.5-flash is on Hydrogen's line and openai/gpt-6-luna is gpt-6-luna: each line once.
    expect(storedSeatModelLines(policy, "green")).toEqual(["gemini-4-hydrogen", "gpt-5.6-sol", "gpt-6-luna"]);
    expect(storedSeatModelLines(policy, "red")).toEqual(["claude-opus-latest"]);
    // Green's set never answers for Red.
    expect(storedSeatModelLines({ redTeamLlmModel: SENTINEL, llmRotationModels: ["gpt-6-luna"] }, "red")).toEqual([]);
  });

  it("counts every stored member, before any eligibility check", () => {
    // A retired tick is not served today, but the owner chose it: the seat was not put on one model.
    expect(storedSeatModelLines({ redTeamLlmModel: SENTINEL, redTeamRotationModels: ["gpt-6-luna", "gpt-5.6-luna"] }, "red")).toEqual([
      "gpt-6-luna",
      "gpt-5.6-luna"
    ]);
    expect(storedSeatModelLines({ llmModel: SENTINEL, llmRotationModels: ["my-lab/custom-1", "claude-fable-latest"] }, "green")).toEqual([
      canonicalModelId("my-lab/custom-1"),
      "claude-fable-latest"
    ]);
  });

  it("gives the sentinel with no stored members an empty list, which means many", () => {
    expect(storedSeatModelLines({ llmModel: SENTINEL }, "green")).toEqual([]);
    expect(storedSeatModelLines({ llmModel: SENTINEL, llmRotationModels: [] }, "green")).toEqual([]);
    expect(storedSeatModelLines({ redTeamLlmModel: SENTINEL, redTeamRotationModels: ["   ", SENTINEL, "custom:"] }, "red")).toEqual([]);
    expect(storedSeatModelLines(junk({ redTeamLlmModel: SENTINEL, redTeamRotationModels: "gpt-6-luna" }), "red")).toEqual([]);
    expect(storedSeatModelLines(junk({ llmModel: SENTINEL, llmRotationModels: [42, null] }), "green")).toEqual([]);
  });

  it("agrees with isSameModelLine about what one line is", () => {
    const pairs: Array<[string, string]> = [
      ["claude-sonnet-latest", "claude-3-5-sonnet-20241022"],
      ["gemini-4-hydrogen", "~google/gemini-flash-latest"],
      ["gpt-6.1-sol", "gpt-5.6-sol"],
      ["gpt-6-luna", "gemini-4-neon"],
      ["grok-latest", "x-ai/grok-4.3"]
    ];
    for (const [a, b] of pairs) {
      const lines = storedSeatModelLines({ llmModel: SENTINEL, llmRotationModels: [a, b] }, "green");
      expect(lines.length === 1, `${a} / ${b}`).toBe(isSameModelLine(a, b));
    }
  });
});

describe("isOwnerExplicitSameModelPair", () => {
  it("is true for two Single Model seats on one line", () => {
    expect(isOwnerExplicitSameModelPair({ llmModel: "gpt-6-luna", redTeamLlmModel: "gpt-6-luna" })).toBe(true);
    // Any spelling of the model.
    expect(isOwnerExplicitSameModelPair({ llmModel: "gpt-6-luna", redTeamLlmModel: "openrouter/openai/gpt-6-luna" })).toBe(true);
    expect(isOwnerExplicitSameModelPair({ llmModel: "gpt-5.6-sol", redTeamLlmModel: "openai/gpt-5.6-sol" })).toBe(true);
  });

  it("is true for a fixed seat plus a one-member set on that line, either way round", () => {
    expect(isOwnerExplicitSameModelPair({ llmModel: "gpt-6-luna", redTeamLlmModel: SENTINEL, redTeamRotationModels: ["gpt-6-luna"] })).toBe(true);
    expect(isOwnerExplicitSameModelPair({ llmModel: SENTINEL, llmRotationModels: ["gpt-6-luna"], redTeamLlmModel: "gpt-6-luna" })).toBe(true);
    // A hand-typed member is a member.
    expect(isOwnerExplicitSameModelPair({ llmModel: "gpt-5.6-sol", redTeamLlmModel: SENTINEL, redTeamRotationModels: ["custom:gpt-5.6-sol"] })).toBe(true);
  });

  it("is true for two one-member sets on one line", () => {
    expect(
      isOwnerExplicitSameModelPair({
        llmModel: SENTINEL,
        llmRotationModels: ["gemini-4-neon"],
        redTeamLlmModel: SENTINEL,
        redTeamRotationModels: ["google/gemini-4-neon"]
      })
    ).toBe(true);
  });

  it("is false for a set holding two lines", () => {
    expect(
      isOwnerExplicitSameModelPair({ llmModel: "gpt-6-luna", redTeamLlmModel: SENTINEL, redTeamRotationModels: ["gpt-6-luna", "gemini-4-hydrogen"] })
    ).toBe(false);
    expect(
      isOwnerExplicitSameModelPair({ llmModel: SENTINEL, llmRotationModels: ["gpt-6-luna", "gemini-4-hydrogen"], redTeamLlmModel: "gpt-6-luna" })
    ).toBe(false);
    // The second member is a retired tick that no run serves: still not one explicit model.
    expect(
      isOwnerExplicitSameModelPair({ llmModel: "gpt-6-luna", redTeamLlmModel: SENTINEL, redTeamRotationModels: ["gpt-6-luna", "gpt-5.6-luna"] })
    ).toBe(false);
  });

  it("is false for the sentinel with an empty stored list", () => {
    expect(isOwnerExplicitSameModelPair({ llmModel: "gpt-6-luna", redTeamLlmModel: SENTINEL })).toBe(false);
    expect(isOwnerExplicitSameModelPair({ llmModel: "gpt-6-luna", redTeamLlmModel: SENTINEL, redTeamRotationModels: [] })).toBe(false);
    expect(isOwnerExplicitSameModelPair({ llmModel: SENTINEL, llmRotationModels: [], redTeamLlmModel: "gpt-6-luna" })).toBe(false);
    expect(isOwnerExplicitSameModelPair({ llmModel: SENTINEL, redTeamLlmModel: SENTINEL })).toBe(false);
  });

  it("is false for an unset seat", () => {
    expect(isOwnerExplicitSameModelPair({ llmModel: "gpt-6-luna" })).toBe(false);
    expect(isOwnerExplicitSameModelPair({ redTeamLlmModel: "gpt-6-luna" })).toBe(false);
    expect(isOwnerExplicitSameModelPair({ llmModel: "gpt-6-luna", redTeamLlmModel: "   " })).toBe(false);
    expect(isOwnerExplicitSameModelPair({})).toBe(false);
    expect(isOwnerExplicitSameModelPair(undefined)).toBe(false);
    expect(isOwnerExplicitSameModelPair(null)).toBe(false);
  });

  it("is false for two different lines", () => {
    expect(isOwnerExplicitSameModelPair({ llmModel: "gpt-6-luna", redTeamLlmModel: "gemini-4-neon" })).toBe(false);
    expect(isOwnerExplicitSameModelPair({ llmModel: "gpt-6.1-sol", redTeamLlmModel: "gpt-5.6-sol" })).toBe(false);
    expect(isOwnerExplicitSameModelPair({ llmModel: "gemini-4-carbon", redTeamLlmModel: "gemini-4-neon" })).toBe(false);
    expect(
      isOwnerExplicitSameModelPair({ llmModel: SENTINEL, llmRotationModels: ["gpt-6-luna"], redTeamLlmModel: SENTINEL, redTeamRotationModels: ["gemini-4-neon"] })
    ).toBe(false);
  });

  it("counts a custom sibling id of one family as the same line", () => {
    // The independence check (isSameModelLine) already treats an older Sonnet snapshot as "the
    // model that proposed"; the exception has to use the same identity, or a pair the owner chose
    // explicitly would be refused a reviewer for ever.
    expect(isSameModelLine("claude-sonnet-latest", "claude-3-5-sonnet-20241022")).toBe(true);
    expect(isOwnerExplicitSameModelPair({ llmModel: "claude-sonnet-latest", redTeamLlmModel: "claude-3-5-sonnet-20241022" })).toBe(true);
    expect(
      isOwnerExplicitSameModelPair({
        llmModel: "claude-sonnet-latest",
        redTeamLlmModel: SENTINEL,
        redTeamRotationModels: ["claude-sonnet-latest", "custom:claude-3-5-sonnet-20241022"]
      })
    ).toBe(true);
    expect(isOwnerExplicitSameModelPair({ llmModel: "gemini-4-hydrogen", redTeamLlmModel: "google/gemini-3.5-flash" })).toBe(true);
    // A sibling of a DIFFERENT family is a different line.
    expect(isOwnerExplicitSameModelPair({ llmModel: "claude-sonnet-latest", redTeamLlmModel: "claude-3-5-haiku-20241022" })).toBe(false);
  });
});
