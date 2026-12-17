import SwiftUI

/// Snapshot-derived status brief and prioritized attention items.
/// Not the web console Coach chat — rename keeps that product distinction clear.
///
/// R2m (OD-10e): this screen is the Intelligence hub and its first card is the read-only
/// learning inbox — what the desk has actually recorded for this account — followed by the
/// status brief, attention items, and the Coach handoff.
struct InsightsView: View {
    @Environment(MobileStore.self) private var store
    @Binding var selectedTab: AppTab

    init(selectedTab: Binding<AppTab> = .constant(.insights)) {
        self._selectedTab = selectedTab
    }

    var body: some View {
        SnapshotScaffold { snapshot in
            IntelligenceLearningInbox()
                .cardSpansAllColumns()
            InsightsBriefCard(snapshot: snapshot)
                .cardSpansAllColumns()
            ForEach(insights(for: snapshot)) { insight in
                InsightCard(insight: insight)
            }
            InsightsCoachCard { selectedTab = .coach }
            InsightsActionCard(snapshot: snapshot, selectedTab: $selectedTab)
            InsightsAuthorityCard()
            InsightsReviewActionsCard()
                .cardSpansAllColumns()
        }
        .navigationTitle("Intelligence")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func insights(for snapshot: MobileSnapshot) -> [StatusInsight] {
        var insights: [StatusInsight] = []

        if !snapshot.readiness.hasAccount {
            insights.append(.init(
                id: "account",
                title: "Choose an Execution Account",
                detail: "Open Account & Settings from the gear to connect or select the account the agent should use.",
                systemImage: "person.crop.circle.badge.exclamationmark",
                tone: .warning
            ))
        } else if !snapshot.readiness.hasUniverse {
            insights.append(.init(
                id: "universe",
                title: "Your Trading Universe Is Empty",
                detail: DeskCopy.universeInsightDetail,
                systemImage: "scope",
                tone: .warning
            ))
        }

        if !snapshot.pendingProposals.isEmpty {
            let n = snapshot.pendingProposals.count
            insights.append(.init(
                id: "proposals",
                title: "\(n) pending proposal\(n == 1 ? "" : "s")",
                detail: "Review rationale, size, and any confirmation in Proposals.",
                systemImage: "checklist",
                tone: .attention
            ))
        }

        if let cap = snapshot.policy.maxDailyNotional, cap > 0 {
            let utilization = min(max(snapshot.dailyStats.notional / cap, 0), 1)
            insights.append(.init(
                id: "daily-notional",
                title: "Daily Opening Notional: \(Int((utilization * 100).rounded()))% used",
                detail: "\(AppFormat.money(snapshot.dailyStats.notional)) of the \(AppFormat.money(cap)) daily cap.",
                systemImage: "gauge.with.dots.needle.50percent",
                tone: utilization >= 0.8 ? .warning : .neutral
            ))
        }

        if let benchmark = snapshot.performance?.benchmark {
            let ahead = benchmark.excessReturnPct >= 0
            insights.append(.init(
                id: "benchmark",
                title: "vs \(benchmark.benchmarkSymbol)",
                detail: "You \(AppFormat.percent(benchmark.accountReturnPct, signed: true)) · \(benchmark.benchmarkSymbol) \(AppFormat.percent(benchmark.benchmarkReturnPct, signed: true)) → excess \(AppFormat.percent(benchmark.excessReturnPct, signed: true)) across \(benchmark.points) observations.",
                systemImage: ahead ? "chart.line.uptrend.xyaxis" : "chart.line.downtrend.xyaxis",
                tone: ahead ? .positive : .attention
            ))
        }

        if insights.isEmpty {
            insights.append(.init(
                id: "clear",
                title: "No Immediate Action Needed",
                detail: "The selected account is ready and the proposal queue is clear.",
                systemImage: "checkmark.seal.fill",
                tone: .positive
            ))
        }

        return insights
    }
}

/// Read-only learning inbox: every durable lesson the desk has recorded for this user, with
/// its tier and origin.  Approving, rejecting, and deleting stay on the website console —
/// this is the "what has it learned so far" view the phone was missing.
private struct IntelligenceLearningInbox: View {
    @Environment(MobileStore.self) private var store

