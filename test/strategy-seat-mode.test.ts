import { describe, expect, it } from "vitest";
import {
  FALLBACK_LIST_HELP,
  INITIAL_SEAT_MODE_STATE,
  RED_FALLBACK_LINE_NOTE,
  RED_NOT_SET_CHOICE,
  chosenModelsCanRunNote,
  fallbacksAlreadyChosen,
  methodSaveErrorTitle,
  modelSaveErrorTitle,
  needsAModelError,
  reasoningEffortLabel,
  redFallbacksOnGreenLines,
  redSetSharesGreenLine,
  rotationEffortNoteCopy,
  savedListWithModel,
  seatModeReducer,
  seatModeView,
  setCustomModelIds,
  setEntryForSingleModel,
  teamFieldHelp,
  type SeatModeAction,
  type SeatModePatch,
  type SeatModeResult,
  type SeatModeState,
  type SeatSaved,
  type StrategySeat
} from "../app/console/strategy/seat-mode";
import { normalizeRotationModelSelection } from "../src/lib/model-rotation-selection";
import { MODEL_SET_ORDER_SENTENCE, effectiveModelSetMethod, modelSetMethodLabel } from "../src/lib/model-set-labels";

// ST-4692, owner ruling 4 (Dec 2, 2026): "how about "Green Model(s)" or "Red Model(s)" instead of
// model set?"  Each team has ONE field that holds one or more models, built on this reducer and the
// existing storage.  Every transition is one pure call that returns the next view state and the
// exact PUT /api/policy patch; these tests pin each transition and its payload.
//
// CHANGED (ruling 4 replaced the Single Model | Model Set switch): the "switch-mode",
// "use-stored-set" and "Model Set -> Single Model" tests that pinned the old two-mode control are
// gone with the control.  The count of chosen models now decides the stored form: one model saves
// a single model (the list cleared), two or more save a draw (the marker plus the list), and going
// back to one saves a single model again.  "Add Another Model" (was: pressing Model Set on a team
// with a model, which saved a one-model set at once) now saves nothing until a second model is
// ticked, because a one-model list is no longer a stored form.

const SENTINEL = "__rotate__";
/** The repo's sentence gap: U+00A0 plus a space. */
const GAP = "  ";
/** Words owner ruling 3 keeps off the screen ("idk what the favor thin history or saved seat part
 *  means").  Word-bounded: "model" contains "mode" but is fine. */
const FORBIDDEN = /\b(seat|seats|mode|modes|thin history|thin-history|sentinel|rotation|rotating|model set)\b/i;

function step(seat: StrategySeat, saved: SeatSaved, state: SeatModeState, action: SeatModeAction): SeatModeResult {
  return seatModeReducer(seat, saved, state, action);
}

/** Apply a transition's patch to the saved team, the way the server would after the PUT. */
function applyPatch(seat: StrategySeat, saved: SeatSaved, patch: SeatModePatch | undefined): SeatSaved {
  if (!patch) return saved;
  const modelKey = seat === "green" ? "llmModel" : "redTeamLlmModel";
  const setKey = seat === "green" ? "llmRotationModels" : "redTeamRotationModels";
  const model = modelKey in patch ? (patch[modelKey] ?? "") : saved.model;
  const set = setKey in patch ? (patch[setKey] ?? []) : saved.set;
  return { model, set };
}

/** Every stored list a transition writes must pass the server's normaliser unchanged. */
function expectServerAccepts(patch: SeatModePatch | undefined): void {
  for (const field of ["llmRotationModels", "redTeamRotationModels"] as const) {
    const list = patch?.[field];
    if (list) expect(normalizeRotationModelSelection(field, list)).toEqual({ ok: true, value: list });
  }
}

