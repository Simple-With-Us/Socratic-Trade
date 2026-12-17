import XCTest
@testable import SocraticTrade

/// Server <-> iOS contract pin for the session/trade-date snapshot fields (improvement
/// report 2026-12-16 sections 4+5: session/trade-date labeling on orders and fills).
///
/// The SERVER half is test/snapshot-session-fields.test.ts: it builds the fixture rows with
/// the REAL mappers (mapAlpacaOrder / enrichSnapshotFillRow) and pins the checked-in
/// ios/SocraticTradeTests/Fixtures/order-fill-session-contract.json.  THIS half decodes that
/// same file with the REAL EquityOrder / FillEvent types and asserts the values — so a
/// server-side rename or a Swift decoder drift fails CI instead of rendering wrong on a
/// phone.  Refresh the fixture with
/// `UPDATE_SESSION_CONTRACT_FIXTURE=1 npx vitest run snapshot-session-fields` in the repo
/// root after any wire-shape change, commit it with the change, then re-run this suite.
final class SessionTradeDateContractTests: XCTestCase {
    private struct SessionContractFixture: Decodable {
        let order: EquityOrder
        let fill: FillEvent
    }

    private func loadFixture() throws -> SessionContractFixture {
        guard let fixtureURL = Bundle(for: Self.self).url(forResource: "order-fill-session-contract", withExtension: "json") else {
            XCTFail(
                "ios/SocraticTradeTests/Fixtures/order-fill-session-contract.json not found in the test bundle. " +
                "Run `UPDATE_SESSION_CONTRACT_FIXTURE=1 npx vitest run snapshot-session-fields` in the repo root to generate it, then commit the result."
            )
            throw NSError(domain: "SessionTradeDateContractTests", code: 1)
        }
        let json = try Data(contentsOf: fixtureURL)
        return try JSONDecoder().decode(SessionContractFixture.self, from: json)
    }

    /// The fixture values the vitest generator pins (test/snapshot-session-fields.test.ts):
    /// an Alpaca GTC overnight-eligible order row and an overnight-session fill whose broker
    /// trade date is the NEXT ET calendar day (21:00-24:00 ET evening leg).
    func testDecodesOrderAndFillSessionFieldsFromGeneratedFixture() throws {
        let fixture = try loadFixture()

        // Order row: broker-reported session + raw TIF survive the wire.
        XCTAssertEqual(fixture.order.id, "order-ovn-1")
        XCTAssertEqual(fixture.order.timeInForce, "gtc")
        XCTAssertEqual(fixture.order.marketHours, "extended_hours")

        // Fill row: placement-time session + the derived broker trade date.
        XCTAssertEqual(fixture.fill.id, "fill-ovn-1")
        XCTAssertEqual(fixture.fill.filledAt, "2026-01-16T02:31:00Z")
        XCTAssertEqual(fixture.fill.marketHours, "extended_hours")
        XCTAssertEqual(fixture.fill.tradeDateEt, "2026-01-16")
    }

    /// Unknown-tolerant decoding: a snapshot from an older server (no session/trade-date
    /// fields at all) decodes cleanly — nil fields, no chip, no crash.
    func testAbsentSessionFieldsDecodeAsNil() throws {
        let json = """
        {
          "order": {"id":"o1","symbol":"AAPL","side":"buy","type":"limit","state":"open","quantity":10,"timeInForce":"day","createdAt":"2026-01-15T15:00:00.000Z"},
          "fill": {"id":"f1","symbol":"AAPL","side":"buy","quantity":10,"price":190,"notional":1900,"status":"filled","filledAt":"2026-01-15T15:01:00.000Z"}
        }
        """
        let fixture = try JSONDecoder().decode(SessionContractFixture.self, from: Data(json.utf8))
        XCTAssertNil(fixture.order.marketHours)
        XCTAssertNil(fixture.fill.marketHours)
        XCTAssertNil(fixture.fill.tradeDateEt)
    }
}
