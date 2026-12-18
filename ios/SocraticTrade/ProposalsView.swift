import SwiftUI

struct ProposalsView: View {
    @Environment(MobileStore.self) private var store

    @State private var confirmingProposal: PendingProposal?
    @State private var confirmationText = ""
    @State private var bulkSelectedIds: Set<String> = []
    @State private var bulkBusy = false
    @State private var bulkResult: String?
    @State private var bulkConfirming = false
    @State private var bulkConfirmationText = ""
    @State private var presentedSymbol: PresentedSymbol?
    /// Triage choices persist across launches (key convention: appLock.enabled.v1, mobileTabs.v1).
    @AppStorage("proposals.filter.v1") private var proposalFilter: ProposalTriageFilter = .all
    @AppStorage("proposals.sort.v1") private var proposalSort: ProposalSortOrder = .newest
    /// Set when a deep link named one proposal: that card is scrolled to and ringed.
    @Binding private var focusedProposalId: String?
    /// Session-only triage override for a deep-linked landing: shows .all WITHOUT touching the
    /// persisted `proposals.filter.v1` choice (Kody 68B7ma — a persisted write erased the user's
    /// saved selection across launches). Cleared as soon as the user picks a chip themselves.
    @State private var deepLinkFilterOverride: ProposalTriageFilter?
    /// The focus id the override was seeded FOR: a view re-appearance (Kody 68Dw1F) must not
    /// re-clobber a chip the user picked since then, so the seed runs once per focus target.
    @State private var seededForFocusId: String?

    init(focusedProposalId: Binding<String?> = .constant(nil)) {
        self._focusedProposalId = focusedProposalId
    }

    var body: some View {
        SnapshotScaffold(scrollTarget: focusedProposalId) { snapshot in
            ProposalQueueSummary(snapshot: snapshot)
                .cardSpansAllColumns()
                .onAppear {
                    // onChange never fires for the value a deep link arrives WITH, so seed the
                    // landing override directly — but only once per focus target (Kody 68CPFw /
                    // 68Dw1F): a re-appearance while the focus still holds must not re-clobber a
                    // chip the user picked in between.
                    if let target = focusedProposalId, target != seededForFocusId {
                        deepLinkFilterOverride = .all
                        seededForFocusId = target
                    }
                }
                .onChange(of: focusedProposalId) { _, target in
                    if let target, target != seededForFocusId {
                        deepLinkFilterOverride = .all
                        seededForFocusId = target
                    } else if target == nil {
                        // Kody 68OKt0: the focus expired and cleared — reset the seed marker so a
                        // LATER deep link to the SAME proposal id seeds again instead of skipping.
                        seededForFocusId = nil
                    }
                }
                .onChange(of: proposalFilter) { _, _ in
                    deepLinkFilterOverride = nil
                }
            if snapshot.pendingProposals.isEmpty {
                EmptyStateCard(
                    title: "No proposals waiting",
                    message: "New decisions will appear here after a strategy run.",
                    systemImage: "checkmark.seal"
                )
            } else {
                ProposalTriageBar(
                    filter: Binding(
                        get: { deepLinkFilterOverride ?? proposalFilter },
                        set: { newValue in
                            proposalFilter = newValue
                            deepLinkFilterOverride = nil
                        }
                    ),
                    sort: $proposalSort
                )
                .cardSpansAllColumns()
                let visible = sortedProposals(
                    snapshot.pendingProposals.filter { matchesProposalFilter($0, filter: deepLinkFilterOverride ?? proposalFilter) },
                    by: proposalSort
                )
                if visible.isEmpty {
                    EmptyStateCard(
                        title: "No Matching Proposals",
                        message: "No proposals match this filter.",
                        systemImage: "line.3.horizontal.decrease.circle"
                    )
                } else {
                    bulkApproveCard(visible: visible, snapshot: snapshot)
                        .cardSpansAllColumns()
                    ForEach(visible) { proposal in
                        let feedback = store.proposalActionFeedback(proposalId: proposal.id)
                        ProposalCard(
                            proposal: proposal,
                            positions: snapshot.positions,
                            proposalExpiryMinutes: snapshot.policy.proposalExpiryMinutes,
                            feedback: feedback,
                            approveBusy: store.isBusy(approveOperationID(proposal)),
                            rejectBusy: store.isBusy(rejectOperationID(proposal)),
                            retryBusy: store.isBusy(retryOperationID(proposal)),
                            approveDisabled: !store.canSubmit("proposal.approve"),
                            rejectDisabled: !store.canSubmit("proposal.reject"),
                            retryDisabled: !store.canSubmit("proposal.retry_red_team"),
                            requiresTypedConfirmation: requiresLiveConfirmation(proposal, snapshot: snapshot),
                            openingInExitOnly: openingInExitOnly(proposal, snapshot: snapshot),
                            approve: { approve(proposal, snapshot: snapshot) },
                            reject: { reject(proposal) },
                            retryRedTeam: { retryRedTeam(proposal) },
                            presentedSymbol: $presentedSymbol
                        )
                        // Swipe is REJECT-only — approval always goes through the buttons
                        // (and, for live orders, the typed confirmation).  Same handler and
                        // ceremony as the on-card Reject button.
                        .swipeRevealAction(
                            title: "Reject",
                            systemImage: "xmark",
                            tint: AppPalette.negative,
                            isEnabled: store.canSubmit("proposal.reject")
                                && !store.isBusy(rejectOperationID(proposal))
                                && feedback?.isInFlight != true
                                && feedback?.isSettledSuccess != true
                        ) {
                            reject(proposal)
                        }
                        .id(proposal.id)
                        .overlay {
                            if focusedProposalId == proposal.id {
                                RoundedRectangle(cornerRadius: 18, style: .continuous)
                                    .stroke(AppPalette.accent, lineWidth: 2)
                                    .allowsHitTesting(false)
                            }
                        }
                    }
                }
            }
        }
        .navigationTitle("Proposals")
        .navigationBarTitleDisplayMode(.inline)
        // The only place the app asks for notification permission on its own.  This screen is
        // "things are waiting for your judgment" — the exact subject of a push — so the prompt
        // arrives with context, from a signed-in owner who has already seen the app.  It never
        // fires at cold start, and it asks once (the coordinator returns immediately unless the
        // system status is still notDetermined).
        .task {
            guard store.isAuthenticated else { return }
            await PushNotificationCoordinator.shared.requestAuthorizationOnAlertScreen()
        }
        .sheet(item: $presentedSymbol) { presented in
            SymbolInfoSheet(symbol: presented.symbol)
        }
        .alert(
            DeskCopy.proposalConfirmOrderTitle,
            isPresented: Binding(
                get: { confirmingProposal != nil },
                set: { isPresented in
                    if !isPresented { resetConfirmation() }
                }
            ),
            presenting: confirmingProposal
        ) { proposal in
            TextField(expectedConfirmation(for: proposal), text: $confirmationText)
                .textInputAutocapitalization(.characters)
                .autocorrectionDisabled()
            Button(DeskCopy.proposalApproveOrderButton, role: .destructive) {
                approveConfirmedLiveProposal(proposal)
            }
            .disabled(!confirmationMatches(proposal))
            Button("Cancel", role: .cancel) {
                resetConfirmation()
            }
        } message: { proposal in
            Text("Type exactly “\(expectedConfirmation(for: proposal))”.  This places the order through your connected account.")
        }
        .alert(
            "Approve Selected Proposals",
            isPresented: $bulkConfirming
        ) {
            TextField(bulkExpectedText ?? "", text: $bulkConfirmationText)
                .textInputAutocapitalization(.characters)
                .autocorrectionDisabled()
            Button("Approve Selected", role: .destructive) {
                let typed = bulkConfirmationText.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
                bulkConfirming = false
                bulkConfirmationText = ""
                Task { await runBulkApprove(liveConfirmationTypedText: typed) }
            }
            .disabled(bulkConfirmationText.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() != bulkExpectedText)
            Button("Cancel", role: .cancel) {
                bulkConfirmationText = ""
            }
        } message: {
            Text("Type exactly “\(bulkExpectedText ?? "")”.  This places the selected live orders through your connected account.")
        }
    }

