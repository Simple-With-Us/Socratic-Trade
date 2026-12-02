import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  addCustomRotationModel,
  customRotationModelIds,
  customRotationModelLabel,
  CUSTOM_MODEL_ID_HELP,
  EVERY_OFFERED_MODEL_CONFIRM,
  MODEL_SET_FAILING_MEMBER_NOTE,
  MODEL_SET_MODE_HELP,
  modelSetRulesCopy,
  RotationModelChecklist,
  staleRotationTickLabel,
  staleRotationTicks,
  toggleRotationModel
} from "../app/console/strategy/rotation-models";
import { normalizeRotationModelSelection, servableSetMemberIds } from "../src/lib/model-rotation-selection";
import { MODEL_SET_ORDER_SENTENCE } from "../src/lib/model-set-labels";

// Kody review (ST-4589): stored policies are not migrated, so a team's list can still hold an id
// that is no longer offered (a retired row such as muse-spark-1.3).  Every stored tick must be
// visible and clearable; a run keeps ignoring an UNMARKED retired tick.
//
// CHANGED (ST-4692): a never-catalog custom id is no longer "not served".  It is a real member of
// the list, served when its provider key resolves, so it has its own Custom Model IDs group and
// label instead of sitting under No Longer Offered.
//
// CHANGED (ST-4692 review, lead decision D3): an id typed under Add Custom Model ID is stored with
// the hand-typed marker ("custom:<id>") and runs exactly as typed, including an older catalog
// model that is no longer offered (a retired row with no owner migration).  An id the catalog now
// serves as a current model ticks that model and says so.  Lead decision D15 replaced Clear with
// the confirmed every-offered-model action, so the stale-tick note no longer says "press Clear".
//
// CHANGED (owner rulings 3, 4 and 7, Dec 2, 2026): the checklist is the "Green Model(s)" /
// "Red Model(s)" field.  Its heading is the team's label (was "Models in This Set"), the
// every-offered button reads "Every Offered Model" (was "Draw From Every Offered Model"), the
// rules give the ruling-7 order (other chosen models, then the fallback models, nothing else; was
// "no model outside the set is used" and "the Green run stops"), and no visible text says set,
// seat, mode or rotation.
const FORBIDDEN = /\b(seat|seats|mode|modes|thin history|thin-history|sentinel|rotation|rotating|model set)\b/i;

/** Static markup with the apostrophe entity decoded, so copy constants compare as written. */
function render(element: Parameters<typeof renderToStaticMarkup>[0]): string {
  return renderToStaticMarkup(element).split("&#x27;").join("'");
}

/** Visible text, aria-labels and titles of rendered markup (ids and class names are code). */
function visibleText(html: string): string {
  const attrs = [...html.matchAll(/(?:aria-label|title|placeholder)="([^"]*)"/g)].map((match) => match[1]);
  const text = html.replace(/<[^>]*>/g, " ");
  return [...attrs, text].join(" ");
}

