/**
 * ST-4692 final repair, settings writer (tasks S-A to S-E).  Pure helpers in
 * src/lib/model-rotation-selection.ts; no database is opened.
 *
 *   S-A  A save's duplicate check keeps the entry the run SERVES: an offered catalog row beats a
 *        spelling served as typed, whatever the order.  The tests compare WHICH models
 *        `rotationSetSelection` serves before and after the save, not only how many.
 *   S-B  An entry the run ignores (an unmarked retired tick) never claims the key of a member the
 *        run serves.
 *   S-C  `rotationSetSelection(...).repeats` lists the entries left out as the same model as
 *        another, without changing what is served.
 *   S-D  `sameModelRepeats` gives each of them with the entry served in its place (same rule).
 *   S-E  `overLongListEntries`, `OVER_LENGTH_MODEL_ID_REASON`, and `modelIdSetMembers` counting
 *        each run identity once and leaving out an over-long id.
 */
import { describe, expect, it } from "vitest";
import {
  CATALOG_DISPLAY_SLUGS,
  LLM_MODEL_CATALOG,
  RETIRED_LLM_MODEL_CATALOG,
  catalogEntryFor,
  displaySlugFor
} from "../src/lib/llm-model-catalog";
import { isModelRotationSentinel } from "../src/lib/llm-reasoning";
import {
  OVER_LENGTH_MODEL_ID_REASON,
  ROTATION_SELECTION_MAX_ID_LENGTH,
  isHandTypedSetMember,
  isModelIdText,
  modelIdSetMembers,
  nonModelListEntries,
  normalizeRotationModelSelection,
  overLongListEntries,
  rotationSetSelection,
  sameModelRepeats,
  setMemberModelId,
  type RotationSetSelection
} from "../src/lib/model-rotation-selection";
import { ownModelId } from "../src/lib/model-own-id";

// ---------------------------------------------------------------------------------------------
// `rotationSetSelection` exactly as it was before S-C (no `repeats`), with its private
// `setEntryServing`, copied so the tests can pin that S-C changes nothing that is served.

type Serving = { kind: "offered" | "as-typed"; id: string } | { kind: "ignored" };

function servingBefore(entry: string): Serving {
  const handTyped = isHandTypedSetMember(entry);
  const id = setMemberModelId(entry);
  if (!id || isModelRotationSentinel(id) || id.length > ROTATION_SELECTION_MAX_ID_LENGTH) return { kind: "ignored" };
  const row = catalogEntryFor(id);
  if (row) {
    if (!row.retired) return { kind: "offered", id: row.displaySlug };
    const target = row.migrateSelectionsTo ? displaySlugFor(row.migrateSelectionsTo) : "";
    if (handTyped && target && CATALOG_DISPLAY_SLUGS.includes(target)) return { kind: "offered", id: target };
    if (handTyped && !row.migrateSelectionsTo) return { kind: "as-typed", id: row.displaySlug };
    return { kind: "ignored" };
  }
  if (!isModelIdText(id)) return { kind: "ignored" };
  return { kind: "as-typed", id };
}

function rotationSetSelectionBefore(raw: unknown): Omit<RotationSetSelection, "repeats"> {
  if (!Array.isArray(raw)) return { catalog: [], custom: [], ignored: [] };
  const wanted = new Set<string>();
  const custom: string[] = [];
  const customSeen = new Set<string>();
  const ignored: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const trimmed = entry.trim();
    const serving = servingBefore(trimmed);
    if (serving.kind === "ignored") {
      ignored.push(trimmed);
      continue;
    }
    if (serving.kind === "offered") {
      wanted.add(serving.id);
      continue;
    }
    const key = ownModelId(serving.id) || serving.id.toLowerCase();
    if (customSeen.has(key) || wanted.has(key)) continue;
    customSeen.add(key);
    custom.push(serving.id);
  }
  const catalog = CATALOG_DISPLAY_SLUGS.filter((slug) => wanted.has(slug));
  return { catalog, custom: custom.filter((id) => !catalog.includes(ownModelId(id))), ignored };
}