describe("One model: saved as a single model", () => {
  it("a team with one model shows the one-model select and holds that model as its only entry", () => {
    const view = seatModeView({ model: "gpt-6.1-sol", set: [] }, INITIAL_SEAT_MODE_STATE);
    expect(view).toMatchObject({ mode: "single", onSet: false, draws: false, selectValue: "gpt-6.1-sol" });
    expect(view.chosen).toEqual(["gpt-6.1-sol"]);
    expect(view.unusedSavedSet).toEqual([]);
  });

  it("Add Another Model shows the checklist with the one model ticked, and saves nothing", () => {
    const saved = { model: "gpt-6.1-sol", set: [] };
    const out = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "add-another" });
    expect(out.patch).toBeUndefined();
    const view = seatModeView(saved, out.state);
    expect(view).toMatchObject({ mode: "set", setNotSavedYet: true, onSet: false, draws: false });
    expect(view.chosen).toEqual(["gpt-6.1-sol"]);
    // Cancel goes back to the one-model select, still nothing saved.
    const cancelled = step("green", saved, out.state, { type: "cancel-add" });
    expect(cancelled.patch).toBeUndefined();
    expect(seatModeView(saved, cancelled.state).mode).toBe("single");
  });

  it("ticking the same one model again while adding saves nothing and closes the checklist", () => {
    const saved = { model: "openai/gpt-6.1-sol", set: [] };
    const adding = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "add-another" }).state;
    const out = step("green", saved, adding, { type: "change-set", next: ["gpt-6.1-sol"] });
    expect(out.patch).toBeUndefined();
    expect(seatModeView(saved, out.state).mode).toBe("single");
  });

  it("an unset Red team: ticking one model saves it as a single model, never the draw marker", () => {
    const saved = { model: "", set: [] };
    const adding = step("red", saved, INITIAL_SEAT_MODE_STATE, { type: "add-another" }).state;
    expect(seatModeView(saved, adding).chosen).toEqual([]);
    const out = step("red", saved, adding, { type: "change-set", next: ["gemini-4-neon"] });
    expect(out.patch).toEqual({ redTeamLlmModel: "gemini-4-neon" });
    // CHANGED (ST-4692 repair web-2): "Choose Several Models" keeps the checklist open after the
    // first tick is saved, so a second model can be ticked in the same pass (it used to close, and
    // the help promised "Nothing is saved until then").  Cancel closes it on the one model.
    const afterFirst = applyPatch("red", saved, out.patch);
    expect(seatModeView(afterFirst, out.state)).toMatchObject({ mode: "set", committedModel: "gemini-4-neon", setNotSavedYet: true });
    const second = step("red", afterFirst, out.state, { type: "change-set", next: ["gemini-4-neon", "gpt-6-luna"] });
    expect(second.patch).toEqual({ redTeamLlmModel: SENTINEL, redTeamRotationModels: ["gemini-4-neon", "gpt-6-luna"] });
    const cancelled = step("red", afterFirst, out.state, { type: "cancel-add" });
    expect(seatModeView(afterFirst, cancelled.state)).toMatchObject({ mode: "single", committedModel: "gemini-4-neon" });
  });

  it("says what the first tick on a team with no model does (ST-4692 repair web-2)", () => {
    const saved = { model: "", set: [] };
    const adding = step("red", saved, INITIAL_SEAT_MODE_STATE, { type: "add-another" }).state;
    expect(teamFieldHelp("red", seatModeView(saved, adding))).toBe(
      `The first model you tick is saved as this team's model.${GAP}Tick a second to draw from two or more.`
    );
    const one = { model: "gpt-6.1-sol", set: [] };
    const addingToOne = step("green", one, INITIAL_SEAT_MODE_STATE, { type: "add-another" }).state;
    expect(teamFieldHelp("green", seatModeView(one, addingToOne))).toBe(`Tick a second model to draw from two or more.${GAP}Nothing is saved until then.`);
  });

  it("clears a saved list that holds only the team's own model (ST-4692 repair web-4)", () => {
    const saved = { model: "gpt-6.1-sol", set: ["gpt-6.1-sol"] };
    const view = seatModeView(saved, INITIAL_SEAT_MODE_STATE);
    expect(view.unusedSavedSet).toEqual(["gpt-6.1-sol"]);
    const out = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "clear-saved-list" });
    expect(out.patch).toEqual({ llmRotationModels: [] });
    expect(seatModeView(applyPatch("green", saved, out.patch), out.state).unusedSavedSet).toEqual([]);
    // Nothing to clear: no save.
    expect(step("green", { model: "gpt-6.1-sol", set: [] }, INITIAL_SEAT_MODE_STATE, { type: "clear-saved-list" }).patch).toBeUndefined();
  });

  it("does not count an entry that is not a model id toward drawing from two or more (ST-4692 repair web-5)", () => {
    const view = seatModeView({ model: SENTINEL, set: ["gpt-6.1-sol", "foo bar"] }, INITIAL_SEAT_MODE_STATE);
    expect(view.draws).toBe(false);
    expect(seatModeView({ model: SENTINEL, set: ["gpt-6.1-sol", "gemini-4-neon", "foo bar"] }, INITIAL_SEAT_MODE_STATE).draws).toBe(true);
  });

  it("unticking the only model while adding is refused with a way out (Cancel)", () => {
    const saved = { model: "gpt-6.1-sol", set: [] };
    const adding = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "add-another" }).state;
    const out = step("green", saved, adding, { type: "change-set", next: [] });
    expect(out.patch).toBeUndefined();
    expect(out.state).toBe(adding);
    expect(out.error).toBe(`Keep at least one model ticked.${GAP}Press Cancel to keep gpt-6.1-sol as the only model.`);
  });
});

