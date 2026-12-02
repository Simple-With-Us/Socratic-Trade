import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MODEL_SET_MODE_HELP } from "../app/console/strategy/rotation-models";

// ST-4692: the Strategy page presents a seat as Single Model | Model Set.  The page has no render
// harness (it needs the console snapshot), so the wiring that must not regress is pinned on its
// source, the way the other console page tests do.  The transitions themselves (what each press
// saves) are pure and unit-tested in test/strategy-seat-mode.test.ts (ST-4692 review,
// ui-copy-intent-18).
const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

describe("Strategy page: Single Model | Model Set", () => {
  const page = read("app/console/strategy/page.tsx");
  const checklist = read("app/console/strategy/rotation-models.tsx");

  it("offers the two choices per seat and no longer offers rotation as a dropdown option", () => {
    expect(page).toContain('label: "Single Model"');
    expect(page).toContain('label: "Model Set"');
    expect(page).toContain('<SeatModeControl seatLabel="Green Team"');
    expect(page).toContain('<SeatModeControl seatLabel="Red Team"');
    // The sentinel is chosen by the control above the select, never as an <option> in it.
    expect(page).not.toContain("<option\n          value={ROTATE_ALL_MODELS_ID}");
    expect(page).not.toContain("ROTATE_ALL_MODELS_LABEL");
    // The help is visible text, not a native title on the buttons (ui-copy-intent-14 item 7).
    expect(page).toContain("{SEAT_MODE_HELP[proposerSeatMode]}");
    expect(page).toContain("{SEAT_MODE_HELP[reviewerSeatMode]}");
    expect(page).not.toMatch(/label: "Model Set", title:/);
  });

  it("routes every seat change through the pure seat-mode transition", () => {
    expect(page).toContain("const result = seatModeReducer(seat, saved, prev, action);");
    expect(page).toContain('runSeatAction(seat, { type: "switch-mode", to })');
    expect(page).toContain('switchSeatMode("green", to)');
    expect(page).toContain('switchSeatMode("red", to)');
    // A refused switch (a full stored set, an id a set cannot hold) says why under the control,
    // instead of being dropped (strategy-ui-v1).
    expect(page).toContain("{seatModeErrors.green && (");
    expect(page).toContain("{seatModeErrors.red && (");
    expect(page).not.toContain('void runSeatAction("green", { type: "switch-mode", to })');
    expect(page).toContain('runSeatAction("green", { type: "change-set", next })');
    expect(page).toContain('runSeatAction("red", { type: "pick-model", model })');
    // A failed save restores the seat's state from before the change.
    expect(page).toContain("onError: () => setSeatState(prev)");
    // The old ad-hoc handlers that saved the sentinel with no model chosen are gone.
    expect(page).not.toContain("commitProposerModel(ROTATE_ALL_MODELS_ID");
    expect(page).not.toContain("commitRedTeamModel(ROTATE_ALL_MODELS_ID");
  });

  it("hides a seat's named fallback field while the SAVED seat is on Model Set, and says what happens instead", () => {
    // Keyed on the saved seat, not on a custom id being typed (ui-copy-intent-15c).
    expect(page).toContain("{!greenView.showFallbackField ? (");
    expect(page).toContain("{!redView.showFallbackField ? (");
    expect(page).toContain('<SetFailoverNote seat="green" set={greenView.set} namedFallbacks={policy.llmFallbackModels ?? []} />');
    expect(page).toContain('<SetFailoverNote seat="red" set={redView.set} namedFallbacks={policy.redTeamFallbackModels ?? []} />');
    // The stored list is not cleared by switching: no write of an empty fallback list on a mode switch.
    expect(page).not.toMatch(/switch(Proposer|Reviewer)SeatMode[\s\S]{0,900}FallbackModels: \[\]/);
    // The note is honest about the one case where the saved list still applies (every offered model).
    expect(page).toContain("the saved fallback models still apply");
    // CHANGED EXPECTATION (owner ruling 7, Dec 2, 2026, replacing lead decision D2's "a stored set
    // never uses the named list": "can still have named fallbacks optionally though should
    // fallback to other options within the list before the fallback options that are optionally
    // listed").  Was toContain("the saved fallback models are not used") for a set that can run.
    // Now the note gives the order: the other models of the set first, then the saved fallback
    // models in order.  The "not used" sentence stays only for a set with no model that can run,
    // the one ruling-7 case not changed yet (that run still stops, or holds every opening).
    expect(page).toContain("the other models of the set are tried first, then the saved fallback models in order: ${namedFallbacks.join(\", \")}");
    expect(page).toContain("the other models of the set are tried, and no model outside the set.");
    expect(page).toContain("A fallback on the model that made the proposal is skipped, unless you set both teams to that model.");
    expect(page).toContain("The saved fallback models are not used.");
    expect(page).not.toContain("the saved fallback models are not used");
    expect(page).not.toContain("are used only if no model of the set is available");
  });

  it("keeps the finish-switching warning on the saved seat and offers Red an explicit Not Set", () => {
    expect(page).toContain("{greenView.finishSwitchWarning && (");
    expect(page).toContain("{redView.finishSwitchWarning && (");
    expect(page).toContain("value: RED_NOT_SET_CHOICE");
  });

  it("raises the custom-cost notice and the stored-effort note for custom ids inside a set", () => {
    expect(page).toContain("greenSetCustomIds.length > 0 ||");
    expect(page).toContain("redSetCustomIds.length > 0");
    expect(page).toContain("<RotationEffortNote customIds={greenSetCustomIds}");
    expect(page).toContain("<RotationEffortNote customIds={redSetCustomIds}");
    expect(page).not.toContain("A custom model ID runs at this seat&apos;s stored reasoning setting.");
    // The note's text is the unit-tested rotationEffortNoteCopy (test/strategy-seat-mode.test.ts),
    // and the old claim about every catalog model of the set is gone (strategy-ui-v3).
    expect(page).toContain("{rotationEffortNoteCopy(customIds, effortLabel)}");
    expect(page).not.toContain("each catalog model of the set");
  });

  it("shows the Red set note when every member that can run is the Green Team's model", () => {
    expect(page).toContain("redSharesGreen={redSharesGreen}");
    expect(page).toContain("const redSharesGreen = redSetSharesGreenLine(");
  });

  it("saves the draw mode per seat and passes it to the checklist", () => {
    expect(page).toContain("savePolicy({ llmRotationMode: next }");
    expect(page).toContain("savePolicy({ redTeamRotationMode: next }");
    expect(page).toContain("mode={greenRotationMode}");
    expect(page).toContain("onModeChange={commitRedRotationMode}");
  });

  it("no longer says a set falls back to the whole pool or that picks follow a 2x rotation-history weight", () => {
    for (const source of [page, checklist]) {
      expect(source).not.toContain("falls back to the whole pool");
      expect(source).not.toContain("2x pick weight");
      expect(source).not.toContain("recent rotation history");
      // Lead decision D2: a set never leaves the set because none of it is available.
      expect(source).not.toContain("unless none of the set is available");
      // ui-copy-intent-14 item 8: the old rotation wording.
      expect(source).not.toContain("rotation models not saved");
    }
    expect(checklist).toContain("another model of this set is tried");
    expect(page).not.toContain("gpt-5.4-mini, claude-sonnet-5");
  });

  it("has one helper sentence for each draw mode", () => {
    expect(Object.keys(MODEL_SET_MODE_HELP).sort()).toEqual(["random", "thin-history"]);
    for (const help of Object.values(MODEL_SET_MODE_HELP)) {
      expect(help.endsWith(".")).toBe(true);
      // One sentence: a single full stop, at the end.
      expect(help.indexOf(".")).toBe(help.length - 1);
    }
    // ST-4692 merge (R7): the methods are named "Equal odds" and "Favor less-used models", the
    // names main's live pool settings use (were "Random" and "Favor Thin History").
    expect(MODEL_SET_MODE_HELP.random.startsWith("Equal odds:")).toBe(true);
    expect(MODEL_SET_MODE_HELP["thin-history"].startsWith("Favor less-used models:")).toBe(true);
  });
});
