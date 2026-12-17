import Foundation

/// Phone-side replace-at-market of a STALE working limit order, submitted through the
/// `order.replace_at_market` mobile command (src/lib/mobile-api.ts → `replaceStaleLimitOrderWithMarket`
/// in src/lib/order-replacement.ts — the SAME replacement state machine, lease fencing, and built-in
/// live confirmation the web console's POST /api/orders/replace-market runs).
///
/// **Contract this file is written against** (quoted from the server):
/// - `case "order.replace_at_market": { const orderId = requireString(payload, "orderId", 128);
///   const accountNumber = asOptionalString(payload.accountNumber, 64); … }` — `accountNumber`
///   is the same STALE-VIEW GUARD the cancel carries (verified server-side when present).
/// - `liveConfirmation` is required on a broker/live account whenever the policy still has
///   typed confirmation on (`assertMarketReplaceConfirmation`): `{ orderId, accountNumber,
///   executionMode: "broker/live", remainingQuantity, typedText: "REPLACE LIVE <SYMBOL>" }`.
///   A mismatch is refused outright (409 live_confirmation_required on the web; a failed command
///   here) — the server is the authority, this file only computes the honest first guess.
/// - The command is in `IMMEDIATE_MOBILE_COMMAND_TYPES`, so the POST answers with a terminal
///   command rather than a queued one — the ordinary `store.submit` path already handles both.
///
/// **Stale gate** mirrors the web Orders screen exactly (app/console/orders/lib.ts, which
/// mirrors src/lib/stale-limit-orders.ts): limit / stop-limit only, working (the snapshot route
/// already filters orders to working states, and this is re-checked for the UserDefaults-cached
/// snapshot), unfilled remainder > 0, and at least `policy.staleLimitOrderMinutes` old (default
/// 15; a 0/negative threshold disables stale detection, same as the console).  Stale ⇔ the
/// server accepts; offering the control exactly where the server would accept it is the whole
/// point (see OrderCancellation for the same philosophy on cancel).
enum OrderReplacement {
    static let commandType = "order.replace_at_market"

    /// Mirrors MARKET_REPLACE_TYPES in src/lib/order-replacement.ts — the only order types the
    /// replace endpoint accepts.
    static let replaceableTypes: Set<String> = ["limit", "stop_limit"]

    /// Mirrors DEFAULT_POLICY.staleLimitOrderMinutes (src/lib/defaults.ts).
    static let defaultStaleLimitMinutes = 15

