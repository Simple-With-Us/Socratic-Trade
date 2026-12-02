/** One field per team on the Strategy page, "Green Model(s)" and "Red Model(s)" (ST-4692, owner
 *  ruling 4, Dec 2, 2026: "how about "Green Model(s)" or "Red Model(s)" instead of model set?").
 *  Pure: every change to a team's models is one call that returns the next view state and the exact
 *  PUT /api/policy patch, so the rules can be unit-tested without rendering the page
 *  (test/strategy-seat-mode.test.ts).  Code names keep the older words ("seat", "set", "mode");
 *  nothing on screen uses them (owner ruling 3).
 *
 *  Storage is unchanged.  How the field's models are saved:
 *   - One model chosen: the team's model field holds it and its stored list is cleared, so it runs
 *     as a single model and its named fallback models follow it, as they always did.
 *   - Two or more chosen: the team's model field holds the draw marker "__rotate__" and its stored
 *     list (`llmRotationModels` / `redTeamRotationModels`) holds the chosen models.
 *   - Every offered model: the draw marker with an empty list.  It is reached only through the
 *     explicit, confirmed "Every Offered Model" action, never by unticking.
 *  The rules this module keeps:
 *   - The count decides the stored form: going from two models back to one saves a single model.
 *   - A change that would leave no model is refused, never saved as an empty list.
 *   - "Add Another Model" shows the checklist with the team's one model ticked and saves nothing
 *     until a second model is ticked.
 *   - Stored entries refused only by the newer rules ("__rotate__", an id with a space) are left
 *     for the server, which drops and reports them (`droppedEntries`), instead of blocking the edit
 *     here. */

import { catalogEntryFor, displaySlugFor } from "@/lib/llm-model-catalog";
import { isModelRotationSentinel } from "@/lib/llm-reasoning";
import { isSameModelLine } from "@/lib/model-identity";
import {
  HAND_TYPED_SET_MEMBER_MAX_ID_LENGTH,
  ROTATION_SELECTION_MAX_ENTRIES,
  handTypedSetMember,
  isOwnerExplicitSameModelPair,
  modelIdSetMembers,
  normalizeRotationModelSelection,
  plainSetMemberIds,
  rotationSetSelection,
  sameModelRepeats,
  servableSetMemberIds,
  setMemberModelId,
  storedSeatModelLines,
  withoutStoredLegacyModelEntries,
  type StoredSeatModelPolicy
} from "@/lib/model-rotation-selection";
import { MODEL_SET_ORDER_SENTENCE, MODEL_SET_TEAM_LABELS } from "@/lib/model-set-labels";
import { ownModelId } from "@/lib/model-own-id";
import type { LlmReasoningEffort } from "@/lib/types";
import { CUSTOM_MODEL_ID_SEED, ROTATE_ALL_MODELS_ID } from "../../ui/llm-model-catalog";
import { SENTENCE_GAP } from "../lib/format";
import { staleRotationTicks } from "./rotation-models";

/** Which editor a team's field shows: "single" = the one-model select, "set" = the checklist. */
export type SeatModelMode = "single" | "set";
export type StrategySeat = "green" | "red";

/** The value of Red's explicit "Not Set" choice.  It differs from the placeholder's "" so it can be
 *  picked in one step, and it is never saved as a model id: a pick of it saves
 *  `redTeamLlmModel: null`. */
export const RED_NOT_SET_CHOICE = "__red_not_set__";

/** What the saved policy holds for one team. */
export interface SeatSaved {
  model: string;
  set: readonly string[];
}

/** The page's client state for one team's model field. */
export interface SeatModeState {
  /** Optimistic team model written by this page (null: follow the saved policy). */
  model: string | null;
  /** Optimistic stored list written by this page (null: follow the saved policy). */
  set: readonly string[] | null;
  /** A custom model id being typed in the one-model select.  Never saved until it is committed. */
  customDraft: string | null;
  /** "Add Another Model" was pressed: the checklist shows the team's one model ticked, and nothing
   *  is saved until a second model is ticked (or Cancel is pressed). */
  setPending: boolean;
  /** "Every Offered Model" was pressed and waits for its confirmation. */
  confirmEveryModel: boolean;
}

export const INITIAL_SEAT_MODE_STATE: SeatModeState = {
  model: null,
  set: null,
  customDraft: null,
  setPending: false,
  confirmEveryModel: false
};

