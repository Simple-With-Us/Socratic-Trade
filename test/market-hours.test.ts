import { describe, expect, it } from "vitest";
import {
  currentMarketSession,
  currentTradeDateEt,
  expiresAtRespectingMarketClose,
  getBrokerMarketHours,
  isRunAllowedNow,
  isTradingDay,
  nextMarketOpenHint,
  nextRunAllowedMs,
  nextSessionOpenMs,
  nextTradingDayStart,
  previousTradingDayStart
} from "../src/lib/market-hours";
import { isExchangeSessionLive, isMarketOpen } from "../src/lib/market-calendar";

// Helper: build a UTC Date that lands at a specific ET wall-clock time.
// EDT (summer, UTC-4): utcHour = etHour + 4
// EST (winter, UTC-5): utcHour = etHour + 5
// These tests use dates in June (EDT, UTC-4) unless noted.

function etDate(isoDate: string, etHour: number, etMinute = 0): Date {
  // June is always EDT (UTC-4)
  const utcHour = etHour + 4;
  const paddedDate = isoDate; // "YYYY-MM-DD"
  // Build ISO UTC string; if utcHour >= 24 we'd need to bump the day, but test cases avoid that
  return new Date(`${paddedDate}T${String(utcHour).padStart(2, "0")}:${String(etMinute).padStart(2, "0")}:00Z`);
}

describe("currentMarketSession", () => {
  it("Wednesday 10:00 ET → regular", () => {
    // 2026-06-10 is a Wednesday
    const d = etDate("2026-06-10", 10, 0);
    expect(currentMarketSession(d)).toBe("regular");
  });

  it("Wednesday 08:00 ET → pre", () => {
    const d = etDate("2026-06-10", 8, 0);
    expect(currentMarketSession(d)).toBe("pre");
  });

  it("Wednesday 18:00 ET → post", () => {
    const d = etDate("2026-06-10", 18, 0);
    expect(currentMarketSession(d)).toBe("post");
  });

  it("Wednesday 09:30 ET (exactly open) → regular", () => {
    const d = etDate("2026-06-10", 9, 30);
    expect(currentMarketSession(d)).toBe("regular");
  });

  it("Wednesday 16:00 ET (exactly close) → post", () => {
    const d = etDate("2026-06-10", 16, 0);
    expect(currentMarketSession(d)).toBe("post");
  });

  it("Wednesday 20:00 ET (post-market close) → pause (23/5 daily pause 20:00–21:00)", () => {
    const d = etDate("2026-06-10", 20, 0);
    expect(currentMarketSession(d)).toBe("pause");
  });

  it("Wednesday 03:00 ET (before pre-market) → overnight (23/5 overnight session)", () => {
    const d = etDate("2026-06-10", 3, 0);
    expect(currentMarketSession(d)).toBe("overnight");
  });

  it("Saturday → closed", () => {
    // 2026-06-13 is a Saturday
    const d = etDate("2026-06-13", 10, 0);
    expect(currentMarketSession(d)).toBe("closed");
  });

  it("Sunday → closed", () => {
    // 2026-06-14 is a Sunday
    const d = etDate("2026-06-14", 10, 0);
    expect(currentMarketSession(d)).toBe("closed");
  });

  it("Thanksgiving 2026 (Thursday) → closed", () => {
    // Nov is EST (UTC-5): 10:00 ET = 15:00 UTC
    const d = new Date("2026-11-26T15:00:00Z");
    expect(currentMarketSession(d)).toBe("closed");
  });

  it("Christmas 2026 (Friday) → closed", () => {
    // Dec is EST (UTC-5): 10:00 ET = 15:00 UTC
    const d = new Date("2026-12-25T15:00:00Z");
    expect(currentMarketSession(d)).toBe("closed");
  });
});

