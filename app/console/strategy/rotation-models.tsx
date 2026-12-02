"use client";

/** Model Set checklist (ST-4589, extended by ST-4692): shown for a seat that is on Model Set.  The
 *  owner ticks which catalog models that seat may draw from, may add model ids by hand, and chooses
 *  how the seat draws (at random, or favoring models with less history).  A stored set is the
 *  seat's only pool (lead decision D2).  Drawing from every offered model (the sentinel with an
 *  empty list) is reached only through the confirmed "Draw From Every Offered Model" action, never
 *  by unticking the last model (lead decision D15; the page refuses that change).  Groups and rows
 *  come from the catalog-driven picker groups, so catalog rows added or removed later need no change
 *  here.  Persists through the parent's policy save (`llmRotationModels` / `redTeamRotationModels`,
 *  and the seat's `llmRotationMode` / `redTeamRotationMode`). */

import { useState, type ReactNode } from "react";
import { catalogEntryFor, displaySlugFor, isRetiredCatalogModel, isRotationOptInOnly } from "@/lib/llm-model-catalog";
import { isModelRotationSentinel } from "@/lib/llm-reasoning";
import { isCatalogPrimaryId, ownModelId } from "@/lib/model-own-id";
import {
  HAND_TYPED_SET_MEMBER_MAX_ID_LENGTH,
  ROTATION_SELECTION_MAX_ENTRIES,
  handTypedSetMember,
  isHandTypedSetMember,
  isModelIdText,
  plainSetMemberIds,
  servableSetMemberIds,
  setMemberModelId
} from "@/lib/model-rotation-selection";
import type { ModelSetRotationMode } from "@/lib/types";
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
 *  "nothing ticked" rotate over the same models), plus any opt-in-only model (cost-excluded or Code
 *  CLI-only) the owner ALREADY ticked, plus stored non-catalog ids.  Opt-in models are never ticked
 *  by Select All; they need their own explicit tick. */
export function selectAllRotationModels(current: readonly string[]): string[] {
  const set = new Set(current);
  const catalog = CURATED_LLM_MODEL_IDS.filter((id) => !isRotationOptInOnly(id) || set.has(id));
  const custom = current.filter((id) => !CURATED_LLM_MODEL_IDS.includes(id));
  return [...catalog, ...custom];
}

/** Stored ticks that are RETIRED catalog rows and were NOT added by hand.  Policies are not
 *  migrated, so these can sit in a saved set; they are never served (a stored tick cannot tell an
 *  explicit choice from a model the catalog retired later), and the checklist shows them under "No
 *  Longer Offered" so the owner can see and untick them.  A retired row added by hand carries the
 *  marker and is a served member instead (lead decision D3). */
export function staleRotationTicks(current: readonly string[]): string[] {
  return current.filter((id) => !isHandTypedSetMember(id) && !CURATED_LLM_MODEL_IDS.includes(id) && isRetiredCatalogModel(id));
}

/** Stored entries listed under Custom Model IDs: every entry added by hand (the marker, D3), and
 *  unmarked ids that were never catalog rows (custom ids saved before the marker existed).  They
 *  ARE served, whenever the id resolves to a provider this account holds a key for. */
export function customRotationModelIds(current: readonly string[]): string[] {
  return current.filter((id) =>
    isHandTypedSetMember(id) ? setMemberModelId(id) !== "" : !CURATED_LLM_MODEL_IDS.includes(id) && !isRetiredCatalogModel(id)
  );
}

/** Row label for a retired tick. */
export function staleRotationTickLabel(model: string): string {
  return `${model} (retired — not served)`;
}

/** Row label for an entry under Custom Model IDs: what it runs as, and that it was added by hand. */
export function customRotationModelLabel(entry: string): string {
  const id = setMemberModelId(entry);
  const byHand = isHandTypedSetMember(entry);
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
 * Add a typed model id to a seat's set (lead decision D3).
 *   - An offered catalog model typed by its own id ticks that model, silently.
 *   - An older id the catalog now serves as a current model (a legacy alias, or a retired row the
 *     owner migrated forward) ticks the current model and says so in `notice`.
 *   - A retired row with no migration, and any id the catalog does not know, is stored as typed with
 *     the hand-typed marker, so it runs exactly as typed (a retired row at its own wire id and price).
 * Returns the unchanged set plus a reason when the id cannot be added.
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
  // A retired row added by hand replaces its old, unserved tick: the tick becomes the served member.
  const kept = row ? current.filter((stored) => !(staleRotationTicks([stored]).length > 0 && catalogEntryFor(stored) === row)) : unchanged;
  if (kept.some((stored) => servableSetMemberIds([stored]).length > 0 && memberKey(stored) === key)) {
    return { next: unchanged, error: "That model ID is already in the set." };
  }
  if (kept.length >= ROTATION_SELECTION_MAX_ENTRIES) {
    return { next: unchanged, error: `A set holds at most ${ROTATION_SELECTION_MAX_ENTRIES} models.` };
  }
  return { next: [...kept, entry] };
}

