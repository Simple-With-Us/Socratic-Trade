import XCTest
@testable import SocraticTrade

/// ST-4730 (IOS-06): a model-settings save that left entries out says so on the phone with the
/// console's sentences (owner rule of Dec 2: never drop anything silently), and a later clean
/// save clears the notice.
final class StrategyModelSaveNoticeTests: XCTestCase {
    /// The save receipt for a pool seeded with "a" whose owner submitted "a" twice: the same
    /// values and revision come back with the duplicate named in `droppedEntries`.
    private func receipt(
        droppedEntries: String? = nil,
        droppedTotal: String? = nil,
        revision: String = "rev-1"
    ) throws -> StrategyModelReceipt {
        var members = "\"accountId\":\"acct-1\",\"revision\":\"\(revision)\",\"settings\":{\"llmRotationModels\":[\"a\"]}"
        if let droppedEntries { members += ",\"droppedEntries\":\(droppedEntries)" }
        if let droppedTotal { members += ",\"droppedEntriesTotal\":\(droppedTotal)" }
        return try JSONDecoder().decode(StrategyModelReceipt.self, from: Data("{\(members)}".utf8))
    }

    func testDuplicateEntryReadsTheConsoleSentence() throws {
        let saved = try receipt(
            droppedEntries: #"[{"field":"llmRotationModels","entry":"a","reason":"duplicate"}]"#
        )
        XCTAssertEqual(saved.settings.llmRotationModels, ["a"])
        XCTAssertEqual(saved.droppedEntries.count, 1)
        XCTAssertEqual(
            StrategyModelSaveNotice.message(for: saved),
            "Left Out When Saving\nGreen Model(s): a is the same model as another entry, so the save kept only the other one."
        )
    }

    func testLegacyEntryUnknownReasonAndUnknownFieldReadTheirSentences() throws {
        let saved = try receipt(
            droppedEntries: #"[{"field":"redTeamFallbackModels","entry":"__rotate__","reason":"legacy_entry"},{"field":"llmFallbackModels","entry":"custom: my pick","reason":"weird"},{"field":"mysteryField","entry":"x","reason":"anything"}]"#
        )
        XCTAssertEqual(
            StrategyModelSaveNotice.message(for: saved),
            "Left Out When Saving\nRed Team Fallback Models: an old setting (not a model) was removed because it is no longer allowed in a model list.\nGreen Team Fallback Models: my pick was left out.\nmysteryField: x was left out."
        )
    }

    func testBoundedListAddsTheCountSentence() throws {
        let saved = try receipt(
            droppedEntries: #"[{"field":"llmRotationModels","entry":"a","reason":"duplicate"}]"#,
            droppedTotal: "41"
        )
        XCTAssertEqual(
            StrategyModelSaveNotice.message(for: saved),
            "Left Out When Saving\nGreen Model(s): a is the same model as another entry, so the save kept only the other one.\n40 more entries were also left out."
        )
        let singleExtra = try receipt(
            droppedEntries: #"[{"field":"llmRotationModels","entry":"a","reason":"duplicate"}]"#,
            droppedTotal: "2"
        )
        XCTAssertTrue(
            StrategyModelSaveNotice.message(for: singleExtra)
                .hasSuffix("1 more entry was also left out.")
        )
    }

    func testCleanSaveReadsThePlainLine() throws {
        let saved = try receipt(revision: "rev-2")
        XCTAssertTrue(saved.droppedEntries.isEmpty)
        XCTAssertNil(saved.droppedEntriesTotal)
        XCTAssertEqual(StrategyModelSaveNotice.message(for: saved), "Model settings saved.")
    }

    /// ST-4730 review: the warning tint keys on the current message being the drop notice,
    /// never on the stored receipt — a failed save's error keeps the quiet tint.
    func testOnlyTheDropNoticeTintsWarning() throws {
        XCTAssertFalse(StrategyModelSaveNotice.isDropNotice(nil))
        XCTAssertFalse(StrategyModelSaveNotice.isDropNotice("Model settings saved."))
        XCTAssertFalse(StrategyModelSaveNotice.isDropNotice("The selected account changed.  Reload to verify its saved settings."))
        XCTAssertFalse(StrategyModelSaveNotice.isDropNotice("Couldn’t reach Socratic Trade"))
        let notice = StrategyModelSaveNotice.message(for: try receipt(
            droppedEntries: #"[{"field":"llmRotationModels","entry":"a","reason":"duplicate"}]"#
        ))
        XCTAssertTrue(StrategyModelSaveNotice.isDropNotice(notice))
    }

    /// ST-4730 review: one malformed dropped-entry element drops itself and the entries
    /// that decode stay — the whole notice array is never discarded (FailableDecodable style).
    func testAMalformedDroppedEntryKeepsTheRestOfTheNotice() throws {
        let saved = try receipt(
            droppedEntries: #"[{"field":"llmRotationModels","entry":"a","reason":"duplicate"},{"field":7},{"entry":"x"}]"#
        )
        XCTAssertEqual(saved.droppedEntries.count, 1)
        XCTAssertEqual(saved.droppedEntries.first?.field, "llmRotationModels")
        XCTAssertEqual(saved.droppedEntries.first?.entry, "a")
        XCTAssertEqual(saved.droppedEntries.first?.reason, "duplicate")
        XCTAssertTrue(StrategyModelSaveNotice.isDropNotice(StrategyModelSaveNotice.message(for: saved)))
    }

    func testNoticeFieldsOfTheWrongShapeStillDecodeTheReceipt() throws {
        let saved = try receipt(droppedEntries: "\"later\"", droppedTotal: "\"41\"")
        XCTAssertTrue(saved.droppedEntries.isEmpty)
        XCTAssertNil(saved.droppedEntriesTotal)
        XCTAssertEqual(StrategyModelSaveNotice.message(for: saved), "Model settings saved.")
    }
}