describe("isRunAllowedNow", () => {
  it("regular session → true regardless of extended-hours flag", () => {
    const d = etDate("2026-06-10", 10, 0);
    expect(isRunAllowedNow(false, d)).toBe(true);
    expect(isRunAllowedNow(true, d)).toBe(true);
  });

  it("pre-market → true regardless of the legacy extended-hours flag (23/5 Day session)", () => {
    const d = etDate("2026-06-10", 8, 0);
    expect(isRunAllowedNow(false, d)).toBe(true);
    expect(isRunAllowedNow(true, d)).toBe(true);
  });

  it("post-market → true regardless of the legacy extended-hours flag (23/5 Day session)", () => {
    const d = etDate("2026-06-10", 18, 0);
    expect(isRunAllowedNow(false, d)).toBe(true);
    expect(isRunAllowedNow(true, d)).toBe(true);
  });

  it("closed (Saturday) → false regardless of extended-hours", () => {
    const d = etDate("2026-06-13", 12, 0);
    expect(isRunAllowedNow(false, d)).toBe(false);
    expect(isRunAllowedNow(true, d)).toBe(false);
  });
});

// Trading-day calendar helpers (item 23 stale-baseline detection + item 29 run-state display).
// These compare by LOCAL calendar day (not ET wall-clock — see the doc comment in
// src/lib/market-hours.ts), so tests anchor at UTC noon: that instant falls on the same calendar
// date in every timezone a real CI runner or dev machine actually uses.
describe("isTradingDay", () => {
  it("a plain weekday is a trading day", () => {
    expect(isTradingDay(new Date("2026-06-10T12:00:00Z"))).toBe(true); // Wednesday
  });

  it("weekends are not trading days", () => {
    expect(isTradingDay(new Date("2026-06-13T12:00:00Z"))).toBe(false); // Saturday
    expect(isTradingDay(new Date("2026-06-14T12:00:00Z"))).toBe(false); // Sunday
  });

  it("a market holiday landing on a weekday is not a trading day", () => {
    expect(isTradingDay(new Date("2026-12-25T12:00:00Z"))).toBe(false); // Christmas, a Friday in 2026
  });
});

describe("previousTradingDayStart (item 23: detect a stale day-P&L baseline)", () => {
  it("steps back exactly one day across a normal weekday gap", () => {
    const prev = previousTradingDayStart(new Date("2026-06-11T12:00:00Z")); // Thursday
    expect([prev.getFullYear(), prev.getMonth(), prev.getDate()]).toEqual([2026, 5, 10]); // Wed Jun 10
  });

  it("skips back over a weekend to the prior Friday", () => {
    const prev = previousTradingDayStart(new Date("2026-06-15T12:00:00Z")); // Monday
    expect([prev.getMonth(), prev.getDate()]).toEqual([5, 12]); // Fri Jun 12
  });

  it("skips a weekday holiday plus the surrounding weekend", () => {
    const prev = previousTradingDayStart(new Date("2026-12-28T12:00:00Z")); // Monday after Christmas
    expect([prev.getMonth(), prev.getDate()]).toEqual([11, 24]); // Thu Dec 24 (skips Fri Dec 25 holiday + weekend)
  });
});

describe("nextTradingDayStart", () => {
  it("steps forward exactly one day across a normal weekday gap", () => {
    const next = nextTradingDayStart(new Date("2026-06-10T12:00:00Z")); // Wednesday
    expect([next.getMonth(), next.getDate()]).toEqual([5, 11]); // Thu Jun 11
  });

  it("skips forward over a weekend to the following Monday", () => {
    const next = nextTradingDayStart(new Date("2026-06-12T12:00:00Z")); // Friday
    expect([next.getMonth(), next.getDate()]).toEqual([5, 15]); // Mon Jun 15
  });
});

