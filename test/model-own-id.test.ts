// ST-4692 review (class-stats-1): a model's OWN id.  `canonicalModelId` folds older ids forward
// onto the current catalog row, which is right for routing and for "same model line" but wrong for
// statistics.  `ownModelId` never folds: only a row's primary ids (display slug and the wire ids
// the row itself sends) name the row; every alias, predecessor and dated snapshot keeps its own id.
// The class is where history meets, so the class of an id must never change.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  LLM_MODEL_CATALOG,
  RETIRED_LLM_MODEL_CATALOG,
  catalogEntryFor,
  type LlmCatalogEntry
} from "../src/lib/llm-model-catalog";
import { LLM_MODEL_ROTATION_SENTINEL } from "../src/lib/llm-reasoning";
import { modelClassIdFor } from "../src/lib/model-classes";
import { canonicalModelId } from "../src/lib/model-identity";
import { isCatalogPrimaryId, ownModelId, ownModelLabel } from "../src/lib/model-own-id";

const ALL_ROWS: readonly LlmCatalogEntry[] = [...LLM_MODEL_CATALOG, ...RETIRED_LLM_MODEL_CATALOG];

/** The production table of test/model-classes.test.ts, read from its source so the two can never
 *  drift: every spelling the 2026-11-29 audit found, with the class each must resolve to. */
function productionSlugs(): Array<[string, string]> {
  const source = readFileSync(resolve(process.cwd(), "test/model-classes.test.ts"), "utf8");
  const start = source.indexOf("const PRODUCTION_SLUGS");
  const end = source.indexOf("\n];", start);
  expect(start, "PRODUCTION_SLUGS not found in test/model-classes.test.ts").toBeGreaterThan(-1);
  expect(end, "end of PRODUCTION_SLUGS not found").toBeGreaterThan(start);
  const pairs: Array<[string, string]> = [];
  for (const match of source.slice(start, end).matchAll(/\["([^"]+)",\s*"([^"]+)"\]/g)) {
    pairs.push([match[1]!, match[2]!]);
  }
  return pairs;
}

describe("ownModelId: the examples of the contract", () => {
  it("keeps an alias, a predecessor and a family spelling under its own id", () => {
    expect(ownModelId("google/gemini-3.5-flash")).toBe("gemini-3.5-flash");
    expect(ownModelId("gemini-flash-latest")).toBe("gemini-flash-latest");
    expect(ownModelId("google/gemini-2.5-flash")).toBe("gemini-2.5-flash");
    expect(ownModelId("claude-opus-4-8")).toBe("claude-opus-4-8");
    expect(ownModelId("gpt-sol-latest")).toBe("gpt-sol-latest");
    // The fold these ids get from canonicalModelId is exactly what ownModelId must not do.
    expect(canonicalModelId("google/gemini-3.5-flash")).toBe("gemini-4-hydrogen");
    expect(canonicalModelId("gemini-flash-latest")).toBe("gemini-4-hydrogen");
    expect(canonicalModelId("claude-opus-4-8")).toBe("claude-opus-latest");
    expect(canonicalModelId("gpt-sol-latest")).toBe("gpt-6.1-sol");
  });

  it("returns the row's display slug for a row's primary id", () => {
    expect(ownModelId("~google/gemini-4-hydrogen")).toBe("gemini-4-hydrogen");
    expect(ownModelId("claude-opus-latest")).toBe("claude-opus-latest");
    expect(ownModelId("~anthropic/claude-opus-latest")).toBe("claude-opus-latest");
  });

  it("returns an empty string for blank input and for the rotation sentinel", () => {
    for (const blank of [undefined, null, "", "   ", "\t\n", "~", "/", ":batch"]) {
      expect(ownModelId(blank), JSON.stringify(blank)).toBe("");
      expect(isCatalogPrimaryId(blank), JSON.stringify(blank)).toBe(false);
    }
    expect(ownModelId(LLM_MODEL_ROTATION_SENTINEL)).toBe("");
    expect(ownModelId("__rotate__")).toBe("");
    expect(ownModelId("  __rotate__  ")).toBe("");
    expect(isCatalogPrimaryId("__rotate__")).toBe(false);
    // Stored junk that is not a string never throws.
    expect(ownModelId(42 as unknown as string)).toBe("");
    expect(isCatalogPrimaryId({} as unknown as string)).toBe(false);
  });
});

