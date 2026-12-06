import Foundation
import Observation
import os
import Sentry

// MARK: - Duplicate command folding
//
// The `/api/mobile` snapshot can legitimately list the same `MobileCommand.id` twice
// (overlapping poll windows, or a paginated fetch that straddles a page boundary).
// Every command lookup folds those duplicates to the same deterministic winner so the
// tracker (`CommandAttemptTracker.reconcile`) and the proposal-card feedback lookup
// (`MobileStore.proposalActionFeedback`) can never disagree about which version of a
// command is current.

extension MobileCommand {
    /// Deterministic fold of two versions of the same command id: the freshest
    /// `updatedAt` wins (ISO8601 timestamps sort lexicographically), an exact timestamp
    /// tie prefers the terminal state, and a full tie keeps the existing value.  The
    /// outcome for a pair is order-independent, so lookups no longer depend on whatever
    /// array order the server happened to send.
    static func foldDuplicate(existing: MobileCommand, incoming: MobileCommand) -> MobileCommand {
        if incoming.updatedAt != existing.updatedAt {
            return incoming.updatedAt > existing.updatedAt ? incoming : existing
        }
        if incoming.isTerminal != existing.isTerminal {
            return incoming.isTerminal ? incoming : existing
        }
        return existing
    }
}

struct CommandAttemptTracker {
    private struct PendingAttempt {
        let fingerprint: String
        let idempotencyKey: String
        var commandID: String?
    }

    struct Resolution: Equatable {
        let operationID: String
        let status: String
        let error: String?
        let commandID: String?
    }

    private var attempts: [String: PendingAttempt] = [:]

    mutating func idempotencyKey(
        operationID: String,
        commandType: String,
        payload: [String: Any]
    ) -> String {
        let object: [String: Any] = ["commandType": commandType, "payload": payload]
        let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        let fingerprint = data?.base64EncodedString() ?? "\(commandType):\(operationID)"
        if let pending = attempts[operationID], pending.fingerprint == fingerprint {
            return pending.idempotencyKey
        }
        let key = UUID().uuidString
        attempts[operationID] = PendingAttempt(
            fingerprint: fingerprint,
            idempotencyKey: key,
            commandID: nil
        )
        return key
    }

    mutating func track(_ command: MobileCommand, operationID: String) {
        guard var attempt = attempts[operationID] else { return }
        attempt.commandID = command.id
        attempts[operationID] = attempt
    }

    mutating func reconcile(_ commands: [MobileCommand]) -> [Resolution] {
        // The server can legitimately report the same command id twice (e.g. overlapping
        // poll windows or a paginated fetch that straddles a page boundary), and
        // `Dictionary(uniqueKeysWithValues:)` traps (hard crash) on any duplicate key.
        // Fold duplicates to a single deterministic winner instead: freshest by
        // `updatedAt`, and on an exact timestamp tie the terminal state wins
        // (`MobileCommand.foldDuplicate`).  A collision here means the server sent
        // inconsistent data, so surface it — but only when a pending attempt is actually
        // waiting on that command id, so a server-side duplicate that no local operation
        // is tracking cannot re-report itself on every poll and flood Sentry.
        var commandsByID: [String: MobileCommand] = [:]
        var duplicateIDsOnTrackedAttempts = Set<String>()
        for command in commands {
            if let existing = commandsByID[command.id] {
                commandsByID[command.id] = MobileCommand.foldDuplicate(existing: existing, incoming: command)
                if attempts.values.contains(where: { $0.commandID == command.id }) {
                    duplicateIDsOnTrackedAttempts.insert(command.id)
                }
            } else {
                commandsByID[command.id] = command
            }
        }
        if !duplicateIDsOnTrackedAttempts.isEmpty {
            SentrySDK.capture(
                message: "MobileStore.reconcile: dropped \(duplicateIDsOnTrackedAttempts.count) duplicate command id(s) from server response"
            ) { scope in
                scope.setLevel(.warning)
            }
        }
        var resolutions: [Resolution] = []
        for (operationID, attempt) in Array(attempts) {
            guard
                let commandID = attempt.commandID,
                let command = commandsByID[commandID],
                command.isTerminal
            else {
                continue
            }
            attempts.removeValue(forKey: operationID)
            resolutions.append(
                Resolution(
                    operationID: operationID,
                    status: command.status,
                    error: command.error,
                    commandID: commandID
                )
            )
        }
        return resolutions
    }

    mutating func release(operationID: String) {
        attempts.removeValue(forKey: operationID)
    }

    mutating func removeAll() {
        attempts = [:]
    }
}

/// Per-proposal approve/reject feedback — mirrors PWA `proposalActionFeedback`.
enum ProposalActionFeedback: Equatable {
    case sending(action: ProposalAction)
    case pending(action: ProposalAction, status: String)
    case failed(action: ProposalAction, message: String)
    case retryable(action: ProposalAction, message: String)
    case succeeded(action: ProposalAction)
    case placementSettled(action: ProposalAction, status: String, reasons: [String]?)

    enum ProposalAction: String, Equatable {
        case approve
        case reject
    }

    var action: ProposalAction {
        switch self {
        case .sending(let action), .pending(let action, _), .failed(let action, _), .retryable(let action, _),
             .succeeded(let action), .placementSettled(let action, _, _):
            return action
        }
    }

    var isInFlight: Bool {
        switch self {
        case .sending, .pending: return true
        case .failed, .retryable, .succeeded, .placementSettled: return false
        }
    }

    var isSettledSuccess: Bool {
        switch self {
        case .succeeded:
            return true
        case .placementSettled(let action, let status, _):
            guard action == .approve else { return true }
            return status == "filled" || status == "placed" || status == "paper"
        case .sending, .pending, .failed, .retryable:
            return false
        }
    }
}

/// Approve, reject, and cancel each end as success, a terminal failure, or a retry.
enum MoneyAction: String, Equatable {
    case approve
    case reject
    case cancel

    init?(commandType: String) {
        switch commandType {
        case "proposal.approve": self = .approve
        case "proposal.reject": self = .reject
        case "order.cancel": self = .cancel
        default: return nil
        }
    }
}

enum MoneyActionResultKind: String, Equatable {
    case success
    case failed
    case retryable
}

struct MoneyActionResult: Equatable, Identifiable {
    let action: MoneyAction
    let kind: MoneyActionResultKind
    let message: String
    /// Approve and reject results belong to one proposal.  A later result for a
    /// different proposal must not repaint this card.
    let proposalId: String?

    init(action: MoneyAction, kind: MoneyActionResultKind, message: String, proposalId: String? = nil) {
        self.action = action
        self.kind = kind
        self.message = message
        self.proposalId = proposalId
    }

    var id: String { "\(action.rawValue)|\(kind.rawValue)|\(proposalId ?? "")|\(message)" }

    func matches(_ action: ProposalActionFeedback.ProposalAction, proposalId: String) -> Bool {
        guard self.proposalId == proposalId else { return false }
        switch (self.action, action) {
        case (.approve, .approve), (.reject, .reject):
            return true
        case (.cancel, _), (.approve, .reject), (.reject, .approve):
            return false
        }
    }

    func scoped(to proposalId: String?) -> MoneyActionResult {
        MoneyActionResult(action: action, kind: kind, message: message, proposalId: proposalId)
    }

    var title: String {
        switch (action, kind) {
        case (.approve, .success): return "Approved"
        case (.reject, .success): return "Rejected"
        case (.cancel, .success): return "Order Cancelled"
        case (.approve, .failed): return "Approve Failed"
        case (.reject, .failed): return "Reject Failed"
        case (.cancel, .failed): return "Cancel Failed"
        case (.approve, .retryable): return "Try Approve Again"
        case (.reject, .retryable): return "Try Reject Again"
        case (.cancel, .retryable): return "Try Cancel Again"
        }
    }

    /// Classifies a finished mobile command.  Approve reads `result` even when the
    /// row status is `succeeded`, because a busy or not-placed placement can still
    /// land on a succeeded row.  Reject's `rejected` result is success.
    static func classify(command: MobileCommand) -> MoneyActionResult? {
        guard let action = MoneyAction(commandType: command.commandType) else { return nil }
        let detail = combinedDetail(command)
        if action == .approve, let status = command.result?.status, !status.isEmpty {
            return approveResult(
                status: status,
                outcome: command.result?.outcome,
                reasons: command.result?.reasons,
                detail: detail
            )
        }
        switch command.status {
        case "succeeded":
            return MoneyActionResult(action: action, kind: .success, message: successCopy(action))
        case "failed", "cancelled":
            return terminalFailure(action: action, command: command, detail: detail)
        default:
            return nil
        }
    }

    /// A submit that never returned a command row.  Session expiry stays on the
    /// sign-in path and does not become a money-action result.
    static func classify(commandType: String, transportError: Error) -> MoneyActionResult? {
        guard let action = MoneyAction(commandType: commandType) else { return nil }
        if let apiError = transportError as? MobileAPIError, case .unauthorized = apiError {
            return nil
        }
        let raw = (transportError as? LocalizedError)?.errorDescription ?? transportError.localizedDescription
        let message = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let text = message.isEmpty ? retryableCopy(action) : message
        if isTerminalRefusal(text) {
            return MoneyActionResult(action: action, kind: .failed, message: text)
        }
        if isTransportRetry(transportError) || isRetryableSignal(status: nil, outcome: nil, message: text) {
            return MoneyActionResult(action: action, kind: .retryable, message: text)
        }
        return MoneyActionResult(action: action, kind: .failed, message: text)
    }

    private static func approveResult(
        status: String,
        outcome: String?,
        reasons: [String]?,
        detail: String
    ) -> MoneyActionResult {
        let message = AppFormat.placementApproveMessage(status: status, reasons: reasons)
        switch status {
        case "filled", "placed", "paper":
            return MoneyActionResult(action: .approve, kind: .success, message: message)
        case "busy", "not_placed":
            return MoneyActionResult(action: .approve, kind: .retryable, message: message)
        default:
            if isRetryableSignal(status: status, outcome: outcome, message: detail), !isTerminalRefusal(detail) {
                return MoneyActionResult(action: .approve, kind: .retryable, message: message)
            }
            return MoneyActionResult(action: .approve, kind: .failed, message: message)
        }
    }

