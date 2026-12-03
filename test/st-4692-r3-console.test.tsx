import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DashboardSnapshot } from "../app/dashboard-types";
import type { TradingPolicy } from "../src/lib/types";
import { strategyPageSnapshot } from "./helpers/strategy-page-snapshot";
import StrategyPage from "../app/console/strategy/page";
import { ConsoleStore, initialConsoleState } from "../app/console/lib/console-store";
import { ConsoleStoreContext } from "../app/console/lib/useConsoleData";
import { INITIAL_SEAT_MODE_STATE, seatModeReducer, seatModeView, setCustomModelIds } from "../app/console/strategy/seat-mode";

// ST-4692 r3, the Strategy page (owner ruling 1, Dec 2, 2026: "never silently ignore anything",
// and the same entry described with the same words everywhere).
//  - W5: a team drawing from every offered model walks its named fallback list as stored, so a
//    repeated entry is called once for each listing, as for a one-model team; only a team drawing
//    from chosen models (a stored one-member list too) tries each model once.
//  - W6: the reasoning note and the custom-model cost warning name only what a run serves as a
//    custom id, never a stored spelling the run leaves out as the same model as another entry; and
//    the one-model select shows (and a re-pick saves) the model the run serves.
const SENTINEL = "__rotate__";
const REPEATED = "mistral-small-latest";
const FALLBACKS = [REPEATED, REPEATED, "claude-haiku-latest"];

function snapshotWith(policy: Partial<TradingPolicy>): DashboardSnapshot {
  return strategyPageSnapshot(policy);
}

/** The Strategy page's Models card as visible text (apostrophe entity decoded). */
function modelsCardText(policy: Partial<TradingPolicy>): string {
  const store = new ConsoleStore({ ...initialConsoleState(), snapshot: snapshotWith(policy) });
  const html = renderToStaticMarkup(
    <ConsoleStoreContext.Provider value={store}>
      <StrategyPage />
    </ConsoleStoreContext.Provider>
  )
    .split("&#x27;")
    .join("'");
  const start = html.indexOf('id="models"');
  const end = html.indexOf('id="instructions"');
  return html.slice(start, end > start ? end : undefined).replace(/<[^>]*>/g, " ");
}

describe("W5: a repeated named fallback on a team drawing from every offered model", () => {
  it("Green: a run calls it once for each listing", () => {
    const text = modelsCardText({ llmModel: SENTINEL, llmRotationModels: [], llmFallbackModels: FALLBACKS, redTeamLlmModel: "claude-sonnet-latest" });
    expect(text).toContain(`${REPEATED} is listed more than once: a run calls it once for each listing.`);
    expect(text).not.toContain("each model is tried once");
    // No chosen model, so no "chosen above" note (the field's help line says "chosen above" too).
    expect(text).not.toContain("is already chosen above");
    expect(text).not.toContain("the model chosen above");
  });

  it("Red: a run calls it once for each listing", () => {
    const text = modelsCardText({ llmModel: "gpt-6.1-sol", redTeamLlmModel: SENTINEL, redTeamRotationModels: [], redTeamFallbackModels: FALLBACKS });
    expect(text).toContain(`${REPEATED} is listed more than once: a run calls it once for each listing.`);
    expect(text).not.toContain("each model is tried once");
  });

  it("a stored one-member list keeps 'each model is tried once' (its named tail is deduped)", () => {
    const text = modelsCardText({
      llmModel: SENTINEL,
      llmRotationModels: ["gpt-6.1-sol"],
      llmFallbackModels: FALLBACKS,
      redTeamLlmModel: "claude-sonnet-latest"
    });
    expect(text).toContain(`${REPEATED} is listed more than once: each model is tried once.`);
    expect(text).not.toContain("once for each listing");
  });
});

describe("W6: the Strategy page names what a run serves", () => {
  const PAIR = ["gpt-6-1-sol", "custom:gpt-6.1-sol", "gemini-4-neon"];

  it("setCustomModelIds lists only what a run serves as a custom id", () => {
    expect(setCustomModelIds(PAIR)).toEqual([]);
    expect(setCustomModelIds([...PAIR].reverse())).toEqual([]);
    expect(setCustomModelIds(["gpt-6-1-sol", "gpt-6.1-sol", "gemini-4-neon"])).toEqual([]);
    // A genuinely custom member is still named.
    expect(setCustomModelIds(["my-lab/model-z", "gemini-4-neon"])).toEqual(["my-lab/model-z"]);
    expect(setCustomModelIds(["custom:my-lab/model-z", "gemini-4-neon"])).toEqual(["my-lab/model-z"]);
  });

  for (const list of [PAIR, [...PAIR].reverse()]) {
    it(`${JSON.stringify(list)}: no reasoning note and no custom-model warning for the spelling a run leaves out`, () => {
      const text = modelsCardText({ llmModel: SENTINEL, llmRotationModels: list, redTeamLlmModel: "claude-sonnet-latest" });
      expect(text).not.toContain("is not in the catalog");
      expect(text).not.toContain("Custom model selected");
      expect(text).toContain("gpt-6-1-sol is the same model as gpt-6.1-sol, so a run uses it once.");
    });
  }

  it("a genuinely custom member still shows both lines", () => {
    const text = modelsCardText({ llmModel: SENTINEL, llmRotationModels: ["my-lab/model-z", "gemini-4-neon"], redTeamLlmModel: "claude-sonnet-latest" });
    expect(text).toContain("my-lab/model-z is not in the catalog, so a run that picks it uses this team's stored reasoning setting");
    expect(text).toContain("Custom model selected");
  });

  it("a one-model list: the select shows the served model, and a re-pick saves it, never the typed twin", () => {
    for (const set of [
      ["gpt-6-1-sol", "custom:gpt-6.1-sol"],
      ["custom:gpt-6.1-sol", "gpt-6-1-sol"],
      ["custom:gpt-6-1-sol", "gpt-6.1-sol"],
      ["gpt-6-1-sol", "gpt-6.1-sol"],
      ["gpt-6.1-sol", "gpt-6-1-sol"]
    ]) {
      const saved = { model: SENTINEL, set };
      const view = seatModeView(saved, INITIAL_SEAT_MODE_STATE);
      expect(view, JSON.stringify(set)).toMatchObject({ mode: "single", onSet: true, selectValue: "gpt-6.1-sol" });
      // Leaving the select alone saves nothing; picking the value it shows saves the served model.
      const picked = seatModeReducer("green", saved, INITIAL_SEAT_MODE_STATE, { type: "pick-model", model: view.selectValue });
      expect(picked.patch, JSON.stringify(set)).toEqual({ llmModel: "gpt-6.1-sol", llmRotationModels: [] });
    }
    // The one-member change from the checklist saves the model the run serves too.
    const oneMember = seatModeReducer("green", { model: SENTINEL, set: ["gpt-6.1-sol", "gemini-4-neon"] }, INITIAL_SEAT_MODE_STATE, {
      type: "change-set",
      next: ["custom:gpt-6.1-sol", "gpt-6.1-sol"]
    });
    expect(oneMember.patch).toEqual({ llmModel: "gpt-6.1-sol", llmRotationModels: [] });
  });
});
