import XCTest
@testable import SocraticTrade

final class SentryTelemetryTests: XCTestCase {
    // ST-3118: the Sentry environment must follow the build, never a hardcoded
    // "production" — simulator/DEBUG runs and TestFlight betas were filed as
    // production incidents.

    func testDebugBuildsReportDevelopment() {
        XCTAssertEqual(SentryTelemetry.environment(isDebug: true, receiptFilename: "receipt"), "development")
        XCTAssertEqual(SentryTelemetry.environment(isDebug: true, receiptFilename: "sandboxReceipt"), "development")
        XCTAssertEqual(SentryTelemetry.environment(isDebug: true, receiptFilename: nil), "development")
    }

    func testSandboxReceiptReportsTestflight() {
        XCTAssertEqual(SentryTelemetry.environment(isDebug: false, receiptFilename: "sandboxReceipt"), "testflight")
    }

    func testReleaseBuildsWithoutSandboxReceiptReportProduction() {
        XCTAssertEqual(SentryTelemetry.environment(isDebug: false, receiptFilename: "receipt"), "production")
        XCTAssertEqual(SentryTelemetry.environment(isDebug: false, receiptFilename: nil), "production")
    }

    func testCurrentEnvironmentMatchesBuildConfiguration() {
        #if DEBUG
        XCTAssertEqual(SentryTelemetry.currentEnvironment, "development")
        #else
        XCTAssertNotEqual(SentryTelemetry.currentEnvironment, "development")
        #endif
    }
}