describe("ownModelId: every provider family", () => {
  // [raw spelling, own id, primary?]
  const CASES: Array<[string, string, boolean]> = [
    // OpenAI.  A retired row is a row; the `-latest` spellings and the pre-class ids are aliases
    // or predecessors of the current rows and keep their own ids.
    ["openai/gpt-6.1-sol", "gpt-6.1-sol", true],
    ["gpt-6-astra", "gpt-6-astra", true],
    ["gpt-5.6-sol", "gpt-5.6-sol", true],
    ["openai/gpt-5.6-luna", "gpt-5.6-luna", true],
    ["gpt-6-astra-pro", "gpt-6-astra-pro", true],
    ["gpt-sol-latest", "gpt-sol-latest", false],
    ["gpt-terra-latest", "gpt-terra-latest", false],
    ["gpt-luna-latest", "gpt-luna-latest", false],
    ["gpt-5.6", "gpt-5.6", false],
    ["openai/gpt-5.5", "gpt-5.5", false],
    ["gpt-4o-mini", "gpt-4o-mini", false],
    // Anthropic.  The display slug is a moving alias and the row IS that alias; the native wire id
    // (and for Sonnet the model its OpenRouter alias serves) is the row too.
    ["~anthropic/claude-haiku-latest", "claude-haiku-latest", true],
    ["claude-haiku-5-5", "claude-haiku-latest", true],
    ["claude-sonnet-5", "claude-sonnet-latest", true],
    ["claude-sonnet-5-5", "claude-sonnet-latest", true],
    ["anthropic/claude-opus-5-5", "claude-opus-latest", true],
    ["claude-fable-5-1", "claude-fable-latest", true],
    // D14: the dot and dash spellings of one version are one model.  A primary is matched with a
    // dot read as a dash; any other Anthropic id comes back in Anthropic's own dash spelling.
    ["anthropic/claude-opus-5.5", "claude-opus-latest", true],
    ["claude-fable-5.1", "claude-fable-latest", true],
    ["claude-opus-4-8", "claude-opus-4-8", false],
    ["claude-opus-4.8", "claude-opus-4-8", false],
    ["anthropic/claude-haiku-4.5", "claude-haiku-4-5", false],
    ["claude-sonnet-4.6", "claude-sonnet-4-6", false],
    ["claude-haiku-4-5-20251001", "claude-haiku-4-5-20251001", false],
    ["claude-3-5-sonnet", "claude-3-5-sonnet", false],
    // xAI.
    ["~x-ai/grok-latest", "grok-latest", true],
    ["x-ai/grok-4.7", "grok-latest", true],
    ["xai/grok-latest", "grok-latest", true],
    ["x-ai/grok-4.6", "grok-4.6", false],
    ["grok-4.3", "grok-4.3", false],
    ["grok-build-0.1", "grok-build-0.1", false],
    // Google.  Every pre-Gemini-4 Flash and Pro id is an alias of Hydrogen or Neon.
    ["~google/gemini-4-hydrogen", "gemini-4-hydrogen", true],
    ["google/gemini-4-carbon", "gemini-4-carbon", true],
    ["gemini-4-neon", "gemini-4-neon", true],
    ["gemini-4-argon", "gemini-4-argon", true],
    ["google/gemini-3.5-flash-lite", "gemini-flash-lite-latest", true],
    ["google/gemini-flash-lite-latest", "gemini-flash-lite-latest", true],
    ["google/gemini-3.5-flash", "gemini-3.5-flash", false],
    ["~google/gemini-flash-latest", "gemini-flash-latest", false],
    ["google/gemini-3.7-flash", "gemini-3.7-flash", false],
    ["gemini-pro-latest", "gemini-pro-latest", false],
    ["google/gemini-3.1-pro-preview", "gemini-3.1-pro-preview", false],
    ["gemini-2.5-flash-lite", "gemini-2.5-flash-lite", false],
    // Mistral.  The OpenRouter wire id is the row; an older snapshot is its own model.
    ["mistralai/mistral-medium-3-5", "mistral-medium-latest", true],
    ["mistralai/mistral-small-2603", "mistral-small-latest", true],
    ["mistral-large-4-0", "mistral-large-latest", true],
    ["mistralai/mistral-large-latest", "mistral-large-latest", true],
    ["mistral-large-2512", "mistral-large-2512", false],
    ["mistral-small-2506", "mistral-small-2506", false],
    // D14: OpenRouter's dot spelling of the Medium wire id is the same row.
    ["mistral-medium-3.5", "mistral-medium-latest", true],
    ["mistralai/mistral-medium-3.5", "mistral-medium-latest", true],
    ["mistral-small-3.2", "mistral-small-3-2", false],
    // Moonshot.
    ["moonshotai/kimi-k3.1-pro", "kimi-latest", true],
    ["~moonshotai/kimi-latest", "kimi-latest", true],
    ["kimi-k3", "kimi-k3", false],
    ["moonshot-latest", "moonshot-latest", false],
    // DeepSeek.
    ["~deepseek/deepseek-flash-latest", "deepseek-flash-latest", true],
    ["deepseek-flash", "deepseek-flash-latest", true],
    ["deepseek/deepseek-v4-pro-0813", "deepseek-pro-latest", true],
    ["deepseek-v4-pro", "deepseek-pro-latest", true],
    ["deepseek/deepseek-v4-flash-0731", "deepseek-v4-flash-0731", false],
    ["deepseek-chat", "deepseek-chat", false],
    ["deepseek-r1", "deepseek-r1", false],
    // MiniMax.  The native ids differ from the display slugs only in letter case.
    ["MiniMax-M3.1-Flash", "minimax-m3.1-flash", true],
    ["minimax/minimax-m3.1-flash", "minimax-m3.1-flash", true],
    ["MiniMax-M3", "minimax-m3", true],
    ["minimax/minimax-m3", "minimax-m3", true],
    ["minimax-m2.7", "minimax-m2.7", false],
    // Meta.
    ["meta/muse-spark-1.3-contributor", "muse-spark-1.3-contributor", true],
    ["muse-wonder-full-1.0-contributor", "muse-wonder-full-1.0-contributor", true],
    ["meta/muse-wonder", "muse-wonder-1.0", true],
    ["muse-glimmer-30b", "muse-glimmer-30b", true],
    ["meta-llama/llama-4-maverick", "llama-4-maverick", false],
    ["llama-3.3-70b-instruct", "llama-3.3-70b-instruct", false],
    // No catalog row and no family.
    ["acme/foo-1", "foo-1", false],
    ["my-lab/custom-1", "custom-1", false]
  ];

  it("resolves each spelling to its own id and says whether it is a row's primary id", () => {
    for (const [raw, own, primary] of CASES) {
      expect(ownModelId(raw), raw).toBe(own);
      expect(isCatalogPrimaryId(raw), `${raw} primary`).toBe(primary);
    }
  });

  it("never returns the current row for an id the catalog only lists as an alias or predecessor", () => {
    for (const row of ALL_ROWS) {
      const primary = new Set(
        [row.displaySlug, row.openRouterSlug, row.nativeSlug, row.expectedLatestSlug ?? ""].map((id) => ownModelId(id)).filter(Boolean)
      );
      expect([...primary], row.displaySlug).toEqual([row.displaySlug]);
      for (const id of [...row.aliases, ...(row.predecessors ?? [])]) {
        const own = ownModelId(id);
        // An alias that is only another routing spelling of a primary id (anthropic/claude-haiku-latest,
        // or a wire id the row also lists as an alias) is the row.  Anything else keeps its own name.
        if (isCatalogPrimaryId(id)) continue;
        expect(own, `${row.displaySlug} lists ${id}`).not.toBe(row.displaySlug);
        const leaf = id.trim().toLowerCase().replace(/^~/, "").split("/").pop()!;
        // D14: Anthropic and Mistral ids come back in their native dash spelling.
        const expected = /^(?:claude|mistral)-/.test(leaf) ? leaf.replace(/(\d)\.(?=\d)/g, "$1-") : leaf;
        expect(own, `${row.displaySlug} lists ${id}`).toBe(expected);
      }
    }
  });
});