// ---------------------------------------------------------------------------------------------
// Spellings to combine: offered rows, retired rows, custom ids, each also typed by hand.

/** A dot between two digits as a dash and back (lead decision D14). */
function twins(id: string): string[] {
  return [id.replace(/(\d)\.(?=\d)/g, "$1-"), id.replace(/(\d)-(?=\d)/g, "$1.")].filter((twin) => twin !== id);
}

/** Every spelling of one row this test combines: its own ids, their twins and a vendor prefix. */
function rowSpellings(row: { displaySlug: string; openRouterSlug: string; nativeSlug: string }): string[] {
  const ids = [row.displaySlug, row.openRouterSlug, row.nativeSlug].filter(Boolean);
  const out = new Set<string>();
  for (const id of ids) {
    out.add(id);
    for (const twin of twins(id)) out.add(twin);
    const leaf = id.split("/").pop() || id;
    out.add(`some-host/${leaf}`);
    for (const twin of twins(leaf)) out.add(`some-host/${twin}`);
  }
  return [...out];
}

const withMarked = (ids: readonly string[]) => [...ids, ...ids.map((id) => `custom:${id}`)];

const FIXED = withMarked([
  "gpt-6.1-sol",
  "gpt-6-1-sol",
  "openai/gpt-6-1-sol",
  "gpt-6-luna",
  "openai/gpt-6-luna",
  "claude-opus-latest",
  "claude-opus-5.5",
  "gemini-4-hydrogen",
  "gemini-3.5-flash",
  "gpt-5.6-sol",
  "gpt-5-6-sol",
  "openai/gpt-5.6-sol",
  "muse-spark-1.3",
  "meta/muse-spark-1-3",
  "gemini-4-argon",
  "my-lab/model-a",
  "other-lab/model-a",
  "MY-LAB/MODEL-A",
  "mistral-foo-1.2",
  "mistral-foo-1-2"
]);

/** Ordered pairs of the fixed pool, ordered pairs within each catalog row's spellings, and some
 *  triples (three spellings of one model in every order). */
function generatedLists(): string[][] {
  const lists: string[][] = [];
  for (const a of FIXED) for (const b of FIXED) lists.push([a, b]);
  for (const row of [...LLM_MODEL_CATALOG, ...RETIRED_LLM_MODEL_CATALOG]) {
    const spellings = withMarked(rowSpellings(row));
    for (const a of spellings) for (const b of spellings) lists.push([a, b]);
  }
  const permutations = (xs: string[]): string[][] =>
    xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest]));
  for (const three of [
    ["gpt-6-1-sol", "gpt-6.1-sol", "openai/gpt-6-1-sol"],
    ["custom:gpt-6-1-sol", "gpt-6.1-sol", "custom:gpt-6.1-sol"],
    ["gpt-5.6-sol", "gpt-5-6-sol", "custom:gpt-5.6-sol"],
    ["gpt-6-luna", "custom:gpt-6-luna", "custom:openai/gpt-6-luna"],
    ["my-lab/model-a", "custom:other-lab/model-a", "MY-LAB/MODEL-A"]
  ]) {
    lists.push(...permutations(three));
  }
  return lists;
}

const LISTS = generatedLists();

/** The id a run serves for one entry on its own (undefined when it is ignored). */
function servedAlone(entry: string): string | undefined {
  const run = rotationSetSelection([entry]);
  return run.catalog[0] ?? run.custom[0];
}

const served = (run: RotationSetSelection) => ({ catalog: run.catalog, custom: run.custom });

// ---------------------------------------------------------------------------------------------