/** The exact PUT /api/policy body a transition saves (the page adds the team's reasoning effort). */
export interface SeatModePatch {
  llmModel?: string;
  llmRotationModels?: string[];
  redTeamLlmModel?: string | null;
  redTeamRotationModels?: string[];
}

export type SeatModeAction =
  /** "Add Another Model": show the checklist; nothing is saved yet. */
  | { type: "add-another" }
  /** Cancel "Add Another Model": back to the one-model select; nothing is saved. */
  | { type: "cancel-add" }
  /** The checklist's next ticks.  The count decides how they are saved. */
  | { type: "change-set"; next: readonly string[] }
  | { type: "request-every-model" }
  | { type: "confirm-every-model" }
  | { type: "cancel-every-model" }
  /** "Clear This List": a one-model team clears a list saved earlier that it does not use
   *  (ST-4692 repair web-4); only the list is saved. */
  | { type: "clear-saved-list" }
  /** A pick in the one-model select (Red's Not Set included). */
  | { type: "pick-model"; model: string }
  | { type: "type-custom"; text: string }
  | { type: "commit-custom" };

export interface SeatModeResult {
  state: SeatModeState;
  /** Present only when the transition saves something. */
  patch?: SeatModePatch;
  /** Why a change was refused.  The state is unchanged and nothing is saved. */
  error?: string;
}

/** What the page shows for one team. */
export interface SeatModeView {
  /** Which editor the field shows. */
  mode: SeatModelMode;
  /** The team model the page holds now (optimistic), never a custom id that is still being typed. */
  committedModel: string;
  /** The team holds the draw marker (two or more models, every offered model, or a one-model list
   *  saved before one model was saved as a single model). */
  onSet: boolean;
  /** The draw marker with no stored member: the team draws from every offered model. */
  everyOfferedModel: boolean;
  /** The stored list the page holds now. */
  set: readonly string[];
  /** The entries the field holds, as the checklist shows them ticked: the stored list for a draw,
   *  the one model (as a list entry) otherwise, nothing for an unset team or every offered model. */
  chosen: readonly string[];
  /** The value of the one-model select. */
  selectValue: string;
  /** "Add Another Model" was pressed and nothing is saved yet. */
  setNotSavedYet: boolean;
  /** The team draws from two or more models, or from every offered model: the pick method applies. */
  draws: boolean;
  /** ST-4692 final review (console-ui-4): the team holds the draw marker and a saved list, but no
   *  entry of that list is a model a run can use (not a model id, an unmarked retired tick, an id
   *  over the length limit).  Such a team never draws from every offered model: the runner treats
   *  the list as the team's only pool (`isConfiguredModelSet`), so a run starts at the fallback
   *  models or stops.  False for a list holding only blanks and the old marker, which really does
   *  draw from every offered model. */
  holdsNoUsableModel: boolean;
  /** A list saved earlier that this one-model team does not use (plain ids, stored order).  Shown,
   *  never used silently; choosing two or more models replaces it. */
  unusedSavedSet: string[];
}

const isRotate = (model: string | null | undefined): boolean => isModelRotationSentinel(model);

const seatSetField = (seat: StrategySeat) => (seat === "green" ? "llmRotationModels" : "redTeamRotationModels");

function modelPatch(seat: StrategySeat, model: string): SeatModePatch {
  // An empty Red team is saved as null: the policy route strips it back to absent, which is how
  // the optional field is cleared (an empty string is refused).
  return seat === "green" ? { llmModel: model } : { redTeamLlmModel: model || null };
}

function setPatch(seat: StrategySeat, set: readonly string[]): SeatModePatch {
  return { [seatSetField(seat)]: [...set] } as SeatModePatch;
}

/** The team model the page holds now: its own optimistic write, else the saved policy. */
export function committedSeatModel(saved: SeatSaved, state: SeatModeState): string {
  return state.model ?? saved.model;
}

/** The stored list the team holds now: its own optimistic write, else the saved policy. */
export function currentSeatSet(saved: SeatSaved, state: SeatModeState): readonly string[] {
  return state.set ?? saved.set;
}

/** Two model ids name the same own model (lead decision D4). */
function sameOwnModel(a: string, b: string): boolean {
  const key = (id: string) => ownModelId(id) || id.trim().toLowerCase();
  return Boolean(a.trim()) && key(a) === key(b);
}