/** One helper sentence per draw mode. */
export const MODEL_SET_MODE_HELP: Record<ModelSetRotationMode, string> = {
  random: "Equal odds: each run picks one model of the set, each with the same chance.",
  "thin-history": "Favor less-used models: each run leans toward the models with the least history here, so thin samples fill in faster."
};

/** Helper under Add Custom Model ID (lead decision D3). */
export const CUSTOM_MODEL_ID_HELP =
  `Type an exact provider model ID.${SENTENCE_GAP}It is added by hand and runs exactly as typed when a key for its provider resolves, also an older model that is no longer offered.${SENTENCE_GAP}An older ID that now runs as a current model ticks that model instead.`;

/** Lead decision D5, shown under Favor less-used models (with Equal odds every model has the same chance anyway). */
export const MODEL_SET_FAILING_MEMBER_NOTE =
  "A model that has failed twice or more in a row, the last time within six hours, gets no extra weight until it answers again.";

/**
 * What a seat on a Model Set does, one honest sentence per rule (ST-4692 review, ui-copy-intent-14;
 * lead decisions D1, D2 and D16).  Kept beside the checklist so the copy and the code can be read
 * together.
 */
export function modelSetRulesCopy(seat: "green" | "red"): string[] {
  const outOfSet =
    seat === "green"
      ? "If none of the set can run, the Green run stops with a message that names the set."
      : "If none of the set can run, the Red Team reviews nothing and the opening waits for your approval.";
  const independence =
    seat === "green"
      ? "While another model of this set can run, the Green Team avoids the Red Team's only model, so the Red Team can still review the trade."
      : "The Red Team never reviews a trade with the model that proposed it, unless you put both seats on that one model yourself; with no other model of the set able to run, the opening waits for your approval.";
  return [
    `If the chosen model fails, another model of this set is tried; no model outside the set is used.${SENTENCE_GAP}${outOfSet}`,
    independence,
    "Two exceptions: a model served through the Code CLI has no failover, and when usage-budget enforcement downgrades an over-budget provider, the run can use that provider's cheaper model, which may be outside the set."
  ];
}

/** Catalog models Select All would tick from scratch (the default rotation pool). */
const SELECT_ALL_DEFAULT_IDS = CURATED_LLM_MODEL_IDS.filter((id) => !isRotationOptInOnly(id));

/** The confirmation text of "Draw From Every Offered Model" (lead decision D15): it says exactly
 *  what the seat will then do. */
export const EVERY_OFFERED_MODEL_CONFIRM =
  `Draw from every offered model?${SENTENCE_GAP}Each run will then pick from every model offered here (except those marked only when ticked) instead of a set you choose, and a failed model is followed by the saved fallback models, or by another offered model when none are saved.`;