    private static func terminalFailure(
        action: MoneyAction,
        command: MobileCommand,
        detail: String
    ) -> MoneyActionResult {
        if isTerminalRefusal(detail) {
            return MoneyActionResult(action: action, kind: .failed, message: nonempty(detail, failedCopy(action)))
        }
        if isRetryableSignal(status: command.result?.status, outcome: command.result?.outcome, message: detail) {
            return MoneyActionResult(action: action, kind: .retryable, message: nonempty(detail, retryableCopy(action)))
        }
        let fallback = command.status == "cancelled" ? "The queued action was cancelled." : failedCopy(action)
        return MoneyActionResult(action: action, kind: .failed, message: nonempty(detail, fallback))
    }

    private static func combinedDetail(_ command: MobileCommand) -> String {
        let reasons = command.result?.reasons?
            .joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let error = command.error?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return [reasons, error].filter { !$0.isEmpty }.joined(separator: " ")
    }

    private static func nonempty(_ detail: String, _ fallback: String) -> String {
        detail.isEmpty ? fallback : detail
    }

    private static func isTransportRetry(_ error: Error) -> Bool {
        guard let apiError = error as? MobileAPIError else { return false }
        switch apiError {
        case .network, .decoding:
            return true
        case .serverError(let statusCode, _):
            return statusCode == 408 || statusCode == 429 || statusCode >= 500
        case .scanQuotesUnavailable, .unauthorized, .deviceTokenConflict:
            return false
        }
    }

    private static func isTerminalRefusal(_ message: String) -> Bool {
        let text = message.lowercased()
        let needles = [
            "different account",
            "no longer working",
            "not open",
            "nothing left to cancel",
            "not found",
            "blocked at approval",
            "buying power"
        ]
        return needles.contains { text.contains($0) }
    }

    private static func isRetryableSignal(status: String?, outcome: String?, message: String) -> Bool {
        switch status?.lowercased() {
        case "busy", "not_placed":
            return true
        default:
            break
        }
        switch outcome?.lowercased() {
        case "busy", "retryable":
            return true
        default:
            break
        }
        let text = message.lowercased()
        let needles = [
            "safe to retry",
            "try again",
            "timed out",
            "timeout",
            "rate-limited",
            "rate limited",
            "http 429",
            "http 408",
            "http 502",
            "http 503",
            "mutation lease",
            "uncertain",
            "never reached the broker",
            "couldn't reach",
            "couldn’t reach",
            "check your connection",
            "server is slow"
        ]
        return needles.contains { text.contains($0) }
    }

    private static func successCopy(_ action: MoneyAction) -> String {
        switch action {
        case .approve:
            return "Approved.\u{00A0} Waiting for the desk to refresh."
        case .reject:
            return "Rejected.\u{00A0} Waiting for the desk to refresh."
        case .cancel:
            return "Order cancelled.\u{00A0} Waiting for the desk to refresh."
        }
    }

    private static func failedCopy(_ action: MoneyAction) -> String {
        switch action {
        case .approve:
            return "Approve did not place an order."
        case .reject:
            return "Reject did not go through."
        case .cancel:
            return "That order could not be cancelled."
        }
    }

    private static func retryableCopy(_ action: MoneyAction) -> String {
        switch action {
        case .approve:
            return "Approve did not finish.\u{00A0} Try again."
        case .reject:
            return "Reject did not finish.\u{00A0} Try again."
        case .cancel:
            return "Cancel did not finish.\u{00A0} Try again."
        }
    }
}

/// The on-disk snapshot cache.
///
/// It is a FILE, not a UserDefaults blob.  The payload carries the fill ledger, the
/// notification inbox and the equity curve, so it grows with the account's history — and
/// UserDefaults carries every value it holds on every launch.  Only the small "when was it
/// saved" stamp stays in UserDefaults.
///
/// Tests point `fileURL` at a scratch file.
enum SnapshotCache {
    static let fileName = "mobile-snapshot-cache.json"
    static let timestampKey = "cached_mobile_snapshot_saved_at"
    /// The snapshot used to live in `UserDefaults` under this key.  An upgraded install
    /// still carries it, so it is migrated into the file once and the key is deleted.
    static let legacyDataKey = "cached_mobile_snapshot_data"

    /// Where the blob lives.  `nil` disables the cache.
    static var fileURL: URL? = defaultFileURL()

    static func defaultFileURL() -> URL? {
        // Application Support, not Caches: the system may purge Caches, and the warm-launch
        // path uses "a cache exists" to decide the session is worth restoring.
        guard let support = try? FileManager.default.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        ) else { return nil }
        return support.appendingPathComponent(fileName, isDirectory: false)
    }

    /// True when a cached snapshot is on disk.  One stat call — the cheap "a cache exists"
    /// answer the restore path needs, with no decode.
    static func exists() -> Bool {
        guard let url = fileURL else { return false }
        return FileManager.default.fileExists(atPath: url.path)
    }

    static func loadData() -> Data? {
        guard let url = fileURL else { return nil }
        return try? Data(contentsOf: url)
    }

    /// Decodes the cached snapshot.  Callers run this OFF the main actor: the payload
    /// carries the fill ledger, notifications and the equity curve, and decoding it inline
    /// cost cold-start time proportional to the account's history.  It used to happen
    /// twice — once at init, once during session restore.
    static func decode(_ data: Data) -> MobileSnapshot? {
        try? MobileJSON.decoder.decode(MobileSnapshot.self, from: data)
    }

    /// Writes the cache file off the calling actor.  The payload carries the fill ledger,
    /// the notification inbox and the equity curve, so an atomic write of it on the main
    /// actor stalls every refresh.
    ///
    /// The write carries the generation it was made for.  A sign-out (or an account
    /// switch) bumps the generation, and a write that lands afterwards is deleted instead
    /// of kept — so a cache can never outlive the session it belongs to.
    static func save(_ data: Data) {
        guard let url = fileURL else { return }
        let generation = currentGeneration()
        // Writes are serialized.  The stale check and the delete then always run against
        // the write they belong to, so an older write can never destroy a newer one.
        // The chain variable itself is guarded by `lock`: saves run on the main actor but
        // migration/self-heal chain updates are scheduled from detached tasks.  The lock
        // is held across the READ AND THE ASSIGN: split acquisitions would let two
        // concurrent mutators read the same `previous` and drop one link.
        lock.lock()
        defer { lock.unlock() }
        let previous = writeChain
        let chained = Task.detached(priority: .utility) { [previous] in
            _ = await previous?.value
            await SnapshotCache.write(data, to: url, generation: generation)
        }
        writeChain = chained
    }

    private static func write(_ data: Data, to url: URL, generation: Int) async {
        do {
            try data.write(to: url, options: .atomic)
        } catch {
            // A cache write failure is not worth an error banner — the next load refetches,
            // and the legacy copy (if any) is left alone so nothing is lost.
            return
        }
        // The session changed while the write was in flight: the file is stale, so it goes
        // away instead of being kept.  Writes are serialized, so the file at this point is
        // this write's own — the check and the delete cannot race a newer write.
        if currentGeneration() != generation {
            try? FileManager.default.removeItem(at: url)
            return
        }
        UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: timestampKey)
        // The file cache is the only cache now.  Guarded so a normal save does not dirty
        // the UserDefaults plist on every refresh, and it runs only after the write
        // succeeded, so a failed write never destroys the last copy of the snapshot.
        if UserDefaults.standard.object(forKey: legacyDataKey) != nil {
            UserDefaults.standard.removeObject(forKey: legacyDataKey)
        }
    }

    /// The tail of the serialized write chain.
    private static var writeChain: Task<Void, Never>?

    /// Corrupt-file self-heal.  Joins the serialized write chain and deletes the file only
    /// when it is still there AND still fails to decode, so a valid save that landed on the
    /// chain in the meantime is kept rather than destroyed by the heal.  Clears the
    /// timestamp with the file; the legacy blob is left alone (during the pre-migration
    /// window `read()` falls back to it).  The generation is checked so a self-heal queued
    /// before a sign-out cannot touch anything the removal already handled.
    ///
    /// Returns whether the file was actually deleted: the caller clears its "a cache
    /// exists" flags only on `true`, because the heal keeps the file whenever a valid
    /// save landed ahead of it on the chain (or the read was merely transient).
    static func removeCorruptSelfHeal() -> Task<Bool, Never> {
        guard let url = fileURL else { return Task { false } }
        let generation = currentGeneration()
        // Called from the detached read() task: the chain variable is guarded by `lock`
        // so a background heal cannot drop a link racing a MainActor save.  One critical
        // section across read-and-assign (see save()); creating the detached tasks inside
        // the section is safe — they run on other threads and never take the lock in it.
        lock.lock()
        defer { lock.unlock() }
        let previous = writeChain
        let result = Task.detached(priority: .utility) { [previous] in
            _ = await previous?.value
            guard currentGeneration() == generation else { return false }
            guard FileManager.default.fileExists(atPath: url.path) else { return false }
            // A valid save may have landed just ahead of this on the chain: keep it.
            guard let data = try? Data(contentsOf: url) else { return false }
            guard decode(data) == nil else { return false }
            try? FileManager.default.removeItem(at: url)
            UserDefaults.standard.removeObject(forKey: timestampKey)
            return true
        }
        // The chain stays Void-typed: this placeholder keeps later writes ordered behind
        // the heal without changing the chain's element type.
        writeChain = Task.detached(priority: .utility) { [result] in
            _ = await result.value
        }
        return result
    }

    /// `invalidatesWrites` is false for the corrupt-file self-heal: that removal must not
    /// judge a concurrent, valid save as stale and delete it.
    static func remove(invalidatesWrites: Bool = true) {
        // Bump the generation first: any write still in flight belongs to the session
        // that just ended, and it must not survive this removal.
        if invalidatesWrites {
            lock.lock()
            generation &+= 1
            lock.unlock()
        }
        if let url = fileURL {
            try? FileManager.default.removeItem(at: url)
        }
        UserDefaults.standard.removeObject(forKey: timestampKey)
        if UserDefaults.standard.object(forKey: legacyDataKey) != nil {
            UserDefaults.standard.removeObject(forKey: legacyDataKey)
        }
    }

    private static let lock = NSLock()
    private static var generation = 0

    private static func currentGeneration() -> Int {
        lock.lock()
        defer { lock.unlock() }
        return generation
    }

    /// What a read of the cache produced.  "Unreadable" and "corrupt" are different: a
    /// transient read error must not destroy a valid cache, and a file that cannot be
    /// decoded is not a cache at all.
    enum ReadOutcome {
        case decoded(MobileSnapshot)
        /// The on-disk file was corrupt/unreadable, and the retained pre-migration blob
        /// decoded instead.  The associated task is the self-heal scheduled for the bad
        /// file (true = the file was deleted); the caller clears its cache flags only on
        /// a confirmed deletion, so they stay truthful about what remains on disk.
        case decodedLegacy(MobileSnapshot, heal: Task<Bool, Never>)
        /// The file was there but did not decode.
        case corrupt
        /// There was nothing to read, or the read failed.
        case unreadable
    }

    /// Reads the cache, falling back to the pre-migration blob while the one-time
    /// migration is still moving it across.
    static func read() -> ReadOutcome {
        guard let url = fileURL else { return .unreadable }
        if FileManager.default.fileExists(atPath: url.path) {
            do {
                let data = try Data(contentsOf: url)
                if let snapshot = decode(data) { return .decoded(snapshot) }
                // The file is corrupt.  The pre-migration blob (when still present) is the
                // recoverable copy the migration preserved — serve it here, not only when
                // the file is MISSING, or a retained blob would sit unreachable in the
                // plist behind a file that never decodes.  Serving it must NOT hide the
                // corrupt outcome: the outcome carries the self-heal task so the known-bad
                // file is deleted (the heal re-validates before it deletes, and a
                // concurrent fresh save still wins) while the caller keeps its cache
                // flags truthful about what remains on disk.
                if let legacy = UserDefaults.standard.data(forKey: legacyDataKey),
                   let snapshot = decode(legacy) {
                    return .decodedLegacy(snapshot, heal: removeCorruptSelfHeal())
                }
                return .corrupt
            } catch {
                // A transient read error: the file is still there, so it stays — and it
                // must not be healed, because an unreadable file is not a known-bad one.
                // The legacy blob (when present) still serves the read.
                if let legacy = UserDefaults.standard.data(forKey: legacyDataKey),
                   let snapshot = decode(legacy) {
                    return .decoded(snapshot)
                }
                return .unreadable
            }
        }
        if let legacy = UserDefaults.standard.data(forKey: legacyDataKey),
           let snapshot = decode(legacy) {
            return .decoded(snapshot)
        }
        return .unreadable
    }

    /// True while the pre-migration blob is still in UserDefaults.
    static var hasLegacyBlob: Bool {
        UserDefaults.standard.object(forKey: legacyDataKey) != nil
    }

    /// Moves the pre-migration blob into the file, off the main actor.  The blob is
    /// history-sized, and the launch path is the one this PR works to keep short.  It
    /// joins the same write chain as the saves, so it can never race one.
    static func scheduleLegacyMigration() {
        guard hasLegacyBlob else { return }
        let generation = currentGeneration()
        // One critical section across read-and-assign (see save()).
        lock.lock()
        defer { lock.unlock() }
        let previous = writeChain
        let chained = Task.detached(priority: .utility) { [previous] in
            _ = await previous?.value
            migrateLegacyBlobIfNeeded(generation: generation)
        }
        writeChain = chained
    }

    /// Moves the pre-migration `UserDefaults` blob into the file, once, and deletes the
    /// key.  Without this an upgraded install keeps paying the launch-time UserDefaults
    /// cost and keeps account data in a plist after a sign-out.
    static func migrateLegacyBlobIfNeeded(generation: Int? = nil) {
        guard let legacy = UserDefaults.standard.data(forKey: legacyDataKey) else { return }
        guard let url = fileURL else { return }
        // A legacy blob that cannot decode is not a snapshot: writing it would only
        // create a corrupt file the next restore must delete.  Drop the key and stop.
        guard decode(legacy) != nil else {
            UserDefaults.standard.removeObject(forKey: legacyDataKey)
            return
        }
        // The session changed while the migration was queued: the blob belongs to a
        // session that is gone, so it must not come back to disk.
        if let generation, currentGeneration() != generation { return }
        if exists() {
            // The file cache is written on every load since the migration, so it is newer
            // than the legacy blob.  The legacy copy is the one that goes away — but only
            // once the file proves decodable: a corrupt or unreadable file leaves the
            // legacy copy in place, because `read()` can still fall back to it.
            if let data = try? Data(contentsOf: url), decode(data) != nil {
                UserDefaults.standard.removeObject(forKey: legacyDataKey)
            }
            return
        }
        do {
            // Re-check right before the write: a save may have landed in between, and that
            // file is fresher than the legacy blob.
            guard !exists() else {
                // The same decodable-only contract as the branch above: a corrupt or
                // unreadable file leaves the legacy copy for `read()`'s fallback.
                if let data = try? Data(contentsOf: url), decode(data) != nil {
                    UserDefaults.standard.removeObject(forKey: legacyDataKey)
                }
                return
            }
            try legacy.write(to: url, options: .atomic)
            // The legacy copy is only dropped once the file write succeeded: until then it
            // is the last copy of the snapshot.
            UserDefaults.standard.removeObject(forKey: legacyDataKey)
        } catch {
            // The write failed: the legacy blob stays, so nothing is lost.
        }
        // The saved-at stamp already in UserDefaults is the older, truer timestamp, so it
        // is deliberately left alone.
    }
}

