/**
 * Serialized settings definitions for the mobile settings-parity surface.
 *
 * The web Guardrails console renders from `app/console/guardrails/field-defs.ts`
 * (FieldDef shape in `app/console/lib/policy-diff.ts`).  This module holds the
 * SUPPLEMENTARY defs for every audited policy field those Guardrails defs do
 * not cover, and assembles the payload served by
 * `GET /api/mobile/settings-definitions` from both sources, so the phone
 * renders the same field set the web does — one definition source, no drift.
 *
 * `clearEffect` mirrors `policy-diff.ts` `clearedFallback` semantics:
 *  - "none"         — the field is not optional; it cannot be cleared.
 *  - "off"          — clearing genuinely turns the guard off (no shipped
 *                     default comes back, or the default is 0).
 *  - "default"      — clearing reverts to the shipped DEFAULT_POLICY value
 *                     (mergePolicy refills it on read).
 *  - "staysCleared" — `maxOrderPctOfOvernightVolume` only: a stored clear is
 *                     preserved verbatim and never refilled (the #5591
 *                     contract); while the overnight cap is on it blocks.
 */

import { DEFAULT_POLICY } from "./defaults";
import { ALL_LLM_REASONING_EFFORTS } from "./llm-request";
import type { FieldDef } from "../../app/console/lib/policy-diff";

/** Kinds the serialized payload may carry beyond the web FieldDef union. */
export type SupplementaryFieldKind =
  | "text"
  | "model"
  | "indexList"
  | "symbolList"
  | "orderTypeList"
  | "numberMap"
  | "rotationPin";

export type SerializedFieldKind = FieldDef["kind"] | SupplementaryFieldKind;

export interface SerializedFieldDef {
  path: string;
  label: string;
  kind: SerializedFieldKind;
  optional: boolean;
  hint?: string;
  options?: Array<{ value: string; label: string }>;
  optionValues?: Record<string, unknown>;
  looserWhen?: FieldDef["looserWhen"];
  looseRank?: Record<string, number>;
  readOnly: boolean;
  /** The DEFAULT_POLICY value at `path`; JSON null when the default has none. */
  defaultValue: unknown;
  clearEffect: "none" | "off" | "default" | "staysCleared";
}

export interface SerializedSettingsGroup {
  id: string;
  title: string;
  fields: SerializedFieldDef[];
}

export interface SettingsDefinitionsPayload {
  version: 1;
  indices: unknown;
  orderTypes: string[];
  groups: SerializedSettingsGroup[];
}

export interface GuardrailGroupInput {
  id: string;
  title: string;
  fields: FieldDef[];
}

/** A supplementary def: the web FieldDef shape with the widened kind union. */
export type SupplementaryFieldDef = Omit<FieldDef, "kind"> & { kind: SerializedFieldKind };

interface SupplementaryGroup {
  id: string;
  title: string;
  fields: SupplementaryFieldDef[];
}

