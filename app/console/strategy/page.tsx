"use client";

/** Strategy — how this account trades: the models, the strategist's written
 *  instructions (prompt), the eight scoring-factor weights, AI review, and
 *  the preset library. Always account-scoped; the header repeats the scope.
 *  Progressive structure (PR-B3): Models + Instructions open by default;
 *  Scoring weights collapsed; Presets collapsible open. No policy value changes.
 *  Presets are copy-not-link and can never arm or disarm anything
 *  (server-enforced). Tax treatment lives on Guardrails, not here (moved
 *  there in the 2026-07-16 IA restructure — it sits next to the Tax rules
 *  group that references it). */

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowRight, Lock, Unlock } from "lucide-react";
import type { ConnectedAccount, LlmReasoningEffort, ModelSetRotationMode, ScoringWeights, StrategyProfile, StrategyTuningPatch, TradingPolicy } from "@/lib/types";
import { isDisallowedInteractiveStrategyReasoningConfig, reasoningCapabilityForModel } from "@/lib/llm-reasoning";
import { reasoningAdviceForModel, recommendedReasoningEffortForModel } from "@/lib/model-reasoning-recommendations";
import type { DashboardSnapshot } from "../../dashboard-types";
import {
  normalizeReasoningValueForControl,
  reasoningControlForModels,
  reasoningSummary,
  seatReasoningPatch,
  type ReasoningControl
} from "./reasoning-control";
// Pure curated-model DATA (no legacy UI components) — the same catalog the rest
// of the app offers, so the console review picker stays consistent with it.
import { CURATED_LLM_MODEL_GROUPS, CURATED_LLM_MODEL_IDS, CUSTOM_MODEL_ID_SEED, ROTATE_ALL_MODELS_ID } from "../../ui/llm-model-catalog";
import { isRetiredCatalogModel, type ModelCapability } from "@/lib/llm-model-catalog";
import { isModelRotationSentinel } from "@/lib/llm-reasoning";
import {
  ROTATION_SELECTION_MAX_ID_LENGTH,
  cutModelId,
  isModelIdText,
  modelIdSetMembers,
  nonModelListEntries,
  representativeSeatModel
} from "@/lib/model-rotation-selection";
import { MODEL_SET_TEAM_LABELS, effectiveModelSetMethod } from "@/lib/model-set-labels";
import {
  activateProfile,
  copyProfileToAccount,
  createProfile,
  deleteProfile,
  fetchLatestTuneReview,
  importAccountSettings,
  resolveTuneReview,
  savePolicy,
  tuneStrategy,
  updateProfile,
  ConsoleApiError,
  type StrategyTuneResult
} from "../lib/api";
import { activeConnectedAccount, deriveReality, type RealityInfo } from "../lib/derive";
import { EM_DASH, SENTENCE_GAP } from "../lib/format";
import { classify, getAtPath, type FieldDef } from "../lib/policy-diff";
import { CONSOLE_PAGE_WIDTH } from "../lib/page-width";
import { saveErrorRejectsValue, useAutoSave } from "../lib/useAutoSave";
import { useConsoleActions, useConsoleSnapshot } from "../lib/useConsoleData";
import { useUnsavedChanges } from "../lib/useDirtyGuard";
import { ALL_DEFS } from "../guardrails/field-defs";
import { TypedConfirm } from "../components/chrome";
import { ModelStatsButton } from "../components/model-stats-drawer";
import { resolveScoringWeightCommit } from "../lib/number-commit";
import { sonnerToast } from "../lib/sonner-toast";
import { Ago, Btn, Card, Chip, Empty, Field, LiveTag, RawNumInput, Select, TextArea, TextInput, Tooltip } from "../ui/primitives";
import { SaveStatus } from "../ui/save-status";
import { Sheet } from "../ui/sheet";
import { OverlaysPanel } from "./overlays-panel";
import {
  RotationModelChecklist,
  notModelIdsSentence,
  overLongEntrySentences,
  sameModelRepeatSentences
} from "./rotation-models";
import {
  FALLBACK_LIST_HELP,
  INITIAL_SEAT_MODE_STATE,
  RED_FALLBACK_LINE_NOTE,
  chosenModelProblems,
  chosenModelsCanRunNote,
  fallbacksAlreadyChosen,
  methodSaveErrorTitle,
  modelSaveErrorTitle,
  reasoningEffortLabel,
  redFallbacksOnGreenLines,
  redSetSharesGreenLine,
  rotationEffortNoteCopy,
  savedListWithModel,
  seatModeReducer,
  seatModeView,
  setCustomModelIds,
  teamFieldHelp,
  type SeatModeAction,
  type SeatModeState,
  type SeatModeView,
  type StrategySeat
} from "./seat-mode";
import { capabilityMark, modelHasNoKey, useLlmProviderKeyStatus, type LlmProviderKeyStatus } from "../lib/model-credentials";
import {
  droppedEntriesForOtherFields,
  droppedEntriesMoreFrom,
  droppedEntrySentencesFor,
  droppedModelEntriesFrom,
  fallbackDraftMatches,
  listAfterDroppedSave,
  type DroppedModelEntryField
} from "../lib/dropped-model-entries";
import { TuningDryRunPanel } from "./tuning-dry-run";
import { parsePickerStatsResponse, pickerOptionLabel, type PickerModelStat } from "./model-picker-label";

/** Shipped default weights (src/lib/defaults.ts) — shown as ghost reference. */
const DEFAULT_WEIGHTS: ScoringWeights = {
  liquidity: 1.4,
  momentum: 1.2,
  value: 0.8,
  quality: 0.8,
  volatility: 0.8,
  sentiment: 0.6,
  positioning: 0.8,
  diversification: 1
};

const WEIGHT_KEYS = Object.keys(DEFAULT_WEIGHTS) as Array<keyof ScoringWeights>;

/** Human-readable name + hover explanation for each scoring factor. Display-only —
 *  does not touch the scoring math in src/lib/scoring.ts (or wherever weights are applied). */
const FACTOR_META: Record<keyof ScoringWeights, { name: string; tip: string }> = {
  liquidity: {
    name: "Liquidity",
    tip: "How easily you can trade the stock, from recent share volume.  More weight favors high-volume names you can enter and exit cleanly, and penalizes thin, illiquid ones."
  },
  momentum: {
    name: "Momentum",
    tip: "Recent trend strength: intraday move, position within the 52-week range, and technical signals (RSI/MACD/moving averages).  More weight favors names that are rising and near their highs."
  },
  value: {
    name: "Value",
    tip: "Cheapness from P/E and free-cash-flow yield.  More weight tilts toward low-multiple, cash-generative names and away from expensive ones."
  },
  quality: {
    name: "Quality",
    tip: "Financial sturdiness: company size, low debt, and earnings growth.  More weight favors large, low-leverage, profitably growing companies."
  },
  volatility: {
    name: "Volatility",
    tip: "Steadiness, not choppiness — the score is highest for calm, low-beta names.  Counter-intuitively, more weight here favors steady stocks and penalizes sharp movers and high-beta risk."
  },
  sentiment: {
    name: "Sentiment",
    tip: "Aggregate news, analyst, and market sentiment (0–100).  More weight favors positively-covered names and discounts negatively-covered ones."
  },
  positioning: {
    name: "Positioning",
    tip: "Smart-money accumulation: net congressional buying, insider open-market purchases (SEC Form 4), and short-squeeze setups.  More weight favors names insiders and Congress are buying."
  },
  diversification: {
    name: "Diversification",
    tip: "Portfolio fit: a name you don't already hold scores higher than one you do.  More weight pushes toward new positions instead of adding to what you already own — it's held-vs-not, not sector spread."
  }
};

const CUSTOM_MODEL_OPTION = CUSTOM_MODEL_ID_SEED;

function isCuratedModel(model: string | undefined): boolean {
  return !!model && CURATED_LLM_MODEL_IDS.includes(model);
}

function modelSelectValue(model: string | undefined): string {
  if (!model) return "";
  return model;
}

function modelProviderLabel(model: string | undefined): string {
  if (!model) return "Not Set";
  if (model === ROTATE_ALL_MODELS_ID) return "several models (one per run)";
  const group = CURATED_LLM_MODEL_GROUPS.find((g) => g.options.some((option) => option.value === model));
  return group?.label ?? "Custom Provider";
}

/** Per-seat cost and results for the Green / Red Team picker options (ST-4693), fetched once per
 *  page from the narrow picker-stats endpoint.  undefined while loading;  an empty map when the
 *  fetch or the response shape fails, so every option then reads TBD instead of a number nobody
 *  measured. */
function usePickerModelStats(): ReadonlyMap<string, PickerModelStat> | undefined {
  const [stats, setStats] = useState<ReadonlyMap<string, PickerModelStat> | undefined>(undefined);
  useEffect(() => {
    const ac = new AbortController();
    fetch("/api/llm-usage/model-picker-stats", { signal: ac.signal })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((raw: unknown) => setStats(parsePickerStatsResponse(raw)))
      .catch(() => {
        if (!ac.signal.aborted) setStats(new Map());
      });
    return () => ac.abort();
  }, []);
  return stats;
}

function ModelSelect({
  id,
  value,
  onPick,
  onCustomTextChange,
  onCustomTextBlur,
  disabled,
  allowBlank,
  blankLabel,
  blankDisabled,
  notSetChoice,
  role,
  capability,
  stats
}: {
  id: string;
  value: string | undefined;
  /** A concrete model choice from the dropdown (curated id or blank) — persist immediately.  The
   *  draw marker is never an option here: a team draws from several models through its
   *  checklist (Add Another Model, ST-4692 owner ruling 4). */
  onPick: (model: string) => void;
  /** Local-only update per keystroke while typing a custom id — never persists. */
  onCustomTextChange: (text: string) => void;
  /** Persist the typed custom id (if any) on blur. */
  onCustomTextBlur: () => void;
  disabled?: boolean;
  allowBlank?: boolean;
  blankLabel?: string;
  /** Render the blank option as an unselectable placeholder (native "choose one" pattern) — for a
   *  seat where blank is NOT a valid choice to actively pick (the Proposer), only a display state
   *  for "unconfigured." Without this, a `<select value="">` with no matching `<option value="">`
   *  falls back to visually showing its FIRST rendered option, making an unconfigured seat look
   *  like a model was chosen even though nothing ever was. */
  blankDisabled?: boolean;
  /** An explicit "Not Set" option with its own value, for a seat where blank is a real choice but
   *  the placeholder is showing. */
  notSetChoice?: { value: string; label: string };
  role: "proposer" | "red-team";
  /** The shared per-model capability (ST-4723): "unverified" and "unknown" options carry the mark
   *  the phone shows, and stay selectable — an explicit opt-in is never hidden. */
  capability?: (model: string) => ModelCapability | undefined;
  /** Per-seat average cost per run and closed-trade results; undefined while loading. */
  stats: ReadonlyMap<string, PickerModelStat> | undefined;
}) {
  const selectValue = modelSelectValue(value);
  const seat = role === "proposer" ? "green" : "red";
  const custom = selectValue === CUSTOM_MODEL_OPTION;
  const customCurrent = value && !isCuratedModel(value) && value !== CUSTOM_MODEL_OPTION && value !== ROTATE_ALL_MODELS_ID ? value : null;
  return (
    <div className="flex flex-col gap-2">
      <Select
        id={id}
        value={selectValue}
        disabled={disabled}
        onChange={(event) => {
          const next = event.target.value;
          if (next === CUSTOM_MODEL_OPTION) {
            // Entering (or re-entering) custom-id entry mode is a UI-mode switch, not a concrete
            // model choice — don't persist until a real id is typed and blurred.
            onCustomTextChange(custom ? (value ?? CUSTOM_MODEL_OPTION) : CUSTOM_MODEL_OPTION);
            return;
          }
          onPick(next);
        }}
      >
        {allowBlank && (
          <option value="" disabled={blankDisabled}>
            {blankLabel ?? "Not Set"}
          </option>
        )}
        {notSetChoice && <option value={notSetChoice.value}>{notSetChoice.label}</option>}
        {customCurrent && (
          isRetiredCatalogModel(customCurrent) ? (
            <option value={customCurrent} title={"A model that left the curated list.  It keeps running exactly as stored until you pick another."}>
              {customCurrent} - retired
            </option>
          ) : (
            <option value={customCurrent} title="A model id outside the curated list, kept exactly as stored.">
              {customCurrent} - custom id
            </option>
          )
        )}
        {CURATED_LLM_MODEL_GROUPS.map((group) => (
          <optgroup key={group.provider} label={group.label}>
            {group.options.map((option) => {
              const mark = capabilityMark(capability?.(option.value));
              return (
                <option key={option.value} value={option.value}>
                  {pickerOptionLabel(option.label, option.value, seat, stats)}{mark ? ` ${mark}` : ""}
                </option>
              );
            })}
          </optgroup>
        ))}
        <option value={CUSTOM_MODEL_OPTION}>Custom Model ID...</option>
      </Select>
      {custom && (
        <TextInput
          value={value && value !== CUSTOM_MODEL_OPTION ? value : ""}
          placeholder="provider-model-id"
          onChange={(event) => onCustomTextChange(event.target.value)}
          onBlur={onCustomTextBlur}
          title="Type an exact provider model ID if it is not in the curated list. Saves when you click away."
        />
      )}
    </div>
  );
}