describe("nextMarketOpenHint (item 29: cheap next-open hint for the paused/market-closed display)", () => {
  it("says 'today' when the pre-market window is already underway", () => {
    expect(nextMarketOpenHint(etDate("2026-06-10", 8, 0), false)).toBe("today, 9:30 AM ET");
  });

  it("reflects the extended-hours open clock when the policy allows it", () => {
    expect(nextMarketOpenHint(etDate("2026-06-10", 8, 0), true)).toBe("today, 4:00 AM ET (extended hours)");
  });

  it("names the next trading day once today's session has already ended", () => {
    // 16:30 ET Wed is post-market; the next open (non-extended) is Thursday's regular session.
    expect(nextMarketOpenHint(etDate("2026-06-10", 16, 30), false)).toBe("Thu, Jun 11, 9:30 AM ET");
  });

  it("skips the weekend for a Friday-evening check", () => {
    expect(nextMarketOpenHint(etDate("2026-06-12", 16, 30), false)).toBe("Mon, Jun 15, 9:30 AM ET");
  });
});

describe("nextSessionOpenMs", () => {
  it("returns Thursday 9:30 ET after Wednesday post-market for regular hours", () => {
    expect(nextSessionOpenMs(etDate("2026-06-10", 18, 0).getTime(), false)).toBe(
      etDate("2026-06-11", 9, 30).getTime()
    );
  });

  it("returns Thursday 4:00 ET after Wednesday post-market when extended hours are on", () => {
    expect(nextSessionOpenMs(etDate("2026-06-10", 18, 0).getTime(), true)).toBe(
      etDate("2026-06-11", 4, 0).getTime()
    );
  });
});

// LANE A: weekend-stable cache TTLs. Only a genuine multi-day (weekend/holiday) closure gets
// extended — a routine overnight gap does not, since that's not the quota-burn problem this
// exists to fix ("stop weekend quota burn; keep Friday data served until Monday").
describe("expiresAtRespectingMarketClose", () => {
  const SIX_HOURS_MS = 6 * 60 * 60_000;
  const FIVE_MINUTES_MS = 5 * 60_000;

  it("Friday 10:00 ET write with a 5-minute TTL keeps the naive expiry (session still open)", () => {
    const now = etDate("2026-08-21", 10, 0); // Fri 10am ET
    const expiry = expiresAtRespectingMarketClose(now, FIVE_MINUTES_MS);
    expect(expiry).toBe(now.getTime() + FIVE_MINUTES_MS);
  });

  it("Friday after close with a 5-minute TTL extends to Monday's open", () => {
    const now = etDate("2026-08-21", 17, 0); // Fri 5pm ET
    const expiry = expiresAtRespectingMarketClose(now, FIVE_MINUTES_MS);
    expect(expiry).toBe(etDate("2026-08-24", 9, 30).getTime()); // Mon 9:30 AM ET
  });

  it("Friday evening write with a 6h TTL extends all the way to Monday's open", () => {
    const now = etDate("2026-06-12", 17, 0); // Fri 5pm ET — after today's session
    const expiry = expiresAtRespectingMarketClose(now, SIX_HOURS_MS);
    expect(expiry).toBe(etDate("2026-06-15", 9, 30).getTime()); // Mon 9:30 AM ET
  });

  it("a Tuesday write with the same 6h TTL is left naive (routine overnight gap, not a weekend)", () => {
    const now = etDate("2026-06-09", 14, 0); // Tue 2pm ET
    const expiry = expiresAtRespectingMarketClose(now, SIX_HOURS_MS);
    expect(expiry).toBe(now.getTime() + SIX_HOURS_MS); // naive: Tue 8pm ET, unchanged
  });

  it("a write DURING Saturday also extends to Monday's open", () => {
    const now = etDate("2026-06-13", 12, 0); // Sat noon ET
    const expiry = expiresAtRespectingMarketClose(now, SIX_HOURS_MS);
    expect(expiry).toBe(etDate("2026-06-15", 9, 30).getTime()); // Mon 9:30 AM ET
  });

  it("a write on a holiday Monday extends to Tuesday's open, not Monday's", () => {
    // MLK Day 2026 (3rd Monday in Jan) — January is EST (UTC-5), unlike the June/EDT cases above,
    // so this also exercises the DST-safe wall-clock conversion across the other offset.
    const now = new Date("2026-01-19T15:00:00Z"); // Mon 10:00 AM EST (a full-close holiday)
    const expiry = expiresAtRespectingMarketClose(now, SIX_HOURS_MS);
    expect(expiry).toBe(new Date("2026-01-20T14:30:00Z").getTime()); // Tue 9:30 AM EST
  });

  it("returns the naive expiry when the TTL itself is long enough to span past the reopen", () => {
    const now = etDate("2026-06-12", 17, 0); // Fri 5pm ET (after close)
    const seventyTwoHoursMs = 72 * 60 * 60_000;
    const expiry = expiresAtRespectingMarketClose(now, seventyTwoHoursMs);
    // Naive expiry (Mon 5pm ET) is already past Monday's 9:30 AM open — a session has
    // intervened, so no extension is needed.
    expect(expiry).toBe(now.getTime() + seventyTwoHoursMs);
  });
});

