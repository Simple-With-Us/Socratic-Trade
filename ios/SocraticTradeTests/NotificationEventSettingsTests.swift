import Foundation
import XCTest
@testable import SocraticTrade

final class NotificationEventSettingsTests: XCTestCase {
    func testChangesOnlyIncludeChangedServerEvents() throws {
        let fixture = #"{"revision":"fixture","events":[{"id":"fill","label":"Order fills","enabled":true},{"id":"block","label":"Order blocked","enabled":false}]}"#
        let settings = try JSONDecoder().decode(NotificationEventSettings.self, from: Data(fixture.utf8))
        XCTAssertTrue(settings.changes(for: ["fill", "unrecognized"]).isEmpty)
        XCTAssertEqual(settings.changes(for: ["block"]), [
            .init(id: "fill", enabled: false), .init(id: "block", enabled: true)
        ])
    }
}
