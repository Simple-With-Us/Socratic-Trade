import { describe, expect, it } from "vitest";
import {
  INITIAL_SEAT_MODE_STATE,
  RED_NOT_SET_CHOICE,
  reasoningEffortLabel,
  redSetSharesGreenLine,
  rotationEffortNoteCopy,
  seatModeReducer,
  seatModeView,
  setCustomModelIds,
  setEntryForSingleModel,
  type SeatModeAction,
  type SeatModePatch,
  type SeatModeResult,
  type SeatModeState,
  type SeatSaved,
  type StrategySeat
} from "../app/console/strategy/seat-mode";
import { normalizeRotationModelSelection } from "../src/lib/model-rotation-selection";

// ST-4692 review (lead decision D15; findings ui-copy-intent-3, -15 and -18): every transition of
// a seat's Single Model | Model Set control is one pure call that returns the next view state and
// the exact PUT /api/policy patch.  These tests pin each transition and its payload, so a change
// that saves the sentinel with an empty set (draw from every offered model) before a model is
// chosen, or that writes a blank Red seat by accident, fails here.

const SENTINEL = "__rotate__";
/** The repo's sentence gap: U+00A0 plus a space. */
const GAP = "  ";

function step(seat: StrategySeat, saved: SeatSaved, state: SeatModeState, action: SeatModeAction): SeatModeResult {
  return seatModeReducer(seat, saved, state, action);
}

/** Apply a transition's patch to the saved seat, the way the server would after the PUT. */
function applyPatch(seat: StrategySeat, saved: SeatSaved, patch: SeatModePatch | undefined): SeatSaved {
  if (!patch) return saved;
  const modelKey = seat === "green" ? "llmModel" : "redTeamLlmModel";
  const setKey = seat === "green" ? "llmRotationModels" : "redTeamRotationModels";
  const model = modelKey in patch ? (patch[modelKey] ?? "") : saved.model;
  const set = setKey in patch ? (patch[setKey] ?? []) : saved.set;
  return { model, set };
}

/** Every stored set a transition writes must pass the server's normaliser unchanged. */
function expectServerAccepts(patch: SeatModePatch | undefined): void {
  for (const field of ["llmRotationModels", "redTeamRotationModels"] as const) {
    const list = patch?.[field];
    if (list) expect(normalizeRotationModelSelection(field, list)).toEqual({ ok: true, value: list });
  }
}