export function RotationModelChecklist({
  id,
  seatLabel,
  seat = "green",
  value,
  onChange,
  status,
  mode,
  onModeChange,
  emptyNote,
  everyModel,
  children
}: {
  id: string;
  seatLabel: string;
  /** Which seat the set belongs to: picks the rule sentences shown under the counts. */
  seat?: "green" | "red";
  /** The seat's saved (or optimistic local) model set. */
  value: readonly string[];
  /** Save the seat's next set.  Return a sentence to refuse the change; nothing is saved then. */
  onChange: (next: string[]) => string | undefined | void;
  status: AutoSaveStatus;
  /** How the seat draws from the set.  Absent = Favor less-used models, the stored default. */
  mode?: ModelSetRotationMode;
  /** Omit to render the checklist without the draw-mode control. */
  onModeChange?: (mode: ModelSetRotationMode) => void;
  /** Shown instead of the counts and rules while the set holds no model. */
  emptyNote?: string;
  /** The explicit, confirmed "Draw From Every Offered Model" action (lead decision D15).  `active`:
   *  the seat already draws from every offered model.  Omit to hide the action. */
  everyModel?: { active: boolean; confirming: boolean; onRequest: () => void; onConfirm: () => void; onCancel: () => void };
  /** Notes from the page about this seat, shown under the rules. */
  children?: ReactNode;
}) {
  const [customDraft, setCustomDraft] = useState("");
  const [customError, setCustomError] = useState<string | null>(null);
  const [customNotice, setCustomNotice] = useState<string | null>(null);
  const [changeError, setChangeError] = useState<string | null>(null);
  const ticked = new Set(value);
  const tickedCatalog = CURATED_LLM_MODEL_IDS.filter((model) => ticked.has(model)).length;
  const stale = staleRotationTicks(value);
  const custom = customRotationModelIds(value);
  const hasMember = plainSetMemberIds([...value]).length > 0;
  const drawMode: ModelSetRotationMode = mode ?? "thin-history";
  const headingId = `${id}-heading`;
  const customInputId = `${id}-custom-id`;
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
  return (
    <div
      role="group"
      aria-labelledby={headingId}
      className="rounded-control border border-[color:var(--con-line)] bg-[color:var(--con-surface-2)] p-3"
    >
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span id={headingId} className="text-[length:var(--con-fs-sm)] font-semibold">
          Models in This Set
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <SaveStatus status={status} />
          <Btn
            size="sm"
            onClick={() => applyChange(selectAllRotationModels(value))}
            disabled={SELECT_ALL_DEFAULT_IDS.every((model) => ticked.has(model))}
            aria-label={`Select all ${seatLabel} set models`}
          >
            Select All
          </Btn>
          {everyModel && !everyModel.active && !everyModel.confirming && (
            <Btn size="sm" onClick={everyModel.onRequest} aria-label={`${seatLabel}: draw from every offered model`}>
              Draw From Every Offered Model
            </Btn>
          )}
        </div>
      </div>
      {everyModel?.confirming && (
        <div className="mb-2 flex flex-col gap-2 rounded-control border border-[color:var(--con-warn-border)] bg-[color:var(--con-warn-soft)] p-2 text-[length:var(--con-fs-xs)] text-[color:var(--con-warn)]">
          <p>{EVERY_OFFERED_MODEL_CONFIRM}</p>
          <div className="flex flex-wrap gap-2">
            <Btn size="sm" onClick={everyModel.onConfirm}>
              Yes, Draw From Every Offered Model
            </Btn>
            <Btn size="sm" onClick={everyModel.onCancel}>
              Cancel
            </Btn>
          </div>
        </div>
      )}
      {hasMember ? (
        <div className="mb-2 flex flex-col gap-1 text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
          <p>
            {`${tickedCatalog} of ${CURATED_LLM_MODEL_IDS.length} models ticked${custom.length > 0 ? `, plus ${custom.length} added by hand` : ""}.${SENTENCE_GAP}Each run picks one model of the set that can run.${SENTENCE_GAP}Select All leaves the models marked only when ticked to you.${stale.length > 0 ? `${SENTENCE_GAP}Ticks under No Longer Offered are never served; untick them.` : ""}`}
          </p>
          {modelSetRulesCopy(seat).map((sentence) => (
            <p key={sentence}>{sentence}</p>
          ))}
        </div>
      ) : (
        <p className="mb-2 text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
          {emptyNote ?? `Nothing is ticked.${SENTENCE_GAP}Tick the models this seat may use.`}
        </p>
      )}
      {changeError && (
        <p role="alert" className="mb-2 text-[length:var(--con-fs-xs)] text-[color:var(--con-warn)]">
          {changeError}
        </p>
      )}
      {children}
      {onModeChange && (
        <div className="mb-3 flex flex-col gap-1">
          {/* The two draw methods, named as on main's live pool settings (ST-4692, PR #5525).
              Main's method select also offered "Existing rotation (recent picks)" for a seat with
              no saved method; that rotation no longer exists here (an unset method draws as Favor
              less-used models), so it is not offered.  The owner is choosing what such accounts
              show; a later step adds it. */}
          <Segmented<ModelSetRotationMode>
            ariaLabel={`How the ${seatLabel} picks from its set`}
            value={drawMode}
            onChange={onModeChange}
            options={[
              { value: "random", label: "Equal odds" },
              { value: "thin-history", label: "Favor less-used models" }
            ]}
          />
          <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">{MODEL_SET_MODE_HELP[drawMode]}</p>
          {drawMode === "thin-history" && (
            <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">{MODEL_SET_FAILING_MEMBER_NOTE}</p>
          )}
        </div>
      )}
      {/* main's ST-4692 pool settings (PR #5525) made the model checklist collapsible.  The merge
          keeps that collapse for the long lists only: the counts and rules, the every-model
          confirmation, a refused change, the page's notes and the draw method above stay visible
          while it is closed.  A seat on a set never draws from "all eligible" models unless the
          owner confirmed Draw From Every Offered Model (lead decision D15), so the summary says
          that instead. */}
      <details>
      <summary className="mb-2 cursor-pointer text-[length:var(--con-fs-sm)] font-semibold">
        {`Model Pool · ${everyModel?.active ? "every offered model" : tickedCatalog + custom.length > 0 ? `${tickedCatalog + custom.length} selected` : "nothing selected"}`}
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
                      checked={ticked.has(option.value)}
                      onChange={(event) => applyChange(toggleRotationModel(value, option.value, event.target.checked))}
                    />
                    <span className="min-w-0 break-words">
                      {option.label}
                      {option.tier && (
                        <span className="ml-1 text-[color:var(--con-faint)]">{option.tier}</span>
                      )}
                      {excluded && (
                        <span className="ml-1 text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
                          (only when ticked)
                        </span>
                      )}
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
                return (
                  <label key={entry} htmlFor={inputId} className="flex min-w-0 items-start gap-2 text-[length:var(--con-fs-sm)]">
                    <input
                      id={inputId}
                      type="checkbox"
                      className="mt-1 shrink-0"
                      checked
                      onChange={(event) => applyChange(toggleRotationModel(value, entry, event.target.checked))}
                    />
                    <span className="min-w-0 break-words">{customRotationModelLabel(entry)}</span>
                  </label>
                );
              })}
            </div>
          )}
          <div className="flex flex-wrap items-start gap-2">
            <label htmlFor={customInputId} className="sr-only">
              Add Custom Model ID to the {seatLabel} set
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
            <Btn size="sm" onClick={addCustom} disabled={!customDraft.trim()} aria-label={`Add custom model ID to the ${seatLabel} set`}>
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
