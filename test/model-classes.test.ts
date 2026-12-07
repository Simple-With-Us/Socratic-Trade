// ST-4692: the model class registry.  A class is a stable family (Gemini Pro, GPT Sol) that
// outlives any one model; every id ever recorded must land in exactly one class, classes must
// never mix, and per-model identity must stay separate inside a class.
import { describe, expect, it } from "vitest";
import {
  CATALOG_DISPLAY_SLUGS,
  LLM_MODEL_CATALOG,
  RETIRED_LLM_MODEL_CATALOG,
  modelClassFor
} from "../src/lib/llm-model-catalog";
import { CURATED_LLM_MODEL_GROUPS } from "../app/ui/llm-model-catalog";
import {
  HISTORICAL_CLASS_MEMBERS,
  MODEL_CLASS_LABELS,
  MODEL_CLASS_PROVIDER_LABELS,
  MODEL_CLASS_PROVIDER_ORDER,
  UNCLASSIFIED_CLASS_PREFIX,
  isSameModelClass,
  isUnclassifiedModelClass,
  listModelClasses,
  modelClassIdFor,
  modelClassInfo,
  modelClassLabelFor
} from "../src/lib/model-classes";
import { canonicalModelId } from "../src/lib/model-identity";

/** Every spelling the 2026-11-29 production audit found in llm_usage / trade_proposals, plus the
 *  historical ids that have no catalog row, with the class each must resolve to. */
