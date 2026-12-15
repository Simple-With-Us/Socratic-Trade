import { resolveRequestUserOrResponse } from "@/lib/request-user";
import { buildSettingsDefinitions } from "@/lib/settings-definitions";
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
} from "../../../console/guardrails/field-defs";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/mobile/settings-definitions — the serialized field definitions the
 * iPhone settings-parity surface renders from: the web Guardrails groups plus
 * the supplementary groups in src/lib/settings-definitions.ts, assembled by
 * buildSettingsDefinitions (dedupe by path, first occurrence wins; the Kalshi
 * group is omitted — every path in it duplicates an earlier group).
 */
export async function GET(request: Request) {
  const user = resolveRequestUserOrResponse(request);
  if (user instanceof Response) return user;

  const payload = buildSettingsDefinitions({
    groups: [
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
    ],
    indices: INDICES,
    orderTypes: ORDER_TYPES
  });

  return NextResponse.json(payload, { headers: { "Cache-Control": "private, no-store" } });
}
