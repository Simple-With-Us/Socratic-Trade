import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ModelNotesList } from "../app/console/components/model-notes";
import {
  droppedEntriesForOtherFields,
  droppedEntriesMoreFrom,
  droppedEntrySentencesFor,
  droppedModelEntriesFrom,
  fallbackDraftMatches,
  listAfterDroppedSave
} from "../app/console/lib/dropped-model-entries";
import { modelHasNoKey, parseProviderKeyStatus, strategyModelKeyState } from "../app/console/lib/model-credentials";
import { linkedProposalModelSelection, proposalModelNotes, runSummaryModelNotes, seatModelNoteLines } from "../app/console/lib/model-notes";
import type { SeatModelSelection } from "../src/lib/types";

// ST-4692 (owner, Dec 2, 2026: "never silently ignore anything for every single part of the app,
// I hate it when things are silently ignored").  Every skip a run records on a team's receipt is
// shown where the owner looks: the "Model Notes" list on the approval card and the decision page,
// a row in the home evidence, and the run-level usage-budget note on the strategy run list.  Plain
// words only (owner ruling 3).
const FORBIDDEN = /\b(seat|seats|mode|modes|thin history|thin-history|sentinel|rotation|rotating|model set)\b/i;
const GAP = "  ";
const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const fullRed: SeatModelSelection = {
  mode: "set-thin-history",
  servedFrom: "named-fallback",
  unservableMembers: [
    { model: "claude-opus-latest", reason: "no API key" },
    { model: "gpt-6.1-sol", reason: "same model line as the proposer" }
  ],
  coolingMembers: ["minimax-m3.1-flash"],
  demotedForFailures: ["gemini-4-neon"],
  historyUnavailable: true,
  skippedFallbacks: [
    { model: "gpt-6.1-sol", reason: "same model line as the proposer" },
    { model: "(blank)", reason: "blank entry, not a model" }
  ],
  setTruncated: true
};

