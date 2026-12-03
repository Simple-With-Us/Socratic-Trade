import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DashboardSnapshot } from "../app/dashboard-types";
import type { TradingPolicy } from "../src/lib/types";
import { strategyPageSnapshot } from "./helpers/strategy-page-snapshot";
import StrategyPage from "../app/console/strategy/page";
import { ConsoleStore, initialConsoleState } from "../app/console/lib/console-store";
import { ConsoleStoreContext } from "../app/console/lib/useConsoleData";
import {
  RotationModelChecklist,
  chosenCountParts,
  customRotationModelLabel,
  overLongEntrySentence
} from "../app/console/strategy/rotation-models";
import { INITIAL_SEAT_MODE_STATE, chosenModelProblems, chosenModelsCanRunNote, seatModeView } from "../app/console/strategy/seat-mode";
import { modelIdSetMembers, rotationSetSelection, sameModelRepeatSentence } from "../src/lib/model-rotation-selection";

// ST-4692 final repair, round 2, the console tasks (Dec 2, 2026; owner ruling 1: "never silently
// ignore anything", and the same entry described with the same words everywhere).
//  - C-A: a team holding one model, with that model listed twice as a fallback, gets one sentence
//    that names it once and says it is called once for each listing, never "each model is tried
//    once" beside it.
//  - C-B: a chosen entry over 64 characters is named outside the collapsed Choose Models list, is
//    never counted as a chosen model, and its row never says "not a model ID".
//  - C-C: two entries a run serves as one model are named outside the list, and the count, the
//    model shown for a one-model list and the "can run" note agree with the run.
const GAP = "  ";
const SENTINEL = "__rotate__";
const LONG = `lab/${"m".repeat(61)}`;
const CUT = `${LONG.slice(0, 61)}...`;
const FORBIDDEN = /\b(seat|seats|mode|modes|thin history|thin-history|sentinel|rotation|rotating|rotate|model set|single model)\b/i;

function snapshotWith(policy: Partial<TradingPolicy>): DashboardSnapshot {
  return strategyPageSnapshot(policy);
}

/** Static markup with the apostrophe entity decoded, so copy compares as written. */
function render(element: Parameters<typeof renderToStaticMarkup>[0]): string {
  return renderToStaticMarkup(element).split("&#x27;").join("'");
}

/** Visible text plus the aria-label, title and placeholder attributes. */
function visibleText(html: string): string {
  const attrs = [...html.matchAll(/(?:aria-label|title|placeholder)="([^"]*)"/g)].map((match) => match[1]);
  return [...attrs, html.replace(/<[^>]*>/g, " ")].join(" ");
}

/** The Strategy page's Models card as visible text. */
function modelsCardText(policy: Partial<TradingPolicy>): string {
  const store = new ConsoleStore({ ...initialConsoleState(), snapshot: snapshotWith(policy) });
  const html = render(
    <ConsoleStoreContext.Provider value={store}>
      <StrategyPage />
    </ConsoleStoreContext.Provider>
  );
  const start = html.indexOf('id="models"');
  const end = html.indexOf('id="instructions"');
  return visibleText(html.slice(start, end > start ? end : undefined));
}

function checklist(value: string[], emptyNote?: string): string {
  return render(<RotationModelChecklist id="g" teamLabel="Green Model(s)" value={value} onChange={() => {}} status="idle" emptyNote={emptyNote} />);
}

/** True when `sentence` is in the markup before the collapsible Choose Models list opens. */
function outsideDisclosure(html: string, sentence: string): boolean {
  const at = html.indexOf(sentence);
  const details = html.indexOf("<details");
  return at >= 0 && details > at;
}

/** Red draws from two models in the Green cases, so only Green's copy is under test. */
const RED_LIST = { redTeamLlmModel: SENTINEL, redTeamRotationModels: ["claude-sonnet-latest", "gemini-4-neon"] };