function getAtPath(root: unknown, path: string): unknown {
  let value: unknown = root;
  for (const key of path.split(".")) {
    if (value == null || typeof value !== "object") return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

const SELL_TO_FUND_OPTIONS = [
  { value: "off", label: "Off — Never Sell to Fund" },
  { value: "suggest", label: "Suggest Only (No Orders)" },
  { value: "propose", label: "Propose Sells for Approval" },
  { value: "automated", label: "Automated — Sell to Fund" }
];

export const SUPPLEMENTARY_GROUPS: SupplementaryGroup[] = [
  {
    id: "strategy",
    title: "Strategy",
    fields: [
      {
        path: "holdingHorizon",
        label: "Holding horizon",
        kind: "select",
        options: [
          { value: "intraday", label: "Intraday" },
          { value: "swing", label: "Swing" },
          { value: "position", label: "Position" },
          { value: "longterm", label: "Long Term" }
        ]
      },
      {
        path: "requireTypedConfirmation",
        label: "Require typed confirmation",
        kind: "bool",
        looserWhen: "off",
        hint: "Approving a broker order, replacing a live order, and loosening a guardrail on a live account ask you to type the confirmation phrase first.  Turning this off makes those ordinary one-click actions."
      },
      {
        path: "sellToFundBuy",
        label: "Sell to Fund Buys",
        kind: "select",
        options: SELL_TO_FUND_OPTIONS,
        looseRank: { off: 0, suggest: 1, propose: 2, automated: 3 },
        hint: "How to raise cash when intended buys exceed buying power.  Off = Never."
      }
    ]
  },
  {
    id: "universe",
    title: "Universe",
    fields: [
      { path: "includedIndices", label: "Indices", kind: "indexList" },
      { path: "additionalSymbols", label: "Always-include symbols", kind: "symbolList" },
      { path: "blocklist", label: "Blocklist", kind: "symbolList" }
    ]
  },
  {
    id: "models",
    title: "Models",
    fields: [{ path: "rotationPin", label: "Rotation pin", kind: "rotationPin" }]
  },
  {
    id: "learning",
    title: "Learning Review",
    fields: [
      { path: "learningReviewEnabled", label: "Learning review", kind: "bool" },
      {
        path: "learningReviewMode",
        label: "Learning review mode",
        kind: "select",
        options: [
          { value: "annotate", label: "Annotate Only" },
          { value: "decide", label: "Decide (Apply Verdicts)" }
        ]
      },
      { path: "learningReviewModel", label: "Learning review model", kind: "model" },
      {
        path: "learningReviewReasoningEffort",
        label: "Learning review reasoning effort",
        kind: "select",
        options: ALL_LLM_REASONING_EFFORTS.map((value) => ({
          value,
          label: value.charAt(0).toUpperCase() + value.slice(1)
        }))
      },
      { path: "learningReviewMinNewLessons", label: "Min new lessons to review", kind: "int", optional: true },
      { path: "learningReviewMaxWaitDays", label: "Max wait between reviews (days)", kind: "int", optional: true }
    ]
  },
  {
    id: "tuning",
    title: "Strategy Tuning",
    fields: [
      {
        path: "outcomeGradingMode",
        label: "Outcome grading",
        kind: "select",
        options: [
          { value: "raw", label: "Raw Returns" },
          { value: "alpha", label: "Alpha (Benchmark-Relative)" }
        ]
      },
      {
        path: "benchmarkMode",
        label: "Benchmark basis",
        kind: "select",
        options: [
          { value: "market", label: "Market Index" },
          { value: "sector", label: "Sector" }
        ]
      },
      { path: "marketScanCandidateLimit", label: "Market scan candidate limit", kind: "int" },
      { path: "marketScanOutlierReserve", label: "Market scan outlier reserve", kind: "int" },
      { path: "autoRemediateStaleExits", label: "Auto-remediate stale exits", kind: "bool" },
      { path: "permittedOrderTypes", label: "Permitted order types", kind: "orderTypeList" },
      { path: "scoringWeights", label: "Scoring weights", kind: "numberMap" },
      { path: "sectorCaps", label: "Sector caps (%)", kind: "numberMap" },
      { path: "defaultSectorCapPct", label: "Default sector cap (%)", kind: "pct", optional: true }
    ]
  },
  {
    // Appended INTO the Guardrails tax_rules group by buildSettingsDefinitions
    // when that group exists; a standalone group only if it does not.
    id: "tax_rules",
    title: "Tax Rules",
    fields: [
      {
        path: "taxSettings.taxationType",
        label: "Taxation type",
        kind: "select",
        options: [
          { value: "taxable", label: "Taxable" },
          { value: "roth_ira", label: "Roth IRA" },
          { value: "traditional_ira", label: "Traditional IRA" }
        ]
      },
      { path: "taxSettings.washSaleGuard", label: "Wash-sale guard", kind: "bool" },
      { path: "taxSettings.shortTermRatePct", label: "Short-term tax rate (%)", kind: "pct", optional: true },
      { path: "taxSettings.longTermRatePct", label: "Long-term tax rate (%)", kind: "pct", optional: true },
      { path: "taxSettings.subtractFromResults", label: "Subtract taxes from results", kind: "bool" }
    ]
  },
  {
    id: "notifications",
    title: "Notifications",
    fields: [
      { path: "notificationSettings.webhookUrl", label: "Webhook URL", kind: "text", optional: true }
    ]
  },
  {
    id: "fmp",
    title: "Data Sources — FMP",
    fields: [
      { path: "fmpRealTimeDataEnabled", label: "FMP real-time data", kind: "bool" },
      { path: "fmpMacroDataEnabled", label: "FMP macro data", kind: "bool" },
      { path: "fmpEventsDataEnabled", label: "FMP events data", kind: "bool" },
      { path: "fmpFundamentalsDataEnabled", label: "FMP fundamentals data", kind: "bool" }
    ]
  }
];

function clearEffectFor(def: { path: string; optional?: boolean }): SerializedFieldDef["clearEffect"] {
  if (!def.optional) return "none";
  if (def.path.startsWith("universeFloor.")) return "off";
  if (def.path === "maxOrderPctOfOvernightVolume") return "staysCleared";
  const d = getAtPath(DEFAULT_POLICY, def.path);
  return typeof d === "number" && Number.isFinite(d) && d > 0 ? "default" : "off";
}

function serializeField(def: FieldDef | SupplementaryFieldDef): SerializedFieldDef {
  const defaultValue = getAtPath(DEFAULT_POLICY, def.path);
  return {
    path: def.path,
    label: def.label,
    kind: def.kind,
    optional: def.optional === true,
    ...(def.hint !== undefined ? { hint: def.hint } : {}),
    ...(def.options !== undefined ? { options: def.options } : {}),
    ...(def.optionValues !== undefined ? { optionValues: def.optionValues } : {}),
    ...(def.looserWhen !== undefined ? { looserWhen: def.looserWhen } : {}),
    ...(def.looseRank !== undefined ? { looseRank: def.looseRank } : {}),
    // Retired control (see the comment on its def in field-defs.ts): under 23/5
    // the run gate ignores runDuringExtendedHours, and the web Guardrails page
    // renders it read-only as the strategy-run-hours summary — never a toggle.
    readOnly: def.path === "runDuringExtendedHours",
    defaultValue: defaultValue === undefined ? null : defaultValue,
    clearEffect: clearEffectFor(def)
  };
}

/**
 * Assemble the serialized payload.
 *
 * @param input.groups    Guardrail groups ({id, title, fields}) in render order.
 * @param input.indices   The INDICES list from field-defs, passed through verbatim.
 * @param input.orderTypes The ORDER_TYPES list from field-defs, passed through verbatim.
 *
 * Fields are deduped by path across ALL groups — first occurrence wins (so the
 * KALSHI_EVENT_DEFS duplicates never reach the payload even if a caller passes
 * them).  Supplementary groups append after the guardrail groups, except the
 * tax_rules supplementary fields, which append INTO the guardrail tax_rules
 * group when it exists.
 */
export function buildSettingsDefinitions(input: {
  groups: GuardrailGroupInput[];
  indices: unknown;
  orderTypes: string[];
}): SettingsDefinitionsPayload {
  const seen = new Set<string>();
  const groups: SerializedSettingsGroup[] = [];

  const takeFields = (fields: Array<FieldDef | SupplementaryFieldDef>): SerializedFieldDef[] => {
    const out: SerializedFieldDef[] = [];
    for (const def of fields) {
      if (seen.has(def.path)) continue;
      seen.add(def.path);
      out.push(serializeField(def));
    }
    return out;
  };

  for (const group of input.groups) {
    groups.push({ id: group.id, title: group.title, fields: takeFields(group.fields) });
  }

  for (const supplementary of SUPPLEMENTARY_GROUPS) {
    if (supplementary.id === "tax_rules") {
      const existing = groups.find((group) => group.id === "tax_rules");
      if (existing) {
        existing.fields.push(...takeFields(supplementary.fields));
        continue;
      }
    }
    groups.push({ id: supplementary.id, title: supplementary.title, fields: takeFields(supplementary.fields) });
  }

  return { version: 1, indices: input.indices, orderTypes: input.orderTypes, groups };
}
