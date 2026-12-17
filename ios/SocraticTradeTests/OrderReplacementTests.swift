import XCTest
@testable import SocraticTrade

/// The replace-at-market gate and payload contract (zc/4741-ios-parity-2) — the phone-side
/// mirror of app/console/orders/lib.ts's stale derivations and src/lib/order-replacement.ts's
/// live confirmation shape.  Hosted ios-build compiles and runs these; the server remains the
/// authority for every precondition (these tests only prove the phone offers the control
/// exactly where the server would accept it).
final class OrderReplacementTests: XCTestCase {
    private func order(
        type: String = "limit",
        state: String = "open",
        quantity: Double? = 100,
        filled: Double? = 0,
        createdAt: String? = nil,
        side: String = "buy"
    ) -> EquityOrder {
        EquityOrder(
            id: "order-1",
            symbol: "NVDA",
            side: side,
            type: type,
            state: state,
            quantity: quantity,
            dollarAmount: nil,
            filledQuantity: filled,
            averagePrice: nil,
            limitPrice: 120,
            stopPrice: nil,
            timeInForce: "day",
            createdAt: createdAt,
            updatedAt: nil
        )
    }

    private func iso(_ minutesAgo: Int, now: Date) -> String {
        ISO8601DateFormatter().string(from: now.addingTimeInterval(TimeInterval(-minutesAgo * 60)))
    }

    func testReplaceableTypesMirrorTheServerSet() {
        XCTAssertTrue(OrderReplacement.isReplaceableType("limit"))
        XCTAssertTrue(OrderReplacement.isReplaceableType("stop_limit"))
        XCTAssertTrue(OrderReplacement.isReplaceableType(" Stop_Limit "))
        XCTAssertFalse(OrderReplacement.isReplaceableType("market"))
        XCTAssertFalse(OrderReplacement.isReplaceableType("stop"))
        XCTAssertFalse(OrderReplacement.isReplaceableType(nil))
        XCTAssertFalse(OrderReplacement.isReplaceableType(""))
    }

    func testStaleThresholdMirrorsTheConsoleDefaultAndDisable() {
        // nil (older payload) falls back to the same shared default the server uses.
        XCTAssertEqual(OrderReplacement.staleThresholdMinutes(policyStaleLimitOrderMinutes: nil), 15)
        XCTAssertEqual(OrderReplacement.staleThresholdMinutes(policyStaleLimitOrderMinutes: 20), 20)
        // 0 / negative DISABLE stale detection (mirrors app/console/orders/lib.ts).
        XCTAssertEqual(OrderReplacement.staleThresholdMinutes(policyStaleLimitOrderMinutes: 0), 0)
        XCTAssertEqual(OrderReplacement.staleThresholdMinutes(policyStaleLimitOrderMinutes: -3), 0)
    }

    func testAgeMinutesSkipsUnparseableAndFutureTimestamps() {
        let now = Date()
        XCTAssertEqual(OrderReplacement.ageMinutes(createdAt: iso(90, now: now), now: now), 90)
        XCTAssertNil(OrderReplacement.ageMinutes(createdAt: iso(-5, now: now), now: now), "clock skew is skipped, not negative")
        XCTAssertNil(OrderReplacement.ageMinutes(createdAt: "not a date", now: now))
        XCTAssertNil(OrderReplacement.ageMinutes(createdAt: nil, now: now))
    }

    func testStaleGateMirrorsTheServerPrecondition() {
        let now = Date()
        // A 20-minute-old working limit with an unfilled remainder, threshold 15: stale.
        let stale = order(createdAt: iso(20, now: now))
        XCTAssertTrue(OrderReplacement.isStale(stale, policyStaleLimitOrderMinutes: 15, now: now))
        // Same order at 10 minutes: not stale yet.
        XCTAssertFalse(OrderReplacement.isStale(order(createdAt: iso(10, now: now)), policyStaleLimitOrderMinutes: 15, now: now))
        // Exactly at the threshold is stale (>= threshold, like the server).
        XCTAssertTrue(OrderReplacement.isStale(order(createdAt: iso(15, now: now)), policyStaleLimitOrderMinutes: 15, now: now))
        // A disabled threshold never offers the control.
        XCTAssertFalse(OrderReplacement.isStale(stale, policyStaleLimitOrderMinutes: 0, now: now))
        XCTAssertFalse(OrderReplacement.isStale(stale, policyStaleLimitOrderMinutes: -1, now: now))
        // Market orders are never replaceable.
        XCTAssertFalse(OrderReplacement.isStale(order(type: "market", createdAt: iso(20, now: now)), policyStaleLimitOrderMinutes: 15, now: now))
        // A fully-filled order has no remainder to replace.
        XCTAssertFalse(OrderReplacement.isStale(order(filled: 100, createdAt: iso(20, now: now)), policyStaleLimitOrderMinutes: 15, now: now))
        // Dollar-based orders carry no share count and can never be replaced (same as server).
        XCTAssertFalse(OrderReplacement.isStale(order(quantity: nil, createdAt: iso(20, now: now)), policyStaleLimitOrderMinutes: 15, now: now))
        // A terminal state is not working (defense-in-depth for cached snapshots).
        XCTAssertFalse(OrderReplacement.isStale(order(state: "filled", createdAt: iso(20, now: now)), policyStaleLimitOrderMinutes: 15, now: now))
        // A partially-filled order replaces only its remainder.
        XCTAssertTrue(OrderReplacement.isStale(order(filled: 40, createdAt: iso(20, now: now)), policyStaleLimitOrderMinutes: 15, now: now))
        // nil createdAt (no parseable age) is never offered — the server skips those too.
        XCTAssertFalse(OrderReplacement.isStale(order(createdAt: nil), policyStaleLimitOrderMinutes: 15, now: now))
    }