const PRODUCTION_SLUGS: Array<[string, string]> = [
  // The same Mistral Medium under its proposal spelling and its usage spelling.
  ["mistral-medium-latest", "mistral-medium"],
  ["mistralai/mistral-medium-3-5", "mistral-medium"],
  ["mistralai/mistral-small-2603", "mistral-small"],
  ["mistral-large-2512", "mistral-large"],
  // Gemini Flash under three spellings (native, OpenRouter family alias, versioned wire id).
  ["gemini-3.5-flash", "google-flash"],
  ["~google/gemini-flash-latest", "google-flash"],
  ["google/gemini-3.7-flash", "google-flash"],
  ["gemini-4-hydrogen", "google-flash"],
  ["google/gemini-4-hydrogen:batch", "google-flash"],
  ["gemini-flash-lite-latest", "google-flash-lite"],
  ["google/gemini-3.5-flash-lite", "google-flash-lite"],
  ["gemini-2.5-flash-lite", "google-flash-lite"],
  // Gemini Pro: Pro, then Argon, now Carbon and Neon.
  ["gemini-pro-latest", "google-pro"],
  ["~google/gemini-pro-latest", "google-pro"],
  ["gemini-3.1-pro-preview", "google-pro"],
  ["google/gemini-2.5-pro", "google-pro"],
  ["gemini-4-argon", "google-pro"],
  ["google/gemini-4-argon", "google-pro"],
  ["gemini-4-neon", "google-pro"],
  ["gemini-4-carbon", "google-pro"],
  ["google/gemini-4-carbon", "google-pro"],
  ["google/gemini-4-carbon-20261120", "google-pro"],
  // OpenAI: the small models under three spellings, plus the pre-class generations.
  ["gpt-5.4-nano", "openai-luna"],
  ["gpt-nano-latest", "openai-luna"],
  ["openai/gpt-5.4-nano", "openai-luna"],
  ["openrouter/openai/gpt-4o-mini", "openai-luna"],
  ["gpt-4o-mini", "openai-luna"],
  ["gpt-4o-mini-2024-07-18", "openai-luna"],
  ["gpt-5.4-mini", "openai-luna"],
  ["gpt-mini-latest", "openai-luna"],
  ["gpt-5.4", "openai-luna"],
  ["gpt-5.6-luna", "openai-luna"],
  ["gpt-6-luna", "openai-luna"],
  ["gpt-4o", "openai-terra"],
  ["openai/gpt-4o-2024-08-06", "openai-terra"],
  ["gpt-5.6-terra", "openai-terra"],
  ["openai/gpt-5.6-terra", "openai-terra"],
  ["gpt-6.1-terra", "openai-terra"],
  ["gpt-5.5", "openai-sol"],
  ["openai/gpt-5.5", "openai-sol"],
  ["gpt-5.5-2026-03-01", "openai-sol"],
  ["gpt-5.6", "openai-sol"],
  ["gpt-5.6-sol", "openai-sol"],
  ["openai/gpt-6.1-sol-20261101", "openai-sol"],
  ["gpt-6-astra", "openai-astra"],
  ["gpt-6-astra-pro", "openai-astra"],
  // Anthropic, xAI, DeepSeek, Kimi.
  ["claude-sonnet-5", "anthropic-sonnet"],
  ["~anthropic/claude-sonnet-latest", "anthropic-sonnet"],
  ["claude-3-5-sonnet", "anthropic-sonnet"],
  ["claude-haiku-4-5-20251001", "anthropic-haiku"],
  ["anthropic/claude-opus-5.5", "anthropic-opus"],
  ["claude-fable-5", "anthropic-fable"],
  ["grok-4.3", "xai-grok"],
  ["~x-ai/grok-latest", "xai-grok"],
  ["grok-build-0.1", "xai-grok"],
  ["deepseek/deepseek-v4-flash-0731", "deepseek-flash"],
  ["deepseek-chat", "deepseek-flash"],
  ["deepseek-pro-latest", "deepseek-pro"],
  ["deepseek-r1", "deepseek-pro"],
  ["deepseek-reasoner", "deepseek-pro"],
  ["kimi-k3", "moonshot-kimi"],
  ["moonshotai/kimi-k3.1-pro", "moonshot-kimi"],
  // MiniMax: the full M-series models and the Flash tier are two classes.
  ["minimax-m3.1-flash", "minimax-flash"],
  ["MiniMax-M3.1-Flash", "minimax-flash"],
  ["minimax-m3", "minimax"],
  ["MiniMax-M3", "minimax"],
  ["minimax-m4", "minimax"],
  ["MiniMax-M4", "minimax"],
  ["minimax/minimax-m3", "minimax"],
  ["minimax-m2.7", "minimax"],
  // Meta: four Muse classes and the retired Llama class.
  ["muse-spark-1.3", "meta-spark"],
  ["meta/muse-spark-1.3-contributor", "meta-spark"],
  ["muse-wonder-1.0", "meta-wonder"],
  ["muse-wonder-1.0-contributor", "meta-wonder"],
  ["muse-wonder-full-1.0-contributor", "meta-wonder-full"],
  ["muse-glimmer-30b", "meta-glimmer"],
  ["llama-3.3-70b-instruct", "meta-llama"],
  ["meta-llama/llama-3.3-70b-instruct", "meta-llama"],
  ["llama-4-maverick", "meta-llama"],
  ["meta-llama/llama-4-maverick", "meta-llama"],
  ["llama-4-scout", "meta-llama"],
  // D12: the OpenRouter alias "gpt-latest" stays unclassified on purpose; the owner has not said
  // which class it was (it served gpt-5.5 at the time), so it is never guessed into one.
  ["~openai/gpt-latest", "unclassified:gpt-latest"],
  // Another vendor's embedding model is not Meta's Llama (classes never mix).
  ["nvidia/llama-nemotron-embed-vl-1b-v2-20260224", "unclassified:llama-nemotron-embed-vl-1b-v2-20260224"]
];

