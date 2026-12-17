import SwiftUI

struct MarketsView: View {
    @Environment(MobileStore.self) private var store
    @Binding var selectedTab: AppTab
    @Binding private var focusedSymbol: String?

    init(
        selectedTab: Binding<AppTab> = .constant(.markets),
        focusedSymbol: Binding<String?> = .constant(nil)
    ) {
        self._selectedTab = selectedTab
        self._focusedSymbol = focusedSymbol
    }
    @State private var ticker = ""
    @State private var presentedSymbol: PresentedSymbol?
    @State private var presentedItem: PresentedMarketItem?

    /// Deep-link scroll key.  Order rows are namespaced per order (`order-<id>`) so two
    /// orders for one symbol never share a row identity; the link lands on the first order
    /// for the symbol when one exists, else on the watchlist chip, which keeps the bare
    /// symbol id.
    private var scrollTarget: String? {
        guard let focusedSymbol else { return nil }
        if let order = store.snapshot?.orders.first(where: { $0.symbol == focusedSymbol }) {
            return "order-\(order.id)"
        }
        return focusedSymbol
    }

    var body: some View {
        SnapshotScaffold(scrollTarget: scrollTarget) { snapshot in
            ScanShortcutCard { selectedTab = .scan }
            PositionsSection(
                positions: snapshot.positions,
                orders: snapshot.orders,
                policy: snapshot.policy,
                stopPlans: snapshot.stopPlanBySymbol,
                presentedItem: $presentedItem
            )
            OrdersSection(
                orders: snapshot.orders,
                // The account this snapshot was taken from, sent with every cancel as the
                // server's stale-view guard (see OrderCancellation).
                accountNumber: snapshot.readiness.selectedAccountNumber,
                presentedSymbol: $presentedSymbol,
                focusedSymbol: focusedSymbol
            )
            WatchlistSection(
                ticker: $ticker,
                items: snapshot.watchlist,
                presentedSymbol: $presentedSymbol,
                focusedSymbol: focusedSymbol
            )
            AlertsSection(alerts: snapshot.alerts)
        }
        .onChange(of: focusedSymbol) { _, symbol in
            if let symbol {
                presentedSymbol = PresentedSymbol(symbol: symbol)
            }
        }
        // Live watchlist prices.  One batched read on arrival, then again whenever a newer
        // snapshot lands (the event stream already coalesces those) — the store throttles.
        .task { await store.refreshWatchlistQuotes(force: true) }
        .onChange(of: store.lastUpdatedAt) { _, _ in
            Task { await store.refreshWatchlistQuotes() }
        }
        .navigationTitle("Assets")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: $presentedSymbol) { presented in
            SymbolInfoSheet(symbol: presented.symbol)
        }
        .sheet(item: $presentedItem) { item in
            SymbolInfoSheet(item: item)
        }
    }
}

private struct ScanShortcutCard: View {
    let openScan: () -> Void

