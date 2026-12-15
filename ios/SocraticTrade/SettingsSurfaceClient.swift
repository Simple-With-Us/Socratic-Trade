import Foundation

/// Native surfaces over the ordinary web API routes (Table C/D settings parity).
///
/// `MobileAPIClient`'s generic helpers (`get`, `sendJSON`, `request`,
/// `successfulResponseData`) are `private`, which in Swift scopes them to that
/// file — an extension in another file cannot call them.  This extension
/// therefore mirrors the same request-building pattern over the client's
/// internal `baseURL` and `session` (the pattern `symbolQuote` already uses)
/// and replicates `requireSuccess` / `serverMessage` semantics, including the
/// `MobileAPIError` cases views already present.  What it does NOT inherit is
/// the private transient-gateway retry loop, so these calls make one attempt.
///
/// Credential rule: no model in this file has a field that can hold a proxy
/// password or any other secret value.  The proxy GET returns a masked view
/// (`hasPassword` only) and the write body carries a password only when the
/// user typed a new one into the settings form.

// MARK: - Payload models

struct StrategyProfileItem: Decodable, Identifiable, Equatable {
    let id: String
    let name: String
    let prompt: String?
    let active: Bool
    let createdAt: String?
    let updatedAt: String?

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        name = (try? values.decodeIfPresent(String.self, forKey: .name)) ?? "Untitled profile"
        prompt = try? values.decodeIfPresent(String.self, forKey: .prompt) ?? nil
        active = (try? values.decodeIfPresent(Bool.self, forKey: .active)) ?? false
        createdAt = try? values.decodeIfPresent(String.self, forKey: .createdAt) ?? nil
        updatedAt = try? values.decodeIfPresent(String.self, forKey: .updatedAt) ?? nil
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, prompt, active, createdAt, updatedAt
    }
}

/// POST /api/profiles/[id]/copy answers with the applied profile/account pair.
struct ProfileApplyResult: Decodable, Equatable {
    let profileId: String?
    let connectedAccountId: String?
}

struct ImportAccountSettingsResult: Decodable, Equatable {
    let ok: Bool
}

/// Masked proxy settings as the API returns them — the server never returns
/// the stored password.  (Named DTO, not View: ProxySettingsView is the
/// SwiftUI settings screen.)
struct ProxySettingsDTO: Decodable, Equatable {
    let enabled: Bool
    let `protocol`: String
    let host: String
    let port: Int?
    let username: String?
    let hasPassword: Bool
    let failureMode: String
    let updatedAt: String?

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        enabled = (try? values.decodeIfPresent(Bool.self, forKey: .enabled)) ?? false
        `protocol` = (try? values.decodeIfPresent(String.self, forKey: .protocol)) ?? "http"
        host = (try? values.decodeIfPresent(String.self, forKey: .host)) ?? ""
        port = try? values.decodeIfPresent(Int.self, forKey: .port) ?? nil
        username = try? values.decodeIfPresent(String.self, forKey: .username) ?? nil
        hasPassword = (try? values.decodeIfPresent(Bool.self, forKey: .hasPassword)) ?? false
        failureMode = (try? values.decodeIfPresent(String.self, forKey: .failureMode)) ?? "fail_soft"
        updatedAt = try? values.decodeIfPresent(String.self, forKey: .updatedAt) ?? nil
    }

    private enum CodingKeys: String, CodingKey {
        case enabled, `protocol`, host, port, username, hasPassword, failureMode, updatedAt
    }

    /// Host[:port] only — safe to display because the view never carries credentials.
    var displayHost: String {
        if let port { return "\(host):\(port)" }
        return host
    }
}

struct ProxyEffective: Decodable, Equatable {
    let source: String?
    let failureMode: String?
    /// Host[:port] only, already stripped of credentials server-side.
    let proxyHost: String?
}

struct ProxySettingsResponse: Decodable, Equatable {
    let ok: Bool?
    let settings: ProxySettingsDTO?
    let effective: ProxyEffective?
    let excludedServices: [String]?
}

