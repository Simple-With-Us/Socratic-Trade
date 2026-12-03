import XCTest
@testable import SocraticTrade

final class SentryTelemetryTests: XCTestCase {
    // ST-3118: the Sentry environment must follow the build, never a hardcoded
    // "production" — simulator/DEBUG runs and TestFlight betas were filed as
    // production incidents.

    func testDebugAndSimulatorBuildsReportDevelopment() {
        XCTAssertEqual(SentryTelemetry.environment(isDebug: true, isSimulator: false, receiptFilename: "receipt", receiptExists: true), "development")
        XCTAssertEqual(SentryTelemetry.environment(isDebug: true, isSimulator: false, receiptFilename: "sandboxReceipt", receiptExists: true), "development")
        XCTAssertEqual(SentryTelemetry.environment(isDebug: false, isSimulator: true, receiptFilename: "sandboxReceipt", receiptExists: false), "development")
        XCTAssertEqual(SentryTelemetry.environment(isDebug: false, isSimulator: true, receiptFilename: nil, receiptExists: false), "development")
    }

    func testSandboxReceiptReportsTestflight() {
        XCTAssertEqual(SentryTelemetry.environment(isDebug: false, isSimulator: false, receiptFilename: "sandboxReceipt", receiptExists: true), "testflight")
    }

    func testStoreReceiptReportsProduction() {
        XCTAssertEqual(SentryTelemetry.environment(isDebug: false, isSimulator: false, receiptFilename: "receipt", receiptExists: true), "production")
    }

    func testMissingReceiptIsNotProduction() {
        // An unsigned or ad-hoc release install has no receipt file on disk; a
        // store install always carries one, so absence must not fail open to
        // production.
        XCTAssertEqual(SentryTelemetry.environment(isDebug: false, isSimulator: false, receiptFilename: "receipt", receiptExists: false), "development")
        XCTAssertEqual(SentryTelemetry.environment(isDebug: false, isSimulator: false, receiptFilename: nil, receiptExists: false), "development")
    }

    func testCurrentEnvironmentMatchesBuildConfiguration() {
        #if DEBUG
        XCTAssertEqual(SentryTelemetry.currentEnvironment, "development")
        #elseif targetEnvironment(simulator)
        XCTAssertEqual(SentryTelemetry.currentEnvironment, "development")
        #else
        XCTAssertTrue(["testflight", "production"].contains(SentryTelemetry.currentEnvironment))
        #endif
    }
}
