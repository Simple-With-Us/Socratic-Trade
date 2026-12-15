import SwiftUI

/// Generic editors for the settings-parity surface: every policy field the server
/// definitions name and no bespoke editor owns, rendered from `SettingsDefinitions`
/// and written through the same `policy.patch` command, `expectedCurrent` guards,
/// and typed-CONFIRM ritual the bespoke Guardrails editors use.  Loosening
/// classification is a faithful port of the web console's
/// `app/console/lib/policy-diff.ts` `classify()` + `clearedFallback()`.

// MARK: - Classification

/// Plain numeric text for editor fields: no grouping, no trailing zeros beyond
/// what the value carries (editor seeds must round-trip through `Double(_:)`).
enum SettingsNumberText {
    static func plain(_ value: Double) -> String {
        if value.isFinite, value == value.rounded(), abs(value) < 1_000_000_000_000_000 {
            return String(Int(value))
        }
        return String(value)
    }
}

enum SettingsDirection: Equatable {
    case looser
    case tighter
    case changed
}

enum SettingsClassifier {
    /// The overnight cap pair is classified by its bespoke pair rules
    /// (`OvernightLiquidityCap`), never by the single-field rules here.
    private static let bespokePairPaths: Set<String> = [
        OvernightLiquidityCap.enabledField,
        OvernightLiquidityCap.valueField
    ]

    /// What the server does when this optional field is cleared: the shipped
    /// default that `mergePolicy` re-applies on read, or nil when clearing
    /// genuinely turns the guard off.  Mirrors `clearedFallback()` in
    /// policy-diff.ts, with the serialized def's precomputed `clearEffect`
    /// standing in for the web's `DEFAULT_POLICY` lookup: only a field whose
    /// clear effect is "default" falls back, and only to a positive number.
    /// `universeFloor.*` never falls back (the stored object overrides the
    /// default wholesale, so a cleared floor key stays off).
    static func clearedFallback(_ def: SettingsFieldDef) -> Double? {
        guard def.optional else { return nil }
        if def.path.hasPrefix("universeFloor.") { return nil }
        if def.path == OvernightLiquidityCap.valueField { return nil }
        guard def.clearEffect == "default" else { return nil }
        guard let fallback = def.defaultValue.numberValue,
              fallback.isFinite, fallback > 0 else { return nil }
        return fallback
    }

    static func classify(
        def: SettingsFieldDef,
        from: FieldPresence,
        to: FieldPresence
    ) -> SettingsDirection {
        if def.readOnly { return .changed }
        if bespokePairPaths.contains(def.path) { return .changed }

        if def.kind == .select {
            guard let rank = def.looseRank else { return .changed }
            // Blank means "the shipped default" (mergePolicy re-applies it on read).
            let fallback = def.defaultValue.stringKey
            func rankOf(_ presence: FieldPresence) -> Double? {
                guard let value = presence.jsonValue, !value.isNull else {
                    return rank[fallback]
                }
                let key = value.stringKey
                return rank[key.isEmpty ? fallback : key]
            }
            guard let fromRank = rankOf(from), let toRank = rankOf(to),
                  fromRank != toRank else { return .changed }
            return toRank > fromRank ? .looser : .tighter
        }

        guard let looserWhen = def.looserWhen else { return .changed }

        if def.kind == .bool {
            let on = to.jsonValue?.boolValue == true
            if looserWhen == "on" { return on ? .looser : .tighter }
            if looserWhen == "off" { return on ? .tighter : .looser }
            return .changed
        }

        // Numeric kinds (money / pct / int / minutes / seconds, and any other
        // kind carrying a numeric looserWhen) follow the web's number branch.
        let cleared = clearedFallback(def)
        func effectiveNumber(_ presence: FieldPresence) -> Double? {
            if let number = presence.jsonValue?.numberValue, number.isFinite {
                return number
            }
            return cleared
        }
        let fromNum = effectiveNumber(from)
        let toNum = effectiveNumber(to)
        // Removing a guard entirely (no default comes back) is the loosest move;
        // introducing one where none existed is tightening.
        if toNum == nil, fromNum != nil { return .looser }
        if fromNum == nil, toNum != nil { return .tighter }
        guard let fromNum, let toNum, fromNum != toNum else { return .changed }
        let up = toNum > fromNum
        return looserWhen == "up"
            ? (up ? .looser : .tighter)
            : (up ? .tighter : .looser)
    }
}

// MARK: - Patch building

