"use client";

/** Session/trade-date words shared by every console surface that labels a session:
 *  the FreshnessStrip's "Market:" cell, the session chip beside the TIF chip on
 *  Orders, the approval card, and fill receipts.  One rule everywhere: a value
 *  the server did not send (or an unknown union member from an older payload)
 *  renders as NO chip / "—" — never an invented session.
 *
 *  Trade-date weekday names parse the server's `tradeDateEt` (ET calendar date,
 *  YYYY-MM-DD) at fixed UTC noon so the ET calendar day itself decides the
 *  weekday regardless of the viewer's timezone. */

import { Chip } from "../ui/primitives";
import { EM_DASH } from "./format";

/** The session chip itself — one rendering, three surfaces (Orders rows beside the TIF
 *  chip, the approval-card header, fill receipts).  Renders NOTHING when the row carries
 *  no known session value: absence is honest, not a dash to strip-mine. */
export function SessionChip({
  marketHours,
  className,
  title
}: {
  marketHours: string | undefined | null;
  className?: string;
  title?: string;
}) {
  const words = marketHoursWords(marketHours);
  if (!words) return null;
  return (
    <Chip tone="muted" className={className} title={title ?? marketHoursTitle(marketHours)}>
      {words}
    </Chip>
  );
}

/** src/lib/market-hours.ts `MarketSession` → owner-facing words. */
export function marketSessionWords(session: string | undefined | null): string {
  switch (String(session ?? "").trim().toLowerCase()) {
    case "pre":
      return "Pre-market";
    case "regular":
      return "Regular session";
    case "post":
      return "Post-market";
    case "overnight":
      return "Overnight session";
    case "pause":
      return "Settlement pause";
    case "closed":
      return "Closed";
    default:
      return EM_DASH;
  }
}

/** Title explaining what the freshness strip's session word is derived from. */
export function marketSessionTitle(): string {
  return "The market session as of the snapshot this page was built from.  Under the 23/5 schedule the trading week runs Sunday 9:00 PM ET to Friday 8:00 PM ET, with a 8:00-9:00 PM ET settlement pause.";
}

/** src/lib/types.ts `MarketHours` (placement-time session of an order or fill) →
 *  the short chip word.  Returns null for absent/unknown values so callers render
 *  nothing rather than a fabricated chip. */
export function marketHoursWords(marketHours: string | undefined | null): string | null {
  switch (String(marketHours ?? "").trim().toLowerCase()) {
    case "extended_hours":
    case "all_day_hours":
      // Under the 23/5 schedule the broker's extended-hours tag is the overnight
      // session's eligibility — the chip says the word the owner can act on.
      return "Overnight";
    case "regular_hours":
      return "Regular";
    default:
      return null;
  }
}

/** Chip title for an order's session value. */
export function marketHoursTitle(marketHours: string | undefined | null): string {
  switch (String(marketHours ?? "").trim().toLowerCase()) {
    case "extended_hours":
      return "The broker accepted this order for the overnight session (extended hours), so it can fill outside regular hours too.  Reported by the broker on the order row.";
    case "all_day_hours":
      return "This order may execute in any live session — regular and overnight alike.  Reported with the order.";
    case "regular_hours":
      return "Regular-hours only: the broker holds this order for the 9:30 AM - 4:00 PM ET session and will not fill it overnight.  Reported by the broker on the order row.";
    default:
      return "The broker did not report a session for this order, so no session is shown.";
  }
}

/** Chip title for a fill's placement-time session (from the linked proposal). */
export function fillMarketHoursTitle(marketHours: string | undefined | null): string {
  switch (String(marketHours ?? "").trim().toLowerCase()) {
    case "extended_hours":
    case "all_day_hours":
      return "The order this fill came from was placed for the overnight session (extended hours).  The fill itself may have executed in any live session the price reached.";
    case "regular_hours":
      return "The order this fill came from was placed for the regular session.";
    default:
      return "No linked proposal carried a session, so none is shown.";
  }
}

/** Short weekday ("Tue") for a `tradeDateEt` value, or null when absent/unparseable. */
export function tradeDateWeekdayLabel(tradeDateEt: string | undefined | null): string | null {
  const value = String(tradeDateEt ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const ms = Date.parse(`${value}T12:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short" }).format(new Date(ms));
  return weekday || null;
}