// 23/5 schedule (live Sunday, December 6, 2026).  December is EST (UTC-5), so the cases
// below use explicit UTC instants: ET wall clock = UTC − 5.
describe("currentMarketSession — 23/5 boundaries", () => {
  it("Sunday 21:00 ET opens the trading week → overnight", () => {
    expect(currentMarketSession(new Date("2026-12-07T02:00:00Z"))).toBe("overnight"); // Sun Dec 6, 21:00 ET
  });

  it("Sunday 20:30 ET is still the weekend → closed (the pause is Mon–Thu only)", () => {
    expect(currentMarketSession(new Date("2026-12-07T01:30:00Z"))).toBe("closed"); // Sun Dec 6, 20:30 ET
  });

  it("Monday 20:30 ET → pause", () => {
    expect(currentMarketSession(new Date("2026-12-08T01:30:00Z"))).toBe("pause"); // Mon Dec 7, 20:30 ET
  });

  it("Monday 21:00 ET → overnight (evening leg, trade date Tuesday)", () => {
    expect(currentMarketSession(new Date("2026-12-08T02:00:00Z"))).toBe("overnight"); // Mon Dec 7, 21:00 ET
  });

  it("Tuesday 02:00 ET → overnight (after-midnight leg, trade date Tuesday)", () => {
    expect(currentMarketSession(new Date("2026-12-08T07:00:00Z"))).toBe("overnight");
  });

  it("Tuesday 04:00 ET → pre (overnight hands off to the day session)", () => {
    expect(currentMarketSession(new Date("2026-12-08T09:00:00Z"))).toBe("pre");
  });

  it("Friday 20:00 ET ends the trading week → closed, not pause", () => {
    expect(currentMarketSession(new Date("2026-12-12T01:00:00Z"))).toBe("closed"); // Fri Dec 11, 20:00 ET
  });

  it("Friday 21:30 ET → closed (no session into Saturday)", () => {
    expect(currentMarketSession(new Date("2026-12-12T02:30:00Z"))).toBe("closed");
  });

  it("Saturday 02:00 ET → closed (Friday evening has no overnight session)", () => {
    expect(currentMarketSession(new Date("2026-12-12T07:00:00Z"))).toBe("closed");
  });

  it("the evening BEFORE a full-close holiday has no overnight session (trade date is the holiday)", () => {
    expect(currentMarketSession(new Date("2026-11-26T02:00:00Z"))).toBe("closed"); // Wed Nov 25, 21:00 ET → Thanksgiving
    expect(currentMarketSession(new Date("2026-12-25T03:00:00Z"))).toBe("closed"); // Thu Dec 24, 22:00 ET → Christmas
  });

  it("Dec 24 post leg ends at the NYSE Arca early close, 17:00 ET (Jet's 21:59/22:00 UTC pair)", () => {
    expect(currentMarketSession(new Date("2026-12-24T21:59:00Z"))).toBe("post"); // Thu Dec 24, 16:59 ET
    expect(currentMarketSession(new Date("2026-12-24T22:00:00Z"))).toBe("closed"); // Thu Dec 24, 17:00 ET
  });

  it("the day after Thanksgiving post leg also ends at 17:00 ET (every early close, not just Dec 24)", () => {
    expect(currentMarketSession(new Date("2026-11-27T21:59:00Z"))).toBe("post"); // Fri Nov 27, 16:59 ET
    expect(currentMarketSession(new Date("2026-11-27T22:00:00Z"))).toBe("closed"); // Fri Nov 27, 17:00 ET
  });

  it("the July 3 post leg also ends at 17:00 ET (every early close, not just Dec 24)", () => {
    // July 3, 2028 is a Monday early close (July 4, 2028 is a Tuesday, so there is no
    // observed-holiday shift onto July 3); July is EDT (UTC-4).
    expect(currentMarketSession(new Date("2028-07-03T20:59:00Z"))).toBe("post"); // Mon Jul 3, 16:59 ET
    expect(currentMarketSession(new Date("2028-07-03T21:00:00Z"))).toBe("closed"); // Mon Jul 3, 17:00 ET
  });

  it("the overnight session DOES start on a Mon–Thu holiday evening (trade date is the next trading day)", () => {
    expect(currentMarketSession(new Date("2026-11-27T02:00:00Z"))).toBe("overnight"); // Thu Nov 26 (Thanksgiving), 21:00 ET → Fri Nov 27
  });

  it("core hours are unchanged: Tuesday 10:00 ET → regular, and isMarketOpen stays RTH-only overnight", () => {
    expect(currentMarketSession(new Date("2026-12-08T15:00:00Z"))).toBe("regular");
    expect(isMarketOpen(new Date("2026-12-08T07:00:00Z"))).toBe(false); // Tue 02:00 ET
    expect(isMarketOpen(new Date("2026-12-08T15:00:00Z"))).toBe(true);
  });

  it("isExchangeSessionLive tracks any 23/5 session, not the pause", () => {
    expect(isExchangeSessionLive(new Date("2026-12-08T07:00:00Z"))).toBe(true); // overnight
    expect(isExchangeSessionLive(new Date("2026-12-08T01:30:00Z"))).toBe(false); // pause
    expect(isExchangeSessionLive(new Date("2026-12-12T07:00:00Z"))).toBe(false); // Saturday
  });
});