describe("Two or more models: saved as a draw", () => {
  it("ticking a second model saves the draw marker and both models in ONE write", () => {
    const saved = { model: "gpt-6.1-sol", set: [] };
    const adding = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "add-another" }).state;
    const out = step("green", saved, adding, { type: "change-set", next: ["gpt-6.1-sol", "gemini-4-neon"] });
    expect(out.patch).toEqual({ llmModel: SENTINEL, llmRotationModels: ["gpt-6.1-sol", "gemini-4-neon"] });
    expectServerAccepts(out.patch);
    const view = seatModeView(applyPatch("green", saved, out.patch), out.state);
    expect(view).toMatchObject({ mode: "set", onSet: true, draws: true, setNotSavedYet: false, everyOfferedModel: false });
    expect(view.chosen).toEqual(["gpt-6.1-sol", "gemini-4-neon"]);
  });

  it("the Red team writes its own fields", () => {
    const saved = { model: "claude-sonnet-latest", set: [] };
    const adding = step("red", saved, INITIAL_SEAT_MODE_STATE, { type: "add-another" }).state;
    const out = step("red", saved, adding, { type: "change-set", next: ["claude-sonnet-latest", "gemini-4-neon"] });
    expect(out.patch).toEqual({ redTeamLlmModel: SENTINEL, redTeamRotationModels: ["claude-sonnet-latest", "gemini-4-neon"] });
  });

  it("a change between two draws saves only the list", () => {
    const saved = { model: SENTINEL, set: ["gemini-4-neon", "mistral-medium-latest", "gpt-6.1-sol"] };
    const out = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "change-set", next: ["gemini-4-neon", "gpt-6.1-sol"] });
    expect(out.patch).toEqual({ llmRotationModels: ["gemini-4-neon", "gpt-6.1-sol"] });
  });

  it("going back from two models to one saves a single model and clears the list", () => {
    let saved: SeatSaved = { model: "gpt-6.1-sol", set: [] };
    const adding = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "add-another" });
    const two = step("green", saved, adding.state, { type: "change-set", next: ["gpt-6.1-sol", "gemini-4-neon"] });
    saved = applyPatch("green", saved, two.patch);
    const back = step("green", saved, two.state, { type: "change-set", next: ["gemini-4-neon"] });
    expect(back.patch).toEqual({ llmModel: "gemini-4-neon", llmRotationModels: [] });
    const view = seatModeView(applyPatch("green", saved, back.patch), back.state);
    expect(view).toMatchObject({ mode: "single", onSet: false, draws: false, selectValue: "gemini-4-neon" });
    expect(view.unusedSavedSet).toEqual([]);
  });

  it("a hand-typed model is shown without the custom: prefix and saved with it", () => {
    // Shared web and iOS contract item 4: hand-typed ids are stored as custom:<id>.
    let saved: SeatSaved = { model: "my-lab/model-9", set: [] };
    expect(setEntryForSingleModel("my-lab/model-9")).toBe("custom:my-lab/model-9");
    const adding = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "add-another" });
    expect(seatModeView(saved, adding.state).chosen).toEqual(["custom:my-lab/model-9"]);
    const two = step("green", saved, adding.state, { type: "change-set", next: ["gpt-6.1-sol", "custom:my-lab/model-9"] });
    expect(two.patch).toEqual({ llmModel: SENTINEL, llmRotationModels: ["gpt-6.1-sol", "custom:my-lab/model-9"] });
    expectServerAccepts(two.patch);
    saved = applyPatch("green", saved, two.patch);
    // Back to one: the team's model field holds the plain id, never the marker.
    const one = step("green", saved, two.state, { type: "change-set", next: ["custom:my-lab/model-9"] });
    expect(one.patch).toEqual({ llmModel: "my-lab/model-9", llmRotationModels: [] });
    expect(seatModeView(applyPatch("green", saved, one.patch), one.state).selectValue).toBe("my-lab/model-9");
  });

  it("a custom or retired single model joins as a hand-typed entry, so it keeps running as typed", () => {
    // An unmarked retired entry would be ignored at run time and leave the team with nothing to run.
    expect(setEntryForSingleModel("gpt-5.6-sol")).toBe("custom:gpt-5.6-sol");
    // A retired row the owner migrated forward joins as the model it now runs as.
    expect(setEntryForSingleModel("gemini-4-argon")).toBe("gemini-4-neon");
    // A wire spelling of an offered model joins as its display slug.
    expect(setEntryForSingleModel("openai/gpt-6.1-sol")).toBe("gpt-6.1-sol");
    const saved = { model: "gpt-5.6-sol", set: [] };
    const adding = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "add-another" });
    expect(seatModeView(saved, adding.state).chosen).toEqual(["custom:gpt-5.6-sol"]);
    const out = step("green", saved, adding.state, { type: "change-set", next: ["gpt-6.1-sol", "custom:gpt-5.6-sol"] });
    expect(out.patch).toEqual({ llmModel: SENTINEL, llmRotationModels: ["gpt-6.1-sol", "custom:gpt-5.6-sol"] });
    expectServerAccepts(out.patch);
  });

  it("more than 40 models is refused and nothing is saved", () => {
    const saved = { model: SENTINEL, set: ["gpt-6.1-sol", "gemini-4-neon"] };
    const next = Array.from({ length: 41 }, (_, i) => `custom:lab/model-${i}`);
    const out = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "change-set", next });
    expect(out.patch).toBeUndefined();
    expect(out.error).toBe(`Green Model(s) can hold at most 40 models.${GAP}Nothing was saved.`);
  });

  it("an id a list cannot hold is refused with its name, and nothing is saved", () => {
    const long = `custom:lab/${"x".repeat(70)}`;
    const out = step("green", { model: SENTINEL, set: ["gpt-6.1-sol", "gemini-4-neon"] }, INITIAL_SEAT_MODE_STATE, {
      type: "change-set",
      next: ["gpt-6.1-sol", "gemini-4-neon", long]
    });
    expect(out.patch).toBeUndefined();
    // CHANGED (ST-4692 repair web-11; contract item 4): the entry is named without its stored
    // "custom:" marker.
    expect(out.error).toContain(`${long.slice("custom:".length)} cannot be one of the Green Model(s)`);
    expect(out.error).not.toContain("custom:");
    expect(out.error).toContain("at most 64 characters");
  });

  it("a stored entry refused only by the newer rules does not block an edit: the raw list goes to the server, which drops and reports it", () => {
    // Settings worker hand-off: the server answers droppedEntries for it (sets-runtime-11).
    const saved = { model: SENTINEL, set: ["gpt-6.1-sol", "foo bar", "gemini-4-neon"] };
    const out = step("red", saved, INITIAL_SEAT_MODE_STATE, {
      type: "change-set",
      next: ["gpt-6.1-sol", "foo bar", "gemini-4-neon", "mistral-medium-latest"]
    });
    expect(out.error).toBeUndefined();
    expect(out.patch).toEqual({ redTeamRotationModels: ["gpt-6.1-sol", "foo bar", "gemini-4-neon", "mistral-medium-latest"] });
    // A NEW bad entry is still refused here.
    const added = step("red", saved, INITIAL_SEAT_MODE_STATE, { type: "change-set", next: ["gpt-6.1-sol", "gemini-4-neon", "new bad"] });
    expect(added.error).toContain("new bad cannot be one of the Red Model(s)");
  });
});

