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

// Kody review (ST-4589): stored policies are not migrated, so a model set can still hold an id
// that is no longer offered (a retired row such as muse-spark-1.3).  Every stored tick must be
// visible and clearable; rotation keeps ignoring an UNMARKED retired tick.
//
// CHANGED (ST-4692): a never-catalog custom id is no longer "not served".  It is a real member of
// the set, served when its provider key resolves, so it has its own Custom Model IDs group and
// label instead of sitting under No Longer Offered.
//
// CHANGED (ST-4692 review, lead decision D3): an id typed under Add Custom Model ID is stored with
// the hand-typed marker ("custom:<id>") and runs exactly as typed, including an older catalog
// model that is no longer offered (a retired row with no owner migration).  An id the catalog now
// serves as a current model ticks that model and says so.  Lead decision D15 replaced Clear with
// the confirmed "Draw From Every Offered Model" action, so the stale-tick note no longer says
// "press Clear".
describe("Model Set checklist: retired ticks and custom model ids", () => {
  const stored = ["gpt-6.1-sol", "muse-spark-1.3", "my-custom/model"];

  it("renders a retired tick under No Longer Offered and a custom id under Custom Model IDs", () => {
    const html = renderToStaticMarkup(
      <RotationModelChecklist id="green-rot" seatLabel="Green Team" value={stored} onChange={() => {}} status="idle" />
    );
    expect(html).toContain("No Longer Offered");
    expect(html).toContain("muse-spark-1.3 (retired — not served)");
    expect(html).toContain("Custom Model IDs");
    expect(html).toContain("my-custom/model (custom ID — served when its key resolves)");
    expect(html).not.toContain("not in the catalog");
    // Both are rendered as checked checkboxes the owner can untick.
    expect(html).toMatch(/<input id="green-rot-stale-muse-spark-1\.3" type="checkbox"[^>]*checked/);
    expect(html).toMatch(/<input id="green-rot-custom-my-custom\/model" type="checkbox"[^>]*checked/);
    expect(html).toContain("Ticks under No Longer Offered are never served; untick them.");
    expect(html).not.toContain("press Clear");
    // The set says where failover goes: inside the set, not the whole pool.
    expect(html).toContain("another model of this set is tried");
    expect(html).not.toContain("falls back to the whole pool");
    expect(html).toContain("Add Custom Model ID");
    expect(html).toContain("Models in This Set");
  });

  it("lists a hand-typed entry under Custom Model IDs with what it runs as, never as a stale tick", () => {
    const set = ["gpt-6.1-sol", "custom:gpt-5.6-sol", "custom:my-lab/x", "muse-spark-1.3"];
    expect(staleRotationTicks(set)).toEqual(["muse-spark-1.3"]);
    expect(customRotationModelIds(set)).toEqual(["custom:gpt-5.6-sol", "custom:my-lab/x"]);
    expect(customRotationModelLabel("custom:gpt-5.6-sol")).toBe("gpt-5.6-sol (older model added by hand — runs as typed, at its own catalog price)");
    expect(customRotationModelLabel("custom:my-lab/x")).toBe("my-lab/x (added by hand — served when its key resolves)");
    // A marked alias of an offered row (only reachable through the API) says what it runs as.
    expect(customRotationModelLabel("custom:gemini-3.1-pro-preview")).toBe("gemini-3.1-pro-preview (added by hand — runs as gemini-4-neon)");
    const html = renderToStaticMarkup(
      <RotationModelChecklist id="g" seatLabel="Green Team" value={set} onChange={() => {}} status="idle" />
    );
    // The DOM id carries the model id, not the stored marker.
    expect(html).toMatch(/<input id="g-typed-gpt-5\.6-sol" type="checkbox"[^>]*checked/);
    expect(html).not.toContain('id="g-custom-custom:');
    expect(html).toContain("plus 2 added by hand");
  });

  it("omits the No Longer Offered group when every tick is an offered row", () => {
    const html = renderToStaticMarkup(
      <RotationModelChecklist id="red-rot" seatLabel="Red Team" value={["gpt-6.1-sol"]} onChange={() => {}} status="idle" />
    );
    expect(html).not.toContain("No Longer Offered");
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

  it("shows the draw-mode control with one helper sentence only when the seat passes it", () => {
    const without = renderToStaticMarkup(
      <RotationModelChecklist id="g" seatLabel="Green Team" value={[]} onChange={() => {}} status="idle" />
    );
    // ST-4692 merge (R7): the methods are named "Equal odds" and "Favor less-used models", the
    // names main's live pool settings use (were "Random" and "Favor Thin History").
    expect(without).not.toContain("Favor less-used models");
    const thin = renderToStaticMarkup(
      <RotationModelChecklist id="g" seatLabel="Green Team" value={[]} onChange={() => {}} status="idle" onModeChange={() => {}} />
    );
    expect(thin).toContain("Equal odds");
    expect(thin).toContain("Favor less-used models");
    // Unset on the server means Favor less-used models, so that is the pressed option and the helper.
    expect(thin).toContain(MODEL_SET_MODE_HELP["thin-history"]);
    expect(thin).not.toContain(MODEL_SET_MODE_HELP.random);
    // Lead decision D5: a member that keeps failing is not favored; said under Favor less-used models.
    expect(thin).toContain(MODEL_SET_FAILING_MEMBER_NOTE);
    const random = renderToStaticMarkup(
      <RotationModelChecklist id="g" seatLabel="Green Team" value={[]} onChange={() => {}} status="idle" mode="random" onModeChange={() => {}} />
    );
    expect(random).toContain(MODEL_SET_MODE_HELP.random);
    expect(random).not.toContain(MODEL_SET_MODE_HELP["thin-history"]);
    expect(random).not.toContain(MODEL_SET_FAILING_MEMBER_NOTE);
  });

  it("offers Draw From Every Offered Model instead of Clear, and shows the exact confirmation text", () => {
    const every = { active: false, confirming: false, onRequest: () => {}, onConfirm: () => {}, onCancel: () => {} };
    const idle = renderToStaticMarkup(
      <RotationModelChecklist id="g" seatLabel="Green Team" value={["gpt-6.1-sol"]} onChange={() => {}} status="idle" everyModel={every} />
    );
    expect(idle).toContain("Draw From Every Offered Model");
    expect(idle).not.toContain(">Clear<");
    expect(idle).not.toContain("Draw from every offered model?");
    const confirming = renderToStaticMarkup(
      <RotationModelChecklist
        id="g"
        seatLabel="Green Team"
        value={["gpt-6.1-sol"]}
        onChange={() => {}}
        status="idle"
        everyModel={{ ...every, confirming: true }}
      />
    );
    expect(confirming).toContain("Yes, Draw From Every Offered Model");
    expect(EVERY_OFFERED_MODEL_CONFIRM).toContain("every model offered here");
    expect(EVERY_OFFERED_MODEL_CONFIRM).toContain("instead of a set you choose");
    // The page passes the sentence for an empty set; the rules are shown only for a real set.
    const empty = renderToStaticMarkup(
      <RotationModelChecklist id="g" seatLabel="Green Team" value={[]} onChange={() => {}} status="idle" emptyNote="Nothing is ticked yet." />
    );
    expect(empty).toContain("Nothing is ticked yet.");
    expect(empty).not.toContain("another model of this set is tried");
  });

  it("states lead decisions D1 and D2 for each seat, with their exceptions", () => {
    const green = modelSetRulesCopy("green").join(" ");
    const red = modelSetRulesCopy("red").join(" ");
    for (const copy of [green, red]) {
      expect(copy).toContain("no model outside the set is used");
      expect(copy).toContain("Code CLI has no failover");
      expect(copy).toContain("usage-budget enforcement");
      expect(copy).not.toContain("unless none of the set is available");
    }
    expect(green).toContain("the Green run stops with a message that names the set");
    expect(green).toContain("avoids the Red Team's only model");
    expect(red).toContain("the opening waits for your approval");
    expect(red).toContain("never reviews a trade with the model that proposed it");
    expect(CUSTOM_MODEL_ID_HELP).toContain("runs exactly as typed");
    // The sentence gap between sentences is a no-break space plus a space.
    expect(modelSetRulesCopy("red")[0]).toContain(".  If none");
  });
});

describe("addCustomRotationModel (Add Custom Model ID)", () => {
  it("stores a custom id with the hand-typed marker after the catalog models and refuses a duplicate", () => {
    // CHANGED (lead decision D3): stored as "custom:<id>", exactly as typed.
    const added = addCustomRotationModel(["gpt-6.1-sol"], "  my-lab/experimental-1  ");
    expect(added).toEqual({ next: ["gpt-6.1-sol", "custom:my-lab/experimental-1"] });
    const again = addCustomRotationModel(added.next, "MY-LAB/experimental-1");
    expect(again.next).toEqual(added.next);
    expect(again.error).toBe("That model ID is already in the set.");
    // An unmarked custom id stored before the marker existed is the same member.
    expect(addCustomRotationModel(["my-lab/experimental-1"], "my-lab/experimental-1").error).toBe("That model ID is already in the set.");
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
    // The unserved stale tick of the same row is replaced by the served, hand-typed member.
    const converted = addCustomRotationModel(["gpt-6.1-sol", "gpt-5.6-sol"], "gpt-5.6-sol");
    expect(converted.next).toEqual(["gpt-6.1-sol", "custom:gpt-5.6-sol"]);
    expect(servableSetMemberIds(converted.next)).toEqual(["gpt-6.1-sol", "gpt-5.6-sol"]);
    // Typing it again is a duplicate.
    expect(addCustomRotationModel(converted.next, "openai/gpt-5.6-sol").error).toBe("That model ID is already in the set.");
  });

  it("refuses a blank id, an over-long id, the rotation sentinel and an id with characters the server refuses", () => {
    expect(addCustomRotationModel([], "   ").error).toBe("Type a model ID first.");
    expect(addCustomRotationModel([], "custom:").error).toBe("Type a model ID first.");
    expect(addCustomRotationModel([], "x".repeat(65)).error).toBe("A model ID is at most 64 characters.");
    // Lead decision D3: the 64-character bound is on the model id, not on the stored marker.
    expect(addCustomRotationModel([], "x".repeat(64))).toEqual({ next: [`custom:${"x".repeat(64)}`] });
    expect(addCustomRotationModel([], "__rotate__").error).toBe("That is not a model ID.");
    expect(addCustomRotationModel([], "my model").error).toBe("A model ID may use only letters, digits and . _ : / ~ - characters.");
    expect(addCustomRotationModel(["a"], "x".repeat(65)).next).toEqual(["a"]);
  });

  it("holds a set to 40 models", () => {
    const full = Array.from({ length: 40 }, (_, i) => `custom-${i}`);
    const out = addCustomRotationModel(full, "one-more");
    expect(out.next).toEqual(full);
    expect(out.error).toBe("A set holds at most 40 models.");
  });
});