struct ProxyTestResult: Decodable, Equatable {
    let ok: Bool
    let status: Int?
    let latencyMs: Int?
    let source: String?
    let failureMode: String?
    let proxyHost: String?
    let egressIp: String?
    let error: String?
}

struct LearnedContextSharingPrefs: Decodable, Equatable {
    let includeShared: Bool
    let contributeShared: Bool

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        includeShared = (try? values.decodeIfPresent(Bool.self, forKey: .includeShared)) ?? true
        contributeShared = (try? values.decodeIfPresent(Bool.self, forKey: .contributeShared)) ?? true
    }

    init(includeShared: Bool, contributeShared: Bool) {
        self.includeShared = includeShared
        self.contributeShared = contributeShared
    }

    private enum CodingKeys: String, CodingKey { case includeShared, contributeShared }
}

struct PendingLearnedContextItem: Decodable, Identifiable, Equatable {
    let id: String
    let subject: String
    let value: String
    let symbol: String?
    let kind: String?
    let riskTier: String?
    let source: String?
    let classifierReason: String?
    let createdAt: String?
    let status: String?

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        subject = (try? values.decodeIfPresent(String.self, forKey: .subject)) ?? ""
        value = (try? values.decodeIfPresent(String.self, forKey: .value)) ?? ""
        symbol = try? values.decodeIfPresent(String.self, forKey: .symbol) ?? nil
        kind = try? values.decodeIfPresent(String.self, forKey: .kind) ?? nil
        riskTier = try? values.decodeIfPresent(String.self, forKey: .riskTier) ?? nil
        source = try? values.decodeIfPresent(String.self, forKey: .source) ?? nil
        classifierReason = try? values.decodeIfPresent(String.self, forKey: .classifierReason) ?? nil
        createdAt = try? values.decodeIfPresent(String.self, forKey: .createdAt) ?? nil
        status = try? values.decodeIfPresent(String.self, forKey: .status) ?? nil
    }

    private enum CodingKeys: String, CodingKey {
        case id, subject, value, symbol, kind, riskTier, source, classifierReason, createdAt, status
    }
}

struct PendingLessonActionResult: Decodable, Equatable {
    let status: String
    let tier: String?
}

struct RevokeAllSessionsResult: Decodable, Equatable {
    let ok: Bool
    let revoked: Int

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? values.decodeIfPresent(Bool.self, forKey: .ok)) ?? false
        revoked = (try? values.decodeIfPresent(Int.self, forKey: .revoked)) ?? 0
    }

    private enum CodingKeys: String, CodingKey { case ok, revoked }
}

struct BulkApproveResultItem: Decodable, Equatable {
    let proposalId: String
    let symbol: String?
    let status: String?
    let outcome: String?
    let reasons: [String]?
}

struct BulkApproveResponse: Decodable, Equatable {
    let results: [BulkApproveResultItem]
}

/// POST /api/socratic/framework/review — the refreshed proposal list is large
/// and already rendered elsewhere, so only the summary is decoded here.
struct FrameworkReviewResponse: Decodable, Equatable {
    let reviewed: Int
    let skippedReason: String?
    let model: String?

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        reviewed = (try? values.decodeIfPresent(Int.self, forKey: .reviewed)) ?? 0
        skippedReason = try? values.decodeIfPresent(String.self, forKey: .skippedReason) ?? nil
        model = try? values.decodeIfPresent(String.self, forKey: .model) ?? nil
    }

    private enum CodingKeys: String, CodingKey { case reviewed, skippedReason, model }
}

struct NotificationMutesResponse: Decodable, Equatable {
    /// conditionKey → mutedUntil ISO timestamp.
    let mutes: [String: String]
}

struct TuningDryRunResponse: Decodable, Equatable {
    struct Decision: Decodable, Equatable {
        let wouldApply: Bool
        let reason: String?