describe("A change that would leave no model, or nothing that can run", () => {
  it("is refused, never saved as an empty list (an empty list means every offered model)", () => {
    const saved = { model: SENTINEL, set: ["gemini-4-neon", "gpt-6.1-sol"] };
    // Unticking to one is fine; nothing is reachable at zero from a draw, but a direct empty list is refused.
    const out = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "change-set", next: [] });
    expect(out.patch).toBeUndefined();
    expect(out.error).toBe(needsAModelError("green"));
    expect(needsAModelError("green")).toBe(`Green Model(s) needs at least one model.${GAP}To draw from every offered model, use Every Offered Model.`);
    expect(needsAModelError("red")).toContain("To leave the Red Team without a model, keep one model and choose Not Set.");
  });

  it("leaving only a tick that is no longer offered is refused", () => {
    const withStale = { model: SENTINEL, set: ["gemini-4-neon", "muse-spark-1.3"] };
    const out = step("red", withStale, INITIAL_SEAT_MODE_STATE, { type: "change-set", next: ["muse-spark-1.3"] });
    expect(out.patch).toBeUndefined();
    expect(out.error).toBeTruthy();
  });

  it("a list that already holds only stale ticks can still be cleaned up", () => {
    const allStale = { model: SENTINEL, set: ["muse-spark-1.3", "gpt-5.6-sol", "gpt-5.6-luna"] };
    expect(step("green", allStale, INITIAL_SEAT_MODE_STATE, { type: "change-set", next: ["muse-spark-1.3", "gpt-5.6-sol"] }).patch).toEqual({
      llmRotationModels: ["muse-spark-1.3", "gpt-5.6-sol"]
    });
    // One stale tick alone cannot become the team's single model: it was never used.
    const one = step("green", allStale, INITIAL_SEAT_MODE_STATE, { type: "change-set", next: ["muse-spark-1.3"] });
    expect(one.patch).toBeUndefined();
    expect(one.error).toContain("muse-spark-1.3 is no longer offered, so it cannot be the only model.");
  });
});