    @State private var items: [LearnedContextItem] = []
    @State private var isLoading = true
    @State private var loadError: String?
    @State private var showsAll = false
    @State private var sharing: LearnedContextSharingPrefs?
    @State private var pendingLessons: [PendingLearnedContextItem] = []
    @State private var pendingBusyId: String?
    @State private var sharingError: String?
    /// One fetch on the wire at a time (Kody 68skhx/68snTn).
    @State private var isFetching = false
    /// A force retry tapped while a fetch is on the wire replays when it lands (Kody 68tZs7).
    @State private var pendingForcedReload = false
    /// When the last fetch attempt started; gates background refreshes to a dwell floor.
    @State private var lastFetchStartedAt: Date?

    private static let collapsedCount = 6

    private var visibleItems: [LearnedContextItem] {
        showsAll ? items : Array(items.prefix(Self.collapsedCount))
    }

    var body: some View {
        AppCard {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .top) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Learning Inbox")
                            .font(.appTitle3.weight(.semibold))
                        Text("What the desk has learned, newest first")
                            .font(.appCaption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    if !isLoading {
                        Text("\(items.count)")
                            .font(.appCaption.weight(.semibold))
                            .foregroundStyle(AppPalette.accent)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(AppPalette.accent.opacity(0.12), in: Capsule())
                    }
                }

                if isLoading {
                    HStack(spacing: 8) {
                        ProgressView()
                            .controlSize(.small)
                        Text("Loading learned context…")
                            .font(.appSubheadline)
                            .foregroundStyle(.secondary)
                    }
                } else if let loadError {
                    InlineErrorBanner(
                        message: loadError,
                        retry: { Task { await load(force: true) } },
                        dismiss: { self.loadError = nil }
                    )
                } else if items.isEmpty {
                    Text("Nothing learned yet.\u{00A0} Lessons from strategy runs, chat, and research land here once the desk records them.")
                        .font(.appSubheadline)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    VStack(spacing: 10) {
                        ForEach(visibleItems) { item in
                            LearnedContextRow(item: item)
                        }
                    }
                    if items.count > Self.collapsedCount {
                        Button {
                            withAnimation(.easeInOut(duration: 0.2)) {
                                showsAll.toggle()
                            }
                        } label: {
                            Text(showsAll ? "Show Fewer" : "Show All \(items.count)")
                                .font(.appSubheadline.weight(.semibold))
                                .frame(maxWidth: .infinity)
                                .frame(minHeight: 44)
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(AppPalette.accent)
                    }
                }

                sharingAndPending
            }
        }
        .task {
            await load()
            await loadSharingAndPending()
        }
        // Pull-to-refresh reloads the snapshot, not this list: follow it so a new lesson
        // recorded by a run shows up without leaving the screen.  No spinner on reload —
        // the existing rows stay put, and the fetch throttle in `load` keeps the snapshot
        // cadence from bursting the route (Kody 68skhx/68snTn).
        .onChange(of: store.lastUpdatedAt) { _, _ in
            Task { await load() }
        }
    }