        init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            wouldApply = (try? values.decodeIfPresent(Bool.self, forKey: .wouldApply)) ?? false
            reason = try? values.decodeIfPresent(String.self, forKey: .reason) ?? nil
        }

        private enum CodingKeys: String, CodingKey { case wouldApply, reason }
    }

    let ok: Bool?
    let dryRun: Bool?
    let decision: Decision?
    let note: String?
}

struct StrategyOverlayItem: Decodable, Identifiable, Equatable {
    let id: String
    let name: String
    let marketRegimes: [String]
    let instructions: String
    let priority: Int
    let enabled: Bool
    let createdAt: String?
    let updatedAt: String?

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        name = (try? values.decodeIfPresent(String.self, forKey: .name)) ?? "Untitled overlay"
        marketRegimes = (try? values.decodeIfPresent([String].self, forKey: .marketRegimes)) ?? ["any"]
        instructions = (try? values.decodeIfPresent(String.self, forKey: .instructions)) ?? ""
        priority = (try? values.decodeIfPresent(Int.self, forKey: .priority)) ?? 100
        enabled = (try? values.decodeIfPresent(Bool.self, forKey: .enabled)) ?? true
        createdAt = try? values.decodeIfPresent(String.self, forKey: .createdAt) ?? nil
        updatedAt = try? values.decodeIfPresent(String.self, forKey: .updatedAt) ?? nil
    }

    init(id: String, name: String, marketRegimes: [String], instructions: String, priority: Int, enabled: Bool) {
        self.id = id
        self.name = name
        self.marketRegimes = marketRegimes
        self.instructions = instructions
        self.priority = priority
        self.enabled = enabled
        self.createdAt = nil
        self.updatedAt = nil
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, marketRegimes, instructions, priority, enabled, createdAt, updatedAt
    }
}

struct OverlaysListResponse: Decodable, Equatable {
    let overlays: [StrategyOverlayItem]
    let seeded: Bool?
}

struct OverlayResponse: Decodable, Equatable {
    let overlay: StrategyOverlayItem
}

struct OverlayDeleteResponse: Decodable, Equatable {
    let ok: Bool?
}

/// The current notification webhook URL, read from the full policy the app
/// already fetches (`GET /api/policy` → `notificationSettings.webhookUrl`).
struct NotificationWebhookPolicy: Decodable, Equatable {
    struct NotificationSettings: Decodable, Equatable {
        let webhookUrl: String?
    }

    let notificationSettings: NotificationSettings?
}

// MARK: - Request body builders (pure, unit-tested)

enum SettingsSurfacePayloads {
    /// POST /api/profiles — the create envelope is strict: name/prompt/policy/active only.
    static func profileCreateBody(name: String) -> [String: Any] {
        ["name": name.trimmingCharacters(in: .whitespacesAndNewlines)]
    }

    /// PUT /api/profiles/[id] — name and prompt are the fields this surface edits.
    static func profileUpdateBody(name: String?, prompt: String?) -> [String: Any] {
        var body: [String: Any] = [:]
        if let name { body["name"] = name.trimmingCharacters(in: .whitespacesAndNewlines) }
        if let prompt { body["prompt"] = prompt }
        return body
    }

    /// POST /api/profiles/[id]/copy — strict body: exactly one key.
    static func profileCopyBody(connectedAccountId: String) -> [String: Any] {
        ["connectedAccountId": connectedAccountId]
    }

    /// POST /api/connected-accounts/[id]/import-settings — [id] is the target,
    /// the body names the source account.
    static func importSettingsBody(sourceConnectedAccountId: String) -> [String: Any] {
        ["sourceConnectedAccountId": sourceConnectedAccountId]
    }