describe("S-A: a save keeps the entry the run serves", () => {
  it("the off-catalog spellings in these tests are not catalog rows, and the row they twin is offered", () => {
    expect(CATALOG_DISPLAY_SLUGS).toContain("gpt-6.1-sol");
    for (const spelling of ["gpt-6-1-sol", "openai/gpt-6-1-sol"]) {
      expect(catalogEntryFor(spelling), spelling).toBeUndefined();
      // Served alone, it runs as typed, an id no provider serves...
      expect(rotationSetSelection([spelling]).custom, spelling).toEqual([spelling]);
      // ...but next to the catalog row the run serves the row, in either order.
      expect(served(rotationSetSelection([spelling, "gpt-6.1-sol"]))).toEqual({ catalog: ["gpt-6.1-sol"], custom: [] });
      expect(served(rotationSetSelection(["gpt-6.1-sol", spelling]))).toEqual({ catalog: ["gpt-6.1-sol"], custom: [] });
    }
  });

  it("an offered row beats a spelling served as typed, whatever the order; among offered rows the first wins", () => {
    const cases: Array<{ sent: string[]; value: string[]; duplicates: string[] }> = [
      // The finding's example: before this repair the save kept "gpt-6-1-sol".
      { sent: ["gpt-6-1-sol", "gpt-6.1-sol"], value: ["gpt-6.1-sol"], duplicates: ["gpt-6-1-sol"] },
      { sent: ["gpt-6.1-sol", "gpt-6-1-sol"], value: ["gpt-6.1-sol"], duplicates: ["gpt-6-1-sol"] },
      { sent: ["openai/gpt-6-1-sol", "gpt-6.1-sol"], value: ["gpt-6.1-sol"], duplicates: ["openai/gpt-6-1-sol"] },
      { sent: ["custom:gpt-6-1-sol", "custom:gpt-6.1-sol"], value: ["custom:gpt-6.1-sol"], duplicates: ["custom:gpt-6-1-sol"] },
      { sent: ["gpt-6-1-sol", "openai/gpt-6-1-sol", "gpt-6.1-sol"], value: ["gpt-6.1-sol"], duplicates: ["gpt-6-1-sol", "openai/gpt-6-1-sol"] },
      // Two offered spellings: the first is kept, as before.
      { sent: ["claude-opus-5.5", "claude-opus-latest"], value: ["claude-opus-latest"], duplicates: ["claude-opus-latest"] },
      {
        sent: ["custom:gemini-flash-latest", "custom:gemini-3.5-flash", "custom:gemini-4-hydrogen"],
        value: ["custom:gemini-flash-latest"],
        duplicates: ["custom:gemini-3.5-flash", "custom:gemini-4-hydrogen"]
      },
      // Two spellings served as typed (no offered row): the first is kept, as before.
      { sent: ["my-lab/model-a", "other-lab/model-a"], value: ["my-lab/model-a"], duplicates: ["other-lab/model-a"] },
      { sent: ["mistral-foo-1.2", "mistral-foo-1-2"], value: ["mistral-foo-1.2"], duplicates: ["mistral-foo-1-2"] }
    ];
    for (const { sent, value, duplicates } of cases) {
      const reported: string[] = [];
      expect(normalizeRotationModelSelection("llmRotationModels", sent, reported), sent.join(" + ")).toEqual({ ok: true, value });
      expect(reported, sent.join(" + ")).toEqual(duplicates);
      // WHICH models run: the same before and after the save.
      expect(served(rotationSetSelection(value)), sent.join(" + ")).toEqual(served(rotationSetSelection(sent)));
    }
  });

  it("unmarked and hand-typed entries are still compared only among themselves (contract fixture d)", () => {
    for (const sent of [
      ["gpt-6-1-sol", "custom:gpt-6.1-sol"],
      ["custom:gpt-6-1-sol", "gpt-6.1-sol"],
      ["my-lab/model-a", "custom:my-lab/model-a"],
      ["gpt-6-luna", "custom:openai/gpt-6-luna"]
    ]) {
      const reported: string[] = [];
      expect(normalizeRotationModelSelection("redTeamRotationModels", sent, reported), sent.join(" + ")).toEqual({ ok: true, value: sent });
      expect(reported, sent.join(" + ")).toEqual([]);
    }
  });

  it("over every generated list: the save serves the same models, and drops only what the run leaves out", () => {
    let saved = 0;
    for (const sent of LISTS) {
      const before = rotationSetSelection(sent);
      const reported: string[] = [];
      const out = normalizeRotationModelSelection("llmRotationModels", sent, reported);
      if (!out.ok) continue;
      saved += 1;
      const label = JSON.stringify(sent);
      expect(out.value.length + reported.length, label).toBe(sent.length);
      expect(served(rotationSetSelection(out.value)), label).toEqual(served(before));
      // A dropped entry is one the run already left out: a repeat of a served member, or an ignored
      // entry (a second spelling of one retired tick).
      const leftOut = [...(before.repeats ?? []), ...before.ignored];
      for (const entry of reported) expect(leftOut, `${label} dropped ${entry}`).toContain(entry);
    }
    expect(saved).toBeGreaterThan(1000);
  });
});

