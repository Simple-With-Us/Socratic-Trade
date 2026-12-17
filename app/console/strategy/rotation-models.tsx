"use client";

/** The checklist of a team's "Green Model(s)" / "Red Model(s)" field (ST-4589, extended by
 *  ST-4692; owner rulings 3, 4, 5 and 7, Dec 2, 2026).  Shown when a team draws from two or more
 *  models, draws from every offered model, or while "Add Another Model" is open.  The owner ticks
 *  which catalog models the team may use, may add model ids by hand, and chooses how a run picks
 *  among them ("Equal odds" or "Favor less-used models").  The chosen models are the team's only
 *  pool; its named fallback models follow them (ruling 7).  Drawing from every offered model (the
 *  draw marker with an empty list) is reached only through the confirmed "Every Offered Model"
 *  action, never by unticking the last model (lead decision D15; the page refuses that change).
 *  Groups and rows come from the catalog-driven picker groups, so catalog rows added or removed
 *  later need no change here.  Persists through the parent's policy save (`llmRotationModels` /
 *  `redTeamRotationModels`, and `llmRotationMode` / `redTeamRotationMode`).  No visible text here
 *  says "seat", "mode", "rotation", "thin history" or "Model Set" (owner ruling 3); code names keep
 *  the older words. */

import { useState, type ReactNode } from "react";
import { catalogEntryFor, displaySlugFor, isRetiredCatalogModel, isRotationOptInOnly, type ModelCapability } from "@/lib/llm-model-catalog";
import { isModelRotationSentinel } from "@/lib/llm-reasoning";
import { isCatalogPrimaryId, ownModelId } from "@/lib/model-own-id";
import {
  HAND_TYPED_SET_MEMBER_MAX_ID_LENGTH,
  OVER_LENGTH_MODEL_ID_REASON,
  ROTATION_SELECTION_MAX_ENTRIES,
  handTypedSetMember,
  isHandTypedSetMember,
  isModelIdText,
  modelIdSetMembers,
  nonModelListEntries,
  overLongListEntries,
  sameModelRepeatReason,
  sameModelRepeatSentence,
  sameModelRepeats,
  servableSetMemberIds,
  setMemberModelId
} from "@/lib/model-rotation-selection";
import { MODEL_SET_METHOD_LABELS, MODEL_SET_ORDER_SENTENCE } from "@/lib/model-set-labels";
import type { ModelSetRotationMode } from "@/lib/types";
import { capabilityMark } from "../lib/model-credentials";
import { CURATED_LLM_MODEL_GROUPS, CURATED_LLM_MODEL_IDS } from "../../ui/llm-model-catalog";
import { SENTENCE_GAP } from "../lib/format";
import { Btn, Segmented, TextInput } from "../ui/primitives";
import { SaveStatus } from "../ui/save-status";
import type { AutoSaveStatus } from "../lib/useAutoSave";

/** Next selection after toggling one model: catalog models in catalog order, then any stored
 *  non-catalog ids kept as they were (the checklist never silently drops them). */
export function toggleRotationModel(current: readonly string[], model: string, checked: boolean): string[] {
  const set = new Set(current);
  if (checked) set.add(model);
  else set.delete(model);
  const catalog = CURATED_LLM_MODEL_IDS.filter((id) => set.has(id));
  const custom = current.filter((id) => !CURATED_LLM_MODEL_IDS.includes(id) && set.has(id));
  return [...catalog, ...custom];
}

/** The models "Select All" ticks: every catalog model in the default pool (so "all ticked" and
 *  "every offered model" pick from the same models), plus any opt-in-only model (cost-excluded or
 *  Code CLI-only) the owner ALREADY ticked, plus stored non-catalog ids.  Opt-in models are never
 *  ticked by Select All; they need their own explicit tick. */
export function selectAllRotationModels(current: readonly string[]): string[] {
  const set = new Set(current);
  const catalog = CURATED_LLM_MODEL_IDS.filter((id) => !isRotationOptInOnly(id) || set.has(id));
  const custom = current.filter((id) => !CURATED_LLM_MODEL_IDS.includes(id));
  return [...catalog, ...custom];
}

/** Stored ticks that are RETIRED catalog rows and were NOT added by hand.  Policies are not
 *  migrated, so these can sit in a saved list; they are never used (a stored tick cannot tell an
 *  explicit choice from a model the catalog retired later), and the checklist shows them under "No
 *  Longer Offered" so the owner can see and untick them.  A retired row added by hand carries the
 *  marker and is used instead (lead decision D3). */
