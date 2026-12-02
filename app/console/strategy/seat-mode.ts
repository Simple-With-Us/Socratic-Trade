/** Single Model | Model Set, one per seat on the Strategy page (ST-4692 review, lead decision D15,
 *  findings ui-copy-intent-3, -15 and -18).  Pure: every transition of a seat's mode control is one
 *  call that returns the next view state and the exact PUT /api/policy patch, so the rules can be
 *  unit-tested without rendering the page (test/strategy-seat-mode.test.ts).
 *
 *  Storage is unchanged: a seat on Model Set holds the sentinel "__rotate__" as its model plus its
 *  stored set (`llmRotationModels` / `redTeamRotationModels`).  The rules this module keeps:
 *   - Nothing is saved until the set holds a model.  A seat that holds a concrete model starts its
 *     set with that model in ONE save (sentinel plus that model, added to any set stored from an
 *     earlier session); an unset seat shows the checklist and saves the sentinel together with its
 *     first tick.
 *   - A set change that would leave no model is refused, never saved as an empty list, because the
 *     sentinel with an empty list means "draw from every offered model".  That meaning is reached
 *     only through the explicit, confirmed "Draw From Every Offered Model" action.
 *   - Switching back to Single Model restores the model the seat held before (including an unset
 *     Red seat), or shows the select empty ("pending") and saves nothing until a model is chosen.
 *   - Everything that says what the SAVED seat does (the "finish switching" warning, the summary
 *     line, the fallback-field swap, the custom-cost notice) reads the saved seat, never a custom id
 *     that is still being typed. */

import { catalogEntryFor, displaySlugFor } from "@/lib/llm-model-catalog";
import { isModelRotationSentinel } from "@/lib/llm-reasoning";
import { isSameModelLine } from "@/lib/model-identity";
import {
  HAND_TYPED_SET_MEMBER_MAX_ID_LENGTH,
  ROTATION_SELECTION_MAX_ENTRIES,
  handTypedSetMember,
  isOwnerExplicitSameModelPair,
  normalizeRotationModelSelection,
  plainSetMemberIds,
  servableSetMemberIds,
  storedSeatModelLines,
  type StoredSeatModelPolicy
} from "@/lib/model-rotation-selection";
import { ownModelId } from "@/lib/model-own-id";
import type { LlmReasoningEffort } from "@/lib/types";
import { CUSTOM_MODEL_ID_SEED, ROTATE_ALL_MODELS_ID } from "../../ui/llm-model-catalog";
import { SENTENCE_GAP } from "../lib/format";

export type SeatModelMode = "single" | "set";
export type StrategySeat = "green" | "red";

/** The value of Red's explicit "Not Set" choice while a switch back to Single Model is pending
 *  (ui-copy-intent-15a).  It differs from the placeholder's "" so it can be picked in one step, and
 *  it is never saved as a model id: a pick of it saves `redTeamLlmModel: null`. */
export const RED_NOT_SET_CHOICE = "__red_not_set__";

/** What the saved policy holds for one seat. */
export interface SeatSaved {
  model: string;
  set: readonly string[];
}

/** The page's client state for one seat's model controls. */
export interface SeatModeState {
  /** Optimistic seat model written by this page (null: follow the saved policy). */
  model: string | null;
  /** Optimistic set written by this page (null: follow the saved policy). */
  set: readonly string[] | null;
  /** A custom model id being typed under Single Model.  Never saved until it is committed. */
  customDraft: string | null;
  /** Single Model was pressed on a seat with no model to restore: the select is shown empty and the
   *  saved seat keeps its set until a model is chosen. */
  singlePending: boolean;
  /** Model Set was pressed on an unset seat: the checklist is shown and nothing is saved until the
   *  set holds a model. */
  setPending: boolean;
  /** "Draw From Every Offered Model" was pressed and waits for its confirmation. */
  confirmEveryModel: boolean;
  /** The seat's model before it moved to a set in this session: a model id, "" when the seat was
   *  unset, null when not known (the set was saved before this page loaded). */
  earlierSingle: string | null;
}

export const INITIAL_SEAT_MODE_STATE: SeatModeState = {
  model: null,
  set: null,
  customDraft: null,
  singlePending: false,
  setPending: false,
  confirmEveryModel: false,
  earlierSingle: null
};