describe("S-B: an entry the run ignores never claims a served member's key", () => {
  it("stores a retired tick and its served twin, and reports no duplicate", () => {
    for (const [retired, twin] of [
      ["gpt-5.6-sol", "gpt-5-6-sol"],
      ["gpt-5.6-sol", "openai/gpt-5-6-sol"],
      ["muse-spark-1.3", "meta/muse-spark-1-3"]
    ] as const) {
      // Preconditions: the tick is a retired row the run ignores; its twin alone is served.
      expect(catalogEntryFor(retired)?.retired, retired).toBe(true);
      expect(rotationSetSelection([retired]), retired).toEqual({ catalog: [], custom: [], ignored: [retired] });
      expect(rotationSetSelection([twin]).custom, twin).toEqual([twin]);
      for (const sent of [
        [retired, twin],
        [twin, retired]
      ]) {
        const reported: string[] = [];
        expect(normalizeRotationModelSelection("llmRotationModels", sent, reported), sent.join(" + ")).toEqual({ ok: true, value: sent });
        expect(reported, sent.join(" + ")).toEqual([]);
        expect(rotationSetSelection(sent).custom).toEqual([twin]);
      }
    }
  });

  it("two spellings of one retired tick still collapse", () => {
    const reported: string[] = [];
    expect(normalizeRotationModelSelection("llmRotationModels", ["gpt-5.6-sol", "openai/gpt-5.6-sol"], reported)).toEqual({ ok: true, value: ["gpt-5.6-sol"] });
    expect(reported).toEqual(["openai/gpt-5.6-sol"]);
  });
});

describe("S-C: rotationSetSelection reports the entries it leaves out as the same model", () => {
  it("lists the repeats, and leaves catalog, custom and ignored exactly as before", () => {
    expect(rotationSetSelection(["gpt-6-luna", "custom:openai/gpt-6-luna"])).toEqual({
      catalog: ["gpt-6-luna"],
      custom: [],
      ignored: [],
      repeats: ["custom:openai/gpt-6-luna"]
    });
    expect(rotationSetSelection(["gpt-6-luna", "custom:gpt-6-luna", "custom:openai/gpt-6-luna"]).repeats).toEqual([
      "custom:gpt-6-luna",
      "custom:openai/gpt-6-luna"
    ]);
    expect(rotationSetSelection(["my-lab/model-a", "custom:my-lab/model-a"]).repeats).toEqual(["custom:my-lab/model-a"]);
    // The entry left out can come first: the offered row is served wherever it stands.
    expect(rotationSetSelection(["gpt-6-1-sol", "custom:gpt-6.1-sol"])).toEqual({
      catalog: ["gpt-6.1-sol"],
      custom: [],
      ignored: [],
      repeats: ["gpt-6-1-sol"]
    });
    // Present only when non-empty.
    for (const list of [[], ["gpt-6-luna", "gemini-4-hydrogen"], ["gpt-5.6-sol", "gpt-5-6-sol"], undefined, "gpt-6-luna"]) {
      expect("repeats" in rotationSetSelection(list), JSON.stringify(list)).toBe(false);
    }
  });

  it("over every generated list: nothing served changes, and every entry is served, ignored or a repeat exactly once", () => {
    for (const list of [...LISTS, ["  gpt-6-luna ", 42, "", "custom:gpt-6-luna", null, "x".repeat(65), "__rotate__"] as unknown as string[]]) {
      const label = JSON.stringify(list);
      const run = rotationSetSelection(list);
      const { repeats, ...rest } = run;
      expect(rest, label).toEqual(rotationSetSelectionBefore(list));
      const entries = (list as unknown[]).filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
      expect(run.catalog.length + run.custom.length + run.ignored.length + (repeats?.length ?? 0), label).toBe(entries.length);
      expect(repeats ?? [], label).toEqual(sameModelRepeats(list).map((repeat) => repeat.entry));
    }
  });
});