describe("Model Notes lines (one team's receipt)", () => {
  // CHANGED (ST-4692 repair S6): a chosen model left out by a rule (the proposer's line) could
  // run, so it is listed as "left out", not under "could not run".
  it("says every recorded skip in plain words, in a fixed order", () => {
    expect(seatModelNoteLines(fullRed)).toEqual([
      "Served by one of the fallback models, not one of the chosen models.",
      "Chosen models that could not run: claude-opus-latest (no API key).",
      "Chosen models left out: gpt-6.1-sol (same model line as the proposer).",
      "Left out of the pick while paused after an access error: minimax-m3.1-flash.",
      "Given lower odds after repeated failures: gemini-4-neon.",
      "History could not be read; equal odds were used.",
      "Fallback models skipped: gpt-6.1-sol (same model line as the proposer), (blank) (blank entry, not a model).",
      "Some entries were left off this record to keep it short."
    ]);
    for (const line of seatModelNoteLines(fullRed)) expect(line).not.toMatch(FORBIDDEN);
  });

  // CHANGED (ST-4692 repair S4): the pick drew from the paused models, but the failover after it
  // skips paused models, so the line no longer says they were all used.
  it("says when every chosen model was paused and the pick drew from them anyway", () => {
    expect(seatModelNoteLines({ mode: "set-random", coolingMembers: ["a-1", "b-2"], coolingFailOpen: true })).toEqual([
      "Every chosen model was paused after an access error, so the pick drew from them anyway: a-1, b-2."
    ]);
  });

  it("files chain notes by what they are: moved fallbacks, budget exceptions, the per-run limit (ST-4692 repair S5, S6, F1, F5)", () => {
    expect(
      seatModelNoteLines({
        mode: "set-thin-history",
        unservableMembers: [
          { model: "m-13", reason: "not tried: a run tries at most 12 other chosen models" },
          { model: "k-1", reason: "provider paused after a rate or quota error" }
        ],
        skippedFallbacks: [
          { model: "gpt-6-luna", reason: "tried after the other fallbacks: same model line the Red Team reviews with" },
          { model: "claude-haiku-latest", reason: "budget downgrade not used: same model line as the proposer" },
          { model: "x-1", reason: "listed more than once" }
        ]
      })
    ).toEqual([
      "Chosen models that could not run: k-1 (provider paused after a rate or quota error).",
      "Chosen models left out: m-13 (not tried: a run tries at most 12 other chosen models).",
      "Usage budget: the cheaper reviewer claude-haiku-latest did not review this trade (same model line as the proposer).",
      "Fallback models tried after the ones listed below them, because they are on the model line the Red Team reviews with: gpt-6-luna.",
      "Fallback models skipped: x-1 (listed more than once)."
    ]);
  });

  it("does not claim lower odds under Equal odds, where every model has the same chance", () => {
    expect(seatModelNoteLines({ mode: "set-random", demotedForFailures: ["gemini-4-neon"] })).toEqual([
      "Failed twice or more in a row recently (Equal odds gives every model the same chance): gemini-4-neon."
    ]);
  });

  it("says nothing for a chosen model that served, a single model, or no receipt", () => {
    expect(seatModelNoteLines({ mode: "set-random", servedFrom: "chosen" })).toEqual([]);
    expect(seatModelNoteLines({ mode: "single" })).toEqual([]);
    expect(seatModelNoteLines(undefined)).toEqual([]);
    // The unavailable sentence is shown by the Red card and the run failure, not repeated here.
    expect(seatModelNoteLines({ mode: "set-random", unavailable: { reason: "only_proposer", message: "x" } })).toEqual([]);
  });

  it("skips malformed stored items instead of showing a broken line", () => {
    expect(
      seatModelNoteLines({
        mode: "set-random",
        unservableMembers: [{ model: 7 }, null, { model: "kimi-latest" }],
        coolingMembers: [3, " "],
        skippedFallbacks: "junk"
      })
    ).toEqual(["Chosen models that could not run: kimi-latest (no reason recorded)."]);
  });

  // ST-4692 final review (console-ui-3): a stored chosen entry that is not a model is not a model
  // that could not run; it is listed as left out, in the Strategy page's words, and the raw old
  // marker never reaches the screen (also on a receipt stamped before the fix).
  it("lists stored entries that are not models under left out, and never shows the raw old marker", async () => {
    const { LLM_MODEL_ROTATION_SENTINEL } = await import("../src/lib/llm-reasoning");
    const fresh = seatModelNoteLines({
      mode: "set-thin-history",
      unservableMembers: [
        { model: "(old entry)", reason: "an old setting, not a model" },
        { model: "bad id", reason: "not a model ID" },
        { model: "gpt-5.6-luna", reason: "no longer offered" }
      ]
    });
    expect(fresh).toEqual([
      "Chosen models that could not run: gpt-5.6-luna (no longer offered).",
      "Chosen models left out: (old entry) (an old setting, not a model), bad id (not a model ID)."
    ]);
    // A receipt stamped before the fix: the marker as a chosen model "no longer offered".
    const old = seatModelNoteLines({
      mode: "set-thin-history",
      unservableMembers: [
        { model: LLM_MODEL_ROTATION_SENTINEL, reason: "no longer offered" },
        { model: ` ${LLM_MODEL_ROTATION_SENTINEL} `, reason: "no longer offered" }
      ],
      skippedFallbacks: [{ model: LLM_MODEL_ROTATION_SENTINEL, reason: "no API key" }]
    });
    expect(old).toEqual([
      "Chosen models left out: (old entry) (an old setting, not a model).",
      "Fallback models skipped: (old entry) (an old setting, not a model)."
    ]);
    for (const line of [...fresh, ...old]) {
      expect(line).not.toContain(LLM_MODEL_ROTATION_SENTINEL);
      expect(line).not.toContain("custom:");
      expect(line).not.toMatch(FORBIDDEN);
    }
  });

  // ST-4692 final review (receipts-2): the model the usage budget put in place of a team's start,
  // when it is neither a chosen model nor a named fallback, is never filed as one of them.
  it("says the usage budget's cheaper model was not used, apart from the team's own models", () => {
    expect(
      seatModelNoteLines({
        mode: "set-random",
        skippedFallbacks: [
          { model: "claude-haiku-latest", reason: "budget model not used: provider paused after a rate or quota error" },
          { model: "x-1", reason: "no API key" }
        ]
      })
    ).toEqual([
      "Usage budget: the cheaper model claude-haiku-latest was not used (provider paused after a rate or quota error).",
      "Fallback models skipped: x-1 (no API key)."
    ]);
  });

  it("groups both teams, only the teams with something to say", () => {
    const notes = proposalModelNotes({ green: { mode: "set-random", servedFrom: "chosen" }, red: fullRed });
    expect(notes.map((team) => team.label)).toEqual(["Red Team"]);
    expect(proposalModelNotes(undefined)).toEqual([]);
  });
});

