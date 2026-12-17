// US market session detector using America/New_York wall-clock time.
// 23/5 schedule (live since Sunday, December 6, 2026 — Nasdaq, NYSE Arca, Cboe EDGX, MEMX, 24X):
// the trading week runs Sunday 21:00 ET through Friday 20:00 ET, near-continuous.
//   Overnight: 21:00–04:00 ET (Sunday–Thursday evenings; the trade date is the NEXT trading
//     day for the 21:00–24:00 leg and the same calendar day for the 00:00–04:00 leg — the SIP
//     session rolls over at 21:00 ET).
//   Day: pre-market 04:00–09:30 ET, regular 09:30–16:00 ET, post-market 16:00–20:00 ET.
//   Pause: 20:00–21:00 ET Monday–Thursday (clearing/maintenance; no exchange trading).
// Regular (core) hours are unchanged: Mon–Fri 09:30–16:00 ET, official auctions unchanged.
// NYSE itself did not extend; NYSE-listed names trade overnight on NYSE Arca and peers.
// Market holidays ARE modeled via getMarketHolidays() (see lines below).  An overnight session
// exists only when its TRADE DATE is a trading day: the session preceding a full-close holiday
// does not run, and the session starting on the holiday evening itself (trade date = the next
// trading day) does.

export type MarketSession = "closed" | "regular" | "pre" | "post" | "overnight" | "pause";

export function currentMarketSession(now = new Date()): MarketSession {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour12: false,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });

  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const weekday = parts.weekday; // "Mon", "Tue", ..., "Sat", "Sun"

  // hour12: false gives "00"–"23"; pad handles "24" edge case Intl sometimes emits for midnight
  const hour = parseInt(parts.hour === "24" ? "0" : parts.hour, 10);
  const minute = parseInt(parts.minute, 10);
  const totalMinutes = hour * 60 + minute;

  const todayParts = {
    year: parseInt(parts.year, 10),
    month: parseInt(parts.month, 10),
    day: parseInt(parts.day, 10)
  };

  const OVERNIGHT_START = 21 * 60; // 21:00
  const OVERNIGHT_END = 4 * 60;    // 04:00
  const PAUSE_START = 20 * 60;     // 20:00

  // Overnight session, evening leg (21:00–24:00): belongs to the NEXT calendar day's trade
  // date.  Sunday 21:00 opens the week when Monday is a trading day; Friday 21:00 has no
  // session (next day is Saturday); the evening before a full-close holiday has no session
  // (its trade date is the holiday).
  if (totalMinutes >= OVERNIGHT_START) {
    return isEtCalendarTradingDay(addEtCalendarDays(todayParts, 1)) ? "overnight" : "closed";
  }
  // Overnight session, after-midnight leg (00:00–04:00): trade date is TODAY.  Thursday's
  // session runs into Friday 04:00; Friday's evening session would land on Saturday, so
  // Saturday 00:00–04:00 is closed.
  if (totalMinutes < OVERNIGHT_END) {
    return isEtCalendarTradingDay(todayParts) ? "overnight" : "closed";
  }
  // Daily pause (20:00–21:00 ET) on weekday evenings that lead into an overnight session or
  // follow a trading day.  Friday 20:00 is the end of the trading week (closed, not a pause),
  // and the weekend stays closed.
  if (totalMinutes >= PAUSE_START) {
    if (weekday === "Mon" || weekday === "Tue" || weekday === "Wed" || weekday === "Thu") return "pause";
    return "closed";
  }

  if (weekday === "Sat" || weekday === "Sun") return "closed";

  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
  const holidays = getMarketHolidays(parseInt(parts.year, 10));
  if (holidays.has(dateStr)) return "closed";

  const PRE_OPEN = 4 * 60;       // 04:00
  const OPEN = 9 * 60 + 30;      // 09:30
  const closeEt = getMarketCloseEt(todayParts);
  const CLOSE = closeEt.hour * 60 + closeEt.minute;
  const postCloseEt = getPostCloseEt(todayParts);
  const POST_CLOSE = postCloseEt.hour * 60 + postCloseEt.minute;

  if (totalMinutes >= OPEN && totalMinutes < CLOSE) return "regular";
  if (totalMinutes >= PRE_OPEN && totalMinutes < OPEN) return "pre";
  if (totalMinutes >= CLOSE && totalMinutes < POST_CLOSE) return "post";
  return "closed";
}

