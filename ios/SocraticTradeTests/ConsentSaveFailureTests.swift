import XCTest
@testable import SocraticTrade

/// ST-4730 (IOS-03): a consent save that did not land leaves `needsAppConsent` true and the
/// store's error set — the words the consent cover now shows instead of failing silently.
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
    func testAFailedConsentSaveKeepsTheCoverAndSetsTheError() async throws {
        let json = #"""
        {"readiness":{"hasAccount":true,"hasUniverse":true,"systemState":"active","strategyAuthority":"decide","needsAppConsent":true,"commandBacklog":{"queued":0,"running":0}},
         "policy":{"systemState":"active","strategyAuthority":"decide"}}
        """#
        let snapshot = try JSONDecoder().decode(MobileSnapshot.self, from: Data(json.utf8))
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ConsentStubURLProtocol.self]
        ConsentStubURLProtocol.handler = { _ in
            (400, Data(#"{"error":"Saving did not land"}"#.utf8))
        }
        defer { ConsentStubURLProtocol.handler = nil }
        let client = MobileAPIClient(
            baseURL: URL(string: "https://socratictrade.com")!,
            session: URLSession(configuration: configuration)
        )
        let store = MobileStore(client: client, previewSnapshot: snapshot)

        XCTAssertTrue(store.needsAppConsent)
        await store.acceptAppConsent()

        XCTAssertNotNil(store.error)
        XCTAssertEqual(store.error, "Saving did not land")
        XCTAssertTrue(store.needsAppConsent)
    }

    /// ST-4730 review: a second, identical failure sets store.error again — the contract the
    /// consent cover reads after each attempt relies on, since onChange cannot fire on a
    /// repeated value.
    @MainActor
    func testARepeatedIdenticalConsentFailureKeepsSettingTheError() async throws {
        let json = #"""
        {"readiness":{"hasAccount":true,"hasUniverse":true,"systemState":"active","strategyAuthority":"decide","needsAppConsent":true,"commandBacklog":{"queued":0,"running":0}},
         "policy":{"systemState":"active","strategyAuthority":"decide"}}
        """#
        let snapshot = try JSONDecoder().decode(MobileSnapshot.self, from: Data(json.utf8))
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ConsentStubURLProtocol.self]
        ConsentStubURLProtocol.handler = { _ in
            (400, Data(#"{"error":"Saving did not land"}"#.utf8))
        }
        defer { ConsentStubURLProtocol.handler = nil }
        let client = MobileAPIClient(
            baseURL: URL(string: "https://socratictrade.com")!,
            session: URLSession(configuration: configuration)
        )
        let store = MobileStore(client: client, previewSnapshot: snapshot)

        await store.acceptAppConsent()
        await store.acceptAppConsent()

        XCTAssertEqual(store.error, "Saving did not land")
        XCTAssertTrue(store.needsAppConsent)
    }
}
