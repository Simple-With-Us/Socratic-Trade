import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MODEL_SET_MODE_HELP } from "../app/console/strategy/rotation-models";

// ST-4692, owner ruling 4 (Dec 2, 2026): "how about "Green Model(s)" or "Red Model(s)" instead of
// model set?"  The Strategy page shows one field per team.  The page has no render harness (it
// needs the console snapshot), so the wiring that must not regress is pinned on its source, the
// way the other console page tests do.  The transitions themselves (what each change saves) are
// pure and unit-tested in test/strategy-seat-mode.test.ts.
//
// CHANGED (owner rulings 3, 4 and 7): this file pinned the Single Model | Model Set switch
// ("label: \"Single Model\"", "<SeatModeControl ...>", SEAT_MODE_HELP), the hidden named
// fallback field (SetFailoverNote, "showFallbackField") and its "Model Set is on" notes.  The
// switch is gone (the count of chosen models decides), the fallback fields are always editable
// (ruling 7: they follow the chosen models), and no visible text says Model Set, seat or mode.
const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/** The source with comments removed, so the checks read only code and copy. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

describe("Strategy page: one Green Model(s) / Red Model(s) field per team", () => {
  const page = read("app/console/strategy/page.tsx");
  const code = withoutComments(page);
  const checklist = withoutComments(read("app/console/strategy/rotation-models.tsx"));

  it("has no Single Model | Model Set switch, and builds each team's field from the shared labels", () => {
    expect(page).not.toContain('label: "Single Model"');
    expect(page).not.toContain('label: "Model Set"');
    expect(page).not.toContain("SeatModeControl");
    expect(page).not.toContain("SEAT_MODE_HELP");
    expect(page).toContain('{teamModelsField("green")}');
    expect(page).toContain('{teamModelsField("red")}');
    expect(page).toContain("const label = MODEL_SET_TEAM_LABELS[seat];");
    // The draw marker is never an <option> in the one-model select.
    expect(page).not.toContain("<option\n          value={ROTATE_ALL_MODELS_ID}");
    expect(page).not.toContain("ROTATE_ALL_MODELS_LABEL");
    // One model: the select.  Two or more, every offered model, or Add Another Model: the checklist.
    expect(page).toContain('{view.mode === "single" && (');
    expect(page).toContain('{view.mode === "set" && (');
    expect(page).toContain('runSeatActionShowingRefusal(seat, { type: "add-another" })');
    expect(page).toContain('{view.committedModel.trim() ? "Add Another Model" : "Choose Several Models"}');
  });

  it("routes every change through the pure transition and says why a change was refused", () => {
    expect(page).toContain("const result = seatModeReducer(seat, saved, prev, action);");
    expect(page).toContain('runSeatAction("green", { type: "change-set", next })');
    expect(page).toContain('runSeatAction("red", { type: "change-set", next })');
    expect(page).toContain('runSeatActionShowingRefusal(seat, { type: "pick-model", model })');
    expect(page).toContain("{seatModeErrors[seat] && (");
    // A failed save restores the team's state from before the change.
    expect(page).toContain("onError: () => setSeatState(prev)");
  });

  it("keeps both named fallback lists editable whatever a team holds (owner ruling 7)", () => {
    expect(page).not.toContain("showFallbackField");
    expect(page).not.toContain("SetFailoverNote");
    expect(page).toContain('<Field label="Green Team Fallback Models" hint={FALLBACK_LIST_HELP} htmlFor="llm-fallback-models">');
    expect(page).toContain('label="Red Team Fallback Models"');
    expect(page).toContain("hint={`${FALLBACK_LIST_HELP}${SENTENCE_GAP}${RED_FALLBACK_LINE_NOTE}`}");
    // A fallback entry that names a chosen model, or has no key, is named under the list.
    // CHANGED (ST-4692 repair S10): the notes also get the stored list, so a blank entry, the old
    // marker, an id with a space or a repeat is named next to the field too (JSX now multi-line).
    expect(page).toContain("<FallbackListNotes\n              fallbacks={policy.llmFallbackModels ?? []}\n              chosen={greenView.chosen}");
    expect(page).toContain("stored={policy.llmFallbackModels ?? []}");
    expect(page).toContain("stored={policy.redTeamFallbackModels ?? []}");
    expect(page).toContain("fallbacks={policy.redTeamFallbackModels ?? []}\n              chosen={redView.chosen}");
    // Red names each fallback on a Green model's line (lead decision D1, inventory row 1).
    expect(page).toContain("sameLineAsGreen={redFallbacksOnGreenLines(policy.redTeamFallbackModels ?? [], {");
    // The stored list is never cleared by a team change.
    expect(page).not.toMatch(/FallbackModels: \[\]/);
  });

  it("shows the pick method only for two or more models, with the effective method when none is saved (ruling 5)", () => {
    expect(page).toContain("onMethodChange={view.draws ? (green ? commitGreenRotationMode : commitRedRotationMode) : undefined}");
    expect(page).toContain("localGreenRotationMode ?? effectiveModelSetMethod(policy.llmRotationMode)");
    expect(page).toContain("localRedRotationMode ?? effectiveModelSetMethod(policy.redTeamRotationMode)");
    expect(page).not.toContain('policy.llmRotationMode ?? "thin-history"');
    expect(page).toContain("savePolicy({ llmRotationMode: next }");
    expect(page).toContain("savePolicy({ redTeamRotationMode: next }");
  });

  it("decides the can-run notes and the No key mark from provider keys, never the offered catalog (ruling 7)", () => {
    expect(page).toContain("const keyStatus = useLlmProviderKeyStatus();");
    expect(page).toContain("keyStatusKnown: !keyStatus.failed");
    expect(page).toContain("noKey={(model) => modelHasNoKey(model, keyStatus.providers)}");
    // The old catalog-only claim ("each is no longer offered", "a Green run stops") is gone.
    expect(page).not.toContain("each is no longer offered");
    expect(page).not.toContain("The saved fallback models are not used.");
  });

  it("shows what a save left out next to the field it came from (ruling 1, droppedEntries)", () => {
    expect(page).toContain("const dropped = droppedModelEntriesFrom(saved);");
    expect(page).toContain("saver.save(() => savePolicyReporting(body), {");
    expect(page).toContain("autoSaveFallback.save(() => savePolicyReporting({ llmFallbackModels: array }), {");
    expect(page).toContain("autoSaveRedTeamFallback.save(() => savePolicyReporting({ redTeamFallbackModels: array }), {");
    // CHANGED (ST-4692 repair web-13): each notice's Dismiss button gets an accessible name that
    // starts with its visible text and names the field, so the JSX is now multi-line.
    expect(page).toContain("sentences={droppedNotices[listField]}");
    expect(page).toContain("sentences={droppedNotices.llmFallbackModels}");
    expect(page).toContain("sentences={droppedNotices.redTeamFallbackModels}");
    expect(page).toContain("sentences={droppedNotices.other}");
    expect(page).toContain('dismissLabel="Dismiss: Green Team Fallback Models left out when saving"');
    expect(page).toContain("Left Out When Saving");
  });

  it("names every save failure in plain words (ruling 3: no mode or set in toast titles)", () => {
    expect(page).toContain("errorTitle: modelSaveErrorTitle(seat)");
    expect(page).toContain('errorTitle: methodSaveErrorTitle("green")');
    expect(page).toContain('errorTitle: methodSaveErrorTitle("red")');
    expect(page).toContain('errorTitle: "Green Team Fallback Models Not Saved"');
    expect(page).toContain('errorTitle: "Red Team Fallback Models Not Saved"');
    expect(page).not.toMatch(/set mode not saved/i);
    expect(page).not.toMatch(/model set not saved/i);
    for (const title of [...page.matchAll(/errorTitle: "([^"]+)"/g)].map((match) => match[1])) {
      expect(title).not.toMatch(/\b(mode|set|seat|rotation)\b/i);
    }
  });

  it("has no Model Set, seat, mode or rotation wording in any copy on the page or the checklist", () => {
    for (const source of [code, checklist]) {
      expect(source).not.toMatch(/Model Set/);
      expect(source).not.toMatch(/Single Model/);
      expect(source).not.toMatch(/\b(this|the|each|both) (team )?seats?\b/i);
      expect(source).not.toMatch(/rotating seat|seats rotate|Rotating Models/);
      expect(source).not.toContain("models of the set");
      expect(source).not.toContain("falls back to the whole pool");
      expect(source).not.toContain("2x pick weight");
      expect(source).not.toContain("recent rotation history");
      expect(source).not.toContain("unless none of the set is available");
      expect(source).not.toContain("rotation models not saved");
    }
    // Copy that once said "No Reviewer model set" (it reads as "Model Set").
    expect(code).not.toMatch(/model set\b/i);
  });

  it("raises the custom-cost notice and the stored-effort note for custom ids in a team's list", () => {
    expect(page).toContain("greenSetCustomIds.length > 0 ||");
    expect(page).toContain("redSetCustomIds.length > 0");
    expect(page).toContain("<RotationEffortNote customIds={greenSetCustomIds}");
    expect(page).toContain("<RotationEffortNote customIds={redSetCustomIds}");
    expect(page).toContain("{rotationEffortNoteCopy(customIds, effortLabel)}");
    expect(page).not.toContain("each catalog model of the set");
  });

  it("shows the Red note when every Red model that can run is the Green Team's model", () => {
    expect(page).toContain("<SeatSetNotes redSharesGreen={redSharesGreen} />");
    expect(page).toContain("const redSharesGreen = redSetSharesGreenLine(");
  });

  it("has one helper sentence for each pick method, and the history help says all time", () => {
    expect(Object.keys(MODEL_SET_MODE_HELP).sort()).toEqual(["random", "thin-history"]);
    for (const help of Object.values(MODEL_SET_MODE_HELP)) {
      expect(help.endsWith(".")).toBe(true);
      // One sentence: a single full stop, at the end.
      expect(help.indexOf(".")).toBe(help.length - 1);
    }
    expect(MODEL_SET_MODE_HELP.random.startsWith("Equal odds:")).toBe(true);
    expect(MODEL_SET_MODE_HELP["thin-history"].startsWith("Favor less-used models:")).toBe(true);
    // Owner ruling 2 ("want all of ST's history"): this team's answered calls, all time.
    expect(MODEL_SET_MODE_HELP["thin-history"]).toContain("counting this team's answered calls over all time");
  });
});