/**
 * The trade date (ET calendar date, YYYY-MM-DD) a session belongs to under the 23/5 rollover:
 * from the 21:00 ET SIP rollover until midnight the trade date is the NEXT calendar day;
 * from midnight through 20:00 ET it is the same calendar day.  The 20:00–21:00 pause sits
 * between the two trade dates and resolves to the day that just ended.
 */
export function currentTradeDateEt(now = new Date()): string {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour12: false,
    hour: "2-digit",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const hour = parseInt(parts.hour === "24" ? "0" : parts.hour, 10);
  let dateParts = {
    year: parseInt(parts.year, 10),
    month: parseInt(parts.month, 10),
    day: parseInt(parts.day, 10)
  };
  if (hour >= 21) dateParts = addEtCalendarDays(dateParts, 1);
  return etDateKey(dateParts);
}

/** One shared ET wall-clock formatter for the fill-loop helper below — the dashboard derives
 *  the trade date for up to 500 fill rows per snapshot, and building an Intl.DateTimeFormat
 *  per row measurably costs against that.  Fixed timeZone, so one instance is safe to reuse. */
let etFillWallClockFormatter: Intl.DateTimeFormat | undefined;

function etFillWallClock(date: Date): { parts: { year: number; month: number; day: number }; hour: number } {
  if (!etFillWallClockFormatter) {
    etFillWallClockFormatter = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit"
    });
  }
  const parts = Object.fromEntries(etFillWallClockFormatter.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    parts: {
      year: parseInt(parts.year, 10),
      month: parseInt(parts.month, 10),
      day: parseInt(parts.day, 10)
    },
    // Some runtimes render midnight as "24" under hour12:false (the same edge
    // currentMarketSession and currentTradeDateEt normalize).
    hour: parseInt(parts.hour === "24" ? "0" : parts.hour, 10)
  };
}

/**
 * The broker TRADE DATE (ET calendar date, YYYY-MM-DD) for a FILL executed inside the
 * overnight session, or undefined when the fill is not an overnight fill.  Same 23/5 rollover
 * as currentTradeDateEt (mirrored in ios/SocraticTrade/NYSEMarketSession.swift): the
 * 21:00–24:00 ET evening leg keys to the NEXT calendar day, the 00:00–04:00 ET after-midnight
 * leg to the same calendar day.  Fills outside the overnight window return undefined — their
 * trade date is just their own ET calendar day, so display surfaces show nothing rather than
 * a redundant label.  Pure convention applied to the fill timestamp: whether a session
 * actually existed at that instant is currentMarketSession's question, not this one.
 */
export function overnightFillTradeDateEt(filledAt: Date): string | undefined {
  const { parts, hour } = etFillWallClock(filledAt);
  if (hour >= 21) return etDateKey(addEtCalendarDays(parts, 1));
  if (hour < 4) return etDateKey(parts);
  return undefined;
}

// Returns true if a strategy run is allowed right now.
// OWNER RULING (Jay, 2026-12-07, superseding the same-day first-pass guard): the whole point
// of the 23/5 change is that automated execution runs overnight.  Under 23/5 there is no
// separate lesser "extended hours" market — the overnight session is a full national-exchange
// session (consolidated tape, standard clearing, exchange price bands), and pre/post are
// subparts of the same Day session.  Runs are therefore allowed in EVERY live exchange
// session (overnight, pre, regular, post) and closed only when no session exists: the
// 20:00–21:00 ET pause, weekends (Friday 20:00 ET to Sunday 21:00 ET), and full-close
// holidays (all already encoded in currentMarketSession's "pause"/"closed").
// The legacy `runDuringExtendedHours` account flag no longer gates session eligibility —
// it is accepted only so existing call sites keep compiling, and its value is ignored here.
// Anything genuinely broker-side that the old flag family touched (e.g. permitExtendedHours
// on order tags, Alpaca's extended_hours order flag) lives at the policy/order-routing
// layer, not in this run gate.  Per-broker overnight order-shape rules are likewise
// enforced at placement (broker-order-constraints.ts), never by closing the run gate.
export function isRunAllowedNow(_runDuringExtendedHours: boolean, now = new Date()): boolean {
  const session = currentMarketSession(now);
  return session === "regular" || session === "pre" || session === "post" || session === "overnight";
}

