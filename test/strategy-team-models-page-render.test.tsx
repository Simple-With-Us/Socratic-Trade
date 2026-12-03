import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DashboardSnapshot } from "../app/dashboard-types";
import type { TradingPolicy } from "../src/lib/types";
import { strategyPageSnapshot } from "./helpers/strategy-page-snapshot";
import StrategyPage from "../app/console/strategy/page";
import { ConsoleStore, initialConsoleState } from "../app/console/lib/console-store";
import { ConsoleStoreContext } from "../app/console/lib/useConsoleData";
import { MODEL_SET_ORDER_SENTENCE } from "../src/lib/model-set-labels";

// ST-4692, owner rulings 3, 4 and 5 (Dec 2, 2026): the Strategy page rendered with a real console
// store, in each state a team can be in, so what the owner SEES is checked (not only the source):
// one "Green Model(s)" / "Red Model(s)" field per team, the pick method only for two or more models
// with "Favor less-used models" pressed when nothing is saved, both fallback lists editable, and no
// "seat", "mode", "rotation", "thin history" or "Model Set" in any visible text, aria-label or title.
const FORBIDDEN = /\b(seat|seats|mode|modes|thin history|thin-history|sentinel|rotation|rotating|rotate|model set|single model)\b/i;

function snapshotWith(policy: Partial<TradingPolicy>): DashboardSnapshot {
  return strategyPageSnapshot(policy);
}

function renderPage(policy: Partial<TradingPolicy>): string {
  const store = new ConsoleStore({ ...initialConsoleState(), snapshot: snapshotWith(policy) });
  return renderToStaticMarkup(
    <ConsoleStoreContext.Provider value={store}>
      <StrategyPage />
    </ConsoleStoreContext.Provider>
  )
    .split("&#x27;")
    .join("'");
}

/** The Models card only (the rest of the page is other features), as visible text plus the
 *  aria-label, title and placeholder attributes. */
function modelsCardText(html: string): string {
  const start = html.indexOf('id="models"');
  const end = html.indexOf('id="instructions"');
  const card = html.slice(start, end > start ? end : undefined);
  const attrs = [...card.matchAll(/(?:aria-label|title|placeholder)="([^"]*)"/g)].map((match) => match[1]);
  return [...attrs, card.replace(/<[^>]*>/g, " ")].join(" ");
}

describe("Strategy page Models card, rendered", () => {
  it("one model per team: two fields titled Green Model(s) and Red Model(s), no switch, both fallback lists", () => {
    const html = renderPage({ llmModel: "gpt-6.1-sol", redTeamLlmModel: "claude-sonnet-latest", llmFallbackModels: ["gemini-4-neon"] });
    const text = modelsCardText(html);
    expect(text).toContain("Green Model(s)");
    expect(text).toContain("Red Model(s)");
    expect(text).toContain("Add Another Model");
    expect(text).toContain("Green Team Fallback Models");
    expect(text).toContain("Red Team Fallback Models");
    // CHANGED (ST-4692 final review, console-ui-5): was "Models already chosen above are tried
    // first, so listing them here adds nothing.", which is wrong for a team holding one model.
    expect(text).toContain("With two or more models chosen above, listing one of them here adds nothing, because it is tried first.");
    expect(text).toContain("same model line as the Green proposal is skipped");
    // One model: no pick-method control.
    expect(text).not.toContain("Favor less-used models");
    expect(text).not.toMatch(FORBIDDEN);
  });

  it("two or more models with no method saved: the checklist, the order sentence, and Favor less-used models pressed", () => {
    const html = renderPage({
      llmModel: "__rotate__",
      llmRotationModels: ["gpt-6.1-sol", "gemini-4-neon"],
      redTeamLlmModel: "__rotate__",
      redTeamRotationModels: ["claude-sonnet-latest", "custom:my-lab/x"]
    });
    const text = modelsCardText(html);
    expect(text).toContain(MODEL_SET_ORDER_SENTENCE);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Favor less-used models</);
    // A hand-typed id is shown without its stored marker.
    expect(text).toContain("my-lab/x (added by hand");
    expect(text).not.toContain("custom:my-lab");
    expect(text).not.toMatch(FORBIDDEN);
  });

  it("a saved Equal odds is shown pressed, and every offered model says what it does", () => {
    const html = renderPage({ llmModel: "__rotate__", llmRotationModels: [], llmRotationMode: "random", redTeamLlmModel: "" });
    const text = modelsCardText(html);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Equal odds</);
    expect(text).toContain("Each run picks from every offered model");
    // Red unset: the honest warning, in the new words.
    expect(text).toContain("No Red model chosen");
    expect(text).not.toMatch(FORBIDDEN);
  });

  it("names a Red fallback on the Green model's line, and a fallback that repeats a chosen model", () => {
    const html = renderPage({
      llmModel: "gpt-6.1-sol",
      redTeamLlmModel: "claude-sonnet-latest",
      redTeamFallbackModels: ["openai/gpt-6.1-sol", "gemini-4-neon"],
      llmFallbackModels: ["gpt-6.1-sol"]
    });
    const text = modelsCardText(html);
    expect(text).toContain("openai/gpt-6.1-sol is on the same model line as a Green model");
    // CHANGED (ST-4692 final review, console-ui-5): Green holds one model, so its named list runs
    // as stored and the entry is a second call to that model after it fails, not nothing.  Was
    // "gpt-6.1-sol is already chosen above, so listing it here adds nothing."
    expect(text).toContain("gpt-6.1-sol is the model chosen above, so a run calls it again after it fails.");
    expect(text).not.toContain("so listing it here adds nothing");
    expect(text).not.toMatch(FORBIDDEN);
  });

  it("a one-model team with a list saved earlier says that list is not used", () => {
    const html = renderPage({ llmModel: "gpt-6.1-sol", llmRotationModels: ["gemini-4-neon", "mistral-medium-latest"], redTeamLlmModel: "gpt-6-luna" });
    const text = modelsCardText(html);
    expect(text).toContain("A list of 2 models saved earlier is not used while one model is chosen: gemini-4-neon, mistral-medium-latest.");
    expect(text).toContain("Use This List");
    expect(text).not.toMatch(FORBIDDEN);
  });
});
