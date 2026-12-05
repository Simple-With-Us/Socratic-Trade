import XCTest
@testable import SocraticTrade

/// ST-4730 (IOS-13): a working order's broker state reads as the owner would say it, never as
/// the broker's raw identifier ("Partially_filled").
final class BrokerStateLabelTests: XCTestCase {
    func testBrokerStatesReadSentenceCase() {
        XCTAssertEqual(AppFormat.brokerStateLabel("partially_filled"), "Partially filled")
        XCTAssertEqual(AppFormat.brokerStateLabel("new"), "New")
        XCTAssertEqual(AppFormat.brokerStateLabel(""), "—")
        XCTAssertEqual(AppFormat.brokerStateLabel("pending_cancel"), "Pending cancel")
        XCTAssertEqual(AppFormat.brokerStateLabel("FILLED"), "Filled")
    }
}