    var body: some View {
        AppCard {
            VStack(alignment: .leading, spacing: 10) {
                SectionHeading("Scan Table", subtitle: "ranked names for the current universe")
                Text("Holdings stay here.  The interactive scan — score, price, and watchlist actions — is its own desk.")
                    .font(.appSubheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Button(action: openScan) {
                    Label("Open Scan", systemImage: "tablecells")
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

private struct PositionsSection: View {
    let positions: [Position]
    let orders: [EquityOrder]
    let policy: PolicySummary
    let stopPlans: [String: MobileStopPlan]
    @Binding var presentedItem: PresentedMarketItem?

    var body: some View {
        VStack(spacing: 10) {
            SectionHeading("Positions", subtitle: "Current broker holdings")
            if positions.isEmpty {
                EmptyStateCard(
                    title: "No Open Positions",
                    message: "Holdings from the selected broker account will appear here.",
                    systemImage: "square.stack.3d.up"
                )
            } else {
                ForEach(positions) { position in
                    PositionRow(
                        position: position,
                        orders: orders,
                        policy: policy,
                        stopPlan: stopPlans[position.symbol],
                        presentedItem: $presentedItem
                    )
                }
            }
        }
    }
}

private struct PositionRow: View {
    let position: Position
    let orders: [EquityOrder]
    let policy: PolicySummary
    let stopPlan: MobileStopPlan?
    @Binding var presentedItem: PresentedMarketItem?

    /// The console's per-position Protection derive (app/console/lib/derive.ts).  Nil means the
    /// snapshot predates the additive riskRules projection AND neither a resting broker stop nor
    /// a per-position plan can answer alone — the line stays absent rather than guessing.
    private var protection: PositionProtection.Info? {
        PositionProtection.derive(position: position, orders: orders, policy: policy, stopPlan: stopPlan)
    }

    private var protectionColor: Color {
        guard let tone = protection?.tone else { return .secondary }
        switch tone {
        case .positive: return AppPalette.positive
        case .warning: return AppPalette.warning
        case .muted: return .secondary
        }
    }

    var body: some View {
        Button {
            presentedItem = .position(position)
        } label: {
            AppCard {
                HStack(alignment: .top, spacing: 12) {
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 8) {
                            TickerLogo(symbol: position.symbol, size: 26)
                            Text(position.symbol)
                                .font(.appHeadline)
                            if position.quantity < 0 {
                                StatusPill("Short", color: AppPalette.negative)
                            }
                        }
                        Text("\(AppFormat.number(abs(position.quantity))) shares")
                            .font(.appSubheadline)
                            .foregroundStyle(.secondary)
                        if let sector = position.sector, !sector.isEmpty {
                            Text(sector)
                                .font(.appCaption)
                                .foregroundStyle(.secondary)
                        }
                        if let protection {
                            HStack(spacing: 6) {
                                Text("Protection:")
                                    .font(.appCaption)
                                    .foregroundStyle(.secondary)
                                if let label = protection.label {
                                    Text(label)
                                        .font(.appCaption.weight(.semibold))
                                        .foregroundStyle(protectionColor)
                                } else {
                                    // The console's honest "checked and unprotected" answer
                                    // (deriveProtection label null → em dash), never a guess.
                                    Text("—")
                                        .font(.appCaption.weight(.semibold))
                                        .foregroundStyle(.tertiary)
                                }
                            }
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel("Protection: \(protection.detail)")
                        }
                    }
                    Spacer()
                    VStack(alignment: .trailing, spacing: 5) {
                        Text(AppFormat.money(position.marketValue))
                            .font(.appHeadline)
                        Text("Avg \(AppFormat.money(position.averageCost))")
                            .font(.appCaption)
                            .foregroundStyle(.secondary)
                    }
                    Image(systemName: "chevron.right")
                        .font(.appCaption.weight(.semibold))
                        .foregroundStyle(.tertiary)
                        .padding(.top, 4)
                }
            }
        }
        .buttonStyle(.plain)
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityAddTraits(.isButton)
        .accessibilityLabel(protectionAccessibilityLabel)
        .accessibilityHint("Opens position and company details")
    }

    private var protectionAccessibilityLabel: String {
        var label = "\(position.symbol) position, \(AppFormat.number(position.quantity)) \(AppFormat.positionQuantityUnit(position.quantity)), worth \(AppFormat.money(position.marketValue))"
        if let protection {
            label += ", \(protection.detail)"
        }
        return label
    }
}

private struct OrdersSection: View {
    let orders: [EquityOrder]
    let accountNumber: String?
    @Binding var presentedSymbol: PresentedSymbol?
    var focusedSymbol: String? = nil

    var body: some View {
        VStack(spacing: 10) {
            SectionHeading("Orders", subtitle: "Open and Recent Broker Orders")
            if orders.isEmpty {
                EmptyStateCard(
                    title: "No Orders Reported",
                    message: "Broker orders for the selected account will appear here.",
                    systemImage: "doc.text.magnifyingglass"
                )
            } else {
                ForEach(orders) { order in
                    OrderRow(
                        order: order,
                        accountNumber: accountNumber,
                        presentedSymbol: $presentedSymbol
                    )
                    // Per-order key: `.id(order.symbol)` collided when one symbol had two
                    // orders.  The deep-link scroll target is mapped in MarketsView.
                    .id("order-\(order.id)")
                    .overlay {
                        if focusedSymbol == order.symbol {
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .stroke(AppPalette.accent, lineWidth: 2)
                                .allowsHitTesting(false)
                        }
                    }
                }
            }
        }
    }
}

private struct OrderRow: View {
    @Environment(MobileStore.self) private var store
    @State private var confirmingCancel = false
    @State private var showingReplaceSheet = false

    let order: EquityOrder
    let accountNumber: String?
    @Binding var presentedSymbol: PresentedSymbol?

    private var operationID: String { OrderCancellation.operationID(orderId: order.id) }

    /// Cancel is offered exactly where the server would accept it (working states only) and on
    /// a deployment that advertises the command.  It is otherwise ungated: cancelling is
    /// risk-reducing, so it stays available while the strategy is stopped, matching the console.
    private var showsCancel: Bool {
        OrderCancellation.isCancellable(order) && store.serverAdvertises(OrderCancellation.commandType)
    }

    private var canCancel: Bool {
        !store.isBusy(operationID) && store.canSubmit(OrderCancellation.commandType)
    }

    private var replaceOperationID: String { OrderReplacement.operationID(orderId: order.id) }

    /// Replace-at-market is offered ONLY where the server's own replacement precondition would
    /// accept it right now (stale limit/stop-limit with an unfilled remainder — OrderReplacement
    /// mirrors src/lib/stale-limit-orders.ts), on a deployment that advertises the command, and
    /// only with an account number to send: the stale-view guard and the live confirmation both
    /// verify against it server-side.  A nil policy field (older payload) falls back to the
    /// shared 15-minute default, exactly like app/console/orders/lib.ts.
    private var showsReplace: Bool {
        let standing = store.snapshot?.policy.staleLimitOrderMinutes ?? OrderReplacement.defaultStaleLimitMinutes
        guard OrderReplacement.isStale(order, policyStaleLimitOrderMinutes: standing) else { return false }
        guard store.serverAdvertises(OrderReplacement.commandType) else { return false }
        return !(accountNumber ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var canReplace: Bool {
        !store.isBusy(replaceOperationID) && store.canSubmit(OrderReplacement.commandType)
    }

    private var statusColor: Color {
        switch order.state.lowercased() {
        case "filled": return AppPalette.positive
        case "cancelled", "canceled", "rejected", "failed": return AppPalette.negative
        default: return AppPalette.warning
        }
    }

    var body: some View {
        AppCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    SymbolTapButton(symbol: order.symbol, logoSize: 24) {
                        presentedSymbol = PresentedSymbol(symbol: order.symbol)
                    }
                    StatusPill(order.side.uppercased(), color: sideColor)
                    Spacer()
                    StatusPill(AppFormat.brokerStateLabel(order.state), color: statusColor)
                }
                HStack {
                    Text(orderDescription)
                        .font(.appSubheadline)
                    Spacer()
                    Text(AppFormat.dateTime(order.updatedAt ?? order.createdAt))
                        .font(.appCaption)
                        .foregroundStyle(.secondary)
                }
                if showsCancel || showsReplace {
                    HStack(spacing: 8) {
                        Spacer()
                        if showsReplace {
                            Button {
                                AppHaptics.warning()
                                showingReplaceSheet = true
                            } label: {
                                HStack(spacing: 7) {
                                    if store.isBusy(replaceOperationID) {
                                        ProgressView()
                                            .controlSize(.small)
                                    } else {
                                        Image(systemName: "arrow.triangle.2.circlepath")
                                    }
                                    Text("Replace at Market")
                                        .fontWeight(.semibold)
                                }
                                .frame(minHeight: 44)
                            }
                            .buttonStyle(.bordered)
                            .tint(AppPalette.warning)
                            .disabled(!canReplace)
                            .accessibilityLabel(replaceAccessibilityLabel)
                        }
                        if showsCancel {
                            Button {
                                AppHaptics.warning()
                                confirmingCancel = true
                            } label: {
                                HStack(spacing: 7) {
                                    if store.isBusy(operationID) {
                                        ProgressView()
                                            .controlSize(.small)
                                    } else {
                                        Image(systemName: "xmark.circle")
                                    }
                                    Text("Cancel Order")
                                        .fontWeight(.semibold)
                                }
                                .frame(minHeight: 44)
                            }
                            .buttonStyle(.bordered)
                            .disabled(!canCancel)
                            .accessibilityLabel("Cancel \(order.symbol) \(order.side.lowercased()) order")
                        }
                    }
                }
            }
        }
        // Same ceremony as the button: the swipe opens the existing confirmation dialog, never
        // firing the cancel directly.  Mirrors swipe-to-reject on proposals.
        .swipeRevealAction(
            title: "Cancel",
            systemImage: "xmark.circle",
            tint: AppPalette.negative,
            isEnabled: showsCancel && canCancel
        ) {
            AppHaptics.warning()
            confirmingCancel = true
        }
        .confirmationDialog(
            OrderCancellation.confirmationTitle(order),
            isPresented: $confirmingCancel,
            titleVisibility: .visible
        ) {
            Button("Cancel Order", role: .destructive, action: cancelOrder)
            Button("Keep It Working", role: .cancel) {}
        } message: {
            Text(OrderCancellation.confirmationMessage(order))
        }
        // The replace runs the web's stale-limit replace sheet: the facts, the honest "no price
        // cap" sentence, and — on a live account — the same typed live confirmation, submitted
        // through the SAME order.replace_at_market command the server's replacement state
        // machine (and its idempotency/lease fencing) already owns.
        .sheet(isPresented: $showingReplaceSheet) {
            ReplaceAtMarketSheet(order: order, accountNumber: accountNumber)
        }
    }

    private func cancelOrder() {
        AppHaptics.heavy()
        Task {
            await store.submit(
                OrderCancellation.commandType,
                payload: OrderCancellation.payload(orderId: order.id, accountNumber: accountNumber),
                operationID: operationID
            )
        }
    }

    private var replaceAccessibilityLabel: String {
        let remaining = OrderCancellation.remainingQuantity(order)
        var label = "Replace stale \(order.symbol) \(order.side.lowercased()) order at market"
        if let remaining {
            label += ", \(AppFormat.number(remaining)) shares remain"
        }
        return label
    }

    private var sideColor: Color {
        order.isLongSide ? AppPalette.positive : AppPalette.negative
    }

    private var orderDescription: String {
        var values = [AppFormat.orderTypeLabel(order.type)]
        if let quantity = order.quantity { values.append("\(AppFormat.number(quantity)) shares") }
        if let filled = order.filledQuantity, filled > 0 { values.append("\(AppFormat.number(filled)) filled") }
        if let limit = order.limitPrice { values.append("@ \(AppFormat.money(limit))") }
        if let stop = order.stopPrice { values.append("stop \(AppFormat.money(stop))") }
        return values.joined(separator: " · ")
    }
}

/// The phone-side stale-limit replace sheet — the iOS counterpart of the console's
/// ReplaceMarketSheet (app/console/orders/replace-market-sheet.tsx).  It restates exactly what
/// the server will do (cancel the working limit order → re-check at the broker → submit only
/// the remaining quantity as a market order, good-for-day, regular hours) and runs the same
/// typed live-confirmation ritual on a live account: the typed words are the consent, the
/// server is the authority, and a mismatch fails the command with the server's own reasons.
private struct ReplaceAtMarketSheet: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let order: EquityOrder
    let accountNumber: String?

    @State private var typedText = ""
    @State private var submitError: String?

    private var operationID: String { OrderReplacement.operationID(orderId: order.id) }

    /// Unfilled remainder — exactly what the market replacement would submit (nil for a
    /// dollar-based order, which can never reach this sheet: it is never stale-replaceable).
    private var remaining: Double { OrderCancellation.remainingQuantity(order) ?? 0 }

    private var busy: Bool { store.isBusy(operationID) }

    /// Server semantics (deriveReality / deriveExecutionState): the ACTIVE account's
    /// environment — anything that is not `paper` executes live.  Unknown is read as live, the
    /// conservative direction: a typed confirmation on a paper account is simply ignored by the
    /// server (assertMarketReplaceConfirmation returns early for non-live), while its absence
    /// on a live account is a guaranteed refusal.
    private var liveEnvironment: Bool {
        let environment = store.snapshot?.readiness.activeConnectedAccount?.environment ?? ""
        return environment.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() != "paper"
    }

    /// Owner preference mirrored from the web sheet: with typed confirmation off, a live
    /// replace is one tap (the server honors the same flag via assertMarketReplaceConfirmation).
    private var needsTyped: Bool {
        OrderReplacement.needsTypedConfirmation(
            liveEnvironment: liveEnvironment,
            requireTypedConfirmation: store.snapshot?.policy.requireTypedConfirmation
        )
    }

    private var expectedText: String { OrderReplacement.expectedConfirmationText(symbol: order.symbol) }

    private var typedMatches: Bool { OrderReplacement.typedTextMatches(typedText, symbol: order.symbol) }

    private var accountTail: String? {
        let account = (accountNumber ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard account.count > 4 else { return account.isEmpty ? nil : account }
        return String(account.suffix(4))
    }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                facts
                Text(OrderReplacement.explanationText(symbol: order.symbol, remaining: remaining))
                    .font(.appSubheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                if let filled = order.filledQuantity, filled > 0, let quantity = order.quantity {
                    Text(OrderReplacement.alreadyFilledNotice(filled: filled, quantity: quantity))
                        .font(.appCaption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if liveEnvironment {
                    liveSection
                } else {
                    Text(OrderReplacement.paperNoticeText())
                        .font(.appCaption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let submitError {
                    Text(submitError)
                        .font(.appCaption)
                        .foregroundStyle(AppPalette.negative)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                buttons
            }
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(AppPalette.background.ignoresSafeArea())
            .navigationTitle(OrderReplacement.sheetTitle(symbol: order.symbol))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Keep It") { dismiss() }
                        .disabled(busy)
                }
            }
        }
    }

    private var facts: some View {
        VStack(alignment: .leading, spacing: 6) {
            fact("Order", value: "\(order.side.uppercased()) \(AppFormat.orderTypeLabel(order.type))")
            fact("Broker State", value: AppFormat.brokerStateLabel(order.state))
            fact("Remaining", value: "\(AppFormat.number(remaining)) shares")
            workingForFact
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(AppPalette.accent.opacity(0.06), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    @ViewBuilder
    private var workingForFact: some View {
        let age = OrderReplacement.ageMinutes(createdAt: order.createdAt)
        let threshold = OrderReplacement.staleThresholdMinutes(
            policyStaleLimitOrderMinutes: store.snapshot?.policy.staleLimitOrderMinutes
        )
        if let working = OrderReplacement.workingForText(minutes: age) {
            fact("Working For", value: "\(working) (stale after \(threshold)m)")
        }
    }

    private func fact(_ label: String, value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(label)
                .font(.appCaption)
                .foregroundStyle(.secondary)
                .frame(width: 110, alignment: .leading)
            Text(value)
                .font(.appSubheadline.monospacedDigit())
                .foregroundStyle(.primary)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var liveSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 6) {
                Text("Brokerage Account")
                    .font(.appCaption.weight(.semibold))
                Text(OrderReplacement.liveNoticeText(
                    side: order.side,
                    symbol: order.symbol,
                    remaining: remaining,
                    accountTail: accountTail
                ))
                .font(.appSubheadline.monospacedDigit())
                .fixedSize(horizontal: false, vertical: true)
                Text(OrderReplacement.serverRecheckText())
                    .font(.appCaption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if needsTyped {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Type Exactly: \(expectedText)")
                        .font(.appCaption.weight(.semibold))
                        .foregroundStyle(.primary)
                    TextField(expectedText, text: $typedText)
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()
                        .submitLabel(.done)
                        .font(.system(.subheadline, design: .monospaced))
                    Text("The words are the consent — the server re-verifies them and refuses any mismatch.")
                        .font(.appCaption2)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(AppPalette.warning.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private var buttons: some View {
        VStack(spacing: 10) {
            Button {
                submit()
            } label: {
                HStack(spacing: 7) {
                    if busy {
                        ProgressView().controlSize(.small)
                    }
                    Text(needsTyped && !typedMatches ? "Type the Confirmation Phrase First" : "Replace at Market")
                        .fontWeight(.semibold)
                }
                .frame(maxWidth: .infinity)
                .frame(minHeight: 44)
            }
            .buttonStyle(.borderedProminent)
            .tint(AppPalette.negative)
            .disabled(busy || (needsTyped && !typedMatches))
            Button {
                dismiss()
            } label: {
                Text("Keep the Limit Order")
                    .fontWeight(.semibold)
                    .frame(maxWidth: .infinity)
                    .frame(minHeight: 44)
            }
            .buttonStyle(.bordered)
            .disabled(busy)
        }
    }

    private func submit() {
        guard !busy else { return }
        AppHaptics.heavy()
        submitError = nil
        let withTyped = needsTyped
        Task { @MainActor in
            let ok = await store.submit(
                OrderReplacement.commandType,
                payload: OrderReplacement.payload(
                    orderId: order.id,
                    accountNumber: accountNumber,
                    typedText: withTyped ? typedText : nil,
                    remainingQuantity: withTyped ? remaining : nil
                ),
                operationID: operationID
            )
            if ok {
                AppHaptics.success()
                dismiss()
            } else {
                // The sheet stays open so the facts remain visible; the server's own refusal
                // (stale-view guard, confirmation mismatch, lease busy) carries the message.
                submitError = store.error ?? "The replacement was not accepted."
            }
        }
    }
}

private struct WatchlistSection: View {
    @Environment(MobileStore.self) private var store

    @Binding var ticker: String
    let items: [WatchlistItem]
    @Binding var presentedSymbol: PresentedSymbol?
    var focusedSymbol: String? = nil

    var body: some View {
        VStack(spacing: 10) {
            SectionHeading("Watchlist")
            AppCard {
                VStack(spacing: 12) {
                    HStack {
                        TextField("Ticker", text: $ticker)
                            .textInputAutocapitalization(.characters)
                            .autocorrectionDisabled()
                            .submitLabel(.done)
                            .onSubmit(addTicker)
                        Button("Add", action: addTicker)
                            .buttonStyle(.borderedProminent)
                            .disabled(
                                normalizedTicker.isEmpty ||
                                store.isBusy(addOperationID) ||
                                !store.canSubmit("watchlist.add")
                            )
                    }

                    if items.isEmpty {
                        Text("No symbols watched yet.")
                            .font(.appSubheadline)
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    } else {
                        FlowSymbols(items: items, presentedSymbol: $presentedSymbol, focusedSymbol: focusedSymbol)
                        if let delay = store.watchlistPriceDelay {
                            Text("Prices are \(delay.label).\u{00A0} Quote time \(AppFormat.relative(delay.asOf)).")
                                .font(.appCaption2)
                                .foregroundStyle(.secondary)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
            }
        }
    }

    private var normalizedTicker: String {
        ticker.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
    }

    private var addOperationID: String { "watchlist.add:\(normalizedTicker)" }

    private func addTicker() {
        let symbol = normalizedTicker
        guard !symbol.isEmpty else { return }
        ticker = ""
        Task {
            await store.submit(
                "watchlist.add",
                payload: ["symbol": symbol],
                operationID: "watchlist.add:\(symbol)"
            )
        }
    }
}

private struct FlowSymbols: View {
    let items: [WatchlistItem]
    @Binding var presentedSymbol: PresentedSymbol?var focusedSymbol: String? = nil

    var body: some View {
        // Content-sized wrap — do not use LazyVGrid(.adaptive(minimum: 92)).
        // That cell was narrower than logo + ticker + 44pt remove, so `SPCX`
        // and `XOM` wrapped mid-symbol.  Issue #2657.
        WrappingHStack(spacing: 8, lineSpacing: 8) {
            ForEach(items) { item in
                WatchlistChip(item: item, presentedSymbol: $presentedSymbol)
                    .id(item.symbol)
                    .overlay {
                        if focusedSymbol == item.symbol {
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .stroke(AppPalette.accent, lineWidth: 2)
                                .allowsHitTesting(false)
                        }
                    }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct WatchlistChip: View {
    @Environment(MobileStore.self) private var store

    let item: WatchlistItem
    @Binding var presentedSymbol: PresentedSymbol?

    private var operationID: String { "watchlist.remove:\(item.symbol)" }

    private var quote: WatchlistQuote? {
        store.watchlistQuote(for: item.symbol)
    }

    private var changeColor: Color {
        guard let changePct = quote?.displayChangePct else { return .secondary }
        return changePct >= 0 ? AppPalette.positive : AppPalette.negative
    }

    var body: some View {
        // Two sibling buttons, not nested: tapping the logo/symbol/open area opens company
        // info; tapping the trailing x removes the watch.  Both stay real, separately
        // labeled buttons for VoiceOver.
        HStack(spacing: 6) {
            Button {
                presentedSymbol = PresentedSymbol(symbol: item.symbol)
            } label: {
                HStack(spacing: 6) {
                    TickerLogo(symbol: item.symbol, size: 18)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(item.symbol)
                            .font(.appSubheadline.weight(.semibold))
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                        // Live price from the batched watchlist read.  Missing quote or a
                        // failed fetch reads "—": a watchlist strip never invents a price.
                        HStack(spacing: 4) {
                            Text(AppFormat.money(quote?.price, compact: true))
                                .font(.appCaption.weight(.medium).monospacedDigit())
                                .foregroundStyle(.primary)
                            if let changePct = quote?.displayChangePct {
                                Text(AppFormat.percent(changePct, signed: true))
                                    .font(.appCaption2.weight(.semibold).monospacedDigit())
                                    .foregroundStyle(changeColor)
                            }
                        }
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                    }
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(priceAccessibilityLabel)

            Button {
                Task {
                    await store.submit(
                        "watchlist.remove",
                        payload: ["symbol": item.symbol],
                        operationID: operationID
                    )
                }
            } label: {
                Group {
                    if store.isBusy(operationID) {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.secondary)
                    }
                }
                // Icon is ~17pt — below the 44pt HIG minimum.  A fixed 44×44
                // frame keeps the hit area without the old `.padding(14)`
                // fighting the chip's intrinsic width.
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(store.isBusy(operationID) || !store.canSubmit("watchlist.remove"))
            .accessibilityLabel("Remove \(item.symbol) from watchlist")
        }
        .padding(.leading, 10)
        .padding(.trailing, 2)
        .background(AppPalette.accent.opacity(0.1), in: Capsule())
    }

    private var priceAccessibilityLabel: String {
        guard let price = quote?.price else {
            return "\(item.symbol) company info, no price loaded"
        }
        var label = "\(item.symbol) company info, \(AppFormat.money(price))"
        if let changePct = quote?.displayChangePct {
            label += ", \(AppFormat.percent(changePct, signed: true)) today"
        }
        return label
    }
}


/// Cross-symbol price alerts — the phone-side counterpart of the web Watchlist page's Price
/// Alerts card (app/console/watchlist/page.tsx), which lists EVERY alert with its status and a
/// delete control.  The phone's per-symbol list already lived inside SymbolInfoSheet
/// (PriceAlertsCard); this surface is the review/delete home across all symbols, reading the
/// same `snapshot.alerts` the server already ships.  Deletion goes through the existing
/// `alert.delete` mobile command (the same row component); creation stays per-symbol in the
/// info sheet, where the live price context lives.  Alerts fire server-side, notify once, and
/// never re-arm by themselves — the footer on the per-symbol card carries that sentence.
private struct AlertsSection: View {
    let alerts: [PriceAlert]

    /// Armed rows first, newest first inside each group — mirrors PriceAlertsCard and the web
    /// card's sort.
    private var sorted: [PriceAlert] {
        alerts.sorted { a, b in
            if (a.status == "armed") != (b.status == "armed") { return a.status == "armed" }
            return (a.createdAt ?? "") > (b.createdAt ?? "")
        }
    }

    var body: some View {
        VStack(spacing: 10) {
            SectionHeading("Price Alerts", subtitle: "All symbols, armed first")
            AppCard {
                VStack(alignment: .leading, spacing: 10) {
                    if sorted.isEmpty {
                        Text("No price alerts on any symbol.\u{00A0} Open a symbol's info sheet to add one.")
                            .font(.appSubheadline)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        ForEach(sorted) { alert in
                            PriceAlertRow(alert: alert, showsSymbol: true)
                        }
                    }
                }
            }
        }
    }
}