describe("Every offered model: an explicit, confirmed choice", () => {
  const saved = { model: SENTINEL, set: ["gemini-4-neon", "gpt-6.1-sol"] };

  it("asks first and saves nothing until confirmed", () => {
    const asked = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "request-every-model" });
    expect(asked.patch).toBeUndefined();
    expect(asked.state.confirmEveryModel).toBe(true);
    const cancelled = step("green", saved, asked.state, { type: "cancel-every-model" });
    expect(cancelled.patch).toBeUndefined();
    expect(cancelled.state.confirmEveryModel).toBe(false);
  });

  it("the confirmation saves the draw marker with an empty list, also from one model", () => {
    const asked = step("red", saved, INITIAL_SEAT_MODE_STATE, { type: "request-every-model" }).state;
    const out = step("red", saved, asked, { type: "confirm-every-model" });
    expect(out.patch).toEqual({ redTeamLlmModel: SENTINEL, redTeamRotationModels: [] });
    const view = seatModeView(applyPatch("red", saved, out.patch), out.state);
    expect(view).toMatchObject({ everyOfferedModel: true, draws: true, mode: "set" });
    expect(view.chosen).toEqual([]);
    const single = { model: "gpt-6.1-sol", set: [] };
    const fromOne = step("green", single, step("green", single, INITIAL_SEAT_MODE_STATE, { type: "request-every-model" }).state, {
      type: "confirm-every-model"
    });
    expect(fromOne.patch).toEqual({ llmModel: SENTINEL, llmRotationModels: [] });
  });

  it("a confirmation that was never asked for saves nothing", () => {
    expect(step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "confirm-every-model" }).patch).toBeUndefined();
  });

  it("ticking one model from every offered model saves a single model", () => {
    const every = { model: SENTINEL, set: [] };
    const out = step("green", every, INITIAL_SEAT_MODE_STATE, { type: "change-set", next: ["gemini-4-neon"] });
    expect(out.patch).toEqual({ llmModel: "gemini-4-neon", llmRotationModels: [] });
  });
});

describe("Lists saved before ruling 4", () => {
  it("a one-model list under the draw marker is shown as one model; the next pick saves a single model and clears the list", () => {
    const saved = { model: SENTINEL, set: ["gemini-4-neon"] };
    const view = seatModeView(saved, INITIAL_SEAT_MODE_STATE);
    expect(view).toMatchObject({ mode: "single", onSet: true, draws: false, selectValue: "gemini-4-neon" });
    const picked = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "pick-model", model: "gpt-6.1-sol" });
    expect(picked.patch).toEqual({ llmModel: "gpt-6.1-sol", llmRotationModels: [] });
    // Red's Not Set from that state clears both fields.
    expect(step("red", saved, INITIAL_SEAT_MODE_STATE, { type: "pick-model", model: "" }).patch).toEqual({
      redTeamLlmModel: null,
      redTeamRotationModels: []
    });
  });

  it("a one-model team with a list saved earlier shows that list as not used, and Use This List draws from it plus the model", () => {
    const saved = { model: "gpt-6.1-sol", set: ["gemini-4-neon", "mistral-medium-latest"] };
    const view = seatModeView(saved, INITIAL_SEAT_MODE_STATE);
    expect(view.mode).toBe("single");
    expect(view.unusedSavedSet).toEqual(["gemini-4-neon", "mistral-medium-latest"]);
    const next = savedListWithModel(view.set, view.committedModel);
    expect(next).toEqual(["gemini-4-neon", "mistral-medium-latest", "gpt-6.1-sol"]);
    const out = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "change-set", next });
    expect(out.patch).toEqual({ llmModel: SENTINEL, llmRotationModels: ["gemini-4-neon", "mistral-medium-latest", "gpt-6.1-sol"] });
    // A list that already serves the model (a wire spelling of it, lead decision D4) is used as it is.
    expect(savedListWithModel(["gpt-6.1-sol", "gemini-4-neon"], "openai/gpt-6.1-sol")).toEqual(["gpt-6.1-sol", "gemini-4-neon"]);
  });
});

describe("One-model select picks", () => {
  it("a pick equal to the saved model writes nothing", () => {
    const saved = { model: "gpt-6.1-sol", set: [] };
    expect(step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "pick-model", model: "gpt-6.1-sol" }).patch).toBeUndefined();
  });

  it("a pick saves only the model; a list saved earlier is left as it is (shown, not silently cleared)", () => {
    const saved = { model: "gpt-6.1-sol", set: ["gemini-4-neon"] };
    expect(step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "pick-model", model: "gemini-4-hydrogen" }).patch).toEqual({
      llmModel: "gemini-4-hydrogen"
    });
  });

  it("the draw marker and the custom-id entry are never saved as a model", () => {
    const saved = { model: "gpt-6.1-sol", set: [] };
    expect(step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "pick-model", model: SENTINEL }).patch).toBeUndefined();
    expect(step("red", saved, INITIAL_SEAT_MODE_STATE, { type: "pick-model", model: "custom-model-id" }).patch).toBeUndefined();
  });

  it("Red's Not Set option clears the team; the explicit Not Set value never reaches a save as an id", () => {
    expect(step("red", { model: "gpt-6.1-sol", set: [] }, INITIAL_SEAT_MODE_STATE, { type: "pick-model", model: "" }).patch).toEqual({
      redTeamLlmModel: null
    });
    const out = step("red", { model: "gpt-6.1-sol", set: [] }, INITIAL_SEAT_MODE_STATE, { type: "pick-model", model: RED_NOT_SET_CHOICE });
    expect(out.patch).toEqual({ redTeamLlmModel: null });
    expect(JSON.stringify(out.patch)).not.toContain(RED_NOT_SET_CHOICE);
    expect(step("green", { model: "gpt-6.1-sol", set: [] }, INITIAL_SEAT_MODE_STATE, { type: "pick-model", model: RED_NOT_SET_CHOICE }).patch).toBeUndefined();
  });

  it("never saves a blank Green team", () => {
    expect(step("green", { model: "gpt-6.1-sol", set: [] }, INITIAL_SEAT_MODE_STATE, { type: "pick-model", model: "" }).patch).toBeUndefined();
  });

  it("a typed custom id is saved on commit, never while it is being typed", () => {
    const saved = { model: "gpt-6.1-sol", set: [] };
    const typing = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "type-custom", text: "my-lab/model-9" });
    expect(typing.patch).toBeUndefined();
    expect(seatModeView(saved, typing.state)).toMatchObject({ selectValue: "my-lab/model-9", committedModel: "gpt-6.1-sol" });
    const committed = step("green", saved, typing.state, { type: "commit-custom" });
    expect(committed.patch).toEqual({ llmModel: "my-lab/model-9" });
    // Blurring with nothing typed saves nothing.
    const blank = step("green", saved, step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "type-custom", text: "" }).state, { type: "commit-custom" });
    expect(blank.patch).toBeUndefined();
  });
});