describe("Single Model -> Model Set", () => {
  it("a seat that holds a concrete model starts its set with that model in ONE save", () => {
    const saved = { model: "gpt-6.1-sol", set: [] };
    const out = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "set" });
    expect(out.patch).toEqual({ llmModel: SENTINEL, llmRotationModels: ["gpt-6.1-sol"] });
    expectServerAccepts(out.patch);
    const view = seatModeView(saved, out.state);
    expect(view.mode).toBe("set");
    expect(view.set).toEqual(["gpt-6.1-sol"]);
    expect(view.everyOfferedModel).toBe(false);
    expect(view.showFallbackField).toBe(false);
    expect(out.state.earlierSingle).toBe("gpt-6.1-sol");
  });

  it("the Red seat writes its own fields", () => {
    const out = step("red", { model: "claude-sonnet-latest", set: [] }, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "set" });
    expect(out.patch).toEqual({ redTeamLlmModel: SENTINEL, redTeamRotationModels: ["claude-sonnet-latest"] });
  });

  it("a custom or retired single model joins as a hand-typed member, so it keeps running as typed", () => {
    expect(setEntryForSingleModel("my-lab/model-9")).toBe("custom:my-lab/model-9");
    // An unmarked retired entry would be ignored at run time and leave the set with nothing to run.
    expect(setEntryForSingleModel("gpt-5.6-sol")).toBe("custom:gpt-5.6-sol");
    // A retired row the owner migrated forward joins as the model it now runs as.
    expect(setEntryForSingleModel("gemini-4-argon")).toBe("gemini-4-neon");
    // A wire spelling of an offered model joins as its display slug.
    expect(setEntryForSingleModel("openai/gpt-6.1-sol")).toBe("gpt-6.1-sol");
    const out = step("green", { model: "gpt-5.6-sol", set: [] }, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "set" });
    expect(out.patch).toEqual({ llmModel: SENTINEL, llmRotationModels: ["custom:gpt-5.6-sol"] });
    expectServerAccepts(out.patch);
  });

  it("a set stored from an earlier session keeps its ticks and the seat's model joins it, in one save", () => {
    // Lead decision D15 (strategy-ui-v1): the seat's own model is always in the set it starts.  The
    // first pass restored the stored set with the sentinel alone, so the next run drew only from
    // neon and mistral and gpt-6.1-sol, the model the seat was running, was in neither.
    const saved = { model: "gpt-6.1-sol", set: ["gemini-4-neon", "mistral-medium-latest"] };
    const out = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "set" });
    expect(out.patch).toEqual({ llmModel: SENTINEL, llmRotationModels: ["gemini-4-neon", "mistral-medium-latest", "gpt-6.1-sol"] });
    expectServerAccepts(out.patch);
    expect(seatModeView(applyPatch("green", saved, out.patch), out.state).set).toEqual([
      "gemini-4-neon",
      "mistral-medium-latest",
      "gpt-6.1-sol"
    ]);
  });

  it("a stored set that already serves the seat's model is used as it is (sentinel only)", () => {
    const saved = { model: "gpt-6.1-sol", set: ["gemini-4-neon", "gpt-6.1-sol"] };
    const out = step("red", { ...saved }, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "set" });
    expect(out.patch).toEqual({ redTeamLlmModel: SENTINEL });
    // A wire spelling of the same model counts as served too (same own model, lead decision D4).
    const wire = step("green", { model: "openai/gpt-6.1-sol", set: ["gpt-6.1-sol"] }, INITIAL_SEAT_MODE_STATE, {
      type: "switch-mode",
      to: "set"
    });
    expect(wire.patch).toEqual({ llmModel: SENTINEL });
  });

  it("a stored set that is already full refuses the switch with a message and saves nothing", () => {
    const full = Array.from({ length: 40 }, (_, i) => `custom:lab/model-${i}`);
    const saved = { model: "gpt-6.1-sol", set: full };
    const out = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "set" });
    expect(out.patch).toBeUndefined();
    expect(out.state).toBe(INITIAL_SEAT_MODE_STATE);
    expect(out.error).toContain("already holds 40 models, so gpt-6.1-sol cannot join it.");
  });

  it("a single model id a set cannot hold refuses the switch with a message and saves nothing", () => {
    const long = `lab/${"x".repeat(70)}`;
    const out = step("green", { model: long, set: [] }, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "set" });
    expect(out.patch).toBeUndefined();
    expect(out.error).toContain("cannot join a Model Set");
    expect(out.error).toContain("at most 64 characters");
  });

  it("a stored set with nothing that can run gets the seat's model added, so the seat can run", () => {
    const saved = { model: "gpt-6.1-sol", set: ["muse-spark-1.3"] };
    const out = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "set" });
    expect(out.patch).toEqual({ llmModel: SENTINEL, llmRotationModels: ["muse-spark-1.3", "gpt-6.1-sol"] });
  });
});

describe("Unset seat -> Model Set: nothing is saved until the set holds a model", () => {
  const saved = { model: "", set: [] };

  it("shows the checklist and saves nothing", () => {
    const out = step("red", saved, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "set" });
    expect(out.patch).toBeUndefined();
    const view = seatModeView(saved, out.state);
    expect(view.mode).toBe("set");
    expect(view.setNotSavedYet).toBe(true);
    expect(view.onSet).toBe(false);
    // The seat is not on a set yet, so whatever is in force for it still shows.
    expect(view.showFallbackField).toBe(true);
    expect(out.state.earlierSingle).toBe("");
  });

  it("the first tick saves the sentinel together with the set, in one write", () => {
    const pending = step("red", saved, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "set" }).state;
    const out = step("red", saved, pending, { type: "change-set", next: ["gemini-4-neon"] });
    expect(out.patch).toEqual({ redTeamLlmModel: SENTINEL, redTeamRotationModels: ["gemini-4-neon"] });
    expectServerAccepts(out.patch);
    const view = seatModeView(saved, out.state);
    expect(view.onSet).toBe(true);
    expect(view.setNotSavedYet).toBe(false);
  });

  it("a change that leaves nothing that can run is refused while pending", () => {
    const pending = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "set" }).state;
    const out = step("green", saved, pending, { type: "change-set", next: [] });
    expect(out.patch).toBeUndefined();
    expect(out.error).toContain("Nothing is saved until the set holds one.");
    expect(out.state).toBe(pending);
  });

  it("Use This Set saves only the sentinel when the stored set can already run", () => {
    const withSet = { model: "", set: ["gemini-4-neon"] };
    const pending = step("red", withSet, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "set" }).state;
    expect(step("red", withSet, pending, { type: "use-stored-set" }).patch).toEqual({ redTeamLlmModel: SENTINEL });
    // Not offered when nothing in the stored set can run.
    const stale = { model: "", set: ["muse-spark-1.3"] };
    const stalePending = step("red", stale, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "set" }).state;
    expect(step("red", stale, stalePending, { type: "use-stored-set" }).patch).toBeUndefined();
  });

  it("switching back before anything is saved cancels the switch and saves nothing", () => {
    const pending = step("red", saved, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "set" }).state;
    const out = step("red", saved, pending, { type: "switch-mode", to: "single" });
    expect(out.patch).toBeUndefined();
    expect(seatModeView(saved, out.state).mode).toBe("single");
  });
});