describe("currentTradeDateEt — 21:00 ET SIP rollover", () => {
  it("21:30 ET belongs to the next calendar day's trade date", () => {
    expect(currentTradeDateEt(new Date("2026-12-08T02:30:00Z"))).toBe("2026-12-08"); // Mon Dec 7, 21:30 ET
  });

  it("02:00 ET and midday belong to the same calendar day", () => {
    expect(currentTradeDateEt(new Date("2026-12-08T07:00:00Z"))).toBe("2026-12-08"); // Tue 02:00 ET
    expect(currentTradeDateEt(new Date("2026-12-08T17:00:00Z"))).toBe("2026-12-08"); // Tue 12:00 ET
  });

  it("the 20:00–21:00 pause still belongs to the day that just ended", () => {
    expect(currentTradeDateEt(new Date("2026-12-08T01:30:00Z"))).toBe("2026-12-07"); // Mon 20:30 ET
  });
});

describe("isRunAllowedNow — automated runs DO run overnight (owner ruling, 2026-12-07)", () => {
  it("overnight evening leg → true regardless of the legacy extended-hours flag", () => {
    const d = new Date("2026-12-08T04:00:00Z"); // Mon Dec 7, 23:00 ET
    expect(isRunAllowedNow(true, d)).toBe(true);
    expect(isRunAllowedNow(false, d)).toBe(true);
  });

  it("overnight after-midnight leg → true", () => {
    const d = new Date("2026-12-08T07:00:00Z"); // Tue Dec 8, 02:00 ET
    expect(isRunAllowedNow(false, d)).toBe(true);
  });

  it("pause → false regardless of extended-hours (no session exists 20:00–21:00 ET)", () => {
    const d = new Date("2026-12-08T01:30:00Z"); // Mon 20:30 ET
    expect(isRunAllowedNow(true, d)).toBe(false);
    expect(isRunAllowedNow(false, d)).toBe(false);
  });
});