export function staleRotationTicks(current: readonly string[]): string[] {
  return current.filter((id) => !isHandTypedSetMember(id) && !CURATED_LLM_MODEL_IDS.includes(id) && isRetiredCatalogModel(id));
}

/** Stored entries listed under Custom Model IDs: every entry added by hand (the marker, D3), and
 *  unmarked ids that were never catalog rows (custom ids saved before the marker existed).  They
 *  ARE used, whenever the id resolves to a provider this account holds a key for. */
export function customRotationModelIds(current: readonly string[]): string[] {
  return current.filter((id) =>
    isHandTypedSetMember(id) ? setMemberModelId(id) !== "" : !CURATED_LLM_MODEL_IDS.includes(id) && !isRetiredCatalogModel(id)
  );
}

/** Row label for a retired tick. */
export function staleRotationTickLabel(model: string): string {
  return `${model} (retired — not served)`;
}

/** A stored entry's model id as the checklist names it: the marker removed, and an id over the
 *  length cap cut to 61 characters plus "..." (the form the save's own messages use). */
function shownListEntry(entry: string): string {
  const id = setMemberModelId(entry);
  return id.length > HAND_TYPED_SET_MEMBER_MAX_ID_LENGTH ? `${id.slice(0, HAND_TYPED_SET_MEMBER_MAX_ID_LENGTH - 3)}...` : id;
}

/** Row label for an entry under Custom Model IDs: what it runs as, and that it was added by hand.
 *  The stored "custom:" marker is never shown.  `sameAs` (ST-4692 r2, C-C): the stored entry a run
 *  serves in this entry's place (`sameModelRepeats`), so the row gives the reason the sentence
 *  outside the list and the run's Model Notes give (`sameModelRepeatReason`, ST-4692 r3 W4) inside
 *  its own frame, instead of "served when its key resolves". */
export function customRotationModelLabel(entry: string, sameAs?: string): string {
  const id = setMemberModelId(entry);
  const byHand = isHandTypedSetMember(entry);
  // An entry stored before the newer rules (the draw marker, or an id with a space): never used,
  // and the next save leaves it out and says so (settings worker, `droppedEntries`).  ST-4692
  // repair (web-11): the draw marker is named "an old setting", never shown raw.
  if (isModelRotationSentinel(id)) return "An old setting (not a model ID — never used; the next save leaves it out)";
  if (!isModelIdText(id)) return `${id} (not a model ID — never used; the next save leaves it out)`;
  // ST-4692 final review (settings-contract-2, owner ruling 1 "a stored list entry over the length
  // cap"): a run never serves a chosen entry over 64 characters (setEntryServing ignores it), and
  // the next save drops it (`legacy_entry`), so it is never labelled "served when its key resolves".
  // ST-4692 r2 (C-B): the reason is the shared words (OVER_LENGTH_MODEL_ID_REASON), never "not a
  // model ID"; the sentence outside the list (`overLongEntrySentence`) says the same.
  if (id.length > HAND_TYPED_SET_MEMBER_MAX_ID_LENGTH) {
    return `${shownListEntry(entry)} (${OVER_LENGTH_MODEL_ID_REASON} — never used; the next save leaves it out)`;
  }
  if (sameAs !== undefined && setMemberModelId(sameAs)) {
    return `${id} (${byHand ? "added by hand — " : ""}${sameModelRepeatReason(entry, sameAs)})`;
  }
  const row = catalogEntryFor(id);
  const runsAs = servableSetMemberIds([entry])[0];
  if (row && runsAs && ownModelId(runsAs) !== ownModelId(id)) {
    return `${id} (${byHand ? "added by hand — " : ""}runs as ${runsAs})`;
  }
  if (row?.retired && byHand) return `${id} (older model added by hand — runs as typed, at its own catalog price)`;
  return byHand ? `${id} (added by hand — served when its key resolves)` : `${id} (custom ID — served when its key resolves)`;
}

/** The own model a stored entry is served as (lead decision D4), or its plain id when it is never
 *  served.  Two entries with one key are one member. */
function memberKey(entry: string): string {
  const served = servableSetMemberIds([entry])[0] ?? setMemberModelId(entry);
  return ownModelId(served) || served.toLowerCase();
}