enum SettingsPatchBuilder {
    /// Kinds that join the server's `expectedCurrent` precondition set when they
    /// sit at the top level (a dotted path's parent object is replaced or
    /// deep-merged server-side, so only top-level scalars assert a precondition —
    /// the same rule `OvernightLiquidityCap`'s builders follow).
    private static let preconditionKinds: Set<SettingsFieldKind> = [
        .money, .pct, .int, .minutes, .seconds, .bool, .select, .text
    ]

    /// `{"patch": {…}}` with the dotted path nested into dictionaries; a nil
    /// `newValue` clears the field (an explicit `NSNull()` at the leaf).
    /// `expectedCurrent` is added only for top-level scalar fields, asserting
    /// the current presence: the value, `NSNull()` when cleared, and nothing
    /// when absent (an absent field asserts nothing, like the cap's `.unset`).
    static func payload(
        def: SettingsFieldDef,
        newValue: JSONValue?,
        presence: FieldPresence
    ) -> [String: Any] {
        let parts = def.path.split(separator: ".").map(String.init)
        let leaf: Any = newValue?.anyValue ?? NSNull()
        var payload: [String: Any] = ["patch": nest(parts, leaf: leaf)]
        if !def.path.contains("."), preconditionKinds.contains(def.kind) {
            switch presence {
            case .value(let value):
                payload["expectedCurrent"] = [def.path: value.anyValue]
            case .cleared:
                payload["expectedCurrent"] = [def.path: NSNull()]
            case .absent:
                break
            }
        }
        return payload
    }

    private static func nest(_ parts: [String], leaf: Any) -> [String: Any] {
        guard let first = parts.first else { return [:] }
        if parts.count == 1 { return [first: leaf] }
        return [first: nest(Array(parts.dropFirst()), leaf: leaf)]
    }
}

// MARK: - Groups

/// One card per definition group, below Guardrails' bespoke cards.  Fields a
/// bespoke editor already owns are skipped so nothing renders twice.
struct GenericSettingsGroups: View {
    let definitions: SettingsDefinitions
    let policy: FullPolicy
    let onReload: () -> Void

    /// Owned by GuardrailEditRows (authority + the two notional caps and their
    /// % NAV counterparts) and OvernightCapEditRows (the cap pair).
    static let bespokeOwnedPaths: Set<String> = [
        "strategyAuthority",
        "maxOrderNotional",
        "maxOrderPctOfNav",
        "maxDailyNotional",
        "maxDailyPctOfNav",
        OvernightLiquidityCap.enabledField,
        OvernightLiquidityCap.valueField
    ]

    var body: some View {
        ForEach(definitions.groups) { group in
            let fields = group.fields.filter { !Self.bespokeOwnedPaths.contains($0.path) }
            if !fields.isEmpty {
                AppCard {
                    VStack(alignment: .leading, spacing: 10) {
                        SectionHeading(group.title)
                        ForEach(fields) { def in
                            GenericSettingRow(
                                def: def,
                                policy: policy,
                                definitions: definitions,
                                onReload: onReload
                            )
                        }
                    }
                }
            }
        }
    }
}

// MARK: - Row

/// Local equivalent of PolicyTightening.swift's private `PendingPolicyConfirm` —
/// that type is file-private, so the same ritual (same phrase, same copy shape,
/// same `store.submit` path) is re-declared here rather than widened there.
private struct GenericPendingPolicyConfirm: Identifiable {
    let id = UUID()
    let title: String
    let message: String
    let phrase: String
    let payload: [String: Any]
    let operationID: String
}

struct GenericSettingRow: View {
    @Environment(MobileStore.self) private var store

    let def: SettingsFieldDef
    let policy: FullPolicy
    let definitions: SettingsDefinitions
    let onReload: () -> Void

    @State private var pendingConfirm: GenericPendingPolicyConfirm?
    @State private var typedConfirm = ""
    @State private var catalog: [String] = []

    private var presence: FieldPresence {
        policy.document.presence(atPath: def.path)
    }

    private var isLiveAccount: Bool {
        let environment = store.snapshot.flatMap { snapshot in
            snapshot.readiness.activeConnectedAccount?.environment
                ?? store.displayedActiveAccount(in: snapshot)?.environment
        }
        return AccountMetrics.usesLiveMetrics(environment: environment)
    }