/** The next instant strictly after `nowMs` at which a strategy run is allowed under the 23/5
 *  schedule — i.e. the next live-session start after a pause/weekend/holiday closure: the
 *  21:00 ET overnight open on the closure day itself (after the 20:00–21:00 pause, on a
 *  holiday evening, or on Sunday), or the 00:00 ET after-midnight leg of the next trading
 *  day.  Candidates are generated per ET calendar day and self-validated through
 *  isRunAllowedNow, so the holiday/trade-date rules live in exactly one place
 *  (currentMarketSession).  Bounded to 12 days — comfortably past any holiday cluster.
 *  Distinct from nextSessionOpenMs below, whose 9:30/4:00 "session open" semantics are a
 *  cache-TTL contract (expiresAtRespectingMarketClose) and are unchanged. */
export function nextRunAllowedMs(nowMs: number): number {
  let parts = etDateParts(new Date(nowMs));
  parts = addEtCalendarDays(parts, -1);
  let best: number | undefined;
  for (let i = 0; i < 12; i++) {
    for (const [hour, minute] of [[0, 0], [21, 0]] as const) {
      const candidate = etWallClockToUtcMs(parts, hour, minute);
      if (candidate > nowMs && isRunAllowedNow(true, new Date(candidate))) {
        if (best === undefined || candidate < best) best = candidate;
      }
    }
    parts = addEtCalendarDays(parts, 1);
  }
  if (best !== undefined) return best;
  // Unreachable in practice — fall back to the legacy next-session-open walk.
  return nextSessionOpenMs(nowMs, true);
}

// ── Trading-day calendar helpers ────────────────────────────────────────────
// These compare by the caller's LOCAL calendar day (not America/New_York wall-clock) — same
// convention already used by deriveDayPnl's "today" boundary (app/console/lib/derive.ts). US
// market holidays are NOT fixed dates (nth-weekday rules, Good Friday's computus, weekend
// observation shifts) — but getMarketHolidays resolves each year's set to concrete Y-M-D
// strings, so once resolved they compare as plain calendar days. A local calendar day can
// differ from the ET date near midnight for timezones far from ET; that's an accepted
// coarseness for these DISPLAY helpers (baseline-staleness flag, next-open hint) — anything
// needing exact session boundaries must use the ET session classifier above instead.

function localDateKey(date: Date): string {
  // Use ET rather than the server's local timezone (which is usually UTC in prod).
  // A late Friday evening in NY is early Saturday morning in UTC, which date.getDay()
  // would incorrectly flag as a weekend.
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = formatter.formatToParts(date);
  const getPart = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return `${getPart("year")}-${getPart("month")}-${getPart("day")}`;
}

/** True when `date`'s ET calendar day is a US equity trading day: not a weekend, and not one
 *  of the fixed-calendar holidays from getMarketHolidays. */
export function isTradingDay(date: Date): boolean {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short"
  });
  const wd = formatter.format(date);
  if (wd === "Sun" || wd === "Sat") return false;
  
  // extract ET year
  const yearFormatter = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric" });
  const year = parseInt(yearFormatter.format(date), 10);
  
  return !getMarketHolidays(year).has(localDateKey(date));
}

/** Walks from `date`'s ET calendar day, one day at a time in `direction` (+1 forward, -1
 *  backward), until it lands on a trading day. Bounded to 10 iterations — comfortably more than
 *  any real holiday cluster — so a bug here can never spin into an infinite loop. */
function adjacentTradingDayStart(date: Date, direction: 1 | -1): Date {
  const parts = etDateParts(date);
  let current = parts;
  for (let i = 0; i < 10; i++) {
    current = addEtCalendarDays(current, direction);
    if (isEtCalendarTradingDay(current)) {
      return new Date(etWallClockToUtcMs(current, 0, 0));
    }
  }
  return new Date(etWallClockToUtcMs(current, 0, 0));
}

/** Local-midnight start of the most recent trading day strictly BEFORE `now`'s calendar date —
 *  i.e., the prior market session's date (yesterday's close, or last Friday's after a weekend).
 *  Used to detect a stale day-P&L baseline: if the last persisted snapshot predates this, there's
 *  a real gap, not just "yesterday". */
