import Foundation
import XCTest
@testable import SocraticTrade

final class SettingsSurfaceClientTests: XCTestCase {
    // MARK: - Profile payloads

    func testProfileCreateBodyTrimsAndOnlySendsName() {
        let body = SettingsSurfacePayloads.profileCreateBody(name: "  Momentum Core  ")
        XCTAssertEqual(body.count, 1)
        XCTAssertEqual(body["name"] as? String, "Momentum Core")
    }

    func testProfileCopyBodyIsStrictSingleKey() {
        let body = SettingsSurfacePayloads.profileCopyBody(connectedAccountId: "acct-1")
        XCTAssertEqual(body.count, 1)
        XCTAssertEqual(body["connectedAccountId"] as? String, "acct-1")
    }

    func testImportSettingsBodyNamesTheSource() {
        let body = SettingsSurfacePayloads.importSettingsBody(sourceConnectedAccountId: "acct-2")
        XCTAssertEqual(body["sourceConnectedAccountId"] as? String, "acct-2")
    }

    func testProfileDecodingToleratesMissingOptionalFields() throws {
        let fixture = #"{"id":"p1","name":"Core","active":true}"#
        let profile = try JSONDecoder().decode(StrategyProfileItem.self, from: Data(fixture.utf8))
        XCTAssertEqual(profile.id, "p1")
        XCTAssertTrue(profile.active)
        XCTAssertNil(profile.prompt)
    }

    // MARK: - Proxy payload

    func testProxyBodyOmitsPasswordWhenNotTyped() {
        let body = SettingsSurfacePayloads.proxyBody(
            enabled: true, protocolName: "http", host: " proxy.example.com ",
            port: 8080, username: " user ", password: nil, failureMode: "fail_soft"
        )
        XCTAssertEqual(body["host"] as? String, "proxy.example.com")
        XCTAssertEqual(body["port"] as? Int, 8080)
        XCTAssertEqual(body["username"] as? String, "user")
        XCTAssertNil(body["password"], "an omitted password keeps the stored one server-side")
    }

    func testProxyBodySendsPasswordOnlyWhenTypedAndNullsMissingPort() {
        let body = SettingsSurfacePayloads.proxyBody(
            enabled: false, protocolName: "https", host: "10.0.0.2",
            port: nil, username: "  ", password: "s3cret", failureMode: "fail_closed"
        )
        XCTAssertEqual(body["password"] as? String, "s3cret")
        XCTAssertTrue(body["port"] is NSNull)
        XCTAssertNil(body["username"], "a blank username is omitted, not sent empty")
    }

    func testProxySettingsDecodingNeverCarriesAPassword() throws {
        let fixture = #"{"ok":true,"settings":{"enabled":true,"protocol":"http","host":"proxy.example.com","port":8080,"username":"user","hasPassword":true,"failureMode":"fail_soft","updatedAt":"2026-12-14T00:00:00Z"},"effective":{"source":"user","failureMode":"fail_soft","proxyHost":"proxy.example.com:8080"},"excludedServices":["alpaca"]}"#
        let response = try JSONDecoder().decode(ProxySettingsResponse.self, from: Data(fixture.utf8))
        XCTAssertEqual(response.settings?.displayHost, "proxy.example.com:8080")
        XCTAssertEqual(response.settings?.hasPassword, true)
        XCTAssertEqual(response.effective?.proxyHost, "proxy.example.com:8080")
    }

    // MARK: - Bulk approve

    func testBulkApproveBodyWithoutConfirmation() {
        let body = SettingsSurfacePayloads.bulkApproveBody(proposalIds: ["a", "b"], liveConfirmationTypedText: nil)
        XCTAssertEqual(body["proposalIds"] as? [String], ["a", "b"])
        XCTAssertNil(body["liveConfirmation"])
    }

    func testBulkApproveBodyWithConfirmation() {
        let body = SettingsSurfacePayloads.bulkApproveBody(
            proposalIds: ["a", "b"],
            liveConfirmationTypedText: "APPROVE 2 LIVE ORDERS"
        )
        let confirmation = body["liveConfirmation"] as? [String: Any]
        XCTAssertEqual(confirmation?["typedText"] as? String, "APPROVE 2 LIVE ORDERS")
    }