/** One seat's own reasoning/thinking control (per-team split 2026-07-10): rendered under that
 *  seat's model picker, only when THAT model exposes a reasoning knob. The reviewer additionally
 *  gets an `inherit` blank option ("Same as Green Team") representing the unset per-team field.
 *  Disallowed interactive combos (gpt-5.5 + high) are disabled IN the select — the rule surfaces
 *  before any save instead of as a post-save 400 toast — and curated per-model advice
 *  (src/lib/model-reasoning-recommendations.ts) renders underneath. */
function SeatEffortSelect({
  id,
  model,
  control,
  value,
  disabled,
  onPick,
  inherit
}: {
  id: string;
  /** The seat's concrete model (drives per-option disallow checks + advice). */
  model: string;
  control: ReasoningControl;
  /** The resolved effort the select shows (same normalization the server applies at call time). */
  value: LlmReasoningEffort | undefined;
  disabled?: boolean;
  onPick: (effort: LlmReasoningEffort) => void;
  /** Reviewer-only: the "Same as proposer" unset state. `active` = no explicit per-team value is
   *  stored; `resolvedLabel` names what currently inherits; `onClear` reverts to inheriting. */
  inherit?: { active: boolean; resolvedLabel?: string; onClear: () => void };
}) {
  const advice = reasoningAdviceForModel(model);
  const hasDisallowedOption = control.options.some((option) => isDisallowedInteractiveStrategyReasoningConfig(model, option.value));
  return (
    <div>
      <Field label={control.label} hint={control.hint} htmlFor={id}>
        <Select
          id={id}
          value={inherit?.active ? "" : (value ?? "")}
          disabled={disabled}
          onChange={(event) => {
            const next = event.target.value;
            if (!next) {
              inherit?.onClear();
              return;
            }
            onPick(next as LlmReasoningEffort);
          }}
        >
          {inherit && (
            <option
              value=""
              title="No Red Team-specific effort stored — the Red Team inherits the Green Team's effort, re-clamped to this model's supported range at call time."
            >
              Same as Green Team{inherit.resolvedLabel ? ` (${inherit.resolvedLabel})` : ""}
            </option>
          )}
          {control.options.map((option) => {
            const disallowed = isDisallowedInteractiveStrategyReasoningConfig(model, option.value);
            return (
              <option
                key={option.value}
                value={option.value}
                disabled={disallowed}
                title={disallowed ? "gpt-5.5 with high reasoning is disabled for interactive strategy runs." : option.hint}
              >
                {option.label}
                {disallowed ? " — disabled for interactive runs" : ""}
              </option>
            );
          })}
        </Select>
      </Field>
      {advice && (
        <p className={`mt-1.5 text-[length:var(--con-fs-xs)] ${hasDisallowedOption ? "text-[color:var(--con-warn)]" : "text-[color:var(--con-muted)]"}`}>
          {advice}
        </p>
      )}
    </div>
  );
}

