import Foundation

/// Phone-side port of the console's Positions Protection derive — the exact logic that fills
/// the web table's Protection column (app/console/lib/derive.ts `deriveProtection` /
/// `deriveBaseProtection` / `hasWorkingClosingStop`, mirrored line-for-line where the sources
/// let us).  Answers one question per open position: is a stop order resting at the broker, is
/// the stop app-managed (account rules and/or a per-position LLM stop plan), or is nothing
/// protecting it ("—")?  When the snapshot predates the additive `policy.riskRules` projection
/// (zc/4741-ios-parity-2), the account-rule branch is UNDECIDABLE: `derive` then returns nil
/// unless a resting broker stop or a per-position plan answers on its own — the Protection line
/// stays absent rather than inventing an answer (unknown never renders as verified).
enum PositionProtection {
    /// Render weight: positive = protected and self-sufficient, warning = protected with a
    /// caveat (paused while Stopped, or a deliberate no-stop plan), muted = checked and
    /// unprotected (the web's "—").
    enum Tone {
        case positive
        case warning
        case muted
    }

    struct Info: Equatable {
        /// The short label ("Broker stop", "App stop −8%", "ATR plan", "No stop (LLM choice)").
        /// The web renders label null as a bare "—" — the checked-and-unprotected state, which
        /// is an answer, not missing data.
        let label: String?
        let tone: Tone
        /// Longer honest explanation, surfaced to VoiceOver.
        let detail: String
    }

    /// Mirrors TERMINAL_ORDER_STATES (app/console/lib/derive.ts) — states that can no longer
    /// fill and therefore protect nothing.
    static let terminalOrderStates: Set<String> = [
        "filled", "cancelled", "canceled", "rejected", "expired", "failed", "done_for_day", "replaced"
    ]

    /// Mirrors STOP_PLAN_LABEL (app/console/lib/derive.ts).  An unknown plan style renders as
    /// itself (the raw wire token) rather than a guessed word.
    static let planLabels: [String: String] = [
        "fixed": "Fixed",
        "atr": "ATR",
        "trailing": "Trailing",
        "none": "None"
    ]

    /// Mirrors hasWorkingClosingStop: a WORKING stop order for this symbol on the CLOSING side
    /// (sell for a long; buy-to-cover or buy for a short) is a real stop resting at the broker.
    static func hasWorkingClosingStop(orders: [EquityOrder], symbol: String, isShort: Bool) -> Bool {
        orders.contains { order in
            guard order.symbol.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
                == symbol.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() else { return false }
            let type = order.type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard type == "stop_market" || type == "stop_limit" else { return false }
            let state = order.state.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !terminalOrderStates.contains(state) else { return false }
            let side = order.side.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return isShort ? (side == "cover" || side == "buy") : side == "sell"
        }
    }