export function previousTradingDayStart(now: Date = new Date()): Date {
  return adjacentTradingDayStart(now, -1);
}

/** Local-midnight start of the next trading day strictly AFTER `now`'s calendar date. */
export function nextTradingDayStart(now: Date = new Date()): Date {
  return adjacentTradingDayStart(now, 1);
}

/** Cheap, best-effort "next open" hint for a paused (market-closed) run-state display. Deliberately
 *  coarse: it distinguishes "later today" (pre-market, still waiting for today's open) from "a
 *  future trading day" using the same ET session classifier as currentMarketSession, but does NOT
 *  special-case the narrow weekday 00:00–04:00 ET gap (it will say "next open" is the *following*
 *  day during those few hours, when the current calendar day would technically still qualify) —
 *  acceptable for a tooltip hint, not a scheduling primitive. */
export function nextMarketOpenHint(now: Date = new Date(), allowExtendedHours: boolean): string {
  const openClock = allowExtendedHours ? "4:00 AM ET (extended hours)" : "9:30 AM ET";
  const session = currentMarketSession(now);
  if (session === "pre") return `today, ${openClock}`;
  if (session === "overnight") {
    // After-midnight leg: today's day session is still ahead.  Evening leg: the trade date
    // is tomorrow, which the next-trading-day walk below already names correctly.
    // Normalize the "24" midnight hour some runtimes emit for hour12:false (the same
    // normalization currentMarketSession and currentTradeDateEt apply) — without it,
    // midnight ET reads as hour 24 and fails the < 4 check.
    const rawHour = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour12: false, hour: "2-digit" }).format(now);
    const etHour = parseInt(rawHour === "24" ? "0" : rawHour, 10);
    if (etHour < 4) return `today, ${openClock}`;
  }
  if (session === "pause" || session === "closed") {
    // 23/5: after a pause or a closed stretch, runs resume at the next 21:00 ET
    // overnight open — the same instant nextRunAllowedMs gives the scheduler.
    // A pause usually ends the SAME evening, but the evening before a full-close
    // holiday has no overnight session (its trade date is the holiday), so the
    // hint must come from nextRunAllowedMs, never from a hardcoded same-evening
    // promise or from the next day-session open.
    const nextRunMs = nextRunAllowedMs(now.getTime());
    const tonightOpenMs = etWallClockToUtcMs(etDateParts(now), 21, 0);
    if (session === "pause" && nextRunMs === tonightOpenMs) {
      return "today, 9:00 PM ET (overnight session)";
    }
    const label = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      weekday: "short",
      month: "short",
      day: "numeric"
    }).format(new Date(nextRunMs));
    return `${label}, 9:00 PM ET (overnight session)`;
  }
  const next = nextTradingDayStart(now);
  const label = next.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  return `${label}, ${openClock}`;
}

export function getMarketHolidays(year: number): Set<string> {
  const holidays = new Set<string>();

  // 1. New Year's Day (observed)
  const ny = getObservedHoliday(year, 0, 1);
  holidays.add(ny.toISOString().split("T")[0]);
  
  // If Jan 1 of NEXT year is Saturday, Friday Dec 31 of this year is observed
  const nextYearNy = new Date(Date.UTC(year + 1, 0, 1));
  if (nextYearNy.getUTCDay() === 6) {
    holidays.add(`${year}-12-31`);
  }

  // 2. MLK Day: 3rd Monday in Jan
  holidays.add(getNthWeekdayOfMonth(year, 0, 1, 3).toISOString().split("T")[0]);

  // 3. Presidents' Day: 3rd Monday in Feb
  holidays.add(getNthWeekdayOfMonth(year, 1, 1, 3).toISOString().split("T")[0]);

  // 4. Good Friday
  holidays.add(getGoodFriday(year).toISOString().split("T")[0]);

  // 5. Memorial Day: Last Monday in May
  holidays.add(getLastWeekdayOfMonth(year, 4, 1).toISOString().split("T")[0]);

  // 6. Juneteenth (observed)
  holidays.add(getObservedHoliday(year, 5, 19).toISOString().split("T")[0]);

  // 7. Independence Day (observed)
  holidays.add(getObservedHoliday(year, 6, 4).toISOString().split("T")[0]);

  // 8. Labor Day: 1st Monday in Sep
  holidays.add(getNthWeekdayOfMonth(year, 8, 1, 1).toISOString().split("T")[0]);

  // 9. Thanksgiving: 4th Thursday in Nov
  holidays.add(getNthWeekdayOfMonth(year, 10, 4, 4).toISOString().split("T")[0]);

  // 10. Christmas Day (observed)
  holidays.add(getObservedHoliday(year, 11, 25).toISOString().split("T")[0]);

  return holidays;
}