    /// PUT /api/settings/proxy.  A nil password omits the key, which keeps the
    /// stored password server-side; a blank username omits the key entirely.
    /// The password value is never logged or persisted by this builder.
    static func proxyBody(
        enabled: Bool,
        protocolName: String,
        host: String,
        port: Int?,
        username: String?,
        password: String?,
        failureMode: String
    ) -> [String: Any] {
        var body: [String: Any] = [
            "enabled": enabled,
            "protocol": protocolName,
            "host": host.trimmingCharacters(in: .whitespacesAndNewlines),
            "failureMode": failureMode
        ]
        if let port {
            body["port"] = port
        } else {
            body["port"] = NSNull()
        }
        if let username, !username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["username"] = username.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if let password, !password.isEmpty {
            body["password"] = password
        }
        return body
    }

    /// PUT /api/learned-context/sharing — one or both flags.
    static func sharingBody(includeShared: Bool?, contributeShared: Bool?) -> [String: Any] {
        var body: [String: Any] = [:]
        if let includeShared { body["includeShared"] = includeShared }
        if let contributeShared { body["contributeShared"] = contributeShared }
        return body
    }

    /// POST /api/proposals/bulk-approve.  `liveConfirmation.typedText` is only
    /// sent when the user typed the batch phrase the route expects
    /// ("APPROVE <n> LIVE ORDERS", or "APPROVE LIVE <SYMBOL>" for one live row).
    static func bulkApproveBody(proposalIds: [String], liveConfirmationTypedText: String?) -> [String: Any] {
        var body: [String: Any] = ["proposalIds": proposalIds]
        if let liveConfirmationTypedText, !liveConfirmationTypedText.isEmpty {
            body["liveConfirmation"] = ["typedText": liveConfirmationTypedText]
        }
        return body
    }

    /// The batch phrase the bulk-approve route expects, mirroring the server's
    /// `liveBatchApprovalText` / `liveApprovalText`.
    static func bulkLiveConfirmationText(liveCount: Int, singleLiveSymbol: String?) -> String? {
        guard liveCount > 0 else { return nil }
        if liveCount == 1, let singleLiveSymbol {
            let symbol = singleLiveSymbol.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
            return "APPROVE LIVE \(symbol)"
        }
        return "APPROVE \(liveCount) LIVE \(liveCount == 1 ? "ORDER" : "ORDERS")"
    }

    /// POST /api/notifications/mute — one condition key, mute on (24h) or off.
    static func muteBody(key: String, mute: Bool) -> [String: Any] {
        ["key": key, "mute": mute]
    }

    /// The Alert Center condition key, mirroring the server's
    /// `alertConditionKey`: type, connected account id, and title joined by a
    /// single space.
    static func alertConditionKey(type: String, connectedAccountId: String?, title: String) -> String {
        [type, connectedAccountId ?? "", title].joined(separator: " ")
    }

    /// POST/PATCH /api/overlays — regime tags come from the route's accepted
    /// set (`parseOverlayRegimes` over the market-regime enums plus "any").
    static func overlayBody(
        name: String,
        instructions: String,
        marketRegimes: [String],
        priority: Int?,
        enabled: Bool
    ) -> [String: Any] {
        var body: [String: Any] = [
            "name": name.trimmingCharacters(in: .whitespacesAndNewlines),
            "instructions": instructions,
            "marketRegimes": marketRegimes.isEmpty ? ["any"] : marketRegimes,
            "enabled": enabled
        ]
        if let priority { body["priority"] = priority }
        return body
    }

    /// Regime tags the overlays routes accept (market-regime enums + "any").
    static let overlayRegimeTags = ["any", "crisis", "risk-off", "cautious-inverted", "neutral", "risk-on", "unknown"]
}

// MARK: - Client

extension MobileAPIClient {
    // Profiles

    func strategyProfiles() async throws -> [StrategyProfileItem] {
        try await surfaceGet("/api/profiles")
    }

    func createStrategyProfile(name: String) async throws -> StrategyProfileItem {
        try await surfaceSend("/api/profiles", method: "POST", body: SettingsSurfacePayloads.profileCreateBody(name: name))
    }

    func updateStrategyProfile(id: String, name: String?, prompt: String?) async throws -> StrategyProfileItem {
        try await surfaceSend(
            "/api/profiles/\(Self.urlPathEscape(id))",
            method: "PUT",
            body: SettingsSurfacePayloads.profileUpdateBody(name: name, prompt: prompt)
        )
    }