    private var operationID: String {
        PolicyTightening.operationID("generic:\(def.path)")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(def.label)
                Spacer(minLength: 12)
                Text(displayValue)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.trailing)
            }
            .font(.appSubheadline)
            if let hint = def.hint, !hint.isEmpty {
                Text(hint)
                    .font(.appCaption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !def.readOnly {
                editor
            }
        }
        .alert(
            pendingConfirm?.title ?? "Confirm",
            isPresented: Binding(
                get: { pendingConfirm != nil },
                set: { if !$0 { pendingConfirm = nil; typedConfirm = "" } }
            ),
            presenting: pendingConfirm
        ) { pending in
            TextField(pending.phrase, text: $typedConfirm)
                .textInputAutocapitalization(.characters)
                .autocorrectionDisabled()
            Button("Confirm") {
                submitConfirmed(pending)
            }
            .disabled(
                typedConfirm.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() != pending.phrase
            )
            Button("Cancel", role: .cancel) {
                pendingConfirm = nil
                typedConfirm = ""
            }
        } message: { pending in
            Text("Type exactly “\(pending.phrase)”.  \(pending.message)")
        }
        .task {
            if def.kind == .model || def.kind == .rotationPin {
                await loadCatalog()
            }
        }
    }

    // MARK: Display

    private var displayValue: String {
        switch presence {
        case .absent: return "not set"
        case .cleared: return "cleared"
        case .value(let value): return format(value)
        }
    }

    private func format(_ value: JSONValue) -> String {
        switch def.kind {
        case .money: return AppFormat.money(value.numberValue)
        case .pct: return DeskCopy.percentPoints(value.numberValue)
        case .int, .minutes, .seconds:
            guard let number = value.numberValue else { return "—" }
            return number.formatted(.number.precision(.fractionLength(0...2)))
        case .bool: return DeskCopy.yesNo(value.boolValue)
        case .select:
            let key = value.stringKey
            return def.options?.first(where: { $0.value == key })?.label ?? key
        case .indexList, .symbolList, .orderTypeList:
            let items = value.arrayValue?.compactMap(\.stringValue) ?? []
            return items.isEmpty ? "none" : items.joined(separator: ", ")
        case .numberMap:
            let count = value.objectValue?.count ?? 0
            return count == 1 ? "1 entry" : "\(count) entries"
        case .rotationPin:
            if let label = value.objectValue?["label"]?.stringValue, !label.isEmpty {
                return label
            }
            return "set"
        case .text, .model, .unknown:
            return value.stringValue ?? value.stringKey
        }
    }

    // MARK: Editors

    @ViewBuilder
    private var editor: some View {
        switch def.kind {
        case .bool:
            Toggle("Enabled", isOn: Binding(
                get: { presence.jsonValue?.boolValue ?? false },
                set: { submit(newValue: .bool($0)) }
            ))
            .font(.appSubheadline)
            .disabled(!store.canSubmit(PolicyTightening.commandType))
        case .money, .pct, .int, .minutes, .seconds:
            GenericNumericEditor(def: def, presence: presence) { submit(newValue: $0) }
        case .select:
            Menu {
                ForEach(def.options ?? []) { option in
                    Button(option.label) { submitSelect(option) }
                }
            } label: {
                HStack {
                    Text("Change")
                    Spacer(minLength: 8)
                    Text(displayValue).foregroundStyle(.secondary)
                }
                .font(.appSubheadline)
            }
            .disabled(!store.canSubmit(PolicyTightening.commandType))
        case .text:
            GenericTextEditor(def: def, presence: presence) { submit(newValue: $0) }
        case .model:
            Menu {
                ForEach(catalog, id: \.self) { id in
                    Button(id) { submit(newValue: .string(id)) }
                }
            } label: {
                HStack {
                    Text("Change Model")
                    Spacer(minLength: 8)
                    Text(displayValue).foregroundStyle(.secondary)
                }
                .font(.appSubheadline)
            }
            .disabled(catalog.isEmpty || !store.canSubmit(PolicyTightening.commandType))
        case .indexList:
            ForEach(definitions.indices) { index in
                Toggle(index.label, isOn: listToggleBinding(index.id))
                    .font(.appSubheadline)
                    .disabled(!store.canSubmit(PolicyTightening.commandType))
            }
        case .symbolList:
            GenericSymbolListEditor(def: def, presence: presence) { submit(newValue: $0) }
        case .orderTypeList:
            ForEach(definitions.orderTypes, id: \.self) { orderType in
                Toggle(orderType.replacingOccurrences(of: "_", with: " "), isOn: listToggleBinding(orderType))
                    .font(.appSubheadline)
                    .disabled(!store.canSubmit(PolicyTightening.commandType))
            }
        case .numberMap:
            GenericNumberMapEditor(def: def, presence: presence) { submit(newValue: $0) }
        case .rotationPin:
            GenericRotationPinEditor(def: def, presence: presence, catalog: catalog) { submit(newValue: $0) }
        case .unknown:
            EmptyView()
        }
    }

    private func listToggleBinding(_ element: String) -> Binding<Bool> {
        Binding(
            get: { policy.document.stringArray(atPath: def.path).contains(element) },
            set: { enabled in
                var updated = policy.document.stringArray(atPath: def.path)
                if enabled {
                    if !updated.contains(element) { updated.append(element) }
                } else {
                    updated.removeAll { $0 == element }
                }
                submit(newValue: .array(updated.map(JSONValue.string)))
            }
        )
    }

    private func submitSelect(_ option: SettingsFieldOption) {
        if let mapped = def.optionValues?[option.value] {
            // A null mapping clears the field (e.g. "" → use the global default).
            submit(newValue: mapped.isNull ? nil : mapped)
        } else {
            submit(newValue: .string(option.value))
        }
    }

    // MARK: Submission ritual (mirrors OvernightCapEditRows)

    private func submit(newValue: JSONValue?) {
        let current = presence
        let target: FieldPresence = newValue.map(FieldPresence.value) ?? .cleared
        let direction = SettingsClassifier.classify(def: def, from: current, to: target)
        let payload = SettingsPatchBuilder.payload(def: def, newValue: newValue, presence: current)
        if PolicyTightening.needsTypedConfirm(
            isLiveAccount: isLiveAccount,
            requireTypedConfirmation: store.snapshot?.policy.requireTypedConfirmation,
            isLoosening: direction == .looser
        ) {
            pendingConfirm = GenericPendingPolicyConfirm(
                title: "Change \(def.label)",
                message: "Type \(PolicyTightening.loosenConfirmPhrase) to set \(def.label) to \(targetDescription(newValue)).",
                phrase: PolicyTightening.loosenConfirmPhrase,
                payload: payload,
                operationID: operationID
            )
            typedConfirm = ""
            return
        }
        performSubmit(payload)
    }

    private func targetDescription(_ newValue: JSONValue?) -> String {
        guard let newValue else { return "cleared" }
        switch newValue {
        case .bool(let value): return value ? "on" : "off"
        case .number(let value): return value.formatted(.number.precision(.fractionLength(0...2)))
        case .string(let value): return value
        default: return "the new value"
        }
    }

    private func submitConfirmed(_ pending: GenericPendingPolicyConfirm) {
        let typed = typedConfirm.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        typedConfirm = ""
        guard typed == pending.phrase else {
            store.error = "Type \(pending.phrase) to confirm."
            return
        }
        performSubmit(pending.payload, operationID: pending.operationID)
    }

    private func performSubmit(_ payload: [String: Any], operationID overrideOperationID: String? = nil) {
        let operationID = overrideOperationID ?? self.operationID
        Task {
            await store.submit(
                PolicyTightening.commandType,
                payload: payload,
                operationID: operationID
            )
            onReload()
        }
    }

    /// The strategy-models catalog, from the same receipt StrategyModelSettingsView
    /// loads: `store.fetchStrategyModels(accountID:)` for the snapshot's active
    /// connected account (`snapshot.policy.connectedAccountId`, as that view uses).
    private func loadCatalog() async {
        guard let accountID = store.snapshot?.policy.connectedAccountId else { return }
        if let receipt = try? await store.fetchStrategyModels(accountID: accountID) {
            catalog = (receipt.catalog ?? []).map(\.id)
        }
    }
}