    // MARK: - Bulk approve

    /// Multi-select + Approve Selected over POST /api/proposals/bulk-approve.
    /// The live-confirmation requirement mirrors single approve: when any
    /// selected proposal is live and the policy asks for typed confirmation,
    /// the batch phrase the route expects ("APPROVE <n> LIVE ORDERS", or
    /// "APPROVE LIVE <SYMBOL>" for a single live row) must be typed first.
    @ViewBuilder
    private func bulkApproveCard(visible: [PendingProposal], snapshot: MobileSnapshot) -> some View {
        let selected = visible.filter { bulkSelectedIds.contains($0.id) }
        AppCard {
            VStack(alignment: .leading, spacing: 10) {
                SectionHeading("Bulk Approve", subtitle: "Select pending proposals, then approve them in one batch.")
                ForEach(visible) { proposal in
                    Button {
                        if bulkSelectedIds.contains(proposal.id) {
                            bulkSelectedIds.remove(proposal.id)
                        } else {
                            bulkSelectedIds.insert(proposal.id)
                        }
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: bulkSelectedIds.contains(proposal.id) ? "checkmark.circle.fill" : "circle")
                                .foregroundStyle(bulkSelectedIds.contains(proposal.id) ? AppPalette.accent : .secondary)
                            Text(proposal.proposal.symbol.uppercased())
                                .font(.appSubheadline.weight(.semibold))
                            Text(proposal.proposal.side)
                                .font(.appCaption)
                                .foregroundStyle(.secondary)
                            if proposal.executionMode == "broker/live" {
                                StatusPill("Live", color: AppPalette.negative, systemImage: "bolt.fill")
                            }
                            Spacer()
                        }
                        .frame(minHeight: 32)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                HStack(spacing: 12) {
                    Button("Approve Selected (\(selected.count))") {
                        startBulkApprove(selected: selected, snapshot: snapshot)
                    }
                    .disabled(bulkBusy || selected.isEmpty)
                    if !bulkSelectedIds.isEmpty {
                        Button("Clear Selection") { bulkSelectedIds = [] }
                            .disabled(bulkBusy)
                    }
                    if bulkBusy { ProgressView() }
                }
                .font(.appSubheadline.weight(.semibold))
                if let bulkResult {
                    Text(bulkResult)
                        .font(.appCaption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private var bulkExpectedText: String? {
        SettingsSurfacePayloads.bulkLiveConfirmationText(
            liveCount: bulkPendingLiveCount,
            singleLiveSymbol: bulkPendingLiveSymbol
        )
    }

    @State private var bulkPendingLiveCount = 0
    @State private var bulkPendingLiveSymbol: String?

    private func startBulkApprove(selected: [PendingProposal], snapshot: MobileSnapshot) {
        let live = selected.filter { requiresLiveConfirmation($0, snapshot: snapshot) }
        if live.isEmpty {
            Task { await runBulkApprove(liveConfirmationTypedText: nil) }
        } else {
            bulkPendingLiveCount = live.count
            bulkPendingLiveSymbol = live.first?.proposal.symbol
            bulkConfirmationText = ""
            bulkConfirming = true
        }
    }

    private func runBulkApprove(liveConfirmationTypedText: String?) async {
        let ids = Array(bulkSelectedIds)
        guard !ids.isEmpty else { return }
        bulkBusy = true
        defer { bulkBusy = false }
        do {
            let response = try await store.client.bulkApproveProposals(
                ids: ids,
                liveConfirmationTypedText: liveConfirmationTypedText
            )
            let placed = response.results.filter { $0.outcome == "placed" }.count
            bulkResult = "Approved \(response.results.count) proposal\(response.results.count == 1 ? "" : "s"): \(placed) placed, \(response.results.count - placed) not placed."
            bulkSelectedIds = []
            await store.load()
        } catch {
            bulkResult = error.localizedDescription
        }
    }

    private func requiresLiveConfirmation(_ proposal: PendingProposal, snapshot: MobileSnapshot) -> Bool {
        proposal.executionMode == "broker/live" && (snapshot.policy.requireTypedConfirmation ?? true)
    }

    private func openingInExitOnly(_ proposal: PendingProposal, snapshot: MobileSnapshot) -> Bool {
        let state = snapshot.policy.systemState ?? snapshot.readiness.systemState
        let side = proposal.proposal.side.lowercased()
        return state == "close_only" && (side == "buy" || side == "short")
    }

    private func approve(_ proposal: PendingProposal, snapshot: MobileSnapshot) {
        if requiresLiveConfirmation(proposal, snapshot: snapshot) {
            AppHaptics.warning()
            confirmationText = ""
            confirmingProposal = proposal
        } else {
            AppHaptics.success()
            Task {
                await store.submit(
                    "proposal.approve",
                    payload: ["proposalId": proposal.id],
                    operationID: approveOperationID(proposal)
                )
            }
        }
    }

    private func reject(_ proposal: PendingProposal) {
        AppHaptics.light()
        Task {
            await store.submit(
                "proposal.reject",
                payload: ["proposalId": proposal.id],
                operationID: rejectOperationID(proposal)
            )
        }
    }

    private func retryRedTeam(_ proposal: PendingProposal) {
        AppHaptics.medium()
        Task {
            await store.submit(
                "proposal.retry_red_team",
                payload: ["proposalId": proposal.id],
                operationID: retryOperationID(proposal)
            )
        }
    }

    private func approveConfirmedLiveProposal(_ proposal: PendingProposal) {
        AppHaptics.heavy()
        let confirmation = LiveApprovalConfirmation(
            proposalId: proposal.id,
            accountNumber: proposal.accountNumber,
            estimatedNotional: proposal.estimatedNotional,
            typedText: confirmationText.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        )
        resetConfirmation()
        Task {
            await store.submit(
                "proposal.approve",
                payload: [
                    "proposalId": proposal.id,
                    "liveConfirmation": confirmation.jsonObject
                ],
                operationID: approveOperationID(proposal)
            )
        }
    }

    private func approveOperationID(_ proposal: PendingProposal) -> String {
        "proposal.approve:\(proposal.id)"
    }

    private func rejectOperationID(_ proposal: PendingProposal) -> String {
        "proposal.reject:\(proposal.id)"
    }

    private func retryOperationID(_ proposal: PendingProposal) -> String {
        "proposal.retry_red_team:\(proposal.id)"
    }

    private func expectedConfirmation(for proposal: PendingProposal) -> String {
        liveApprovalConfirmationText(forSymbol: proposal.proposal.symbol)
    }

    private func confirmationMatches(_ proposal: PendingProposal) -> Bool {
        confirmationText.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() == expectedConfirmation(for: proposal)
    }

    private func resetConfirmation() {
        confirmingProposal = nil
        confirmationText = ""
    }
}

/// Triage buckets for the pending queue.  Every row here is status "proposed" server-side
/// (listPendingProposals returns only that status), so the buckets split on the decision
/// receipts the card decodes: holds that need an owner call, Red Team rejections, and the
/// rest.  Buckets may overlap — a held Red rejection appears under both.
enum ProposalTriageFilter: String, CaseIterable, Identifiable {
    case all = "All"
    case needsReview = "Needs Review"
    case redRejected = "Red Rejected"
    case ready = "Ready"

    var id: String { rawValue }
}

enum ProposalSortOrder: String, CaseIterable, Identifiable {
    case newest = "Newest"
    case oldest = "Oldest"
    case confidence = "Confidence"

    var id: String { rawValue }
}

func matchesProposalFilter(_ proposal: PendingProposal, filter: ProposalTriageFilter) -> Bool {
    let needsReview = (proposal.proposal.holdReason?.isEmpty == false)
        || !(proposal.proposal.humanReviewReasons ?? []).isEmpty
    let redRejected = proposal.proposal.redTeamVerdict?.rejected == true
        || proposal.proposal.redTeamVerdict?.verdict == "reject"
    switch filter {
    case .all: return true
    case .needsReview: return needsReview
    case .redRejected: return redRejected
    case .ready: return !needsReview && !redRejected
    }
}

/// Deterministic ordering: unreadable dates and missing scores sort last, ties break on id
/// so the queue never shuffles between renders.
func sortedProposals(_ proposals: [PendingProposal], by order: ProposalSortOrder) -> [PendingProposal] {
    // Parse every createdAt ONCE: the comparator used to re-parse ISO dates on each comparison,
    // allocating formatters inside ProposalISODate.parse for an O(n log n) re-parse cost.
    // uniquingKeysWith: duplicate ids must degrade to first-wins, never trap the queue render.
    let parsed = Dictionary(proposals.map { ($0.id, ProposalISODate.parse($0.createdAt)) }, uniquingKeysWith: { first, _ in first })
    return proposals.sorted { a, b in
        switch order {
        case .newest, .oldest:
            let da = parsed[a.id] ?? nil
            let db = parsed[b.id] ?? nil
            if let da, let db, da != db {
                return order == .newest ? da > db : da < db
            }
            if (da == nil) != (db == nil) { return da != nil }
            return a.id < b.id
        case .confidence:
            let ca = a.proposal.confidenceScore
            let cb = b.proposal.confidenceScore
            if let ca, let cb, ca != cb { return ca > cb }
            if (ca == nil) != (cb == nil) { return ca != nil }
            return a.id < b.id
        }
    }
}

/// One compact control row above the queue: filter chips (Activity's Alerts Center idiom)
/// plus a sort menu.  Choices persist via the parent's @AppStorage.
private struct ProposalTriageBar: View {
    @Binding var filter: ProposalTriageFilter
    @Binding var sort: ProposalSortOrder

    var body: some View {
        HStack(spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(ProposalTriageFilter.allCases) { option in
                        Button {
                            filter = option
                        } label: {
                            Text(option.rawValue)
                                .font(.appCaption.weight(filter == option ? .bold : .semibold))
                                .padding(.horizontal, 12)
                                .frame(minHeight: 44)
                                .background(
                                    filter == option ? AppPalette.accent.opacity(0.14) : Color.clear,
                                    in: Capsule()
                                )
                                .foregroundStyle(filter == option ? AppPalette.accent : .secondary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(filter == option ? .isSelected : [])
                    }
                }
            }
            Menu {
                ForEach(ProposalSortOrder.allCases) { option in
                    Button {
                        sort = option
                    } label: {
                        Label(option.rawValue, systemImage: sort == option ? "checkmark" : "circle")
                    }
                }
            } label: {
                Label("Sort", systemImage: "arrow.up.arrow.down")
                    .font(.appCaption.weight(.semibold))
            }
            .accessibilityLabel("Sort Proposals")
        }
    }
}

private struct ProposalQueueSummary: View {
    let snapshot: MobileSnapshot

    var body: some View {
        AppCard {
            HStack(spacing: 14) {
                ZStack {
                    Circle()
                        .fill(AppPalette.accent.opacity(0.12))
                    Image(systemName: "checklist")
                        .foregroundStyle(AppPalette.accent)
                }
                .frame(width: 46, height: 46)

                VStack(alignment: .leading, spacing: 3) {
                    Text("\(snapshot.pendingProposals.count) Proposals for Review")
                        .font(.appHeadline)
                    Text(AppFormat.strategyAuthorityLabel(snapshot.readiness.strategyAuthority))
                        .font(.appCaption)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }
}

private struct ProposalCard: View {
    let proposal: PendingProposal
    let positions: [Position]
    let proposalExpiryMinutes: Int?
    let feedback: ProposalActionFeedback?
    let approveBusy: Bool
    let rejectBusy: Bool
    let retryBusy: Bool
    let approveDisabled: Bool
    let rejectDisabled: Bool
    let retryDisabled: Bool
    let requiresTypedConfirmation: Bool
    let openingInExitOnly: Bool
    let approve: () -> Void
    let reject: () -> Void
    let retryRedTeam: () -> Void
    @Binding var presentedSymbol: PresentedSymbol?

    /// R1a (OD-10e): the card opens compact — the decision, the money, the buttons — and
    /// the full receipt (prices, provenance, both written cases, Red Team) expands on demand.
    /// Approve/Reject never move behind the disclosure; they stay on the card.
    @State private var showsReceipt = false

    private var sideColor: Color {
        switch proposal.proposal.side.lowercased() {
        case "buy", "cover": return AppPalette.positive
        default: return AppPalette.negative
        }
    }

    private var actionInFlight: Bool {
        feedback?.isInFlight == true
    }

    private var actionSettled: Bool {
        feedback?.isSettledSuccess == true
    }

    var body: some View {
        AppCard {
            VStack(alignment: .leading, spacing: 12) {
                header

                secondaryPills

                // The compact decision: what is being ordered, at what reference price, and
                // where it is aiming.  Everything else is receipt material.
                VStack(alignment: .leading, spacing: 7) {
                    DetailLine(label: "Order", value: orderDescription)
                    DetailLine(label: "Now", value: priceReview.nowValue)
                    DetailLine(label: "Target", value: priceReview.targetValue)
                    if let stop = priceReview.stop, stop > 0 {
                        DetailLine(label: "Stop", value: AppFormat.money(stop))
                    }
                    if let note = noStopNote {
                        Label(note, systemImage: "exclamationmark.shield.fill")
                            .font(.appCaption)
                            .foregroundStyle(AppPalette.warning)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    ProposalRiskRewardLadder(review: priceReview)
                    if let value = exitPnlValue {
                        DetailLine(label: "Est. P/L if filled", value: value)
                    }
                    if let thesis = proposal.proposal.tradeThesisTag, !thesis.isEmpty {
                        DetailLine(label: "Thesis", value: thesis)
                    }
                    if let regime = proposal.proposal.entryMarketRegime, !regime.isEmpty {
                        DetailLine(label: "Regime", value: regime)
                    }
                    if let model = proposal.proposal.proposedByModel, !model.isEmpty {
                        DetailLine(label: "Proposed by", value: model)
                    }
                    DetailLine(label: "Created", value: AppFormat.dateTime(proposal.createdAt))
                    if let revalidated = proposal.lastRevalidatedAt {
                        DetailLine(label: "Checked", value: AppFormat.dateTime(revalidated))
                    }

                }

                if openingInExitOnly {
                    Text(DeskCopy.exitOnlyOwnerApproveNote)
                        .font(.appCaption)
                        .foregroundStyle(AppPalette.warning)
                        .fixedSize(horizontal: false, vertical: true)
                }

                receipt
                if let rationale = proposal.proposal.greenTeamRationale ?? proposal.proposal.rationale,
                   !rationale.isEmpty {
                    Text(rationale)
                        .font(.appSubheadline)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let note = priceReview.missingTargetNote {
                    Label(note, systemImage: "target")
                        .font(.appCaption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let note = proposal.revalidationNote, !note.isEmpty {
                    Label(note, systemImage: "arrow.triangle.2.circlepath")
                        .font(.appCaption)
                        .foregroundStyle(.secondary)
                }

                if let reasons = proposal.proposal.humanReviewReasons, !reasons.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Label("Why your approval is required", systemImage: "exclamationmark.circle")
                            .font(.appCaption.weight(.semibold))
                            .foregroundStyle(AppPalette.warning)
                        ForEach(reasons.indices, id: \.self) { index in
                            let reason = reasons[index]
                            VStack(alignment: .leading, spacing: 2) {
                                if let title = reason.title, !title.isEmpty {
                                    Text(title)
                                        .font(.appCaption.weight(.semibold))
                                }
                                if let summary = reason.summary, !summary.isEmpty {
                                    Text(proposal.proposal.redHoldTextForDisplay(summary, code: reason.code))
                                        .font(.appCaption)
                                        .foregroundStyle(.secondary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(AppPalette.warning.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }

                if let note = proposal.decision?.washSale?.note, !note.isEmpty {
                    Label(note, systemImage: "exclamationmark.triangle")
                        .font(.appCaption.weight(.semibold))
                        .foregroundStyle(AppPalette.warning)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let verdict = proposal.proposal.redTeamVerdict {
                    RedTeamReview(
                        verdict: verdict,
                        redSeatUnavailable: proposal.proposal.redSeatUnavailable,
                        redUsedSameModelFallback: proposal.proposal.redUsedSameModelFallback,
                        retryBusy: retryBusy,
                        retryDisabled: retryDisabled || actionInFlight,
                        retry: retryRedTeam
                    )
                }


                if let adjustments = proposal.proposal.dataAdjustments, !adjustments.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Data Adjustments")
                            .font(.appCaption.weight(.semibold))
                            .foregroundStyle(.secondary)
                        ForEach(adjustments.indices, id: \.self) { index in
                            Text(adjustments[index])
                                .font(.appCaption2)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }

                Divider()

                if let expiry = ProposalSafetyMath.expiryNote(
                    createdAt: proposal.createdAt,
                    expiryMinutes: proposalExpiryMinutes,
                    now: Date()
                ) {
                    Label(expiry, systemImage: "hourglass")
                        .font(.appCaption)
                        .foregroundStyle(AppPalette.warning)
                }

                if requiresTypedConfirmation {
                    Label(DeskCopy.proposalTypedConfirmHint, systemImage: "keyboard.badge.ellipsis")
                        .font(.appCaption)
                        .foregroundStyle(AppPalette.warning)
                }

                if let feedback {
                    ProposalActionFeedbackBanner(feedback: feedback)
                }

                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 10) {
                        rejectButton
                        approveButton
                    }
                    VStack(spacing: 10) {
                        rejectButton
                        approveButton
                    }
                }
            }
        }
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 10) {
            SymbolTapButton(
                symbol: proposal.proposal.symbol.uppercased(),
                logoSize: 32,
                font: .title2.weight(.bold)
            ) {
                presentedSymbol = PresentedSymbol(symbol: proposal.proposal.symbol)
            }
            StatusPill(proposal.proposal.side.uppercased(), color: sideColor)
            // Time-in-force as placed, the same uppercase word the web orders table and
            // approval card show; absent on payloads that omit it.
            if let tif = proposal.proposal.timeInForce?.trimmingCharacters(in: .whitespacesAndNewlines),
               !tif.isEmpty {
                StatusPill(tif.uppercased(), color: AppPalette.accent)
            }
            Spacer()
            Text(AppFormat.money(proposal.estimatedNotional))
                .font(.appHeadline)
        }
    }

    @ViewBuilder
    private var secondaryPills: some View {
        HStack(spacing: 8) {
            if proposal.executionMode == "broker/paper" {
                StatusPill(
                    executionModeLabel,
                    color: AppPalette.accent.opacity(0.75),
                    systemImage: executionModeSystemImage
                )
            }
            // Batch 3's hold-reason pill lives here with the rest of the secondary pills —
            // the lead's union merge left a second HStack that rendered the
            // paper/confidence/performance set twice (Kody 68sngP).
            if let holdLabel = ProposalSafetyMath.holdReasonLabel(proposal.proposal.holdReason) {
                StatusPill(holdLabel, color: AppPalette.warning, systemImage: "exclamationmark.circle")
            }
            if let confidence = proposal.proposal.confidenceScore {
                StatusPill("\(Int(confidence.rounded()))% confidence", color: AppPalette.accent)
            }
            if let performance = proposal.performanceSinceProposalPct {
                StatusPill(
                    AppFormat.percent(performance, signed: true),
                    color: performance >= 0 ? AppPalette.positive : AppPalette.negative
                )
            }
        }
    }

    /// The expandable receipt: every price, stamp, and written case behind the decision.
    private var receipt: some View {
        VStack(alignment: .leading, spacing: 12) {
            Button {
                withAnimation(.easeInOut(duration: 0.2)) {
                    showsReceipt.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: showsReceipt ? "chevron.down" : "chevron.right")
                        .font(.appCaption2.weight(.bold))
                    Text(showsReceipt ? "Hide Receipt" : "Show Receipt")
                        .font(.appSubheadline.weight(.semibold))
                    Spacer(minLength: 0)
                    if let verdict = proposal.proposal.redTeamVerdict {
                        StatusPill(
                            RedTeamHeadline.shortLabel(verdict),
                            color: RedTeamHeadline.color(verdict)
                        )
                    }
                }
                .foregroundStyle(AppPalette.accent)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(showsReceipt ? "Collapses the full receipt" : "Expands prices, provenance, and both written cases")

            if showsReceipt {
                VStack(alignment: .leading, spacing: 7) {
                    DetailLine(label: "Proposed", value: priceReview.proposedValue ?? "—")
                    DetailLine(label: "Now", value: priceReview.nowValue)
                    DetailLine(label: "Target", value: priceReview.targetValue)
                    if let delay = priceReview.delayValue {
                        DetailLine(label: "Delay", value: delay)
                    }
                    if let stop = priceReview.stop, stop > 0 {
                        DetailLine(label: "Stop", value: AppFormat.money(stop))
                    }
                    if let thesis = proposal.proposal.tradeThesisTag, !thesis.isEmpty {
                        DetailLine(label: "Thesis", value: thesis)
                    }
                    if let regime = proposal.proposal.entryMarketRegime, !regime.isEmpty {
                        DetailLine(label: "Regime", value: regime)
                    }
                    if let model = proposal.proposal.proposedByModel, !model.isEmpty {
                        DetailLine(label: "Proposed by", value: model)
                    }
                    DetailLine(label: "Created", value: AppFormat.dateTime(proposal.createdAt))
                    if let revalidated = proposal.lastRevalidatedAt {
                        DetailLine(label: "Checked", value: AppFormat.dateTime(revalidated))
                    }
                }

                if priceReview.showsDelayedFallback {
                    StatusPill(
                        priceReview.delayedFallbackStamp,
                        color: AppPalette.warning,
                        systemImage: "clock.badge.exclamationmark"
                    )
                    Text(priceReview.delayedFallbackNote)
                        .font(.appCaption)
                        .foregroundStyle(AppPalette.warning)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let note = priceReview.missingTargetNote {
                    Label(note, systemImage: "target")
                        .font(.appCaption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let note = proposal.revalidationNote, !note.isEmpty {
                    Label(note, systemImage: "arrow.triangle.2.circlepath")
                        .font(.appCaption)
                        .foregroundStyle(.secondary)
                }

                ProposalDebatePanel(proposal: proposal)

                if let verdict = proposal.proposal.redTeamVerdict {
                    RedTeamReview(
                        verdict: verdict,
                        redSeatUnavailable: proposal.proposal.redSeatUnavailable,
                        redUsedSameModelFallback: proposal.proposal.redUsedSameModelFallback,
                        retryBusy: retryBusy,
                        retryDisabled: retryDisabled || actionInFlight,
                        retry: retryRedTeam
                    )
                }
            }
        }
    }

    private var executionModeLabel: String {
        proposal.executionMode == "broker/paper" ? DeskCopy.paperAccountWord : ""
    }

    private var executionModeSystemImage: String {
        "doc.text"
    }

    private var priceReview: ProposalPriceReview {
        ProposalPriceReview.from(proposal)
    }

    /// stopPlan "none" is a genuine no-stop choice and is never silent (web parity:
    /// approval-card.tsx "the LLM chose to carry NO stop-loss on this position").
    private var noStopNote: String? {
        guard proposal.proposal.stopPlan?.style?.lowercased() == "none" else { return nil }
        if let rationale = proposal.proposal.stopPlan?.rationale?
            .trimmingCharacters(in: .whitespacesAndNewlines), !rationale.isEmpty {
            return "No stop-loss on this position — the model chose to carry none (\"\(rationale)\")."
        }
        return "No stop-loss on this position — the model chose to carry none."
    }

    private var exitPnl: ExitPnlEstimate? {
        ProposalSafetyMath.exitEstimatedPnl(
            proposal: proposal.proposal,
            currentPrice: proposal.proposalCurrentPrice,
            positions: positions
        )
    }

    private var exitPnlValue: String? {
        guard let estimate = exitPnl else { return nil }
        let sign = estimate.pnl > 0 ? "+" : ""
        return "\(sign)\(AppFormat.money(estimate.pnl)) (\(AppFormat.percent(estimate.pnlPct, signed: true)))"
    }

    private var orderDescription: String {
        var pieces = [proposal.proposal.type.capitalized]
        if let quantity = proposal.proposal.quantity {
            pieces.append("\(AppFormat.number(quantity)) shares")
        }
        if let limitPrice = proposal.proposal.limitPrice {
            pieces.append("limit \(AppFormat.money(limitPrice))")
        }
        if let stopPrice = proposal.proposal.stopPrice {
            pieces.append("stop \(AppFormat.money(stopPrice))")
        }
        return pieces.joined(separator: " · ")
    }

    private var rejectTitle: String {
        if feedback?.action == .reject, actionInFlight {
            return "Rejecting…"
        }
        return "Reject"
    }

    private var approveTitle: String {
        if feedback?.action == .approve, actionInFlight {
            return "Approving…"
        }
        return requiresTypedConfirmation ? "Review & Approve" : "Approve"
    }

    private var rejectButton: some View {
        CommandButton(
            rejectTitle,
            systemImage: "xmark",
            isBusy: rejectBusy || (feedback?.action == .reject && actionInFlight),
            isDisabled: rejectDisabled || actionInFlight || actionSettled,
            role: .destructive,
            action: reject
        )
    }

    private var approveButton: some View {
        CommandButton(
            approveTitle,
            systemImage: "checkmark",
            isBusy: approveBusy || (feedback?.action == .approve && actionInFlight),
            isDisabled: approveDisabled || actionInFlight || actionSettled,
            prominent: true,
            action: approve
        )
    }
}

/// On-card strip for approve/reject lifecycle (sending → queued/running → success/fail).
private struct ProposalActionFeedbackBanner: View {
    let feedback: ProposalActionFeedback

    var body: some View {
        Label {
            Text(message)
                .font(.appCaption.weight(.medium))
                .fixedSize(horizontal: false, vertical: true)
        } icon: {
            if showsSpinner {
                ProgressView()
                    .controlSize(.mini)
            } else {
                Image(systemName: systemImage)
            }
        }
        .foregroundStyle(color)
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(color.opacity(0.10), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .accessibilityElement(children: .combine)
    }

    private var showsSpinner: Bool {
        switch feedback {
        case .sending, .pending: return true
        case .failed, .retryable, .succeeded, .placementSettled: return false
        }
    }

    private var message: String {
        switch feedback {
        case .sending(let action):
            return action == .approve ? "Sending approve…" : "Sending reject…"
        case .pending(let action, let status):
            if action == .approve {
                return status == "running"
                    ? "Approve is working at the broker…"
                    : "Approve queued…"
            }
            let verb = action == .reject ? "Reject" : "Retry"
            return "\(verb) \(status)…"
        case .failed(_, let message):
            return message
        case .retryable(_, let message):
            return message
        case .succeeded(let action):
            return action == .approve ? "Approved — waiting for desk refresh." : "Rejected — waiting for desk refresh."
        case .placementSettled(let action, let status, let reasons):
            guard action == .approve else {
                return "Rejected — waiting for desk refresh."
            }
            return AppFormat.placementApproveMessage(status: status, reasons: reasons)
        }
    }

    private var systemImage: String {
        switch feedback {
        case .sending, .pending: return "arrow.triangle.2.circlepath"
        case .failed: return "exclamationmark.triangle.fill"
        case .retryable: return "arrow.clockwise"
        case .succeeded: return "checkmark.circle.fill"
        case .placementSettled(let action, let status, _):
            guard action == .approve else { return "checkmark.circle.fill" }
            return AppFormat.placementApproveSystemImage(status: status)
        }
    }

    private var color: Color {
        switch feedback {
        case .sending, .pending: return AppPalette.accent
        case .failed: return AppPalette.negative
        case .retryable: return AppPalette.warning
        case .succeeded: return AppPalette.positive
        case .placementSettled(let action, let status, _):
            guard action == .approve else { return AppPalette.positive }
            return AppFormat.placementApproveColor(status: status)
        }
    }
}

/// R1d (OD-10e): the two written cases — Green's thesis and Red's challenge — shown side
/// by side when the width allows, stacked when it does not, with the proposal's scorecard
/// underneath.  Both texts come from the current payload; per-claim citations still need a
/// server wire field, so none are implied here.
private struct ProposalDebatePanel: View {
    let proposal: PendingProposal

    private var greenCase: String? {
        let text = proposal.proposal.greenTeamRationale ?? proposal.proposal.rationale
        guard let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return text
    }

    private var redCase: String? {
        guard let verdict = proposal.proposal.redTeamVerdict else { return nil }
        let text = verdict.reason.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : text
    }

    private var scorecard: ProposalScorecardSnippet.SniperPoints? {
        proposal.proposal.scorecard?.sniperPoints
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            SectionHeading("Debate", subtitle: "the written case for and against")
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .top, spacing: 10) {
                    greenColumn
                    redColumn
                }
                VStack(spacing: 10) {
                    greenColumn
                    redColumn
                }
            }
            scorecardGrid
        }
        .padding(12)
        .background(AppPalette.accent.opacity(0.05), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .accessibilityElement(children: .contain)
    }

    private var greenColumn: some View {
        debateColumn(
            title: "Green Team",
            systemImage: "leaf.fill",
            color: AppPalette.positive,
            text: greenCase,
            emptyCopy: "No written desk case on this proposal."
        )
    }

    private var redColumn: some View {
        let verdict = proposal.proposal.redTeamVerdict
        let color = verdict.map { RedTeamHeadline.color($0) } ?? AppPalette.warning
        return debateColumn(
            title: verdict.map { RedTeamHeadline.shortLabel($0) } ?? "Red Team",
            systemImage: "shield.checkered",
            color: color,
            text: redCase,
            emptyCopy: verdict == nil
                ? "Red Team review was not attached."
                : "No written challenge on this proposal."
        )
    }

    private func debateColumn(
        title: String,
        systemImage: String,
        color: Color,
        text: String?,
        emptyCopy: String
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(title, systemImage: systemImage)
                .font(.appCaption.weight(.semibold))
                .foregroundStyle(color)
            Text(text ?? emptyCopy)
                .font(.appCaption)
                .foregroundStyle(text == nil ? .secondary : .primary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(color.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    @ViewBuilder
    private var scorecardGrid: some View {
        if let scorecard,
           scorecard.idealBuy != nil || scorecard.takeProfit != nil || scorecard.stopLoss != nil {
            AppMetricGrid(minimumTileWidth: 104) {
                if let idealBuy = scorecard.idealBuy {
                    MetricTile(title: "Ideal Buy", value: AppFormat.money(idealBuy))
                }
                if let takeProfit = scorecard.takeProfit {
                    MetricTile(title: "Take Profit", value: AppFormat.money(takeProfit), tint: AppPalette.positive)
                }
                if let stopLoss = scorecard.stopLoss {
                    MetricTile(title: "Stop Loss", value: AppFormat.money(stopLoss), tint: AppPalette.negative)
                }
            }
        } else {
            Text("No scorecard was attached to this proposal.")
                .font(.appCaption2)
                .foregroundStyle(.secondary)
        }
    }
}

/// One place for the words and colour a Red Team outcome gets, so the collapsed pill, the
/// debate column, and the expanded review block cannot drift apart.
private enum RedTeamHeadline {
    static func shortLabel(_ verdict: RedTeamVerdict) -> String {
        guard verdict.available else { return "No Verdict" }
        switch verdict.verdict {
        case "approve-at-half": return "Half Size"
        case "reject": return "Rejected"
        default: return verdict.rejected ? "Rejected" : "Approved"
        }
    }

    static func color(_ verdict: RedTeamVerdict) -> Color {
        guard verdict.available else { return AppPalette.warning }
        return verdict.rejected ? AppPalette.negative : AppPalette.positive
    }
}

private struct RedTeamReview: View {
    let verdict: RedTeamVerdict
    var redSeatUnavailable: ProposalSeatUnavailable? = nil
    var redUsedSameModelFallback: Bool = false
    let retryBusy: Bool
    let retryDisabled: Bool
    let retry: () -> Void

    private var canRetry: Bool {
        verdict.retryOffered(redSeatUnavailable: redSeatUnavailable)
    }

    private var title: String {
        guard verdict.available else {
            if redSeatUnavailable != nil {
                // A reviewer is configured — none independent of the proposer could run.
                return "Red Team failed (no independent reviewer)"
            }
            // Console parity: "Red Team failed (provider error)" — the failure kind is
            // decision-critical when no verdict exists (src/lib/red-team-routing.ts wording).
            if let failureKind = verdict.failureKind, !failureKind.isEmpty {
                return "Red Team failed (\(AppFormat.redTeamFailureKindLabel(failureKind)))"
            }
            return "Adversarial review unavailable"
        }
        switch verdict.verdict {
        case "approve-at-half": return "Red Team: approved at half size"
        case "reject": return "Red Team: rejected"
        default: return verdict.rejected ? "Red Team: rejected" : "Red Team: approved"
        }
    }

    private var color: Color {
        if !verdict.available { return AppPalette.warning }
        return verdict.rejected ? AppPalette.negative : AppPalette.positive
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            Label(title, systemImage: verdict.available ? "shield.checkered" : "exclamationmark.shield.fill")
                .font(.appSubheadline.weight(.semibold))
                .foregroundStyle(color)
            Text(verdict.reason)
                .font(.appCaption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            if let model = verdict.model, !model.isEmpty {
                Text("Reviewed by \(model)")
                    .font(.appCaption2)
                    .foregroundStyle(.secondary)
            }
            if redUsedSameModelFallback {
                // The console's own sentence (src/lib/model-note-lines.ts).
                Text("Red used the Green model as a last resort because no independent reviewer could run.")
                    .font(.appCaption)
                    .foregroundStyle(AppPalette.warning)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if verdict.humanOverrideApplied == true {
                StatusPill("Human override applied", color: AppPalette.warning, systemImage: "person.badge.shield.checkmark")
            }
            if canRetry {
                Button(retryBusy ? "Retrying Red Team…" : "Retry Red Team") {
                    retry()
                }
                .buttonStyle(.bordered)
                .disabled(retryDisabled || retryBusy)
            }
        }
        .padding(12)
        .background(color.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}

private struct DetailLine: View {
    let label: String
    let value: String

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label)
                .font(.appCaption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .frame(minWidth: 58, alignment: .leading)
            Text(value)
                .font(.appSubheadline)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
    }
}
