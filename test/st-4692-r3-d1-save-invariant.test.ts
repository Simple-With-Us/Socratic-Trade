/**
 * ST-4692 r3 (W1, lead decision D1): a save must never flip "did the owner put one model on both
 * teams".  `storedSeatModelLines` counts a stored chosen list on what a save of it KEEPS (same-model
 * repeats and stored legacy entries left out), so `isOwnerExplicitSameModelPair` reads the same for
 * the stored list and for the list the save stores.
 *
 * Before W1, Red ["gpt-6-1-sol", "gpt-6.1-sol"] beside Green "gpt-6.1-sol" counted two Red lines
 * (canonicalModelId keeps the typed twin apart), so the opening was held; a save that only dropped
 * the repeat stored ["gpt-6.1-sol"], and Red started reviewing on the proposer's model with no note.
 *
 * The invariant runs the route's real path (`normalizeStrategyModelPools` with `current` = the
 * stored policy, so a stored legacy entry is dropped, not refused) over a seeded deterministic
 * generator of chosen lists: offered rows, dot/dash twins, vendor prefixes, `custom:` copies,
 * retired rows, letter-case variants, junk, over-long ids and repeats.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY } from "../src/lib/defaults";
import { LLM_MODEL_CATALOG, RETIRED_LLM_MODEL_CATALOG } from "../src/lib/llm-model-catalog";
import { LLM_MODEL_ROTATION_SENTINEL } from "../src/lib/llm-request";
import { isModelIdText, isOwnerExplicitSameModelPair, storedSeatModelLines } from "../src/lib/model-rotation-selection";
import { normalizeStrategyModelPools } from "../src/lib/strategy-model-settings";
import type { TradingPolicy } from "../src/lib/types";

const GREEN = "gpt-6.1-sol";

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The spelling alphabet of the r2 probe (vs-lines.vsprobe.ts), plus junk and over-long ids. */
function alphabet(): string[] {
  const twins = (id: string) => [id.replace(/(\d)\.(?=\d)/g, "$1-"), id.replace(/(\d)-(?=\d)/g, "$1.")].filter((t) => t !== id);
  const base = new Set<string>();
  for (const row of [...LLM_MODEL_CATALOG, ...RETIRED_LLM_MODEL_CATALOG]) {
    for (const id of [row.displaySlug, row.openRouterSlug, row.nativeSlug, ...(row.aliases ?? []).slice(0, 2)].filter(Boolean)) {
      base.add(id);
      for (const t of twins(id)) base.add(t);
      const leaf = id.split("/").pop() || id;
      base.add(`vendorx/${leaf}`);
    }
    base.add(row.displaySlug.toUpperCase());
  }
  for (const id of ["my-lab/model-a", "other-lab/model-a", "MY-LAB/MODEL-A", "mistral-foo-1.2", "mistral-foo-1-2"]) base.add(id);
  const ids = [...base].filter((id) => id.length <= 64 && isModelIdText(id));
  const longId = `lab/${"m".repeat(61)}`;
  const junk = ["foo bar", LLM_MODEL_ROTATION_SENTINEL, `custom:${LLM_MODEL_ROTATION_SENTINEL}`, longId, `custom:${longId}`, "gpt-6.1-sol\tx"];
  return [...ids, ...ids.map((id) => `custom:${id}`), ...junk];
}

/** A family key: two spellings of one model share it (marker, vendor, case and dot/dash ignored). */
const familyKey = (id: string): string => (id.replace(/^custom:/, "").split("/").pop() || id).toLowerCase().replace(/(\d)\.(?=\d)/g, "$1-");

function generator(seed: number): () => string[] {
  const pool = alphabet();
  const greenFamily = pool.filter((entry) => familyKey(entry) === familyKey(GREEN));
  const r = rng(seed);
  const any = () => pool[Math.floor(r() * pool.length)]!;
  return () => {
    const first = r() < 0.5 ? greenFamily[Math.floor(r() * greenFamily.length)]! : any();
    const family = pool.filter((entry) => familyKey(entry) === familyKey(first));
    const list = [first];
    const extra = Math.floor(r() * 4);
    for (let i = 0; i < extra; i += 1) {
      const roll = r();
      list.push(roll < 0.55 ? family[Math.floor(r() * family.length)]! : roll < 0.7 ? list[Math.floor(r() * list.length)]! : any());
    }
    return list;
  };
}

type Seats = Pick<TradingPolicy, "llmModel" | "redTeamLlmModel" | "redTeamRotationModels" | "llmRotationModels">;

/** The stored policy and the policy after a save that resends Red's list unchanged (the route's
 *  real path), or undefined when the save refuses the list. */
function saveRedList(list: string[]): { before: Seats; after: Seats; dropped: number } | undefined {
  const before: Seats = { llmModel: GREEN, redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: list };
  const policy: TradingPolicy = { ...DEFAULT_POLICY, ...before };
  const result = normalizeStrategyModelPools({ redTeamRotationModels: list }, policy, before);
  if (result.error) return undefined;
  return { before, after: { ...before, redTeamRotationModels: policy.redTeamRotationModels }, dropped: result.droppedTotal };
}