describe("ModelNotesList (approval card and decision page)", () => {
  it("renders a compact Model Notes list per team only when there is something to say", () => {
    const html = renderToStaticMarkup(<ModelNotesList modelSelection={{ green: { mode: "set-thin-history", historyUnavailable: true }, red: fullRed }} />);
    expect(html).toContain("Model Notes");
    expect(html).toContain("Green Team");
    expect(html).toContain("Red Team");
    expect(html).toContain("History could not be read; equal odds were used.");
    expect(html).toContain("same model line as the proposer");
    expect(renderToStaticMarkup(<ModelNotesList modelSelection={{ green: { mode: "single" } }} />)).toBe("");
  });

  it("is wired into the approval card, the decision page and the home evidence rows", () => {
    const card = read("app/console/components/approval-card.tsx");
    expect(card).toContain("<ModelNotesList modelSelection={p.modelSelection} />");
    // The collapsed card says notes exist, so they are never behind "Show full reasoning" unseen.
    expect(card).toContain("{modelNoteTeams.length > 0 && (");
    const decision = read("app/console/decisions/[id]/page.tsx");
    expect(decision).toContain('<ModelNotesList modelSelection={modelSelection} className="con-card p-4" />');
    // CHANGED (ST-4692 repair web-9): the trace route now sends the receipts for any account's
    // decision; the fallback sentence no longer claims a reason it cannot know.
    expect(decision).toContain("Model notes for this decision are not loaded on this page.");
    expect(decision).toContain("const modelSelection = fromTrace ? state.modelSelection : linked.modelSelection;");
    expect(read("app/api/socratic/decisions/[id]/route.ts")).toContain("...(modelSelection ? { modelSelection } : {}),");
    expect(read("app/console/lib/evidence-rows.ts")).toContain('title: "Model Notes"');
  });

  it("finds the decision's proposal in the snapshot, and says when it is not there", () => {
    const snapshot = {
      pendingProposals: [{ id: "p1", proposal: { modelSelection: { red: fullRed } } }],
      recentProposals: [{ id: "p2", proposal: {} }]
    };
    expect(linkedProposalModelSelection(snapshot, "p1")).toEqual({ found: true, modelSelection: { red: fullRed } });
    expect(linkedProposalModelSelection(snapshot, "p2")).toEqual({ found: true, modelSelection: undefined });
    expect(linkedProposalModelSelection(snapshot, "p3")).toEqual({ found: false });
    expect(linkedProposalModelSelection(null, "p1")).toEqual({ found: false });
  });
});