/**
 * Add a typed model id to a team's chosen models (lead decision D3).
 *   - An offered catalog model typed by its own id ticks that model, silently.
 *   - An older id the catalog now serves as a current model (a legacy alias, or a retired row the
 *     owner migrated forward) ticks the current model and says so in `notice`.
 *   - A retired row with no migration, and any id the catalog does not know, is stored as typed with
 *     the hand-typed marker ("custom:<id>"), so it runs exactly as typed (a retired row at its own
 *     wire id and price).  The screen shows the id without the marker.
 * Returns the unchanged list plus a reason when the id cannot be added.
 */
export function addCustomRotationModel(
  current: readonly string[],
  raw: string
): { next: string[]; error?: string; notice?: string } {
  const unchanged = [...current];
  const id = setMemberModelId(raw.trim());
  if (!id) return { next: unchanged, error: "Type a model ID first." };
  if (id.length > HAND_TYPED_SET_MEMBER_MAX_ID_LENGTH) {
    return { next: unchanged, error: `A model ID is at most ${HAND_TYPED_SET_MEMBER_MAX_ID_LENGTH} characters.` };
  }
  if (isModelRotationSentinel(id)) return { next: unchanged, error: "That is not a model ID." };
  if (!isModelIdText(id)) return { next: unchanged, error: "A model ID may use only letters, digits and . _ : / ~ - characters." };
  const row = catalogEntryFor(id);
  if (row && !row.retired) {
    const next = toggleRotationModel(current, row.displaySlug, true);
    const ownId = isCatalogPrimaryId(id) && ownModelId(id) === row.displaySlug;
    return ownId ? { next } : { next, notice: `${id} now runs as ${row.displaySlug}, so ${row.displaySlug} is ticked.` };
  }
  if (row?.migrateSelectionsTo) {
    const target = displaySlugFor(row.migrateSelectionsTo);
    if (target && CURATED_LLM_MODEL_IDS.includes(target)) {
      return { next: toggleRotationModel(current, target, true), notice: `${id} was replaced by ${target}, so ${target} is ticked.` };
    }
    return { next: unchanged, error: `${row.displaySlug} is no longer offered.` };
  }
  const entry = handTypedSetMember(id);
  const key = memberKey(entry);
  // A retired row added by hand replaces its old, unused tick: the tick becomes the used entry.
  const kept = row ? current.filter((stored) => !(staleRotationTicks([stored]).length > 0 && catalogEntryFor(stored) === row)) : unchanged;
  if (kept.some((stored) => servableSetMemberIds([stored]).length > 0 && memberKey(stored) === key)) {
    return { next: unchanged, error: "That model ID is already chosen." };
  }
  if (kept.length >= ROTATION_SELECTION_MAX_ENTRIES) {
    return { next: unchanged, error: `At most ${ROTATION_SELECTION_MAX_ENTRIES} models can be chosen.` };
  }
  return { next: [...kept, entry] };
}

/** One helper sentence per pick method (owner rulings 2 and 3). */
export const MODEL_SET_MODE_HELP: Record<ModelSetRotationMode, string> = {
  random: "Equal odds: each run picks one of the chosen models, each with the same chance.",
  "thin-history":
    "Favor less-used models: each run leans toward the chosen models this team has used least, counting this team's answered calls over all time."
};

/** Helper under Add Custom Model ID (lead decision D3). */
export const CUSTOM_MODEL_ID_HELP =
  `Type an exact provider model ID.${SENTENCE_GAP}It is added by hand and runs exactly as typed when a key for its provider resolves, also an older model that is no longer offered.${SENTENCE_GAP}An older ID that now runs as a current model ticks that model instead.`;

/** Lead decision D5, shown under Favor less-used models (with Equal odds every model has the same
 *  chance anyway).  The failure count lives in the app's memory (src/lib/model-rotation-failure-streak.ts),
 *  so a restart clears it. */
export const MODEL_SET_FAILING_MEMBER_NOTE =
  `A model that has failed twice or more in a row, the last time within six hours, gets lower odds until it answers again.${SENTENCE_GAP}This failure count starts over when the app restarts.`;

/**
 * What a team that draws from two or more models does, one honest sentence per rule (ST-4692
 * review, ui-copy-intent-14; lead decisions D1 and D16; owner ruling 7).  Kept beside the checklist
 * so the copy and the code can be read together.
 */