describe("C-A: a team holding one model, with a fallback listed more than once", () => {
  it("Green: its own model listed twice gets one sentence, the id named once, and no 'tried once'", () => {
    const text = modelsCardText({ llmModel: "gpt-6.1-sol", redTeamLlmModel: "claude-sonnet-latest", llmFallbackModels: ["gpt-6.1-sol", "gpt-6.1-sol"] });
    expect(text).toContain(
      "gpt-6.1-sol is the model chosen above and is listed 2 times, so a run calls it again after it fails, once for each listing."
    );
    expect(text).not.toContain("gpt-6.1-sol, gpt-6.1-sol");
    expect(text).not.toContain("each model is tried once");
    // Said once: the repeat sentence leaves out the model the note above already covers.
    expect(text).not.toContain("gpt-6.1-sol is listed more than once");
    expect(text).not.toMatch(FORBIDDEN);
  });

  it("Red: the same for its one model", () => {
    const text = modelsCardText({
      llmModel: "gpt-6.1-sol",
      redTeamLlmModel: "claude-sonnet-latest",
      redTeamFallbackModels: ["claude-sonnet-latest", "gemini-4-neon", "claude-sonnet-latest"]
    });
    expect(text).toContain(
      "claude-sonnet-latest is the model chosen above and is listed 2 times, so a run calls it again after it fails, once for each listing."
    );
    expect(text).not.toContain("claude-sonnet-latest, claude-sonnet-latest");
    expect(text).not.toContain("each model is tried once");
  });

  it("two spellings of its own model: each named once, with how many times when more than once", () => {
    const text = modelsCardText({
      llmModel: "gpt-6.1-sol",
      redTeamLlmModel: "claude-sonnet-latest",
      llmFallbackModels: ["gpt-6.1-sol", "openai/gpt-6.1-sol", "gpt-6.1-sol"]
    });
    expect(text).toContain(
      "gpt-6.1-sol (listed 2 times), openai/gpt-6.1-sol each name the model chosen above, so a run calls that model again after it fails, once for each listing."
    );
    expect(text).not.toContain("each model is tried once");
  });

  it("the single listing keeps its sentence", () => {
    const text = modelsCardText({ llmModel: "gpt-6.1-sol", redTeamLlmModel: "claude-sonnet-latest", llmFallbackModels: ["gpt-6.1-sol"] });
    expect(text).toContain("gpt-6.1-sol is the model chosen above, so a run calls it again after it fails.");
  });

  it("another model listed twice: a run calls it once for each listing", () => {
    const text = modelsCardText({ llmModel: "gpt-6.1-sol", redTeamLlmModel: "claude-sonnet-latest", llmFallbackModels: ["gemini-4-neon", "gemini-4-neon"] });
    expect(text).toContain("gemini-4-neon is listed more than once: a run calls it once for each listing.");
    expect(text).not.toContain("each model is tried once");
  });

  it("a team drawing from two or more models keeps 'each model is tried once', and names a chosen model once", () => {
    const text = modelsCardText({
      llmModel: SENTINEL,
      llmRotationModels: ["gpt-6.1-sol", "gemini-4-neon"],
      llmFallbackModels: ["gemini-4-neon", "gemini-4-neon", "mistral-small-latest", "mistral-small-latest"],
      ...RED_LIST
    });
    expect(text).toContain("gemini-4-neon is already chosen above, so listing it here adds nothing.");
    expect(text).not.toContain("gemini-4-neon, gemini-4-neon");
    expect(text).toContain("gemini-4-neon, mistral-small-latest are listed more than once: each model is tried once.");
    expect(text).not.toContain("once for each listing");
  });

  it("Red Not Set: no run calls the list, so the repeat sentence promises nothing about calls", () => {
    const text = modelsCardText({ llmModel: "gpt-6.1-sol", redTeamFallbackModels: ["gemini-4-neon", "gemini-4-neon"] });
    expect(text).toContain("gemini-4-neon is listed more than once.");
    expect(text).not.toContain("gemini-4-neon is listed more than once:");
  });
});