describe("Team models checklist: retired ticks and custom model ids", () => {
  const stored = ["gpt-6.1-sol", "muse-spark-1.3", "my-custom/model"];

  it("renders a retired tick under No Longer Offered and a custom id under Custom Model IDs", () => {
    const html = render(
      <RotationModelChecklist id="green-rot" teamLabel="Green Model(s)" value={stored} onChange={() => {}} status="idle" />
    );
    expect(html).toContain("No Longer Offered");
    expect(html).toContain("muse-spark-1.3 (retired — not served)");
    expect(html).toContain("Custom Model IDs");
    expect(html).toContain("my-custom/model (custom ID — served when its key resolves)");
    expect(html).not.toContain("not in the catalog");
    // Both are rendered as checked checkboxes the owner can untick.
    expect(html).toMatch(/<input id="green-rot-stale-muse-spark-1\.3" type="checkbox"[^>]*checked/);
    expect(html).toMatch(/<input id="green-rot-custom-my-custom\/model" type="checkbox"[^>]*checked/);
    expect(html).toContain("Ticks under No Longer Offered are never used; untick them.");
    expect(html).not.toContain("press Clear");
    // Two or more chosen: the order sentence says where failover goes (owner ruling 7).
    expect(html).toContain(MODEL_SET_ORDER_SENTENCE);
    expect(html).not.toContain("falls back to the whole pool");
    expect(html).toContain("Add Custom Model ID");
    expect(html).toContain("Green Model(s)");
    expect(visibleText(html)).not.toMatch(FORBIDDEN);
  });

  it("lists a hand-typed entry under Custom Model IDs with what it runs as, never as a stale tick, and never shows the custom: marker", () => {
    const set = ["gpt-6.1-sol", "custom:gpt-5.6-sol", "custom:my-lab/x", "muse-spark-1.3"];
    expect(staleRotationTicks(set)).toEqual(["muse-spark-1.3"]);
    expect(customRotationModelIds(set)).toEqual(["custom:gpt-5.6-sol", "custom:my-lab/x"]);
    expect(customRotationModelLabel("custom:gpt-5.6-sol")).toBe("gpt-5.6-sol (older model added by hand — runs as typed, at its own catalog price)");
    expect(customRotationModelLabel("custom:my-lab/x")).toBe("my-lab/x (added by hand — served when its key resolves)");
    // A marked alias of an offered row (only reachable through the API) says what it runs as.
    expect(customRotationModelLabel("custom:gemini-3.1-pro-preview")).toBe("gemini-3.1-pro-preview (added by hand — runs as gemini-4-neon)");
    const html = render(
      <RotationModelChecklist id="g" teamLabel="Green Model(s)" value={set} onChange={() => {}} status="idle" />
    );
    // The DOM id carries the model id, not the stored marker.
    expect(html).toMatch(/<input id="g-typed-gpt-5\.6-sol" type="checkbox"[^>]*checked/);
    expect(html).not.toContain('id="g-custom-custom:');
    expect(html).toContain("2 added by hand");
    expect(visibleText(html)).not.toContain("custom:");
  });

  it("omits the No Longer Offered group when every tick is an offered row", () => {
    const html = render(
      <RotationModelChecklist id="red-rot" teamLabel="Red Model(s)" value={["gpt-6.1-sol"]} onChange={() => {}} status="idle" />
    );
    expect(html).not.toContain("No Longer Offered");
  });

  it("labels an entry stored before the newer rules as never used, never as a served custom id", () => {
    // The run ignores it (setEntryServing), and the next save leaves it out and reports it.
    expect(customRotationModelLabel("foo bar")).toBe("foo bar (not a model ID — never used; the next save leaves it out)");
    // CHANGED (ST-4692 repair web-11; owner ruling 3): the old draw marker is never shown raw.
    expect(customRotationModelLabel("__rotate__")).toBe("An old setting (not a model ID — never used; the next save leaves it out)");
  });

  it("pins the per-run limit the checklist states to the runner's, and names entries that are not model ids outside the disclosure (F1/S2, web-5)", async () => {
    const { ROTATION_IMPLICIT_GREEN_FAILOVERS } = await import("../src/lib/model-rotation");
    const { IN_SET_FAILOVER_LIMIT, FAILOVER_LIMIT_SENTENCE, notModelIdsSentence } = await import("../app/console/strategy/rotation-models");
    expect(IN_SET_FAILOVER_LIMIT).toBe(ROTATION_IMPLICIT_GREEN_FAILOVERS);
    expect(FAILOVER_LIMIT_SENTENCE).toContain("at most 12 other chosen models");
    expect(notModelIdsSentence(["foo bar"])).toBe("Never used, because it is not a model ID: foo bar.  The next save leaves it out.");
    expect(notModelIdsSentence(["__rotate__", "a b"])).toBe("Never used, because they are not a model ID: an old setting, a b.  The next save leaves them out.");
  });

  it("lists, labels and removes a retired tick and a custom id", () => {
    expect(staleRotationTicks(stored)).toEqual(["muse-spark-1.3"]);
    expect(customRotationModelIds(stored)).toEqual(["my-custom/model"]);
    expect(staleRotationTickLabel("muse-spark-1.3")).toBe("muse-spark-1.3 (retired — not served)");
    expect(customRotationModelLabel("my-custom/model")).toBe("my-custom/model (custom ID — served when its key resolves)");
    expect(toggleRotationModel(stored, "muse-spark-1.3", false)).toEqual(["gpt-6.1-sol", "my-custom/model"]);
    expect(toggleRotationModel(stored, "my-custom/model", false)).toEqual(["gpt-6.1-sol", "muse-spark-1.3"]);
    // A hand-typed entry is removed by its stored form.
    expect(toggleRotationModel(["gpt-6.1-sol", "custom:x-1"], "custom:x-1", false)).toEqual(["gpt-6.1-sol"]);
  });

  it("shows the pick-method control with one helper sentence only when the page passes it", () => {
    const without = render(
      <RotationModelChecklist id="g" teamLabel="Green Model(s)" value={[]} onChange={() => {}} status="idle" />
    );
    // ST-4692 merge (R7): the methods are named "Equal odds" and "Favor less-used models", the
    // names main's live pool settings use (were "Random" and "Favor Thin History").
    expect(without).not.toContain("Favor less-used models");
    const thin = render(
      <RotationModelChecklist id="g" teamLabel="Green Model(s)" value={[]} onChange={() => {}} status="idle" onMethodChange={() => {}} />
    );
    expect(thin).toContain("Equal odds");
    expect(thin).toContain("Favor less-used models");
    // Owner ruling 5: nothing saved means Favor less-used models, shown pressed, never blank.
    expect(thin).toMatch(/aria-pressed="true"[^>]*>Favor less-used models</);
    expect(thin).toContain(MODEL_SET_MODE_HELP["thin-history"]);
    expect(thin).not.toContain(MODEL_SET_MODE_HELP.random);
    // Lead decision D5: a member that keeps failing is not favored; said under Favor less-used models.
    expect(thin).toContain(MODEL_SET_FAILING_MEMBER_NOTE);
    const random = render(
      <RotationModelChecklist id="g" teamLabel="Green Model(s)" value={[]} onChange={() => {}} status="idle" method="random" onMethodChange={() => {}} />
    );
    expect(random).toMatch(/aria-pressed="true"[^>]*>Equal odds</);
    expect(random).toContain(MODEL_SET_MODE_HELP.random);
    expect(random).not.toContain(MODEL_SET_MODE_HELP["thin-history"]);
    expect(random).not.toContain(MODEL_SET_FAILING_MEMBER_NOTE);
    expect(visibleText(thin)).not.toMatch(FORBIDDEN);
  });

  it("offers Every Offered Model instead of Clear, and shows the exact confirmation text", () => {
    const every = { active: false, confirming: false, onRequest: () => {}, onConfirm: () => {}, onCancel: () => {} };
    const idle = render(
      <RotationModelChecklist id="g" teamLabel="Green Model(s)" value={["gpt-6.1-sol"]} onChange={() => {}} status="idle" everyModel={every} />
    );
    expect(idle).toContain("Every Offered Model");
    expect(idle).not.toContain(">Clear<");
    expect(idle).not.toContain("Draw from every offered model?");
    const confirming = render(
      <RotationModelChecklist
        id="g"
        teamLabel="Green Model(s)"
        value={["gpt-6.1-sol"]}
        onChange={() => {}}
        status="idle"
        everyModel={{ ...every, confirming: true }}
      />
    );
    expect(confirming).toContain("Yes, Use Every Offered Model");
    expect(EVERY_OFFERED_MODEL_CONFIRM).toContain("every model offered here");
    expect(EVERY_OFFERED_MODEL_CONFIRM).toContain("instead of models you choose");
    // The page passes the sentence for an empty list; the rules are shown only for two or more.
    const empty = render(
      <RotationModelChecklist id="g" teamLabel="Green Model(s)" value={[]} onChange={() => {}} status="idle" emptyNote="Nothing is ticked yet." />
    );
    expect(empty).toContain("Nothing is ticked yet.");
    expect(empty).not.toContain(MODEL_SET_ORDER_SENTENCE);
    const one = render(
      <RotationModelChecklist id="g" teamLabel="Green Model(s)" value={["gpt-6.1-sol"]} onChange={() => {}} status="idle" />
    );
    expect(one).not.toContain(MODEL_SET_ORDER_SENTENCE);
    expect(visibleText(confirming)).not.toMatch(FORBIDDEN);
  });

  it("states lead decision D1 and owner ruling 7 for each team, with their exceptions", () => {
    const green = modelSetRulesCopy("green").join(" ");
    const red = modelSetRulesCopy("red").join(" ");
    for (const copy of [green, red]) {
      // CHANGED (owner ruling 7): was "no model outside the set is used"; the named fallback models
      // now follow the chosen models, and nothing else is used.
      expect(copy).toContain(MODEL_SET_ORDER_SENTENCE);
      expect(copy).toContain("Code CLI has no failover");
      expect(copy).toContain("usage-budget enforcement");
      expect(copy).not.toContain("unless none of the set is available");
      expect(copy).not.toMatch(FORBIDDEN);
    }
    // CHANGED (owner ruling 7: "If no chosen model can run at all ... the chain starts at the named
    // fallbacks"): was "the Green run stops with a message that names the set".
    expect(green).toContain("If none of the chosen models can run, a run starts at the fallback models");
    expect(green).toContain("avoids the Red Team's only model");
    expect(red).toContain("the opening waits for your approval");
    expect(red).toContain("never reviews a trade with the model line that proposed it");
    expect(red).toContain("the trade's card says so");
    expect(CUSTOM_MODEL_ID_HELP).toContain("runs exactly as typed");
    // The sentence gap between sentences is a no-break space plus a space.
    expect(modelSetRulesCopy("red")[0]).toContain(".  If none");
  });

  it("marks a chosen model whose provider has no key, next to its tick, and only chosen ones", () => {
    const html = render(
      <RotationModelChecklist
        id="g"
        teamLabel="Green Model(s)"
        value={["gpt-6.1-sol", "custom:my-lab/x"]}
        onChange={() => {}}
        status="idle"
        noKey={(model) => model === "gpt-6.1-sol" || model === "my-lab/x" || model === "gemini-4-neon"}
      />
    );
    // Two chosen models without a key: two marks (gemini-4-neon has none but is not chosen).
    expect(html.match(/\(No key\)/g)).toHaveLength(2);
  });

  it("uses the page's row label (cost per run and results) when given", () => {
    const html = render(
      <RotationModelChecklist
        id="g"
        teamLabel="Red Model(s)"
        seat="red"
        value={["gpt-6.1-sol"]}
        onChange={() => {}}
        status="idle"
        optionLabel={(label, model) => `${model} — $0.01/run`}
      />
    );
    expect(html).toContain("gpt-6.1-sol — $0.01/run");
  });

  it("while adding a model, shows Cancel and opens the list", () => {
    const html = render(
      <RotationModelChecklist id="g" teamLabel="Green Model(s)" value={["gpt-6.1-sol"]} onChange={() => {}} status="idle" adding={{ onCancel: () => {} }} />
    );
    expect(html).toContain(">Cancel<");
    expect(html).toMatch(/<details open="">/);
    const closed = render(
      <RotationModelChecklist id="g" teamLabel="Green Model(s)" value={["gpt-6.1-sol", "gemini-4-neon"]} onChange={() => {}} status="idle" />
    );
    expect(closed).not.toContain(">Cancel<");
    expect(closed).toMatch(/<details>/);
  });
});