export function seatModeView(saved: SeatSaved, state: SeatModeState): SeatModeView {
  const committedModel = committedSeatModel(saved, state);
  const onSet = isRotate(committedModel);
  const set = currentSeatSet(saved, state);
  const members = plainSetMemberIds([...set]);
  const everyOfferedModel = onSet && members.length === 0;
  const servable = servableSetMemberIds([...set]);
  // A one-model list saved before ruling 4 runs like one model: it is shown in the one-model select
  // (when that model can run), and the next pick saves it as a single model.  ST-4692 final review
  // (console-ui-4): counted over the entries that are model ids, so a list such as ["bad id", A]
  // shows A (the page names "bad id" beside the select); a retired tick still counts, so [R1, A]
  // keeps the checklist that shows R1 under No Longer Offered.
  // ST-4692 r2 (C-C): the model shown is the one a run serves (`rotationSetSelection`), never the
  // first stored spelling.  The count now counts a pair the run serves as one once, so a list such
  // as ["gpt-6-1-sol", "custom:gpt-6.1-sol"] is one model, and a run calls gpt-6.1-sol, while
  // `servableSetMemberIds` would name gpt-6-1-sol.  With a count of 1 a run serves at most one model.
  const run = onSet ? rotationSetSelection([...set]) : undefined;
  const oneDrawn = run && modelIdSetMembers([...set]).length === 1 ? (run.catalog[0] ?? run.custom[0] ?? "") : "";
  const chosen = onSet ? [...set] : committedModel.trim() ? [setEntryForSingleModel(committedModel)] : [];
  const mode: SeatModelMode = state.setPending ? "set" : onSet && !oneDrawn ? "set" : "single";
  return {
    mode,
    committedModel,
    onSet,
    everyOfferedModel,
    set,
    chosen,
    selectValue: state.customDraft ?? (onSet ? oneDrawn : committedModel),
    setNotSavedYet: state.setPending,
    // ST-4692 repair (web-5): an entry that is not a model id (stored before the newer rules) is
    // never used, so it does not count toward drawing from two or more.
    draws: onSet && (everyOfferedModel || modelIdSetMembers([...set]).length >= 2),
    holdsNoUsableModel: onSet && !everyOfferedModel && servable.length === 0,
    unusedSavedSet: onSet ? [] : members
  };
}

/**
 * The list entry a one-model team's model becomes in the checklist: an offered catalog model as its
 * display slug; a retired row the owner migrated forward as the model it now runs as; anything else
 * (a retired row with no migration, a custom id) as a hand-typed entry, so it runs exactly as the
 * single model ran it (lead decision D3).  An unmarked retired entry would be ignored at run time
 * and leave the team with nothing to run.
 */
export function setEntryForSingleModel(model: string): string {
  const id = model.trim();
  const row = catalogEntryFor(id);
  if (row && !row.retired) return row.displaySlug;
  const target = row?.migrateSelectionsTo ? displaySlugFor(row.migrateSelectionsTo) : "";
  if (target && !catalogEntryFor(target)?.retired) return target;
  return handTypedSetMember(id);
}

/** True when `entry` is already served by `set` (same own model, lead decision D4). */
function setServes(set: readonly string[], entry: string): boolean {
  const served = servableSetMemberIds([entry])[0];
  if (!served) return false;
  const key = ownModelId(served) || served.toLowerCase();
  return servableSetMemberIds([...set]).some((id) => (ownModelId(id) || id.toLowerCase()) === key);
}

/** "Use This List" for a one-model team with a list saved earlier: that list, plus the team's own
 *  model when the list does not already serve it (lead decision D15: the model the team runs is
 *  always among the models it then draws from). */
export function savedListWithModel(set: readonly string[], model: string): string[] {
  const list = [...set];
  if (!model.trim() || isRotate(model)) return list;
  const entry = setEntryForSingleModel(model);
  return entry && !setServes(list, entry) ? [...list, entry] : list;
}

const teamLabel = (seat: StrategySeat): string => MODEL_SET_TEAM_LABELS[seat];

/** A change that would leave the field with no model. */
export function needsAModelError(seat: StrategySeat): string {
  const base = `${teamLabel(seat)} needs at least one model.${SENTENCE_GAP}To draw from every offered model, use Every Offered Model.`;
  return seat === "red" ? `${base}${SENTENCE_GAP}To leave the Red Team without a model, keep one model and choose Not Set.` : base;
}
const addingNeedsAModel = (model: string): string =>
  model.trim()
    ? `Keep at least one model ticked.${SENTENCE_GAP}Press Cancel to keep ${model} as the only model.`
    : `Tick a model first.${SENTENCE_GAP}Nothing is saved until one is ticked.`;
