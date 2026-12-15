import XCTest
@testable import SocraticTrade

final class SettingsClassifierTests: XCTestCase {

    private func def(
        path: String = "someField",
        kind: SettingsFieldKind = .int,
        optional: Bool = false,
        looserWhen: String? = nil,
        looseRank: [String: Double]? = nil,
        readOnly: Bool = false,
        defaultValue: JSONValue = .null,
        clearEffect: String = "none"
    ) -> SettingsFieldDef {
        SettingsFieldDef(
            path: path,
            label: "Some field",
            kind: kind,
            optional: optional,
            looserWhen: looserWhen,
            looseRank: looseRank,
            readOnly: readOnly,
            defaultValue: defaultValue,
            clearEffect: clearEffect
        )
    }

    // MARK: - Numeric direction

    func testRaisingACapWhoseLooserWhenIsUpIsLooser() {
        let field = def(kind: .money, looserWhen: "up")
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .value(.number(100)), to: .value(.number(200))),
            .looser
        )
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .value(.number(200)), to: .value(.number(100))),
            .tighter
        )
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .value(.number(100)), to: .value(.number(100))),
            .changed
        )
    }

    func testLoweringAFloorWhoseLooserWhenIsDownIsLooser() {
        // Universe floor: lowering the minimum lets MORE names in.
        let field = def(path: "universeFloor.minPrice", kind: .money, optional: true, looserWhen: "down")
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .value(.number(10)), to: .value(.number(5))),
            .looser
        )
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .value(.number(5)), to: .value(.number(10))),
            .tighter
        )
    }

    // MARK: - Bool direction

    func testBoolLooserWhenOnEnablingIsLooser() {
        let field = def(kind: .bool, looserWhen: "on")
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .value(.bool(false)), to: .value(.bool(true))),
            .looser
        )
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .value(.bool(true)), to: .value(.bool(false))),
            .tighter
        )
    }

    func testBoolLooserWhenOffDisablingIsLooser() {
        // A protective brake: turning it OFF loosens.
        let field = def(kind: .bool, looserWhen: "off")
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .value(.bool(true)), to: .value(.bool(false))),
            .looser
        )
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .value(.bool(false)), to: .value(.bool(true))),
            .tighter
        )
    }

    // MARK: - Select rank

    func testSelectLooseRankUpIsLooser() {
        let field = def(
            kind: .select,
            looseRank: ["advisory": 1, "close_only": 0],
            defaultValue: .string("close_only")
        )
        XCTAssertEqual(
            SettingsClassifier.classify(
                def: field,
                from: .value(.string("close_only")),
                to: .value(.string("advisory"))
            ),
            .looser
        )
        XCTAssertEqual(
            SettingsClassifier.classify(
                def: field,
                from: .value(.string("advisory")),
                to: .value(.string("close_only"))
            ),
            .tighter
        )
    }

    func testSelectBlankSideFallsBackToDefaultRank() {
        let field = def(
            kind: .select,
            looseRank: ["advisory": 1, "close_only": 0],
            defaultValue: .string("close_only")
        )
        // Cleared reads as the shipped default (close_only, rank 0), so moving
        // from cleared to advisory (rank 1) is a loosening.
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .cleared, to: .value(.string("advisory"))),
            .looser
        )
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .absent, to: .value(.string("close_only"))),
            .changed
        )
    }

    func testSelectWithoutLooseRankIsChanged() {
        let field = def(kind: .select)
        XCTAssertEqual(
            SettingsClassifier.classify(
                def: field,
                from: .value(.string("a")),
                to: .value(.string("b"))
            ),
            .changed
        )
    }

    // MARK: - Clear semantics

    func testClearWithDefaultEffectComparesAgainstTheDefault() {
        // Clearing reverts to the shipped default of 10: from 5 that RAISES the
        // effective value (looser for an "up" field); from 20 it lowers it.
        let field = def(
            kind: .pct,
            optional: true,
            looserWhen: "up",
            defaultValue: .number(10),
            clearEffect: "default"
        )
        XCTAssertEqual(SettingsClassifier.clearedFallback(field), 10)
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .value(.number(5)), to: .cleared),
            .looser
        )
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .value(.number(20)), to: .cleared),
            .tighter
        )
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .value(.number(10)), to: .cleared),
            .changed
        )
    }

    func testClearWithOffEffectFromANumberIsLooser() {
        let field = def(kind: .pct, optional: true, looserWhen: "up", clearEffect: "off")
        XCTAssertNil(SettingsClassifier.clearedFallback(field))
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .value(.number(5)), to: .cleared),
            .looser
        )
    }

    func testSettingFromAbsentIsTighter() {
        let field = def(kind: .pct, optional: true, looserWhen: "up", clearEffect: "off")
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .absent, to: .value(.number(5))),
            .tighter
        )
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .cleared, to: .value(.number(5))),
            .tighter
        )
    }

    func testUniverseFloorClearNeverFallsBack() {
        // Even if a def claimed a default effect, the stored universeFloor object
        // overrides the default wholesale, so a cleared floor key stays off.
        let field = def(
            path: "universeFloor.minPrice",
            kind: .money,
            optional: true,
            looserWhen: "down",
            defaultValue: .number(10),
            clearEffect: "default"
        )
        XCTAssertNil(SettingsClassifier.clearedFallback(field))
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .value(.number(10)), to: .cleared),
            .looser
        )
    }

    // MARK: - Bespoke / read-only

    func testCapPairAndReadOnlyFieldsAreChanged() {
        let capValue = def(
            path: "maxOrderPctOfOvernightVolume",
            kind: .pct,
            optional: true,
            looserWhen: "up",
            clearEffect: "staysCleared"
        )
        XCTAssertEqual(
            SettingsClassifier.classify(def: capValue, from: .value(.number(5)), to: .value(.number(50))),
            .changed
        )
        let capToggle = def(path: "overnightLiquidityCapEnabled", kind: .bool, looserWhen: "off")
        XCTAssertEqual(
            SettingsClassifier.classify(def: capToggle, from: .value(.bool(true)), to: .value(.bool(false))),
            .changed
        )
        let readOnly = def(kind: .bool, looserWhen: "on", readOnly: true)
        XCTAssertEqual(
            SettingsClassifier.classify(def: readOnly, from: .value(.bool(false)), to: .value(.bool(true))),
            .changed
        )
    }

    func testNoLooserWhenIsChanged() {
        let field = def(kind: .int)
        XCTAssertEqual(
            SettingsClassifier.classify(def: field, from: .value(.number(1)), to: .value(.number(99))),
            .changed
        )
    }

    // MARK: - Patch builder

    func testPatchBuilderNestsDottedPath() throws {
        let field = def(path: "riskRules.stopLossPct", kind: .pct, optional: true)
        let payload = SettingsPatchBuilder.payload(
            def: field,
            newValue: .number(7),
            presence: .value(.number(5))
        )
        let patch = try XCTUnwrap(payload["patch"] as? [String: Any])
        let riskRules = try XCTUnwrap(patch["riskRules"] as? [String: Any])
        XCTAssertEqual(riskRules["stopLossPct"] as? Double, 7)
        // Nested paths carry no expectedCurrent precondition.
        XCTAssertNil(payload["expectedCurrent"])
    }

    func testPatchBuilderClearProducesNSNullLeaf() throws {
        let field = def(path: "riskRules.stopLossPct", kind: .pct, optional: true)
        let payload = SettingsPatchBuilder.payload(
            def: field,
            newValue: nil,
            presence: .value(.number(5))
        )
        let patch = try XCTUnwrap(payload["patch"] as? [String: Any])
        let riskRules = try XCTUnwrap(patch["riskRules"] as? [String: Any])
        XCTAssertTrue(riskRules["stopLossPct"] is NSNull)
    }

    func testPatchBuilderExpectedCurrentForTopLevelScalar() throws {
        let field = def(path: "maxDailyOrders", kind: .int)
        let payload = SettingsPatchBuilder.payload(
            def: field,
            newValue: .number(30),
            presence: .value(.number(20))
        )
        let patch = try XCTUnwrap(payload["patch"] as? [String: Any])
        XCTAssertEqual(patch["maxDailyOrders"] as? Double, 30)
        let expected = try XCTUnwrap(payload["expectedCurrent"] as? [String: Any])
        XCTAssertEqual(expected["maxDailyOrders"] as? Double, 20)
    }

    func testPatchBuilderExpectedCurrentClearedAndAbsent() throws {
        let field = def(path: "maxDailyOrders", kind: .int, optional: true)
        let clearedPayload = SettingsPatchBuilder.payload(
            def: field,
            newValue: .number(30),
            presence: .cleared
        )
        let expected = try XCTUnwrap(clearedPayload["expectedCurrent"] as? [String: Any])
        XCTAssertTrue(expected["maxDailyOrders"] is NSNull)

        let absentPayload = SettingsPatchBuilder.payload(
            def: field,
            newValue: .number(30),
            presence: .absent
        )
        XCTAssertNil(absentPayload["expectedCurrent"])
    }

    func testPatchBuilderNoExpectedCurrentForNonScalarKind() {
        let field = def(path: "includedIndices", kind: .indexList)
        let payload = SettingsPatchBuilder.payload(
            def: field,
            newValue: .array([.string("sp500")]),
            presence: .value(.array([.string("nasdaq100")]))
        )
        XCTAssertNil(payload["expectedCurrent"])
    }
}
