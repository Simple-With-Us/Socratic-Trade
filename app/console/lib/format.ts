/** Formatting helpers for the console. One rule everywhere: missing data
 *  renders as "—" (em dash) — never a fabricated number. */

import { PAPER_DELAYED_PRICE_NOTE } from "@/lib/paper-delayed-price-policy";

export const EM_DASH = "—";

/** Owner ruling (2026-08-11): every timestamp shown to the user displays in
 *  Central Time, regardless of what timezone the underlying data (DB, market
 *  feeds, broker APIs) uses. Display-layer conversion only via Intl, which
 *  handles CST/CDT transitions automatically.
 *
 *  2026-12-17: the zone is a DEVICE-LOCAL display preference now — the owner
 *  can pin a different zone in Settings → Appearance (useConsoleDisplayTimeZone
 *  wires it here at boot), but the DEFAULT stays exactly America/Chicago so
 *  the standing ruling is unchanged for anyone who never touches the select. */
export const DEFAULT_DISPLAY_TIME_ZONE = "America/Chicago";

/** The zone every display helper below formats in. Module-scoped so the
 *  plain (non-hook) helpers keep their call sites unchanged; the hook applies
 *  the stored preference here on boot and on change. */
let activeDisplayTimeZone = DEFAULT_DISPLAY_TIME_ZONE;

/** True when Intl can actually format in `zone` — guards a corrupted or
 *  renamed stored value (an unsupported zone would make every helper throw). */
function isSupportedTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Set the console-wide display zone. `null`/`undefined`/invalid resets to
 *  the default Central Time (the owner's standing ruling). Returns the zone
 *  actually in force afterwards. Pure module state — tests reset it via
 *  `setDisplayTimeZone(null)`. */
export function setDisplayTimeZone(zone: string | null | undefined): string {
  activeDisplayTimeZone = typeof zone === "string" && isSupportedTimeZone(zone) ? zone : DEFAULT_DISPLAY_TIME_ZONE;
  return activeDisplayTimeZone;
}

/** The zone display helpers currently format in (defaults to Central). */
export function getDisplayTimeZone(): string {
  return activeDisplayTimeZone;
}

/** YYYY-MM-DD for a Date in the display timezone — DST-safe calendar-day key. */
function displayDateKey(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: activeDisplayTimeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(d);
}

/** Start of the Central-Time calendar day containing `now`, as an absolute
 *  instant — DST-safe (mirrors src/lib/db-execution.ts's startOfDayInTimeZone,
 *  duplicated here rather than imported since that module pulls in
 *  better-sqlite3 and isn't safe to bundle client-side).
 *
 *  Deliberately NOT display-zone aware (2026-12-17): this is the TRADING-day
 *  boundary the server uses for baseline selection (trading-day.ts /
 *  db-execution.ts are Central regardless of where the user sits), so Day P&L
 *  staleness checks must not follow the device display preference. Feed day
 *  GROUPING (labels like "Today") uses the display zone via dayKey/fmtDay. */
export function startOfCentralDay(now: Date): Date {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: DEFAULT_DISPLAY_TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value])
  );
  const hour = parts.hour === "24" ? 0 : Number(parts.hour); // some engines render midnight as "24"
  const wallAsUTC = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), hour, Number(parts.minute), Number(parts.second));
  const offsetMs = wallAsUTC - now.getTime(); // how far the tz wall-clock leads UTC at `now`
  const midnightWallAsUTC = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), 0, 0, 0);
  return new Date(midnightWallAsUTC - offsetMs);
}

/** Owner-wide copy rule (2026-08-08 mobile punch list): sentences inside one
 *  paragraph are separated by TWO spaces. HTML collapses consecutive plain
 *  spaces to one, so the gap is rendered as NBSP + space — interpose
 *  {SENTENCE_GAP} between sentences in JSX copy instead of a literal "  ". */
export const SENTENCE_GAP = "\u00A0 ";

/** Account-level note for an Alpaca PAPER book.  No clock: a fallback price is not that tape's print. */
export function paperDelayNote(active: unknown): string | undefined {
  if (active == null || active === false || active === "") return undefined;
  return PAPER_DELAYED_PRICE_NOTE;
}

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usdWhole = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const numFmt = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

export function fmtMoney(v: number | null | undefined): string {
  return isNum(v) ? usd.format(v) : EM_DASH;
}

export function fmtMoneyWhole(v: number | null | undefined): string {
  return isNum(v) ? usdWhole.format(v) : EM_DASH;
}

export function fmtSignedMoney(v: number | null | undefined): string {
  if (!isNum(v)) return EM_DASH;
  return `${v > 0 ? "+" : ""}${usd.format(v)}`;
}

export function fmtPct(v: number | null | undefined, digits = 2, signed = false): string {
  if (!isNum(v)) return EM_DASH;
  let text = v.toFixed(digits);
  // Never render negative zero (owner rule, 2026-08-08): -0 and tiny negatives
  // that round to "-0.0" display as plain zero.
  if (/^-0(\.0+)?$/.test(text)) text = text.slice(1);
  const sign = signed && v > 0 ? "+" : "";
  return `${sign}${text}%`;
}

export function fmtNum(v: number | null | undefined): string {
  return isNum(v) ? numFmt.format(v) : EM_DASH;
}

export function fmtQty(v: number | null | undefined): string {
  if (!isNum(v)) return EM_DASH;
  return Number.isInteger(v) ? String(v) : v.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

/** Humanized relative time ("3m ago"); pair with fmtExact for the hover. */
export function timeAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return EM_DASH;
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return EM_DASH;
  const diff = now - t;
  if (diff < 0) return timeUntil(iso, now);
  const s = Math.floor(diff / 1000);
  if (s < 45) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(t).toLocaleDateString(undefined, { timeZone: activeDisplayTimeZone });
}

export function timeUntil(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return EM_DASH;
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return EM_DASH;
  const diff = t - now;
  if (diff <= 0) return "now";
  const m = Math.ceil(diff / 60_000);
  if (m < 60) return `in ${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `in ${h}h ${m % 60}m`;
  return `in ${Math.floor(h / 24)}d`;
}

/** Exact timestamp for tooltips: "Jul 2, 2026, 2:41:07 PM". */
export function fmtExact(iso: string | null | undefined): string {
  if (!iso) return EM_DASH;
  const t = new Date(iso);
  if (!Number.isFinite(t.getTime())) return EM_DASH;
  return t.toLocaleString(undefined, {
    timeZone: activeDisplayTimeZone,
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit"
  });
}

export function fmtClock(date: Date | null | undefined): string {
  if (!date) return EM_DASH;
  return date.toLocaleTimeString(undefined, { timeZone: activeDisplayTimeZone, hour: "numeric", minute: "2-digit", second: "2-digit" });
}

export function fmtDay(iso: string | null | undefined): string {
  if (!iso) return EM_DASH;
  const t = new Date(iso);
  if (!Number.isFinite(t.getTime())) return EM_DASH;
  const tKey = displayDateKey(t);
  if (tKey === displayDateKey(new Date())) return "Today";
  if (tKey === displayDateKey(new Date(Date.now() - 86_400_000))) return "Yesterday";
  return t.toLocaleDateString(undefined, { timeZone: activeDisplayTimeZone, weekday: "short", month: "short", day: "numeric" });
}

/** Display-timezone calendar-day key (for grouping feeds by day). */
export function dayKey(iso: string): string {
  return displayDateKey(new Date(iso));
}