describe("Pick method shown when nothing is saved (owner ruling 5)", () => {
  it("no saved method, or a stored value that is neither method, shows and runs as Favor less-used models", () => {
    expect(effectiveModelSetMethod(undefined)).toBe("thin-history");
    expect(effectiveModelSetMethod("rotation")).toBe("thin-history");
    expect(effectiveModelSetMethod("random")).toBe("random");
    expect(modelSetMethodLabel(undefined)).toBe("Favor less-used models");
    expect(modelSetMethodLabel(null)).not.toBe("");
  });
});

describe("Field copy (owner rulings 3, 4 and 7)", () => {
  it("one help line per state, in plain words, and the order sentence for two or more models", () => {
    const single = seatModeView({ model: "gpt-6.1-sol", set: [] }, INITIAL_SEAT_MODE_STATE);
    expect(teamFieldHelp("green", single)).toBe(`One model serves every run.${GAP}If it fails, the fallback models below are tried in the order listed.`);
    const draw = seatModeView({ model: SENTINEL, set: ["gpt-6.1-sol", "gemini-4-neon"] }, INITIAL_SEAT_MODE_STATE);
    expect(teamFieldHelp("red", draw)).toBe(`Each run picks one of the chosen models that can run.${GAP}${MODEL_SET_ORDER_SENTENCE}`);
    const every = seatModeView({ model: SENTINEL, set: [] }, INITIAL_SEAT_MODE_STATE);
    expect(teamFieldHelp("green", every)).toContain("every offered model");
    const unset = seatModeView({ model: "", set: [] }, INITIAL_SEAT_MODE_STATE);
    expect(teamFieldHelp("red", unset)).toBe("Choose the model that reviews each risk-adding idea.");
    const adding = seatModeView({ model: "gpt-6.1-sol", set: [] }, { ...INITIAL_SEAT_MODE_STATE, setPending: true });
    expect(teamFieldHelp("green", adding)).toContain("Nothing is saved until then.");
    for (const view of [single, draw, every, unset, adding]) {
      for (const seat of ["green", "red"] as const) expect(teamFieldHelp(seat, view)).not.toMatch(FORBIDDEN);
    }
  });

  it("help under the fallback lists: chosen models come first, so repeating them adds nothing; Red says what it skips", () => {
    expect(FALLBACK_LIST_HELP).toContain("after the chosen models");
    // CHANGED (ST-4692 final review, console-ui-5): "adds nothing" holds only for a team drawing
    // from two or more models; a team holding one model calls that model again from its named
    // list, which the note under the list says for that entry.  Was "Models already chosen above
    // are tried first, so listing them here adds nothing."
    expect(FALLBACK_LIST_HELP).toContain("With two or more models chosen above, listing one of them here adds nothing, because it is tried first.");
    expect(FALLBACK_LIST_HELP).not.toContain("Models already chosen above are tried first");
    expect(RED_FALLBACK_LINE_NOTE).toContain("same model line as the Green proposal is skipped");
    expect(RED_FALLBACK_LINE_NOTE).toContain("the trade's card says so");
    expect(fallbacksAlreadyChosen(["openai/gpt-6.1-sol", "claude-haiku-latest", " "], ["gpt-6.1-sol", "gemini-4-neon"])).toEqual(["openai/gpt-6.1-sol"]);
    expect(fallbacksAlreadyChosen(["gpt-6.1-sol"], [])).toEqual([]);
  });

  it("names each Red fallback on a Green model's line, which a review of that model's trade skips (D1, inventory row 1)", () => {
    expect(redFallbacksOnGreenLines(["openai/gpt-6.1-sol", "claude-haiku-latest"], { llmModel: "gpt-6.1-sol" })).toEqual(["openai/gpt-6.1-sol"]);
    expect(
      redFallbacksOnGreenLines(["gemini-4-neon", "claude-haiku-latest"], { llmModel: SENTINEL, llmRotationModels: ["gpt-6.1-sol", "gemini-4-neon"] })
    ).toEqual(["gemini-4-neon"]);
    // Green drawing from every offered model, or unset: no line to compare, nothing named.
    expect(redFallbacksOnGreenLines(["gpt-6.1-sol"], { llmModel: SENTINEL, llmRotationModels: [] })).toEqual([]);
    expect(redFallbacksOnGreenLines(["gpt-6.1-sol"], { llmModel: "" })).toEqual([]);
  });

  it("save-failure toast titles say Green Model(s) / Red Model(s), never mode or set", () => {
    // CHANGED (owner ruling 3): were "Green Team set mode not saved" and "Green Team model set not saved".
    expect(modelSaveErrorTitle("green")).toBe("Green Model(s) Not Saved");
    expect(modelSaveErrorTitle("red")).toBe("Red Model(s) Not Saved");
    expect(methodSaveErrorTitle("green")).toBe("Green Model(s) Pick Method Not Saved");
    for (const title of [modelSaveErrorTitle("green"), modelSaveErrorTitle("red"), methodSaveErrorTitle("red")]) {
      expect(title).not.toMatch(FORBIDDEN);
    }
  });

  it("refusal sentences use the team labels and no forbidden word", () => {
    const refusals = [
      needsAModelError("green"),
      needsAModelError("red"),
      step("green", { model: SENTINEL, set: ["a-1", "b-2"] }, INITIAL_SEAT_MODE_STATE, {
        type: "change-set",
        next: Array.from({ length: 41 }, (_, i) => `custom:m-${i}`)
      }).error ?? ""
    ];
    for (const sentence of refusals) {
      expect(sentence).not.toMatch(FORBIDDEN);
      expect(sentence).toMatch(/(Green|Red) Model\(s\)/);
    }
  });
});