    /// Snapshot cadence must not burst `GET /api/learned-context`: one fetch on the wire at
    /// a time, then a dwell floor between background refreshes.  A transient failure with
    /// items already on screen keeps them — a silent stale list beats a flickering banner.
    private func load(force: Bool = false) async {
        if isFetching {
            // A force retry dropped here leaves the error banner's button looking dead
            // (Kody 68tZs7): remember it and replay it when the wire clears.
            if force { pendingForcedReload = true }
            return
        }
        if !force, !items.isEmpty, let lastFetchStartedAt,
           Date().timeIntervalSince(lastFetchStartedAt) < Self.fetchInterval {
            return
        }
        isFetching = true
        lastFetchStartedAt = Date()
        let hadItems = !items.isEmpty
        if !hadItems { isLoading = true }
        defer {
            isFetching = false
            if !hadItems { isLoading = false }
            if pendingForcedReload {
                pendingForcedReload = false
                Task { await load(force: true) }
            }
        }
        do {
            items = try await store.fetchLearnedContext()
            loadError = nil
        } catch {
            guard !MobileAPIError.isUserCancellation(error) else { return }
            // With rows already shown, a transient failure is not a state change: the list
            // stays and the next refresh retries.  Only an empty inbox surfaces the banner.
            if !hadItems { loadError = error.localizedDescription }
        }
    }

    private static let fetchInterval: TimeInterval = 30

    // MARK: - Sharing + pending lessons

    /// Learned-context sharing (`/api/learned-context/sharing`) and the pending
    /// lesson queue (`/api/learned-context/pending` + approve/reject) — the
    /// controls the website had and this inbox was missing.
    @ViewBuilder
    private var sharingAndPending: some View {
        Divider()
        VStack(alignment: .leading, spacing: 8) {
            Text("Sharing")
                .font(.appSubheadline.weight(.semibold))
            if let sharing {
                Toggle("Include shared lessons", isOn: Binding(
                    get: { sharing.includeShared },
                    set: { newValue in Task { await setSharing(includeShared: newValue, contributeShared: nil) } }
                ))
                .font(.appSubheadline)
                Toggle("Contribute my lessons", isOn: Binding(
                    get: { sharing.contributeShared },
                    set: { newValue in Task { await setSharing(includeShared: nil, contributeShared: newValue) } }
                ))
                .font(.appSubheadline)
            } else {
                Text("Sharing settings are unavailable right now.")
                    .font(.appCaption)
                    .foregroundStyle(.secondary)
            }
            if let sharingError {
                Text(sharingError)
                    .font(.appCaption)
                    .foregroundStyle(AppPalette.negative)
            }
        }

        if !pendingLessons.isEmpty {
            Divider()
            VStack(alignment: .leading, spacing: 10) {
                Text("Pending Lessons")
                    .font(.appSubheadline.weight(.semibold))
                ForEach(pendingLessons) { lesson in
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            if let symbol = lesson.symbol, !symbol.isEmpty {
                                Text(symbol.uppercased())
                                    .font(.appCaption.weight(.bold))
                                    .foregroundStyle(AppPalette.accent)
                            }
                            Text(lesson.subject)
                                .font(.appSubheadline.weight(.semibold))
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if !lesson.value.isEmpty {
                            Text(lesson.value)
                                .font(.appCaption)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        HStack(spacing: 12) {
                            Button("Approve") { Task { await resolve(lesson, approve: true) } }
                            Button("Reject", role: .destructive) { Task { await resolve(lesson, approve: false) } }
                            if pendingBusyId == lesson.id { ProgressView() }
                        }
                        .font(.appCaption.weight(.semibold))
                        .disabled(pendingBusyId != nil)
                    }
                }
            }
        }
    }

    private func loadSharingAndPending() async {
        sharing = try? await store.client.learnedContextSharing()
        pendingLessons = (try? await store.client.pendingLearnedContext()) ?? []
    }

    private func setSharing(includeShared: Bool?, contributeShared: Bool?) async {
        do {
            sharing = try await store.client.setLearnedContextSharing(
                includeShared: includeShared,
                contributeShared: contributeShared
            )
            sharingError = nil
        } catch {
            sharingError = error.localizedDescription
            sharing = try? await store.client.learnedContextSharing()
        }
    }

    private func resolve(_ lesson: PendingLearnedContextItem, approve: Bool) async {
        pendingBusyId = lesson.id
        defer { pendingBusyId = nil }
        do {
            if approve {
                _ = try await store.client.approvePendingLesson(id: lesson.id)
            } else {
                _ = try await store.client.rejectPendingLesson(id: lesson.id)
            }
            pendingLessons.removeAll { $0.id == lesson.id }
            sharingError = nil
            await load(force: true)
        } catch {
            sharingError = error.localizedDescription
        }
    }
}