describe("S-D: sameModelRepeats names each repeat and the entry served in its place", () => {
  it("gives the entry and the served entry, in stored order", () => {
    expect(sameModelRepeats(["gpt-6-1-sol", "custom:gpt-6.1-sol"])).toEqual([{ entry: "gpt-6-1-sol", sameAs: "custom:gpt-6.1-sol" }]);
    expect(sameModelRepeats(["gpt-6-luna", "custom:gpt-6-luna", " custom:openai/gpt-6-luna "])).toEqual([
      { entry: "custom:gpt-6-luna", sameAs: "gpt-6-luna" },
      { entry: "custom:openai/gpt-6-luna", sameAs: "gpt-6-luna" }
    ]);
    // Two spellings served as typed: the first is served.
    expect(sameModelRepeats(["my-lab/model-a", "custom:other-lab/model-a"])).toEqual([{ entry: "custom:other-lab/model-a", sameAs: "my-lab/model-a" }]);
    // An ignored entry is never a repeat, nor served in another's place.
    expect(sameModelRepeats(["gpt-5.6-sol", "gpt-5-6-sol", "gpt-5.6-sol"])).toEqual([]);
    expect(sameModelRepeats(["gpt-6-luna", "gemini-4-hydrogen"])).toEqual([]);
    // Deliberately malformed stored data (no list at all): the cast is the point, sameModelRepeats must tolerate it.
    expect(sameModelRepeats(undefined as unknown as string[])).toEqual([]);
  });

  it("over every generated list: the served entry is a served member, of the same model as the repeat", () => {
    for (const list of LISTS) {
      const run = rotationSetSelection(list);
      const members = [...run.catalog, ...run.custom];
      for (const { entry, sameAs } of sameModelRepeats(list)) {
        const label = `${JSON.stringify(list)}: ${entry} -> ${sameAs}`;
        const servedId = servedAlone(sameAs);
        expect(members, label).toContain(servedId);
        expect(ownModelId(servedAlone(entry)), label).toBe(ownModelId(servedId));
      }
    }
  });
});