const NEEDS_A_SERVABLE_MODEL = "Keep at least one model that is still offered or was added by hand.";
const onlyModelNotOffered = (id: string): string =>
  `${id} is no longer offered, so it cannot be the only model.${SENTENCE_GAP}Tick an offered model, or add it by hand.`;
const tooManyError = (seat: StrategySeat): string =>
  `${teamLabel(seat)} can hold at most ${ROTATION_SELECTION_MAX_ENTRIES} models.${SENTENCE_GAP}Nothing was saved.`;
// ST-4692 repair (web-11): the entry is named as its model id, never with the stored "custom:"
// marker (contract item 4), and the old draw marker as "an old setting".
const badEntryError = (seat: StrategySeat, entry: string): string =>
  `${isRotate(setMemberModelId(entry)) ? "An old setting" : setMemberModelId(entry) || entry.trim()} cannot be one of the ${teamLabel(seat)}: a model ID is at most ${HAND_TYPED_SET_MEMBER_MAX_ID_LENGTH} characters, using only letters, digits and . _ : / ~ -.${SENTENCE_GAP}Nothing was saved.`;

/**
 * One transition of one team's model field.  Pure: the caller applies `state` at once, saves
 * `patch` when present (with the team's reasoning effort), and restores the previous state if the
 * save fails.  `error` means nothing changed.
 */
export function seatModeReducer(
  seat: StrategySeat,
  saved: SeatSaved,
  state: SeatModeState,
  action: SeatModeAction
): SeatModeResult {
  const view = seatModeView(saved, state);
  const committed = view.committedModel;
  switch (action.type) {
    case "add-another":
      if (view.mode === "set") return { state };
      return { state: { ...state, setPending: true, customDraft: null, confirmEveryModel: false } };

    case "cancel-add":
      if (!state.setPending) return { state };
      return { state: { ...state, setPending: false, confirmEveryModel: false } };

    case "change-set": {
      const next = [...action.next];
      const members = plainSetMemberIds(next);
      const runnable = servableSetMemberIds(next);
      if (members.length === 0) {
        return { state, error: view.setNotSavedYet ? addingNeedsAModel(view.onSet ? view.selectValue : committed) : needsAModelError(seat) };
      }
      if (runnable.length === 0 && servableSetMemberIds([...view.chosen]).length > 0) return { state, error: NEEDS_A_SERVABLE_MODEL };
      const settled: SeatModeState = { ...state, customDraft: null, setPending: false, confirmEveryModel: false };
      if (members.length === 1) {
        // One model: saved as a single model, the stored list cleared (owner ruling 4).
        const model = runnable[0];
        if (!model) return { state, error: onlyModelNotOffered(members[0]!) };
        if (!view.onSet) {
          if (sameOwnModel(model, committed)) return { state: settled };
          // ST-4692 repair (web-2): "Choose Several Models" on an unset team saves the first tick as
          // the team's model at once (the help says so), and keeps the checklist open for the
          // second tick, so several models can be chosen in one pass.
          const keepOpen = state.setPending && !committed.trim();
          return { state: { ...settled, setPending: keepOpen, model }, patch: modelPatch(seat, model) };
        }
        return { state: { ...settled, model, set: [] }, patch: { ...modelPatch(seat, model), ...setPatch(seat, []) } };
      }
      // Two or more: a draw from the chosen models.  Stored entries refused only by the newer rules
      // are left for the server, which drops and reports them; a newly added bad entry is refused.
      const checked = withoutStoredLegacyModelEntries(next, view.set) as string[];
      const check = normalizeRotationModelSelection(seatSetField(seat), checked);
      if (!check.ok) {
        if (plainSetMemberIds(checked).length > ROTATION_SELECTION_MAX_ENTRIES) return { state, error: tooManyError(seat) };
        const bad = checked.find((entry) => !normalizeRotationModelSelection(seatSetField(seat), [entry]).ok) ?? checked[checked.length - 1] ?? "";
        return { state, error: badEntryError(seat, bad) };
      }
      const patch: SeatModePatch = view.onSet ? setPatch(seat, next) : { ...modelPatch(seat, ROTATE_ALL_MODELS_ID), ...setPatch(seat, next) };
      return { state: { ...settled, model: ROTATE_ALL_MODELS_ID, set: next }, patch };
    }

    case "request-every-model":
      return view.everyOfferedModel ? { state } : { state: { ...state, confirmEveryModel: true } };

    case "cancel-every-model":
      return { state: { ...state, confirmEveryModel: false } };

    case "clear-saved-list":
      // ST-4692 repair (web-4): only for a one-model team holding a list it does not use.
      if (view.onSet || view.unusedSavedSet.length === 0) return { state };
      return { state: { ...state, set: [] }, patch: setPatch(seat, []) };

    case "confirm-every-model": {
      if (!state.confirmEveryModel) return { state };
      return {
        state: { ...state, model: ROTATE_ALL_MODELS_ID, set: [], setPending: false, confirmEveryModel: false, customDraft: null },
        patch: { ...modelPatch(seat, ROTATE_ALL_MODELS_ID), ...setPatch(seat, []) }
      };
    }

    case "pick-model": {
      // The explicit Not Set choice is Red's only; it never reaches a save as a model id.
      if (seat === "green" && action.model === RED_NOT_SET_CHOICE) return { state };
      const picked = action.model === RED_NOT_SET_CHOICE ? "" : action.model.trim();
      // The select never offers the draw marker; the custom-id entry is a typing step, not a model;
      // the Green team is never saved without a model.
      if (isRotate(picked) || picked === CUSTOM_MODEL_ID_SEED || (seat === "green" && !picked)) return { state };
      const nextState: SeatModeState = { ...state, model: picked, customDraft: null, setPending: false, confirmEveryModel: false };
      if (view.onSet) {
        // A one-model list saved before ruling 4, shown in the select: the pick saves a single model
        // and clears the list in the same write.
        return { state: { ...nextState, set: [] }, patch: { ...modelPatch(seat, picked), ...setPatch(seat, []) } };
      }
      return picked === saved.model ? { state: nextState } : { state: nextState, patch: modelPatch(seat, picked) };
    }

    case "type-custom":
      return { state: { ...state, customDraft: action.text } };

    case "commit-custom": {
      const typed = (state.customDraft ?? "").trim();
      if (!typed || typed === CUSTOM_MODEL_ID_SEED) return { state }; // nothing concrete typed yet
      return seatModeReducer(seat, saved, state, { type: "pick-model", model: typed });
    }
  }
}

