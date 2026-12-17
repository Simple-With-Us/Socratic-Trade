import XCTest
@testable import SocraticTrade

/// The phone-side port of the console's Positions Protection derive
/// (app/console/lib/derive.ts deriveProtection / deriveBaseProtection /
/// hasWorkingClosingStop).  Every case below mirrors a behavior of the web column — including
/// the honest absences: a payload predating the additive riskRules projection yields nil (the
/// line stays absent), and the unprotected-but-decidable case yields a nil LABEL (the console's
/// "—" answer), never a guessed protection.
final class PositionProtectionTests: XCTestCase {
    private func position(symbol: String = "NVDA", quantity: Double = 100) -> Position {
        Position(symbol: symbol, quantity: quantity, marketValue: 12_000, averageCost: 100, sector: nil, industry: nil)
    }

    private func stopOrder(
        symbol: String = "NVDA",
        side: String,
        type: String = "stop_market",
        state: String = "open"
    ) -> EquityOrder {
        EquityOrder(
            id: "stop-1",
            symbol: symbol,
            side: side,
            type: type,
            state: state,
            quantity: 100,
            dollarAmount: nil,
            filledQuantity: 0,
            averagePrice: nil,
            limitPrice: nil,
            stopPrice: 95,
            timeInForce: "gtc",
            createdAt: nil,
            updatedAt: nil
        )
    }

    private func policy(
        stopLossPct: Double?,
        shortStopLossPct: Double? = nil,
        trailingStopPct: Double? = nil,
        systemState: String = "active",
        riskRules: Bool = true
    ) -> PolicySummary {
        PolicySummary(
            systemState: systemState,
            strategyAuthority: "decide",
            accountNumber: nil,
            connectedAccountId: nil,
            includedIndices: [],
            additionalSymbols: [],
            blocklist: [],
            holdingHorizon: nil,
            runCadenceMinutes: 60,
            maxOrderNotional: nil,
            maxOrderPctOfNav: nil,
            maxDailyNotional: nil,
            maxDailyPctOfNav: nil,
            maxDailyOrders: nil,
            requireTypedConfirmation: true,
            runDuringExtendedHours: nil,
            permitExtendedHours: nil,
            proposalExpiryMinutes: nil,
            staleLimitOrderMinutes: 15,
            riskRules: riskRules
                ? PolicySummary.StopRules(
                    stopLossPct: stopLossPct,
                    shortStopLossPct: shortStopLossPct,
                    trailingStopPct: trailingStopPct
                )
                : nil
        )
    }

    func testRestingClosingStopWinsOverEverything() {
        // A sell stop resting on a long position is a real broker stop.
        let info = PositionProtection.derive(
            position: position(),
            orders: [stopOrder(side: "sell")],
            policy: policy(stopLossPct: 8),
            stopPlan: MobileStopPlan(style: "fixed", rationale: nil)
        )
        XCTAssertEqual(info?.label, "Broker stop")
        guard case .positive? = info?.tone else { return XCTFail("expected positive tone") }
        XCTAssertTrue(info?.detail.contains("resting at the broker") ?? false)
    }

    func testBrokerStopSurvivesAnNonePlan() {
        // Only the independently-verified broker stop survives a "none" plan — the web keeps
        // "Broker stop" and never shows an app-rules label for a bare-by-choice position.
        let info = PositionProtection.derive(
            position: position(),
            orders: [stopOrder(side: "sell")],
            policy: policy(stopLossPct: 8),
            stopPlan: MobileStopPlan(style: "none", rationale: "Let it run")
        )
        XCTAssertEqual(info?.label, "Broker stop")
    }