/** The exact PUT /api/policy body a transition saves (the page adds the seat's reasoning effort). */
export interface SeatModePatch {
  llmModel?: string;
  llmRotationModels?: string[];
  redTeamLlmModel?: string | null;
  redTeamRotationModels?: string[];
}

export type SeatModeAction =
  | { type: "switch-mode"; to: SeatModelMode }
  | { type: "change-set"; next: readonly string[] }
  | { type: "use-stored-set" }
  | { type: "request-every-model" }
  | { type: "confirm-every-model" }
  | { type: "cancel-every-model" }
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

/** What the page shows for one seat. */
export interface SeatModeView {
  /** Which editor the seat shows. */
  mode: SeatModelMode;
  /** The model the seat holds now (optimistic), never a custom id that is still being typed. */
  committedModel: string;
  /** The seat holds the sentinel (it is on Model Set, or draws from every offered model). */
  onSet: boolean;
  /** On the sentinel with no stored member: the seat draws from every offered model. */
  everyOfferedModel: boolean;
  /** The set the checklist shows. */
  set: readonly string[];
  /** The value of the Single Model select. */
  selectValue: string;
  /** Single Model is shown while the saved seat still draws from its set. */
  finishSwitchWarning: boolean;
  /** Model Set is shown on an unset seat and nothing is saved yet. */
  setNotSavedYet: boolean;
  /** The named fallback field is shown (the seat is not on the sentinel).  On a set the list still
   *  applies, after the set's other models (owner ruling 7); editing it there is the team field
   *  rework, a later step, and until then SetFailoverNote names the saved list and its order. */
  showFallbackField: boolean;
}

const isRotate = (model: string | null | undefined): boolean => isModelRotationSentinel(model);

const seatSetField = (seat: StrategySeat) => (seat === "green" ? "llmRotationModels" : "redTeamRotationModels");

function modelPatch(seat: StrategySeat, model: string): SeatModePatch {
  // An empty Red seat is saved as null: the policy route strips it back to absent, which is how
  // the optional field is cleared (an empty string is refused).
  return seat === "green" ? { llmModel: model } : { redTeamLlmModel: model || null };
}

function setPatch(seat: StrategySeat, set: readonly string[]): SeatModePatch {
  return { [seatSetField(seat)]: [...set] } as SeatModePatch;
}

/** The seat model the page holds now: its own optimistic write, else the saved policy. */
export function committedSeatModel(saved: SeatSaved, state: SeatModeState): string {
  return state.model ?? saved.model;
}

/** The set the seat holds now: its own optimistic write, else the saved policy. */
export function currentSeatSet(saved: SeatSaved, state: SeatModeState): readonly string[] {
  return state.set ?? saved.set;
}

export function seatModeView(saved: SeatSaved, state: SeatModeState): SeatModeView {
  const committedModel = committedSeatModel(saved, state);
  const onSet = isRotate(committedModel);
  const set = currentSeatSet(saved, state);
  const mode: SeatModelMode = state.setPending ? "set" : state.singlePending ? "single" : onSet ? "set" : "single";
  return {
    mode,
    committedModel,
    onSet,
    everyOfferedModel: onSet && plainSetMemberIds(set).length === 0,
    set,
    selectValue: state.customDraft ?? (onSet ? "" : committedModel),
    finishSwitchWarning: mode === "single" && onSet,
    setNotSavedYet: state.setPending && !onSet,
    showFallbackField: !onSet
  };
}