describe("Changing the set: never saved empty", () => {
  const saved = { model: SENTINEL, set: ["gemini-4-neon", "mistral-medium-latest"] };

  it("unticking down to one model saves the smaller set", () => {
    const out = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "change-set", next: ["gemini-4-neon"] });
    expect(out.patch).toEqual({ llmRotationModels: ["gemini-4-neon"] });
  });

  it("unticking the last model is refused (an empty list would mean every offered model)", () => {
    const one = { model: SENTINEL, set: ["gemini-4-neon"] };
    const out = step("green", one, INITIAL_SEAT_MODE_STATE, { type: "change-set", next: [] });
    expect(out.patch).toBeUndefined();
    expect(out.error).toContain("A Model Set needs at least one model.");
    expect(out.error).toContain("Draw From Every Offered Model");
  });

  it("unticking the last model that can run, leaving only a stale tick, is refused", () => {
    const withStale = { model: SENTINEL, set: ["gemini-4-neon", "muse-spark-1.3"] };
    const out = step("red", withStale, INITIAL_SEAT_MODE_STATE, { type: "change-set", next: ["muse-spark-1.3"] });
    expect(out.patch).toBeUndefined();
    expect(out.error).toBeTruthy();
  });

  it("a set that already holds only stale ticks can still be cleaned up or added to", () => {
    const allStale = { model: SENTINEL, set: ["muse-spark-1.3", "gpt-5.6-sol"] };
    expect(step("green", allStale, INITIAL_SEAT_MODE_STATE, { type: "change-set", next: ["muse-spark-1.3"] }).patch).toEqual({
      llmRotationModels: ["muse-spark-1.3"]
    });
    expect(step("green", allStale, INITIAL_SEAT_MODE_STATE, { type: "change-set", next: [] }).error).toBeTruthy();
  });
});

describe("Draw From Every Offered Model: an explicit, confirmed action", () => {
  const saved = { model: SENTINEL, set: ["gemini-4-neon"] };

  it("asks first and saves nothing until confirmed", () => {
    const asked = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "request-every-model" });
    expect(asked.patch).toBeUndefined();
    expect(asked.state.confirmEveryModel).toBe(true);
    const cancelled = step("green", saved, asked.state, { type: "cancel-every-model" });
    expect(cancelled.patch).toBeUndefined();
    expect(cancelled.state.confirmEveryModel).toBe(false);
  });

  it("the confirmation saves the sentinel with an empty set", () => {
    const asked = step("red", saved, INITIAL_SEAT_MODE_STATE, { type: "request-every-model" }).state;
    const out = step("red", saved, asked, { type: "confirm-every-model" });
    expect(out.patch).toEqual({ redTeamLlmModel: SENTINEL, redTeamRotationModels: [] });
    const view = seatModeView(applyPatch("red", saved, out.patch), out.state);
    expect(view.everyOfferedModel).toBe(true);
  });

  it("a confirmation that was never asked for saves nothing", () => {
    expect(step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "confirm-every-model" }).patch).toBeUndefined();
  });
});