    func testShortPositionCountsBuyOrCoverStopsAsClosing() {
        XCTAssertTrue(PositionProtection.hasWorkingClosingStop(orders: [stopOrder(side: "buy")], symbol: "NVDA", isShort: true))
        XCTAssertTrue(PositionProtection.hasWorkingClosingStop(orders: [stopOrder(side: "cover")], symbol: "NVDA", isShort: true))
        XCTAssertFalse(PositionProtection.hasWorkingClosingStop(orders: [stopOrder(side: "sell")], symbol: "NVDA", isShort: true))
        // And for a long, only a sell stop closes.
        XCTAssertTrue(PositionProtection.hasWorkingClosingStop(orders: [stopOrder(side: "sell")], symbol: "NVDA", isShort: false))
        XCTAssertFalse(PositionProtection.hasWorkingClosingStop(orders: [stopOrder(side: "buy")], symbol: "NVDA", isShort: false))
        // Symbol matching is case-insensitive and ignores stray whitespace.
        XCTAssertTrue(PositionProtection.hasWorkingClosingStop(orders: [stopOrder(symbol: "nvda", side: "sell")], symbol: " NVDA ", isShort: false))
    }

    func testStopLimitOrdersCountButTerminalStatesDoNot() {
        XCTAssertTrue(PositionProtection.hasWorkingClosingStop(orders: [stopOrder(side: "sell", type: "stop_limit")], symbol: "NVDA", isShort: false))
        XCTAssertFalse(PositionProtection.hasWorkingClosingStop(orders: [stopOrder(side: "sell", state: "filled")], symbol: "NVDA", isShort: false))
        XCTAssertFalse(PositionProtection.hasWorkingClosingStop(orders: [stopOrder(side: "sell", state: "canceled")], symbol: "NVDA", isShort: false))
        // A market/limit order is never a stop.
        XCTAssertFalse(
            PositionProtection.hasWorkingClosingStop(
                orders: [stopOrder(side: "sell", type: "limit")],
                symbol: "NVDA",
                isShort: false
            )
        )
    }

    func testAppStopLabelsBothLayersAndShortsSeparately() {
        // Fixed only.
        XCTAssertEqual(
            PositionProtection.derive(position: position(), orders: [], policy: policy(stopLossPct: 8), stopPlan: nil)?.label,
            "App stop −8%"
        )
        // Fixed + trailing coexist (the web names both).
        XCTAssertEqual(
            PositionProtection.derive(position: position(), orders: [], policy: policy(stopLossPct: 8, trailingStopPct: 3), stopPlan: nil)?.label,
            "App stop −8% + trailing −3%"
        )
        // Short uses shortStopLossPct when configured, and says so.
        XCTAssertEqual(
            PositionProtection.derive(position: position(quantity: -100), orders: [], policy: policy(stopLossPct: 8, shortStopLossPct: 5), stopPlan: nil)?.label,
            "App short stop −5%"
        )
        // Short falls back to the shared stop when no short-specific rule exists.
        XCTAssertEqual(
            PositionProtection.derive(position: position(quantity: -100), orders: [], policy: policy(stopLossPct: 8), stopPlan: nil)?.label,
            "App short stop −8%"
        )
        // Fractional values format like the console's raw interpolation.
        XCTAssertEqual(
            PositionProtection.derive(position: position(), orders: [], policy: policy(stopLossPct: 7.5), stopPlan: nil)?.label,
            "App stop −7.5%"
        )
    }

    func testHaltedSystemPausesAppManagedProtection() {
        let info = PositionProtection.derive(position: position(), orders: [], policy: policy(stopLossPct: 8, systemState: "halted"), stopPlan: nil)
        XCTAssertEqual(info?.label, "App stop −8% · paused")
        guard case .warning? = info?.tone else { return XCTFail("expected warning tone while halted") }
    }

    func testConfiguredButUnprotectedRendersTheConsoleDashAnswer() {
        // riskRules present, both stops unset, no broker stop: the DECIDABLE unprotected answer
        // — label nil (the web renders "—"), muted tone, honest detail.
        let info = PositionProtection.derive(position: position(), orders: [], policy: policy(stopLossPct: nil), stopPlan: nil)
        XCTAssertNotNil(info)
        XCTAssertNil(info?.label)
        guard case .muted? = info?.tone else { return XCTFail("expected muted tone for the unprotected answer") }
    }

