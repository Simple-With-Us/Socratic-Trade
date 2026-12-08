import Foundation

/// Client-side US equity session classifier (mirrors `src/lib/market-hours.ts` `currentMarketSession`).
/// Used when the mobile snapshot is stale so the UI does not trust a cached `marketSession`.
enum NYSEMarketSession {
    typealias SessionKey = String

    static func sessionKey(now: Date = Date()) -> SessionKey? {
        let parts = etParts(now)
        let totalMinutes = parts.hour * 60 + parts.minute

        // 23/5 schedule (live since Sunday, December 6, 2026; mirrors the server classifier):
        // overnight 21:00–04:00 ET keyed to the TRADE DATE — the next calendar day for the
        // evening leg, today for the after-midnight leg — and the 20:00–21:00 ET daily pause
        // on Monday–Thursday evenings.
        if totalMinutes >= 21 * 60 {
            return isTradingDay(parts: nextDayParts(parts)) ? "overnight" : "closed"
        }
        if totalMinutes < 4 * 60 {
            return isTradingDay(parts: parts) ? "overnight" : "closed"
        }
        if totalMinutes >= 20 * 60 {
            switch parts.weekday {
            case .monday, .tuesday, .wednesday, .thursday: return "pause"
            default: return "closed"
            }
        }

        if parts.weekday == .saturday || parts.weekday == .sunday { return "closed" }

        let dateKey = etDateKey(parts)
        let holidays = marketHolidays(year: parts.year)
        if holidays.contains(dateKey) { return "closed" }

        let preOpen = 4 * 60
        let open = 9 * 60 + 30
        let close = marketCloseMinutes(parts, holidays: holidays)
        let postClose = postCloseMinutes(parts, holidays: holidays)

        if totalMinutes >= open && totalMinutes < close { return "regular" }
        if totalMinutes >= preOpen && totalMinutes < open { return "pre" }
        if totalMinutes >= close && totalMinutes < postClose { return "post" }
        return "closed"
    }

    /// True when the ET calendar date in `parts` is a trading day (weekday, not a holiday).
    private static func isTradingDay(parts: EtParts) -> Bool {
        // Weekday of a bare Y/M/D: compute via the UTC gregorian calendar, matching the
        // holiday helpers below.
        guard let date = utcGregorianCalendar.date(from: DateComponents(year: parts.year, month: parts.month, day: parts.day)) else { return false }
        let dow = utcGregorianCalendar.component(.weekday, from: date)
        if dow == 1 || dow == 7 { return false }
        return !marketHolidays(year: parts.year).contains(etDateKey(parts))
    }

    private static func nextDayParts(_ parts: EtParts) -> EtParts {
        guard let date = utcGregorianCalendar.date(from: DateComponents(year: parts.year, month: parts.month, day: parts.day)),
              let next = utcGregorianCalendar.date(byAdding: .day, value: 1, to: date) else { return parts }
        return EtParts(
            year: utcGregorianCalendar.component(.year, from: next),
            month: utcGregorianCalendar.component(.month, from: next),
            day: utcGregorianCalendar.component(.day, from: next),
            hour: parts.hour,
            minute: parts.minute,
            weekday: parts.weekday
        )
    }

    // MARK: - ET wall clock

    private struct EtParts {
        let year: Int
        let month: Int
        let day: Int
        let hour: Int
        let minute: Int
        let weekday: Weekday
    }

    private enum Weekday: Int {
        case sunday = 1
        case monday
        case tuesday
        case wednesday
        case thursday
        case friday
        case saturday
    }

    private static let etWallClockFormatter: DateFormatter = {
        let fmt = DateFormatter()
        fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.timeZone = TimeZone(identifier: "America/New_York")
        fmt.dateFormat = "yyyy-MM-dd HH:mm EEE"
        return fmt
    }()