@MainActor
@Observable
final class MobileStore {
    private(set) var snapshot: MobileSnapshot?
    var error: String?
    var successMessage: String?
    /// Latest approve, reject, or cancel result.  Load does not clear it.
    private(set) var moneyActionResult: MoneyActionResult?
    /// Bumps when account-scoped caches are dropped, so SwiftUI view state rebuilds.
    private(set) var sessionEpoch = 0
    private(set) var isAuthenticated = false
    private(set) var hasInitialized = false
    /// The first snapshot load was cancelled before it could sign the session in.
    /// A finished signed-out load does not set this.
    @ObservationIgnored private(set) var initializationCancelled = false
    private(set) var isRestoringPersistedSession = false
    @ObservationIgnored private var didAttemptPersistedSessionRestore = false
    @ObservationIgnored private var persistedSessionRestoreAwaitingRetry = false
    @ObservationIgnored private var persistedSessionRestoreTask: Task<Void, Never>?
    @ObservationIgnored private let persistedSessionRestoreTaskLock = NSLock()
    private(set) var isRefreshing = false
    private(set) var lastUpdatedAt: Date?
    private(set) var isStreamConnected = false
    private(set) var busyOperations: Set<String> = []
    /// Account the user asked to switch to.  Stays set until a snapshot
    /// reports that id as active, so the Use row does not go idle while the
    /// (often slow) post-switch snapshot is still in flight.
    private(set) var pendingAccountId: String?
    private(set) var deletionRequest: AccountDeletionRequest?
    private(set) var isDeletingAccount = false
    private(set) var isAcceptingConsent = false
    /// The consent save's own failure wording — cleared at the start of every attempt and
    /// set only on a consent failure, so the cover never surfaces a failed post-consent
    /// reload or a stale unrelated error from store.error.
    private(set) var consentError: String?
    private(set) var isSigningIn = false
    private(set) var snapshotLoadFailed = false
    /// 2026-09-23 MM (held-batch): flips to true when the most recent snapshot decoded with
    /// at least one money-path collection element dropped (positions / orders /
    /// pendingProposals).  When true, Owner Approve is BLOCKED — a partial feed might hide a
    /// pending proposal the user did not see, so approving any visible card is unsafe.  Other
    /// commands (cancel, account switch, read-only browse) remain available.  See
    /// MobileSnapshot.PartialDropCounts for which collection was lossy.  UI surfaces a banner
    /// at the top of the workspace when this is set so the user understands the disable.
    private(set) var partialData: Bool = false
    /// proposalId → queued command id so cards can follow approve/reject through recentCommands.
    private(set) var proposalCommandIds: [String: String] = [:]
    /// proposalId → submit-time failure shown on the card itself.
    private(set) var proposalNotices: [String: (message: String, action: ProposalActionFeedback.ProposalAction)] = [:]
    /// Symbol → live quote for the watchlist chips (GET /api/watchlist, one batched read).
    /// Empty until the first successful refresh; a missing symbol renders "—", never a guess.
    private(set) var watchlistQuotes: [String: WatchlistQuote] = [:]
    /// Delayed-price stamp for the active paper account, when the server sent one.
    private(set) var watchlistPriceDelay: PaperPriceDelay?
    private(set) var watchlistQuotesUpdatedAt: Date?
    /// The watched-symbol set the last quote ATTEMPT covered.  A changed set bypasses the
    /// refresh throttle so a newly added symbol is priced on the next snapshot (Kody 68skh1).
    @ObservationIgnored private(set) var watchlistQuoteSymbols: Set<String> = []
    /// The one non-blocking notice on screen (R2o, OD-10e).  Replaced by a newer toast.
    private(set) var toast: AppToast?

    let client: MobileAPIClient
    private let sessionCookieCoordinator: SessionCookieCoordinator
    /// Push unregister for sign-out and for a change of signed-in account. Tests replace it.
    @ObservationIgnored var pushTokenRelease: any PushTokenReleasing = PushNotificationCoordinator.shared
    /// Sign-in tests turn this off so the SSE reconnect loop does not outlive the test.
    @ObservationIgnored var opensEventStreamOnSignIn = true
    /// XCTest sets this false so a sign-in test does not touch the notification center.
    @ObservationIgnored var claimsPushOnSignIn = true
    @ObservationIgnored private var eventTask: Task<Void, Never>?
    @ObservationIgnored private var reloadInFlight = false
    @ObservationIgnored private var reloadPending = false
    /// Pending coalesced refresh timer (see `scheduleReload`).
    @ObservationIgnored private var reloadThrottleTask: Task<Void, Never>?
    /// The refresh that is actually on the wire.  Never cancelled by a newer event.
    @ObservationIgnored private var reloadTask: Task<Void, Never>?
    /// When the last coalesced refresh started.
    @ObservationIgnored private var lastReloadStartedAt: Date?
    /// When the newest stream event that wants a refresh arrived.
    @ObservationIgnored private var pendingReloadEventAt: Date?
    /// When the most recent snapshot fetch started.
    @ObservationIgnored private var lastSnapshotFetchStartedAt: Date?
    /// How many snapshot fetches are on the wire right now.
    @ObservationIgnored private var activeLoads = 0
    /// Shortest gap between two coalesced refreshes.  Long enough that a burst of events
    /// costs one download, short enough that a live run still refreshes promptly.
    private static let reloadThrottleInterval: TimeInterval = 2.0
    @ObservationIgnored private var loadGeneration = 0
    @ObservationIgnored private var commandAttemptTracker = CommandAttemptTracker()

    /// True when a cached snapshot blob is on disk.  A cheap flag (one stat call), so the
    /// restore path can answer "is there something to show" without decoding the payload.
    @ObservationIgnored private(set) var hasCachedSnapshot = false