export interface EarlyCloseTime {
  hour: number;
  minute: number;
}

/** US equity early-close days (1:00 PM ET) for a calendar year. */
export function getEarlyCloses(year: number): Map<string, EarlyCloseTime> {
  const closes = new Map<string, EarlyCloseTime>();
  const halfDay: EarlyCloseTime = { hour: 13, minute: 0 };
  const holidays = getMarketHolidays(year);

  const thanksgiving = getNthWeekdayOfMonth(year, 10, 4, 4);
  const dayAfterThanksgiving = new Date(thanksgiving);
  dayAfterThanksgiving.setUTCDate(dayAfterThanksgiving.getUTCDate() + 1);
  const dayAfterThanksgivingKey = dayAfterThanksgiving.toISOString().split("T")[0];
  if (!holidays.has(dayAfterThanksgivingKey)) {
    closes.set(dayAfterThanksgivingKey, halfDay);
  }

  const christmasEveKey = `${year}-12-24`;
  const christmasEveDow = new Date(Date.UTC(year, 11, 24)).getUTCDay();
  if (christmasEveDow >= 1 && christmasEveDow <= 5 && !holidays.has(christmasEveKey)) {
    closes.set(christmasEveKey, halfDay);
  }

  const july3Key = `${year}-07-03`;
  const july3Dow = new Date(Date.UTC(year, 6, 3)).getUTCDay();
  if (july3Dow >= 1 && july3Dow <= 5 && !holidays.has(july3Key)) {
    closes.set(july3Key, halfDay);
  }

  return closes;
}

function getNthWeekdayOfMonth(year: number, month: number, weekday: number, n: number): Date {
  const date = new Date(Date.UTC(year, month, 1));
  let count = 0;
  while (date.getUTCMonth() === month) {
    if (date.getUTCDay() === weekday) {
      count++;
      if (count === n) {
        return date;
      }
    }
    date.setUTCDate(date.getUTCDate() + 1);
  }
  throw new Error("Nth weekday not found");
}

function getLastWeekdayOfMonth(year: number, month: number, weekday: number): Date {
  const date = new Date(Date.UTC(year, month + 1, 0));
  while (date.getUTCMonth() === month) {
    if (date.getUTCDay() === weekday) {
      return date;
    }
    date.setUTCDate(date.getUTCDate() - 1);
  }
  throw new Error("Last weekday not found");
}

function getObservedHoliday(year: number, month: number, day: number): Date {
  const date = new Date(Date.UTC(year, month, day));
  const dow = date.getUTCDay();
  if (dow === 0) {
    date.setUTCDate(day + 1);
  } else if (dow === 6) {
    date.setUTCDate(day - 1);
  }
  return date;
}

// ── Weekend/holiday-aware cache-expiry helper ───────────────────────────────────────────────
// Distinct from previousTradingDayStart/nextTradingDayStart above: those intentionally compare
// by the CALLER's local calendar day (display-only staleness hints — see their doc comments).
// Cache TTL math needs exact ET session boundaries, so everything below works in
// America/New_York wall-clock time throughout, and — to build a UTC instant back out of an ET
// wall-clock time — uses the same DST-safe single offset-correction pass already established by
// millisUntilNextAlphaVantageDailyReset (src/lib/alpha-vantage-key-pool.ts): treat the target
// wall time as if it were UTC, read back what ET wall-clock that approximate instant actually
// represents via Intl.DateTimeFormat, then correct by the observed offset. This is exact except
// in the vanishingly rare case where the target time itself falls inside a spring-forward
// "skipped hour" gap, which 9:30 AM ET never does.

interface EtDateParts {
  year: number;
  month: number; // 1-12
  day: number;
}