// MARK: - Kind editors

private struct GenericNumericEditor: View {
    let def: SettingsFieldDef
    let presence: FieldPresence
    let onSubmit: (JSONValue?) -> Void

    @State private var text = ""
    @State private var seeded = false

    var body: some View {
        HStack(spacing: 8) {
            TextField("Value", text: $text)
                .keyboardType(.decimalPad)
                .font(.appSubheadline)
            Button("Set") {
                let cleaned = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    .replacingOccurrences(of: "$", with: "")
                    .replacingOccurrences(of: ",", with: "")
                    .replacingOccurrences(of: "%", with: "")
                guard let value = Double(cleaned), value.isFinite else { return }
                onSubmit(.number(def.kind == .int ? value.rounded(.down) : value))
            }
            .disabled(Double(text.replacingOccurrences(of: ",", with: "")) == nil)
            if def.optional, presence.isSet {
                Button("Clear", role: .destructive) { onSubmit(nil) }
            }
        }
        .onAppear {
            guard !seeded else { return }
            seeded = true
            if let number = presence.jsonValue?.numberValue {
                text = SettingsNumberText.plain(number)
            }
        }
    }
}

private struct GenericTextEditor: View {
    let def: SettingsFieldDef
    let presence: FieldPresence
    let onSubmit: (JSONValue?) -> Void