describe("C-B: a chosen entry longer than 64 characters", () => {
  const sentence = `${CUT} is longer than 64 characters, so it is never used.${GAP}The next save leaves it out.`;

  it("one sentence per entry, the id without the marker and cut to 61 characters plus '...'", () => {
    expect(LONG.length).toBe(65);
    expect(overLongEntrySentence(LONG)).toBe(sentence);
    expect(overLongEntrySentence(`custom:${LONG}`)).toBe(sentence);
    // The row inside the list says the same thing, never "not a model ID".
    for (const entry of [LONG, `custom:${LONG}`]) {
      expect(customRotationModelLabel(entry)).toBe(`${CUT} (longer than 64 characters — never used; the next save leaves it out)`);
    }
  });

  it("the checklist names it outside the collapsed list, and it is not a chosen model", () => {
    for (const entry of [`custom:${LONG}`, LONG]) {
      const html = checklist(["gpt-6-luna", "gemini-4-neon", entry]);
      expect(outsideDisclosure(html, sentence)).toBe(true);
      expect(html).toContain(`2 models chosen (2 ticked).${GAP}`);
      expect(html).toContain(`${CUT} (longer than 64 characters — never used; the next save leaves it out)`);
      const text = visibleText(html);
      expect(text).not.toContain("not a model ID");
      expect(text).not.toContain("custom:");
      expect(text).not.toContain(LONG);
      expect(text).not.toMatch(FORBIDDEN);
    }
  });

  it("a list holding only that entry still names it", () => {
    const html = checklist([`custom:${LONG}`], "Nothing ticked here is a model a run can use.");
    expect(outsideDisclosure(html, sentence)).toBe(true);
    expect(html).toContain("Nothing ticked here is a model a run can use.");
  });

  it("the page: beside one other model the field shows that model in the select and names the entry", () => {
    const view = seatModeView({ model: SENTINEL, set: ["gpt-6-luna", LONG] }, INITIAL_SEAT_MODE_STATE);
    expect(view).toMatchObject({ mode: "single", onSet: true, draws: false, selectValue: "gpt-6-luna" });
    const text = modelsCardText({ llmModel: SENTINEL, llmRotationModels: ["gpt-6-luna", LONG], ...RED_LIST });
    expect(text).toContain(sentence);
    expect(text).not.toContain("not a model ID");
    expect(text).not.toMatch(FORBIDDEN);
  });

  it("the page: beside two other models it is named outside the list and not counted", () => {
    const text = modelsCardText({ llmModel: SENTINEL, llmRotationModels: ["gpt-6-luna", "gemini-4-neon", `custom:${LONG}`], ...RED_LIST });
    expect(text).toContain(sentence);
    expect(text).toContain("2 models chosen (2 ticked).");
    expect(text).toContain("Green Team: 2 chosen models (one per run).");
  });
});

describe("C-C: two entries a run serves as one model", () => {
  it("names the entry and the one served in its place, without the marker", () => {
    // ST-4692 r3 (W4): the shared function in src/lib/model-rotation-selection.ts, called with the
    // entry and the one served in its place (the same text as before for two different ids).
    expect(sameModelRepeatSentence("custom:openai/gpt-6-luna", "gpt-6-luna")).toBe(
      "openai/gpt-6-luna is the same model as gpt-6-luna, so a run uses it once."
    );
    expect(sameModelRepeatSentence("gpt-6-1-sol", "custom:gpt-6.1-sol")).toBe("gpt-6-1-sol is the same model as gpt-6.1-sol, so a run uses it once.");
    // The same model id twice (a bare id and its `custom:` copy): named once, never "X is the same
    // model as X".
    expect(sameModelRepeatSentence("custom:gpt-6-luna", "gpt-6-luna")).toBe("gpt-6-luna is listed more than once, so a run uses it once.");
  });

  it("the checklist: the sentence outside the list, the count the run agrees with, and the row says the same", () => {
    const html = checklist(["gpt-6-luna", "custom:openai/gpt-6-luna", "gemini-4-neon"]);
    expect(outsideDisclosure(html, "openai/gpt-6-luna is the same model as gpt-6-luna, so a run uses it once.")).toBe(true);
    expect(html).toContain(`2 models chosen (2 ticked).${GAP}`);
    expect(html).toContain("openai/gpt-6-luna (added by hand — the same model as gpt-6-luna, so a run uses it once)");
    expect(html).not.toContain("openai/gpt-6-luna (added by hand — served when its key resolves)");
    expect(visibleText(html)).not.toContain("custom:");
    expect(visibleText(html)).not.toMatch(FORBIDDEN);
  });

  it("two spellings served as typed: one is added by hand, the parts add up", () => {
    const html = checklist(["my-lab/model-a", "custom:other-lab/model-a", "gemini-4-neon"]);
    expect(outsideDisclosure(html, "other-lab/model-a is the same model as my-lab/model-a, so a run uses it once.")).toBe(true);
    expect(html).toContain(`2 models chosen (1 ticked, 1 added by hand).${GAP}`);
  });

  it("a one-model list: the select shows the model a run serves, and the entry left out is named", () => {
    const list = ["gpt-6-1-sol", "custom:gpt-6.1-sol"];
    // The run serves gpt-6.1-sol (the offered row), not the first stored spelling.
    expect(rotationSetSelection(list).catalog).toEqual(["gpt-6.1-sol"]);
    const view = seatModeView({ model: SENTINEL, set: list }, INITIAL_SEAT_MODE_STATE);
    expect(view).toMatchObject({ mode: "single", onSet: true, draws: false, selectValue: "gpt-6.1-sol" });
    const unmarked = seatModeView({ model: SENTINEL, set: ["gpt-6-1-sol", "gpt-6.1-sol"] }, INITIAL_SEAT_MODE_STATE);
    expect(unmarked.selectValue).toBe("gpt-6.1-sol");
    const text = modelsCardText({ llmModel: SENTINEL, llmRotationModels: list, ...RED_LIST });
    expect(text).toContain("gpt-6-1-sol is the same model as gpt-6.1-sol, so a run uses it once.");
    expect(text).not.toMatch(FORBIDDEN);
  });

  it("the count's parts always add up to the count a run agrees with", () => {
    const lists: string[][] = [
      ["gpt-6.1-sol", "custom:gpt-5.6-sol", "custom:my-lab/x", "muse-spark-1.3"],
      ["gpt-6-luna", "custom:gpt-6-luna"],
      ["custom:gpt-6-luna", "gpt-6-luna", " custom:openai/gpt-6-luna "],
      ["gpt-6-1-sol", "custom:gpt-6.1-sol"],
      ["gpt-5.6-sol", "gpt-5-6-sol"],
      ["gpt-5.6-sol", "gpt-5-6-sol", "custom:gpt-5.6-sol"],
      ["gpt-5.6-sol", "custom:gpt-5.6-sol"],
      ["gpt-6-luna", LONG, `custom:${LONG}`, "foo bar", SENTINEL, ""],
      ["my-lab/model-a", "custom:my-lab/model-a", "other-lab/model-a", "gemini-4-neon"],
      []
    ];
    for (const list of lists) {
      const parts = chosenCountParts(list);
      const label = JSON.stringify(list);
      expect(parts.chosen, label).toBe(modelIdSetMembers(list).length);
      expect(parts.ticked + parts.byHand + parts.noLongerOffered, label).toBe(parts.chosen);
      for (const part of [parts.ticked, parts.byHand, parts.noLongerOffered]) expect(part, label).toBeGreaterThanOrEqual(0);
    }
    expect(chosenCountParts(["gpt-6.1-sol", "custom:gpt-5.6-sol", "custom:my-lab/x", "muse-spark-1.3"])).toEqual({
      chosen: 4,
      ticked: 1,
      byHand: 2,
      noLongerOffered: 1
    });
    expect(checklist(["gpt-5.6-sol", "gpt-6-luna"])).toContain(`2 models chosen (1 ticked, 1 no longer offered).${GAP}`);
  });
});