describe("Which chosen models can run: decided from keys, never the offered catalog (owner ruling 7)", () => {
  it("names the chosen models a run will skip, and says the run record says so", () => {
    const note = chosenModelsCanRunNote({
      seat: "green",
      chosenCount: 3,
      problems: [{ model: "claude-opus-latest", why: "no key" }],
      keyStatusKnown: true,
      hasFallbacks: true
    });
    expect(note).toBe(`claude-opus-latest (no key): a run skips it and its record says so.${GAP}Add a key under Connections → API keys.`);
  });

  it("when no chosen model can run, says the run starts at the fallback models, or what happens without them", () => {
    const green = chosenModelsCanRunNote({ seat: "green", chosenCount: 1, problems: [{ model: "x-1", why: "no key" }], keyStatusKnown: true, hasFallbacks: true });
    expect(green).toContain("so a run starts at the fallback models; if none of those can run either, the run stops");
    const greenNone = chosenModelsCanRunNote({ seat: "green", chosenCount: 1, problems: [{ model: "x-1", why: "no key" }], keyStatusKnown: true, hasFallbacks: false });
    expect(greenNone).toContain("no fallback models are listed, so a run stops");
    const red = chosenModelsCanRunNote({ seat: "red", chosenCount: 2, problems: [{ model: "a", why: "no key" }, { model: "muse-spark-1.3", why: "no longer offered" }], keyStatusKnown: true, hasFallbacks: true });
    expect(red).toContain("None of the chosen models can run right now: a (no key), muse-spark-1.3 (no longer offered)");
    expect(red).toContain("the opening waits for your approval");
    // A stale tick alone needs no key advice.
    expect(chosenModelsCanRunNote({ seat: "red", chosenCount: 1, problems: [{ model: "muse-spark-1.3", why: "no longer offered" }], keyStatusKnown: true, hasFallbacks: false })).not.toContain("Add a key");
  });

  it("for one model saved as a single model, promises no failover, only that the run says why", () => {
    // Ruling 7's start at the fallback models is the runner's rule for a chosen LIST; Run Once
    // refuses a single Green model without a key outright (app/api/strategy/run/route.ts).
    const green = chosenModelsCanRunNote({ seat: "green", chosenCount: 1, problems: [{ model: "gpt-6.1-sol", why: "no key" }], keyStatusKnown: true, hasFallbacks: true, single: true });
    // CHANGED (ST-4692 repair S8; owner, Dec 2, 2026: "never silently ignore anything"): it now
    // says the fallback models are NOT tried in this case (it used to say nothing about them).
    expect(green).toBe(
      `gpt-6.1-sol (no key): a run cannot use it, and the run record says why.${GAP}The fallback models are not tried when the chosen model has no key.${GAP}Add a key under Connections → API keys.`
    );
    expect(chosenModelsCanRunNote({ seat: "green", chosenCount: 1, problems: [{ model: "gpt-6.1-sol", why: "no key" }], keyStatusKnown: true, hasFallbacks: false, single: true })).not.toContain("fallback");
    const red = chosenModelsCanRunNote({ seat: "red", chosenCount: 1, problems: [{ model: "kimi-latest", why: "no key" }], keyStatusKnown: true, hasFallbacks: true, single: true });
    expect(red).toContain("kimi-latest (no key): a review cannot use it, and the trade's card says why.");
  });

  it("says honestly when key status could not be read, and says nothing when there is nothing to say", () => {
    const unknown = chosenModelsCanRunNote({ seat: "green", chosenCount: 2, problems: [], keyStatusKnown: false, hasFallbacks: false });
    expect(unknown).toBe(
      `Key status could not be read, so this page cannot tell which models have a key.${GAP}A model without a key is skipped when a run reaches it, and the run record says so.`
    );
    expect(chosenModelsCanRunNote({ seat: "green", chosenCount: 2, problems: [], keyStatusKnown: true, hasFallbacks: false })).toBeUndefined();
  });
});