/** Ids in a list that no catalog row knows (custom model ids).  They run at the team's stored
 *  reasoning setting and are costed at the conservative custom rate.
 *
 *  ST-4692 r3 (W6): only what a run SERVES as custom (`rotationSetSelection(set).custom`), never a
 *  stored spelling the run leaves out as the same model as another entry.  Before, this read
 *  `servableSetMemberIds`, which names the first stored spelling: for ["gpt-6-1-sol",
 *  "custom:gpt-6.1-sol", ...] the page said "gpt-6-1-sol is not in the catalog, so a run that picks
 *  it uses this team's stored reasoning setting" and showed the custom-model cost warning, while
 *  every run serves the catalog row gpt-6.1-sol (the reversed order showed neither). */
export function setCustomModelIds(set: readonly string[] | null | undefined): string[] {
  return rotationSetSelection(set ? [...set] : []).custom.filter((id) => !displaySlugFor(id));
}

/**
 * sets-runtime-1, lead decision D1: every Red model that can run is on a model line the Green Team
 * can propose with.  "explicit-pair": the owner put both teams on that one model, so Red reviews
 * with it.  "may-hold": Red never reviews a trade its own line proposed, so such a trade waits for
 * the owner.  Undefined otherwise (Red not drawing from a list, a list with nothing that can run,
 * Green unset or drawing from every offered model, or a Red model on another line).  Pass the
 * SAVED policy.
 */
export function redSetSharesGreenLine(policy: StoredSeatModelPolicy | null | undefined): "explicit-pair" | "may-hold" | undefined {
  if (!policy) return undefined;
  // ST-4692 repair (web-10): one Red model on the Green Team's one model line is the owner's
  // explicit pairing too (going from two Red models back to one can land here), so the page keeps
  // saying that Red reviews its own proposals.
  if (!isRotate(policy.redTeamLlmModel)) {
    const red = typeof policy.redTeamLlmModel === "string" ? policy.redTeamLlmModel.trim() : "";
    return red && isOwnerExplicitSameModelPair(policy) ? "explicit-pair" : undefined;
  }
  const redMembers = servableSetMemberIds(policy.redTeamRotationModels);
  if (redMembers.length === 0) return undefined;
  const greenLines = storedSeatModelLines(policy, "green");
  if (greenLines.length === 0) return undefined;
  if (!redMembers.every((member) => greenLines.some((line) => isSameModelLine(member, line)))) return undefined;
  return isOwnerExplicitSameModelPair(policy) ? "explicit-pair" : "may-hold";
}