    private static func loadCachedSnapshotSavedAt() -> Date? {
        let interval = UserDefaults.standard.double(forKey: SnapshotCache.timestampKey)
        guard interval > 0 else { return nil }
        return Date(timeIntervalSince1970: interval)
    }

    private static let sessionLog = Logger(subsystem: "com.socratictrade.ios", category: "session")

    init(
        client: MobileAPIClient,
        previewSnapshot: MobileSnapshot? = nil,
        sessionCookieCoordinator: SessionCookieCoordinator = SessionCookieCoordinator()
    ) {
        self.client = client
        self.sessionCookieCoordinator = sessionCookieCoordinator
        if let previewSnapshot {
            snapshot = previewSnapshot
            // 2026-09-23 MM (held-batch): seed partialData from the preview snapshot so tests can
            // assert the gating path without going through a real load().
            partialData = previewSnapshot.partialData
            isAuthenticated = true
            hasInitialized = true
            lastUpdatedAt = Date()
            return
        }
        // The cached snapshot is NOT decoded here.  The launch path used to decode it
        // synchronously on the main actor (and again during session restore), which put a
        // JSON decode of the whole account payload on the cold-start path.  The flag below
        // is the cheap "a cache exists" answer the restore path needs; the decode itself
        // runs off the main actor in `restoreCachedSnapshotIfNeeded()`.
        //
        // An upgraded install still has the old UserDefaults blob: move it into the file
        // once and delete the key.  The write is off the main actor (the blob is
        // history-sized), so the flag counts the legacy blob as a cache until it lands.
        SnapshotCache.scheduleLegacyMigration()
        hasCachedSnapshot = SnapshotCache.exists() || SnapshotCache.hasLegacyBlob
        isAuthenticated = false
        hasInitialized = false
        lastUpdatedAt = Self.loadCachedSnapshotSavedAt()
    }

    /// Restores the cached snapshot for a warm launch.  The file read AND the decode run
    /// off the main actor, so neither blocks the first frame.  Safe to call more than
    /// once: a second call is a no-op once a snapshot is on screen.
    func restoreCachedSnapshotIfNeeded() async {
        guard snapshot == nil else { return }
        // The epoch catches a sign-out or an account switch that lands while the decode
        // runs: a decode that belongs to the old session must not repopulate the store.
        let epoch = sessionEpoch
        let outcome = await Task.detached(priority: .userInitiated) { () -> SnapshotCache.ReadOutcome in
            SnapshotCache.read()
        }.value
        switch outcome {
        case .decoded(let decoded):
            // A live snapshot that landed while the decode was running wins: it is fresher.
            // A session that changed wins too: that cache belongs to a session that is gone.
            guard sessionEpoch == epoch, snapshot == nil else { return }
            snapshot = decoded
            partialData = decoded.partialData
            lastUpdatedAt = lastUpdatedAt ?? Self.loadCachedSnapshotSavedAt()
        case .decodedLegacy(let decoded, let heal):
            // The snapshot on screen comes from the retained legacy blob; the corrupt file
            // it was standing in for is being healed.  Same freshness/session guards as a
            // file decode, and the cache flags clear only when the heal actually deletes
            // AND the session is still the one this restore belonged to: the await
            // suspends, and a sign-out / account switch / fresh save in between may have
            // installed cache state this continuation must not wipe.
            guard sessionEpoch == epoch, snapshot == nil else { return }
            snapshot = decoded
            partialData = decoded.partialData
            if await heal.value, sessionEpoch == epoch {
                hasCachedSnapshot = false
                lastUpdatedAt = nil
            }
        case .corrupt:
            // A cache file that cannot be decoded is not a cache.  Drop it so the next
            // launch starts clean instead of carrying a corrupt blob around.  A file that
            // could not be READ is left alone: a transient I/O error must not destroy a
            // valid snapshot.
            if SnapshotCache.exists() {
                // The self-heal joins the serialized write chain and re-checks the file
                // before deleting: a valid save that landed in the meantime is KEPT, and
                // the cache flags then stay truthful about the file that remains on disk.
                if await SnapshotCache.removeCorruptSelfHeal().value {
                    hasCachedSnapshot = false
                    lastUpdatedAt = nil
                }
            }
        case .unreadable:
            return
        }
    }

    var isInitialLoading: Bool {
        !hasInitialized && snapshot == nil
    }

    /// Blocks authenticated network work until the in-flight Keychain restore finishes, or runs restore once if needed.
    func ensurePersistedSessionRestoredBeforeAuthenticatedRequests() async {
        await persistedSessionRestoreTaskEnsured().value
    }

    /// Restores Keychain session archives into the client's cookie jar without blocking launch.
    func restorePersistedSessionFromKeychainIfNeeded() async {
        await persistedSessionRestoreTaskEnsured().value
    }

    private func persistedSessionRestoreTaskEnsured() -> Task<Void, Never> {
        persistedSessionRestoreTaskLock.lock()
        if let task = persistedSessionRestoreTask {
            persistedSessionRestoreTaskLock.unlock()
            return task
        }
        guard !didAttemptPersistedSessionRestore || persistedSessionRestoreAwaitingRetry else {
            persistedSessionRestoreTaskLock.unlock()
            return Task {}
        }
        let task = Task<Void, Never> { @MainActor [weak self] in
            guard let self else { return }
            await self.runPersistedSessionRestoreIfNeeded()
        }
        persistedSessionRestoreTask = task
        persistedSessionRestoreTaskLock.unlock()
        return task
    }

    private func runPersistedSessionRestoreIfNeeded() async {
        guard !didAttemptPersistedSessionRestore || persistedSessionRestoreAwaitingRetry else { return }
        didAttemptPersistedSessionRestore = true
        persistedSessionRestoreAwaitingRetry = false
        isRestoringPersistedSession = true
        defer { isRestoringPersistedSession = false }

        let coordinator = sessionCookieCoordinator
        let client = client
        let result: Result<Void, Error> = await Task.detached(priority: .userInitiated) {
            Result {
                try coordinator.prepareClientSession(client)
            }
        }.value

        switch result {
        case .success:
            applySuccessfulPersistedSessionRestore()
        case .failure(let failure):
            handlePersistedSessionRestoreFailure(failure)
        }
    }

    private func applySuccessfulPersistedSessionRestore() {
        let hasLiveCookies = !sessionCookieCoordinator.sessionCookies(for: client).isEmpty
        // `hasCachedSnapshot` is a cheap flag, not a decode: the cached blob is decoded off
        // the main actor in `restoreCachedSnapshotIfNeeded()`.
        isAuthenticated = hasLiveCookies && (hasCachedSnapshot || snapshot != nil)
    }

    private func handlePersistedSessionRestoreFailure(_ failure: Error) {
        Self.sessionLog.error(
            "Session restore failed: \(failure.localizedDescription, privacy: .public)"
        )
        if let credentialError = failure as? SessionCredentialStoreError {
            if credentialError.isTransientKeychainFailure {
                sessionCookieCoordinator.clearInMemorySession(from: client)
                error =
                    "Could not restore your saved session while the device is locked.\u{00A0} Unlock the device and try again."
                isAuthenticated = false
                didAttemptPersistedSessionRestore = false
                persistedSessionRestoreAwaitingRetry = true
                persistedSessionRestoreTaskLock.lock()
                persistedSessionRestoreTask = nil
                persistedSessionRestoreTaskLock.unlock()
                return
            }
            if credentialError.shouldDeletePersistedCredentialsOnRestoreFailure {
                do {
                    try sessionCookieCoordinator.clearSession(from: client)
                } catch {
                    sessionCookieCoordinator.clearInMemorySession(from: client)
                }
            } else {
                sessionCookieCoordinator.clearInMemorySession(from: client)
            }
        } else {
            sessionCookieCoordinator.clearInMemorySession(from: client)
        }
        error = "Could not restore your saved session.\u{00A0} Sign in again."
        isAuthenticated = false
    }

    var hasActiveCommandWork: Bool {
        !busyOperations.isEmpty
    }

    func isBusy(_ operationID: String) -> Bool {
        busyOperations.contains(operationID)
    }

    func isAccountActive(_ account: ConnectedAccount) -> Bool {
        if let pendingAccountId {
            return account.id == pendingAccountId
        }
        return account.isActive == true
    }

    /// Switch the active account.  Shared by the Account & Settings rows and the Home hero
    /// picker so both take the same path: same command, same operation id, same busy
    /// handling, one post-switch snapshot reload.
    func activateAccount(_ account: ConnectedAccount) async {
        await submit(
            "account.activate",
            payload: ["accountId": account.id],
            operationID: "account.activate:\(account.id)"
        )
    }

    func displayedActiveAccount(in snapshot: MobileSnapshot) -> ConnectedAccount? {
        if let pendingAccountId,
           let pending = snapshot.connectedAccounts.first(where: { $0.id == pendingAccountId }) {
            return pending
        }
        return snapshot.readiness.activeConnectedAccount
            ?? snapshot.connectedAccounts.first(where: { $0.isActive == true })
    }

    /// Derive on-card approve/reject feedback: sending → queued/running → succeeded/failed.
    func proposalActionFeedback(proposalId: String) -> ProposalActionFeedback? {
        let approveOp = "proposal.approve:\(proposalId)"
        let rejectOp = "proposal.reject:\(proposalId)"
        if busyOperations.contains(approveOp) {
            return .sending(action: .approve)
        }
        if busyOperations.contains(rejectOp) {
            return .sending(action: .reject)
        }
        if let notice = proposalNotices[proposalId] {
            if let result = moneyActionResult, result.matches(notice.action, proposalId: proposalId) {
                return proposalFeedback(from: result, command: nil)
            }
            return .failed(action: notice.action, message: notice.message)
        }
        guard
            let commandID = proposalCommandIds[proposalId],
            let command = recentCommand(id: commandID)
        else {
            return nil
        }
        let action: ProposalActionFeedback.ProposalAction =
            command.commandType == "proposal.reject" ? .reject : .approve
        switch command.status {
        case "queued", "running":
            return .pending(action: action, status: command.status)
        case "failed":
            if let result = MoneyActionResult.classify(command: command) {
                return proposalFeedback(from: result, command: command)
            }
            let detail = command.error?.trimmingCharacters(in: .whitespacesAndNewlines)
            let message = (detail?.isEmpty == false)
                ? detail!
                : "Command failed — check Activity for details."
            return .failed(action: action, message: message)
        case "succeeded":
            if action == .approve, command.result != nil,
               let result = MoneyActionResult.classify(command: command) {
                return proposalFeedback(from: result, command: command)
            }
            return .succeeded(action: action)
        default:
            return nil
        }
    }