describe("ownModelId: spelling twins (D14)", () => {
  it("gives the dot and dash spellings of one version one id", () => {
    for (const [dot, dash] of [
      ["claude-opus-5.5", "claude-opus-5-5"],
      ["claude-opus-4.8", "claude-opus-4-8"],
      ["mistral-medium-3.5", "mistral-medium-3-5"],
      ["claude-haiku-5.5", "claude-haiku-5-5"],
      ["claude-sonnet-5.5", "claude-sonnet-5-5"],
      ["claude-haiku-4.5", "claude-haiku-4-5"],
      ["claude-sonnet-4.6", "claude-sonnet-4-6"],
      ["claude-3.5-sonnet-20240620", "claude-3-5-sonnet-20240620"]
    ]) {
      expect(ownModelId(dot), dot).toBe(ownModelId(dash));
      expect(ownModelId(`anthropic/${dot}`), dot).toBe(ownModelId(dash));
      expect(isCatalogPrimaryId(dot), dot).toBe(isCatalogPrimaryId(dash));
    }
    expect(ownModelId("claude-opus-5.5")).toBe("claude-opus-latest");
    expect(ownModelId("mistral-medium-3.5")).toBe("mistral-medium-latest");
    expect(ownModelId("claude-opus-4.8")).toBe("claude-opus-4-8");
  });

  it("keeps the recorded spelling for families whose native ids use dots", () => {
    for (const id of ["gpt-5.5", "gpt-5.6-sol", "gemini-3.5-flash", "grok-4.6", "kimi-k3.1", "minimax-m2.7", "deepseek-v4.1-flash-1017", "muse-spark-1.3"]) {
      expect(ownModelId(id), id).toBe(id);
    }
    // The dash twin of a dotted catalog primary is still that row, whatever the family.
    expect(ownModelId("google/gemini-3-5-flash-lite")).toBe("gemini-flash-lite-latest");
  });

  it("never lets two catalog rows share a primary once a dot is read as a dash", () => {
    const owner = new Map<string, string>();
    for (const row of ALL_ROWS) {
      for (const id of [row.displaySlug, row.openRouterSlug, row.nativeSlug, row.expectedLatestSlug ?? ""]) {
        if (!id) continue;
        const key = id.toLowerCase().replace(/^~/, "").split("/").pop()!.replace(/(\d)\.(?=\d)/g, "$1-");
        expect(owner.get(key) ?? row.displaySlug, `${key} is a primary of ${owner.get(key)} and ${row.displaySlug}`).toBe(row.displaySlug);
        owner.set(key, row.displaySlug);
        expect(ownModelId(id), `${row.displaySlug} via ${id}`).toBe(row.displaySlug);
      }
    }
  });
});

