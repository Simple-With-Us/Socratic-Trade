import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DashboardSnapshot } from "../app/dashboard-types";
import type { TradingPolicy } from "../src/lib/types";
import { strategyPageSnapshot } from "./helpers/strategy-page-snapshot";
import StrategyPage from "../app/console/strategy/page";
import { ConsoleStore, initialConsoleState } from "../app/console/lib/console-store";
import { ConsoleStoreContext } from "../app/console/lib/useConsoleData";
import { customRotationModelLabel, notModelIdsSentence } from "../app/console/strategy/rotation-models";
import {
  INITIAL_SEAT_MODE_STATE,
  noUsableModelHelp,
  seatModeReducer,
  seatModeView,
  teamFieldHelp
} from "../app/console/strategy/seat-mode";

// ST-4692 final review, the console findings (Dec 2, 2026; owner ruling 1: "never silently ignore
// anything").  Each case renders the Strategy page with a real console store, so what the owner
// SEES is checked, or checks the pure field state the page is built from.
//  - console-ui-2: "Yes, Use Every Offered Model" goes through the refusal-showing path.
//  - console-ui-4: a saved list with no model a run can use is never shown as every offered model,
//    its entries are named, and the help line and the summary agree.
//  - console-ui-5: a fallback naming a team's one model is a second call, not nothing.
//  - console-ui-6: a list saved earlier on a team with no model never says one model is chosen.
//  - console-ui-8: the Models summary joins its sentences with the sentence gap.
//  - settings-contract-2 (page note): a stored fallback over 64 characters gets its own sentence.
const GAP = "  ";
const SENTINEL = "__rotate__";
const RETIRED = "muse-spark-1.3";
const FORBIDDEN = /\b(seat|seats|mode|modes|thin history|thin-history|sentinel|rotation|rotating|rotate|model set|single model)\b/i;

function snapshotWith(policy: Partial<TradingPolicy>): DashboardSnapshot {
  return strategyPageSnapshot(policy);
}

/** The Models card as visible text plus its aria-label, title and placeholder attributes. */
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
  const card = html.slice(start, end > start ? end : undefined);
  const attrs = [...card.matchAll(/(?:aria-label|title|placeholder)="([^"]*)"/g)].map((match) => match[1]);
  return [...attrs, card.replace(/<[^>]*>/g, " ")].join(" ");
}

/** Red draws from two models in every page case below, so only Green's copy is under test. */
const RED_LIST = { redTeamLlmModel: SENTINEL, redTeamRotationModels: ["claude-sonnet-latest", "gemini-4-neon"] };