    func testPayloadOmitsAccountWhenAbsentAndOmitsConfirmationWhenNotTyped() {
        let payload = OrderReplacement.payload(orderId: "order-1", accountNumber: nil, typedText: nil, remainingQuantity: nil)
        XCTAssertEqual(payload["orderId"] as? String, "order-1")
        XCTAssertNil(payload["accountNumber"])
        XCTAssertNil(payload["liveConfirmation"])
        // An empty/whitespace account string must not masquerade as an asserted guard.
        let blank = OrderReplacement.payload(orderId: "order-1", accountNumber: "   ", typedText: nil, remainingQuantity: nil)
        XCTAssertNil(blank["accountNumber"])
    }

    func testPayloadCarriesTheLiveConfirmationShapeTheServerVerifies() throws {
        let payload = OrderReplacement.payload(
            orderId: "order-1",
            accountNumber: "ABCD1234",
            typedText: "  replace live nvda  ",
            remainingQuantity: 60
        )
        let confirmation = try XCTUnwrap(payload["liveConfirmation"] as? [String: Any])
        XCTAssertEqual(confirmation["orderId"] as? String, "order-1")
        XCTAssertEqual(confirmation["accountNumber"] as? String, "ABCD1234")
        XCTAssertEqual(confirmation["executionMode"] as? String, "broker/live")
        XCTAssertEqual(confirmation["remainingQuantity"] as? Double, 60)
        // Typed words are normalized to the uppercased phrase before sending.
        XCTAssertEqual(confirmation["typedText"] as? String, "REPLACE LIVE NVDA")
    }

    func testExpectedConfirmationTextMatchesTheServerPhrase() {
        XCTAssertEqual(OrderReplacement.expectedConfirmationText(symbol: "nvda"), "REPLACE LIVE NVDA")
        XCTAssertTrue(OrderReplacement.typedTextMatches("replace live nvda", symbol: "NVDA"))
        XCTAssertTrue(OrderReplacement.typedTextMatches("  REPLACE LIVE NVDA  ", symbol: "nvda"))
        XCTAssertFalse(OrderReplacement.typedTextMatches("REPLACE LIVE NVDA ", symbol: "AAPL"))
        XCTAssertFalse(OrderReplacement.typedTextMatches("", symbol: "NVDA"))
    }

    func testTypedConfirmationRequirementMirrorsTheServer() {
        // Live + default policy → typed ritual.
        XCTAssertTrue(OrderReplacement.needsTypedConfirmation(liveEnvironment: true, requireTypedConfirmation: nil))
        XCTAssertTrue(OrderReplacement.needsTypedConfirmation(liveEnvironment: true, requireTypedConfirmation: true))
        // Owner preference off → one-tap live replace (server honors the same flag).
        XCTAssertFalse(OrderReplacement.needsTypedConfirmation(liveEnvironment: true, requireTypedConfirmation: false))
        // Paper never needs the ritual (the server returns early for non-live).
        XCTAssertFalse(OrderReplacement.needsTypedConfirmation(liveEnvironment: false, requireTypedConfirmation: nil))
    }

    func testWorkingForTextMatchesTheConsoleFormatter() {
        XCTAssertEqual(OrderReplacement.workingForText(minutes: 17), "17m")
        XCTAssertEqual(OrderReplacement.workingForText(minutes: 125), "2h 5m")
        XCTAssertEqual(OrderReplacement.workingForText(minutes: 1490), "1d 0h")
        XCTAssertEqual(OrderReplacement.workingForText(minutes: 0), "0m")
        XCTAssertNil(OrderReplacement.workingForText(minutes: nil))
    }

    func testSheetCopyCarriesSentenceGapsAndTheHonestClauses() {
        let explanation = OrderReplacement.explanationText(symbol: "NVDA", remaining: 60)
        // The owner's sentence-gap rule: every sentence gap is U+00A0 + space.
        XCTAssertTrue(explanation.contains("\u{00A0} "), "explanation must carry real sentence gaps")
        // Every load-bearing clause from the console sheet: cancel settles first, remainder
        // only, market = no price cap, full fill during cancel places nothing.
        XCTAssertTrue(explanation.contains("waits for the cancellation to settle"))
        XCTAssertTrue(explanation.contains("only the remaining 60 shares"))
        XCTAssertTrue(explanation.contains("no price cap"))
        XCTAssertTrue(explanation.contains("nothing new is placed"))
        XCTAssertTrue(OrderReplacement.liveNoticeText(side: "buy", symbol: "NVDA", remaining: 60, accountTail: "1234")
            .contains("from account ·· 1234"))
        XCTAssertTrue(OrderReplacement.serverRecheckText().contains("\u{00A0} "))
        XCTAssertTrue(OrderReplacement.paperNoticeText().contains("no real dollars move"))
        XCTAssertEqual(
            OrderReplacement.alreadyFilledNotice(filled: 40, quantity: 100),
            "40 of 100 shares already filled — those fills stand either way."
        )
    }
}