describe("Page notes", () => {
  it("lists only the ids no catalog row knows as custom (cost notice and stored-effort note)", () => {
    expect(setCustomModelIds(["gpt-6.1-sol", "custom:my-lab/x", "custom:gpt-5.6-sol", "legacy-custom", "muse-spark-1.3"])).toEqual([
      "my-lab/x",
      "legacy-custom"
    ]);
    expect(setCustomModelIds(undefined)).toEqual([]);
  });

  it("says when every Red model that can run is the Green Team's model (sets-runtime-1)", () => {
    // Green on one model with a Red list of only that model: the owner's explicit pairing (D1).
    expect(redSetSharesGreenLine({ llmModel: "gpt-6-luna", redTeamLlmModel: SENTINEL, redTeamRotationModels: ["gpt-6-luna"] })).toBe(
      "explicit-pair"
    );
    // A stored second line that cannot run (an unmarked retired tick) means the pairing is not
    // explicit: openings proposed with gpt-6-luna wait for the owner.
    expect(
      redSetSharesGreenLine({ llmModel: "gpt-6-luna", redTeamLlmModel: SENTINEL, redTeamRotationModels: ["gpt-6-luna", "gpt-5.6-luna"] })
    ).toBe("may-hold");
    // A Green list that spans two lines is not an explicit pair either.
    expect(
      redSetSharesGreenLine({
        llmModel: SENTINEL,
        llmRotationModels: ["gpt-6-luna", "gemini-4-hydrogen"],
        redTeamLlmModel: SENTINEL,
        redTeamRotationModels: ["gpt-6-luna"]
      })
    ).toBe("may-hold");
    // Red has a model on another line, Red does not draw, or Green is unset: no note.
    expect(
      redSetSharesGreenLine({ llmModel: "gpt-6-luna", redTeamLlmModel: SENTINEL, redTeamRotationModels: ["gpt-6-luna", "gemini-4-neon"] })
    ).toBeUndefined();
    // CHANGED (ST-4692 repair web-10): one Red model that IS the Green Team's one model is the
    // owner's explicit pairing too (unticking a second Red model lands here), so the page keeps
    // saying Red reviews its own proposals.  Was: undefined (no note once Red held one model).
    expect(redSetSharesGreenLine({ llmModel: "gpt-6-luna", redTeamLlmModel: "gpt-6-luna" })).toBe("explicit-pair");
    expect(redSetSharesGreenLine({ llmModel: "gpt-6-luna", redTeamLlmModel: "gemini-4-neon" })).toBeUndefined();
    expect(redSetSharesGreenLine({ llmModel: "gpt-6-luna", redTeamLlmModel: "" })).toBeUndefined();
    expect(redSetSharesGreenLine({ llmModel: "", redTeamLlmModel: SENTINEL, redTeamRotationModels: ["gpt-6-luna"] })).toBeUndefined();
  });

  it("names a stored reasoning effort", () => {
    expect(reasoningEffortLabel(undefined)).toBe("Medium");
    expect(reasoningEffortLabel("xhigh")).toBe("Extra High");
    expect(reasoningEffortLabel("low")).toBe("Low");
  });

  it("the reasoning note says what the server does (ui-copy-intent-14 item 2, ui-copy-intent-16, strategy-ui-v3)", () => {
    const plain = rotationEffortNoteCopy([], "Medium");
    expect(plain).toBe(
      `Reasoning is auto-set for the model each run picks, at its curated recommended level (models without one run Medium).${GAP}A model tried after a failure runs at the picked model's setting, adjusted to what it supports.`
    );
    expect(plain).not.toContain("each catalog model of the set");
    // CHANGED (owner ruling 3): "this seat's stored reasoning setting" now reads "this team's".
    expect(rotationEffortNoteCopy(["my-lab/x"], "Extra High")).toBe(
      `${plain}${GAP}my-lab/x is not in the catalog, so a run that picks it uses this team's stored reasoning setting: Extra High.`
    );
    expect(rotationEffortNoteCopy(["my-lab/x", "legacy-custom"], "Low")).toContain(
      "my-lab/x, legacy-custom are not in the catalog, so a run that picks one uses this team's stored reasoning setting: Low."
    );
    expect(rotationEffortNoteCopy(["my-lab/x"], "Low")).not.toMatch(FORBIDDEN);
  });
});