    static func isReplaceableType(_ type: String?) -> Bool {
        replaceableTypes.contains((type ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    }

    /// Mirrors staleThresholdMinutes (app/console/orders/lib.ts): policy value, defaulting to
    /// 15; 0 (or negative) disables stale detection.  nil policy field (old payload) → default.
    static func staleThresholdMinutes(policyStaleLimitOrderMinutes: Int?) -> Int {
        guard let threshold = policyStaleLimitOrderMinutes else { return defaultStaleLimitMinutes }
        return threshold > 0 ? threshold : 0
    }

    /// Whole minutes since the broker accepted the order; nil when createdAt is unparseable or
    /// in the future (clock skew) — the server skips those too.  Parses through the app's
    /// existing AppFormat.date helpers (same ISO-8601 forms the rest of the app reads).
    static func ageMinutes(createdAt: String?, now: Date = Date()) -> Int? {
        guard let createdAt, let created = AppFormat.date(createdAt), created <= now else { return nil }
        return Int(now.timeIntervalSince(created) / 60)
    }

    /// True exactly when the server's replacement precondition would accept this order right
    /// now: replaceable type, working state, unfilled remainder, and at least the threshold old.
    /// `policyStaleLimitOrderMinutes` nil means the phone fell back to the shared default — the
    /// same value the server defaults to, so the gate stays honest.
    static func isStale(
        _ order: EquityOrder,
        policyStaleLimitOrderMinutes: Int?,
        now: Date = Date()
    ) -> Bool {
        let threshold = staleThresholdMinutes(policyStaleLimitOrderMinutes: policyStaleLimitOrderMinutes)
        guard threshold > 0 else { return false }
        guard isReplaceableType(order.type), isWorkingState(order.state) else { return false }
        guard let age = ageMinutes(createdAt: order.createdAt, now: now), age >= threshold else { return false }
        guard let remaining = OrderCancellation.remainingQuantity(order) else { return false }
        return remaining > 0
    }

    /// Reuses the cancel lane's working-state mirror (same ACTIVE_BROKER_ORDER_STATES /
    /// EXTRA_WORKING_ORDER_STATES sets the server's isWorkingOrderState accepts).
    static func isWorkingState(_ state: String?) -> Bool {
        OrderCancellation.isWorkingState(state)
    }

    /// One in-flight replace per order — the busy guard and the idempotency key are both keyed
    /// off this, so a double tap re-uses the first attempt's key instead of asking the broker
    /// twice (same pattern as OrderCancellation.operationID).
    static func operationID(orderId: String) -> String {
        "\(commandType):\(orderId)"
    }

    /// `accountNumber` is omitted when the snapshot has none, exactly like the cancel payload:
    /// the server treats an empty string as "no expectation" anyway, and a blank field would
    /// misrepresent a guard the phone did not actually assert.
    static func payload(
        orderId: String,
        accountNumber: String?,
        typedText: String?,
        remainingQuantity: Double?
    ) -> [String: Any] {
        var payload: [String: Any] = ["orderId": orderId]
        let account = (accountNumber ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !account.isEmpty {
            payload["accountNumber"] = account
        }
        if let typedText {
            // Same liveConfirmation shape as LiveApprovalConfirmation.jsonObject /
            // MarketReplaceConfirmation (src/lib/order-replacement.ts): the typed words are the
            // consent, and every field is re-verified server-side at execution time.
            var confirmation: [String: Any] = [
                "orderId": orderId,
                "executionMode": "broker/live",
                "typedText": typedText.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
            ]
            if let remainingQuantity {
                confirmation["remainingQuantity"] = remainingQuantity
            }
            if !account.isEmpty {
                confirmation["accountNumber"] = account
            }
            payload["liveConfirmation"] = confirmation
        }
        return payload
    }

    /// Mirrors marketReplaceText (src/lib/order-replacement.ts).  On any mismatch the server
    /// fails the command with ITS authoritative phrase — this is only the optimistic first
    /// guess, exactly like the web sheet's optimistic expectedText.
    static func expectedConfirmationText(symbol: String) -> String {
        "REPLACE LIVE \(symbol.trimmingCharacters(in: .whitespacesAndNewlines).uppercased())"
    }

    static func typedTextMatches(_ typed: String, symbol: String) -> Bool {
        typed.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
            == expectedConfirmationText(symbol: symbol)
    }

    /// Typed confirmation is required exactly when the server requires it: a broker/live
    /// account (the ACTIVE account's environment, same rule the console's deriveReality uses —
    /// anything that is not paper executes live) with typed confirmation not explicitly off.
    static func needsTypedConfirmation(liveEnvironment: Bool, requireTypedConfirmation: Bool?) -> Bool {
        liveEnvironment && (requireTypedConfirmation ?? true)
    }

    /// "17m" / "3h 2m" / "2d 5h" for whole-minute ages — the phone-side fmtMinutes (app/
    /// console/orders/lib.ts).  Nil renders nothing; the caller shows no age rather than "—".
    static func workingForText(minutes: Int?) -> String? {
        guard let minutes, minutes >= 0 else { return nil }
        if minutes < 60 { return "\(minutes)m" }
        let hours = minutes / 60
        if hours < 24 { return "\(hours)h \(minutes % 60)m" }
        let days = hours / 24
        return "\(days)d \(hours % 24)h"
    }

    // MARK: - Sheet copy (values sentence-case; every sentence carries the U+00A0 sentence gap)

    static func sheetTitle(symbol: String) -> String {
        "Replace \(symbol) Limit Order"
    }

    /// What the replacement honestly does, condensed from the console's replace sheet (the
    /// source of truth for the wording).  Every clause is load-bearing: the cancel settles
    /// first, only the remainder re-orders, a market order has no price cap, and a full fill
    /// during the cancel places nothing.
    static func explanationText(symbol: String, remaining: Double) -> String {
        "This cancels the working limit order at the broker, waits for the cancellation to settle, then submits only the remaining \(AppFormat.number(remaining)) shares as a market order (good for the day, regular hours).\u{00A0} A market order fills at whatever price the market gives — there is no price cap.\u{00A0} If everything fills during the cancel, nothing new is placed on \(symbol)."
    }

    static func liveNoticeText(side: String, symbol: String, remaining: Double, accountTail: String?) -> String {
        var text = "The replacement \(side.uppercased()) of \(AppFormat.number(remaining)) \(symbol) goes to the broker at the current market price"
        if let accountTail {
            text += " from account ·· \(accountTail)"
        }
        text += "."
        return text
    }

    static func serverRecheckText() -> String {
        "The server re-checks the order when the command runs — it must still be a working, stale limit order with an unfilled remainder.\u{00A0} If not, nothing is cancelled and nothing is placed."
    }

    static func paperNoticeText() -> String {
        "Paper account — no real dollars move.\u{00A0} The replacement uses the broker's paper execution and stays working until the broker reports a fill."
    }

    static func alreadyFilledNotice(filled: Double, quantity: Double) -> String {
        "\(AppFormat.number(filled)) of \(AppFormat.number(quantity)) shares already filled — those fills stand either way."
    }
}