export function modelSetRulesCopy(seat: "green" | "red"): string[] {
  const noneCanRun =
    seat === "green"
      ? "If none of the chosen models can run, a run starts at the fallback models; if none of those can run either, the run stops with a message that names them."
      : "If none of the chosen models can review, the review starts at the fallback models; if none of those can review either, the opening waits for your approval.";
  const independence =
    seat === "green"
      ? "While another chosen model can run, the Green Team avoids the Red Team's only model, so the Red Team can still review the trade."
      : "The Red Team never reviews a trade with the model line that proposed it, unless you put both teams on that one model yourself; a chosen or fallback model on that line is skipped, and the trade's card says so.";
  return [
    `${MODEL_SET_ORDER_SENTENCE}${SENTENCE_GAP}${noneCanRun}`,
    independence,
    "Two exceptions: a model served through the Code CLI has no failover, and when usage-budget enforcement downgrades an over-budget provider, the run can use that provider's cheaper model, which may not be one you chose; the run record says so."
  ];
}

/** ST-4692 repair (F1/S2): the most OTHER chosen models a run tries after its pick (the runner's
 *  `ROTATION_IMPLICIT_GREEN_FAILOVERS`, src/lib/model-rotation.ts, which this client file cannot
 *  import; pinned equal in test/rotation-models-stale-ticks.test.tsx). */
export const IN_SET_FAILOVER_LIMIT = 12;

/** Shown when more models are chosen than a run can try after its pick (F1/S2). */
export const FAILOVER_LIMIT_SENTENCE =
  `A run tries at most ${IN_SET_FAILOVER_LIMIT} other chosen models after its pick, so a failed call does not hold the run too long.${SENTENCE_GAP}Any past that are not tried in that run, and the run record lists them.`;

/** ST-4692 repair (web-5): the always-visible sentence for stored entries that are not model ids. */
export function notModelIdsSentence(ids: readonly string[]): string {
  const names = ids.map((id) => (isModelRotationSentinel(id) ? "an old setting" : id));
  const one = names.length === 1;
  return `Never used, because ${one ? "it is" : "they are"} not a model ID: ${names.join(", ")}.${SENTENCE_GAP}The next save leaves ${one ? "it" : "them"} out.`;
}

/** ST-4692 r2 (C-B; owner ruling 1, "a stored list entry over the length cap"): the always-visible
 *  sentence for one chosen entry whose model id is longer than 64 characters
 *  (`overLongListEntries`).  A run ignores it in a chosen list and the next save drops it
 *  (`legacy_entry`).  The id is shown without the marker, cut to 61 characters plus "...". */
export function overLongEntrySentence(entry: string): string {
  return `${shownListEntry(entry)} is ${OVER_LENGTH_MODEL_ID_REASON}, so it is never used.${SENTENCE_GAP}The next save leaves it out.`;
}

/** ST-4692 r2 (C-C; owner ruling 1), r3 (W4): the always-visible sentences, one per stored entry a
 *  run serves as the same model as another (`sameModelRepeats`), each once, in stored order.  Each
 *  is the shared `sameModelRepeatSentence` (src/lib/model-rotation-selection.ts): "<entry> is
 *  <reason>.", where the reason (`sameModelRepeatReason`) is exactly the one the run's Model Notes
 *  give the entry under "Chosen models left out" (`repeatedChosenEntryNote`). */
export function sameModelRepeatSentences(list: readonly string[]): string[] {
  return [...new Set(sameModelRepeats([...list]).map((repeat) => sameModelRepeatSentence(repeat.entry, repeat.sameAs)))];
}

/** The always-visible sentences, one per entry, for the chosen entries over the length cap. */
export function overLongEntrySentences(list: readonly string[]): string[] {
  return [...new Set(overLongListEntries([...list]).map(overLongEntrySentence))];
}

/**
 * How the "N models chosen" count splits (ST-4692 r2, C-B and C-C), so the parts always add up to
 * `chosen`, the count a run agrees with (`modelIdSetMembers`: each model once, an over-long id or
 * an entry that is not a model id left out, a pair the run serves as one counted once).
 *   - `ticked`: models chosen through an offered row's tick.
 *   - `byHand`: the other models a run can serve (added by hand, or a custom id saved before the
 *     marker existed).
 *   - `noLongerOffered`: retired ticks the count keeps (shown under No Longer Offered; never used).
 */
