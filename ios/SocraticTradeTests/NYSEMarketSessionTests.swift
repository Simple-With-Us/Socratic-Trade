import XCTest
@testable import SocraticTrade

final class NYSEMarketSessionTests: XCTestCase {
    func testRegularSessionOnWeekdayMorning() throws {
        var components = DateComponents()
        components.timeZone = TimeZone(identifier: "America/New_York")
        components.year = 2026
        components.month = 10
        components.day = 13
        components.hour = 11
        components.minute = 0
        let calendar = Calendar(identifier: .gregorian)
        let date = try XCTUnwrap(calendar.date(from: components))
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: date), "regular")
    }

    func testClosedOnChristmas() throws {
        var components = DateComponents()
        components.timeZone = TimeZone(identifier: "America/New_York")
        components.year = 2026
        components.month = 12
        components.day = 25
        components.hour = 11
        components.minute = 0
        let calendar = Calendar(identifier: .gregorian)
        let date = try XCTUnwrap(calendar.date(from: components))
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: date), "closed")
    }

    func testEarlyCloseFridayAfterThanksgiving() throws {
        var components = DateComponents()
        components.timeZone = TimeZone(identifier: "America/New_York")
        components.year = 2026
        components.month = 11
        components.day = 27
        components.hour = 11
        components.minute = 0
        let calendar = Calendar(identifier: .gregorian)
        let morning = try XCTUnwrap(calendar.date(from: components))
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: morning), "regular")
        components.hour = 14
        let afternoon = try XCTUnwrap(calendar.date(from: components))
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: afternoon), "post")
    }

    func testStaleSnapshotUsesDeviceSessionForRunState() throws {
        var components = DateComponents()
        components.timeZone = TimeZone(identifier: "America/New_York")
        components.year = 2026
        components.month = 12
        components.day = 25
        components.hour = 11
        components.minute = 0
        let calendar = Calendar(identifier: .gregorian)
        let christmas = try XCTUnwrap(calendar.date(from: components))
        XCTAssertEqual(
            deriveRunStateWord(
                systemState: "active",
                runDuringExtendedHours: false,
                marketSession: "regular"
            ),
            .running
        )
        XCTAssertEqual(
            deriveRunStateWord(
                systemState: "active",
                runDuringExtendedHours: false,
                marketSession: NYSEMarketSession.sessionKey(now: christmas)
            ),
            .pausedMarketClosed
        )
    }
    /// 23/5 boundaries (live Sunday, December 6, 2026), mirroring the server classifier.
    func testOvernightSessionBoundaries() throws {
        let calendar = Calendar(identifier: .gregorian)
        func etDate(_ year: Int, _ month: Int, _ day: Int, _ hour: Int, _ minute: Int = 0) throws -> Date {
            var components = DateComponents()
            components.timeZone = TimeZone(identifier: "America/New_York")
            components.year = year
            components.month = month
            components.day = day
            components.hour = hour
            components.minute = minute
            return try XCTUnwrap(calendar.date(from: components))
        }
        // Sunday Dec 6, 2026, 21:00 ET opens the week.
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: try etDate(2026, 12, 6, 21)), "overnight")
        // Monday 20:30 ET is the daily pause; 21:00 ET is overnight again.
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: try etDate(2026, 12, 7, 20, 30)), "pause")
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: try etDate(2026, 12, 7, 21)), "overnight")
        // Tuesday 02:00 ET is the after-midnight overnight leg; 04:00 ET hands off to pre.
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: try etDate(2026, 12, 8, 2)), "overnight")
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: try etDate(2026, 12, 8, 4)), "pre")
        // Friday 21:30 ET and Saturday 02:00 ET have no session.
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: try etDate(2026, 12, 11, 21, 30)), "closed")
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: try etDate(2026, 12, 12, 2)), "closed")
        // The evening before Christmas (a full-close holiday) has no session; the session
        // starting on the Thanksgiving holiday evening does (trade date is the Friday).
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: try etDate(2026, 12, 24, 22)), "closed")
        // Dec 24's post leg ends at the NYSE Arca early close, 17:00 ET (22:00 UTC):
        // 16:59 ET is still post, 17:00 ET is closed (Jet's 21:59/22:00 UTC pair).
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: try etDate(2026, 12, 24, 16, 59)), "post")
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: try etDate(2026, 12, 24, 17)), "closed")
        // Every early close gets the same 17:00 ET post-leg end, not just Dec 24: the day
        // after Thanksgiving (Fri Nov 27, 2026) and July 3, 2028 (a Monday early close).
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: try etDate(2026, 11, 27, 16, 59)), "post")
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: try etDate(2026, 11, 27, 17)), "closed")
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: try etDate(2028, 7, 3, 16, 59)), "post")
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: try etDate(2028, 7, 3, 17)), "closed")
        XCTAssertEqual(NYSEMarketSession.sessionKey(now: try etDate(2026, 11, 26, 21)), "overnight")
    }

    /// 23/5 run-state word (owner ruling, 2026-12-07): automated runs run in every live
    /// session — overnight included, whatever the legacy extended-hours flag says — and
    /// pause only when no session exists.
    func testRunStateWordRunsOvernight() {
        XCTAssertEqual(
            deriveRunStateWord(systemState: "active", runDuringExtendedHours: false, marketSession: "overnight"),
            .running
        )
        XCTAssertEqual(
            deriveRunStateWord(systemState: "active", runDuringExtendedHours: false, marketSession: "pre"),
            .running
        )
        XCTAssertEqual(
            deriveRunStateWord(systemState: "active", runDuringExtendedHours: true, marketSession: "pause"),
            .pausedMarketClosed
        )
        XCTAssertEqual(
            deriveRunStateWord(systemState: "active", runDuringExtendedHours: false, marketSession: "closed"),
            .pausedMarketClosed
        )
    }

    /// February 2026 has only four Mondays, so a 5th-Monday lookup must return nil
    /// instead of trapping (the former fatalError path).
    func testFifthWeekdayInShortMonthReturnsNil() {
        XCTAssertNil(NYSEMarketSession.nthWeekdayOfMonth(year: 2026, month: 2, weekday: 2, n: 5))
        XCTAssertNotNil(NYSEMarketSession.nthWeekdayOfMonth(year: 2026, month: 2, weekday: 2, n: 4))
    }
}