/** The same with the list on Green and Red on the fixed model. */
function saveGreenList(list: string[]): { before: Seats; after: Seats } | undefined {
  const before: Seats = { llmModel: LLM_MODEL_ROTATION_SENTINEL, llmRotationModels: list, redTeamLlmModel: GREEN };
  const policy: TradingPolicy = { ...DEFAULT_POLICY, ...before };
  const result = normalizeStrategyModelPools({ llmRotationModels: list }, policy, before);
  if (result.error) return undefined;
  return { before, after: { ...before, llmRotationModels: policy.llmRotationModels } };
}

const sortedLines = (policy: Seats, seat: "green" | "red") => [...storedSeatModelLines(policy, seat)].sort();

describe("W1: storedSeatModelLines counts what a save keeps", () => {
  it("the three r2-07 lists are an explicit pair before and after the save", () => {
    for (const list of [
      ["gpt-6-1-sol", "gpt-6.1-sol"],
      ["gpt-6.1-sol", "gpt-6-1-sol"],
      ["openai/gpt-6-1-sol", "gpt-6.1-sol"]
    ]) {
      const saved = saveRedList(list);
      expect(saved, JSON.stringify(list)).toBeDefined();
      expect(saved!.dropped, JSON.stringify(list)).toBe(1);
      expect(saved!.after.redTeamRotationModels).toEqual(["gpt-6.1-sol"]);
      expect(storedSeatModelLines(saved!.before, "red"), JSON.stringify(list)).toEqual(["gpt-6.1-sol"]);
      expect(isOwnerExplicitSameModelPair(saved!.before), JSON.stringify(list)).toBe(true);
      expect(isOwnerExplicitSameModelPair(saved!.after), JSON.stringify(list)).toBe(true);
    }
  });

  it("an exact repeat keeps its served copy, a retired tick still counts, and legacy entries do not", () => {
    const red = (list: unknown[]) => storedSeatModelLines({ llmModel: GREEN, redTeamLlmModel: LLM_MODEL_ROTATION_SENTINEL, redTeamRotationModels: list as string[] }, "red");
    expect(red(["gpt-6.1-sol", "gpt-6.1-sol"])).toEqual(["gpt-6.1-sol"]);
    expect(red(["gpt-6.1-sol", " gpt-6.1-sol "])).toEqual(["gpt-6.1-sol"]);
    // A retired tick is never served, but a save keeps it: it still says "not one model".
    expect(red(["gpt-6.1-sol", "gpt-5.6-sol"])).toEqual(["gpt-6.1-sol", "gpt-5.6-sol"]);
    // A bare id and its `custom:` copy are one model for the run; the save keeps both entries.
    expect(red(["gpt-6-luna", "custom:gpt-6-luna"])).toEqual(["gpt-6-luna"]);
    // Entries a save drops when stored: never counted.
    expect(red(["gpt-6.1-sol", "foo bar", LLM_MODEL_ROTATION_SENTINEL, `lab/${"m".repeat(61)}`, "", "custom:"])).toEqual(["gpt-6.1-sol"]);
    expect(red(["foo bar"])).toEqual([]);
    // Deliberately malformed stored data (a string where the list belongs): the cast is the point, the reader must tolerate it.
    expect(red("gpt-6.1-sol" as unknown as unknown[])).toEqual([]);
  });

  it("over 6,000 generated lists, a save never changes the stored lines or the explicit pair", () => {
    const next = generator(4692);
    let compared = 0;
    let refused = 0;
    let explicit = 0;
    let droppedSome = 0;
    const flips: string[] = [];
    for (let i = 0; i < 6000; i += 1) {
      const list = next();
      const red = saveRedList(list);
      if (!red) {
        refused += 1;
      } else {
        compared += 1;
        if (red.dropped > 0) droppedSome += 1;
        const before = isOwnerExplicitSameModelPair(red.before);
        if (before) explicit += 1;
        if (JSON.stringify(sortedLines(red.before, "red")) !== JSON.stringify(sortedLines(red.after, "red")) || before !== isOwnerExplicitSameModelPair(red.after)) {
          flips.push(`red ${JSON.stringify(list)} -> ${JSON.stringify(red.after.redTeamRotationModels)}`);
        }
      }
      const green = saveGreenList(list);
      if (green) {
        if (
          JSON.stringify(sortedLines(green.before, "green")) !== JSON.stringify(sortedLines(green.after, "green")) ||
          isOwnerExplicitSameModelPair(green.before) !== isOwnerExplicitSameModelPair(green.after)
        ) {
          flips.push(`green ${JSON.stringify(list)} -> ${JSON.stringify(green.after.llmRotationModels)}`);
        }
      }
    }
    expect(flips.slice(0, 10)).toEqual([]);
    // Not vacuous: thousands of saves compared, many of them dropping something, and a real share
    // of them explicit pairs.
    expect(compared).toBeGreaterThanOrEqual(5000);
    expect(droppedSome).toBeGreaterThan(500);
    expect(explicit).toBeGreaterThan(200);
    expect(refused).toBeLessThan(1000);
  }, 120_000);
});
