import XCTest
@testable import SocraticTrade

/// ST-4730 (IOS-09): leaving the Scan tab cancels the in-flight request, and that is not a
/// failed refresh — the next visit must load again instead of stopping at the did-attempt gate.
final class ScanLoadOutcomeTests: XCTestCase {
    func testEveryCancellationShapeReadsAsNotAttempted() {
        XCTAssertEqual(ScanLoadOutcome.after(error: URLError(.cancelled)), .cancelled)
        XCTAssertEqual(ScanLoadOutcome.after(error: CancellationError()), .cancelled)
        XCTAssertEqual(
            ScanLoadOutcome.after(error: MobileAPIError.network(URLError(.cancelled))),
            .cancelled
        )
    }

    func testARealFailureIsAFailedRefresh() {
        XCTAssertEqual(
            ScanLoadOutcome.after(error: MobileAPIError.serverError(statusCode: 503, message: "unavailable")),
            .failed
        )
        XCTAssertEqual(ScanLoadOutcome.after(error: URLError(.timedOut)), .failed)
    }
}
