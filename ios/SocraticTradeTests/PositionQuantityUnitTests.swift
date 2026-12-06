import XCTest
@testable import SocraticTrade

/// ST-4730 review: a position's spoken unit derives from its quantity — a fractional crypto
/// position reads "units", never "0.5 shares" (the wire's Position slice carries no instrument
/// field to key on).
final class PositionQuantityUnitTests: XCTestCase {
    func testWholeQuantitiesAreSharesAndFractionalOnesAreUnits() {
        XCTAssertEqual(AppFormat.positionQuantityUnit(10), "shares")
        XCTAssertEqual(AppFormat.positionQuantityUnit(2.0), "shares")
        XCTAssertEqual(AppFormat.positionQuantityUnit(-7), "shares")
        XCTAssertEqual(AppFormat.positionQuantityUnit(0.5), "units")
        XCTAssertEqual(AppFormat.positionQuantityUnit(-1.75), "units")
    }
}