describe("Run-level model notes (strategy run list)", () => {
  it("takes the usage-budget sentences out of a run summary, on completed and failed runs alike", () => {
    const summary = `Evaluated 2 proposal(s). Manual run proposed 1 Trade.${GAP}Usage budget: the Green Team kept gpt-6.1-sol instead of the cheaper gpt-6-luna, because that is the Red Team's model line (gpt-6-luna) and the Red Team has no other reviewer.`;
    const out = runSummaryModelNotes(summary);
    expect(out.notes).toEqual([
      "Usage budget: the Green Team kept gpt-6.1-sol instead of the cheaper gpt-6-luna, because that is the Red Team's model line (gpt-6-luna) and the Red Team has no other reviewer."
    ]);
    expect(out.rest).toBe("Evaluated 2 proposal(s). Manual run proposed 1 Trade.");
    const failed = runSummaryModelNotes(`Empty response returned from LLM API.${GAP}Usage budget: the Red Team reviews with a-1 instead of b-2.`);
    expect(failed).toEqual({ notes: ["Usage budget: the Red Team reviews with a-1 instead of b-2."], rest: "Empty response returned from LLM API." });
  });

  it("leaves a summary with no notes untouched", () => {
    expect(runSummaryModelNotes("Kill switch is active.")).toEqual({ notes: [], rest: "Kill switch is active." });
    expect(runSummaryModelNotes(undefined)).toEqual({ notes: [], rest: "" });
  });

  it("also takes out the Green Team notes a run with no proposal adds (ST-4692 repair S1)", () => {
    const summary = `Evaluated 0 proposal(s). Scheduled run proposed 0 Trades.${GAP}Green Team: Served by one of the fallback models, not one of the chosen models.${GAP}Green Team: Fallback models skipped: (blank) (blank entry, not a model).`;
    expect(runSummaryModelNotes(summary)).toEqual({
      notes: [
        "Green Team: Served by one of the fallback models, not one of the chosen models.",
        "Green Team: Fallback models skipped: (blank) (blank entry, not a model)."
      ],
      rest: "Evaluated 0 proposal(s). Scheduled run proposed 0 Trades."
    });
  });

  it("never lets a note decide what a failure was on the Activity feed (ST-4692 repair web-1)", async () => {
    const { humanizeFailureText } = await import("../src/lib/strategy-run-failure");
    const failure = "Green Team proposal failed: HTTP 429 Too Many Requests from openrouter.";
    const withNotes = `${failure}${GAP}Usage budget: the Green Team runs on gpt-6-astra instead of gpt-6.1-sol.${GAP}Green Team: Fallback models skipped: claude-haiku-latest (no API key).`;
    const plain = humanizeFailureText(failure);
    expect(plain).toBe("This strategy run stopped because a provider rate-limited the request.  The next run will try again.");
    expect(humanizeFailureText(withNotes)).toBe(
      `${plain}${GAP}Usage budget: the Green Team runs on gpt-6-astra instead of gpt-6.1-sol.${GAP}Green Team: Fallback models skipped: claude-haiku-latest (no API key).`
    );
    expect(humanizeFailureText(withNotes)).not.toContain("budget was exhausted");
  });

  it("is shown in the always-visible part of each run, and the failure text is classified without it", () => {
    const list = read("app/console/activity/strategy-runs-list.tsx");
    expect(list).toContain("const { notes: modelNotes, rest: summaryText } = runSummaryModelNotes(run.summary);");
    expect(list).toContain("plainEnglishRunFailure({ status: run.status, summary: summaryText })");
    expect(list).toContain("Model Notes:");
  });
});

describe("Provider key status for the No key mark (owner ruling 7: keys, never the offered catalog)", () => {
  it("knows a model has no key only when neither OpenRouter nor its own provider resolves", () => {
    const noOpenRouter = { openrouter: false, openai: false, anthropic: true, meta: true, minimax: false };
    expect(strategyModelKeyState("gpt-6.1-sol", noOpenRouter)).toBe("no-key");
    expect(strategyModelKeyState("custom:gpt-5.6-sol", noOpenRouter)).toBe("no-key");
    expect(strategyModelKeyState("claude-sonnet-latest", noOpenRouter)).toBe("has-key");
    // An OpenRouter key serves every model.
    expect(strategyModelKeyState("gpt-6.1-sol", { openrouter: true, openai: false })).toBe("has-key");
    // An id whose provider this page cannot tell, or a status that did not load: never marked.
    expect(strategyModelKeyState("my-lab/model-9", noOpenRouter)).toBe("unknown");
    expect(strategyModelKeyState("gpt-6.1-sol", null)).toBe("unknown");
    expect(strategyModelKeyState("gpt-6.1-sol", {})).toBe("unknown");
    expect(modelHasNoKey("gpt-6.1-sol", null)).toBe(false);
  });

  it("reads only booleans from the provider status body", () => {
    expect(parseProviderKeyStatus({ providers: { openai: true, openrouter: false, junk: "yes" } })).toEqual({ openai: true, openrouter: false });
    expect(parseProviderKeyStatus({ providers: [] })).toBeNull();
    expect(parseProviderKeyStatus(null)).toBeNull();
  });
});