export function chosenCountParts(value: readonly string[]): { chosen: number; ticked: number; byHand: number; noLongerOffered: number } {
  const list = [...value];
  const chosen = modelIdSetMembers(list).length;
  const stale = new Set(staleRotationTicks(list));
  const notStale = modelIdSetMembers(list.filter((entry) => !stale.has(entry))).length;
  const ticked = Math.min(notStale, modelIdSetMembers(list.filter((entry) => CURATED_LLM_MODEL_IDS.includes(entry))).length);
  return { chosen, ticked, byHand: notStale - ticked, noLongerOffered: Math.max(0, chosen - notStale) };
}

/** Catalog models Select All would tick from scratch (the default pool). */
const SELECT_ALL_DEFAULT_IDS = CURATED_LLM_MODEL_IDS.filter((id) => !isRotationOptInOnly(id));

/** The confirmation text of "Every Offered Model" (lead decision D15): it says exactly what the
 *  team will then do. */
export const EVERY_OFFERED_MODEL_CONFIRM =
  `Draw from every offered model?${SENTENCE_GAP}Each run will then pick from every model offered here (except those marked only when ticked) instead of models you choose, and a failed model is followed by the fallback models, or by another offered model when none are listed.`;

/** The small mark next to a chosen model whose provider has no key (owner ruling 7). */
export const NO_KEY_MARK = "No key";