/**
 * The set entry a Single Model seat's model becomes when the seat moves to a set: an offered
 * catalog model as its display slug; a retired row the owner migrated forward as the model it now
 * runs as; anything else (a retired row with no migration, a custom id) as a hand-typed member, so
 * it runs exactly as the single seat ran it (lead decision D3).  An unmarked retired entry would be
 * ignored at run time and leave the set with nothing to run.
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

const SET_NEEDS_A_MODEL =
  `A Model Set needs at least one model.${SENTENCE_GAP}To use one model, switch to Single Model; to draw from every offered model, use Draw From Every Offered Model.`;
const SET_NEEDS_A_SERVABLE_MODEL = "Keep at least one model in the set that is still offered or was added by hand.";
const setFullError = (model: string): string =>
  `The saved set already holds ${ROTATION_SELECTION_MAX_ENTRIES} models, so ${model} cannot join it.${SENTENCE_GAP}Nothing was saved.`;
const PENDING_SET_NEEDS_A_MODEL = `Tick a model to start the set.${SENTENCE_GAP}Nothing is saved until the set holds one.`;

/**
 * One transition of one seat's model controls.  Pure: the caller applies `state` at once, saves
 * `patch` when present (with the seat's reasoning effort), and restores the previous state if the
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
    case "switch-mode": {
      if (action.to === view.mode) return { state };
      if (action.to === "set") {
        // A pending switch back: the saved seat is still on its set, so just show the set again.
        if (state.singlePending || view.onSet) {
          return { state: { ...state, singlePending: false, customDraft: null } };
        }
        if (!committed.trim()) {
          // An unset seat: show the checklist, save nothing until the set holds a model.
          return { state: { ...state, setPending: true, earlierSingle: "", customDraft: null, confirmEveryModel: false } };
        }
        // A concrete model: one save, the sentinel plus that model (lead decision D15).  A stored
        // set left from an earlier session keeps its ticks, and the seat's model joins it unless
        // the set already serves that model, so the seat's own model is always in the set it starts.
        const stored = currentSeatSet(saved, state);
        const entry = setEntryForSingleModel(committed);
        const joins = !setServes(stored, entry);
        const nextSet = joins ? [...stored, entry] : [...stored];
        if (joins) {
          const check = normalizeRotationModelSelection(seatSetField(seat), nextSet);
          if (!check.ok) {
            return {
              state,
              error:
                nextSet.length > ROTATION_SELECTION_MAX_ENTRIES
                  ? setFullError(committed)
                  : `${committed} cannot join a Model Set: a set entry is a model ID of at most ${HAND_TYPED_SET_MEMBER_MAX_ID_LENGTH} characters, using only letters, digits and . _ : / ~ -.`
            };
          }
        }
        const patch: SeatModePatch = {
          ...modelPatch(seat, ROTATE_ALL_MODELS_ID),
          ...(joins ? setPatch(seat, nextSet) : {})
        };
        return {
          state: {
            ...state,
            model: ROTATE_ALL_MODELS_ID,
            set: joins ? nextSet : state.set,
            customDraft: null,
            singlePending: false,
            setPending: false,
            confirmEveryModel: false,
            earlierSingle: committed
          },
          patch
        };
      }
      // To Single Model.
      if (state.setPending) {
        return { state: { ...state, setPending: false, confirmEveryModel: false } };
      }
      const earlier = state.earlierSingle;
      const cleared = { ...state, confirmEveryModel: false, customDraft: null };
      if (earlier && !isRotate(earlier)) {
        return { state: { ...cleared, model: earlier, singlePending: false }, patch: modelPatch(seat, earlier) };
      }
      if (earlier === "" && seat === "red") {
        // The Red seat was unset before it moved to a set: restore that (openings held for you).
        return { state: { ...cleared, model: "", singlePending: false }, patch: modelPatch(seat, "") };
      }
      // Green must always hold a model; with nothing to restore the switch waits for a pick.
      return { state: { ...cleared, singlePending: true } };
    }

    case "change-set": {
      const next = [...action.next];
      const hasMember = plainSetMemberIds(next).length > 0;
      const canRun = servableSetMemberIds(next).length > 0;
      if (view.setNotSavedYet) {
        if (!canRun) return { state, error: PENDING_SET_NEEDS_A_MODEL };
        return {
          state: { ...state, model: ROTATE_ALL_MODELS_ID, set: next, setPending: false, confirmEveryModel: false },
          patch: { ...modelPatch(seat, ROTATE_ALL_MODELS_ID), ...setPatch(seat, next) }
        };
      }
      if (!hasMember) return { state, error: SET_NEEDS_A_MODEL };
      const current = currentSeatSet(saved, state);
      if (!canRun && servableSetMemberIds([...current]).length > 0) return { state, error: SET_NEEDS_A_SERVABLE_MODEL };
      return { state: { ...state, set: next, confirmEveryModel: false }, patch: setPatch(seat, next) };
    }

    case "use-stored-set": {
      // An unset seat whose stored set can already run: use that set as it is, in one save.
      if (!view.setNotSavedYet || servableSetMemberIds([...currentSeatSet(saved, state)]).length === 0) return { state };
      return {
        state: { ...state, model: ROTATE_ALL_MODELS_ID, setPending: false, confirmEveryModel: false },
        patch: modelPatch(seat, ROTATE_ALL_MODELS_ID)
      };
    }

    case "request-every-model":
      return view.mode === "set" && !view.everyOfferedModel ? { state: { ...state, confirmEveryModel: true } } : { state };

    case "cancel-every-model":
      return { state: { ...state, confirmEveryModel: false } };

    case "confirm-every-model": {
      if (!state.confirmEveryModel) return { state };
      return {
        state: { ...state, model: ROTATE_ALL_MODELS_ID, set: [], setPending: false, confirmEveryModel: false },
        patch: { ...modelPatch(seat, ROTATE_ALL_MODELS_ID), ...setPatch(seat, []) }
      };
    }

    case "pick-model": {
      // The explicit Not Set choice is Red's only; it never reaches a save as a model id.
      if (seat === "green" && action.model === RED_NOT_SET_CHOICE) return { state };
      const picked = action.model === RED_NOT_SET_CHOICE ? "" : action.model.trim();
      // The select never offers the sentinel; the custom-id entry is a typing mode, not a model;
      // the Green seat is never saved without a model.
      if (isRotate(picked) || picked === CUSTOM_MODEL_ID_SEED || (seat === "green" && !picked)) return { state };
      const nextState: SeatModeState = {
        ...state,
        model: picked,
        customDraft: null,
        singlePending: false,
        setPending: false,
        confirmEveryModel: false
      };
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

/** Ids in a set that no catalog row knows (custom model ids).  They run at the seat's stored
 *  reasoning setting and are costed at the conservative custom rate. */