describe("console-ui-4: a saved list with no model a run can use", () => {
  it("field state: such a list is neither every offered model nor one model, and the shortcut counts model ids", () => {
    const badOnly = seatModeView({ model: SENTINEL, set: ["bad id"] }, INITIAL_SEAT_MODE_STATE);
    expect(badOnly).toMatchObject({ mode: "set", everyOfferedModel: false, draws: false, holdsNoUsableModel: true, selectValue: "" });
    const retiredOnly = seatModeView({ model: SENTINEL, set: [RETIRED] }, INITIAL_SEAT_MODE_STATE);
    expect(retiredOnly).toMatchObject({ mode: "set", everyOfferedModel: false, holdsNoUsableModel: true });
    // A list holding only the old marker really draws from every offered model (the runner's
    // isConfiguredModelSet is false for it), so it keeps that state.
    const markerOnly = seatModeView({ model: SENTINEL, set: [SENTINEL] }, INITIAL_SEAT_MODE_STATE);
    expect(markerOnly).toMatchObject({ everyOfferedModel: true, holdsNoUsableModel: false });
    // ["bad id", A]: one model id, so A is shown in the select (was "Not Set" with a checklist of
    // nothing); the page names "bad id" beside it.
    const badAndOne = seatModeView({ model: SENTINEL, set: ["bad id", "gemini-4-neon"] }, INITIAL_SEAT_MODE_STATE);
    expect(badAndOne).toMatchObject({ mode: "single", onSet: true, selectValue: "gemini-4-neon", holdsNoUsableModel: false });
    // A retired tick still counts as an entry, so [R1, A] keeps the checklist that shows R1.
    const retiredAndOne = seatModeView({ model: SENTINEL, set: [RETIRED, "gpt-6.1-sol"] }, INITIAL_SEAT_MODE_STATE);
    expect(retiredAndOne).toMatchObject({ mode: "set", draws: true, holdsNoUsableModel: false });
  });

  it("help line: says a run starts at the fallback models, never 'One model serves every run'", () => {
    const badOnly = seatModeView({ model: SENTINEL, set: ["bad id"] }, INITIAL_SEAT_MODE_STATE);
    expect(teamFieldHelp("green", badOnly)).toBe(noUsableModelHelp("green"));
    expect(teamFieldHelp("red", badOnly)).toBe(noUsableModelHelp("red"));
    expect(noUsableModelHelp("green")).toBe(
      `Nothing saved here is a model a run can use, so a run starts at the fallback models below.${GAP}If none are listed, or none of those can run either, the run stops with a message that names them.`
    );
    expect(noUsableModelHelp("red")).toContain("every risk-adding opening waits for your approval");
    for (const seat of ["green", "red"] as const) {
      expect(noUsableModelHelp(seat)).not.toMatch(FORBIDDEN);
      expect(teamFieldHelp(seat, badOnly)).not.toContain("One model serves every run");
    }
  });

  it("page: names the entry, never says every offered model, and the summary agrees with the help line", () => {
    const text = modelsCardText({ llmModel: SENTINEL, llmRotationModels: ["bad id"], ...RED_LIST });
    expect(text).toContain(notModelIdsSentence(["bad id"]));
    expect(text).toContain(noUsableModelHelp("green"));
    expect(text).toContain(`Nothing ticked here is a model a run can use.${GAP}Tick the models this team may use.`);
    expect(text).not.toContain("draws from every offered model");
    expect(text).not.toContain("One model serves every run");
    expect(text).toContain(`Green Team: a saved list with no model a run can use.${GAP}Red Team:`);
    expect(text).not.toContain("Green Team: Not Set");
    expect(text).not.toMatch(FORBIDDEN);
  });

  it("page: a retired-only list gets the same help line and summary, not 'Not Set'", () => {
    const text = modelsCardText({ llmModel: SENTINEL, llmRotationModels: [RETIRED], ...RED_LIST });
    expect(text).toContain(noUsableModelHelp("green"));
    expect(text).toContain("Green Team: a saved list with no model a run can use.");
    expect(text).not.toContain("One model serves every run");
    expect(text).not.toMatch(FORBIDDEN);
  });

  it("page: a one-model list with an entry that is not a model id names that entry beside the select", () => {
    const text = modelsCardText({ llmModel: SENTINEL, llmRotationModels: ["bad id", "gemini-4-neon"], ...RED_LIST });
    expect(text).toContain(notModelIdsSentence(["bad id"]));
    expect(text).toContain("Green Team: Google.");
    expect(text).not.toMatch(FORBIDDEN);
  });

  it("page: a list holding only the old marker draws from every offered model and names the marker", () => {
    const text = modelsCardText({ llmModel: SENTINEL, llmRotationModels: [SENTINEL], ...RED_LIST });
    expect(text).toContain("draws from every offered model");
    expect(text).toContain(notModelIdsSentence([SENTINEL]));
    expect(text).toContain("an old setting");
    expect(text).not.toMatch(FORBIDDEN);
  });
});

describe("console-ui-5: a fallback that names a chosen model", () => {
  it("one Red model: the named entry is called again after it fails", () => {
    const text = modelsCardText({
      llmModel: "gpt-6.1-sol",
      redTeamLlmModel: "claude-sonnet-latest",
      redTeamFallbackModels: ["claude-sonnet-latest", "gemini-4-neon"]
    });
    expect(text).toContain("claude-sonnet-latest is the model chosen above, so a run calls it again after it fails.");
    expect(text).not.toContain("claude-sonnet-latest is already chosen above");
    expect(text).not.toMatch(FORBIDDEN);
  });

  it("a team drawing from two or more models: listing a chosen model adds nothing", () => {
    const text = modelsCardText({
      llmModel: SENTINEL,
      llmRotationModels: ["gpt-6.1-sol", "gemini-4-neon"],
      llmFallbackModels: ["gemini-4-neon", "mistral-small-latest"],
      ...RED_LIST
    });
    expect(text).toContain("gemini-4-neon is already chosen above, so listing it here adds nothing.");
    expect(text).not.toContain("so a run calls it again after it fails");
  });

  it("a one-model list saved before one model was saved as the team's model runs through the list, so it adds nothing", () => {
    const text = modelsCardText({
      llmModel: SENTINEL,
      llmRotationModels: ["gpt-6.1-sol"],
      llmFallbackModels: ["gpt-6.1-sol"],
      ...RED_LIST
    });
    expect(text).toContain("gpt-6.1-sol is already chosen above, so listing it here adds nothing.");
  });
});

