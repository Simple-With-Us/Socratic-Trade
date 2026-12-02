import Foundation
import XCTest
@testable import SocraticTrade

final class StrategyModelSettingsTests: XCTestCase {
    func testOnlyChangedFieldsAreSentAndRedInheritanceUsesExplicitNull() throws {
        let original = StrategyModelValues(llmModel: "gpt-5.5", redTeamLlmModel: "grok-4.5")
        var edited = original
        edited.redTeamLlmModel = nil
        edited.llmRotationMode = "thin-history"
        let patch = try edited.changes(from: original)
        XCTAssertEqual(Set(patch.keys), ["redTeamLlmModel", "llmRotationMode"])
        XCTAssertTrue(patch["redTeamLlmModel"] is NSNull)
        XCTAssertEqual(patch["llmRotationMode"] as? String, "thin-history")
    }

    func testUnchangedAndExplicitEmptyPoolAreDistinct() throws {
        let original = StrategyModelValues(llmRotationModels: ["gpt-5.5", "grok-4.5"])
        XCTAssertTrue(try original.changes(from: original).isEmpty)
        var edited = original
        edited.llmRotationModels = []
        XCTAssertEqual(try edited.changes(from: original)["llmRotationModels"] as? [String], [])
    }
}