    @State private var text = ""
    @State private var seeded = false

    var body: some View {
        HStack(spacing: 8) {
            TextField("Value", text: $text)
                .font(.appSubheadline)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Set") { onSubmit(.string(text)) }
                .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            if def.optional, presence.isSet {
                Button("Clear", role: .destructive) { onSubmit(nil) }
            }
        }
        .onAppear {
            guard !seeded else { return }
            seeded = true
            text = presence.jsonValue?.stringValue ?? ""
        }
    }
}

private struct GenericSymbolListEditor: View {
    let def: SettingsFieldDef
    let presence: FieldPresence
    let onSubmit: (JSONValue?) -> Void

    @State private var draft = ""

    private var symbols: [String] {
        presence.jsonValue?.arrayValue?.compactMap(\.stringValue) ?? []
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(symbols, id: \.self) { symbol in
                HStack {
                    Text(symbol).font(.appSubheadline)
                    Spacer(minLength: 8)
                    Button("Remove") {
                        onSubmit(.array(symbols.filter { $0 != symbol }.map(JSONValue.string)))
                    }
                    .font(.appSubheadline)
                }
            }
            HStack(spacing: 8) {
                TextField("Symbol", text: $draft)
                    .font(.appSubheadline)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                Button("Add") {
                    let symbol = draft.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
                    draft = ""
                    guard !symbol.isEmpty, !symbols.contains(symbol) else { return }
                    onSubmit(.array((symbols + [symbol]).map(JSONValue.string)))
                }
                .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            if def.optional, presence.isSet {
                Button("Clear", role: .destructive) { onSubmit(nil) }
                    .font(.appSubheadline)
            }
        }
    }
}

private struct GenericNumberMapEditor: View {
    let def: SettingsFieldDef
    let presence: FieldPresence
    let onSubmit: (JSONValue?) -> Void

    @State private var newKey = ""
    @State private var newValue = ""

    private var entries: [String: Double] {
        var result: [String: Double] = [:]
        for (key, value) in presence.jsonValue?.objectValue ?? [:] {
            if let number = value.numberValue { result[key] = number }
        }
        return result
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(entries.keys.sorted(), id: \.self) { key in
                GenericNumberMapEntryRow(key: key, value: entries[key] ?? 0) { newNumber in
                    var updated = entries
                    if let newNumber {
                        updated[key] = newNumber
                    } else {
                        updated.removeValue(forKey: key)
                    }
                    onSubmit(.object(updated.mapValues(JSONValue.number)))
                }
            }
            HStack(spacing: 8) {
                TextField("Key", text: $newKey)
                    .font(.appSubheadline)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                TextField("Value", text: $newValue)
                    .keyboardType(.decimalPad)
                    .font(.appSubheadline)
                Button("Add") {
                    let key = newKey.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !key.isEmpty, let value = Double(newValue), value.isFinite else { return }
                    var updated = entries
                    updated[key] = value
                    newKey = ""
                    newValue = ""
                    onSubmit(.object(updated.mapValues(JSONValue.number)))
                }
                .disabled(newKey.isEmpty || Double(newValue) == nil)
            }
            if def.optional, presence.isSet {
                Button("Clear", role: .destructive) { onSubmit(nil) }
                    .font(.appSubheadline)
            }
        }
    }
}

private struct GenericNumberMapEntryRow: View {
    let key: String
    let value: Double
    let onChange: (Double?) -> Void

    @State private var text = ""
    @State private var seeded = false

    var body: some View {
        HStack(spacing: 8) {
            Text(key).font(.appSubheadline)
            Spacer(minLength: 8)
            TextField("Value", text: $text)
                .keyboardType(.decimalPad)
                .font(.appSubheadline)
                .multilineTextAlignment(.trailing)
            Button("Set") {
                guard let number = Double(text), number.isFinite else { return }
                onChange(number)
            }
            .disabled(Double(text) == nil)
            Button("Remove") { onChange(nil) }
                .font(.appSubheadline)
        }
        .onAppear {
            guard !seeded else { return }
            seeded = true
            text = SettingsNumberText.plain(value)
        }
    }
}