describe("Model Set -> Single Model", () => {
  it("restores the model the seat held before it moved to a set", () => {
    let saved: SeatSaved = { model: "gpt-6.1-sol", set: [] };
    const toSet = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "set" });
    saved = applyPatch("green", saved, toSet.patch);
    const back = step("green", saved, toSet.state, { type: "switch-mode", to: "single" });
    expect(back.patch).toEqual({ llmModel: "gpt-6.1-sol" });
    const view = seatModeView(applyPatch("green", saved, back.patch), back.state);
    expect(view.mode).toBe("single");
    expect(view.finishSwitchWarning).toBe(false);
    expect(view.showFallbackField).toBe(true);
  });

  it("with no earlier model known, waits for a pick: nothing saved, the saved seat keeps its set", () => {
    const saved = { model: SENTINEL, set: ["gemini-4-neon"] };
    const out = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "single" });
    expect(out.patch).toBeUndefined();
    const view = seatModeView(saved, out.state);
    expect(view.mode).toBe("single");
    expect(view.finishSwitchWarning).toBe(true);
    expect(view.selectValue).toBe("");
    // The named fallback list is not in force while the saved seat is still on its set.
    expect(view.showFallbackField).toBe(false);
    // Picking a model finishes the switch.
    const picked = step("green", saved, out.state, { type: "pick-model", model: "gemini-4-hydrogen" });
    expect(picked.patch).toEqual({ llmModel: "gemini-4-hydrogen" });
    expect(seatModeView(saved, picked.state).finishSwitchWarning).toBe(false);
    // Pressing Model Set again while pending just shows the saved set: nothing to write.
    const again = step("green", saved, out.state, { type: "switch-mode", to: "set" });
    expect(again.patch).toBeUndefined();
    expect(seatModeView(saved, again.state).mode).toBe("set");
  });

  it("restores an unset Red seat to Not Set", () => {
    let saved: SeatSaved = { model: "", set: [] };
    const pending = step("red", saved, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "set" });
    const ticked = step("red", saved, pending.state, { type: "change-set", next: ["gemini-4-neon"] });
    saved = applyPatch("red", saved, ticked.patch);
    const back = step("red", saved, ticked.state, { type: "switch-mode", to: "single" });
    expect(back.patch).toEqual({ redTeamLlmModel: null });
    expect(seatModeView(applyPatch("red", saved, back.patch), back.state)).toMatchObject({ mode: "single", committedModel: "" });
  });

  it("never saves a blank Green seat: it waits for a pick instead", () => {
    let saved: SeatSaved = { model: "", set: [] };
    const pending = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "set" });
    const ticked = step("green", saved, pending.state, { type: "change-set", next: ["gemini-4-neon"] });
    saved = applyPatch("green", saved, ticked.patch);
    const back = step("green", saved, ticked.state, { type: "switch-mode", to: "single" });
    expect(back.patch).toBeUndefined();
    expect(back.state.singlePending).toBe(true);
    expect(step("green", saved, back.state, { type: "pick-model", model: "" }).patch).toBeUndefined();
  });

  it("Red's pending select offers an explicit Not Set choice that saves null in one step", () => {
    const saved = { model: SENTINEL, set: ["gemini-4-neon"] };
    const pending = step("red", saved, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "single" }).state;
    const out = step("red", saved, pending, { type: "pick-model", model: RED_NOT_SET_CHOICE });
    expect(out.patch).toEqual({ redTeamLlmModel: null });
    expect(out.state.model).toBe("");
    // The choice's value never reaches a save as a model id, and it means nothing for Green.
    expect(JSON.stringify(out.patch)).not.toContain(RED_NOT_SET_CHOICE);
    expect(step("green", saved, pending, { type: "pick-model", model: RED_NOT_SET_CHOICE }).patch).toBeUndefined();
  });
});