const EFFORT_LABELS: Record<LlmReasoningEffort, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max"
};

/** Display name of a stored reasoning effort (unset reads as Medium, the stored default). */
export function reasoningEffortLabel(effort: LlmReasoningEffort | null | undefined): string {
  return EFFORT_LABELS[effort ?? "medium"] ?? "Medium";
}

/**
 * The reasoning note under a team that draws from several models, where the manual effort control
 * is hidden (ST-4692 review, ui-copy-intent-14 item 2 and ui-copy-intent-16).  It says what the
 * server does:
 *  - the catalog model a run picks runs at its curated recommended level, Medium when it has none
 *    (src/lib/model-rotation.ts, the run-scoped policy effort);
 *  - a model tried after a failure is built from that same run-scoped effort, adjusted to what the
 *    model supports, not at its own curated level (src/lib/strategy.ts and src/lib/red-team.ts
 *    failover attempts);
 *  - an id no catalog row knows runs at the team's stored effort, named here because no control
 *    for it is visible.
 */
export function rotationEffortNoteCopy(customIds: readonly string[], effortLabel: string): string {
  const base =
    `Reasoning is auto-set for the model each run picks, at its curated recommended level (models without one run Medium).` +
    `${SENTENCE_GAP}A model tried after a failure runs at the picked model's setting, adjusted to what it supports.`;
  if (customIds.length === 0) return base;
  const one = customIds.length === 1;
  return `${base}${SENTENCE_GAP}${customIds.join(", ")} ${one ? "is" : "are"} not in the catalog, so a run that picks ${one ? "it" : "one"} uses this team's stored reasoning setting: ${effortLabel}.`;
}

/** ST-4692 final review (console-ui-4): the help line for a team whose saved list holds no model a
 *  run can use (`SeatModeView.holdsNoUsableModel`).  The runner treats that list as the team's only
 *  pool, so a run starts at the named fallback models (owner ruling 7), never at every offered
 *  model. */
export function noUsableModelHelp(seat: StrategySeat): string {
  return seat === "green"
    ? `Nothing saved here is a model a run can use, so a run starts at the fallback models below.${SENTENCE_GAP}If none are listed, or none of those can run either, the run stops with a message that names them.`
    : `Nothing saved here is a model a review can use, so a review starts at the fallback models below.${SENTENCE_GAP}If none are listed, or none of those can review either, every risk-adding opening waits for your approval.`;
}

/**
 * The one help line under a team's field: what the team does with its models now, in the order
 * the runner uses (owner ruling 7; the order itself is the runner's, src/lib/model-rotation.ts).
 */
export function teamFieldHelp(seat: StrategySeat, view: SeatModeView): string {
  if (view.setNotSavedYet) {
    // ST-4692 repair (web-2): on a team with no model yet, the first tick is saved at once as the
    // team's model; say so instead of promising nothing is saved.
    if (!view.committedModel.trim()) {
      return `The first model you tick is saved as this team's model.${SENTENCE_GAP}Tick a second to draw from two or more.`;
    }
    return `Tick a second model to draw from two or more.${SENTENCE_GAP}Nothing is saved until then.`;
  }
  if (view.everyOfferedModel) {
    return `Each run picks from every offered model (except those marked only when ticked).${SENTENCE_GAP}If it fails, the fallback models below are tried in order, or another offered model when none are listed.`;
  }
  // ST-4692 final review (console-ui-4): checked before `draws`, so a saved list with nothing a run
  // can use (["bad id"], a retired tick, two retired ticks) never reads "One model serves every
  // run" or "picks one of the chosen models".  The same outcome as modelSetRulesCopy's none-can-run
  // sentence and chosenModelsCanRunNote, so the screen never contradicts itself.
  if (view.holdsNoUsableModel) return noUsableModelHelp(seat);
  if (view.draws) {
    return `Each run picks one of the chosen models that can run.${SENTENCE_GAP}${MODEL_SET_ORDER_SENTENCE}`;
  }
  if (!view.committedModel.trim()) {
    return seat === "green" ? "Choose the model that writes the trade proposals." : "Choose the model that reviews each risk-adding idea.";
  }
  return `One model serves every run.${SENTENCE_GAP}If it fails, the fallback models below are tried in the order listed.`;
}

/** Toast title when a change to a team's models does not save (owner ruling 3: never "mode",
 *  "set" or "seat" on screen; was "Green Team set mode not saved" / "Green Team model set not saved"). */