    /// Folds every `recentCommands` entry that carries `commandID` through the same
    /// duplicate policy the tracker uses (`MobileCommand.foldDuplicate`).  A naive
    /// `first(where:)` could select the stale member of a duplicated id and show the card
    /// stuck in `queued` while `reconcile` already saw the terminal update.
    private func recentCommand(id commandID: String) -> MobileCommand? {
        guard let commands = snapshot?.recentCommands else { return nil }
        var folded: MobileCommand?
        for command in commands where command.id == commandID {
            guard let current = folded else {
                folded = command
                continue
            }
            folded = MobileCommand.foldDuplicate(existing: current, incoming: command)
        }
        return folded
    }

    private func proposalFeedback(
        from result: MoneyActionResult,
        command: MobileCommand?
    ) -> ProposalActionFeedback {
        let action: ProposalActionFeedback.ProposalAction = result.action == .reject ? .reject : .approve
        switch result.kind {
        case .success:
            if result.action == .approve, let status = command?.result?.status, !status.isEmpty {
                return .placementSettled(action: action, status: status, reasons: command?.result?.reasons)
            }
            return .succeeded(action: action)
        case .failed:
            return .failed(action: action, message: result.message)
        case .retryable:
            return .retryable(action: action, message: result.message)
        }
    }

    func dismissMoneyActionResult() {
        moneyActionResult = nil
    }

    /// XCTest seam and the reconcile path.  Sets the alert result for approve, reject, and cancel.
    func recordResolvedCommand(_ command: MobileCommand) {
        guard let result = MoneyActionResult.classify(command: command) else { return }
        let proposalId = proposalCommandIds.first(where: { $0.value == command.id })?.key
        moneyActionResult = result.scoped(to: proposalId)
    }

    /// XCTest seam.  Submit writes the same notice when an approve or reject fails.
    func stageProposalNotice(
        proposalId: String,
        action: ProposalActionFeedback.ProposalAction,
        message: String
    ) {
        proposalNotices[proposalId] = (message: message, action: action)
    }

    /// XCTest seam.  Marks an operation busy the way `submit` does before the broker returns.
    func armBusyOperation(_ operationID: String) {
        busyOperations.insert(operationID)
    }

    /// The account-switch cache wipe drops the attempt tracker, so reconcile can no
    /// longer see the activate command and its operation id stays busy forever.
    /// Re-seed that one attempt and let reconcile release it.
    func finishAccountSwitch(_ command: MobileCommand, operationID: String, payload: [String: Any]) {
        _ = commandAttemptTracker.idempotencyKey(
            operationID: operationID,
            commandType: command.commandType,
            payload: payload
        )
        commandAttemptTracker.track(command, operationID: operationID)
        busyOperations.insert(operationID)
        reconcileTrackedCommands([command])
    }