// CHANGED (ST-4692 repair S3/C1/C2): the server now sends the agreed stable reason codes
// (`legacy_entry`, `duplicate`) and model-id characters only in `entry` (a space shows as "_").
describe("Entries a save left out (droppedEntries)", () => {
  const body = {
    llmModel: "__rotate__",
    droppedEntries: [
      { field: "llmRotationModels", entry: "gpt-6-luna", reason: "duplicate" },
      { field: "redTeamFallbackModels", entry: "foo_bar", reason: "legacy_entry" },
      { field: "someNewField", entry: "x-1", reason: "duplicate" },
      { field: 3, entry: "bad", reason: "duplicate" }
    ]
  };

  it("names the old every-offered-model marker in plain words and counts entries the server did not list", () => {
    const entries = droppedModelEntriesFrom({ droppedEntries: [{ field: "llmFallbackModels", entry: "__rotate__", reason: "legacy_entry" }] });
    expect(droppedEntrySentencesFor("llmFallbackModels", entries)).toEqual([
      "Green Team Fallback Models: an old setting (not a model) was removed because it is no longer allowed in a model list."
    ]);
    expect(droppedEntriesMoreFrom({ droppedEntries: [{ field: "llmFallbackModels", entry: "a-1", reason: "duplicate" }], droppedEntriesTotal: 3 })).toBe(
      "2 more entries were also left out."
    );
    expect(droppedEntriesMoreFrom({ droppedEntries: [] })).toBe("");
    // An unknown code still gets a sentence (never dropped from view).
    expect(droppedEntrySentencesFor("llmFallbackModels", droppedModelEntriesFrom({ droppedEntries: [{ field: "llmFallbackModels", entry: "a-1", reason: "later_code" }] }))).toEqual([
      "Green Team Fallback Models: a-1 was left out."
    ]);
  });

  it("reads the list, and treats an absent field (an older server) as nothing left out", () => {
    expect(droppedModelEntriesFrom(body)).toHaveLength(3);
    expect(droppedModelEntriesFrom({ llmModel: "x" })).toEqual([]);
    expect(droppedModelEntriesFrom(null)).toEqual([]);
  });

  it("gives one plain sentence per entry, next to the field it came from, and keeps an unknown field's entries", () => {
    const entries = droppedModelEntriesFrom(body);
    expect(droppedEntrySentencesFor("llmRotationModels", entries)).toEqual(["Green Model(s): gpt-6-luna is the same model as another entry, so the save kept only the other one."]);
    expect(droppedEntrySentencesFor("redTeamFallbackModels", entries)).toEqual([
      "Red Team Fallback Models: foo_bar was removed because it is no longer allowed in a model list."
    ]);
    expect(droppedEntrySentencesFor("llmFallbackModels", entries)).toEqual([]);
    expect(droppedEntriesForOtherFields(entries)).toEqual(["someNewField: x-1 is the same model as another entry, so the save kept only the other one."]);
  });

  // ST-4692 r3: with the save's own response, a repeat left out of Green Model(s) / Red Model(s)
  // is said in the shared same-model words, naming the entry the save kept (from the list it
  // stored); a field with no stored list in the response keeps the generic sentence.
  it("with the save's response, names the entry the save kept in the shared same-model words", () => {
    const response = {
      llmRotationModels: ["gpt-6.1-sol", "gemini-4-neon"],
      redTeamRotationModels: ["custom:my-lab/x"],
      droppedEntries: [
        { field: "llmRotationModels", entry: "gpt-6-1-sol", reason: "duplicate" },
        { field: "llmRotationModels", entry: "gemini-4-neon", reason: "duplicate" },
        { field: "redTeamRotationModels", entry: "custom:MY-LAB/X", reason: "duplicate" }
      ]
    };
    const entries = droppedModelEntriesFrom(response);
    expect(droppedEntrySentencesFor("llmRotationModels", entries, response)).toEqual([
      "Green Model(s): gpt-6-1-sol is the same model as gpt-6.1-sol, so a run uses it once.  The save left it out.",
      "Green Model(s): gemini-4-neon is listed more than once, so a run uses it once.  The save left it out."
    ]);
    expect(droppedEntrySentencesFor("redTeamRotationModels", entries, response)).toEqual([
      "Red Model(s): MY-LAB/X is listed more than once, so a run uses it once.  The save left it out."
    ]);
    // No stored list for the field: the generic sentence.
    expect(droppedEntrySentencesFor("llmRotationModels", entries, { droppedEntries: response.droppedEntries })).toEqual([
      "Green Model(s): gpt-6-1-sol is the same model as another entry, so the save kept only the other one.",
      "Green Model(s): gemini-4-neon is the same model as another entry, so the save kept only the other one."
    ]);
  });

  it("shows a hand-typed entry without its stored custom: marker", () => {
    const entries = droppedModelEntriesFrom({ droppedEntries: [{ field: "redTeamRotationModels", entry: "custom:my-lab/x", reason: "duplicate" }] });
    expect(droppedEntrySentencesFor("redTeamRotationModels", entries)).toEqual(["Red Model(s): my-lab/x is the same model as another entry, so the save kept only the other one."]);
  });

  it("after a save that left an entry out, the field shows the saved list (never the left-out entry ticked again)", () => {
    const sent = ["gpt-6.1-sol", "foo bar", "gemini-4-neon"];
    const response = { llmRotationModels: ["gpt-6.1-sol", "gemini-4-neon"] };
    const dropped = [{ field: "llmRotationModels", entry: "foo_bar", reason: "legacy_entry" as const }];
    expect(listAfterDroppedSave("llmRotationModels", sent, sent, response, dropped)).toEqual(["gpt-6.1-sol", "gemini-4-neon"]);
    // A newer list on the page wins; a field with nothing left out is left alone.
    expect(listAfterDroppedSave("llmRotationModels", ["gpt-6.1-sol"], sent, response, dropped)).toBeUndefined();
    expect(listAfterDroppedSave("redTeamRotationModels", sent, sent, response, dropped)).toBeUndefined();
    expect(listAfterDroppedSave("llmRotationModels", null, sent, response, dropped)).toBeUndefined();
    // A typed fallback list that still matches what was sent is cleared, so the saved list shows.
    expect(fallbackDraftMatches("gpt-6.1-sol, foo bar", ["gpt-6.1-sol", "foo bar"])).toBe(true);
    expect(fallbackDraftMatches("gpt-6.1-sol, kimi-latest", ["gpt-6.1-sol", "foo bar"])).toBe(false);
    expect(fallbackDraftMatches(null, ["gpt-6.1-sol"])).toBe(false);
    const page = read("app/console/strategy/page.tsx");
    expect(page).toContain("const list = listAfterDroppedSave(field, state.set, body[field], saved, dropped);");
    expect(page).toContain("fallbackDraftMatches(draft, body.llmFallbackModels) ? null : draft");
  });

  it("the Strategy page saves through a call that reads the response, and savePolicy's type carries it", () => {
    expect(read("app/console/lib/api.ts")).toContain("export type SavedPolicyResponse = TradingPolicy & { droppedEntries?: unknown };");
  });
});