describe("C-C: the 'can run' note counts each model once", () => {
  it("a model and its repeat without a key, beside a model with one: a run skips it, never 'none can run'", () => {
    const list = ["gpt-6-luna", "custom:openai/gpt-6-luna", "gemini-4-neon"];
    const problems = chosenModelProblems(list, (model) => model === "gpt-6-luna");
    expect(problems).toEqual([{ model: "gpt-6-luna", why: "no key" }]);
    const note = chosenModelsCanRunNote({
      seat: "green",
      chosenCount: modelIdSetMembers(list).length,
      problems,
      keyStatusKnown: true,
      hasFallbacks: false
    });
    expect(note).toMatch(/^gpt-6-luna \(no key\): a run skips it and its record says so\./);
    expect(note).not.toContain("None of the chosen models can run");
  });

  it("names the model a run serves, once", () => {
    expect(chosenModelProblems(["gpt-6-1-sol", "custom:gpt-6.1-sol"], () => true)).toEqual([{ model: "gpt-6.1-sol", why: "no key" }]);
  });

  it("an entry over the length cap is never a problem, and a retired tick with its hand-typed copy is one model", () => {
    expect(chosenModelProblems(["gpt-6-luna", LONG], () => false)).toEqual([]);
    expect(chosenModelProblems(["gpt-5.6-sol", "custom:gpt-5.6-sol"], () => false)).toEqual([]);
    // A retired tick on its own is still named.
    expect(chosenModelProblems(["gpt-5.6-sol", "gemini-4-neon"], () => false)).toEqual([{ model: "gpt-5.6-sol", why: "no longer offered" }]);
  });

  it("two spellings of one retired row are one model (the count links them), so one problem", () => {
    const list = ["gpt-5.6-sol", "openai/gpt-5.6-sol", "gemini-4-neon"];
    expect(modelIdSetMembers(list)).toHaveLength(2);
    const problems = chosenModelProblems(list, () => false);
    expect(problems).toEqual([{ model: "gpt-5.6-sol", why: "no longer offered" }]);
    const note = chosenModelsCanRunNote({ seat: "green", chosenCount: 2, problems, keyStatusKnown: true, hasFallbacks: false });
    expect(note).not.toContain("None of the chosen models can run");
  });
});