export function modelSaveErrorTitle(seat: StrategySeat): string {
  return `${teamLabel(seat)} Not Saved`;
}

/** Toast title when a team's pick method ("Equal odds" / "Favor less-used models") does not save. */
export function methodSaveErrorTitle(seat: StrategySeat): string {
  return `${teamLabel(seat)} Pick Method Not Saved`;
}

/** Help under each team's fallback list (owner ruling 7, item A of the silent-skip inventory).
 *  CHANGED (ST-4692 final review, console-ui-5): "listing them here adds nothing" holds only for a
 *  team drawing from a list (`namedFallbacksAfterSet` drops a chosen model from the named tail).
 *  A team holding one model keeps its named list as stored, so listing that model calls it again
 *  after it fails (strategy.ts and red-team.ts fallback loops; no dedupe against the primary); the
 *  note under the list says so for that entry (FallbackListNotes in ./page.tsx).  The help says
 *  nothing about one model, because a one-model list saved before ruling 4 (shown as one model)
 *  runs through the list path and does drop the repeat. */
export const FALLBACK_LIST_HELP =
  `Tried in the order listed, after the chosen models, when a call fails (for example a rate limit or a timeout).${SENTENCE_GAP}With two or more models chosen above, listing one of them here adds nothing, because it is tried first.`;

/** Lead decision D1 under the Red fallback list: what Red skips, and where the owner sees it. */
export const RED_FALLBACK_LINE_NOTE =
  `A Red model or fallback model on the same model line as the Green proposal is skipped, unless you put one model on both teams yourself, and the trade's card says so.`;

/** Fallback entries that name a model already chosen for the team (silent-skip inventory row A).
 *  For a team drawing from a list the runner tries it once, as a chosen model, so it adds nothing
 *  in the fallback list; for a team holding one model it is called again after that model fails
 *  (console-ui-5).  The page words the note by which of the two the team is. */
export function fallbacksAlreadyChosen(fallbacks: readonly string[], chosen: readonly string[]): string[] {
  const chosenIds = servableSetMemberIds([...chosen]);
  if (chosenIds.length === 0) return [];
  return fallbacks
    .map((entry) => entry.trim())
    .filter((entry) => entry && chosenIds.some((id) => sameOwnModel(id, entry)));
}

/** Red fallback entries on the same model line as a Green model (lead decision D1, silent-skip
 *  inventory row 1): a review of a trade that line proposed skips them, unless the owner put one
 *  model on both teams.  Pass the SAVED policy shape (Green's model and list). */
export function redFallbacksOnGreenLines(redFallbacks: readonly string[], policy: StoredSeatModelPolicy): string[] {
  const greenLines = storedSeatModelLines(policy, "green");
  if (greenLines.length === 0) return [];
  return redFallbacks
    .map((entry) => entry.trim())
    .filter((entry) => entry && greenLines.some((line) => isSameModelLine(entry, line)));
}

/** Why a chosen model cannot run, as far as this page can tell (keys and the catalog's retired
 *  rows; the run itself decides with keys and routes, and records every skip). */
export interface ChosenModelProblem {
  model: string;
  why: "no key" | "no longer offered";
}

/**
 * What a chosen model cannot do, as far as the page can tell: an unmarked retired tick is never used
 * (the catalog says so, whatever the keys), and a model whose provider has no key is skipped (keys,
 * never the offered catalog: owner ruling 7).  The run decides with keys and routes and records
 * every model it skips.  `noKey` answers for a served model id (the page passes the key status).
 * Moved here from page.tsx (ST-4692 r2) so it can be unit-tested.
 *
 * ST-4692 r2 (C-C): one problem per model the count counts (`modelIdSetMembers`, which
 * `chosenModelsCanRunNote` compares with).  An entry a run serves as the same model as another
 * (`sameModelRepeats`) is not a second model, so it is no second problem, and the served entry is
 * the one named (["gpt-6-1-sol", "custom:gpt-6.1-sol"] names gpt-6.1-sol).  Before, a list of one
 * model without a key, its repeat, and one model with a key read "None of the chosen models can run
 * right now".  A retired tick with a hand-typed copy of the same id is one model with that copy (the
 * count links them), and a run serves the copy, so the tick is no problem of its own.  An entry over
 * the length cap is never served and never counted, so it is no problem either (the sentence beside
 * the list names it).
 */