describe("model class registry (ST-4692)", () => {
  it("resolves every production spelling to its class", () => {
    for (const [slug, classId] of PRODUCTION_SLUGS) {
      expect(modelClassIdFor(slug), slug).toBe(classId);
    }
  });

  it("resolves every catalog row, by every id it answers to, to the row's class", () => {
    for (const row of LLM_MODEL_CATALOG) {
      // Offered rows win every key, so each of their ids names their own class.
      for (const id of [row.displaySlug, row.openRouterSlug, row.nativeSlug, ...row.aliases]) {
        if (!id) continue; // Code CLI-only rows have no OpenRouter id.
        expect(modelClassIdFor(id), `${row.displaySlug} via ${id}`).toBe(row.lineage);
      }
    }
    for (const row of RETIRED_LLM_MODEL_CATALOG) {
      expect(modelClassIdFor(row.displaySlug), row.displaySlug).toBe(row.lineage);
      expect(modelClassIdFor(row.openRouterSlug), row.openRouterSlug).toBe(row.lineage);
      // The native id too ("MiniMax-M3" differs from its display slug in more than routing).
      expect(modelClassIdFor(row.nativeSlug), `${row.displaySlug} via native ${row.nativeSlug}`).toBe(row.lineage);
    }
  });

  it("agrees with the catalog's modelClassFor wherever the catalog knows the id", () => {
    for (const [slug] of PRODUCTION_SLUGS) {
      const fromCatalog = modelClassFor(slug);
      if (fromCatalog) expect(modelClassIdFor(slug), slug).toBe(fromCatalog);
    }
    // The catalog helper stays catalog-only: a historical id without a row is still undefined
    // there, and gets its class from the registry.
    expect(modelClassFor("gpt-5.6-terra")).toBeUndefined();
    expect(modelClassIdFor("gpt-5.6-terra")).toBe("openai-terra");
  });

  it("gives an unknown id its own one-member class instead of guessing", () => {
    expect(modelClassIdFor("acme/foo-1")).toBe("unclassified:foo-1");
    expect(modelClassIdFor("foo-1")).toBe("unclassified:foo-1");
    expect(modelClassIdFor("o4-mini")).toBe("unclassified:o4-mini");
    expect(modelClassIdFor("gemini-4-xenon")).toBe("unclassified:gemini-4-xenon");
    // The Llama family rule matches the word, not the letters: an id that merely contains
    // "llama" is not folded into the retired Llama class.
    expect(modelClassIdFor("ollama-custom")).toBe("unclassified:ollama-custom");
    expect(modelClassIdFor("allama-x")).toBe("unclassified:allama-x");
    expect(modelClassIdFor("llama-5-behemoth")).toBe("meta-llama");
    expect(modelClassIdFor("code-llama-34b")).toBe("meta-llama");
    expect(modelClassIdFor("meta-llama/llama-5-behemoth")).toBe("meta-llama");
    // Another vendor's Llama derivative or an embedding model is never folded into Meta's class.
    expect(modelClassIdFor("nvidia/llama-3.1-nemotron-70b-instruct")).toBe("unclassified:llama-3.1-nemotron-70b-instruct");
    expect(modelClassIdFor("llama-nemotron-embed-vl-1b-v2")).toBe("unclassified:llama-nemotron-embed-vl-1b-v2");
    expect(modelClassIdFor("acme/llama-embed-small")).toBe("unclassified:llama-embed-small");
    expect(modelClassIdFor("acme/foo-1")).toBe(`${UNCLASSIFIED_CLASS_PREFIX}${canonicalModelId("acme/foo-1")}`);
    expect(isUnclassifiedModelClass(modelClassIdFor("acme/foo-1"))).toBe(true);
    expect(isUnclassifiedModelClass("google-pro")).toBe(false);
    // Blank input is the only case with no class at all.
    expect(modelClassIdFor("")).toBe("");
    expect(modelClassIdFor("   ")).toBe("");
    expect(modelClassIdFor(null)).toBe("");
    expect(modelClassIdFor(undefined)).toBe("");
  });

  it("lists every known class once, grouped in picker provider order", () => {
    const classes = listModelClasses();
    const ids = classes.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    // Every class a catalog row or the historical map names is listed, and nothing else.
    const expected = new Set<string>([
      ...LLM_MODEL_CATALOG.map((row) => row.lineage ?? ""),
      ...RETIRED_LLM_MODEL_CATALOG.map((row) => row.lineage ?? ""),
      ...HISTORICAL_CLASS_MEMBERS.map((group) => group.classId)
    ]);
    expected.delete("");
    expect(new Set(ids)).toEqual(expected);
    // Provider order never goes backwards.
    const ranks = classes.map((c) => MODEL_CLASS_PROVIDER_ORDER.findIndex((provider) => provider === c.provider));
    expect(ranks.every((rank) => rank >= 0)).toBe(true);
    expect([...ranks].sort((a, b) => a - b)).toEqual(ranks);
    // Within a provider the catalog order holds.
    expect(ids.filter((id) => id.startsWith("openai-"))).toEqual(["openai-astra", "openai-sol", "openai-terra", "openai-luna"]);
    expect(ids.filter((id) => id.startsWith("google-"))).toEqual(["google-flash-lite", "google-flash", "google-pro"]);
    expect(ids.filter((id) => id.startsWith("minimax"))).toEqual(["minimax-flash", "minimax"]);
    for (const info of classes) {
      expect(info.label, info.id).toBeTruthy();
      expect(MODEL_CLASS_LABELS[info.id], `${info.id} needs a label`).toBe(info.label);
      expect(info.providerLabel, info.id).toBeTruthy();
      expect(info.retiredClass, info.id).toBe(info.current.length === 0);
      expect(new Set(info.members).size, info.id).toBe(info.members.length);
      // Current models come first in members, and are offered rows.
      expect(info.members.slice(0, info.current.length), info.id).toEqual(info.current);
      for (const slug of info.current) expect(CATALOG_DISPLAY_SLUGS, slug).toContain(slug);
    }
  });

  it("groups providers exactly as the model picker does (one order, one set of labels)", () => {
    // The picker builds its groups from the registry's constants; a provider added or reordered
    // in one place must show up in both, or class views and the picker would disagree.
    expect(CURATED_LLM_MODEL_GROUPS.map((group) => group.provider)).toEqual([...MODEL_CLASS_PROVIDER_ORDER]);
    for (const group of CURATED_LLM_MODEL_GROUPS) {
      expect(group.label, group.provider).toBe(MODEL_CLASS_PROVIDER_LABELS[group.provider as keyof typeof MODEL_CLASS_PROVIDER_LABELS]);
    }
    // Every provider with a catalog row has a place in the order, and each listed class uses it.
    const catalogProviders = new Set([...LLM_MODEL_CATALOG, ...RETIRED_LLM_MODEL_CATALOG].map((row) => row.provider));
    for (const provider of catalogProviders) expect(MODEL_CLASS_PROVIDER_ORDER, provider).toContain(provider);
    for (const info of listModelClasses()) {
      expect(info.providerLabel, info.id).toBe(MODEL_CLASS_PROVIDER_LABELS[info.provider as keyof typeof MODEL_CLASS_PROVIDER_LABELS]);
    }
  });

  it("puts every offered model in exactly one class's current list", () => {
    const classes = listModelClasses();
    for (const slug of CATALOG_DISPLAY_SLUGS) {
      const owners = classes.filter((c) => c.current.includes(slug)).map((c) => c.id);
      expect(owners, slug).toEqual([modelClassIdFor(slug)]);
    }
  });

  it("never mixes classes: every member resolves back to its own class, as a canonical id", () => {
    const seen = new Map<string, string>();
    for (const info of listModelClasses()) {
      for (const member of info.members) {
        expect(modelClassIdFor(member), `${info.id} member ${member}`).toBe(info.id);
        expect(canonicalModelId(member), `${info.id} member ${member}`).toBe(member);
        expect(seen.get(member), `${member} is in ${seen.get(member)} and ${info.id}`).toBeUndefined();
        seen.set(member, info.id);
      }
    }
  });

  it("models the Gemini Pro class as Carbon and Neon today, with Argon as history", () => {
    const pro = modelClassInfo("google-pro");
    expect(pro.label).toBe("Gemini Pro");
    expect(pro.provider).toBe("gemini");
    expect(pro.providerLabel).toBe("Google");
    expect(pro.current).toEqual(["gemini-4-carbon", "gemini-4-neon"]);
    expect(pro.members).toEqual(["gemini-4-carbon", "gemini-4-neon", "gemini-4-argon"]);
    expect(pro.retiredClass).toBe(false);

    const flash = modelClassInfo("google-flash");
    expect(flash.label).toBe("Gemini Flash");
    expect(flash.current).toEqual(["gemini-4-hydrogen"]);
    expect(modelClassInfo("google-flash-lite").current).toEqual(["gemini-flash-lite-latest"]);
    expect(modelClassLabelFor("gemini-3.1-pro-preview")).toBe("Gemini Pro");
    expect(modelClassLabelFor("gemini-4-argon")).toBe("Gemini Pro");
    expect(modelClassLabelFor("gemini-2.5-flash")).toBe("Gemini Flash");
  });

  it("carries historical ids as members of their matched class", () => {
    expect(modelClassInfo("openai-sol").members).toEqual(["gpt-6.1-sol", "gpt-5.6-sol", "gpt-5.5"]);
    expect(modelClassInfo("openai-terra").members).toEqual(["gpt-6.1-terra", "gpt-5.6-terra", "gpt-4o"]);
    expect(modelClassInfo("openai-luna").members).toEqual([
      "gpt-6-luna",
      "gpt-5.6-luna",
      "gpt-5.4",
      "gpt-mini-latest",
      "gpt-5.4-nano",
      "gpt-4o-mini"
    ]);
    expect(modelClassInfo("xai-grok").members).toEqual(["grok-latest", "grok-build-0.1"]);
    expect(modelClassInfo("deepseek-pro").members).toEqual(["deepseek-pro-latest", "deepseek-r1"]);
    // MiniMax M-Series: history plus the offered MiniMax M4 row (2026-12-07), so the class
    // is no longer retired and M4 leads its members.
    const minimax = modelClassInfo("minimax");
    expect(minimax).toMatchObject({ label: "MiniMax M-Series", current: ["minimax-m4"], retiredClass: false, provider: "minimax" });
    expect(minimax.members).toEqual(["minimax-m4", "minimax-m3", "minimax-m2.7"]);
    // Retired classes: history only, nothing offered.
    const llama = modelClassInfo("meta-llama");
    expect(llama).toMatchObject({ label: "Llama", current: [], retiredClass: true, provider: "meta", providerLabel: "Meta" });
    expect(llama.members).toEqual(["llama-3.3-70b-instruct", "llama-4-maverick", "llama-4-scout"]);
    expect(modelClassInfo("meta-glimmer").retiredClass).toBe(true);
  });

  it("labels models by class", () => {
    expect(modelClassLabelFor("gpt-6.1-sol")).toBe("GPT Sol");
    expect(modelClassLabelFor("gpt-5.5")).toBe("GPT Sol");
    expect(modelClassLabelFor("gpt-4o-mini")).toBe("GPT Luna");
    expect(modelClassLabelFor("claude-sonnet-latest")).toBe("Claude Sonnet");
    expect(modelClassLabelFor("grok-latest")).toBe("Grok");
    expect(modelClassLabelFor("mistral-large-latest")).toBe("Mistral Large");
    expect(modelClassLabelFor("kimi-latest")).toBe("Kimi");
    expect(modelClassLabelFor("deepseek-flash-latest")).toBe("DeepSeek Flash");
    expect(modelClassLabelFor("minimax-m3.1-flash")).toBe("MiniMax Flash");
    expect(modelClassLabelFor("muse-spark-1.3-contributor")).toBe("Muse Spark");
    expect(modelClassLabelFor("llama-4-scout")).toBe("Llama");
    // An unplaced model is shown under its own name, never under an invented family.
    expect(modelClassLabelFor("acme/foo-1")).toBe("foo-1");
    expect(modelClassLabelFor("")).toBe("");
    expect(modelClassLabelFor(null)).toBe("");
  });

  it("compares models by class without merging model identity", () => {
    // One class, several models.
    expect(isSameModelClass("gemini-4-carbon", "gemini-4-neon")).toBe(true);
    expect(isSameModelClass("gemini-4-neon", "gemini-4-argon")).toBe(true);
    expect(isSameModelClass("google/gemini-3.1-pro-preview", "gemini-4-carbon")).toBe(true);
    expect(isSameModelClass("gpt-6.1-sol", "gpt-5.5")).toBe(true);
    expect(canonicalModelId("gemini-4-carbon")).not.toBe(canonicalModelId("gemini-4-neon"));
    // Flash, Flash Lite and Pro are three classes.
    expect(isSameModelClass("gemini-4-hydrogen", "gemini-flash-lite-latest")).toBe(false);
    expect(isSameModelClass("gemini-4-hydrogen", "gemini-4-neon")).toBe(false);
    expect(isSameModelClass("gemini-flash-lite-latest", "gemini-4-carbon")).toBe(false);
    // Astra, Sol, Terra and Luna are four classes.
    const openAi = ["gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna"];
    for (const left of openAi) {
      for (const right of openAi) {
        expect(isSameModelClass(left, right), `${left} vs ${right}`).toBe(left === right);
      }
    }
    expect(isSameModelClass("minimax-m3", "minimax-m3.1-flash")).toBe(false);
    expect(isSameModelClass("muse-wonder-1.0-contributor", "muse-wonder-full-1.0-contributor")).toBe(false);
    // Unplaced models: one model is its own class; two different ones never match.
    expect(isSameModelClass("acme/foo-1", "foo-1")).toBe(true);
    expect(isSameModelClass("foo-1", "foo-2")).toBe(false);
    // Blank never matches anything, including blank.
    expect(isSameModelClass("", "")).toBe(false);
    expect(isSameModelClass(null, "gemini-4-neon")).toBe(false);
    expect(isSameModelClass("gemini-4-neon", undefined)).toBe(false);
  });

  it("never throws for an unknown, unclassified or malformed class id", () => {
    expect(modelClassInfo("unclassified:foo-1")).toEqual({
      id: "unclassified:foo-1",
      label: "foo-1",
      provider: "other",
      providerLabel: "Other",
      current: [],
      members: ["foo-1"],
      retiredClass: true
    });
    expect(modelClassInfo("acme-big-one")).toEqual({
      id: "acme-big-one",
      label: "Big One",
      provider: "other",
      providerLabel: "Other",
      current: [],
      members: [],
      retiredClass: true
    });
    expect(modelClassInfo("")).toMatchObject({ id: "", label: "", provider: "other", current: [], members: [], retiredClass: true });
    expect(() => modelClassInfo(undefined as unknown as string)).not.toThrow();
    expect(() => modelClassInfo(42 as unknown as string)).not.toThrow();
    // The retired codename ids are not classes any more.
    for (const retiredId of ["google-hydrogen", "google-neon", "google-argon"]) {
      expect(listModelClasses().some((c) => c.id === retiredId), retiredId).toBe(false);
    }
  });

  it("hands out copies, so a caller cannot edit the registry", () => {
    const first = modelClassInfo("google-pro");
    first.current.push("tampered");
    first.members.length = 0;
    expect(modelClassInfo("google-pro").current).toEqual(["gemini-4-carbon", "gemini-4-neon"]);
    const listed = listModelClasses().find((c) => c.id === "google-pro")!;
    listed.members.push("tampered");
    expect(listModelClasses().find((c) => c.id === "google-pro")!.members).not.toContain("tampered");
  });
});