    /// The account-rule branch (deriveBaseProtection).  Returns nil when the snapshot predates
    /// the riskRules projection — without the configured percentages the app cannot claim
    /// either "protected" or "unprotected" from rules alone.
    static func base(position: Position, orders: [EquityOrder], policy: PolicySummary) -> Info? {
        let isShort = position.quantity < 0
        if hasWorkingClosingStop(orders: orders, symbol: position.symbol, isShort: isShort) {
            return Info(
                label: "Broker stop",
                tone: .positive,
                detail: "A stop order is resting at the broker.\u{00A0} It keeps protecting even if this app is down or stopped."
            )
        }
        // Undecidable without the rule percentages: the line stays absent (never invented).
        guard let rules = policy.riskRules else { return nil }
        let stopLoss = rules.stopLossPct
        let baseStopPct: Double?
        if isShort {
            if let short = rules.shortStopLossPct, short > 0 {
                baseStopPct = short
            } else {
                baseStopPct = stopLoss
            }
        } else {
            baseStopPct = stopLoss
        }
        // A fixed stop and a trailing stop COEXIST — they are not alternatives (the fixed %
        // drives the proactive risk-exit and any broker bracket; the trailing % drives the
        // scheduler-tick monitor on top).  Name whichever apply.  AppFormat.number mirrors the
        // console's raw number interpolation (8 → "8", 7.5 → "7.5").
        let hasFixed = (baseStopPct ?? 0) > 0
        let trailing = rules.trailingStopPct
        let hasTrailing = (trailing ?? 0) > 0
        if hasFixed || hasTrailing {
            var parts: [String] = []
            if hasFixed { parts.append("stop −\(AppFormat.number(baseStopPct))%") }
            if hasTrailing { parts.append("trailing −\(AppFormat.number(trailing))%") }
            let word = "App \(isShort ? "short " : "")\(parts.joined(separator: " + "))".trimmingCharacters(in: .whitespaces)
            if policy.systemState == "halted" {
                return Info(
                    label: "\(word) · paused",
                    tone: .warning,
                    detail: "App-managed stop rules are configured but paused while the system is Stopped.\u{00A0} They resume when you start or switch to Exit Only."
                )
            }
            return Info(
                label: word,
                tone: .positive,
                detail: "Managed by this app on its scheduler tick\(isShort ? " (exits with a buy-to-cover)" : "").\u{00A0} It requires the app to be running and pauses if you stop everything."
            )
        }
        return Info(
            label: nil,
            tone: .muted,
            detail: "No \(isShort ? "short " : "")stop rule is configured and no closing broker stop order is resting for this symbol."
        )
    }

    /// The full derive (deriveProtection): the account-level answer, then the per-position
    /// LLM stop plan on top.  Nil only when NOTHING can answer (old payload, no broker stop,
    /// no plan) — callers omit the Protection line then.
    static func derive(
        position: Position,
        orders: [EquityOrder],
        policy: PolicySummary,
        stopPlan: MobileStopPlan?
    ) -> Info? {
        guard let baseInfo = base(position: position, orders: orders, policy: policy) else { return nil }
        guard let plan = stopPlan, let style = plan.style, !style.isEmpty, style != "default" else {
            return baseInfo
        }
        let isShort = position.quantity < 0
        let planLabel = planLabels[style] ?? style
        // Only a REAL, independently-verified resting broker stop survives a "none" plan: every
        // enforcement layer deliberately suppresses its own stop for this symbol once "none" is
        // set, so an app-rules label here would reflect account-wide CONFIG that no longer
        // applies to this position (web derive, Codex review PR #1371).
        if style == "none" {
            let hasRealBrokerStop = baseInfo.label == "Broker stop"
            var detail =
                "Per-position plan: NO stop-loss — a deliberate LLM/owner choice for this position"
            if let rationale = plan.rationale, !rationale.isEmpty {
                detail += " (“\(rationale)”)"
            }
            detail += ".\u{00A0} \(baseInfo.detail)"
            return Info(
                label: hasRealBrokerStop ? baseInfo.label : "No stop (LLM choice)",
                tone: hasRealBrokerStop ? baseInfo.tone : .warning,
                detail: detail
            )
        }
        // A real resting broker stop protects regardless of what any plan says — keep it.
        if baseInfo.label == "Broker stop" {
            return Info(
                label: baseInfo.label,
                tone: baseInfo.tone,
                detail: "Per-position plan: \(planLabel) (pins this position's stop, overriding the account's own default distance/trailing choice).\u{00A0} \(baseInfo.detail)"
            )
        }
        // Otherwise the PLAN is the protection (STOP_PLAN_FALLBACK_STOP_PCT keeps it real even
        // on a bare account) — but like every app-managed layer it pauses while Stopped.  Build
        // the label from the plan itself, never from the account-wide base label's content.
        let halted = policy.systemState == "halted"
        var detail =
            "Per-position plan: \(planLabel) (pins this position's stop, overriding the account's own default distance/trailing choice)"
        if halted {
            detail += " — paused while the system is Stopped; resumes when you start or switch to Exit Only"
        }
        detail += ".\u{00A0} \(baseInfo.detail)"
        return Info(
            label: halted ? "\(planLabel) plan · paused" : "\(planLabel) plan",
            tone: halted ? .warning : .positive,
            detail: detail
        )
    }
}