function FallbackModelSelect({
  id,
  value,
  onChange,
  onCommit,
  disabled,
  capability
}: {
  id: string;
  value: string;
  onChange: (val: string) => void;
  onCommit: () => void;
  disabled?: boolean;
  /** The shared per-model capability (ST-4723): marks on the option rows. */
  capability?: (model: string) => ModelCapability | undefined;
}) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const onCommitRef = useRef(onCommit);
  useEffect(() => {
    onCommitRef.current = onCommit;
  }, [onCommit]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen((currentOpen) => {
          if (currentOpen) {
            onCommitRef.current();
          }
          return false;
        });
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const selectedSet = new Set(value.split(",").map(s => s.trim()).filter(Boolean));

  return (
    <div className="relative" ref={containerRef}>
      <TextInput
        id={id}
        value={value}
        placeholder="e.g. gpt-6.1-sol, claude-sonnet-latest"
        onChange={(e) => onChange(e.target.value)}
        onFocus={() => setOpen(true)}
        onBlur={() => {
          // Defer commit to let any in-flight checkbox onChange events settle
          // (e.g. toggling a model via keyboard while focus moves away).
          setTimeout(() => {
            onCommitRef.current();
            setOpen(false);
          }, 0);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            setOpen(false);
            onCommitRef.current();
          }
        }}
        disabled={disabled}
        autoComplete="off"
      />
      {open && (
        <div className="absolute z-10 mt-1 w-full max-h-64 overflow-auto rounded-control border border-[color:var(--con-line)] bg-[color:var(--con-surface)] shadow-lg py-1 text-[length:var(--con-fs-sm)] text-[color:var(--con-fg)]">
          {CURATED_LLM_MODEL_GROUPS.map((group) => (
            <div key={group.label}>
              <div className="px-3 py-1 text-[length:var(--con-fs-xs)] font-semibold text-[color:var(--con-faint)] bg-[color:var(--con-surface-2)]">
                {group.label}
              </div>
              {group.options.map((opt) => {
                const checked = selectedSet.has(opt.value);
                const mark = capabilityMark(capability?.(opt.value));
                return (
                  <label
                    key={opt.value}
                    className="flex items-center gap-2 px-3 py-1.5 hover:bg-[color:var(--con-surface-2)] cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        const nextSet = new Set(selectedSet);
                        if (e.target.checked) {
                          nextSet.add(opt.value);
                        } else {
                          nextSet.delete(opt.value);
                        }
                        onChange(Array.from(nextSet).join(", "));
                      }}
                      className="rounded border border-[color:var(--con-line)] bg-[color:var(--con-surface)] text-[color:var(--con-accent)]"
                    />
                    <span>{opt.value}{mark ? ` ${mark}` : ""}</span>
                  </label>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Copy for a team that draws from several models, where the manual effort control is deliberately
 *  hidden.  The text is `rotationEffortNoteCopy` in ./seat-mode.ts, which says what the server does
 *  and is unit-tested there (ST-4692 review, ui-copy-intent-14 item 2 and ui-copy-intent-16). */
function RotationEffortNote({ customIds, effortLabel }: { customIds: readonly string[]; effortLabel: string }) {
  return <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">{rotationEffortNoteCopy(customIds, effortLabel)}</p>;
}

/** What the checklist says while it holds no model. */
function seatEmptySetNote(seat: StrategySeat, view: SeatModeView): string {
  if (view.setNotSavedYet) {
    return seat === "green"
      ? `Nothing is ticked yet.${SENTENCE_GAP}Tick the models the Green Team may use; nothing is saved until one is ticked.`
      : `Nothing is ticked yet.${SENTENCE_GAP}The Red Team stays Not Set, and every risk-adding opening waits for your approval, until a model is ticked.`;
  }
  // ST-4692 final review (console-ui-4): "draws from every offered model" only when the team really
  // does (the draw marker with no stored member).  A saved list whose entries are not models a run
  // can use (["bad id"]) is the team's only pool for the runner, so the help line above says what a
  // run does instead, and the sentence below the counts names each entry.
  if (!view.everyOfferedModel) {
    return `Nothing ticked here is a model a run can use.${SENTENCE_GAP}Tick the models this team may use.`;
  }
  return `Nothing is ticked, so this team draws from every offered model (except those marked only when ticked).${SENTENCE_GAP}Tick models to choose them yourself.`;
}

/** The model entries a save left out of one field, and why (owner ruling 1: never silently).
 *  Stays until the field's next save, or until dismissed. */
function DroppedEntriesNotice({
  sentences,
  onDismiss,
  dismissLabel
}: {
  sentences: readonly string[] | undefined;
  onDismiss: () => void;
  /** ST-4692 repair (web-13): an accessible name that starts with the visible "Dismiss" and says
   *  which field's notice it closes. */
  dismissLabel: string;
}) {
  if (!sentences || sentences.length === 0) return null;
  return (
    <div
      role="status"
      className="mt-2 rounded-control border border-[color:var(--con-warn-border)] bg-[color:var(--con-warn-soft)] p-2 text-[length:var(--con-fs-xs)] text-[color:var(--con-warn)]"
    >
      <p className="font-semibold">Left Out When Saving</p>
      <ul className="mt-0.5 list-disc pl-4">
        {sentences.map((sentence) => (
          <li key={sentence}>{sentence}</li>
        ))}
      </ul>
      <Btn size="sm" className="mt-1.5" onClick={onDismiss} aria-label={dismissLabel}>
        Dismiss
      </Btn>
    </div>
  );
}

/** Notes under a team's fallback list: entries that name a model already chosen (silent-skip
 *  inventory row A: for a team drawing from a list they add nothing; for a team holding one model
 *  they call it again after it fails) and entries whose provider has no key (a run skips them and
 *  records it). */
function FallbackListNotes({
  fallbacks,
  chosen,
  oneModel = false,
  everyOfferedModel = false,
  noModel = false,
  providers,
  sameLineAsGreen = [],
  stored
}: {
  fallbacks: readonly string[];
  chosen: readonly string[];
  /** ST-4692 final review (console-ui-5): the team holds one model saved as its model (not a list).
   *  Its named list is used as stored (strategy.ts Green loop, red-team.ts Red loop: no dedupe
   *  against the primary), so an entry naming that model is a second call to it after it fails,
   *  not nothing.  A team drawing from a list (`namedFallbacksAfterSet`) drops the repeat.
   *  ST-4692 r2 (C-A): for such a team a repeated entry is called once for each listing too. */
  oneModel?: boolean;
  /** ST-4692 r3 (W5): the team draws from every offered model (`SeatModeView.everyOfferedModel`).
   *  Its named list replaces the pool chain and is walked as stored, so a repeated entry is called
   *  once for each listing, as for a one-model team.  It has no chosen model, so the "chosen above"
   *  note never applies. */
  everyOfferedModel?: boolean;
  /** ST-4692 r2 (C-A): the team holds no model (Green with none chosen, Red Not Set), so no run
   *  calls this list (red-team.ts fails closed before any fallback), and the repeat note promises
   *  nothing about calls. */
  noModel?: boolean;
  providers: LlmProviderKeyStatus | null;
  /** Red only: entries on the same model line as a Green model (lead decision D1). */
  sameLineAsGreen?: readonly string[];
  /** The list as stored (blank entries included), for the not-a-model and repeat notes (S10). */
  stored?: readonly unknown[];
}) {
  // ST-4692 r2 (C-A): each entry is named once (its first spelling), with how many times it is
  // listed, so one model listed twice never reads "X, X" or gets two sentences that disagree.
  const duplicates = listedEntries(fallbacksAlreadyChosen(fallbacks, chosen));
  const duplicateNames = duplicates.map((entry) => entry.id);
  const duplicateNote =
    duplicates.length === 0
      ? ""
      : oneModel
        ? duplicates.length === 1
          ? duplicates[0]!.count === 1
            ? `${duplicates[0]!.id} is the model chosen above, so a run calls it again after it fails.`
            : `${duplicates[0]!.id} is the model chosen above and is listed ${duplicates[0]!.count} times, so a run calls it again after it fails, once for each listing.`
          : `${duplicates.map((entry) => (entry.count === 1 ? entry.id : `${entry.id} (listed ${entry.count} times)`)).join(", ")} each name the model chosen above, so a run calls that model again after it fails, once for each listing.`
        : `${duplicateNames.join(", ")} ${duplicateNames.length === 1 ? "is" : "are"} already chosen above, so listing ${duplicateNames.length === 1 ? "it" : "them"} here adds nothing.`;
  const noKey = listedEntries(
    fallbacks.map((entry) => entry.trim()).filter((entry) => entry && isModelIdText(entry) && !isModelRotationSentinel(entry) && modelHasNoKey(entry, providers))
  ).map((entry) => entry.id);
  const entryProblems = fallbackEntryProblems(stored, {
    // ST-4692 r3 (W5): the named list is the run's chain as stored for a one-model team AND for a
    // team drawing from every offered model, so a repeat is called once per listing for both.
    listAsStored: oneModel || everyOfferedModel,
    // A one-model team's repeats of its own model are said once, in the note above.
    coveredRepeats: oneModel ? fallbacksAlreadyChosen(fallbacks, chosen) : [],
    noModel
  });
  const sameLineNames = listedEntries(sameLineAsGreen).map((entry) => entry.id);
  if (duplicates.length === 0 && noKey.length === 0 && sameLineNames.length === 0 && entryProblems.length === 0) return null;
  return (
    <div className="mt-1 flex flex-col gap-1 text-[length:var(--con-fs-xs)] text-[color:var(--con-warn)]">
      {entryProblems.map((note) => (
        <p key={note}>{note}</p>
      ))}
      {duplicateNote && <p>{duplicateNote}</p>}
      {noKey.length > 0 && (
        <p>{`No key for ${noKey.join(", ")}: a run skips ${noKey.length === 1 ? "it" : "them"} and its record says so.`}</p>
      )}
      {sameLineNames.length > 0 && (
        <p>{`${sameLineNames.join(", ")} ${sameLineNames.length === 1 ? "is" : "are"} on the same model line as a Green model, so a review of a trade that model proposed skips ${sameLineNames.length === 1 ? "it" : "them"} (unless you put one model on both teams yourself), and the trade's card says so.`}</p>
      )}
    </div>
  );
}

/** ST-4692 r2 (C-A): entries named once each (trimmed; letter case ignored; the first spelling
 *  kept), in listed order, with how many times each is listed. */
function listedEntries(entries: readonly string[]): Array<{ id: string; count: number }> {
  const out: Array<{ id: string; count: number }> = [];
  for (const entry of entries) {
    const id = typeof entry === "string" ? entry.trim() : "";
    if (!id) continue;
    const found = out.find((listed) => listed.id.toLowerCase() === id.toLowerCase());
    if (found) found.count += 1;
    else out.push({ id, count: 1 });
  }
  return out;
}

/** Notes inside a team's checklist: a Red list that holds only the Green Team's model (lead
 *  decision D1, sets-runtime-1).  Text only. */
function SeatSetNotes({ redSharesGreen, single }: { redSharesGreen?: "explicit-pair" | "may-hold"; single?: boolean }) {
  const warn = "mb-2 text-[length:var(--con-fs-xs)] text-[color:var(--con-warn)]";
  return (
    <>
      {redSharesGreen === "may-hold" && (
        <p className={warn}>
          {`The selected teams overlap.${SENTENCE_GAP}Red tries an eligible model that did not propose the trade first.${SENTENCE_GAP}It can use the proposer’s model only if no independent reviewer can run.${SENTENCE_GAP}If no Red reviewer can run at all, the trade waits for your approval.`}
        </p>
      )}
      {redSharesGreen === "explicit-pair" && (
        <p className="mb-2 text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
          {/* ST-4692 repair (web-10): shown under one Red model too, not only inside the checklist. */}
          {`${single ? "The Red model is the Green Team's model." : "The Red models hold only the Green Team's model."}${SENTENCE_GAP}Because you put one model on both teams, it reviews its own proposals.`}
        </p>
      )}
    </>
  );
}

/** ST-4692 repair (S10): stored fallback entries that are not model ids (a blank, the old "every
 *  offered model" marker, an id with a space) and repeated entries, named next to the field (a run
 *  records them on every trade's card; the next save leaves the non-model ones out).  An entry is
 *  named as the page names any stored entry: at most the length cap, cut with "..." (`cutModelId`,
 *  the form the save's own messages and the run's notes use).
 *
 *  ST-4692 r2 (C-A): the repeat sentence says what a run does with a repeat for this team.  A team
 *  drawing from two or more chosen models (a stored one-member list too) tries each model once
 *  (`namedFallbacksAfterSet`).  A team whose named list IS its run's chain as stored calls a
 *  repeated entry once for each listing (`listAsStored`, ST-4692 r3 W5): a team holding one model
 *  (strategy.ts Green loop, red-team.ts Red loop: no dedupe), and a team drawing from every offered
 *  model (its named list replaces the pool chain: strategy.ts `greenUsesNamedList`, the Red chain,
 *  and `resolveRotatingRedSeatOutsideRun`, which leaves the named list as stored).  A one-model
 *  team's repeats of its own model are left out here (`coveredRepeats`), because the note under the
 *  list already says so.  A team with no model calls nothing (`noModel`). */
function fallbackEntryProblems(
  stored: readonly unknown[] | undefined,
  team: { listAsStored?: boolean; noModel?: boolean; coveredRepeats?: readonly string[] } = {}
): string[] {
  const list = Array.isArray(stored) ? stored : [];
  const notes: string[] = [];
  const blanks = list.filter((entry) => typeof entry !== "string" || !entry.trim()).length;
  if (blanks > 0) notes.push(`${blanks} blank ${blanks === 1 ? "entry is" : "entries are"} saved here: never used; the next save leaves ${blanks === 1 ? "it" : "them"} out.`);
  // ST-4692 final review (settings-contract-2, owner ruling 1 "a stored list entry over the length
  // cap"): a fallback entry of model-id characters that is longer than the cap was accepted before
  // the cap existed.  Runs still call it (the named fallback loops apply no length filter); the
  // next save of this list leaves it out (`legacy_entry`).  It is a model id, so it gets its own
  // sentence, never "not a model ID", whatever nonModelListEntries returns for it.
  const tooLong: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const id = entry.trim();
    if (id.length > ROTATION_SELECTION_MAX_ID_LENGTH && isModelIdText(id) && !tooLong.includes(id)) tooLong.push(id);
  }
  for (const id of tooLong) {
    notes.push(`${cutModelId(id)} is longer than ${ROTATION_SELECTION_MAX_ID_LENGTH} characters.${SENTENCE_GAP}Runs still use it, but the next save of this list leaves it out.`);
  }
  for (const id of nonModelListEntries(list)) {
    if (tooLong.includes(id)) continue;
    notes.push(`${isModelRotationSentinel(id) ? "An old setting" : cutModelId(id)} is not a model ID: never used; the next save leaves it out.`);
  }
  const seen = new Set<string>();
  const allRepeats: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const key = entry.trim().toLowerCase();
    if (seen.has(key) && !allRepeats.includes(entry.trim())) allRepeats.push(entry.trim());
    seen.add(key);
  }
  const covered = new Set((team.coveredRepeats ?? []).map((entry) => entry.trim().toLowerCase()));
  const repeats = allRepeats.filter((entry) => !covered.has(entry.toLowerCase()));
  if (repeats.length > 0) {
    const names = repeats.map(cutModelId).join(", ");
    const one = repeats.length === 1;
    const what = team.noModel
      ? ""
      : team.listAsStored
        ? `: a run calls ${one ? "it" : "each of them"} once for each listing`
        : ": each model is tried once";
    notes.push(`${names} ${one ? "is" : "are"} listed more than once${what}.`);
  }
  return notes;
}

/** One line per team for the summary under the Models card. */
function teamSummaryLabel(view: SeatModeView): string {
  if (view.everyOfferedModel) return "every offered model (one per run)";
  // ST-4692 final review (console-ui-4): a saved list with nothing a run can use is neither "Not
  // Set" nor a count of chosen models; it matches the help line under the team's field.
  if (view.holdsNoUsableModel) return "a saved list with no model a run can use";
  // web-5: an entry that is not a model id is never used, so it is not counted.
  if (view.draws) return `${modelIdSetMembers([...view.set]).length} chosen models (one per run)`;
  return modelProviderLabel(view.onSet ? view.selectValue : view.committedModel);
}

export default function StrategyPage() {
  const snapshot = useConsoleSnapshot();
  if (!snapshot) return null;
  return <AccountScopedStrategyPage key={snapshot.policy.connectedAccountId ?? "no-account"} />;
}

function AccountScopedStrategyPage() {
  const snapshot = useConsoleSnapshot();
  const { refresh } = useConsoleActions();

  // Prompt: local text while typing, persist on blur (see commitPrompt below).
  const [promptDraft, setPromptDraft] = useState<string | null>(null);
  // The retry path submits the value frozen at the failed COMMIT (the blur), never
  // keystrokes typed after it: what the server refused was that committed text, and a
  // retry must not persist edits the user has not blurred yet (Kody round 2).  A blur
  // refreshes the freeze; the fallback covers the first render before any effect.
  const lastCommittedPromptRef = useRef<string | null>(null);
  const autoSavePrompt = useAutoSave();
  // Models: each team's "Green Model(s)" / "Red Model(s)" field lives in one client state per team
  // (./seat-mode.ts): the optimistic model and list written by this page, a custom model id still
  // being typed, and an open "Add Another Model".  Every transition is one pure call that returns
  // the next state and the exact PUT patch (ST-4692, owner ruling 4).  A failed save restores the
  // state from before it.
  const [greenSeat, setGreenSeat] = useState<SeatModeState>(INITIAL_SEAT_MODE_STATE);
  const [redSeat, setRedSeat] = useState<SeatModeState>(INITIAL_SEAT_MODE_STATE);
  const [seatModeErrors, setSeatModeErrors] = useState<Record<StrategySeat, string | null>>({ green: null, red: null });
  const [localFallbackModels, setLocalFallbackModels] = useState<string | null>(null);
  const [localRedTeamFallbackModels, setLocalRedTeamFallbackModels] = useState<string | null>(null);
  const autoSaveFallback = useAutoSave();
  const autoSaveRedTeamFallback = useAutoSave();
  // List-only writes (ticks of a team drawing from several models) save through these.
  const autoSaveGreenRotation = useAutoSave();
  const autoSaveRedRotation = useAutoSave();
  // Which providers have a key (owner ruling 7: the "can run" notes decide from keys, never the
  // offered catalog).  `failed`: the page could not tell, and the notes say so.
  const keyStatus = useLlmProviderKeyStatus();
  // Model entries the last save of each list left out, and why (owner ruling 1, `droppedEntries`).
  const [droppedNotices, setDroppedNotices] = useState<Partial<Record<DroppedModelEntryField | "other", string[]>>>({});
  // Pick method per team (ST-4692): optimistic overlay, saved on change.
  const [localGreenRotationMode, setLocalGreenRotationMode] = useState<ModelSetRotationMode | null>(null);
  const [localRedRotationMode, setLocalRedRotationMode] = useState<ModelSetRotationMode | null>(null);
  // Per-team reasoning overlays (per-team split 2026-07-10). Proposer: plain optimistic value —
  // llmReasoningEffort always resolves (it has a "medium" default). Reviewer: "cleared" = an
  // optimistic explicit-unset (the "Same as Green Team" option) awaiting the server round-trip;
  // null = no local overlay (fall back to the saved policy value).
  const [localReasoningEffort, setLocalReasoningEffort] = useState<LlmReasoningEffort | null>(null);
  const [localRedTeamReasoningEffort, setLocalRedTeamReasoningEffort] = useState<LlmReasoningEffort | "cleared" | null>(null);
  const autoSaveModels = useAutoSave();
  const pickerStats = usePickerModelStats();
  // Scoring weights: local text while typing each factor, persist on blur (per-field patch —
  // the server deep-merges scoringWeights, see commitWeight below).
  const [weightsDrafts, setWeightsDrafts] = useState<Partial<Record<keyof ScoringWeights, string>>>({});
  const autoSaveWeights = useAutoSave();
  // Presets ("Apply to this account") is a discrete action button, not auto-saved.
  const [busy, setBusy] = useState<string | null>(null);

  const reality = useMemo(() => (snapshot ? deriveReality(snapshot) : null), [snapshot]);
  const ready = snapshot !== null;

  // Deep links (e.g. Settings' old #models links now route to /console/strategy#models):
  // the page renders only after the snapshot arrives, so the native anchor jump
  // misses — scroll once the target section actually exists.
  useEffect(() => {
    if (!ready || typeof window === "undefined") return;
    const hash = window.location.hash.slice(1);
    if (!hash) return;
    const timer = setTimeout(() => document.getElementById(hash)?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
    return () => clearTimeout(timer);
  }, [ready]);

  if (!snapshot || !reality) return null;

  const policy = snapshot.policy;
  const activeAccount = activeConnectedAccount(snapshot);
  const prompt = promptDraft ?? snapshot.strategyPrompt;
  // Each seat as the page holds it (./seat-mode.ts).  `committedModel` is the saved seat or this
  // page's own optimistic write, never a custom id that is still being typed, so what the page
  // says the seat does (warnings, summary, fallback field, cost notice) follows the saved seat.
  const greenSaved = { model: policy.llmModel ?? "", set: policy.llmRotationModels ?? [] };
  const redSaved = { model: policy.redTeamLlmModel ?? "", set: policy.redTeamRotationModels ?? [] };
  const greenView = seatModeView(greenSaved, greenSeat);
  const redView = seatModeView(redSaved, redSeat);
  const proposerModel = greenView.committedModel;
  const redTeamModel = redView.committedModel;
  // NOTE (2026-07-10 fix): there used to be an `effectiveRedTeamModel = redTeamModel ||
  // proposerModel` here that every display below read from. That was a false assumption — the
  // server (`resolveRoleModel(policy, "red")` in src/lib/llm-provider.ts) does NOT fall back to
  // the Proposer model when the Reviewer is blank; it returns "" and `debateProposal`
  // (src/lib/red-team.ts) fails CLOSED to human review (`not_configured`). A blank Reviewer never
  // runs the Proposer's model. Every display below now reads the Reviewer's own `redTeamModel`
  // directly (blank stays blank) so the UI can't imply an inheritance that doesn't exist. This is
  // display-only — no save/resolution behavior changed; see docs/rollouts/2026-07-10-per-team-reasoning.md.
  //
  // Reasoning EFFORT inheritance (storedReviewerEffort below) is a DIFFERENT, real mechanism —
  // resolveReviewerReasoningEffort (src/lib/llm-request.ts) genuinely falls back to the Proposer's
  // effort when redTeamReasoningEffort is unset, but only ever matters once a Reviewer model is
  // actually configured (debateProposal returns before resolving effort when the model is blank).
  // The rotation sentinel is neither a custom id nor a model with its own reasoning capability.  A
  // seat on a set raises the custom-cost notice when its set holds an id no catalog row knows
  // (ST-4692 review, ui-copy-intent-16): such a member is costed at the same conservative rate.
  const isRotate = (m: string) => m === ROTATE_ALL_MODELS_ID;
  const greenSetCustomIds = greenView.onSet ? setCustomModelIds(greenView.set) : [];
  const redSetCustomIds = redView.onSet ? setCustomModelIds(redView.set) : [];
  const showCustomModelWarning =
    (proposerModel && !isCuratedModel(proposerModel) && !isRotate(proposerModel)) ||
    (redTeamModel && !isCuratedModel(redTeamModel) && !isRotate(redTeamModel)) ||
    greenSetCustomIds.length > 0 ||
    redSetCustomIds.length > 0;
  const rotationSelected = greenView.draws || redView.draws;
  // Joint control used ONLY for the one-line provider/reasoning summary below. The actual effort
  // selects are PER SEAT (per-team split 2026-07-10): each picker gets its own control, shown only
  // when THAT seat's model exposes a reasoning knob; a rotating seat hides the manual control
  // entirely (rotation auto-sets each served model's recommended effort server-side). A blank
  // Reviewer model is filtered out here (not substituted with the Proposer's), so the summary
  // reflects only models that actually resolve.
  const reasoningControl = reasoningControlForModels([proposerModel, redTeamModel]);
  const storedProposerEffort = localReasoningEffort ?? policy.llmReasoningEffort;
  // The reviewer's EXPLICIT per-team value only — undefined = inheriting the proposer's
  // (mirrors resolveReviewerReasoningEffort server-side).
  const storedReviewerEffort =
    localRedTeamReasoningEffort === "cleared" ? undefined : (localRedTeamReasoningEffort ?? policy.redTeamReasoningEffort);
  const proposerRotates = greenView.onSet;
  const reviewerRotates = redView.onSet;
  const proposerReasoningControl = proposerRotates ? null : reasoningControlForModels([proposerModel]);
  // null (not just when rotating) whenever redTeamModel is blank — reasoningControlForModels
  // filters out empty strings, so an unconfigured Reviewer correctly shows NO reasoning control
  // at all rather than the Proposer's ladder under the Reviewer's heading.
  const reviewerReasoningControl = reviewerRotates ? null : reasoningControlForModels([redTeamModel]);
  const proposerReasoningValue = proposerReasoningControl
    ? normalizeReasoningValueForControl([proposerModel], proposerReasoningControl, storedProposerEffort)
    : undefined;
  // What the reviewer would RUN at right now (explicit value, else the inherited proposer effort),
  // re-normalized to the reviewer model's own supported range — shown inside the "Same as
  // proposer" option label so inheritance is never a mystery value. Only computed when the
  // Reviewer actually has a model (reviewerReasoningControl is null otherwise).
  const reviewerReasoningValue = reviewerReasoningControl
    ? normalizeReasoningValueForControl([redTeamModel], reviewerReasoningControl, storedReviewerEffort ?? storedProposerEffort)
    : undefined;
  const reviewerInheriting = storedReviewerEffort === undefined;
  const reviewerInheritedLabel = reviewerReasoningControl?.options.find((option) => option.value === reviewerReasoningValue)?.label;
  // A concrete seat model that takes NO reasoning parameters at all (e.g. mistral-small-2603) —
  // disclose per seat that reasoning settings don't apply to it.
  const proposerNoKnob = Boolean(proposerModel) && !proposerRotates && !reasoningCapabilityForModel(proposerModel);
  const reviewerNoKnob = Boolean(redTeamModel) && !reviewerRotates && !reasoningCapabilityForModel(redTeamModel);
  // The Reviewer is unconfigured (blank, not rotating) — the real server-side consequence is that
  // every risk-adding opening fails CLOSED to human review; it does NOT run the Proposer's model.
  const reviewerNotConfigured = !redTeamModel;

  // Prompt: skip the write if blur leaves it unchanged from the saved copy.
  const commitPrompt = () => {
    if (promptDraft === null || promptDraft === snapshot.strategyPrompt) return;
    const next = promptDraft;
    const prev = snapshot.strategyPrompt;
    lastCommittedPromptRef.current = next;
    autoSavePrompt.save(
      // The retry path reads the frozen commit value, not the live draft (round 2).
      () => savePolicy({ strategyPrompt: lastCommittedPromptRef.current ?? promptDraft }, policy.connectedAccountId).then(() => refresh()),
      {
      // A payload-refusing answer (400/404/409/413/422 — see saveErrorRejectsValue) means the
      // server rejected the brief or its target, so the field goes back (the owner-directed
      // revert).  Anything else says nothing about the text: the typed brief stays, the next blur
      // saves it again, and Retry resubmits the frozen commit value.
      onError: (error) => {
        if (saveErrorRejectsValue(error)) setPromptDraft(prev);
      },
      errorTitle: "Prompt not saved"
    });
  };

  // Save a policy patch and keep what the server says it left out of each model list
  // (`droppedEntries`, owner ruling 1): each list the patch sent gets its own notice (an empty one
  // clears the last), and an entry for a list this page does not show is kept under the card.
  const MODEL_LIST_FIELDS: readonly DroppedModelEntryField[] = ["llmRotationModels", "redTeamRotationModels", "llmFallbackModels", "redTeamFallbackModels"];
  const savePolicyReporting = (body: Record<string, unknown>) =>
    savePolicy(body, policy.connectedAccountId).then((saved) => {
      const dropped = droppedModelEntriesFrom(saved);
      setDroppedNotices((prev) => {
        const next = { ...prev };
        // A left-out repeat names the entry the save kept, read from the list it stored, in the
        // spelling this page sent when the save only respelled it (ST-4692 r3).
        for (const field of MODEL_LIST_FIELDS) if (field in body) next[field] = droppedEntrySentencesFor(field, dropped, saved, body[field]);
        // ST-4692 repair (S3/C1): entries the save counted but did not list (more than 40) are
        // said in one sentence under the card, never dropped from view.
        const more = droppedEntriesMoreFrom(saved);
        const other = [...droppedEntriesForOtherFields(dropped), ...(more ? [more] : [])];
        if (other.length > 0) next.other = other;
        return next;
      });
      if (dropped.length > 0) {
        // A left-out entry must not stay ticked (or typed) beside its notice, or the next change
        // would send it again: show the list the server saved, unless the page already holds a
        // newer one.
        const settle = (field: DroppedModelEntryField, setSeatState: typeof setGreenSeat) =>
          setSeatState((state) => {
            const list = listAfterDroppedSave(field, state.set, body[field], saved, dropped);
            return list ? { ...state, set: list } : state;
          });
        settle("llmRotationModels", setGreenSeat);
        settle("redTeamRotationModels", setRedSeat);
        if (dropped.some((item) => item.field === "llmFallbackModels")) {
          setLocalFallbackModels((draft) => (fallbackDraftMatches(draft, body.llmFallbackModels) ? null : draft));
        }
        if (dropped.some((item) => item.field === "redTeamFallbackModels")) {
          setLocalRedTeamFallbackModels((draft) => (fallbackDraftMatches(draft, body.redTeamFallbackModels) ? null : draft));
        }
      }
      return refresh();
    });
  const dismissDropped = (field: DroppedModelEntryField | "other") => setDroppedNotices((prev) => ({ ...prev, [field]: [] }));

  // One team's model field (the one-model select, the custom id, Add Another Model, the
  // checklist): every change goes through the pure transition in ./seat-mode.ts, which returns the
  // next state and the exact PUT patch (ST-4692, owner ruling 4).  A write that changes the team
  // model bundles a renormalized effort FOR THAT TEAM into the SAME write (see seatReasoningPatch),
  // so a model-only save can never leave the team's (model, effort) combo in an invalid state; the
  // draw marker gets no effort patch.  A model write is never stacked on one in flight (the selects
  // are disabled meanwhile).  Returns a sentence when the change was refused.
  const runSeatAction = (seat: StrategySeat, action: SeatModeAction): string | undefined => {
    const saved = seat === "green" ? greenSaved : redSaved;
    const prev = seat === "green" ? greenSeat : redSeat;
    const setSeatState = seat === "green" ? setGreenSeat : setRedSeat;
    const result = seatModeReducer(seat, saved, prev, action);
    if (result.error) return result.error;
    const patch = result.patch;
    const touchesModel = Boolean(patch && ("llmModel" in patch || "redTeamLlmModel" in patch));
    if (touchesModel && autoSaveModels.saving) return "Wait for the last model change to save, then try again.";
    // Any change that goes through clears the seat's last refused-switch message.
    setSeatModeErrors((errors) => (errors[seat] ? { ...errors, [seat]: null } : errors));
    setSeatState(result.state);
    if (!patch) return undefined;
    const body: Record<string, unknown> = { ...patch };
    if (patch.llmModel !== undefined) Object.assign(body, seatReasoningPatch("llmReasoningEffort", patch.llmModel, storedProposerEffort));
    if (patch.redTeamLlmModel !== undefined) {
      // Renormalize ONLY an explicit reviewer effort against the seat's new effective model — an
      // inheriting (unset) reviewer stays unset (seatReasoningPatch no-ops on undefined effort).
      Object.assign(body, seatReasoningPatch("redTeamReasoningEffort", patch.redTeamLlmModel || proposerModel, storedReviewerEffort));
    }
    const saver = touchesModel ? autoSaveModels : seat === "green" ? autoSaveGreenRotation : autoSaveRedRotation;
    saver.save(() => savePolicyReporting(body), {
      onError: () => setSeatState(prev),
      errorTitle: modelSaveErrorTitle(seat)
    });
    return undefined;
  };
  // A refused change (a list already full, a model id a list cannot hold, a model write still
  // saving) says why under the field instead of silently doing nothing (strategy-ui-v1).
  const runSeatActionShowingRefusal = (seat: StrategySeat, action: SeatModeAction) => {
    const refused = runSeatAction(seat, action) ?? null;
    setSeatModeErrors((errors) => ({ ...errors, [seat]: refused }));
  };
  const commitProposerReasoningEffort = (effort: LlmReasoningEffort) => {
    const prev = localReasoningEffort;
    setLocalReasoningEffort(effort);
    autoSaveModels.save(() => savePolicy({ llmReasoningEffort: effort }, policy.connectedAccountId).then(() => refresh()), {
      onError: () => setLocalReasoningEffort(prev),
      errorTitle: "Green Team Reasoning Not Saved"
    });
  };
  const commitReviewerReasoningEffort = (effort: LlmReasoningEffort) => {
    const prev = localRedTeamReasoningEffort;
    setLocalRedTeamReasoningEffort(effort);
    autoSaveModels.save(() => savePolicy({ redTeamReasoningEffort: effort }, policy.connectedAccountId).then(() => refresh()), {
      onError: () => setLocalRedTeamReasoningEffort(prev),
      errorTitle: "Red Team Reasoning Not Saved"
    });
  };
  // The reviewer's "Same as Green Team" blank option: clear the explicit per-team value entirely
  // (the policy route strips the null back to absent), so the reviewer goes back to inheriting
  // the proposer's effort via resolveReviewerReasoningEffort at call time.
  const clearReviewerReasoningEffort = () => {
    const prev = localRedTeamReasoningEffort;
    setLocalRedTeamReasoningEffort("cleared");
    autoSaveModels.save(() => savePolicy({ redTeamReasoningEffort: null }, policy.connectedAccountId).then(() => refresh()), {
      onError: () => setLocalRedTeamReasoningEffort(prev),
      errorTitle: "Red Team Reasoning Not Saved"
    });
  };

  const commitFallbackModels = () => {
    if (localFallbackModels === null) return;
    const array = localFallbackModels.split(",").map(s => s.trim()).filter(Boolean);
    const prevArray = policy.llmFallbackModels || [];
    if (array.join(",") === prevArray.join(",")) return;
    autoSaveFallback.save(() => savePolicyReporting({ llmFallbackModels: array }), {
      onError: () => setLocalFallbackModels(prevArray.join(", ")),
      errorTitle: "Green Team Fallback Models Not Saved"
    });
  };

  const commitRedTeamFallbackModels = () => {
    if (localRedTeamFallbackModels === null) return;
    const array = localRedTeamFallbackModels.split(",").map(s => s.trim()).filter(Boolean);
    const prevArray = policy.redTeamFallbackModels || [];
    if (array.join(",") === prevArray.join(",")) return;
    autoSaveRedTeamFallback.save(() => savePolicyReporting({ redTeamFallbackModels: array }), {
      onError: () => setLocalRedTeamFallbackModels(prevArray.join(", ")),
      errorTitle: "Red Team Fallback Models Not Saved"
    });
  };

  // The checklists: each accepted change saves the team's whole list right away, like the model
  // selects; writes are queued in order by savePolicy, so the last one wins.  The count decides
  // the stored form, and a change that would leave no model is refused (./seat-mode.ts).
  const changeGreenSet = (next: string[]) => runSeatAction("green", { type: "change-set", next });
  const changeRedSet = (next: string[]) => runSeatAction("red", { type: "change-set", next });
  const everyModelControl = (seat: StrategySeat, view: SeatModeView, state: SeatModeState) => ({
    active: view.everyOfferedModel,
    confirming: state.confirmEveryModel,
    onRequest: () => void runSeatAction(seat, { type: "request-every-model" }),
    // ST-4692 final review (console-ui-2): the confirm saves the team model, so it is refused while
    // a model or reasoning save is in flight; the refusal ("Wait for the last model change to
    // save…") is shown under the team's field instead of the button silently doing nothing.
    onConfirm: () => runSeatActionShowingRefusal(seat, { type: "confirm-every-model" }),
    onCancel: () => void runSeatAction(seat, { type: "cancel-every-model" })
  });
  // sets-runtime-1 (lead decision D1): a Red list whose every model that can run is the Green
  // Team's model.  Read from what the page holds (saved teams plus this page's own writes).
  const redSharesGreen = redSetSharesGreenLine({
    llmModel: proposerModel,
    llmRotationModels: [...greenView.set],
    redTeamLlmModel: redTeamModel,
    redTeamRotationModels: [...redView.set]
  });
  // How a run picks among each team's models (ST-4692).  Owner ruling 5: with no method saved the
  // team picks with Favor less-used models, and that option shows pressed; nothing is written
  // until the owner picks a method (effectiveModelSetMethod is the run's own rule, so a legacy
  // stored value shows what the run does).
  const greenRotationMode: ModelSetRotationMode = localGreenRotationMode ?? effectiveModelSetMethod(policy.llmRotationMode);
  const redRotationMode: ModelSetRotationMode = localRedRotationMode ?? effectiveModelSetMethod(policy.redTeamRotationMode);
  const commitGreenRotationMode = (next: ModelSetRotationMode) => {
    if (next === greenRotationMode) return;
    const prev = localGreenRotationMode;
    setLocalGreenRotationMode(next);
    autoSaveGreenRotation.save(() => savePolicy({ llmRotationMode: next }, policy.connectedAccountId).then(() => refresh()), {
      onError: () => setLocalGreenRotationMode(prev),
      errorTitle: methodSaveErrorTitle("green")
    });
  };
  const commitRedRotationMode = (next: ModelSetRotationMode) => {
    if (next === redRotationMode) return;
    const prev = localRedRotationMode;
    setLocalRedRotationMode(next);
    autoSaveRedRotation.save(() => savePolicy({ redTeamRotationMode: next }, policy.connectedAccountId).then(() => refresh()), {
      onError: () => setLocalRedRotationMode(prev),
      errorTitle: methodSaveErrorTitle("red")
    });
  };

  // One team's "Green Model(s)" / "Red Model(s)" field (owner ruling 4): the one-model select while
  // the team holds one model (or none), the checklist while it draws from two or more (or every
  // offered model) or while Add Another Model is open.  The count decides; there is no mode switch.
  const teamModelsField = (seat: StrategySeat) => {
    const green = seat === "green";
    const view = green ? greenView : redView;
    const state = green ? greenSeat : redSeat;
    const label = MODEL_SET_TEAM_LABELS[seat];
    const fallbacks = ((green ? policy.llmFallbackModels : policy.redTeamFallbackModels) ?? []).filter((entry) => entry.trim());
    const canRunNote = chosenModelsCanRunNote({
      seat,
      chosenCount: modelIdSetMembers([...view.chosen]).length,
      problems: chosenModelProblems(view.chosen, (model) => modelHasNoKey(model, keyStatus.providers)),
      keyStatusKnown: !keyStatus.failed,
      hasFallbacks: fallbacks.length > 0,
      single: !view.onSet
    });
    const listField: DroppedModelEntryField = green ? "llmRotationModels" : "redTeamRotationModels";
    const singleViewNotModelIds = view.onSet ? nonModelListEntries(view.set) : [];
    const singleViewListNotes =
      view.mode === "single" && view.onSet ? [...overLongEntrySentences(view.set), ...sameModelRepeatSentences(view.set)] : [];
    return (
      <>
        <Field
          label={<span className={green ? "text-[color:var(--con-pos)]" : "text-[color:var(--con-neg)]"}>{label}</span>}
          hint={
            green
              ? "The proposer — writes the trade proposals each run."
              : `The adversarial reviewer — reviews every proposal each run, and runs a deeper adversarial debate on high-conviction or dissent-flagged ideas.${SENTENCE_GAP}Not set: it does NOT use the Green Team's model, and every risk-adding opening routes to human review until a Red model is chosen.`
          }
          htmlFor={view.mode === "single" ? (green ? "llm-model" : "rt-model") : undefined}
        >
          <div className="flex flex-col gap-2">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                {view.mode === "single" && (
                  <ModelSelect
                    id={green ? "llm-model" : "rt-model"}
                    value={view.selectValue}
                    role={green ? "proposer" : "red-team"}
                    stats={pickerStats}
                    capability={(model) => keyStatus.capabilities?.[model]}
                    allowBlank
                    blankDisabled={green}
                    blankLabel={green ? "Not set — choose a model" : "Not set (openings wait for your approval)"}
                    disabled={autoSaveModels.saving}
                    onPick={(model) => runSeatActionShowingRefusal(seat, { type: "pick-model", model })}
                    onCustomTextChange={(text) => void runSeatAction(seat, { type: "type-custom", text })}
                    onCustomTextBlur={() => runSeatActionShowingRefusal(seat, { type: "commit-custom" })}
                  />
                )}
              </div>
              <ModelStatsButton role={green ? "proposer" : "red-team"} />
            </div>
            <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">{teamFieldHelp(seat, view)}</p>
            {view.mode === "single" && (
              <div>
                <Btn
                  size="sm"
                  disabled={autoSaveModels.saving}
                  onClick={() => runSeatActionShowingRefusal(seat, { type: "add-another" })}
                  aria-label={`${view.committedModel.trim() ? "Add Another Model" : "Choose Several Models"} for the ${label}`}
                >
                  {view.committedModel.trim() ? "Add Another Model" : "Choose Several Models"}
                </Btn>
              </div>
            )}
            {seatModeErrors[seat] && (
              <p role="status" className="text-[length:var(--con-fs-xs)] text-[color:var(--con-warn)]">
                {seatModeErrors[seat]}
              </p>
            )}
            {view.mode === "single" && canRunNote && (
              <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-warn)]">{canRunNote}</p>
            )}
            {/* ST-4692 final review (console-ui-4): a one-model list saved before ruling 4 is shown
                in the select; an entry of it that is not a model id (or the old marker) has no
                checklist to appear in, so it is named here. */}
            {view.mode === "single" && view.onSet && singleViewNotModelIds.length > 0 && (
              <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-warn)]">{notModelIdsSentence(singleViewNotModelIds)}</p>
            )}
            {/* ST-4692 r2 (C-B, C-C): the same for an entry over the length cap, and for an entry a
                run serves as the same model as another, in the words the checklist uses. */}
            {singleViewListNotes.map((sentence) => (
              <p key={sentence} className="text-[length:var(--con-fs-xs)] text-[color:var(--con-warn)]">
                {sentence}
              </p>
            ))}
            {view.mode === "single" && view.unusedSavedSet.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
                  {/* ST-4692 final review (console-ui-6): "while one model is chosen" only when one
                      is; a team with no model says so. */}
                  {`A list of ${view.unusedSavedSet.length} ${view.unusedSavedSet.length === 1 ? "model" : "models"} saved earlier is not used while ${view.committedModel.trim() ? "one model is chosen" : green ? "no model is chosen" : "the Red Team is Not Set"}: ${view.unusedSavedSet.join(", ")}.${SENTENCE_GAP}Choosing two or more models replaces it.`}
                </p>
                {/* ST-4692 repair (web-4): "Use This List" only when the list would give two or more
                    models; a list that holds only this team's own model is cleared instead (pressing
                    Use This List did nothing for it). */}
                {modelIdSetMembers(savedListWithModel(view.set, view.committedModel)).length >= 2 ? (
                  <Btn
                    size="sm"
                    disabled={autoSaveModels.saving}
                    onClick={() => runSeatActionShowingRefusal(seat, { type: "change-set", next: savedListWithModel(view.set, view.committedModel) })}
                    aria-label={`Use This List: the ${label} saved earlier`}
                  >
                    Use This List
                  </Btn>
                ) : (
                  <Btn
                    size="sm"
                    disabled={autoSaveModels.saving}
                    onClick={() => runSeatActionShowingRefusal(seat, { type: "clear-saved-list" })}
                    aria-label={`Clear This List: the ${label} saved earlier`}
                  >
                    Clear This List
                  </Btn>
                )}
              </div>
            )}
            {!green && view.mode === "single" && <SeatSetNotes redSharesGreen={redSharesGreen} single />}
            <DroppedEntriesNotice
              sentences={droppedNotices[listField]}
              onDismiss={() => dismissDropped(listField)}
              dismissLabel={`Dismiss: ${label} left out when saving`}
            />
          </div>
        </Field>
        {view.mode === "set" && (
          <RotationModelChecklist
            id={green ? "green-models" : "red-models"}
            teamLabel={label}
            seat={seat}
            value={view.chosen}
            onChange={green ? changeGreenSet : changeRedSet}
            status={green ? autoSaveGreenRotation.status : autoSaveRedRotation.status}
            method={green ? greenRotationMode : redRotationMode}
            onMethodChange={view.draws ? (green ? commitGreenRotationMode : commitRedRotationMode) : undefined}
            emptyNote={seatEmptySetNote(seat, view)}
            everyModel={everyModelControl(seat, view, state)}
            adding={view.setNotSavedYet ? { onCancel: () => runSeatActionShowingRefusal(seat, { type: "cancel-add" }) } : undefined}
            noKey={(model) => modelHasNoKey(model, keyStatus.providers)}
            capability={(model) => keyStatus.capabilities?.[model]}
            optionLabel={(catalogLabel, model) => pickerOptionLabel(catalogLabel, model, seat, pickerStats)}
          >
            {canRunNote && <p className="mb-2 text-[length:var(--con-fs-xs)] text-[color:var(--con-warn)]">{canRunNote}</p>}
            {!green && <SeatSetNotes redSharesGreen={redSharesGreen} />}
          </RotationModelChecklist>
        )}
      </>
    );
  };

  // Scoring weights: one factor per blur, skip the write if unchanged, blank, or unparseable.
  const commitWeight = (key: keyof ScoringWeights, saved: number) => {
    const raw = weightsDrafts[key];
    setWeightsDrafts((d) => {
      if (!(key in d)) return d;
      const copy = { ...d };
      delete copy[key];
      return copy;
    });
    if (raw === undefined) return;
    const next = resolveScoringWeightCommit(raw, saved);
    if (next === null) return;
    autoSaveWeights.save(() => savePolicy({ scoringWeights: { [key]: next } }, policy.connectedAccountId).then(() => refresh()));
  };

  return (
    <div className={`${CONSOLE_PAGE_WIDTH} flex flex-col gap-4`}>
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-[length:var(--con-fs-lg)] font-bold">Strategy</h1>
        <span className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
          for {reality.account?.label ?? "no connected account"} — each account has its own strategy
        </span>
        <div className="ml-auto">
          <ImportFromAccountControl snapshot={snapshot} policy={policy} currentLabel={reality.account?.label} />
        </div>
      </div>

      {/* Models — id anchor is a deep-link target (old Settings "#models" links
          retargeted here in the 2026-07-10 Settings IA restructure).
          Progressive structure (PR-B3): open by default with Instructions. */}
      <div id="models" className="scroll-mt-28">
      <Card
        title="Models"
        collapsible
        defaultOpen
        action={
          <div className="flex items-center gap-3">
            <Link
              href="/console/usage"
              className="flex items-center gap-1 text-[length:var(--con-fs-xs)] font-semibold text-[color:var(--con-accent)]"
              title="What each model actually spends — per-provider and per-context LLM usage and cost."
            >
              LLM usage &amp; cost <ArrowRight size={12} />
            </Link>
            <SaveStatus status={autoSaveModels.status} />
          </div>
        }
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-3">
            {teamModelsField("green")}
            {greenView.onSet && (
              <RotationEffortNote customIds={greenSetCustomIds} effortLabel={reasoningEffortLabel(storedProposerEffort)} />
            )}
            {proposerReasoningControl && (
              <SeatEffortSelect
                id="proposer-effort"
                model={proposerModel}
                control={proposerReasoningControl}
                value={proposerReasoningValue}
                disabled={autoSaveModels.saving}
                onPick={commitProposerReasoningEffort}
              />
            )}
            {proposerNoKnob && (
              <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
                {proposerModel} takes no reasoning parameters — reasoning settings don&apos;t apply to it.
              </p>
            )}
          </div>
          <div className="flex flex-col gap-3">
            {teamModelsField("red")}
            {redView.onSet && (
              <RotationEffortNote customIds={redSetCustomIds} effortLabel={reasoningEffortLabel(storedReviewerEffort ?? storedProposerEffort)} />
            )}
            {reviewerReasoningControl && (
              <SeatEffortSelect
                id="reviewer-effort"
                model={redTeamModel}
                control={reviewerReasoningControl}
                value={reviewerReasoningValue}
                disabled={autoSaveModels.saving}
                onPick={commitReviewerReasoningEffort}
                inherit={{
                  active: reviewerInheriting,
                  resolvedLabel: reviewerInheritedLabel,
                  onClear: clearReviewerReasoningEffort
                }}
              />
            )}
            {reviewerNoKnob && (
              <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
                {redTeamModel} takes no reasoning parameters — reasoning settings don&apos;t apply to it.
              </p>
            )}
            {reviewerNotConfigured && (
              <p className="text-[length:var(--con-fs-xs)] text-[color:var(--con-warn)]">
                {`No Red model chosen — it does not use the Green Team's model.${SENTENCE_GAP}Every risk-adding opening routes to human review until a Red model is chosen.`}
              </p>
            )}
          </div>
        </div>

        {/* ST-4692, owner ruling 7: each team's named fallback models stay editable whatever it
            holds (one model, two or more, or every offered model).  They are tried after the
            chosen models, in the order listed, and nothing else is used. */}
        <div className="mt-4 pt-4 border-t border-[color:var(--con-line)] grid gap-4 sm:grid-cols-2">
          <Field label="Green Team Fallback Models" hint={FALLBACK_LIST_HELP} htmlFor="llm-fallback-models">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <FallbackModelSelect
                  id="llm-fallback-models"
                  value={localFallbackModels ?? (policy.llmFallbackModels || []).join(", ")}
                  onChange={(val) => setLocalFallbackModels(val)}
                  onCommit={commitFallbackModels}
                  disabled={autoSaveFallback.saving}
                  capability={(model) => keyStatus.capabilities?.[model]}
                />
              </div>
              <SaveStatus status={autoSaveFallback.status} />
            </div>
            <FallbackListNotes
              fallbacks={policy.llmFallbackModels ?? []}
              chosen={greenView.chosen}
              oneModel={!greenView.onSet && Boolean(greenView.committedModel.trim())}
              everyOfferedModel={greenView.everyOfferedModel}
              noModel={!greenView.onSet && !greenView.committedModel.trim()}
              providers={keyStatus.providers}
              stored={policy.llmFallbackModels ?? []}
            />
            <DroppedEntriesNotice
              sentences={droppedNotices.llmFallbackModels}
              onDismiss={() => dismissDropped("llmFallbackModels")}
              dismissLabel="Dismiss: Green Team Fallback Models left out when saving"
            />
          </Field>
          <Field
            label="Red Team Fallback Models"
            hint={`${FALLBACK_LIST_HELP}${SENTENCE_GAP}${RED_FALLBACK_LINE_NOTE}`}
            htmlFor="rt-fallback-models"
          >
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <FallbackModelSelect
                  id="rt-fallback-models"
                  value={localRedTeamFallbackModels ?? (policy.redTeamFallbackModels || []).join(", ")}
                  onChange={(val) => setLocalRedTeamFallbackModels(val)}
                  onCommit={commitRedTeamFallbackModels}
                  disabled={autoSaveRedTeamFallback.saving}
                  capability={(model) => keyStatus.capabilities?.[model]}
                />
              </div>
              <SaveStatus status={autoSaveRedTeamFallback.status} />
            </div>
            <FallbackListNotes
              fallbacks={policy.redTeamFallbackModels ?? []}
              chosen={redView.chosen}
              oneModel={!redView.onSet && Boolean(redView.committedModel.trim())}
              everyOfferedModel={redView.everyOfferedModel}
              noModel={!redView.onSet && !redView.committedModel.trim()}
              providers={keyStatus.providers}
              stored={policy.redTeamFallbackModels ?? []}
              sameLineAsGreen={redFallbacksOnGreenLines(policy.redTeamFallbackModels ?? [], {
                llmModel: proposerModel,
                llmRotationModels: [...greenView.set]
              })}
            />
            <DroppedEntriesNotice
              sentences={droppedNotices.redTeamFallbackModels}
              onDismiss={() => dismissDropped("redTeamFallbackModels")}
              dismissLabel="Dismiss: Red Team Fallback Models left out when saving"
            />
          </Field>
        </div>
        <DroppedEntriesNotice
          sentences={droppedNotices.other}
          onDismiss={() => dismissDropped("other")}
          dismissLabel="Dismiss: other entries left out when saving"
        />
        {showCustomModelWarning && (
          // con-warn tokens. The warning sits on the console surface, so it uses the
          // console token pair. html.dark and data-theme are the same resolved theme.
          <div className="mt-3 text-[length:var(--con-fs-xs)] rounded-[var(--con-radius-sm)] border border-[color:var(--con-warn-border)] bg-[color:var(--con-warn-soft)] text-[color:var(--con-warn)] p-2.5 flex items-start gap-1.5">
            <svg className="h-4 w-4 shrink-0 mt-0.5" viewBox="0 0 20 20" fill="currentColor">
              <path fillRule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z" clipRule="evenodd" />
            </svg>
            <div>
              Custom model selected.  Cost tracking will use a conservative fallback rate to prevent budget bypass.
            </div>
          </div>
        )}
        <div className="mt-3 rounded-control border border-[color:var(--con-line)] bg-[color:var(--con-surface-2)] px-3 py-2 text-[length:var(--con-fs-xs)] text-[color:var(--con-muted)]">
          {/* ST-4692 final review (console-ui-8): the sentence gap (U+00A0 then a space) between
              the summary's sentences, never one plain space. */}
          {`Green Team: ${teamSummaryLabel(greenView)}.${SENTENCE_GAP}Red Team: ${teamSummaryLabel(redView)}.${SENTENCE_GAP}`}
          {reasoningSummary(reasoningControl)}
          {rotationSelected && (
            <span className="block mt-2 pt-2 border-t border-[color:var(--con-line)]">
              {`A team with two or more models: each run picks one of them that can run, with equal odds or favoring the models the team has used least (every pick is recorded).${SENTENCE_GAP}If it fails, the team's other chosen models are tried first, then its fallback models, with the exceptions listed under each team.${SENTENCE_GAP}Every proposal records the model that wrote it, so per-model history builds up on its own.${SENTENCE_GAP}Use this only where model-to-model variation is acceptable for this account.`}
            </span>
          )}
        </div>
      </Card>
      </div>

      {/* Instructions — primary brief; open on first paint (PR-B3). */}
      <div id="instructions" className="scroll-mt-28">
      <Card
        title="Instructions"
        collapsible
        defaultOpen
        action={<SaveStatus status={autoSavePrompt.status} onRetry={() => void autoSavePrompt.retry()} />}
      >
        <p className="mb-2 text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
          Free-text brief the proposer LLM runs under: objective, selection logic, sell rules, sizing guidance, output
          contract.  The deterministic policy gate still constrains everything it proposes.
        </p>
        <TextArea
          rows={16}
          value={prompt}
          onChange={(e) => setPromptDraft(e.target.value)}
          onBlur={commitPrompt}
          spellCheck={false}
          title="Saves when you click away."
        />
      </Card>
      </div>

      {/* Scoring weights — advanced; collapsed on first paint (PR-B3). No policy value changes. */}
      <div id="scoring" className="scroll-mt-28">
      <Card
        title="Scoring"
        collapsible
        defaultOpen={false}
        action={<SaveStatus status={autoSaveWeights.status} />}
      >
        <p className="mb-3 text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
          The market scan ranks candidates by these eight factors before the strategist ever sees them. Defaults shown
          under each field. Weights are relative — raising one factor increases its share of the score and lowers the
          others&apos;; only the ratios between factors matter, not the absolute numbers.
        </p>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {WEIGHT_KEYS.map((key) => {
            const saved = policy.scoringWeights?.[key] ?? DEFAULT_WEIGHTS[key];
            const raw = weightsDrafts[key];
            const meta = FACTOR_META[key] ?? { name: key, tip: "A scoring factor used to rank market-scan candidates." };
            return (
              <Field
                key={key}
                label={
                  <Tooltip content={meta.tip}>
                    <span className="inline-flex cursor-default items-center gap-1">
                      {meta.name}
                      <span aria-hidden className="text-[color:var(--con-faint)]">
                        ⓘ
                      </span>
                      <span className="sr-only">{meta.tip}</span>
                    </span>
                  </Tooltip>
                }
                hint={`default ${DEFAULT_WEIGHTS[key]}`}
                htmlFor={`w-${key}`}
              >
                <RawNumInput
                  id={`w-${key}`}
                  step="0.1"
                  min="0"
                  value={raw ?? String(saved)}
                  emptyValue={saved}
                  title="Saves when you click away."
                  onValueChange={(_parsed, r) => setWeightsDrafts((d) => ({ ...d, [key]: r }))}
                  onBlur={() => commitWeight(key, saved)}
                />
              </Field>
            );
          })}
        </div>
      </Card>
      </div>

      <OverlaysPanel policy={policy} onSaved={refresh} />

      {/* Operator-only: the preview runs the admin tuning gates and links /admin/backtest-ic,
          so it mounts only for admins (same flag as the shell's Admin link). */}
      {snapshot.currentUser?.isAdmin && (
        <div id="weight-tuning-preview" className="scroll-mt-28">
          <TuningDryRunPanel />
        </div>
      )}

      {/* AI review */}
      <AiReviewPanel policy={policy} strategyPrompt={snapshot.strategyPrompt} reality={reality} />

      {/* Presets — collapsible; open so the library remains discoverable without scrolling past
          advanced weights (PR-B3). */}
      <div id="presets" className="scroll-mt-28">
      <Card title="Presets" collapsible defaultOpen>
        <p className="mb-3 text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
          Applying a preset copies its policy, prompt, and weights onto the active account — copy, not link: later edits
          to the preset never follow. A preset can never start or stop the strategy; your run state is always preserved.
        </p>
        <PresetLibrary
          profiles={snapshot.profiles}
          policy={policy}
          strategyPrompt={snapshot.strategyPrompt}
          activeAccount={activeAccount}
          busy={busy}
          setBusy={setBusy}
          refresh={refresh}
        />
      </Card>
      </div>
    </div>
  );
}

function PresetLibrary({
  profiles,
  policy,
  strategyPrompt,
  activeAccount,
  busy,
  setBusy,
  refresh
}: {
  profiles: StrategyProfile[];
  policy: TradingPolicy;
  strategyPrompt: string;
  activeAccount?: ConnectedAccount;
  busy: string | null;
  setBusy: (value: string | null) => void;
  refresh: () => Promise<void>;
}) {
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const [renameId, setRenameId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<StrategyProfile | null>(null);

  const createPreset = async () => {
    const name = newName.trim();
    if (!name) return;
    setCreating(true);
    try {
      await createProfile({ name, prompt: strategyPrompt, policy, active: false });
      setNewName("");
      sonnerToast("pos", "Preset saved", `“${name}” captures this account’s current strategy.`);
      await refresh();
    } catch (error) {
      sonnerToast("neg", "Preset not saved", error instanceof ConsoleApiError ? error.message : String(error));
    } finally {
      setCreating(false);
    }
  };

  const applyPreset = async (profile: StrategyProfile) => {
    setBusy(`profile-${profile.id}`);
    try {
      if (activeAccount) {
        await copyProfileToAccount(profile.id, activeAccount.id);
        sonnerToast("pos", `Applied “${profile.name}”`, "Copied onto this account.  Run state unchanged.");
      } else {
        await activateProfile(profile.id);
        sonnerToast("pos", `Activated “${profile.name}”`, "Applied as the base strategy for new account scope.");
      }
      await refresh();
    } catch (error) {
      sonnerToast("neg", "Preset not applied", error instanceof ConsoleApiError ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const commitRename = async (profile: StrategyProfile) => {
    const name = renameDraft.trim();
    setRenameId(null);
    if (!name || name === profile.name) return;
    setBusy(`rename-${profile.id}`);
    try {
      await updateProfile(profile.id, { name });
      sonnerToast("pos", "Preset renamed", `Now “${name}”.`);
      await refresh();
    } catch (error) {
      sonnerToast("neg", "Rename failed", error instanceof ConsoleApiError ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const removePreset = async (profile: StrategyProfile) => {
    setBusy(`delete-${profile.id}`);
    try {
      await deleteProfile(profile.id);
      sonnerToast("pos", "Preset deleted", `“${profile.name}” removed from the library.`);
      await refresh();
    } catch (error) {
      sonnerToast("neg", "Delete failed", error instanceof ConsoleApiError ? error.message : String(error));
    } finally {
      setBusy(null);
      setConfirmDelete(null);
    }
  };

  return (
    <>
      <div className="mb-3 flex flex-wrap items-end gap-2">
        <div className="min-w-[12rem] flex-1">
          <Field label="Save current as preset" htmlFor="new-preset-name">
            <TextInput
              id="new-preset-name"
              value={newName}
              placeholder="e.g. Momentum swing"
              disabled={creating || busy !== null}
              onChange={(event) => setNewName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void createPreset();
              }}
            />
          </Field>
        </div>
        <Btn size="sm" disabled={creating || busy !== null || !newName.trim()} onClick={() => void createPreset()}>
          {creating ? "Saving…" : "Create preset"}
        </Btn>
      </div>
      {profiles.length === 0 ? (
        <Empty>No presets saved yet.</Empty>
      ) : (
        <div className="flex flex-col gap-2">
          {profiles.map((profile) => {
            const applied = policy.activeProfileId ? policy.activeProfileId === profile.id : profile.active;
            const renaming = renameId === profile.id;
            return (
              <div key={profile.id} className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-[color:var(--con-line)] p-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    {renaming ? (
                      <TextInput
                        aria-label="Preset name"
                        value={renameDraft}
                        autoFocus
                        disabled={busy !== null}
                        className="max-w-xs"
                        onChange={(event) => setRenameDraft(event.target.value)}
                        onBlur={() => void commitRename(profile)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") void commitRename(profile);
                          if (event.key === "Escape") setRenameId(null);
                        }}
                      />
                    ) : (
                      <span className="font-semibold">{profile.name || EM_DASH}</span>
                    )}
                    {applied && <Chip tone="accent">applied here</Chip>}
                  </div>
                  <div className="text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
                    updated <Ago iso={profile.updatedAt} />
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {!applied && (
                    <Btn size="sm" disabled={busy !== null} onClick={() => void applyPreset(profile)}>
                      {busy === `profile-${profile.id}` ? "Applying…" : "Apply to this account"}
                    </Btn>
                  )}
                  {!renaming && (
                    <Btn
                      size="sm"
                      variant="ghost"
                      disabled={busy !== null}
                      onClick={() => {
                        setRenameId(profile.id);
                        setRenameDraft(profile.name);
                      }}
                    >
                      Rename
                    </Btn>
                  )}
                  <Btn
                    size="sm"
                    variant="ghost"
                    disabled={busy !== null}
                    onClick={() => setConfirmDelete(profile)}
                  >
                    {busy === `delete-${profile.id}` ? "Deleting…" : "Delete"}
                  </Btn>
                </div>
              </div>
            );
          })}
        </div>
      )}
      <Sheet
        open={confirmDelete !== null}
        onClose={() => setConfirmDelete(null)}
        title={confirmDelete ? `Delete preset \u201c${confirmDelete.name}\u201d?` : undefined}
      >
        {confirmDelete && (
          <div className="flex flex-col gap-3 text-[length:var(--con-fs-sm)]">
            <p>This cannot be undone.</p>
            <div className="flex justify-end gap-2">
              <Btn variant="ghost" disabled={busy !== null} onClick={() => setConfirmDelete(null)}>
                Cancel
              </Btn>
              <Btn variant="danger" disabled={busy !== null} onClick={() => void removePreset(confirmDelete)}>
                {busy === `delete-${confirmDelete.id}` ? "Deleting\u2026" : "Delete preset"}
              </Btn>
            </div>
          </div>
        )}
      </Sheet>
    </>
  );
}

// ── Import settings from another account ────────────────────────────────────

/** Header affordance: copy this account's ENTIRE strategy config (models, prompt, guardrails,
 *  weights, watchlist, tax treatment) from any other connected account. Any->any — never
 *  paper-only — and never touches broker connection, credentials, or run state (server-enforced,
 *  see importAccountSettings). Hidden entirely when there's no other account to copy from. */
function ImportFromAccountControl({
  snapshot,
  policy,
  currentLabel
}: {
  snapshot: DashboardSnapshot;
  policy: TradingPolicy;
  currentLabel?: string;
}) {
  const { refresh } = useConsoleActions();
  const [open, setOpen] = useState(false);
  const [sourceId, setSourceId] = useState("");
  const [busy, setBusy] = useState(false);

  const otherAccounts = snapshot.connectedAccounts.filter((a) => a.id !== policy.connectedAccountId);
  if (otherAccounts.length === 0) return null;

  const source = otherAccounts.find((a) => a.id === sourceId) ?? null;
  const closeSheet = () => {
    setOpen(false);
    setSourceId("");
  };

  const doImport = async () => {
    if (!source || !policy.connectedAccountId) return;
    setBusy(true);
    try {
      await importAccountSettings(policy.connectedAccountId, source.id);
      await refresh();
      sonnerToast("pos", "Settings imported", `Copied strategy settings from “${source.label}” onto this account.`);
      closeSheet();
    } catch (error) {
      sonnerToast("neg", "Import failed", error instanceof ConsoleApiError ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Btn size="sm" onClick={() => setOpen(true)} title="Copy strategy settings from another connected account onto this one.">
        Import from account…
      </Btn>
      <Sheet open={open} onClose={closeSheet} title="Import settings from another account">
        <p className="mb-3 text-[length:var(--con-fs-xs)] leading-relaxed text-[color:var(--con-faint)]">
          Copies strategy settings — models, prompt, guardrails, weights, watchlist, tax treatment — from another
          connected account onto {currentLabel ? `“${currentLabel}”` : "this account"}. Does not touch broker
          connection, credentials, or run state.
        </p>
        <Field label="Source account" htmlFor="import-source-account">
          <Select id="import-source-account" value={sourceId} onChange={(e) => setSourceId(e.target.value)} disabled={busy}>
            <option value="">Choose an account…</option>
            {otherAccounts.map((account) => (
              <option key={account.id} value={account.id}>
                {account.label} ({account.broker} · {account.environment})
              </option>
            ))}
          </Select>
        </Field>
        {source && (
          <div className="mt-4 rounded-control border border-[color:var(--con-warn-border)] bg-[color:var(--con-warn-soft)] p-3">
            <p className="mb-2 text-[length:var(--con-fs-xs)] leading-relaxed">
              Copies strategy settings — models, prompt, guardrails, weights, watchlist, tax treatment — from
              “{source.label}” onto {currentLabel ? `“${currentLabel}”` : "this account"}. Does not touch broker
              connection, credentials, or run state.
            </p>
            <div className="flex justify-end gap-2">
              <Btn variant="ghost" size="sm" disabled={busy} onClick={() => setSourceId("")}>
                Cancel
              </Btn>
              <Btn variant="primary" size="sm" disabled={busy} onClick={() => void doImport()}>
                {busy ? "Importing…" : "Import settings"}
              </Btn>
            </div>
          </div>
        )}
      </Sheet>
    </>
  );
}

// ── AI review (#12) ──────────────────────────────────────────────────────────

interface ReviewChange {
  key: string;
  label: string;
  from: string;
  to: string;
  direction: "looser" | "tighter" | "changed";
}

const DEFS_BY_PATH = new Map<string, FieldDef>(ALL_DEFS.map((def) => [def.path, def]));

function fmtRaw(def: FieldDef | undefined, value: unknown): string {
  if (value === undefined || value === null || value === "") return "unset";
  if (typeof value === "boolean") return value ? "on" : "off";
  if (typeof value === "number") {
    if (def?.kind === "money") return `$${value}`;
    if (def?.kind === "pct") return `${value}%`;
    if (def?.kind === "minutes") return `${value} min`;
    if (def?.kind === "seconds") return `${value} s`;
    return String(value);
  }
  return String(value);
}

function ReviewDirectionTag({ direction }: { direction: ReviewChange["direction"] }) {
  if (direction === "changed") return null;
  const unlocks = direction === "looser";
  const Icon = unlocks ? Unlock : Lock;
  const label = unlocks ? "Unlocks" : "Locks Down";
  const title = unlocks
    ? "Raises a cap, removes a protection, broadens the universe, or otherwise expands trading authority."
    : "Adds a protection, lowers a cap, narrows the universe, or otherwise restricts trading authority.";
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full border border-current px-1.5 py-0.5 text-[length:var(--con-fs-xs)] font-bold"
      style={{ color: unlocks ? "var(--con-warn)" : "var(--con-pos)" }}
      title={title}
    >
      <Icon size={12} aria-hidden />
      {label}
    </span>
  );
}

/** Flatten the tune proposal's policy/weights patch into labeled from→to rows,
 *  classified LOOSER/TIGHTER via the same guardrail metadata the Guardrails
 *  editor uses — so brokerage loosening costs the same typed word here too. */
function reviewChanges(patch: StrategyTuningPatch, policy: TradingPolicy): ReviewChange[] {
  const rows: ReviewChange[] = [];

  const push = (path: string, label: string, from: unknown, to: unknown, direction?: ReviewChange["direction"]) => {
    const same = (from === undefined && to === undefined) || from === to;
    if (same) return;
    const def = DEFS_BY_PATH.get(path);
    rows.push({
      key: path,
      label,
      from: fmtRaw(def, from),
      to: fmtRaw(def, to),
      direction: direction ?? (def ? classify(def, from, to) : "changed")
    });
  };

  for (const [k, v] of Object.entries(patch.scoringWeights ?? {})) {
    push(`scoringWeights.${k}`, `Weight: ${k}`, policy.scoringWeights?.[k as keyof ScoringWeights], v);
  }

  const p = patch.policy ?? {};
  for (const [k, v] of Object.entries(p)) {
    if (k === "riskRules" || k === "sectorCaps") continue;
    if (k === "strategyAuthority") {
      const from = policy.strategyAuthority;
      if (v !== from) {
        // propose→decide arms Autopilot — the loosest possible move.
        push(k, "Autonomy", from === "decide" ? "Autopilot" : "Ask-first", v === "decide" ? "Autopilot" : "Ask-first", v === "decide" ? "looser" : "tighter");
      }
      continue;
    }
    push(k, DEFS_BY_PATH.get(k)?.label ?? k, getAtPath(policy, k), v);
  }
  for (const [k, v] of Object.entries(p.riskRules ?? {})) {
    push(`riskRules.${k}`, DEFS_BY_PATH.get(`riskRules.${k}`)?.label ?? `riskRules.${k}`, getAtPath(policy, `riskRules.${k}`), v);
  }
  for (const [k, v] of Object.entries(p.sectorCaps ?? {})) {
    const from = policy.sectorCaps?.[k];
    if (from === v) continue;
    rows.push({
      key: `sectorCaps.${k}`,
      label: `Sector cap: ${k}`,
      from: from === undefined ? "unset" : `${from}%`,
      to: `${v}%`,
      // Raising a sector cap allows more concentration — looser.
      direction: typeof from === "number" ? (v > from ? "looser" : "tighter") : "changed"
    });
  }
  return rows;
}

function AiReviewPanel({
  policy,
  strategyPrompt,
  reality
}: {
  policy: TradingPolicy;
  strategyPrompt: string;
  reality: RealityInfo;
}) {
  const { refresh } = useConsoleActions();
  const [model, setModel] = useState<string>("");
  const [reviewReasoning, setReviewReasoning] = useState<LlmReasoningEffort | undefined>(undefined);
  const [busy, setBusy] = useState<"review" | "apply" | null>(null);
  const [review, setReview] = useState<StrategyTuneResult | null>(null);
  // Id of the persisted review row (from the POST response or a restored review) — passed to
  // resolveTuneReview so Apply/Discard/dismiss keep the server's record in sync. Null for a review
  // this session generated but the server hasn't (yet) told us an id for, or once resolved.
  const [reviewId, setReviewId] = useState<string | null>(null);
  // Set only when `review` came from fetchLatestTuneReview (not a fresh generate() in this
  // session) — drives the "Restored unapplied review…" banner. Cleared on dismiss/apply/discard.
  const [restoredBanner, setRestoredBanner] = useState<{ createdAt: string; model: string } | null>(null);
  const [typed, setTyped] = useState("");
  useUnsavedChanges(review !== null);

  // Restore an unapplied review on mount (e.g. after a reload or lost connection before Apply) —
  // scoped to THIS account. Resilient by construction: fetchLatestTuneReview swallows its own
  // errors and resolves null (the server contract may not exist yet / this is a nice-to-have, never
  // a blocking requirement), and the `reviewRef` guard skips restoring over a review the user
  // already started generating in the brief window before this resolves.
  const reviewRef = useRef(review);
  useEffect(() => {
    reviewRef.current = review;
  }, [review]);
  useEffect(() => {
    let cancelled = false;
    fetchLatestTuneReview(policy.connectedAccountId).then((restored) => {
      if (cancelled || !restored || reviewRef.current !== null) return;
      setReview(restored.result);
      setReviewId(restored.id);
      setModel(restored.model ?? "");
      if (restored.reasoningEffort) setReviewReasoning(restored.reasoningEffort);
      setRestoredBanner({ createdAt: restored.createdAt, model: restored.model || "local rules (no LLM)" });
    });
    return () => {
      cancelled = true;
    };
  }, [policy.connectedAccountId]);

  // The rotation sentinel is not a callable model — when a rotating seat would be inherited,
  // fall through to the next concrete choice (AI review runs once, outside the per-run rotation).
  // ST-4692: when no team holds a concrete model (both draw from several models), the review runs
  // on one of the chosen models — Red's first offered one, then Green's — exactly as
  // policyForTuningReviewer does server-side.
  const concreteSeatModel = [policy.redTeamLlmModel, policy.llmModel].find((m) => m && m !== ROTATE_ALL_MODELS_ID) || "";
  const redSetMember =
    !concreteSeatModel && policy.redTeamLlmModel === ROTATE_ALL_MODELS_ID ? representativeSeatModel(policy, "red") : undefined;
  const greenSetMember =
    !concreteSeatModel && !redSetMember && policy.llmModel === ROTATE_ALL_MODELS_ID ? representativeSeatModel(policy, "green") : undefined;
  const inheritedReviewerModel = concreteSeatModel || redSetMember || greenSetMember || "";
  const inheritedReviewerLabel =
    redSetMember || (policy.redTeamLlmModel && policy.redTeamLlmModel !== ROTATE_ALL_MODELS_ID) ? "Red Team" : "Green Team";
  // With EVERY team seat drawing from the whole pool (nothing ticked, so no set member to stand in)
  // there is no concrete model to inherit; a blank pick then honestly
  // degrades server-side to local rules (no LLM) — disclose that upfront instead of only via the
  // after-the-fact "local rules" chip (see policyForTuningReviewer in src/lib/strategy-tuning.ts).
  const rotationBlocksInheritance =
    !inheritedReviewerModel && [policy.redTeamLlmModel, policy.llmModel].some((m) => m === ROTATE_ALL_MODELS_ID);
  const reviewerModel = model || inheritedReviewerModel;
  const reviewerReasoningControl = reasoningControlForModels([reviewerModel]);
  // Per-team reasoning (2026-07-10): when the seat being inherited is the Reviewer's, its default
  // effort is the reviewer's own (redTeamReasoningEffort, falling back to the proposer's) —
  // mirrors policyForTuningReviewer / resolveReviewerReasoningEffort server-side.
  const inheritedEffort =
    !model && inheritedReviewerLabel === "Red Team"
      ? (policy.redTeamReasoningEffort ?? policy.llmReasoningEffort)
      : policy.llmReasoningEffort;
  const reviewerReasoningValue = reviewerReasoningControl
    ? normalizeReasoningValueForControl(
        [reviewerModel],
        reviewerReasoningControl,
        reviewReasoning ?? (model ? recommendedReasoningEffortForModel(reviewerModel, "review") : inheritedEffort)
      )
    : undefined;
  const reviewerAdvice = reasoningAdviceForModel(reviewerModel);
  const changes = useMemo(() => (review ? reviewChanges(review.proposedPatch, policy) : []), [review, policy]);
  const promptChanged = Boolean(review?.proposedPatch.prompt && review.proposedPatch.prompt !== strategyPrompt);
  const hasAnyChange = changes.length > 0 || promptChanged;
  const hasLooser = changes.some((c) => c.direction === "looser");
  const needsTyped = reality.tone === "live" && hasLooser && policy.requireTypedConfirmation !== false;

  // Best-effort server-side resolve — never blocks or throws into the caller. A failed resolve
  // just means the review may resurface as "restored" on next load, which is a safe (non-destructive)
  // fallback rather than a reason to hold up the UI the user is actively dismissing/applying.
  const resolveReviewSilently = (id: string, status: "applied" | "dismissed") => {
    resolveTuneReview(id, status).catch(() => {});
  };

  const discard = () => {
    if (reviewId) resolveReviewSilently(reviewId, "dismissed");
    setReview(null);
    setReviewId(null);
    setRestoredBanner(null);
    setTyped("");
  };

  const generate = async () => {
    setBusy("review");
    try {
      const result = await tuneStrategy(model || undefined, reviewerReasoningValue, policy.connectedAccountId);
      setReview(result);
      setReviewId(result.reviewId ?? null);
      setRestoredBanner(null);
      setTyped("");
    } catch (error) {
      sonnerToast("neg", "Review failed", error instanceof ConsoleApiError ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const apply = async () => {
    if (!review) return;
    const patch = review.proposedPatch;
    setBusy("apply");
    try {
      const { riskRules, sectorCaps, ...policyRest } = patch.policy ?? {};
      // Same write path as every other strategy edit: PUT /api/policy. The server
      // deep-merges scoringWeights/riskRules; sectorCaps is whole-replace, so merge
      // over the current caps here to keep untouched sectors intact.
      await savePolicy({
        ...policyRest,
        ...(riskRules ? { riskRules } : {}),
        ...(sectorCaps ? { sectorCaps: { ...policy.sectorCaps, ...sectorCaps } } : {}),
        ...(patch.scoringWeights ? { scoringWeights: patch.scoringWeights } : {}),
        ...(patch.prompt ? { strategyPrompt: patch.prompt } : {})
      }, policy.connectedAccountId);
      await refresh();
      if (reviewId) resolveReviewSilently(reviewId, "applied");
      setReview(null);
      setReviewId(null);
      setRestoredBanner(null);
      setTyped("");
      sonnerToast("pos", "Review changes applied", "Takes effect on the next run.");
    } catch (error) {
      sonnerToast("neg", "Not applied", error instanceof ConsoleApiError ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card
      title="AI review"
      action={
        review ? (
          <Btn variant="ghost" size="sm" disabled={busy !== null} onClick={discard}>
            Discard
          </Btn>
        ) : undefined
      }
    >
      <p className="mb-3 text-[length:var(--con-fs-xs)] text-[color:var(--con-faint)]">
        A strategist model reads this account&apos;s recent performance, missed opportunities, factor evidence, and the
        market backdrop, then proposes prompt/weight/guardrail changes. Nothing is applied until you review the exact
        diff and commit it — the same rules as editing by hand, including a typed word for LIVE authority expansion.
      </p>

      {review && restoredBanner && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-control border border-[color:var(--con-line)] bg-[color:var(--con-surface-2)] px-3 py-2 text-[length:var(--con-fs-xs)]">
          <span>
            Restored unapplied review from <Ago iso={restoredBanner.createdAt} /> ({restoredBanner.model}).
          </span>
          <Btn
            variant="ghost"
            size="sm"
            disabled={busy !== null}
            onClick={() => {
              if (reviewId) resolveReviewSilently(reviewId, "dismissed");
              setReview(null);
              setReviewId(null);
              setRestoredBanner(null);
              setTyped("");
            }}
          >
            Dismiss
          </Btn>
        </div>
      )}

      {!review ? (
        <div className="flex flex-col gap-3">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Strategist"
              hint={
                rotationBlocksInheritance
                  ? `No team holds one model this review can use (a team drawing from every offered model has none to lend), so there is no model to inherit.${SENTENCE_GAP}Pick a strategist model here — left blank, the review runs on local rules (no LLM).`
                  : `Blank = same as ${inheritedReviewerLabel}.  AI Review has no separate account-level model.`
              }
              htmlFor="ai-review-model"
            >
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <Select
                    id="ai-review-model"
                    value={model}
                    onChange={(e) => {
                      const nextModel = e.target.value;
                      setModel(nextModel);
                      setReviewReasoning(nextModel ? recommendedReasoningEffortForModel(nextModel, "review") : undefined);
                    }}
                  >
                    <option value="">
                      {rotationBlocksInheritance ? "No model — local rules (no LLM)" : `Same As ${inheritedReviewerLabel}`}
                    </option>
                    {CURATED_LLM_MODEL_GROUPS.map((group) => (
                      <optgroup key={group.provider} label={group.label}>
                        {group.options.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </Select>
                </div>
                <ModelStatsButton role="strategist" />
              </div>
            </Field>
            {reviewerReasoningControl && reviewerReasoningValue && (
              <div>
                <Field label={reviewerReasoningControl.label} hint={reviewerReasoningControl.hint} htmlFor="ai-review-effort">
                  <Select
                    id="ai-review-effort"
                    value={reviewerReasoningValue}
                    onChange={(e) => setReviewReasoning(e.target.value as LlmReasoningEffort)}
                  >
                    {reviewerReasoningControl.options.map((option) => (
                      <option key={option.value} value={option.value} title={option.hint}>
                        {option.label}
                        {option.value === recommendedReasoningEffortForModel(reviewerModel, "review") ? " — recommended" : ""}
                      </option>
                    ))}
                  </Select>
                </Field>
                {reviewerAdvice && (
                  <p className="mt-1.5 text-[length:var(--con-fs-xs)] text-[color:var(--con-muted)]">{reviewerAdvice}</p>
                )}
              </div>
            )}
          </div>
          <div className="flex justify-end">
            <Btn variant="primary" disabled={busy !== null} onClick={() => void generate()}>
              {busy === "review" ? "Reviewing…" : "Generate review"}
            </Btn>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-3 text-[length:var(--con-fs-sm)]">
          <div className="flex flex-wrap items-center gap-2">
            <Chip tone={review.generatedBy === "llm" ? "accent" : "muted"}>
              {review.generatedBy === "llm" ? "LLM review" : "local rules (no LLM)"}
            </Chip>
            <span className="con-num text-[color:var(--con-muted)]">Confidence {review.confidenceScore}/100</span>
          </div>
          <p className="leading-relaxed">{review.summary}</p>
          {review.rationale && <p className="leading-relaxed text-[color:var(--con-muted)]">{review.rationale}</p>}
          {(review.marketContext || review.performanceReadout) && (
            <details className="con-disclosure">
              <summary>Evidence the reviewer saw</summary>
              <div className="flex flex-col gap-2 pb-2 text-[length:var(--con-fs-xs)] text-[color:var(--con-muted)]">
                {review.performanceReadout && <p>{review.performanceReadout}</p>}
                {review.marketContext && <p>{review.marketContext}</p>}
              </div>
            </details>
          )}
          {review.cautions.length > 0 && (
            <ul className="list-disc pl-4 text-[length:var(--con-fs-xs)] text-[color:var(--con-warn)]">
              {review.cautions.map((c, i) => (
                <li key={i}>{c}</li>
              ))}
            </ul>
          )}

          {/* The diff — exactly what Apply would write. */}
          <div className="rounded-control border border-[color:var(--con-line)] p-3">
            <div className="con-card-title mb-1">Proposed changes</div>
            {!hasAnyChange ? (
              <p className="text-[color:var(--con-muted)]">No changes proposed — the reviewer left everything as is.</p>
            ) : (
              <div className="flex flex-col divide-y divide-[color:var(--con-line)]">
                {promptChanged && (
                  <details className="con-disclosure">
                    <summary>Prompt rewrite proposed</summary>
                    <div className="grid gap-2 pb-2 sm:grid-cols-2">
                      <div>
                        <div className="con-card-title mb-1">Current</div>
                        <pre className="con-mono max-h-48 overflow-auto whitespace-pre-wrap rounded-control bg-[color:var(--con-surface-2)] p-2 text-[length:var(--con-fs-2xs)] leading-relaxed">{strategyPrompt}</pre>
                      </div>
                      <div>
                        <div className="con-card-title mb-1">Proposed</div>
                        <pre className="con-mono max-h-48 overflow-auto whitespace-pre-wrap rounded-control bg-[color:var(--con-surface-2)] p-2 text-[length:var(--con-fs-2xs)] leading-relaxed">{review.proposedPatch.prompt}</pre>
                      </div>
                    </div>
                  </details>
                )}
                {changes.map((c) => (
                  <div key={c.key} className="flex items-center justify-between gap-3 py-1.5">
                    <span className="font-semibold">{c.label}</span>
                    <span className="con-num flex items-center gap-2">
                      <span className="text-[color:var(--con-faint)]">{c.from}</span>
                      <span className="text-[color:var(--con-faint)]">→</span>
                      <span>{c.to}</span>
                      <ReviewDirectionTag direction={c.direction} />
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {hasAnyChange &&
            (needsTyped ? (
              <TypedConfirm
                phrase="CONFIRM"
                value={typed}
                onChange={setTyped}
                busy={busy === "apply"}
                variant="primary"
                confirmLabel={
                  <>
                    Apply review changes <LiveTag />
                  </>
                }
                note="At least one proposed change expands authority on a brokerage account.  Unlocking authority costs a typed word here exactly like it does in Guardrails."
                onConfirm={() => void apply()}
              />
            ) : (
              <div className="flex justify-end gap-2">
                <Btn variant="ghost" disabled={busy !== null} onClick={discard}>
                  Discard
                </Btn>
                <Btn variant="primary" disabled={busy !== null} onClick={() => void apply()}>
                  {busy === "apply" ? "Applying…" : "Apply changes"}
                </Btn>
              </div>
            ))}
        </div>
      )}
    </Card>
  );
}