describe("ownModelId: spelling variants", () => {
  it("ignores letter case, the transport prefix, the vendor prefix, a leading tilde and :batch", () => {
    for (const spelling of [
      "gemini-4-hydrogen",
      "  gemini-4-hydrogen  ",
      "GEMINI-4-HYDROGEN",
      "google/gemini-4-hydrogen",
      "~google/gemini-4-hydrogen",
      "openrouter/google/gemini-4-hydrogen",
      "OpenRouter/~Google/Gemini-4-Hydrogen",
      "google/gemini-4-hydrogen:batch",
      "~google/gemini-4-hydrogen:BATCH"
    ]) {
      expect(ownModelId(spelling), spelling).toBe("gemini-4-hydrogen");
      expect(isCatalogPrimaryId(spelling), spelling).toBe(true);
    }
    for (const spelling of ["gemini-3.5-flash", "Gemini-3.5-Flash", "google/gemini-3.5-flash", "openrouter/google/gemini-3.5-flash", "~google/gemini-3.5-flash:batch"]) {
      expect(ownModelId(spelling), spelling).toBe("gemini-3.5-flash");
      expect(isCatalogPrimaryId(spelling), spelling).toBe(false);
    }
    // An unknown id is lower-cased and loses its vendor, like every other id.
    expect(ownModelId("Acme/Foo-1")).toBe("foo-1");
    expect(ownModelId("openrouter/Acme/Foo-1:batch")).toBe("foo-1");
  });

  it("keeps a dated suffix: a pinned snapshot is its own model", () => {
    expect(ownModelId("google/gemini-4-carbon-20261120")).toBe("gemini-4-carbon-20261120");
    expect(ownModelId("openai/gpt-6.1-sol-20261101")).toBe("gpt-6.1-sol-20261101");
    expect(ownModelId("gpt-4o-mini-2024-07-18")).toBe("gpt-4o-mini-2024-07-18");
    expect(ownModelId("gpt-5.5-2026-03-01")).toBe("gpt-5.5-2026-03-01");
    expect(ownModelId("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5-20251001");
    expect(ownModelId("deepseek/deepseek-v4.1-flash-1017")).toBe("deepseek-v4.1-flash-1017");
    for (const dated of ["google/gemini-4-carbon-20261120", "openai/gpt-6.1-sol-20261101", "deepseek/deepseek-v4.1-flash-1017"]) {
      expect(isCatalogPrimaryId(dated), dated).toBe(false);
    }
    // A dated id that IS a row's wire id is the row.
    expect(ownModelId("deepseek/deepseek-v4-pro-0813")).toBe("deepseek-pro-latest");
    expect(ownModelId("mistralai/mistral-small-2603")).toBe("mistral-small-latest");
  });

  it("is stable: the own id of an own id is itself", () => {
    const spellings = [
      ...productionSlugs().map(([slug]) => slug),
      ...ALL_ROWS.flatMap((row) => [row.displaySlug, row.openRouterSlug, row.nativeSlug, ...row.aliases, ...(row.predecessors ?? [])]),
      "Acme/Foo-1",
      "foo:batch:batch",
      "~~odd/~~leaf:batch ",
      "x:batch /"
    ].filter(Boolean);
    for (const spelling of spellings) {
      const own = ownModelId(spelling);
      expect(ownModelId(own), spelling).toBe(own);
      expect(own, spelling).toBe(own.trim().toLowerCase());
      expect(own.includes("/"), spelling).toBe(false);
      expect(own.startsWith("~"), spelling).toBe(false);
    }
  });
});

describe("ownModelId: catalog rows stay apart", () => {
  it("gives every catalog row, offered or retired, its own display slug", () => {
    const owns = ALL_ROWS.map((row) => ownModelId(row.displaySlug));
    expect(owns).toEqual(ALL_ROWS.map((row) => row.displaySlug));
    // No two DIFFERENT rows collapse to one own id.
    expect(new Set(owns).size).toBe(ALL_ROWS.length);
  });

  it("maps each of a row's wire ids to that row and to no other", () => {
    const claimedBy = new Map<string, string>();
    for (const row of ALL_ROWS) {
      for (const id of [row.displaySlug, row.openRouterSlug, row.nativeSlug, row.expectedLatestSlug ?? ""]) {
        if (!id) continue; // Code CLI-only rows have no OpenRouter id.
        expect(isCatalogPrimaryId(id), `${row.displaySlug} via ${id}`).toBe(true);
        expect(ownModelId(id), `${row.displaySlug} via ${id}`).toBe(row.displaySlug);
        expect(ownModelId(`openrouter/${id}`), `${row.displaySlug} via openrouter/${id}`).toBe(row.displaySlug);
        // The catalog itself must not give one bare id to two rows as a primary id.
        const bare = id.toLowerCase().replace(/^~/, "").split("/").pop()!;
        expect(claimedBy.get(bare) ?? row.displaySlug, `${bare} is a primary id of two rows`).toBe(row.displaySlug);
        claimedBy.set(bare, row.displaySlug);
      }
    }
  });

  it("agrees with the catalog about which row an own id belongs to", () => {
    // The own id is a narrower name, never a different model: the catalog still resolves it to
    // the row that listed the spelling.
    for (const row of ALL_ROWS) {
      for (const id of [row.displaySlug, row.openRouterSlug, row.nativeSlug, ...row.aliases]) {
        if (!id) continue;
        expect(catalogEntryFor(ownModelId(id))?.displaySlug, `${row.displaySlug} via ${id}`).toBe(catalogEntryFor(id)?.displaySlug);
      }
    }
  });
});

describe("ownModelId: the class never changes, only the member identity", () => {
  it("keeps every production spelling in its class", () => {
    const table = productionSlugs();
    // Guard the extraction itself: a refactor of the table must not turn this into a no-op.
    expect(table.length).toBeGreaterThan(70);
    const moved: string[] = [];
    for (const [slug, classId] of table) {
      const own = ownModelId(slug);
      if (modelClassIdFor(own) !== modelClassIdFor(slug) || modelClassIdFor(own) !== classId) {
        moved.push(`${slug} -> ${own}: ${modelClassIdFor(slug)} -> ${modelClassIdFor(own)} (table: ${classId})`);
      }
    }
    expect(moved).toEqual([]);
  });

  it("keeps every catalog spelling, alias and predecessor in its row's class", () => {
    const moved: string[] = [];
    for (const row of ALL_ROWS) {
      for (const id of [row.displaySlug, row.openRouterSlug, row.nativeSlug, row.expectedLatestSlug ?? "", ...row.aliases, ...(row.predecessors ?? [])]) {
        if (!id) continue;
        const own = ownModelId(id);
        if (modelClassIdFor(own) !== modelClassIdFor(id)) {
          moved.push(`${row.displaySlug} lists ${id} -> ${own}: ${modelClassIdFor(id)} -> ${modelClassIdFor(own)}`);
        }
      }
    }
    expect(moved).toEqual([]);
  });

  it("separates members inside a class that canonicalModelId merges", () => {
    // One class, one canonical line, four own ids: this is the fix for class-stats-1.
    const flash = ["gemini-4-hydrogen", "gemini-3.5-flash", "~google/gemini-flash-latest", "google/gemini-3.7-flash"];
    expect(new Set(flash.map((id) => modelClassIdFor(id)))).toEqual(new Set(["google-flash"]));
    expect(new Set(flash.map((id) => canonicalModelId(id)))).toEqual(new Set(["gemini-4-hydrogen"]));
    expect(flash.map((id) => ownModelId(id))).toEqual(["gemini-4-hydrogen", "gemini-3.5-flash", "gemini-flash-latest", "gemini-3.7-flash"]);
    // The same for the OpenAI ids of finding class-stats-1: the proposal spelling keeps its own id.
    expect(ownModelId("gpt-luna-latest")).not.toBe("gpt-6-luna");
    expect(modelClassIdFor(ownModelId("gpt-luna-latest"))).toBe("openai-luna");
  });

  it("documents the one case-sensitive corner: an id no rule can place", () => {
    // modelClassIdFor keeps the letter case of an unplaced id inside its one-member class id, and
    // an own id is always lower-case.  Classify the OWN id on both sides of a comparison.
    expect(modelClassIdFor("Acme/Foo-1")).toBe("unclassified:Foo-1");
    expect(modelClassIdFor(ownModelId("Acme/Foo-1"))).toBe("unclassified:foo-1");
    expect(modelClassIdFor(ownModelId("acme/foo-1"))).toBe(modelClassIdFor("acme/foo-1"));
  });
});

describe("ownModelLabel", () => {
  it("is the catalog label for a row's primary id, offered or retired", () => {
    for (const row of ALL_ROWS) {
      expect(ownModelLabel(row.displaySlug), row.displaySlug).toBe(row.label);
      expect(ownModelLabel(row.nativeSlug), `${row.displaySlug} via native ${row.nativeSlug}`).toBe(row.label);
    }
    expect(ownModelLabel("gemini-4-hydrogen")).toBe("gemini-4-hydrogen — Gemini 4 agentic workhorse, successor to Flash");
    expect(ownModelLabel("gpt-5.6-sol")).toBe("gpt-5.6-sol — retired: replaced by gpt-6.1-sol");
    // Any spelling of a primary id works.
    expect(ownModelLabel("~google/gemini-4-hydrogen")).toBe(ownModelLabel("gemini-4-hydrogen"));
  });

  it("is the own id itself for any other model, and empty for no model", () => {
    expect(ownModelLabel("gemini-3.5-flash")).toBe("gemini-3.5-flash");
    expect(ownModelLabel("google/gemini-3.5-flash")).toBe("gemini-3.5-flash");
    expect(ownModelLabel("claude-opus-4-8")).toBe("claude-opus-4-8");
    expect(ownModelLabel("gpt-5.5")).toBe("gpt-5.5");
    expect(ownModelLabel("foo-1")).toBe("foo-1");
    // Never the label of the row the id used to be folded into.
    expect(ownModelLabel("gemini-flash-latest")).not.toContain("hydrogen");
    expect(ownModelLabel("")).toBe("");
    expect(ownModelLabel("   ")).toBe("");
    expect(ownModelLabel("__rotate__")).toBe("");
  });
});