    func testBulkLiveConfirmationTextMirrorsTheServer() {
        XCTAssertNil(SettingsSurfacePayloads.bulkLiveConfirmationText(liveCount: 0, singleLiveSymbol: nil))
        XCTAssertEqual(
            SettingsSurfacePayloads.bulkLiveConfirmationText(liveCount: 1, singleLiveSymbol: "aapl"),
            "APPROVE LIVE AAPL"
        )
        XCTAssertEqual(
            SettingsSurfacePayloads.bulkLiveConfirmationText(liveCount: 3, singleLiveSymbol: nil),
            "APPROVE 3 LIVE ORDERS"
        )
    }

    func testBulkApproveResponseDecoding() throws {
        let fixture = #"{"results":[{"proposalId":"a","symbol":"AAPL","status":"filled","outcome":"placed","reasons":[]},{"proposalId":"b","symbol":"MSFT","status":"error","outcome":"blocked","reasons":["stopped"]}]}"#
        let response = try JSONDecoder().decode(BulkApproveResponse.self, from: Data(fixture.utf8))
        XCTAssertEqual(response.results.count, 2)
        XCTAssertEqual(response.results.first?.outcome, "placed")
        XCTAssertEqual(response.results.last?.reasons, ["stopped"])
    }

    // MARK: - Overlay payload

    func testOverlayBodyDefaultsRegimesToAny() {
        let body = SettingsSurfacePayloads.overlayBody(
            name: " Calm ", instructions: "Stay small.", marketRegimes: [], priority: nil, enabled: true
        )
        XCTAssertEqual(body["name"] as? String, "Calm")
        XCTAssertEqual(body["marketRegimes"] as? [String], ["any"])
        XCTAssertNil(body["priority"])
    }

    func testOverlayBodyKeepsChosenRegimesAndPriority() {
        let body = SettingsSurfacePayloads.overlayBody(
            name: "Storm", instructions: "Hedge.", marketRegimes: ["crisis", "risk-off"], priority: 5, enabled: false
        )
        XCTAssertEqual(body["marketRegimes"] as? [String], ["crisis", "risk-off"])
        XCTAssertEqual(body["priority"] as? Int, 5)
        XCTAssertEqual(body["enabled"] as? Bool, false)
    }

    func testOverlayDecodingToleratesMissingFields() throws {
        let fixture = #"{"overlay":{"id":"o1","name":"Calm","instructions":"Stay small."}}"#
        let response = try JSONDecoder().decode(OverlayResponse.self, from: Data(fixture.utf8))
        XCTAssertEqual(response.overlay.marketRegimes, ["any"])
        XCTAssertEqual(response.overlay.priority, 100)
        XCTAssertTrue(response.overlay.enabled)
    }

    // MARK: - Mutes, sharing, sessions

    func testAlertConditionKeyMirrorsTheServerJoin() {
        XCTAssertEqual(
            SettingsSurfacePayloads.alertConditionKey(type: "run_failed", connectedAccountId: "acct-1", title: "Run failed"),
            "run_failed acct-1 Run failed"
        )
        XCTAssertEqual(
            SettingsSurfacePayloads.alertConditionKey(type: "fill", connectedAccountId: nil, title: "Filled"),
            "fill  Filled"
        )
    }

    func testMuteBody() {
        let body = SettingsSurfacePayloads.muteBody(key: "k", mute: true)
        XCTAssertEqual(body["key"] as? String, "k")
        XCTAssertEqual(body["mute"] as? Bool, true)
    }

    func testSharingPrefsDefaultToIncluded() throws {
        let prefs = try JSONDecoder().decode(LearnedContextSharingPrefs.self, from: Data("{}".utf8))
        XCTAssertTrue(prefs.includeShared)
        XCTAssertTrue(prefs.contributeShared)
    }

    func testRevokeAllDecoding() throws {
        let result = try JSONDecoder().decode(RevokeAllSessionsResult.self, from: Data(#"{"ok":true,"revoked":4}"#.utf8))
        XCTAssertTrue(result.ok)
        XCTAssertEqual(result.revoked, 4)
    }

    func testPendingLessonDecoding() throws {
        let fixture = #"{"id":"l1","subject":"Avoid chasing","value":"Wait for the retest.","symbol":"nvda","riskTier":"risk","status":"pending"}"#
        let lesson = try JSONDecoder().decode(PendingLearnedContextItem.self, from: Data(fixture.utf8))
        XCTAssertEqual(lesson.subject, "Avoid chasing")
        XCTAssertEqual(lesson.riskTier, "risk")
    }
}
