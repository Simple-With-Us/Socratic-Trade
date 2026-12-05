import XCTest
@testable import SocraticTrade

/// ST-4730 review: a chat send whose delivery is unknown keeps its idempotency key — a retry
/// of the same question reuses the key instead of asking (and billing) twice, while an edited
/// draft is a new question with a fresh key.
final class CoachSendRetryTests: XCTestCase {
    private let pending = PendingChatSend(
        clientTurnId: "key1",
        turnId: "local-key1",
        text: "Why is AAPL flagged?"
    )

    func testAnUneditedRetryReusesThePendingKey() {
        XCTAssertEqual(
            ChatSendRetry.clientTurnId(pending: pending, draftText: "Why is AAPL flagged?", fresh: "fresh-key"),
            "key1"
        )
    }

    func testAnEditedDraftIsANewQuestion() {
        XCTAssertEqual(
            ChatSendRetry.clientTurnId(pending: pending, draftText: "And what about MSFT?", fresh: "fresh-key"),
            "fresh-key"
        )
    }

    func testNothingPendingTakesTheFreshKey() {
        XCTAssertEqual(
            ChatSendRetry.clientTurnId(pending: nil, draftText: "Why is AAPL flagged?", fresh: "fresh-key"),
            "fresh-key"
        )
    }

    func testOnlyAResponseBearingFailureAnswersDelivery() {
        XCTAssertEqual(ChatSendDelivery.after(error: MobileAPIError.serverError(statusCode: 500, message: "later")), .answered)
        XCTAssertEqual(ChatSendDelivery.after(error: MobileAPIError.unauthorized(statusCode: 401)), .answered)
        XCTAssertEqual(
            ChatSendDelivery.after(error: MobileAPIError.decoding(DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "bad")))),
            .answered
        )
        XCTAssertEqual(ChatSendDelivery.after(error: MobileAPIError.network(URLError(.timedOut))), .unknown)
        XCTAssertEqual(ChatSendDelivery.after(error: URLError(.networkConnectionLost)), .unknown)
        XCTAssertEqual(ChatSendDelivery.after(error: CancellationError()), .unknown)
    }

    /// ST-4730 review: client-side failures that never reach the wire are definitive — the
    /// question was never asked, so a fresh send is safe and no key is retained.
    /// (`dataNotFound` is a CFNetwork result code, not a URLError.Code — it cannot be
    /// constructed here and was dropped with the round-three fix's compile correction.)
    func testConnectFailuresBeforeTheWireAreNeverSent() {
        XCTAssertEqual(ChatSendDelivery.after(error: URLError(.cannotConnectToHost)), .neverSent)
        XCTAssertEqual(ChatSendDelivery.after(error: URLError(.notConnectedToInternet)), .neverSent)
        XCTAssertEqual(
            ChatSendDelivery.after(error: MobileAPIError.network(URLError(.cannotConnectToHost))),
            .neverSent
        )
        // Genuinely ambiguous transport failures keep the unknown-delivery retention.
        XCTAssertEqual(ChatSendDelivery.after(error: URLError(.timedOut)), .unknown)
        XCTAssertEqual(ChatSendDelivery.after(error: MobileAPIError.network(URLError(.networkConnectionLost))), .unknown)
    }
}