/// The rotation pin object (server `ModelRotationPin`): green / red model
/// pickers over the catalog plus "None", a label, an optional expiry, and
/// per-model weights as a number map — saved as one object in one submit.
private struct GenericRotationPinEditor: View {
    let def: SettingsFieldDef
    let presence: FieldPresence
    let catalog: [String]
    let onSubmit: (JSONValue?) -> Void

    @State private var green: String?
    @State private var red: String?
    @State private var label = ""
    @State private var hasExpiry = false
    @State private var expiry = Date()
    @State private var weights: [String: Double] = [:]
    @State private var seeded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            modelPicker("Green Model", selection: $green)
            modelPicker("Red Model", selection: $red)
            TextField("Label", text: $label)
                .font(.appSubheadline)
                .autocorrectionDisabled()
            Toggle("Expires", isOn: $hasExpiry)
                .font(.appSubheadline)
            if hasExpiry {
                DatePicker("Expiry", selection: $expiry)
                    .font(.appSubheadline)
            }
            GenericRotationWeightsEditor(weights: $weights)
            HStack(spacing: 8) {
                Button("Save") { onSubmit(.object(pinObject)) }
                if def.optional, presence.isSet {
                    Button("Clear", role: .destructive) { onSubmit(nil) }
                }
            }
            .font(.appSubheadline)
        }
        .onAppear { seed() }
    }

    private func modelPicker(_ title: String, selection: Binding<String?>) -> some View {
        Menu {
            Button("None") { selection.wrappedValue = nil }
            ForEach(catalog, id: \.self) { id in
                Button(id) { selection.wrappedValue = id }
            }
        } label: {
            HStack {
                Text(title)
                Spacer(minLength: 8)
                Text(selection.wrappedValue ?? "none").foregroundStyle(.secondary)
            }
            .font(.appSubheadline)
        }
    }

    private var pinObject: [String: JSONValue] {
        var object: [String: JSONValue] = [:]
        if let green { object["green"] = .string(green) }
        if let red { object["red"] = .string(red) }
        let trimmedLabel = label.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedLabel.isEmpty { object["label"] = .string(trimmedLabel) }
        if hasExpiry {
            object["expiresAt"] = .string(ISO8601DateFormatter().string(from: expiry))
        }
        if !weights.isEmpty {
            object["weights"] = .object(weights.mapValues(JSONValue.number))
        }
        return object
    }

    private func seed() {
        guard !seeded else { return }
        seeded = true
        guard let object = presence.jsonValue?.objectValue else { return }
        green = object["green"]?.stringValue
        red = object["red"]?.stringValue
        label = object["label"]?.stringValue ?? ""
        if let expiresAt = object["expiresAt"]?.stringValue,
           let date = ISO8601DateFormatter().date(from: expiresAt) {
            hasExpiry = true
            expiry = date
        }
        var seededWeights: [String: Double] = [:]
        for (key, value) in object["weights"]?.objectValue ?? [:] {
            if let number = value.numberValue { seededWeights[key] = number }
        }
        weights = seededWeights
    }
}

private struct GenericRotationWeightsEditor: View {
    @Binding var weights: [String: Double]
    @State private var newKey = ""
    @State private var newValue = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(weights.keys.sorted(), id: \.self) { key in
                HStack {
                    Text(key).font(.appSubheadline)
                    Spacer(minLength: 8)
                    Text((weights[key] ?? 0).formatted(.number.precision(.fractionLength(0...2))))
                        .font(.appSubheadline)
                        .foregroundStyle(.secondary)
                    Button("Remove") { weights.removeValue(forKey: key) }
                        .font(.appSubheadline)
                }
            }
            HStack(spacing: 8) {
                TextField("Model", text: $newKey)
                    .font(.appSubheadline)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                TextField("Weight", text: $newValue)
                    .keyboardType(.decimalPad)
                    .font(.appSubheadline)
                Button("Add") {
                    let key = newKey.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !key.isEmpty, let value = Double(newValue), value.isFinite else { return }
                    weights[key] = value
                    newKey = ""
                    newValue = ""
                }
                .disabled(newKey.isEmpty || Double(newValue) == nil)
            }
        }
    }
}
