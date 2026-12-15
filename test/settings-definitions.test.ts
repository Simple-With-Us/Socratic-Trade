/**
 * Settings definitions totality — the serialized payload behind
 * GET /api/mobile/settings-definitions must cover every stored user setting
 * in PolicyUpdateSchema exactly once, so a future schema field without a def
 * fails here instead of silently drifting off the phone's settings surface.
 */
import { describe, expect, it } from "vitest";
import {
  ENTRY_QUALITY,
  ESSENTIALS,
  EXPOSURE,
  HYGIENE,
  INDICES,
  OPTIONS,
  ORDER_TYPES,
  PANIC_BRAKE,
  PROTECTIVE_STOPS,
  SHORTS,
  SOCRATIC_OVERRIDE,
  TAX_RULES,
  TRIGGERS,
  UNIVERSE_FLOOR,
  VOL_TARGETING
} from "../app/console/guardrails/field-defs";
import { buildSettingsDefinitions } from "../src/lib/settings-definitions";
import { PolicyUpdateSchema } from "../src/lib/policy-update-schema";

const GUARDRAIL_GROUPS = [
  { id: "essentials", title: "Essentials", fields: ESSENTIALS },
  { id: "socratic_override", title: "Socratic Override", fields: SOCRATIC_OVERRIDE },
  { id: "exposure", title: "Exposure", fields: EXPOSURE },
  { id: "entry_quality", title: "Entry Quality", fields: ENTRY_QUALITY },
  { id: "protective_stops", title: "Protective Stops", fields: PROTECTIVE_STOPS },
  { id: "panic_brake", title: "Panic Brake", fields: PANIC_BRAKE },
  { id: "shorts", title: "Shorts", fields: SHORTS },
  { id: "options", title: "Options", fields: OPTIONS },
  { id: "hygiene", title: "Hygiene", fields: HYGIENE },
  { id: "tax_rules", title: "Tax Rules", fields: TAX_RULES },
  { id: "universe_floor", title: "Universe Floor", fields: UNIVERSE_FLOOR },
  { id: "vol_targeting", title: "Volatility Targeting", fields: VOL_TARGETING },
  { id: "triggers", title: "Triggers", fields: TRIGGERS }
];

function buildPayload() {
  return buildSettingsDefinitions({ groups: GUARDRAIL_GROUPS, indices: INDICES, orderTypes: ORDER_TYPES });
}

/** Schema keys with no settings def, each with the reason it is not a phone-editable setting. */
const EXCLUSIONS: Record<string, string> = {
  strategyPrompt: "transport — request-only prompt payload, not a stored setting",
  userId: "transport — identifies the caller, not a setting",
  targetConnectedAccountId: "transport — selects the write target for one request",
  systemState: "command-owned — changed by strategy start/stop commands, not a settings editor",
  accountNumber: "identity — the selected broker account, not a setting",
  connectedAccountId: "identity — the selected connected account, not a setting",
  activeProfileId: "profile surface — profiles are managed on their own surface",
  activeBroker: "broker surface — broker selection is managed on its own surface",
  strategyAuthority: "bespoke editor — the authority switch has its own editor on both surfaces",
  llmModel: "strategy-models surface",
  redTeamLlmModel: "strategy-models surface",
  llmFallbackModels: "strategy-models surface",
  redTeamFallbackModels: "strategy-models surface",
  llmRotationModels: "strategy-models surface",
  redTeamRotationModels: "strategy-models surface",
  llmRotationMode: "strategy-models surface",
  redTeamRotationMode: "strategy-models surface",
  llmReasoningEffort: "strategy-models surface",
  redTeamReasoningEffort: "strategy-models surface"
};

describe("settings definitions payload", () => {
  it("has no duplicate paths across all groups", () => {
    const payload = buildPayload();
    const paths = payload.groups.flatMap((group) => group.fields.map((field) => field.path));
    expect(new Set(paths).size).toBe(paths.length);
  });

  it("every def path's root segment is a PolicyUpdateSchema key", () => {
    const schemaKeys = new Set(Object.keys(PolicyUpdateSchema.shape));
    const payload = buildPayload();
    for (const group of payload.groups) {
      for (const field of group.fields) {
        expect(schemaKeys.has(field.path.split(".")[0]), field.path).toBe(true);
      }
    }
  });

  it("every schema key has a def or a recorded exclusion", () => {
    const payload = buildPayload();
    const coveredRoots = new Set(
      payload.groups.flatMap((group) => group.fields.map((field) => field.path.split(".")[0]))
    );
    for (const key of Object.keys(PolicyUpdateSchema.shape)) {
      if (coveredRoots.has(key)) {
        expect(EXCLUSIONS[key], `${key} is both defined and excluded`).toBeUndefined();
      } else {
        expect(EXCLUSIONS[key], `${key} has no def and no exclusion reason`).toBeTruthy();
      }
    }
    // The universe lists ARE defined (they were easy to mistake for exclusions).
    for (const key of ["includedIndices", "additionalSymbols", "blocklist"]) {
      expect(coveredRoots.has(key)).toBe(true);
      expect(EXCLUSIONS[key]).toBeUndefined();
    }
  });

  it("contains all 79 unique Guardrails paths", () => {
    const guardrailPaths = new Set(GUARDRAIL_GROUPS.flatMap((group) => group.fields.map((field) => field.path)));
    expect(guardrailPaths.size).toBe(79);
    const payload = buildPayload();
    const payloadPaths = new Set(payload.groups.flatMap((group) => group.fields.map((field) => field.path)));
    for (const path of guardrailPaths) {
      expect(payloadPaths.has(path), path).toBe(true);
    }
  });

  it("runDuringExtendedHours is the only readOnly field", () => {
    const payload = buildPayload();
    const readOnly = payload.groups.flatMap((group) => group.fields).filter((field) => field.readOnly);
    expect(readOnly.map((field) => field.path)).toEqual(["runDuringExtendedHours"]);
  });

  it("appends the supplementary tax fields into the guardrail tax_rules group", () => {
    const payload = buildPayload();
    const tax = payload.groups.find((group) => group.id === "tax_rules");
    expect(tax).toBeDefined();
    const paths = tax!.fields.map((field) => field.path);
    expect(paths).toContain("taxSettings.washSaleHandling");
    expect(paths).toContain("taxSettings.taxationType");
    expect(paths).toContain("taxSettings.washSaleGuard");
  });

  it("carries the overnight cap's staysCleared effect and a default-backed field's default effect", () => {
    const payload = buildPayload();
    const fields = new Map(payload.groups.flatMap((group) => group.fields.map((field) => [field.path, field])));
    expect(fields.get("maxOrderPctOfOvernightVolume")?.clearEffect).toBe("staysCleared");
    expect(fields.get("riskRules.stopLossPct")?.clearEffect).toBe("default");
    expect(fields.get("universeFloor.minPrice")?.clearEffect).toBe("off");
    expect(fields.get("maxDailyOrders")?.clearEffect).toBe("none");
    expect(fields.get("maxOrderPctOfOvernightVolume")?.defaultValue).toBe(10);
  });
});