describe("addCustomRotationModel (Add Custom Model ID)", () => {
  it("stores a custom id with the hand-typed marker after the catalog models and refuses a duplicate", () => {
    // CHANGED (lead decision D3): stored as "custom:<id>", exactly as typed.
    const added = addCustomRotationModel(["gpt-6.1-sol"], "  my-lab/experimental-1  ");
    expect(added).toEqual({ next: ["gpt-6.1-sol", "custom:my-lab/experimental-1"] });
    const again = addCustomRotationModel(added.next, "MY-LAB/experimental-1");
    expect(again.next).toEqual(added.next);
    // CHANGED (owner ruling 3): was "That model ID is already in the set."
    expect(again.error).toBe("That model ID is already chosen.");
    // An unmarked custom id stored before the marker existed is the same member.
    expect(addCustomRotationModel(["my-lab/experimental-1"], "my-lab/experimental-1").error).toBe("That model ID is already chosen.");
    // The stored form passes the server's normaliser unchanged.
    expect(normalizeRotationModelSelection("llmRotationModels", added.next)).toEqual({ ok: true, value: added.next });
  });

  it("ticks the catalog model silently when the typed id is that offered model's own id", () => {
    // A wire spelling must never become a second, custom copy of an offered model.
    expect(addCustomRotationModel([], "openai/gpt-6.1-sol")).toEqual({ next: ["gpt-6.1-sol"] });
    expect(addCustomRotationModel([], "gemini-4-neon")).toEqual({ next: ["gemini-4-neon"] });
  });

  it("ticks the current model and says so when the typed id is an older id the catalog now runs as it", () => {
    const alias = addCustomRotationModel([], "gemini-3.1-pro-preview");
    expect(alias.next).toEqual(["gemini-4-neon"]);
    expect(alias.notice).toBe("gemini-3.1-pro-preview now runs as gemini-4-neon, so gemini-4-neon is ticked.");
    // A retired row the owner migrated forward follows the migration (Argon -> Neon).
    const migrated = addCustomRotationModel([], "gemini-4-argon");
    expect(migrated.next).toEqual(["gemini-4-neon"]);
    expect(migrated.notice).toBe("gemini-4-argon was replaced by gemini-4-neon, so gemini-4-neon is ticked.");
    expect(migrated.error).toBeUndefined();
  });

  it("adds an older model with no migration by hand, served as typed, and turns its old tick into that member", () => {
    // CHANGED (lead decision D3): this used to answer "muse-spark-1.3 is no longer offered."
    const out = addCustomRotationModel([], "muse-spark-1.3");
    expect(out).toEqual({ next: ["custom:muse-spark-1.3"] });
    expect(servableSetMemberIds(out.next)).toEqual(["muse-spark-1.3"]);
    // The unused stale tick of the same row is replaced by the used, hand-typed member.
    const converted = addCustomRotationModel(["gpt-6.1-sol", "gpt-5.6-sol"], "gpt-5.6-sol");
    expect(converted.next).toEqual(["gpt-6.1-sol", "custom:gpt-5.6-sol"]);
    expect(servableSetMemberIds(converted.next)).toEqual(["gpt-6.1-sol", "gpt-5.6-sol"]);
    // Typing it again is a duplicate.
    expect(addCustomRotationModel(converted.next, "openai/gpt-5.6-sol").error).toBe("That model ID is already chosen.");
  });

  it("refuses a blank id, an over-long id, the draw marker and an id with characters the server refuses", () => {
    expect(addCustomRotationModel([], "   ").error).toBe("Type a model ID first.");
    expect(addCustomRotationModel([], "custom:").error).toBe("Type a model ID first.");
    expect(addCustomRotationModel([], "x".repeat(65)).error).toBe("A model ID is at most 64 characters.");
    // Lead decision D3: the 64-character bound is on the model id, not on the stored marker.
    expect(addCustomRotationModel([], "x".repeat(64))).toEqual({ next: [`custom:${"x".repeat(64)}`] });
    expect(addCustomRotationModel([], "__rotate__").error).toBe("That is not a model ID.");
    expect(addCustomRotationModel([], "my model").error).toBe("A model ID may use only letters, digits and . _ : / ~ - characters.");
    expect(addCustomRotationModel(["a"], "x".repeat(65)).next).toEqual(["a"]);
  });

  it("holds a team to 40 models", () => {
    const full = Array.from({ length: 40 }, (_, i) => `custom-${i}`);
    const out = addCustomRotationModel(full, "one-more");
    expect(out.next).toEqual(full);
    // CHANGED (owner ruling 3): was "A set holds at most 40 models."
    expect(out.error).toBe("At most 40 models can be chosen.");
  });
});