    /// DELETE answers 204 with no body.
    func deleteStrategyProfile(id: String) async throws {
        _ = try await surfaceData(path: "/api/profiles/\(Self.urlPathEscape(id))", method: "DELETE", body: nil)
    }

    func activateStrategyProfile(id: String) async throws -> StrategyProfileItem {
        try await surfaceSend("/api/profiles/\(Self.urlPathEscape(id))/activate", method: "POST", body: [:])
    }

    /// Applies the profile to the chosen connected account's live state.  The
    /// account's run-state is preserved server-side.
    func copyStrategyProfile(id: String, toAccount connectedAccountId: String) async throws -> ProfileApplyResult {
        try await surfaceSend(
            "/api/profiles/\(Self.urlPathEscape(id))/copy",
            method: "POST",
            body: SettingsSurfacePayloads.profileCopyBody(connectedAccountId: connectedAccountId)
        )
    }

    // Connected-account import settings

    /// Copies the source account's live strategy settings onto the target account.
    func importAccountSettings(targetAccountId: String, sourceAccountId: String) async throws -> ImportAccountSettingsResult {
        try await surfaceSend(
            "/api/connected-accounts/\(Self.urlPathEscape(targetAccountId))/import-settings",
            method: "POST",
            body: SettingsSurfacePayloads.importSettingsBody(sourceConnectedAccountId: sourceAccountId)
        )
    }

    // Proxy

    func proxySettings() async throws -> ProxySettingsResponse {
        try await surfaceGet("/api/settings/proxy")
    }

    func saveProxySettings(body: [String: Any]) async throws -> ProxySettingsResponse {
        try await surfaceSend("/api/settings/proxy", method: "PUT", body: body)
    }

    func deleteProxySettings() async throws -> ProxySettingsResponse {
        try await surfaceSend("/api/settings/proxy", method: "DELETE", body: nil)
    }

    func testProxySettings() async throws -> ProxyTestResult {
        try await surfaceSend("/api/settings/proxy/test", method: "POST", body: [:])
    }

    // Learned-context sharing + pending lessons

    func learnedContextSharing() async throws -> LearnedContextSharingPrefs {
        try await surfaceGet("/api/learned-context/sharing")
    }

    func setLearnedContextSharing(includeShared: Bool?, contributeShared: Bool?) async throws -> LearnedContextSharingPrefs {
        try await surfaceSend(
            "/api/learned-context/sharing",
            method: "PUT",
            body: SettingsSurfacePayloads.sharingBody(includeShared: includeShared, contributeShared: contributeShared)
        )
    }

    func pendingLearnedContext() async throws -> [PendingLearnedContextItem] {
        try await surfaceGet("/api/learned-context/pending")
    }

    func approvePendingLesson(id: String) async throws -> PendingLessonActionResult {
        try await surfaceSend("/api/learned-context/pending/\(Self.urlPathEscape(id))/approve", method: "POST", body: [:])
    }

    func rejectPendingLesson(id: String) async throws -> PendingLessonActionResult {
        try await surfaceSend("/api/learned-context/pending/\(Self.urlPathEscape(id))/reject", method: "POST", body: [:])
    }

    // Sessions

    /// POST /api/auth/sessions/revoke-all revokes EVERY server session for the
    /// user — including this phone's own session — and clears the session
    /// cookies on the response.  Callers must sign out locally after success.
    func revokeAllSessions() async throws -> RevokeAllSessionsResult {
        try await surfaceSend("/api/auth/sessions/revoke-all", method: "POST", body: [:])
    }

    // Proposals

    func bulkApproveProposals(ids: [String], liveConfirmationTypedText: String?) async throws -> BulkApproveResponse {
        try await surfaceSend(
            "/api/proposals/bulk-approve",
            method: "POST",
            body: SettingsSurfacePayloads.bulkApproveBody(proposalIds: ids, liveConfirmationTypedText: liveConfirmationTypedText)
        )
    }