function etDateParts(date: Date): EtDateParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  return { year: parseInt(parts.year, 10), month: parseInt(parts.month, 10), day: parseInt(parts.day, 10) };
}

/** Adds `days` to an ET calendar date. Pure calendar-day bookkeeping (UTC arithmetic on Y/M/D
 *  labels, not a timezone conversion) — mirrors adjacentTradingDayStart's day-stepping above. */
function addEtCalendarDays(parts: EtDateParts, days: number): EtDateParts {
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** True when the given ET calendar date is a US equity trading day (weekday, not a holiday). */
function isEtCalendarTradingDay(parts: EtDateParts): boolean {
  const dow = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
  if (dow === 0 || dow === 6) return false;
  const key = `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
  return !getMarketHolidays(parts.year).has(key);
}

/** UTC epoch ms for `hour:minute:00` America/New_York wall clock on the given ET calendar date. */
function etWallClockToUtcMs(parts: EtDateParts, hour: number, minute: number): number {
  const approxUtcMs = Date.UTC(parts.year, parts.month - 1, parts.day, hour, minute, 0);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
  const p = Object.fromEntries(fmt.formatToParts(new Date(approxUtcMs)).map((x) => [x.type, x.value]));
  const approxAsUtcMs = Date.UTC(
    parseInt(p.year, 10),
    parseInt(p.month, 10) - 1,
    parseInt(p.day, 10),
    parseInt(p.hour === "24" ? "0" : p.hour, 10),
    parseInt(p.minute, 10),
    parseInt(p.second, 10)
  );
  const offsetMs = approxAsUtcMs - approxUtcMs;
  return approxUtcMs - offsetMs;
}

const MARKET_OPEN_HOUR_ET = 9;
const MARKET_OPEN_MINUTE_ET = 30;
const MARKET_CLOSE_HOUR_ET = 16;
const MARKET_CLOSE_MINUTE_ET = 0;

function etDateKey(parts: EtDateParts): string {
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

function getMarketCloseEt(parts: EtDateParts): EarlyCloseTime {
  const early = getEarlyCloses(parts.year).get(etDateKey(parts));
  return early ?? { hour: MARKET_CLOSE_HOUR_ET, minute: MARKET_CLOSE_MINUTE_ET };
}

/**
 * When the post leg ends.  The post leg runs four hours past the regular close:
 * 20:00 ET on a normal day (16:00 close), and 17:00 ET on every early-close day
 * in getEarlyCloses (13:00 close — Dec 24, the day after Thanksgiving, July 3).
 * The early-close table moves only the regular close, so the post leg derives
 * its own end from that same table instead of hardcoding one date.
 */
function getPostCloseEt(parts: EtDateParts): EarlyCloseTime {
  const earlyClose = getEarlyCloses(parts.year).get(etDateKey(parts));
  if (earlyClose) {
    return { hour: earlyClose.hour + 4, minute: earlyClose.minute };
  }
  return { hour: 20, minute: 0 };
}

function marketCloseUtcMs(parts: EtDateParts): number {
  const close = getMarketCloseEt(parts);
  return etWallClockToUtcMs(parts, close.hour, close.minute);
}

/** Latest ET trading-session date (YYYY-MM-DD) whose EOD bar should be present in cache. */
export function latestCompletedTradingSessionEtKey(nowMs: number = Date.now()): string {
  const today = etDateParts(new Date(nowMs));
  if (isEtCalendarTradingDay(today) && nowMs >= marketCloseUtcMs(today)) {
    return etDateKey(today);
  }

  let parts = today;
  for (let i = 0; i < 10; i++) {
    parts = addEtCalendarDays(parts, -1);
    if (isEtCalendarTradingDay(parts)) {
      return etDateKey(parts);
    }
  }
  return etDateKey(parts);
}

/** The next US equity session-open instant strictly after `nowMs`.  Regular hours open at
 *  9:30 ET; extended-hours accounts open at 4:00 ET.  Walks ET calendar days, bounded to 10
 *  iterations — the same bound as adjacentTradingDayStart — so a holiday-cluster bug cannot
 *  spin forever. */
export function nextSessionOpenMs(nowMs: number, runDuringExtendedHours = false): number {
  const openHour = runDuringExtendedHours ? 4 : MARKET_OPEN_HOUR_ET;
  const openMinute = runDuringExtendedHours ? 0 : MARKET_OPEN_MINUTE_ET;
  let parts = etDateParts(new Date(nowMs));
  for (let i = 0; i < 10; i++) {
    if (isEtCalendarTradingDay(parts)) {
      const openMs = etWallClockToUtcMs(parts, openHour, openMinute);
      if (openMs > nowMs) return openMs;
    }
    parts = addEtCalendarDays(parts, 1);
  }
  // Unreachable in practice (getMarketHolidays never clusters 10 consecutive non-trading days) —
  // fall back to whatever calendar day the loop ended on rather than looping forever.
  return etWallClockToUtcMs(parts, openHour, openMinute);
}

/** The next US equity market-open instant strictly after `nowMs` (regular 9:30 ET). */
function nextMarketOpenStrictlyAfterMs(nowMs: number): number {
  return nextSessionOpenMs(nowMs, false);
}

/** True when `nowMs` is already inside, or about to enter, a weekend/holiday closed stretch —
 *  i.e. today's ET calendar day, or tomorrow's, is NOT a trading day. This is what gates the TTL
 *  extension in expiresAtRespectingMarketClose to genuine multi-day closures: a routine overnight
 *  gap (e.g. Tuesday evening -> Wednesday morning) does NOT qualify, since both today and tomorrow
 *  are trading days. */
function isWeekendOrHolidayClosureAhead(nowMs: number): boolean {
  const today = etDateParts(new Date(nowMs));
  if (!isEtCalendarTradingDay(today)) return true;
  if (nowMs < marketCloseUtcMs(today)) return false;
  return !isEtCalendarTradingDay(addEtCalendarDays(today, 1));
}

/**
 * Extends a naive `now + baseTtlMs` cache expiry across a weekend/holiday closed stretch, so data
 * written before a weekend (or holiday) isn't needlessly re-fetched the moment its TTL lapses —
 * the market hasn't traded since and won't until the next open, so a refetch just burns provider
 * quota for identical data (LANE A: "stop weekend quota burn; keep Friday data served until
 * Monday"). Ordinary overnight gaps (e.g. Tuesday evening -> Wednesday morning) are NOT extended —
 * only a genuine multi-day closure qualifies. If baseTtlMs is already long enough that a real
 * session would open before the naive expiry — either because it's a routine same-week gap, or
 * because the TTL itself spans past the weekend into Monday — the naive expiry wins: extension
 * only ever pushes expiry LATER than naive, never earlier.
 */
export function expiresAtRespectingMarketClose(now: Date, baseTtlMs: number): number {
  const nowMs = now.getTime();
  const naiveExpiryMs = nowMs + baseTtlMs;
  if (!isWeekendOrHolidayClosureAhead(nowMs)) return naiveExpiryMs;
  const nextOpenMs = nextMarketOpenStrictlyAfterMs(nowMs);
  return naiveExpiryMs < nextOpenMs ? nextOpenMs : naiveExpiryMs;
}

function getGoodFriday(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31) - 1;
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  const easter = new Date(Date.UTC(year, month, day));
  easter.setUTCDate(easter.getUTCDate() - 2);
  return easter;
}

export interface BrokerMarketHoursInfo {
  preMarket: string | null;
  regularHours: string;
  afterHours: string | null;
  /** Overnight session (23/5 era), or null when the broker offers none.  Broker overnight
   *  windows are broker/ATS constructs and do NOT all match the exchange 21:00–04:00 ET
   *  session — each value below is that broker's own published window. */
  overnight: string | null;
  scanHoursHint: string;
  orderHoursHint: string;
  syntheticStopHoursHint: string;
}

/**
 * Returns human-readable market hours and extended-hours hints for a given broker.
 */
export function getBrokerMarketHours(broker?: string): BrokerMarketHoursInfo {
  switch (broker) {
    case "robinhood":
      return {
        preMarket: "7:00 AM – 9:30 AM ET",
        regularHours: "9:30 AM – 4:00 PM ET",
        afterHours: "4:00 PM – 8:00 PM ET",
        overnight: "8:00 PM – 4:00 AM ET (24 Hour Market: select stocks/ETFs only, whole-share limit orders only, ATS execution)",
        scanHoursHint: "pre-market 4:00 AM – 9:30 AM ET and after-hours 4:00 PM – 8:00 PM ET",
        orderHoursHint: "Robinhood pre-market 7:00 AM – 9:30 AM ET, after-hours 4:00 PM – 8:00 PM ET (24 Hour Market overnight 8:00 PM – 4:00 AM ET for supported symbols, whole-share limit orders only)",
        syntheticStopHoursHint: "pre-market 7:00 AM – 9:30 AM ET and after-hours 4:00 PM – 8:00 PM ET"
      };
    case "tradier":
      return {
        preMarket: "7:00 AM – 9:30 AM ET",
        regularHours: "9:30 AM – 4:00 PM ET",
        afterHours: "4:00 PM – 8:00 PM ET",
        overnight: null,
        scanHoursHint: "pre-market 4:00 AM – 9:30 AM ET and after-hours 4:00 PM – 8:00 PM ET",
        orderHoursHint: "Tradier pre-market 7:00 AM – 9:30 AM ET, after-hours 4:00 PM – 8:00 PM ET (no overnight session — Tradier does not route to the 23/5 overnight session)",
        syntheticStopHoursHint: "pre-market 7:00 AM – 9:30 AM ET and after-hours 4:00 PM – 8:00 PM ET"
      };
    case "public":
      return {
        preMarket: "8:00 AM – 9:30 AM ET",
        regularHours: "9:30 AM – 4:00 PM ET",
        afterHours: "4:00 PM – 8:00 PM ET",
        overnight: null,
        scanHoursHint: "pre-market 4:00 AM – 9:30 AM ET and after-hours 4:00 PM – 8:00 PM ET",
        orderHoursHint: "Public pre-market 8:00 AM – 9:30 AM ET, after-hours 4:00 PM – 8:00 PM ET",
        syntheticStopHoursHint: "pre-market 8:00 AM – 9:30 AM ET and after-hours 4:00 PM – 8:00 PM ET"
      };
    case "etoro":
      return {
        preMarket: null,
        regularHours: "9:30 AM – 4:00 PM ET",
        afterHours: null,
        overnight: null,
        scanHoursHint: "pre-market 4:00 AM – 9:30 AM ET and after-hours 4:00 PM – 8:00 PM ET",
        orderHoursHint: "Regular market hours only (9:30 AM – 4:00 PM ET; eToro does not support extended-hours trading)",
        syntheticStopHoursHint: "regular market hours only (9:30 AM – 4:00 PM ET)"
      };
    case "alpaca":
    case "alpaca-mcp":
      return {
        preMarket: "4:00 AM – 9:30 AM ET",
        regularHours: "9:30 AM – 4:00 PM ET",
        afterHours: "4:00 PM – 8:00 PM ET",
        overnight: "8:00 PM – 4:00 AM ET (Alpaca 24/5 overnight via ATS + the 9:00 PM – 4:00 AM ET exchange session; limit orders only, day/gtc, overnight-tradable NMS symbols; account must be enabled for overnight trading)",
        scanHoursHint: "pre-market 4:00 AM – 9:30 AM ET and after-hours 4:00 PM – 8:00 PM ET",
        orderHoursHint: "pre-market 4:00 AM – 9:30 AM ET, after-hours 4:00 PM – 8:00 PM ET, overnight 8:00 PM – 4:00 AM ET for overnight-enabled accounts (limit orders only)",
        syntheticStopHoursHint: "pre-market 4:00 AM – 9:30 AM ET and after-hours 4:00 PM – 8:00 PM ET"
      };
    case "webull":
    case "test":
    default:
      return {
        preMarket: "4:00 AM – 9:30 AM ET",
        regularHours: "9:30 AM – 4:00 PM ET",
        afterHours: "4:00 PM – 8:00 PM ET",
        overnight: null,
        scanHoursHint: "pre-market 4:00 AM – 9:30 AM ET and after-hours 4:00 PM – 8:00 PM ET",
        orderHoursHint: "pre-market 4:00 AM – 9:30 AM ET, after-hours 4:00 PM – 8:00 PM ET",
        syntheticStopHoursHint: "pre-market 4:00 AM – 9:30 AM ET and after-hours 4:00 PM – 8:00 PM ET"
      };
  }
}