    func testOlderPayloadWithoutRiskRulesStaysAbsentUnlessABrokerStopAnswers() {
        // riskRules == nil (old snapshot) + no broker stop + no plan → nil: the line is ABSENT,
        // never invented.
        XCTAssertNil(PositionProtection.derive(position: position(), orders: [], policy: policy(stopLossPct: nil, riskRules: false), stopPlan: nil))
        // The same old payload WITH a resting broker stop is still decidable.
        XCTAssertEqual(
            PositionProtection.derive(position: position(), orders: [stopOrder(side: "sell")], policy: policy(stopLossPct: nil, riskRules: false), stopPlan: nil)?.label,
            "Broker stop"
        )
        // And a "none" plan answers on its own: a deliberate bare position is disclosed, not
        // hidden behind "unknown".
        let plan = PositionProtection.derive(
            position: position(),
            orders: [],
            policy: policy(stopLossPct: nil, riskRules: false),
            stopPlan: MobileStopPlan(style: "none", rationale: "Lot sizing")
        )
        XCTAssertEqual(plan?.label, "No stop (LLM choice)")
        guard case .warning? = plan?.tone else { return XCTFail("expected warning tone for a deliberate no-stop plan") }
        XCTAssertTrue(plan?.detail.contains("Lot sizing") ?? false)
    }

    func testPlanPinsTheLabelOnABareAccount() {
        // An explicit plan is real, active protection even with no account-level rules —
        // labeled from the PLAN, never from the account-wide base label's content.
        XCTAssertEqual(
            PositionProtection.derive(position: position(), orders: [], policy: policy(stopLossPct: nil), stopPlan: MobileStopPlan(style: "atr", rationale: nil))?.label,
            "ATR plan"
        )
        XCTAssertEqual(
            PositionProtection.derive(position: position(), orders: [], policy: policy(stopLossPct: nil), stopPlan: MobileStopPlan(style: "trailing", rationale: nil))?.label,
            "Trailing plan"
        )
        // Unknown style strings render as themselves, never a guessed word.
        XCTAssertEqual(
            PositionProtection.derive(position: position(), orders: [], policy: policy(stopLossPct: nil), stopPlan: MobileStopPlan(style: "volatility", rationale: nil))?.label,
            "volatility plan"
        )
        // The plan pauses with the system, like every app-managed layer.
        let halted = PositionProtection.derive(position: position(), orders: [], policy: policy(stopLossPct: nil, systemState: "halted"), stopPlan: MobileStopPlan(style: "atr", rationale: nil))
        XCTAssertEqual(halted?.label, "ATR plan · paused")
        guard case .warning? = halted?.tone else { return XCTFail("expected warning tone while halted") }
    }

    func testDefaultAndNilPlansFallThroughToAccountRules() {
        // style "default" (or nil) means no per-position override — the account rules decide.
        XCTAssertEqual(
            PositionProtection.derive(position: position(), orders: [], policy: policy(stopLossPct: 8), stopPlan: MobileStopPlan(style: "default", rationale: nil))?.label,
            "App stop −8%"
        )
        XCTAssertEqual(
            PositionProtection.derive(position: position(), orders: [], policy: policy(stopLossPct: 8), stopPlan: MobileStopPlan(style: nil, rationale: nil))?.label,
            "App stop −8%"
        )
    }

    func testDetailsCarrySentenceGaps() {
        let infos = [
            PositionProtection.derive(position: position(), orders: [stopOrder(side: "sell")], policy: policy(stopLossPct: 8), stopPlan: nil),
            PositionProtection.derive(position: position(), orders: [], policy: policy(stopLossPct: 8, systemState: "halted"), stopPlan: nil),
            PositionProtection.derive(position: position(), orders: [], policy: policy(stopLossPct: nil), stopPlan: nil),
            PositionProtection.derive(position: position(), orders: [], policy: policy(stopLossPct: nil, riskRules: false), stopPlan: MobileStopPlan(style: "none", rationale: "Choice"))
        ]
        for info in infos.compactMap({ $0 }) {
            XCTAssertTrue(info.detail.contains("\u{00A0} "), "Protection detail must carry real sentence gaps: \(info.detail)")
        }
    }
}