/// Framework review + tuning dry-run.  AdminPortalView is a web-view wrapper,
/// so these native run actions live here with the other intelligence surfaces.
private struct InsightsReviewActionsCard: View {
    @Environment(MobileStore.self) private var store

    @State private var isBusy = false
    @State private var resultText: String?
    @State private var errorMessage: String?

    var body: some View {
        AppCard {
            VStack(alignment: .leading, spacing: 12) {
                SectionHeading("Reviews", subtitle: "Run the advisory reviewers and see what they would do.")
                Button("Run Framework Review") { Task { await runFrameworkReview() } }
                    .disabled(isBusy)
                Button("Run Tuning Dry-Run") { Task { await runTuningDryRun() } }
                    .disabled(isBusy)
                if isBusy { ProgressView() }
                if let resultText {
                    Text(resultText)
                        .font(.appSubheadline)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let errorMessage {
                    Text(errorMessage)
                        .font(.appCaption)
                        .foregroundStyle(AppPalette.negative)
                }
            }
        }
    }

    private func runFrameworkReview() async {
        isBusy = true
        defer { isBusy = false }
        do {
            let result = try await store.client.runFrameworkReview()
            if let skipped = result.skippedReason, result.reviewed == 0 {
                resultText = "Framework review skipped: \(skipped.replacingOccurrences(of: "_", with: " "))."
            } else {
                resultText = "Reviewed \(result.reviewed) pending framework proposal\(result.reviewed == 1 ? "" : "s")\(result.model.map { " with \($0)" } ?? "").  Recommendations are advisory — the proposals still need your decision."
            }
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func runTuningDryRun() async {
        isBusy = true
        defer { isBusy = false }
        do {
            let result = try await store.client.tuningDryRun()
            if let decision = result.decision {
                resultText = decision.wouldApply
                    ? "Dry-run: a real tuning apply would persist the candidate weights.  Nothing was written."
                    : "Dry-run: a real tuning apply would not persist weights\(decision.reason.map { " (\($0))" } ?? "").  Nothing was written."
            } else {
                resultText = "Dry-run finished.  Nothing was written."
            }
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

private struct LearnedContextRow: View {
    let item: LearnedContextItem

    private var tierColor: Color {
        switch (item.riskTier ?? "").lowercased() {
        case "risk", "strategy-directive": return AppPalette.warning
        default: return AppPalette.accent
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                if let symbol = item.symbol, !symbol.isEmpty {
                    Text(symbol.uppercased())
                        .font(.appCaption.weight(.bold))
                        .foregroundStyle(AppPalette.accent)
                }
                Text(item.subject)
                    .font(.appSubheadline.weight(.semibold))
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                Text(AppFormat.relative(item.assertedAt))
                    .font(.appCaption2)
                    .foregroundStyle(.tertiary)
            }
            Text(item.value)
                .font(.appCaption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 6) {
                StatusPill(item.tierLabel, color: tierColor)
                if let origin = item.origin, !origin.isEmpty {
                    Text(origin)
                        .font(.appCaption2)
                        .foregroundStyle(.tertiary)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(tierColor.opacity(0.06), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .accessibilityElement(children: .combine)
    }
}

private struct InsightsBriefCard: View {
    @Environment(MobileStore.self) private var store
    let snapshot: MobileSnapshot

    var body: some View {
        AppCard {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Image(systemName: "lightbulb.fill")
                        .font(.appTitle2)
                        .foregroundStyle(AppPalette.accent)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Portfolio Brief")
                            .font(.appTitle3.weight(.semibold))
                        Text("What’s going on with this account")
                            .font(.appCaption)
                            .foregroundStyle(.secondary)
                    }
                }

                // The brief names the current session, which follows the wall clock —
                // re-evaluate on the shared 30s tick instead of freezing at body-render.
                MarketClock30s { now in
                    Text(brief(at: now))
                        .font(.appBody)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private func brief(at now: Date) -> String {
        let account = snapshot.readiness.activeConnectedAccount?.label ?? "No account"
        let state = snapshot.readiness.systemState.replacingOccurrences(of: "_", with: " ")
        let equity = AppFormat.money(snapshot.portfolio?.totalMarketValue)
        let n = snapshot.pendingProposals.count
        let pending = "\(n) pending proposal\(n == 1 ? "" : "s")"
        return "\(account) is \(state) with \(equity) in equity, \(snapshot.positions.count) open position\(snapshot.positions.count == 1 ? "" : "s"), and \(pending).  Session: \(AppFormat.marketSessionBannerLabel(store.displayMarketSession(for: snapshot, at: now)))."
    }
}

private struct StatusInsight: Identifiable {
    enum Tone {
        case neutral
        case positive
        case attention
        case warning
    }

    let id: String
    let title: String
    let detail: String
    let systemImage: String
    let tone: Tone

    var color: Color {
        switch tone {
        case .neutral: return AppPalette.accent
        case .positive: return AppPalette.positive
        case .attention: return AppPalette.warning
        case .warning: return AppPalette.negative
        }
    }
}

private struct InsightCard: View {
    let insight: StatusInsight

    var body: some View {
        AppCard {
            HStack(alignment: .top, spacing: 13) {
                Image(systemName: insight.systemImage)
                    .font(.appHeadline)
                    .foregroundStyle(insight.color)
                    .frame(width: 38, height: 38)
                    .background(insight.color.opacity(0.11), in: Circle())
                VStack(alignment: .leading, spacing: 5) {
                    Text(insight.title)
                        .font(.appHeadline)
                    Text(insight.detail)
                        .font(.appSubheadline)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
            }
        }
    }
}

private struct InsightsCoachCard: View {
    let openCoach: () -> Void

    var body: some View {
        AppCard {
            VStack(alignment: .leading, spacing: 10) {
                SectionHeading("Ask Coach", subtitle: "a real conversation, not this brief")
                Text("Ask about a name, a pending proposal, or what the last scan ranked.")
                    .font(.appSubheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Button(action: openCoach) {
                    Label("Open Coach", systemImage: "bubble.left.and.bubble.right.fill")
                        .font(.appBody.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .frame(minHeight: 44)
                }
                .buttonStyle(.borderedProminent)
                .tint(AppPalette.accent)
            }
        }
    }
}

/// Insights is a brief — not a third home for Run once (Home owns that primary CTA).
private struct InsightsActionCard: View {
    let snapshot: MobileSnapshot
    @Binding var selectedTab: AppTab

    var body: some View {
        AppCard {
            VStack(alignment: .leading, spacing: 10) {
                SectionHeading(
                    "Want a Fresh Cycle?",
                    subtitle: "Run Once is on Home."
                )
                Text(
                    snapshot.readiness.hasAccount && snapshot.readiness.hasUniverse
                        ? "Open the Home tab and tap Run Once (or Review Proposals when the queue is waiting)."
                        : "Finish account + universe setup on Home first; then use Run Once there."
                )
                .font(.appSubheadline)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
                Button {
                    selectedTab = .home
                } label: {
                    Label("Open Home", systemImage: "house.fill")
                        .font(.appBody.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .frame(minHeight: 44)
                }
                .buttonStyle(.bordered)
            }
        }
    }
}

private struct InsightsAuthorityCard: View {
    var body: some View {
        AppCard {
            VStack(alignment: .leading, spacing: 8) {
                Label("Orders Place Through Your Broker", systemImage: "lock.shield.fill")
                    .font(.appHeadline)
                    .foregroundStyle(AppPalette.accent)
                Text("Approvals here are real.  Keys stay with your account.")
                    .font(.appSubheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}
