import Foundation
import XCTest
@testable import SocraticTrade

/// ST-4723 (M4 picker gap): the phone decodes the shared per-model capability — "available"
/// (broker-admitted), "unverified" (explicit opt-in, flagged, still selectable) and "unknown"
/// (shown as unknown, never as verified, never hiding the explicit opt-in) — and renders the
/// SAME marks and selection rules as the website.  The checked-in fixture is generated from the
/// server's REAL capability machine by
/// test/strategy-model-capability-fixture.test.ts (policy-contract.json style), so the two sides
/// are pinned together: regenerate it with
/// UPDATE_STRATEGY_CAPABILITY_FIXTURE=1 npx vitest run test/strategy-model-capability-fixture.test.ts
/// after a deliberate registry change, commit it with that change, then re-run this test.
final class StrategyModelCapabilityTests: XCTestCase {
    private func loadFixtureCatalog() throws -> [StrategyModelOption] {
        guard let fixtureURL = Bundle(for: Self.self).url(forResource: "strategy-model-capability", withExtension: "json") else {
            XCTFail(
                "ios/SocraticTradeTests/Fixtures/strategy-model-capability.json not found in the test bundle. " +
                "Run UPDATE_STRATEGY_CAPABILITY_FIXTURE=1 npx vitest run test/strategy-model-capability-fixture.test.ts " +
                "in the repo root to generate it, then commit the result."
            )
            return []
        }
        let json = try Data(contentsOf: fixtureURL)
        struct FixtureDocument: Decodable { let catalog: [StrategyModelOption] }
        return try JSONDecoder().decode(FixtureDocument.self, from: json).catalog
    }

    private func option(_ catalog: [StrategyModelOption], id: String) -> StrategyModelOption {
        guard let option = catalog.first(where: { $0.id == id }) else {
            XCTFail("fixture entry \(id) missing")
            return catalog.first!
        }
        return option
    }

    /// (a) Flash-only admitted: Flash is available and renders normal; MiniMax-M4 is unverified —
    /// its explicit opt-in stays VISIBLE and SELECTABLE, flagged, never silently normal.
    func testFlashOnlyAdmittedMarksFlashAvailableAndM4UnverifiedButSelectable() throws {
        let catalog = try loadFixtureCatalog()
        let flash = option(catalog, id: "minimax-m3.1-flash")
        XCTAssertEqual(flash.capability, .available)
        XCTAssertTrue(flash.selectable)
        XCTAssertNil(flash.capabilityMark)
        XCTAssertEqual(flash.optionText, flash.label)

        let m4 = option(catalog, id: "minimax-m4")
        XCTAssertEqual(m4.capability, .unverified)
        XCTAssertTrue(m4.selectable, "the explicit M4 opt-in must stay selectable when unverified")
        XCTAssertEqual(m4.capabilityMark, "(unverified)")
        XCTAssertEqual(m4.optionText, "\(m4.label) (unverified)")
    }

    /// (b) exact MiniMax-M4 admitted: the broker's reported set contains the exact id, so M4 is
    /// usable when explicitly selected and renders normal — no flag at all.
    func testExactM4AdmittedRendersNormalAndSelectable() throws {
        let catalog = try loadFixtureCatalog()
        let confirmed = option(catalog, id: "minimax-m4-confirmed")
        XCTAssertEqual(confirmed.capability, .available)
        XCTAssertTrue(confirmed.selectable)
        XCTAssertNil(confirmed.capabilityMark)
        XCTAssertEqual(confirmed.optionText, confirmed.label)
    }

    /// (c) capability unknown: shown as unknown, NEVER as verified, and the explicit opt-in is
    /// not hidden — the row stays selectable with the unknown mark.
    func testUnknownCapabilityIsNeverVerifiedAndKeepsTheOptIn() throws {
        let catalog = try loadFixtureCatalog()
        let unknown = option(catalog, id: "minimax-m4-unknown-broker")
        XCTAssertEqual(unknown.capability, .unknown)
        XCTAssertTrue(unknown.selectable, "unknown must not hide the explicit opt-in")
        XCTAssertEqual(unknown.capabilityMark, "(capability unknown)")
        XCTAssertFalse(unknown.optionText == unknown.label, "unknown must never render as verified")
    }

    /// A server that predates the field (or sends an unrecognized word) decodes nil capability,
    /// and the legacy `available` boolean decides selection exactly as before — both ways.
    func testMissingOrUnknownCapabilityFallsBackToLegacyAvailableBehavior() throws {
        let catalog = try loadFixtureCatalog()
        let legacy = option(catalog, id: "legacy-no-capability")
        XCTAssertNil(legacy.capability)
        XCTAssertFalse(legacy.selectable)
        XCTAssertNil(legacy.capabilityMark)
        XCTAssertEqual(legacy.optionText, legacy.label)

        let raw = #"{"catalog":[{"id":"x","label":"X","provider":"minimax","available":false,"capability":"why"},{"id":"y","label":"Y","provider":"minimax","available":true,"capability":"why"}]}"#
        let decoded = try JSONDecoder().decode([StrategyModelOption].self, from: Data(raw.utf8))
        XCTAssertEqual(decoded.count, 2)
        for entry in decoded {
            XCTAssertNil(entry.capability, "an unrecognized capability word must not fail the decode")
            XCTAssertEqual(entry.selectable, entry.available, "nil capability falls back to the legacy boolean")
            XCTAssertNil(entry.capabilityMark)
        }
    }
}