    // Framework review + tuning dry-run

    func runFrameworkReview(limit: Int? = nil) async throws -> FrameworkReviewResponse {
        var body: [String: Any] = [:]
        if let limit { body["limit"] = limit }
        return try await surfaceSend("/api/socratic/framework/review", method: "POST", body: body)
    }

    /// Admin-gated, read-only dry-run.  A non-admin session gets the route's denial.
    func tuningDryRun() async throws -> TuningDryRunResponse {
        try await surfaceGet("/api/admin/tuning-dry-run")
    }

    // Notification mutes

    func notificationMutes() async throws -> NotificationMutesResponse {
        try await surfaceGet("/api/notifications/mute")
    }

    func setNotificationMute(key: String, mute: Bool) async throws -> NotificationMutesResponse {
        try await surfaceSend("/api/notifications/mute", method: "POST", body: SettingsSurfacePayloads.muteBody(key: key, mute: mute))
    }

    // Overlays

    func strategyOverlays() async throws -> OverlaysListResponse {
        try await surfaceGet("/api/overlays")
    }

    func createStrategyOverlay(body: [String: Any]) async throws -> OverlayResponse {
        try await surfaceSend("/api/overlays", method: "POST", body: body)
    }

    func updateStrategyOverlay(id: String, body: [String: Any]) async throws -> OverlayResponse {
        try await surfaceSend("/api/overlays/\(Self.urlPathEscape(id))", method: "PATCH", body: body)
    }

    func deleteStrategyOverlay(id: String) async throws -> OverlayDeleteResponse {
        try await surfaceSend("/api/overlays/\(Self.urlPathEscape(id))", method: "DELETE", body: nil)
    }

    // Notification webhook (read side; the write goes through policy.patch)

    func notificationWebhookPolicy() async throws -> NotificationWebhookPolicy {
        try await surfaceGet("/api/policy")
    }

    // MARK: Mirrored transport (see the file header for why this exists)

    private static func urlPathEscape(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? value
    }

    private func surfaceGet<T: Decodable>(_ path: String) async throws -> T {
        let data = try await surfaceData(path: path, method: "GET", body: nil)
        do {
            return try MobileJSON.decoder.decode(T.self, from: data)
        } catch {
            throw MobileAPIError.decoding(error)
        }
    }

    private func surfaceSend<T: Decodable>(_ path: String, method: String, body: [String: Any]?) async throws -> T {
        let data = try await surfaceData(path: path, method: method, body: body)
        do {
            return try MobileJSON.decoder.decode(T.self, from: data)
        } catch {
            throw MobileAPIError.decoding(error)
        }
    }

    private func surfaceData(path: String, method: String, body: [String: Any]?) async throws -> Data {
        var request = URLRequest(url: baseURL.appending(path: path))
        request.httpMethod = method
        request.timeoutInterval = 30
        request.setValue("application/json", forHTTPHeaderField: "accept")
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw MobileAPIError.network(error)
        }
        guard let http = response as? HTTPURLResponse else {
            throw MobileAPIError.network(URLError(.badServerResponse))
        }
        guard 200..<300 ~= http.statusCode else {
            if http.statusCode == 401 || http.statusCode == 403 {
                throw MobileAPIError.unauthorized(statusCode: http.statusCode)
            }
            throw MobileAPIError.serverError(statusCode: http.statusCode, message: Self.surfaceServerMessage(from: data))
        }
        return data
    }

    /// Mirror of the client's private `serverMessage(from:)`.
    private static func surfaceServerMessage(from data: Data?) -> String? {
        guard let data, !data.isEmpty else { return nil }
        if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            return object["message"] as? String ?? object["error"] as? String
        }
        if let text = String(data: data, encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !text.isEmpty,
           text.count < 200,
           !text.hasPrefix("<") {
            return text
        }
        return nil
    }
}