describe("console-ui-6: a list saved earlier on a team with no model", () => {
  it("Red Not Set: says the Red Team is Not Set, never that one model is chosen", () => {
    const text = modelsCardText({ llmModel: "gpt-6.1-sol", redTeamRotationModels: ["gpt-6-astra", "gemini-4-neon"] });
    expect(text).toContain(
      `A list of 2 models saved earlier is not used while the Red Team is Not Set: gpt-6-astra, gemini-4-neon.${GAP}Choosing two or more models replaces it.`
    );
    expect(text).not.toContain("is not used while one model is chosen");
    expect(text).not.toMatch(FORBIDDEN);
  });

  it("Green with no model: says no model is chosen", () => {
    const text = modelsCardText({ llmModel: "", llmRotationModels: ["gemini-4-neon", "mistral-medium-latest"], redTeamLlmModel: "gpt-6-luna" });
    expect(text).toContain("A list of 2 models saved earlier is not used while no model is chosen: gemini-4-neon, mistral-medium-latest.");
    expect(text).not.toContain("is not used while one model is chosen");
  });
});

describe("console-ui-8: the Models summary line", () => {
  it("joins its sentences with the sentence gap (U+00A0 then a space)", () => {
    const text = modelsCardText({ llmModel: "gpt-6.1-sol", redTeamLlmModel: "claude-sonnet-latest" });
    expect(text).toContain(`Green Team: OpenAI.${GAP}Red Team: Anthropic.${GAP}`);
    expect(text).not.toContain("Green Team: OpenAI. Red Team:");
  });
});

describe("settings-contract-2: a stored fallback entry over 64 characters", () => {
  it("gets its own sentence with the id cut to 64 characters, never 'not a model ID'", () => {
    const long = `some-lab/${"m".repeat(61)}`;
    expect(long.length).toBe(70);
    const cut = `${long.slice(0, 61)}...`;
    const text = modelsCardText({ llmModel: "gpt-6.1-sol", redTeamLlmModel: "claude-sonnet-latest", llmFallbackModels: [long, "gemini-4-neon"] });
    expect(text).toContain(`${cut} is longer than 64 characters.${GAP}Runs still use it, but the next save of this list leaves it out.`);
    expect(text).not.toContain(`${cut} is not a model ID`);
    expect(text).not.toContain(long);
  });

  it("a chosen entry over 64 characters is never labelled as served (a run ignores it)", () => {
    const long = `my-lab/${"q".repeat(63)}`;
    const cut = `${long.slice(0, 61)}...`;
    for (const entry of [long, `custom:${long}`]) {
      const label = customRotationModelLabel(entry);
      expect(label).toBe(`${cut} (longer than 64 characters — never used; the next save leaves it out)`);
      expect(label).not.toContain("served when its key resolves");
    }
    // A run serves none of it, so the team holds no model a run can use.
    expect(seatModeView({ model: SENTINEL, set: [long] }, INITIAL_SEAT_MODE_STATE).holdsNoUsableModel).toBe(true);
  });

  it("an over-long entry that is also not a model id keeps the not-a-model sentence, cut to 64 characters", () => {
    const long = `bad id ${"x".repeat(70)}`;
    const cut = `${long.slice(0, 61)}...`;
    const text = modelsCardText({ llmModel: "gpt-6.1-sol", redTeamLlmModel: "claude-sonnet-latest", redTeamFallbackModels: [long] });
    expect(text).toContain(`${cut} is not a model ID: never used; the next save leaves it out.`);
    expect(text).not.toContain("is longer than 64 characters");
  });
});

describe("console-ui-2: Yes, Use Every Offered Model never does nothing silently", () => {
  it("the confirm saves the team model, so a save in flight refuses it", () => {
    const saved = { model: "gpt-6.1-sol", set: [] };
    const asked = seatModeReducer("green", saved, INITIAL_SEAT_MODE_STATE, { type: "request-every-model" });
    const confirmed = seatModeReducer("green", saved, asked.state, { type: "confirm-every-model" });
    expect(confirmed.patch).toMatchObject({ llmModel: SENTINEL, llmRotationModels: [] });
  });

  it("the page routes the confirm through the refusal-showing path, so the refusal renders under the team's field", () => {
    const page = readFileSync(new URL("../app/console/strategy/page.tsx", import.meta.url), "utf8");
    expect(page).toContain('onConfirm: () => runSeatActionShowingRefusal(seat, { type: "confirm-every-model" })');
    expect(page).not.toContain('void runSeatAction(seat, { type: "confirm-every-model" })');
    expect(page).toContain('if (touchesModel && autoSaveModels.saving) return "Wait for the last model change to save, then try again.";');
  });
});
