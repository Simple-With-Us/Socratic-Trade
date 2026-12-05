import Observation
import XCTest
@testable import SocraticTrade

/// ST-4730 (IOS-03): a consent save that did not land leaves `needsAppConsent` true and the
/// store's consent outlet set — the words the consent cover now shows instead of failing
/// silently.  ST-4730 review: the outlet is the consent save's own failure wording, so a
/// failed post-consent reload or a stale unrelated store error never appears on the cover.
private final class ConsentStubURLProtocol: URLProtocol {
    static var handler: ((URLRequest) throws -> (Int, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        do {
            let (status, data) = try handler(request)
            let response = HTTPURLResponse(
                url: request.url ?? URL(string: "https://socratictrade.com")!,
                statusCode: status,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

final class ConsentSaveFailureTests: XCTestCase {
    @MainActor
    private func failingStore(message: String) throws -> MobileStore {
        let json = #"""
        {"readiness":{"hasAccount":true,"hasUniverse":true,"systemState":"active","strategyAuthority":"decide","needsAppConsent":true,"commandBacklog":{"queued":0,"running":0}},
         "policy":{"systemState":"active","strategyAuthority":"decide"}}
        """#
        let snapshot = try JSONDecoder().decode(MobileSnapshot.self, from: Data(json.utf8))
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ConsentStubURLProtocol.self]
        let body = Data("{\"error\":\"\(message)\"}".utf8)
        ConsentStubURLProtocol.handler = { _ in (400, body) }
        let client = MobileAPIClient(
            baseURL: URL(string: "https://socratictrade.com")!,
            session: URLSession(configuration: configuration)
        )
        return MobileStore(client: client, previewSnapshot: snapshot)
    }

    @MainActor
    func testAFailedConsentSaveKeepsTheCoverAndSetsTheError() async throws {
        let store = try failingStore(message: "Saving did not land")
        defer { ConsentStubURLProtocol.handler = nil }

        XCTAssertTrue(store.needsAppConsent)
        await store.acceptAppConsent()

        XCTAssertNotNil(store.error)
        XCTAssertEqual(store.error, "Saving did not land")
        XCTAssertEqual(store.consentError, "Saving did not land")
        XCTAssertTrue(store.needsAppConsent)
    }

    /// ST-4730 review: a second, identical failure re-emits the consent outlet — the attempt
    /// clears it first, so the nil→message transition happens twice.  Asserted through the
    /// observation pipeline, because SwiftUI's onChange never fires on a repeated value and a
    /// final-value check could not tell one failure from a stale leftover.
    @MainActor
    func testARepeatedIdenticalConsentFailureEmitsTheConsentErrorTwice() async throws {
        let store = try failingStore(message: "Saving did not land")
        defer { ConsentStubURLProtocol.handler = nil }

        // withObservationTracking fires on every write to the tracked property, equal value
        // or not, and is one-shot per registration — the same contract TabPreferencesTests
        // pins for the shell's stores.
        var emissions = 0
        func observeConsentError() {
            withObservationTracking {
                _ = store.consentError
            } onChange: {
                emissions += 1
            }
        }
        observeConsentError()

        await store.acceptAppConsent()
        observeConsentError()
        await store.acceptAppConsent()

        XCTAssertEqual(emissions.count, 2)
        XCTAssertEqual(store.consentError, "Saving did not land")
        XCTAssertEqual(store.error, "Saving did not land")
        XCTAssertTrue(store.needsAppConsent)
    }
}