describe("S-E: over-long ids and the count on screen", () => {
  const LONG = `lab/${"m".repeat(ROTATION_SELECTION_MAX_ID_LENGTH - 3)}`;
  const LONGEST = `lab/${"m".repeat(ROTATION_SELECTION_MAX_ID_LENGTH - 4)}`;

  it("names the reason in one set of words", () => {
    expect(LONG.length).toBe(ROTATION_SELECTION_MAX_ID_LENGTH + 1);
    expect(OVER_LENGTH_MODEL_ID_REASON).toBe("longer than 64 characters");
  });

  it("overLongListEntries lists model ids over 64 characters (after the marker), and nothing else", () => {
    const notAnId = `${"foo bar ".repeat(10)}`;
    const list = ["gpt-6-luna", `custom:${LONG}`, LONG, `custom:${LONGEST}`, LONGEST, notAnId, "__rotate__", "", ` ${LONG} `];
    expect(overLongListEntries(list)).toEqual([`custom:${LONG}`, LONG]);
    // The same entries the run ignores in a chosen list.
    const ignored = rotationSetSelection(list).ignored;
    for (const entry of overLongListEntries(list)) expect(ignored).toContain(entry);
    // Text that is not a model id stays nonModelListEntries', never both.
    expect(nonModelListEntries(list)).toEqual([notAnId.trim(), "__rotate__"]);
    expect(overLongListEntries([1, null, LONG] as unknown as string[])).toEqual([LONG]);
    expect(overLongListEntries(undefined as unknown as string[])).toEqual([]);
  });

  it("modelIdSetMembers leaves out an over-long id", () => {
    // The verifier's case (sc2-set-count): two before, one model the run serves.
    expect(modelIdSetMembers(["gpt-6-luna", LONG])).toEqual(["gpt-6-luna"]);
    expect(modelIdSetMembers(["gpt-6-luna", `custom:${LONG}`])).toEqual(["gpt-6-luna"]);
    expect(modelIdSetMembers(["gpt-6-luna", `custom:${LONGEST}`])).toEqual(["gpt-6-luna", LONGEST]);
  });

  it("modelIdSetMembers counts a pair the run serves as one once", () => {
    expect(modelIdSetMembers(["gpt-6-luna", "custom:openai/gpt-6-luna"])).toEqual(["gpt-6-luna"]);
    expect(modelIdSetMembers(["my-lab/model-a", "custom:my-lab/model-a", "other-lab/model-a"])).toEqual(["my-lab/model-a"]);
    expect(modelIdSetMembers(["gpt-6-1-sol", "custom:gpt-6.1-sol"])).toEqual(["gpt-6-1-sol"]);
    expect(modelIdSetMembers(["gpt-6-luna", "gemini-4-hydrogen"])).toEqual(["gpt-6-luna", "gemini-4-hydrogen"]);
    // Not counted, as before: blanks, the sentinel, text that is not a model id, junk.
    expect(modelIdSetMembers(["", "  ", "__rotate__", "custom:__rotate__", "foo bar", 7 as unknown as string, "gpt-6-luna"])).toEqual(["gpt-6-luna"]);
    expect(modelIdSetMembers(undefined)).toEqual([]);
    expect(modelIdSetMembers(null)).toEqual([]);
  });

  it("modelIdSetMembers keeps the count it gave before for a retired tick", () => {
    // An unmarked retired tick the run ignores still counts (the page keeps the checklist that
    // shows it under No Longer Offered), and once with its hand-typed copy, which the run serves.
    expect(modelIdSetMembers(["gpt-5.6-sol", "gpt-6-luna"])).toHaveLength(2);
    expect(modelIdSetMembers(["gpt-5.6-sol", "custom:gpt-5.6-sol"])).toHaveLength(1);
    expect(modelIdSetMembers(["custom:gpt-5.6-sol", "gpt-5.6-sol"])).toHaveLength(1);
    // A served twin spelling does not absorb the tick (S-B keys it apart), as before.
    expect(modelIdSetMembers(["gpt-5.6-sol", "gpt-5-6-sol"])).toHaveLength(2);
    // A chain of links is one model, whatever the order: the tick and its hand-typed copy share an
    // id, and the copy and the twin share the run's identity.
    const chain = ["gpt-5.6-sol", "gpt-5-6-sol", "custom:gpt-5.6-sol"];
    for (const order of [chain, [chain[0]!, chain[2]!, chain[1]!], [chain[1]!, chain[0]!, chain[2]!], [...chain].reverse()]) {
      expect(modelIdSetMembers(order), JSON.stringify(order)).toHaveLength(1);
    }
  });

  it("over every generated list: the count does not depend on the order, and with no ignored entry it is the served members", () => {
    for (const list of LISTS) {
      const label = JSON.stringify(list);
      const run = rotationSetSelection(list);
      const servedMembers = run.catalog.length + run.custom.length;
      const count = modelIdSetMembers(list).length;
      expect(modelIdSetMembers([...list].reverse()), label).toHaveLength(count);
      if (run.ignored.length === 0) expect(count, label).toBe(servedMembers);
      const ignoredRows = new Set(
        run.ignored.map((entry) => {
          const id = setMemberModelId(entry);
          return (displaySlugFor(id) || id).toLowerCase();
        })
      );
      expect(count, label).toBeGreaterThanOrEqual(servedMembers);
      expect(count, label).toBeLessThanOrEqual(servedMembers + ignoredRows.size);
    }
  });
});
