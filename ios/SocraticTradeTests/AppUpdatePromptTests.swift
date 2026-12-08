import XCTest
@testable import SocraticTrade

final class AppUpdatePromptTests: XCTestCase {
    private let dealDexAppleId = 6_802_474_288

    func testEvaluateReadsAppleIdAndVersionFromManifestForLiveDealDex() {
        let config = AppUpdatePrompt.Config(
            bundleId: "net.dealdex",
            appleId: nil,
            manifestURL: AppUpdatePrompt.defaultManifestURL,
            currentMarketingVersion: "1.0.1",
            currentBuild: "1"
        )
        let manifest = AppUpdatePrompt.ManifestFile(apps: [
            "net.dealdex": AppUpdatePrompt.ManifestApp(
                marketingVersion: "1.0.2",
                build: "202608230250",
                appleId: dealDexAppleId,
                testFlightURL: nil,
                appStoreURL: nil
            ),
            "online.dealdex": AppUpdatePrompt.ManifestApp(
                marketingVersion: "9.9.9",
                build: "1",
                appleId: 1,
                testFlightURL: nil,
                appStoreURL: nil
            )
        ])

        let offer = AppUpdatePrompt.evaluate(
            config: config,
            channel: .testFlight,
            manifest: manifest,
            lookup: nil
        )

        XCTAssertEqual(offer?.latestVersion, "1.0.2")
        XCTAssertEqual(offer?.currentVersion, "1.0.1")
        XCTAssertEqual(offer?.channel, .testFlight)
        XCTAssertEqual(
            offer?.storeURL.absoluteString,
            "itms-beta://beta.itunes.apple.com/v1/app/\(dealDexAppleId)"
        )
    }

    func testEvaluateDoesNotTreatStaleDealDexBundleAsTheInstalledApp() {
        let config = AppUpdatePrompt.Config(
            bundleId: "net.dealdex",
            appleId: nil,
            manifestURL: AppUpdatePrompt.defaultManifestURL,
            currentMarketingVersion: "1.0.2",
            currentBuild: "202608230250"
        )
        let manifest = AppUpdatePrompt.ManifestFile(apps: [
            "online.dealdex": AppUpdatePrompt.ManifestApp(
                marketingVersion: "9.9.9",
                build: "1",
                appleId: 1,
                testFlightURL: nil,
                appStoreURL: nil
            )
        ])

        let offer = AppUpdatePrompt.evaluate(
            config: config,
            channel: .testFlight,
            manifest: manifest,
            lookup: nil
        )

        XCTAssertNil(offer)
    }

    func testEvaluateRequiresAnAppleIdFromManifestLookupOrPlist() {
        let config = AppUpdatePrompt.Config(
            bundleId: "net.dealdex",
            appleId: nil,
            manifestURL: AppUpdatePrompt.defaultManifestURL,
            currentMarketingVersion: "1.0.0",
            currentBuild: "1"
        )
        let manifest = AppUpdatePrompt.ManifestFile(apps: [
            "net.dealdex": AppUpdatePrompt.ManifestApp(
                marketingVersion: "1.0.2",
                build: "202608230250",
                appleId: nil,
                testFlightURL: nil,
                appStoreURL: nil
            )
        ])

        let offer = AppUpdatePrompt.evaluate(
            config: config,
            channel: .testFlight,
            manifest: manifest,
            lookup: nil
        )

        XCTAssertNil(offer)
    }

    func testTestFlightDismissalSkipsOnlyTheOfferedBuild() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let bundleId = "com.socratictrade.ios"
        let config = AppUpdatePrompt.Config(
            bundleId: bundleId, appleId: 6_815_511_597, manifestURL: AppUpdatePrompt.defaultManifestURL,
            currentMarketingVersion: "0.1.0", currentBuild: "202612051629"
        )
        func evaluate(_ build: String) -> AppUpdatePrompt.Offer? {
            let entry = AppUpdatePrompt.ManifestApp(
                marketingVersion: "0.1.0", build: build, appleId: nil, testFlightURL: nil, appStoreURL: nil
            )
            return AppUpdatePrompt.evaluate(
                config: config, channel: .testFlight, manifest: .init(apps: [bundleId: entry]),
                lookup: nil, defaults: defaults
            )
        }

        AppUpdatePrompt.rememberSkip(version: "0.1.0", bundleId: bundleId, defaults: defaults)
        let offer = try XCTUnwrap(evaluate("202612071016"))
        XCTAssertEqual(offer.latestBuild, "202612071016")
        AppUpdatePrompt.rememberSkip(offer: offer, bundleId: bundleId, defaults: defaults)
        XCTAssertNil(evaluate("202612071016"))
        XCTAssertEqual(evaluate("202612071745")?.latestBuild, "202612071745")
    }

    func testAppStoreDismissalStillSkipsTheMarketingVersion() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let bundleId = "com.socratictrade.ios"
        let config = AppUpdatePrompt.Config(
            bundleId: bundleId, appleId: 6_815_511_597, manifestURL: AppUpdatePrompt.defaultManifestURL,
            currentMarketingVersion: "0.1.0", currentBuild: "202612051629"
        )
        func evaluate(_ version: String, _ build: String) -> AppUpdatePrompt.Offer? {
            let entry = AppUpdatePrompt.ManifestApp(
                marketingVersion: version, build: build, appleId: nil, testFlightURL: nil, appStoreURL: nil
            )
            return AppUpdatePrompt.evaluate(
                config: config, channel: .appStore, manifest: .init(apps: [bundleId: entry]),
                lookup: nil, defaults: defaults
            )
        }

        let offer = try XCTUnwrap(evaluate("0.1.1", "202612071016"))
        XCTAssertNil(offer.latestBuild)
        AppUpdatePrompt.rememberSkip(offer: offer, bundleId: bundleId, defaults: defaults)
        XCTAssertNil(evaluate("0.1.1", "202612071745"))
        XCTAssertNotNil(evaluate("0.1.2", "202612071745"))
    }

    func testVersionEqualityIgnoresTrailingZeroSegments() {
        XCTAssertEqual(AppUpdatePrompt.Version("1.0"), AppUpdatePrompt.Version("1.0.0"))
        XCTAssertTrue(AppUpdatePrompt.Version("1.0.2") > AppUpdatePrompt.Version("1.0.1"))
    }
}