describe("A custom model id typed while a switch back is pending", () => {
  const saved = { model: SENTINEL, set: ["gemini-4-neon"] };

  it("keeps the warning and the saved seat's behaviour until the id is committed", () => {
    const pending = step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "switch-mode", to: "single" }).state;
    const opened = step("green", saved, pending, { type: "type-custom", text: "custom-model-id" });
    expect(opened.patch).toBeUndefined();
    const view = seatModeView(saved, opened.state);
    // ui-copy-intent-15b: opening Custom Model ID used to hide this warning and relabel the seat.
    expect(view.finishSwitchWarning).toBe(true);
    expect(view.committedModel).toBe(SENTINEL);
    expect(view.showFallbackField).toBe(false);
    expect(view.selectValue).toBe("custom-model-id");
    // Blurring with nothing typed saves nothing and keeps the switch pending.
    const blurred = step("green", saved, opened.state, { type: "commit-custom" });
    expect(blurred.patch).toBeUndefined();
    expect(seatModeView(saved, blurred.state).finishSwitchWarning).toBe(true);
    // A typed id is saved on commit and finishes the switch.
    const typed = step("green", saved, opened.state, { type: "type-custom", text: "my-lab/model-9" });
    expect(seatModeView(saved, typed.state).finishSwitchWarning).toBe(true);
    const committed = step("green", saved, typed.state, { type: "commit-custom" });
    expect(committed.patch).toEqual({ llmModel: "my-lab/model-9" });
    expect(seatModeView(saved, committed.state)).toMatchObject({ mode: "single", finishSwitchWarning: false, committedModel: "my-lab/model-9" });
  });
});

describe("Single Model picks", () => {
  it("a pick equal to the saved model writes nothing", () => {
    const saved = { model: "gpt-6.1-sol", set: [] };
    expect(step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "pick-model", model: "gpt-6.1-sol" }).patch).toBeUndefined();
  });

  it("the sentinel and the custom-id entry are never saved as a model", () => {
    const saved = { model: "gpt-6.1-sol", set: [] };
    expect(step("green", saved, INITIAL_SEAT_MODE_STATE, { type: "pick-model", model: SENTINEL }).patch).toBeUndefined();
    expect(step("red", saved, INITIAL_SEAT_MODE_STATE, { type: "pick-model", model: "custom-model-id" }).patch).toBeUndefined();
  });

  it("Red's plain Not Set option clears the seat", () => {
    expect(step("red", { model: "gpt-6.1-sol", set: [] }, INITIAL_SEAT_MODE_STATE, { type: "pick-model", model: "" }).patch).toEqual({
      redTeamLlmModel: null
    });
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

  it("says when every Red member that can run is the Green Team's model (sets-runtime-1)", () => {
    // Green on one model with a Red set of only that model: the owner's explicit pairing (D1).
    expect(redSetSharesGreenLine({ llmModel: "gpt-6-luna", redTeamLlmModel: SENTINEL, redTeamRotationModels: ["gpt-6-luna"] })).toBe(
      "explicit-pair"
    );
    // A stored second line that cannot run (an unmarked retired tick) means the pairing is not
    // explicit: openings proposed with gpt-6-luna wait for the owner.
    expect(
      redSetSharesGreenLine({ llmModel: "gpt-6-luna", redTeamLlmModel: SENTINEL, redTeamRotationModels: ["gpt-6-luna", "gpt-5.6-luna"] })
    ).toBe("may-hold");
    // A Green set that spans two lines is not an explicit pair either.
    expect(
      redSetSharesGreenLine({
        llmModel: SENTINEL,
        llmRotationModels: ["gpt-6-luna", "gemini-4-hydrogen"],
        redTeamLlmModel: SENTINEL,
        redTeamRotationModels: ["gpt-6-luna"]
      })
    ).toBe("may-hold");
    // Red has a member on another line, Red is not on a set, or Green is unset: no note.
    expect(
      redSetSharesGreenLine({ llmModel: "gpt-6-luna", redTeamLlmModel: SENTINEL, redTeamRotationModels: ["gpt-6-luna", "gemini-4-neon"] })
    ).toBeUndefined();
    expect(redSetSharesGreenLine({ llmModel: "gpt-6-luna", redTeamLlmModel: "gpt-6-luna" })).toBeUndefined();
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
    // The old sentence claimed every catalog model of the set runs at its own curated level, which
    // is false for a model reached after a failure (it is built from the picked model's setting).
    expect(plain).not.toContain("each catalog model of the set");
    // A set with ids no catalog row knows names them and the seat's stored setting.
    expect(rotationEffortNoteCopy(["my-lab/x"], "Extra High")).toBe(
      `${plain}${GAP}my-lab/x is not in the catalog, so a run that picks it uses this seat's stored reasoning setting: Extra High.`
    );
    expect(rotationEffortNoteCopy(["my-lab/x", "legacy-custom"], "Low")).toContain(
      "my-lab/x, legacy-custom are not in the catalog, so a run that picks one uses this seat's stored reasoning setting: Low."
    );
  });
});