export function chosenModelProblems(chosen: readonly string[], noKey: (model: string) => boolean): ChosenModelProblem[] {
  const repeatsLeft = new Map<string, number>();
  for (const repeat of sameModelRepeats([...chosen])) repeatsLeft.set(repeat.entry, (repeatsLeft.get(repeat.entry) ?? 0) + 1);
  const servedIds = new Set(
    chosen.filter((entry) => servableSetMemberIds([entry]).length > 0).map((entry) => setMemberModelId(entry).toLowerCase())
  );
  const problems: ChosenModelProblem[] = [];
  const named = new Set<string>();
  for (const entry of chosen) {
    const trimmed = typeof entry === "string" ? entry.trim() : "";
    const repeatCount = repeatsLeft.get(trimmed) ?? 0;
    if (repeatCount > 0) {
      repeatsLeft.set(trimmed, repeatCount - 1);
      continue;
    }
    let problem: ChosenModelProblem | undefined;
    // Problems are keyed by the model the count counts: a retired tick by its catalog row (two
    // spellings of one retired row are one model for `modelIdSetMembers`), a served model by its id.
    let key = "";
    if (staleRotationTicks([entry]).length > 0) {
      const id = setMemberModelId(entry);
      if (servedIds.has(id.toLowerCase())) continue;
      problem = { model: entry.trim(), why: "no longer offered" };
      key = `retired ${(displaySlugFor(id) || id).toLowerCase()}`;
    } else {
      const id = servableSetMemberIds([entry])[0];
      if (id && noKey(id)) problem = { model: id, why: "no key" };
      key = `served ${(id ?? "").toLowerCase()}`;
    }
    if (!problem) continue;
    if (named.has(key)) continue;
    named.add(key);
    problems.push(problem);
  }
  return problems;
}

/**
 * The note that says which chosen models a run will skip, decided from keys (and, for an unmarked
 * retired tick, the catalog: such a tick is never used), never a promise of a failover the run will
 * not do (owner ruling 7).  `keyStatusKnown` false: the page could not read which providers have a
 * key, and the note says so.  Undefined when there is nothing to say.
 */
export function chosenModelsCanRunNote(input: {
  seat: StrategySeat;
  chosenCount: number;
  problems: readonly ChosenModelProblem[];
  keyStatusKnown: boolean;
  hasFallbacks: boolean;
  /** The team holds one model saved as a single model (not a list).  Ruling 7's start at the
   *  fallback models is the runner's rule for a team with a chosen LIST; for a single model this
   *  page promises no failover (Run Once refuses a Green model without a key outright, in
   *  app/api/strategy/run/route.ts), only that the run says why. */
  single?: boolean;
}): string | undefined {
  const { seat, chosenCount, problems, keyStatusKnown, hasFallbacks, single } = input;
  const unknown = keyStatusKnown
    ? ""
    : `Key status could not be read, so this page cannot tell which models have a key.${SENTENCE_GAP}A model without a key is skipped when a run reaches it, and the run record says so.`;
  if (chosenCount === 0 || problems.length === 0) return unknown || undefined;
  const list = problems.map((problem) => `${problem.model} (${problem.why})`).join(", ");
  const addKey = problems.some((problem) => problem.why === "no key") ? `${SENTENCE_GAP}Add a key under Connections → API keys.` : "";
  const tail = unknown ? `${SENTENCE_GAP}${unknown}` : "";
  if (problems.length < chosenCount) {
    const one = problems.length === 1;
    return `${list}: a run skips ${one ? "it" : "them"} and its record says so.${addKey}${tail}`;
  }
  if (single) {
    // ST-4692 repair (S8): for one chosen model with no key, the fallback models are not tried
    // (a lead decision whether ruling 7 should start them); the page says so instead of leaving it
    // unsaid.
    const notTried =
      hasFallbacks && problems.some((problem) => problem.why === "no key")
        ? `${SENTENCE_GAP}The fallback models are not tried when the chosen model has no key.`
        : "";
    return seat === "green"
      ? `${list}: a run cannot use it, and the run record says why.${notTried}${addKey}${tail}`
      : `${list}: a review cannot use it, and the trade's card says why.${notTried}${addKey}${tail}`;
  }
  const after =
    seat === "green"
      ? hasFallbacks
        ? "so a run starts at the fallback models; if none of those can run either, the run stops with a message that names them"
        : "and no fallback models are listed, so a run stops with a message that names them"
      : hasFallbacks
        ? "so a review starts at the fallback models; if none of those can review either, the opening waits for your approval"
        : "and no fallback models are listed, so every risk-adding opening waits for your approval";
  return `None of the chosen models can run right now: ${list}, ${after}.${addKey}${tail}`;
}