export function RotationModelChecklist({
  id,
  teamLabel,
  seat = "green",
  value,
  onChange,
  status,
  method,
  onMethodChange,
  emptyNote,
  everyModel,
  adding,
  noKey,
  capability,
  optionLabel,
  children
}: {
  id: string;
  /** The team's field label, "Green Model(s)" or "Red Model(s)" (MODEL_SET_TEAM_LABELS). */
  teamLabel: string;
  /** Which team the list belongs to: picks the rule sentences shown under the counts. */
  seat?: "green" | "red";
  /** The team's chosen models (saved, or this page's optimistic write). */
  value: readonly string[];
  /** Save the team's next ticks.  Return a sentence to refuse the change; nothing is saved then. */
  onChange: (next: string[]) => string | undefined | void;
  status: AutoSaveStatus;
  /** How a run picks among the chosen models: the EFFECTIVE method (owner ruling 5: a team with no
   *  method saved picks with Favor less-used models, and that option shows pressed). */
  method?: ModelSetRotationMode;
  /** Omit to render the checklist without the pick-method control (one model, or nothing ticked). */
  onMethodChange?: (method: ModelSetRotationMode) => void;
  /** Shown instead of the counts and rules while nothing is ticked. */
  emptyNote?: string;
  /** The explicit, confirmed "Every Offered Model" action (lead decision D15).  `active`: the team
   *  already draws from every offered model.  Omit to hide the action. */
  everyModel?: { active: boolean; confirming: boolean; onRequest: () => void; onConfirm: () => void; onCancel: () => void };
  /** "Add Another Model" is open: nothing is saved until a second model is ticked; Cancel closes it. */
  adding?: { onCancel: () => void };
  /** True for a model whose provider has no key (marked "No key" next to its tick). */
  noKey?: (model: string) => boolean;
  /** The shared per-model capability (ST-4723): "unverified" and "unknown" rows carry the mark
   *  both surfaces show, and stay selectable — an explicit opt-in is never hidden because the
   *  broker has not confirmed the model. */
  capability?: (model: string) => ModelCapability | undefined;
  /** A row's label (the Strategy page adds each model's cost per run and results). */
  optionLabel?: (catalogLabel: string, model: string) => string;
  /** Notes from the page about this team, shown under the rules. */
  children?: ReactNode;
}) {
  const [customDraft, setCustomDraft] = useState("");
  const [customError, setCustomError] = useState<string | null>(null);
  const [customNotice, setCustomNotice] = useState<string | null>(null);
  const [changeError, setChangeError] = useState<string | null>(null);
  // Open on first paint when the owner just pressed Add Another Model, so the list to tick is in view.
  const [initiallyOpen] = useState(() => Boolean(adding));
  const ticked = new Set(value);
  const stale = staleRotationTicks(value);
  // ST-4692 repair (web-5): an entry stored before the newer rules that is not a model id is never
  // used, so it is not counted as chosen or added by hand, and a sentence outside the disclosure
  // names it.
  const notModelIds = nonModelListEntries(value);
  // The rows under Custom Model IDs.  An over-long entry and an entry a run serves as the same model
  // as another keep their row (so they can be unticked), labelled by what a run does with them, but
  // neither counts as a chosen model (ST-4692 r2, C-B and C-C).
  const custom = customRotationModelIds(value).filter((entry) => !notModelIds.includes(setMemberModelId(entry) || entry.trim()));
  // ST-4692 r2 (C-B, C-C): named outside the disclosure, whatever the count, like the entries that
  // are not model ids.
  const overLongSentences = overLongEntrySentences(value);
  const repeatSentences = sameModelRepeatSentences(value);
  const servedInPlaceOf = new Map<string, string>();
  for (const repeat of sameModelRepeats([...value])) {
    if (repeat.entry !== repeat.sameAs && !servedInPlaceOf.has(repeat.entry)) servedInPlaceOf.set(repeat.entry, repeat.sameAs);
  }
  // The count a run agrees with, split so its parts add up (C-C).
  const parts = chosenCountParts(value);
  const chosenCount = parts.chosen;
  // ST-4692 repair (F1/S2): a run tries at most this many OTHER chosen models after its pick; any
  // past that limit are not tried and the run record lists them.
  const pastFailoverLimit = chosenCount > IN_SET_FAILOVER_LIMIT + 1;
  const pickMethod: ModelSetRotationMode = method ?? "thin-history";
  const headingId = `${id}-heading`;
  const customInputId = `${id}-custom-id`;
  const noKeyMark = (model: string) =>
    noKey?.(model) ? (
      <span className="ml-1 text-[length:var(--con-fs-xs)] font-semibold text-[color:var(--con-warn)]">({NO_KEY_MARK})</span>
    ) : null;
  /** Hand a change to the page; true when it was accepted (and is being saved). */
  const applyChange = (next: string[]): boolean => {
    const refused = onChange(next);
    setChangeError(typeof refused === "string" ? refused : null);
    return typeof refused !== "string";
  };
  const addCustom = () => {
    const { next, error, notice } = addCustomRotationModel(value, customDraft);
    if (error) {
      setCustomError(error);
      setCustomNotice(null);
      return;
    }
    if (!applyChange(next)) return;
    setCustomError(null);
    setCustomNotice(notice ?? null);
    setCustomDraft("");
  };
  const summary = everyModel?.active
    ? "every offered model"
    : chosenCount > 0
      ? `${chosenCount} chosen`
      : "nothing chosen";
  return (
    <div
      role="group"
      aria-labelledby={headingId}
      className="rounded-control border border-[color:var(--con-line)] bg-[color:var(--con-surface-2)] p-3"
    >
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span id={headingId} className="text-[length:var(--con-fs-sm)] font-semibold">
          {teamLabel}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <SaveStatus status={status} />
          <Btn
            size="sm"
            onClick={() => applyChange(selectAllRotationModels(value))}
            disabled={SELECT_ALL_DEFAULT_IDS.every((model) => ticked.has(model))}
            aria-label={`Select All models for the ${teamLabel}`}
          >
            Select All
          </Btn>
          {everyModel && !everyModel.active && !everyModel.confirming && (
            <Btn size="sm" onClick={everyModel.onRequest} aria-label={`${teamLabel}: use every offered model`}>
              Every Offered Model
            </Btn>
          )}
          {adding && (
            <Btn size="sm" onClick={adding.onCancel} aria-label={`${teamLabel}: cancel adding a model`}>
              Cancel
            </Btn>
          )}
        </div>
      </div>
      {/* Select All saves at once with no confirmation, as on main: every tick it makes is visible
          in the list and can be unticked (owner: no extra ceremony on adjustable settings).  Every
          Offered Model keeps its confirmation (lead decision D15) because it stops using the ticks. */}
      {everyModel?.confirming && (
        <div className="mb-2 flex flex-col gap-2 rounded-control border border-[color:var(--con-warn-border)] bg-[color:var(--con-warn-soft)] p-2 text-[length:var(--con-fs-xs)] text-[color:var(--con-warn)]">
          <p>{EVERY_OFFERED_MODEL_CONFIRM}</p>
          <div className="flex flex-wrap gap-2">
            <Btn size="sm" onClick={everyModel.onConfirm}>
              Yes, Use Every Offered Model
            </Btn>
            <Btn size="sm" onClick={everyModel.onCancel}>
              Cancel
            </Btn>
          </div>
        </div>
      )}
      {chosenCount > 0 ? (
        <div className="mb-2 flex flex-col gap-1 text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
          <p>
            {`${chosenCount} ${chosenCount === 1 ? "model" : "models"} chosen (${parts.ticked} ticked${parts.byHand > 0 ? `, ${parts.byHand} added by hand` : ""}${parts.noLongerOffered > 0 ? `, ${parts.noLongerOffered} no longer offered` : ""}).${SENTENCE_GAP}Select All leaves the models marked only when ticked to you.${stale.length > 0 ? `${SENTENCE_GAP}Ticks under No Longer Offered are never used; untick them.` : ""}`}
          </p>
          {chosenCount >= 2 && modelSetRulesCopy(seat).map((sentence) => <p key={sentence}>{sentence}</p>)}
          {pastFailoverLimit && <p className="text-[color:var(--con-warn)]">{FAILOVER_LIMIT_SENTENCE}</p>}
        </div>
      ) : (
        <p className="mb-2 text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
          {emptyNote ?? `Nothing is ticked.${SENTENCE_GAP}Tick the models this team may use.`}
        </p>
      )}
      {/* ST-4692 final review (console-ui-4): shown whatever the count, so a list whose only entries
          are not model ids (["bad id"], the old marker) still names them; the custom list below
          leaves them out. */}
      {notModelIds.length > 0 && (
        <p className="mb-2 text-[length:var(--con-fs-xs)] text-[color:var(--con-warn)]">{notModelIdsSentence(notModelIds)}</p>
      )}
      {overLongSentences.map((sentence) => (
        <p key={sentence} className="mb-2 text-[length:var(--con-fs-xs)] text-[color:var(--con-warn)]">
          {sentence}
        </p>
      ))}
      {repeatSentences.map((sentence) => (
        <p key={sentence} className="mb-2 text-[length:var(--con-fs-xs)] text-[color:var(--con-warn)]">
          {sentence}
        </p>
      ))}
      {changeError && (
        <p role="alert" className="mb-2 text-[length:var(--con-fs-xs)] text-[color:var(--con-warn)]">
          {changeError}
        </p>
      )}
      {children}
      {onMethodChange && (
        <div className="mb-3 flex flex-col gap-1">
          {/* The two pick methods, named as on main's live pool settings (ST-4692, PR #5525).  A
              team with no method saved picks with Favor less-used models (owner ruling 5), and the
              page passes that effective method, so an option is always pressed. */}
          <Segmented<ModelSetRotationMode>
            ariaLabel={`How each run picks from the ${teamLabel}`}
            value={pickMethod}
            onChange={onMethodChange}
            options={[
              { value: "random", label: MODEL_SET_METHOD_LABELS.random },
              { value: "thin-history", label: MODEL_SET_METHOD_LABELS["thin-history"] }
            ]}
          />
          <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">{MODEL_SET_MODE_HELP[pickMethod]}</p>
          {pickMethod === "thin-history" && (
            <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">{MODEL_SET_FAILING_MEMBER_NOTE}</p>
          )}
        </div>
      )}
      {/* main's ST-4692 pool settings (PR #5525) made the model checklist collapsible.  The
          counts and rules, the every-model confirmation, a refused change, the page's notes and
          the pick method above stay visible while it is closed. */}
      <details open={initiallyOpen}>
      <summary className="mb-2 cursor-pointer text-[length:var(--con-fs-sm)] font-semibold">
        {`Choose Models · ${summary}`}
      </summary>
      <div className="flex flex-col gap-3">
        {CURATED_LLM_MODEL_GROUPS.filter((group) => group.options.length > 0).map((group) => (
          <fieldset key={group.provider} className="min-w-0">
            <legend className="mb-1 text-[length:var(--con-fs-xs)] font-semibold text-[color:var(--con-muted)]">
              {group.label}
            </legend>
            <div className="grid gap-1 sm:grid-cols-2">
              {group.options.map((option) => {
                const inputId = `${id}-${option.value}`;
                const excluded = isRotationOptInOnly(option.value);
                const checked = ticked.has(option.value);
                const capabilityText = capabilityMark(capability?.(option.value));
                return (
                  <label
                    key={option.value}
                    htmlFor={inputId}
                    className="flex min-w-0 items-start gap-2 text-[length:var(--con-fs-sm)]"
                  >
                    <input
                      id={inputId}
                      type="checkbox"
                      className="mt-1 shrink-0"
                      checked={checked}
                      onChange={(event) => applyChange(toggleRotationModel(value, option.value, event.target.checked))}
                    />
                    <span className="min-w-0 break-words">
                      {optionLabel ? optionLabel(option.label, option.value) : option.label}
                      {option.tier && (
                        <span className="ml-1 text-[color:var(--con-faint)]">{option.tier}</span>
                      )}
                      {excluded && (
                        <span className="ml-1 text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
                          (only when ticked)
                        </span>
                      )}
                      {capabilityText && (
                        <span
                          className="ml-1 text-[length:var(--con-fs-xs)] text-[color:var(--con-warn)]"
                          title={`The route's broker has not confirmed this exact model.\u00A0 Choosing it is an explicit opt-in: it stays listed and selectable, and a run refuses it until the broker confirms it.`}
                        >
                          {capabilityText}
                        </span>
                      )}
                      {checked && noKeyMark(option.value)}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        ))}
        <fieldset className="min-w-0">
          <legend className="mb-1 text-[length:var(--con-fs-xs)] font-semibold text-[color:var(--con-muted)]">
            Custom Model IDs
          </legend>
          {custom.length > 0 && (
            <div className="mb-2 grid gap-1 sm:grid-cols-2">
              {custom.map((entry) => {
                // The DOM id uses the model id, not the stored marker.
                const inputId = `${id}-${isHandTypedSetMember(entry) ? "typed" : "custom"}-${setMemberModelId(entry)}`;
                const runsAs = servableSetMemberIds([entry])[0] ?? setMemberModelId(entry);
                return (
                  <label key={entry} htmlFor={inputId} className="flex min-w-0 items-start gap-2 text-[length:var(--con-fs-sm)]">
                    <input
                      id={inputId}
                      type="checkbox"
                      className="mt-1 shrink-0"
                      checked
                      onChange={(event) => applyChange(toggleRotationModel(value, entry, event.target.checked))}
                    />
                    <span className="min-w-0 break-words">
                      {customRotationModelLabel(entry, servedInPlaceOf.get(entry.trim()))}
                      {noKeyMark(runsAs)}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
          <div className="flex flex-wrap items-start gap-2">
            <label htmlFor={customInputId} className="sr-only">
              Add a custom model ID to the {teamLabel}
            </label>
            <div className="min-w-0 flex-1">
              <TextInput
                id={customInputId}
                value={customDraft}
                placeholder="provider-model-id"
                autoComplete="off"
                onChange={(event) => {
                  setCustomDraft(event.target.value);
                  if (customError) setCustomError(null);
                  if (customNotice) setCustomNotice(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    addCustom();
                  }
                }}
              />
            </div>
            <Btn size="sm" onClick={addCustom} disabled={!customDraft.trim()} aria-label={`Add Custom Model ID to the ${teamLabel}`}>
              Add Custom Model ID
            </Btn>
          </div>
          <p className={`mt-1 text-[length:var(--con-fs-xs)] ${customError ? "text-[color:var(--con-warn)]" : "text-[color:var(--con-faint)]"}`}>
            {customError ?? customNotice ?? CUSTOM_MODEL_ID_HELP}
          </p>
        </fieldset>
        {stale.length > 0 && (
          <fieldset className="min-w-0">
            <legend className="mb-1 text-[length:var(--con-fs-xs)] font-semibold text-[color:var(--con-muted)]">
              No Longer Offered
            </legend>
            <div className="grid gap-1 sm:grid-cols-2">
              {stale.map((model) => {
                const inputId = `${id}-stale-${model}`;
                return (
                  <label key={model} htmlFor={inputId} className="flex min-w-0 items-start gap-2 text-[length:var(--con-fs-sm)]">
                    <input
                      id={inputId}
                      type="checkbox"
                      className="mt-1 shrink-0"
                      checked
                      onChange={(event) => applyChange(toggleRotationModel(value, model, event.target.checked))}
                    />
                    <span className="min-w-0 break-words">{staleRotationTickLabel(model)}</span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        )}
      </div>
      </details>
    </div>
  );
}