    private static let utcGregorianCalendar: Calendar = {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0)!
        return cal
    }()

    private static let holidayCacheLock = NSLock()
    private static var holidayCache: [Int: Set<String>] = [:]

    private static func etParts(_ date: Date) -> EtParts {
        let formatted = etWallClockFormatter.string(from: date)
        let bits = formatted.split(separator: " ")
        let ymd = bits[0].split(separator: "-")
        let hm = bits[1].split(separator: ":")
        let weekdayToken = String(bits[2])
        let weekday: Weekday
        switch weekdayToken {
        case "Sun": weekday = .sunday
        case "Mon": weekday = .monday
        case "Tue": weekday = .tuesday
        case "Wed": weekday = .wednesday
        case "Thu": weekday = .thursday
        case "Fri": weekday = .friday
        default: weekday = .saturday
        }
        return EtParts(
            year: Int(ymd[0]) ?? 0,
            month: Int(ymd[1]) ?? 0,
            day: Int(ymd[2]) ?? 0,
            hour: Int(hm[0]) ?? 0,
            minute: Int(hm[1]) ?? 0,
            weekday: weekday
        )
    }

    private static func etDateKey(_ parts: EtParts) -> String {
        String(format: "%04d-%02d-%02d", parts.year, parts.month, parts.day)
    }

    private static func marketCloseMinutes(_ parts: EtParts, holidays: Set<String>) -> Int {
        if let early = earlyCloses(year: parts.year, holidays: holidays)[etDateKey(parts)] {
            return early.hour * 60 + early.minute
        }
        return 16 * 60
    }

    /// When the post leg ends.  The post leg runs four hours past the regular close:
    /// 20:00 ET on a normal day (16:00 close), and 17:00 ET on every early-close day
    /// in the early-close table (13:00 close — Dec 24, the day after Thanksgiving,
    /// July 3).  The table moves only the regular close, so the post leg derives its
    /// own end from that same table instead of hardcoding one date.
    private static func postCloseMinutes(_ parts: EtParts, holidays: Set<String>) -> Int {
        if let early = earlyCloses(year: parts.year, holidays: holidays)[etDateKey(parts)] {
            return (early.hour + 4) * 60 + early.minute
        }
        return 20 * 60
    }

    // MARK: - Calendar (NYSE holidays + early closes)

    private struct Clock {
        let hour: Int
        let minute: Int
    }

    private static func marketHolidays(year: Int) -> Set<String> {
        holidayCacheLock.lock()
        if let cached = holidayCache[year] {
            holidayCacheLock.unlock()
            return cached
        }
        holidayCacheLock.unlock()

        var holidays = Set<String>()
        // A holiday whose calendar math fails is skipped, never trapped on.
        func insert(_ date: Date?) {
            if let date { holidays.insert(etDateKey(utcYMD: date)) }
        }
        insert(observedHoliday(year: year, month: 1, day: 1))
        let cal = utcGregorianCalendar
        if let nextNewYear = cal.date(from: DateComponents(year: year + 1, month: 1, day: 1)),
           cal.component(.weekday, from: nextNewYear) == 7 {
            holidays.insert(String(format: "%04d-12-31", year))
        }
        insert(nthWeekdayOfMonth(year: year, month: 1, weekday: 2, n: 3))
        insert(nthWeekdayOfMonth(year: year, month: 2, weekday: 2, n: 3))
        insert(goodFriday(year: year))
        insert(lastWeekdayOfMonth(year: year, month: 5, weekday: 2))
        insert(observedHoliday(year: year, month: 6, day: 19))
        insert(observedHoliday(year: year, month: 7, day: 4))
        insert(nthWeekdayOfMonth(year: year, month: 9, weekday: 2, n: 1))
        insert(nthWeekdayOfMonth(year: year, month: 11, weekday: 5, n: 4))
        insert(observedHoliday(year: year, month: 12, day: 25))

        holidayCacheLock.lock()
        holidayCache[year] = holidays
        holidayCacheLock.unlock()
        return holidays
    }

    private static func earlyCloses(year: Int, holidays: Set<String>) -> [String: Clock] {
        var closes: [String: Clock] = [:]
        let half = Clock(hour: 13, minute: 0)
        let cal = utcGregorianCalendar
        if let thanksgiving = nthWeekdayOfMonth(year: year, month: 11, weekday: 5, n: 4),
           let dayAfter = cal.date(byAdding: .day, value: 1, to: thanksgiving) {
            let dayAfterKey = etDateKey(utcYMD: dayAfter)
            if !holidays.contains(dayAfterKey) { closes[dayAfterKey] = half }
        }
        let christmasEveKey = String(format: "%04d-12-24", year)
        let july3Key = String(format: "%04d-07-03", year)
        if !holidays.contains(christmasEveKey),
           let christmasEve = cal.date(from: DateComponents(year: year, month: 12, day: 24)) {
            let dow = cal.component(.weekday, from: christmasEve)
            if (2...6).contains(dow) { closes[christmasEveKey] = half }
        }
        if !holidays.contains(july3Key),
           let july3 = cal.date(from: DateComponents(year: year, month: 7, day: 3)) {
            let dow = cal.component(.weekday, from: july3)
            if (2...6).contains(dow) { closes[july3Key] = half }
        }
        return closes
    }

    private static func etDateKey(utcYMD date: Date) -> String {
        let cal = utcGregorianCalendar
        let y = cal.component(.year, from: date)
        let m = cal.component(.month, from: date)
        let d = cal.component(.day, from: date)
        return String(format: "%04d-%02d-%02d", y, m, d)
    }

    static func observedHoliday(year: Int, month: Int, day: Int) -> Date? {
        let cal = utcGregorianCalendar
        guard var date = cal.date(from: DateComponents(year: year, month: month, day: day)) else { return nil }
        let dow = cal.component(.weekday, from: date)
        if dow == 1 {
            guard let shifted = cal.date(byAdding: .day, value: 1, to: date) else { return nil }
            date = shifted
        }
        if dow == 7 {
            guard let shifted = cal.date(byAdding: .day, value: -1, to: date) else { return nil }
            date = shifted
        }
        return date
    }

    /// Nil when the month has no nth such weekday (e.g. a 5th Monday in a short month).
    static func nthWeekdayOfMonth(year: Int, month: Int, weekday: Int, n: Int) -> Date? {
        let cal = utcGregorianCalendar
        guard var date = cal.date(from: DateComponents(year: year, month: month, day: 1)) else { return nil }
        var count = 0
        while cal.component(.month, from: date) == month {
            if cal.component(.weekday, from: date) == weekday {
                count += 1
                if count == n { return date }
            }
            guard let next = cal.date(byAdding: .day, value: 1, to: date) else { return nil }
            date = next
        }
        return nil
    }

    static func lastWeekdayOfMonth(year: Int, month: Int, weekday: Int) -> Date? {
        let cal = utcGregorianCalendar
        guard var date = cal.date(from: DateComponents(year: year, month: month + 1, day: 0)) else { return nil }
        while cal.component(.month, from: date) == month {
            if cal.component(.weekday, from: date) == weekday { return date }
            guard let previous = cal.date(byAdding: .day, value: -1, to: date) else { return nil }
            date = previous
        }
        return nil
    }

    static func goodFriday(year: Int) -> Date? {
        let a = year % 19
        let b = year / 100
        let c = year % 100
        let d = b / 4
        let e = b % 4
        let f = (b + 8) / 25
        let g = (b - f + 1) / 3
        let h = (19 * a + b - d - g + 15) % 30
        let i = c / 4
        let k = c % 4
        let l = (32 + 2 * e + 2 * i - h - k) % 7
        let m = (a + 11 * h + 22 * l) / 451
        let month = (h + l - 7 * m + 114) / 31
        let day = ((h + l - 7 * m + 114) % 31) + 1
        let cal = utcGregorianCalendar
        guard let easter = cal.date(from: DateComponents(year: year, month: month, day: day)) else { return nil }
        return cal.date(byAdding: .day, value: -2, to: easter)
    }
}