export function setCustomModelIds(set: readonly string[] | null | undefined): string[] {
  return servableSetMemberIds(set ? [...set] : []).filter((id) => !displaySlugFor(id));
}

/**
 * sets-runtime-1, lead decision D1: every Red set member that can run is on a model line the Green
 * Team can propose with.  "explicit-pair": the owner put both seats on that one model, so Red
 * reviews with it.  "may-hold": Red never reviews a trade its own line proposed, so such a trade
 * waits for the owner.  Undefined otherwise (Red not on a set, a set with nothing that can run,
 * Green unset or drawing from every offered model, or a Red member on another line).  Pass the
 * SAVED policy.
 */
export function redSetSharesGreenLine(policy: StoredSeatModelPolicy | null | undefined): "explicit-pair" | "may-hold" | undefined {
  if (!policy || !isRotate(policy.redTeamLlmModel)) return undefined;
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
 * The reasoning note under a seat on Model Set, where the manual effort control is hidden (ST-4692
 * review, ui-copy-intent-14 item 2 and ui-copy-intent-16).  It says what the server does:
 *  - the catalog model a run picks runs at its curated recommended level, Medium when it has none
 *    (src/lib/model-rotation.ts, the run-scoped policy effort);
 *  - a model tried after a failure is built from that same run-scoped effort, adjusted to what the
 *    model supports, not at its own curated level (src/lib/strategy.ts and src/lib/red-team.ts
 *    failover attempts);
 *  - an id no catalog row knows runs at the seat's stored effort, named here because no control
 *    for it is visible.
 */
export function rotationEffortNoteCopy(customIds: readonly string[], effortLabel: string): string {
  const base =
    `Reasoning is auto-set for the model each run picks, at its curated recommended level (models without one run Medium).` +
    `${SENTENCE_GAP}A model tried after a failure runs at the picked model's setting, adjusted to what it supports.`;
  if (customIds.length === 0) return base;
  const one = customIds.length === 1;
  return `${base}${SENTENCE_GAP}${customIds.join(", ")} ${one ? "is" : "are"} not in the catalog, so a run that picks ${one ? "it" : "one"} uses this seat's stored reasoning setting: ${effortLabel}.`;
}