    func stagePendingAccountSwitch(_ accountId: String) {
        pendingAccountId = accountId
        // A switch the server never confirms — the account may be draining, so it can never
        // become active — must not leave the account picker disabled forever.
        pendingSwitchTimeoutTask?.cancel()
        pendingSwitchTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(Self.pendingAccountSwitchTimeout))
            guard !Task.isCancelled else { return }
            guard let self, self.pendingAccountId == accountId else { return }
            self.pendingAccountId = nil
            self.error = "The account switch did not finish.\u{00A0} Try again."
        }
    }

    /// How long a pending account switch may stay pending before the picker gives up.
    private static let pendingAccountSwitchTimeout: TimeInterval = 20
    @ObservationIgnored private var pendingSwitchTimeoutTask: Task<Void, Never>?

    /// Clears the pending switch and the timeout that belongs to it.
    private func clearPendingAccountSwitch() {
        pendingAccountId = nil
        pendingSwitchTimeoutTask?.cancel()
        pendingSwitchTimeoutTask = nil
    }

    func isSnapshotStale(at now: Date = Date()) -> Bool {
        guard let lastUpdatedAt else { return snapshot != nil }
        return now.timeIntervalSince(lastUpdatedAt) > 180
    }

    /// When the snapshot is stale, do not trust cached `marketSession` from the server payload.
    func displayMarketSession(for snapshot: MobileSnapshot, at now: Date = Date()) -> String {
        guard isSnapshotStale(at: now) else { return snapshot.marketSession }
        return NYSEMarketSession.sessionKey(now: now) ?? snapshot.marketSession
    }

    func deriveRunState(for snapshot: MobileSnapshot, at now: Date = Date()) -> RunStateWord {
        deriveRunStateWord(
            snapshot: snapshot,
            useDeviceMarketSession: isSnapshotStale(at: now),
            now: now
        )
    }

    /// Capability discovery from the server-advertised control catalog
    /// (`snapshot.catalog.commands[].type`).  Two deliberate fallbacks:
    /// - No snapshot yet, no catalog field, or an empty `commands` array means the server did
    ///   not answer the question — assume supported, so an older server (or a payload that
    ///   drops the field) never silently disables working controls.
    /// - Protective commands are never gated on this (see `canSubmit`): a halt must not depend
    ///   on the catalog decoding correctly.
    func serverAdvertises(_ commandType: String) -> Bool {
        guard let catalog = snapshot?.catalog, catalog.describesCommands else { return true }
        return catalog.advertisedCommandTypes.contains(commandType)
    }

    func canSubmit(_ commandType: String, at now: Date = Date()) -> Bool {
        if Self.protectiveCommands.contains(commandType) {
            return true
        }
        // A command this deployment does not advertise would be rejected by the server's
        // `isMobileCommandType` check anyway — refuse it here instead of spending a round
        // trip to collect a 400.
        if !serverAdvertises(commandType) {
            return false
        }
        // Account switch is a pure active-pointer flip on the server (now also executes
        // immediately, outside the strategy.run_once queue). It must remain available when
        // portfolio/snapshot data is stale — that is exactly when users try to switch away
        // from a stuck/stale context. Requires any loaded snapshot so we still know accounts.
        if commandType == "account.activate" {
            return snapshot != nil
        }
        // Cancel is exempt for the same reason, more sharply: a flaky connection — which is what
        // a stale snapshot usually means — is exactly when someone reaches for the cancel button.
        // Safe to allow on a stale view because the SERVER re-validates: the mobile lane runs
        // `cancelWorkingOrder` with `requireWorkingOrder: true` and refuses with 404/409 when the
        // order is no longer working or is not in the selected account, so a stale tap collects an
        // honest error instead of cancelling the wrong thing.  Requires any loaded snapshot so we
        // still have an order row and an account number to send.
        if commandType == "order.cancel" {
            return snapshot != nil
        }
        // Owner Approve is the same class of exemption: a stale or failed snapshot is
        // exactly when a pending card looks stuck (Retry Red Team is a long LLM, then
        // `load()` can miss the 30s mobile timeout).  The server re-validates the
        // `proposed -> placing` claim and the halt / Exit-only / liquidating fence, so a
        // stale tap collects an honest error instead of placing the wrong order.
        // Requires any loaded snapshot so we still have a proposal id and account.
        //
        // 2026-09-23 MM (held-batch): PARTIAL DATA overrides that exemption.  When
        // `partialData == true`, at least one money-path collection element was dropped
        // during decode (a malformed position / order / pending proposal).  Approving a
        // visible card when a non-visible one might be pending is a CLASS of bug worse
        // than staleness, because the user has no UI affordance to know a card is missing.
        // Block until the next refresh lands a clean decode.  Read-only commands
        // (cancel, account switch, browse) keep working — only the destructive approval
        // path is gated.
        if commandType == "proposal.approve" {
            guard snapshot != nil else { return false }
            return !partialData
        }
        guard let snapshot, !isSnapshotStale(at: now) else { return false }
        if Self.readinessDependentCommands.contains(commandType) {
            return snapshot.readiness.hasAccount && snapshot.readiness.hasUniverse
        }
        return true
    }

    func load() async {
        await ensurePersistedSessionRestoredBeforeAuthenticatedRequests()
        loadGeneration &+= 1
        let generation = loadGeneration
        let shouldReportSessionExpiry = hasInitialized || isAuthenticated
        initializationCancelled = false
        isRefreshing = true
        activeLoads += 1
        defer {
            activeLoads -= 1
            if generation == loadGeneration {
                isRefreshing = false
                hasInitialized = true
            }
            // A stream event that arrived while this load was on the wire gets its own
            // refresh now that the wire is free.
            if activeLoads == 0, reloadPending, !reloadInFlight {
                performScheduledReload()
            }
        }
        do {
            // When the fetch STARTED.  A fetch that starts after a stream event arrived
            // already carries that event's effect, so it does not need a second one.
            lastSnapshotFetchStartedAt = Date()
            let (loadedSnapshot, rawData) = try await fetchSnapshotWithNetworkRetry(
                timeout: 45,
                generation: generation
            )
            guard generation == loadGeneration else { return }
            snapshot = loadedSnapshot
            SnapshotCache.save(rawData)
            hasCachedSnapshot = true
            lastUpdatedAt = Date()
            snapshotLoadFailed = false
            partialData = loadedSnapshot.partialData
            isAuthenticated = true
            error = nil
            persistAuthSessionCookies()
            if let pendingAccountId,
               loadedSnapshot.connectedAccounts.contains(where: { $0.id == pendingAccountId && $0.isActive == true })
                || loadedSnapshot.readiness.activeConnectedAccount?.id == pendingAccountId {
                self.pendingAccountId = nil
            }
            reconcileTrackedCommands(loadedSnapshot.recentCommands)
        } catch is CancellationError {
            noteCancelledInitialization(generation: generation)
            return
        } catch let caught {
            guard generation == loadGeneration else { return }
            // URLSession wraps task cancellation as URLError.cancelled inside
            // MobileAPIError.network. That is not a failed load.
            if MobileAPIError.isUserCancellation(caught) {
                noteCancelledInitialization(generation: generation)
                return
            }
            snapshotLoadFailed = true
            if snapshot == nil {
                applyAuthAwareError(caught, showUnauthorizedMessage: shouldReportSessionExpiry)
            } else if let apiError = caught as? MobileAPIError, case .unauthorized = apiError {
                applyAuthAwareError(caught, showUnauthorizedMessage: shouldReportSessionExpiry)
            } else {
                // Cached snapshot stays on screen; do not keep a prior transient error banner.
                error = nil
            }
        }
    }

    private func noteCancelledInitialization(generation: Int) {
        if generation == loadGeneration, !isAuthenticated {
            initializationCancelled = true
        }
    }

    func startEvents() {
        eventTask?.cancel()
        eventTask = Task { [weak self, client] in
            var retryDelay: Double = 1.0
            while !Task.isCancelled {
                do {
                    // onConnect fires ONCE, when the stream response is established.  The
                    // old per-line call fired on every received line (including the 25 s
                    // ": ping" heartbeats) and each assignment published `objectWillChange`
                    // even when the value was unchanged, so every store-observing view
                    // re-rendered per line.  The indicator is still truthful on a healthy
                    // idle stream: establishment is the proof.
                    try await client.events(onConnect: {
                        Task { @MainActor [weak self] in
                            self?.markStreamConnected()
                        }
                    }, onEvent: { eventName in
                        Task { @MainActor [weak self] in
                            self?.handleStreamEvent(eventName)
                        }
                    })
                    retryDelay = 1.0
                    if !Task.isCancelled {
                        self?.markStreamDisconnected()
                    }
                } catch is CancellationError {
                    return
                } catch {
                    self?.markStreamDisconnected()
                    // SSE sockets drop often (Cloudflare/QUIC resets, idle gaps). Reconnect
                    // quietly when we already have data; only surface 401/403 or a blank screen.
                    if let apiError = error as? MobileAPIError, case .unauthorized = apiError {
                        self?.applyAuthAwareError(apiError, preserveTransientMessage: false)
                    } else if self?.snapshot == nil {
                        self?.applyAuthAwareError(error, preserveTransientMessage: true)
                    }
                    if self?.isAuthenticated != true { return }
                    retryDelay = min(30.0, retryDelay * 1.5)
                    
                    // Polling fallback: if the stream drops, reload the snapshot
                    // while we wait for the backoff timer to reconnect.
                    Task { @MainActor [weak self] in
                        self?.scheduleReload()
                    }
                }

                let jitter = Double.random(in: 0.1...0.5)
                let delayNanoseconds = UInt64((retryDelay + jitter) * 1_000_000_000)
                do {
                    try await Task.sleep(nanoseconds: delayNanoseconds)
                } catch {
                    return
                }
            }
        }
    }

    func stopEvents() {
        eventTask?.cancel()
        eventTask = nil
        reloadThrottleTask?.cancel()
        reloadThrottleTask = nil
        // A refresh that is already on the wire goes down with the stream: after a
        // sign-out it must not fetch a snapshot for a session that is gone.
        reloadTask?.cancel()
        reloadTask = nil
        reloadPending = false
        reloadInFlight = false
        pendingReloadEventAt = nil
        markStreamDisconnected()
    }

    /// Only a real transition publishes.  With `@Observable` a property write notifies
    /// only the views that read that property, but the write itself still happens on every
    /// assignment — so an unconditional `isStreamConnected = true` on every received line
    /// woke every reader of that flag on every line.  The guard keeps it to one.
    private func markStreamConnected() {
        guard !isStreamConnected else { return }
        isStreamConnected = true
    }

    private func markStreamDisconnected() {
        guard isStreamConnected else { return }
        isStreamConnected = false
    }

    /// A stream event only refreshes the snapshot when it changes something the app
    /// renders.  The Coach transcript and the learning queue are not part of the snapshot,
    /// so those events cost nothing.  Everything else — including an event name this
    /// build does not know — gets one coalesced refresh.
    static func streamEventNeedsSnapshot(_ eventName: String?) -> Bool {
        guard let eventName, !eventName.isEmpty else { return true }
        // Exact names only.  A suffix match would silently swallow a future event that
        // happens to end the same way and leave the snapshot stale.
        if eventName == "chat-turn" || eventName == "dashboard.chat-turn" { return false }
        if eventName == "pending-learned-change" || eventName == "dashboard.pending-learned-change" { return false }
        return true
    }

    private func handleStreamEvent(_ eventName: String?) {
        markStreamConnected()
        guard Self.streamEventNeedsSnapshot(eventName) else { return }
        pendingReloadEventAt = Date()
        scheduleReload()
    }

    /// True when the client holds a live session cookie.  A signed-out cold start has
    /// nothing to fetch, and a snapshot probe would only 401.
    var hasSessionCookie: Bool {
        !client.authSessionCookies().isEmpty
    }

    /// True when the last Keychain restore failed in a way that can be retried (the
    /// device was locked).  The launch path must still call `load()` in that case, because
    /// `load()` is what retries the restore.
    var isPersistedSessionRestorePending: Bool {
        persistedSessionRestoreAwaitingRetry
    }

    /// Ends the launch without a network round trip.  Used by the signed-out cold start,
    /// where the snapshot probe could only fail.
    func markInitializedSignedOut() {
        hasInitialized = true
        isAuthenticated = false
        isRefreshing = false
    }

    @discardableResult
    func submit(
        _ commandType: String,
        payload: [String: Any] = [:],
        operationID: String? = nil
    ) async -> Bool {
        let operationID = operationID ?? commandType
        guard !busyOperations.contains(operationID) else { return false }
        // Clear the previous failure BEFORE this attempt runs.  An identical message from a
        // repeated failing submit must be a NEW value (nil -> message) or SwiftUI's onChange
        // never fires and the second failure is silent (Kody 68skhu/68snPz).  The toast path
        // in StoreTransientAlerts dismisses the error right after presenting, which keeps
        // this reset a no-op in the common case.
        error = nil
        guard canSubmit(commandType) else {
            error = unavailableMessage(for: commandType)
            return false
        }
        let idempotencyKey = commandAttemptTracker.idempotencyKey(
            operationID: operationID,
            commandType: commandType,
            payload: payload
        )
        busyOperations.insert(operationID)
        if commandType == "account.activate", let accountId = payload["accountId"] as? String {
            stagePendingAccountSwitch(accountId)
        }
        let proposalId = payload["proposalId"] as? String
        let proposalAction: ProposalActionFeedback.ProposalAction? = {
            switch commandType {
            case "proposal.approve": return .approve
            case "proposal.reject": return .reject
            default: return nil
            }
        }()
        if let proposalId, proposalAction != nil {
            proposalNotices.removeValue(forKey: proposalId)
        }

        do {
            let command = try await client.submit(
                commandType: commandType,
                payload: payload,
                idempotencyKey: idempotencyKey
            )
            commandAttemptTracker.track(command, operationID: operationID)
            if let proposalId, proposalAction != nil {
                proposalCommandIds[proposalId] = command.id
            }
            // Stop / other immediate commands return terminal in the POST body, so
            // drop the spinner before the snapshot reload.  Account switch is the
            // exception: the Use row must stay busy until the new snapshot arrives,
            // otherwise the sheet looks dead and then snaps to the requested account.
            if commandType == "account.activate" {
                if command.didFail {
                    clearPendingAccountSwitch()
                    reconcileTrackedCommands([command])
                } else {
                    clearAccountScopedCachesForAccountSwitch()
                    await load()
                    if let pending = pendingAccountId,
                       snapshot?.readiness.activeConnectedAccount?.id != pending,
                       snapshot?.connectedAccounts.first(where: { $0.id == pending })?.isActive != true {
                        error = "Switched accounts.\u{00A0} Waiting for the new portfolio to load."
                    }
                    finishAccountSwitch(command, operationID: operationID, payload: payload)
                }
            } else {
                if commandType.hasPrefix("proposal.") {
                    // Queue ACK is enough to leave "Sending…".  A slow snapshot
                    // reload must not lock the card on a 30s timeout.
                    busyOperations.remove(operationID)
                }
                reconcileTrackedCommands([command])
                await load()
                reconcileTrackedCommands([command])
            }
            if command.didFail, let proposalId, let proposalAction,
               MoneyActionResult.classify(command: command) == nil {
                let detail = command.error?.trimmingCharacters(in: .whitespacesAndNewlines)
                proposalNotices[proposalId] = (
                    message: (detail?.isEmpty == false)
                        ? detail!
                        : "The queued action was \(command.status).",
                    action: proposalAction
                )
            }
            return !command.didFail
        } catch is CancellationError {
            if commandType == "account.activate" { clearPendingAccountSwitch() }
            busyOperations.remove(operationID)
            return false
        } catch let caught {
            if commandType == "account.activate" { clearPendingAccountSwitch() }
            if shouldReleaseCommandAttempt(after: caught) {
                commandAttemptTracker.release(operationID: operationID)
            }
            // Network/decoding errors keep the idempotency key for an explicit retry, but they do
            // not leave the control visually locked when no command id was confirmed.
            busyOperations.remove(operationID)
            if let apiError = caught as? MobileAPIError, case .unauthorized = apiError {
                applyAuthAwareError(caught)
                return false
            }
            if let result = MoneyActionResult.classify(commandType: commandType, transportError: caught) {
                moneyActionResult = result.scoped(to: proposalId)
                if let proposalId, let proposalAction {
                    proposalNotices[proposalId] = (message: result.message, action: proposalAction)
                }
                return false
            }
            if let proposalId, let proposalAction {
                proposalNotices[proposalId] = (
                    message: caught.localizedDescription,
                    action: proposalAction
                )
            }
            applyAuthAwareError(caught)
            return false
        }
    }

    /// On-demand single-symbol quote for `SymbolInfoSheet`. Unlike `load()`, this does not touch
    /// `snapshot`/`error`/`isRefreshing` — the sheet owns its own loading/error state, and
    /// `client` is otherwise private to this store, so views reach it through this passthrough.
    func fetchSymbolQuote(_ symbol: String) async throws -> SymbolQuoteInfo {
        try await client.symbolQuote(symbol)
    }

    func fetchSymbolDesk(_ symbol: String) async throws -> SymbolDeskInfo {
        try await client.symbolDesk(symbol)
    }

    /// Read-only learned-context list for the Intelligence hub's learning inbox.
    func fetchLearnedContext() async throws -> [LearnedContextItem] {
        try await client.learnedContext()
    }

    /// One batched live-price read for the watchlist chips.
    ///
    /// Cheap by contract: GET `/api/watchlist` returns every watched symbol's quote in a
    /// single response (broker snapshot first, cascade fallback server-side).  Called on
    /// the Assets screen's appearance and whenever a newer snapshot lands, with a short
    /// throttle so an event burst cannot turn into a request burst.  The throttle is
    /// bypassed whenever the watched-symbol SET changed since the last attempt, so a newly
    /// added symbol gets its price on the very next snapshot instead of waiting out the
    /// 20 s floor (Kody 68skh1).  Failures are silent — the previous prices stay on screen
    /// and a missing symbol shows "—", because a price strip is not a reason to interrupt
    /// trading.
    func refreshWatchlistQuotes(force: Bool = false) async {
        guard isAuthenticated else { return }
        guard let symbols = snapshot?.watchlist, !symbols.isEmpty else {
            watchlistQuotes = [:]
            watchlistPriceDelay = nil
            watchlistQuoteSymbols = []
            return
        }
        let wanted = Set(symbols.map { $0.symbol.uppercased() })
        // A set change is itself a refresh trigger: the last fetch cannot have covered
        // symbols that were not on it.
        let setChanged = watchlistQuoteSymbols != wanted
        if !force, !setChanged, let watchlistQuotesUpdatedAt,
           Date().timeIntervalSince(watchlistQuotesUpdatedAt) < Self.watchlistQuoteRefreshInterval {
            return
        }
        // Recorded at ATTEMPT time, not success time: a failed fetch for a changed set
        // still counts as having covered it, and the ordinary throttle covers retries.
        watchlistQuoteSymbols = wanted
        do {
            let response = try await client.watchlistQuotes()
            guard isAuthenticated else { return }
            var result: [String: WatchlistQuote] = [:]
            for (key, quote) in response.quotes ?? [:] {
                let symbol = key.uppercased()
                guard wanted.contains(symbol) else { continue }
                result[symbol] = quote
            }
            watchlistQuotes = result
            watchlistPriceDelay = response.priceDelay
            watchlistQuotesUpdatedAt = Date()
        } catch {
            // Silent toward the UI by design: the chips keep their last price, and the next
            // snapshot event retries.  A cancelled request (screen dismissed) is not a
            // failure.  A DECODE failure is a contract break, though — the explicit items
            // decode now throws for one (Kody 68snYf) — so report it while the previous
            // prices stay on screen.
            if case MobileAPIError.decoding = error {
                SentrySDK.capture(
                    message: "MobileStore.refreshWatchlistQuotes: /api/watchlist payload failed to decode"
                ) { scope in
                    scope.setLevel(.warning)
                }
            }
            return
        }
    }

    func watchlistQuote(for symbol: String) -> WatchlistQuote? {
        watchlistQuotes[symbol.uppercased()]
    }

    private static let watchlistQuoteRefreshInterval: TimeInterval = 20

    /// ST-4687: stage a Coach draft as a proposal (POST `/api/proposals/from-draft`, the web
    /// assistant card's bridge).  Not a mobile command — the route re-runs the policy gate and
    /// the existing approve path stays authoritative.  Returns the new (or already-existing)
    /// proposal id, or nil when the server answered without one.
    func stageDraftAsProposal(_ draft: ChatDraft) async throws -> String? {
        try await client.stageDraftAsProposal(draft: CoachDraftStaging.wirePayload(from: draft))
    }


    func fetchChatHistory() async throws -> [ChatTurn] {
        try await client.chatHistory()
    }

    func sendChat(message: String, model: String?, clientTurnId: String) async throws -> ChatReply {
        try await client.sendChat(message: message, model: model, clientTurnId: clientTurnId)
    }

    func clearChatHistory() async throws {
        try await client.clearChatHistory()
    }

    func fetchChatProviders() async throws -> [String: Bool] {
        try await client.chatProviders()
    }

    func fetchMarketScan(recoveryId: String? = nil) async throws -> MarketScanResponse {
        try await client.marketScan(recoveryId: recoveryId)
    }

    func fetchFullPolicy() async throws -> FullPolicy {
        try await client.fullPolicy()
    }

    func fetchSourceFeatures() async throws -> SourceFeaturesResponse {
        try await client.sourceFeatures()
    }

    func patchSourceFeatures(_ settings: [String: Any]) async throws -> SourceFeaturesResponse {
        try await client.patchSourceFeatures(settings)
    }

    func fetchStrategyModels(accountID: String) async throws -> StrategyModelReceipt {
        try await client.strategyModels(accountID: accountID)
    }

    func saveStrategyModels(
        accountID: String, revision: String, patch: [String: Any]
    ) async throws -> StrategyModelReceipt {
        try await client.saveStrategyModels(accountID: accountID, revision: revision, patch: patch)
    }

    func fetchLlmBudget() async throws -> LlmBudgetResponse {
        try await client.llmBudget()
    }

    func patchLlmBudget(_ body: [String: Any]) async throws -> LlmBudgetResponse {
        try await client.patchLlmBudget(body)
    }

    var needsAppConsent: Bool {
        snapshot?.readiness.requiresAppConsent == true
    }

    func acceptAppConsent() async {
        guard !isAcceptingConsent else { return }
        isAcceptingConsent = true
        defer { isAcceptingConsent = false }
        consentError = nil
        do {
            try await client.acceptAppConsent()
            error = nil
            await load()
        } catch {
            applyAuthAwareError(error)
            // The cover reads this outlet, never store.error — a failed post-consent
            // reload must not read as a consent failure, and a cancelled attempt leaves
            // the outlet empty instead of a stale leftover error.
            if !MobileAPIError.isUserCancellation(error) {
                if let apiError = error as? MobileAPIError {
                    consentError = apiError.errorDescription
                } else {
                    consentError = MobileAPIError.userFacingNetworkMessage(for: error) ?? error.localizedDescription
                }
            }
        }
    }

    func acknowledgeNotifications(ids: [String]) async {
        let unique = Array(Set(ids.filter { !$0.isEmpty }))
        guard !unique.isEmpty else { return }
        do {
            _ = try await client.acknowledgeNotifications(ids: unique)
            error = nil
            await load()
        } catch {
            applyAuthAwareError(error)
        }
    }

    func loadAccountDeletionPreview() async {
        guard !isDeletingAccount else { return }
        isDeletingAccount = true
        defer { isDeletingAccount = false }
        do {
            deletionRequest = try await client.accountDeletionPreview()
            error = nil
        } catch {
            applyAuthAwareError(error)
        }
    }

    func clearAccountDeletionPreview() {
        deletionRequest = nil
    }

    func confirmAccountDeletion(typedIdentity: String, typedText: String) async -> URL? {
        guard deletionRequest != nil, !isDeletingAccount else { return nil }
        isDeletingAccount = true
        defer { isDeletingAccount = false }
        do {
            let result = try await client.confirmAccountDeletion(
                typedIdentity: typedIdentity,
                typedText: typedText
            )
            // The HTTP success is authoritative. Clear cookies and all in-memory account state
            // before inspecting optional receipt fields so response drift cannot preserve access.
            clearLocalSession()
            return client.resolvedURL(result.logoutUrl ?? "/logout")
        } catch {
            applyAuthAwareError(error)
            return nil
        }
    }

    func dismissError() {
        error = nil
    }

    /// Show one non-blocking notice.  A newer toast replaces the current one; the
    /// presentation layer owns the auto-dismiss timer.
    func presentToast(_ toast: AppToast) {
        self.toast = toast
    }

    /// Dismiss, but only the toast the caller means: an older timer must not clear a
    /// newer notice that arrived while it was sleeping.
    func dismissToast(id: UUID? = nil) {
        if let id, toast?.id != id { return }
        toast = nil
    }

    func dismissSuccess() {
        successMessage = nil
    }

    /// Re-register this device's APNs token under the session that just began.
    ///
    /// The server returns 409 when the token still belongs to another account. That refusal
    /// is surfaced once. This call is the one attempt for the new session. A fresh 409
    /// stops later callbacks until the next sign-in.
    private func claimPushTokenForCurrentSession() async {
        await PushNotificationCoordinator.shared.registerIfAlreadyAuthorized()
    }

    /// Drops the previous account's push row. The shared cookie jar is left alone.
    /// A broker-account switch does not call this on its own: that switch keeps the same user.
    func releasePushForAccountChange(priorCookies: [HTTPCookie]) async {
        await pushTokenRelease.relinquishTokenForAccountChange(priorCookies: priorCookies)
    }

    func loginWithApple(identityToken: String, name: String?, nonce: String) async {
        guard !isSigningIn else { return }
        guard MobileAuthNonce.isServerIssued(nonce) else {
            error = MobileAuthStartFailure.appleNonceUnavailable
            return
        }
        isSigningIn = true
        defer { isSigningIn = false }
        let priorCookies = ownedSessionCookies()
        do {
            _ = try await client.loginWithApple(identityToken: identityToken, name: name, nonce: nonce)
            isAuthenticated = true
            error = nil
            await rebindPushAfterSuccessfulLogin(priorCookies: priorCookies)
            await load()
            if isAuthenticated {
                persistAuthSessionCookies()
                if opensEventStreamOnSignIn { startEvents() }
                if claimsPushOnSignIn { await claimPushTokenForCurrentSession() }
            }
        } catch {
            self.error = "Apple Sign-In failed: \(error.localizedDescription)"
        }
    }

    func loginWithWebAuthCode(_ code: String, verifier: String) async {
        guard !isSigningIn else { return }
        isSigningIn = true
        defer { isSigningIn = false }
        let priorCookies = ownedSessionCookies()
        do {
            try await client.exchangeWebAuthCode(code, verifier: verifier)
            await rebindPushAfterSuccessfulLogin(priorCookies: priorCookies)
            await load()
            if isAuthenticated {
                persistAuthSessionCookies()
                if opensEventStreamOnSignIn { startEvents() }
                if claimsPushOnSignIn { await claimPushTokenForCurrentSession() }
            } else if error == nil {
                error = "Authentication failed after web sign-in.\u{00A0} Try again."
            }
        } catch {
            self.error = "Web sign-in could not be completed.\u{00A0} Try again."
        }
    }

    /// The login response has already replaced the session cookies. The previous
    /// account's cookies ride on an isolated DELETE and this method does not read
    /// or write the shared jar. A cookie rotation that lands during the DELETE stays.
    /// Registration waits until load confirms that session. A failed login never
    /// reaches this method, so the old session keeps its push row.
    private func rebindPushAfterSuccessfulLogin(priorCookies: [HTTPCookie]) async {
        await releasePushForAccountChange(priorCookies: priorCookies)
    }

    private func ownedSessionCookies() -> [HTTPCookie] {
        (sessionCookieStorage.cookies ?? []).filter { client.ownsCookie($0) }
    }

    private var sessionCookieStorage: HTTPCookieStorage {
        client.sessionCookieJar
    }

    /// Explicit sign-out. Session cookies stay until the authenticated push delete finishes.
    func signOut() async {
        stopEvents()
        clearPresentedAccountState()
        busyOperations = []
        // The pending-switch timeout belongs to the session that is going away.  Left
        // asleep it could wake during a later switch and clear it.
        clearPendingAccountSwitch()
        isRefreshing = false
        isAuthenticated = false
        hasInitialized = true
        removeAccountScopedPersistence()
        sessionEpoch &+= 1
        await pushTokenRelease.signOutAndForgetToken()
        if let message = clearSessionCookiesReportingFailure() {
            error = message
        }
    }

    func clearLocalSession() {
        clearAccountScopedUIState()
        clearPersistedSessionCredentials()
    }

    /// XCTest seam: bind a proposal card to a `recentCommands` row without a network submit.
    func bindProposalCommand(proposalId: String, commandId: String) {
        proposalCommandIds[proposalId] = commandId
    }

    /// Drops the previous account's caches and in-memory stores without ending the session.
    /// Cookies, the pending account id, and the in-flight switch spinner stay.
    func clearAccountScopedCachesForAccountSwitch() {
        clearPresentedAccountState()
        isRefreshing = true
        sessionEpoch &+= 1
        removeAccountScopedPersistence()
    }

    /// In-memory account state only — leaves cookies and the disk snapshot row intact so an
    /// authenticated push delete can still run after sign-out begins.  A session that merely
    /// expires also comes through here, and that path cannot send the delete.
    func clearAccountScopedUIState() {
        stopEvents()
        PushNotificationCoordinator.shared.forgetTokenLocally()
        clearPresentedAccountState()
        busyOperations = []
        pendingAccountId = nil
        isRefreshing = false
        isAuthenticated = false
        hasInitialized = true
    }

    private func clearPresentedAccountState() {
        loadGeneration &+= 1
        snapshot = nil
        lastUpdatedAt = nil
        snapshotLoadFailed = false
        partialData = false
        deletionRequest = nil
        proposalCommandIds = [:]
        proposalNotices = [:]
        watchlistQuotes = [:]
        watchlistPriceDelay = nil
        watchlistQuotesUpdatedAt = nil
        watchlistQuoteSymbols = []
        commandAttemptTracker.removeAll()
        error = nil
        successMessage = nil
        toast = nil
        moneyActionResult = nil
    }

    private func clearPersistedSessionCredentials() {
        clearSessionCookies()
        removeAccountScopedPersistence()
        sessionEpoch &+= 1
    }

    private func clearSessionCookies() {
        _ = clearSessionCookiesReportingFailure()
    }

    @discardableResult
    private func clearSessionCookiesReportingFailure() -> String? {
        // Sign-out drops every first-party cookie in the client jar, not only the auth
        // session cookie, so no CSRF or callback cookie outlives the signed-in session.
        let jar = client.sessionCookieJar
        for cookie in jar.cookies ?? [] where client.ownsCookie(cookie) {
            jar.deleteCookie(cookie)
        }
        do {
            try sessionCookieCoordinator.clearSession(from: client)
            return nil
        } catch {
            Self.sessionLog.error(
                "Sign-out session clear failed: \(error.localizedDescription, privacy: .public)"
            )
            sessionCookieCoordinator.clearInMemorySession(from: client)
            return "Sign-out could not clear the saved session.\u{00A0} Try again."
        }
    }

    func persistAuthSessionCookies() {
        do {
            try sessionCookieCoordinator.persistSession(from: client)
        } catch {
            if self.error == nil {
                self.error = "Could not save your session for the next launch.\u{00A0} Sign in again if needed after closing the app."
            }
        }
    }

    func authSessionCookiesForWebView() -> [HTTPCookie] {
        sessionCookieCoordinator.sessionCookies(for: client)
    }

    /// The cached snapshot file plus every URL cache this client can read back.
    /// Device preferences (tab layout, Coach model) are not account data and stay.
    private func removeAccountScopedPersistence() {
        SnapshotCache.remove()
        hasCachedSnapshot = false
        URLCache.shared.removeAllCachedResponses()
        client.session.configuration.urlCache?.removeAllCachedResponses()
    }

    /// Coalesces stream events into snapshot refreshes.
    ///
    /// The old code reloaded on EVERY payload event, so one approve cost about three full
    /// snapshot downloads: the command's own refresh, plus one for the command event, plus
    /// one for the run event it emitted.  This is a throttle with a trailing edge — a burst
    /// collapses into one download, and a continuous event stream still refreshes once per
    /// interval instead of starving the refresh forever.
    private func scheduleReload() {
        let now = Date()
        let earliest = (lastReloadStartedAt ?? .distantPast)
            .addingTimeInterval(Self.reloadThrottleInterval)
        let delay = max(0, earliest.timeIntervalSince(now))
        // Only the timer is cancelled.  A refresh that is already on the wire keeps
        // running — a newer event must never abort it.
        reloadThrottleTask?.cancel()
        reloadThrottleTask = Task { [weak self] in
            if delay > 0 {
                try? await Task.sleep(for: .seconds(delay))
            }
            guard !Task.isCancelled else { return }
            self?.performScheduledReload()
        }
    }

    /// Starts the coalesced refresh.
    private func performScheduledReload() {
        // A fetch that STARTED after the event arrived already carries that event's
        // effect — the server had already changed state when it emitted the event — so it
        // does not need a second one.
        if let fetched = lastSnapshotFetchStartedAt,
           let eventAt = pendingReloadEventAt,
           fetched > eventAt {
            pendingReloadEventAt = nil
            reloadPending = false
            return
        }
        pendingReloadEventAt = nil
        guard !reloadInFlight else {
            reloadPending = true
            return
        }
        // A command's own refresh (or a pull-to-refresh) is already on the wire.  Wait for
        // it instead of downloading a second snapshot beside it; the pending flag is picked
        // up when that load finishes.
        guard activeLoads == 0 else {
            reloadPending = true
            return
        }
        reloadInFlight = true
        lastReloadStartedAt = Date()
        reloadTask = Task { [weak self] in
            guard let self else { return }
            repeat {
                reloadPending = false
                await load()
            } while reloadPending && !Task.isCancelled
            reloadInFlight = false
        }
    }

    private func reconcileTrackedCommands(_ commands: [MobileCommand]) {
        let resolutions = commandAttemptTracker.reconcile(commands)
        for resolution in resolutions {
            busyOperations.remove(resolution.operationID)
            if let commandID = resolution.commandID,
               let command = foldedCommand(id: commandID, in: commands),
               MoneyActionResult.classify(command: command) != nil {
                recordResolvedCommand(command)
                continue
            }
            if resolution.status == "succeeded",
               resolution.operationID.hasPrefix(PolicyTightening.commandType) {
                successMessage = "Guardrails updated."
                continue
            }
            guard resolution.status == "failed" || resolution.status == "cancelled" else { continue }
            let detail = resolution.error?.trimmingCharacters(in: .whitespacesAndNewlines)
            error = detail?.isEmpty == false
                ? detail
                : "The queued action was \(resolution.status)."
        }
    }

    private func foldedCommand(id commandID: String, in commands: [MobileCommand]) -> MobileCommand? {
        var folded: MobileCommand?
        for command in commands where command.id == commandID {
            guard let current = folded else {
                folded = command
                continue
            }
            folded = MobileCommand.foldDuplicate(existing: current, incoming: command)
        }
        return folded
    }

    private func fetchSnapshotWithNetworkRetry(
        timeout: TimeInterval,
        generation: Int
    ) async throws -> (MobileSnapshot, Data) {
        let maxAttempts = MobileAPIHTTPRetryPolicy.snapshotStoreMaxAttempts
        for attempt in 0..<maxAttempts {
            do {
                // Only network errors are retried here; a 502/503/504 already got its
                // transport retry inside snapshotData and is terminal (reported once there).
                return try await client.snapshotData(
                    timeout: timeout,
                    captureFailures: false,
                    maxGatewayRetries: MobileAPIHTTPRetryPolicy.snapshotGatewayRetries(storeAttempt: attempt)
                )
            } catch let error as MobileAPIError {
                guard case .network(let underlying) = error else { throw error }
                if attempt >= maxAttempts - 1 {
                    // Only the terminal failure is reported: per-attempt capture in
                    // snapshotData is suppressed above, so a retry that recovers
                    // never mints a Sentry issue for the transient.
                    SentryTelemetry.captureAPIFailure(
                        error: underlying,
                        endpoint: "/api/mobile/snapshot"
                    )
                    throw error
                }
                let backoffNs: UInt64 = attempt == 0 ? 1_500_000_000 : 3_000_000_000
                try await Task.sleep(nanoseconds: backoffNs)
                guard generation == loadGeneration else { throw CancellationError() }
            }
        }
        throw CancellationError()
    }

    private func applyAuthAwareError(
        _ caught: Error,
        preserveTransientMessage: Bool = true,
        showUnauthorizedMessage: Bool = true
    ) {
        if let apiError = caught as? MobileAPIError, case .unauthorized = apiError {
            clearLocalSession()
            error = showUnauthorizedMessage ? apiError.localizedDescription : nil
            return
        }
        if preserveTransientMessage {
            if MobileAPIError.isUserCancellation(caught) { return }
            if let apiError = caught as? MobileAPIError {
                guard let description = apiError.errorDescription else {
                    error = nil
                    return
                }
                error = description
            } else if let message = MobileAPIError.userFacingNetworkMessage(for: caught) {
                error = message
            } else {
                error = caught.localizedDescription
            }
        }
    }

    private func shouldReleaseCommandAttempt(after error: Error) -> Bool {
        guard let apiError = error as? MobileAPIError else { return false }
        switch apiError {
        case .serverError, .unauthorized, .scanQuotesUnavailable, .deviceTokenConflict:
            return true
        case .network, .decoding:
            return false
        }
    }

    private func unavailableMessage(for commandType: String) -> String {
        if !serverAdvertises(commandType) {
            return "This version cannot run \(AppFormat.commandLabel(commandType)) yet."
        }
        if Self.readinessDependentCommands.contains(commandType),
           let snapshot,
           !snapshot.readiness.hasAccount || !snapshot.readiness.hasUniverse {
            return "Connect an account and configure a symbol universe before running the agent."
        }
        return "Pull to refresh, then try again.\u{00A0} Stop remains available."
    }

    private static let protectiveCommands: Set<String> = [
        "strategy.stop",
        "strategy.close_only",
        "strategy.liquidating",
        "proposal.reject"
    ]

    private static let readinessDependentCommands: Set<String> = [
        "strategy.run_once",
        "strategy.start"
    ]
}