describe("nextRunAllowedMs — next live-session start after a closure", () => {
  it("during the daily pause, runs resume at 21:00 ET the same evening", () => {
    const pause = new Date("2026-12-08T01:30:00Z"); // Mon Dec 7, 20:30 ET
    expect(nextRunAllowedMs(pause.getTime())).toBe(new Date("2026-12-08T02:00:00Z").getTime()); // 21:00 ET
  });

  it("on Saturday, runs resume Sunday 21:00 ET (the overnight week open)", () => {
    const saturday = new Date("2026-12-05T17:00:00Z"); // Sat Dec 5, 12:00 ET
    expect(nextRunAllowedMs(saturday.getTime())).toBe(new Date("2026-12-07T02:00:00Z").getTime()); // Sun 21:00 ET
  });

  it("on a holiday evening, runs resume that evening at 21:00 ET (trade date is the next trading day)", () => {
    const thanksgiving = new Date("2026-11-26T20:00:00Z"); // Thu Nov 26, 15:00 ET
    expect(nextRunAllowedMs(thanksgiving.getTime())).toBe(new Date("2026-11-27T02:00:00Z").getTime()); // Thu 21:00 ET
  });

  it("the pause hint names the same-evening overnight open", () => {
    expect(nextMarketOpenHint(new Date("2026-12-08T01:30:00Z"), false)).toBe("today, 9:00 PM ET (overnight session)");
  });

  it("the pause hint does NOT promise a same-evening open on the evening before a full-close holiday", () => {
    // Wed Nov 25, 2026, 20:30 ET is the daily pause, but no overnight session opens that
    // evening (its trade date would be Thanksgiving); runs resume Thu 21:00 ET instead.
    expect(nextMarketOpenHint(new Date("2026-11-26T01:30:00Z"), false)).toBe("Thu, Nov 26, 9:00 PM ET (overnight session)");
  });

  it("the closed hint names the overnight open nextRunAllowedMs returns, not the next day-session open", () => {
    // Sat Dec 5, 2026, 12:00 ET: the week opens Sun 21:00 ET, not Mon 9:30 AM ET.
    expect(nextMarketOpenHint(new Date("2026-12-05T17:00:00Z"), false)).toBe("Sun, Dec 6, 9:00 PM ET (overnight session)");
    // Sun Dec 6, 2026, 20:30 ET: the week opens in 30 minutes, not on Monday.
    expect(nextMarketOpenHint(new Date("2026-12-07T01:30:00Z"), false)).toBe("Sun, Dec 6, 9:00 PM ET (overnight session)");
  });
});

describe("getBrokerMarketHours — overnight support by broker", () => {
  it("Alpaca offers an overnight session (limit-only, enablement required)", () => {
    const info = getBrokerMarketHours("alpaca");
    expect(info.overnight).toContain("8:00 PM – 4:00 AM ET");
    expect(info.overnight).toContain("limit orders only");
  });

  it("Robinhood offers the 24 Hour Market for supported symbols only", () => {
    expect(getBrokerMarketHours("robinhood").overnight).toContain("24 Hour Market");
  });

  it("Tradier has no overnight session", () => {
    const info = getBrokerMarketHours("tradier");
    expect(info.overnight).toBeNull();
    expect(info.orderHoursHint).toContain("no overnight session");
  });
});

describe("getEarlyCloses / half-day session boundaries", () => {
  it("day after Thanksgiving 2026 is an early close at 1:00 PM ET", () => {
    // 2026-11-27 is the Friday after Thanksgiving
    const d = new Date("2026-11-27T18:30:00Z"); // 13:30 ET (EST)
    expect(currentMarketSession(d)).not.toBe("regular");
  });
});
