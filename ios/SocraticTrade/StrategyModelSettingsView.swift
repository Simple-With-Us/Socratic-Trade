import SwiftUI

/// ST-4723: the shared per-model capability, decoded from the server's strategy-models catalog.
/// The website renders the same three states from the same registry.  An unknown raw value (a
/// newer server word this build does not know) decodes to nil and falls back to the legacy
/// `available` behavior, so a payload can never crash a decode.
enum StrategyModelCapability: String, Decodable {
    case available
    case unverified
    case unknown
}

struct StrategyModelOption: Decodable, Identifiable {
    let id: String
    let label: String
    let provider: String
    let available: Bool
    /// Nil on a server that predates the field (or an unrecognized value): the legacy
    /// `available` boolean then drives selection exactly as before.
    let capability: StrategyModelCapability?

    private enum CodingKeys: String, CodingKey {
        case id, label, provider, available, capability
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        label = try values.decode(String.self, forKey: .label)
        provider = try values.decode(String.self, forKey: .provider)
        available = try values.decode(Bool.self, forKey: .available)
        capability = try? values.decodeIfPresent(StrategyModelCapability.self, forKey: .capability)
    }

    /// Whether the owner can explicitly choose this model.  An unverified or unknown capability
    /// never hides the explicit opt-in (owner ruling: unknown must not hide an explicit opt-in
    /// solely because the broker cannot report capabilities); it stays selectable and flagged.
    /// With no capability field (older server) the legacy boolean decides, unchanged.
    var selectable: Bool {
        guard let capability else { return available }
        switch capability {
        case .available: return available
        case .unverified, .unknown: return true
        }
    }

    /// The mark shown next to the label — the SAME words the website shows (ST-4723).  Nil for
    /// "available" and for a server that sent no capability.
    var capabilityMark: String? {
        switch capability {
        case .unverified: return "(unverified)"
        case .unknown: return "(capability unknown)"
        case .available, nil: return nil
        }
    }

    /// The option row's text: the catalog label, then the capability mark when there is one.
    var optionText: String {
        guard let capabilityMark else { return label }
        return "\(label) \(capabilityMark)"
    }
}

/// One model entry a save left out (server `DroppedModelEntry`, mobile-strategy-model-contract).
struct StrategyModelDroppedEntry: Decodable {
    let field: String
    let entry: String
    /// Any code the server sent — an unknown one gets the generic sentence.
    let reason: String
}

struct StrategyModelReceipt: Decodable {
    let accountId: String
    let revision: String
    let settings: StrategyModelValues
    let catalog: [StrategyModelOption]?
    /// Entries this save left out (owner rule, Dec 2: never drop anything silently).
    let droppedEntries: [StrategyModelDroppedEntry]
    /// Set only when more entries were left out than were listed.
    let droppedEntriesTotal: Int?

    private enum CodingKeys: String, CodingKey {
        case accountId, revision, settings, catalog, droppedEntries, droppedEntriesTotal
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        accountId = try values.decode(String.self, forKey: .accountId)
        revision = try values.decode(String.self, forKey: .revision)
        settings = try values.decode(StrategyModelValues.self, forKey: .settings)
        catalog = try values.decodeIfPresent([StrategyModelOption].self, forKey: .catalog)
        // The notice fields sit beside the saved settings — they never fail a save that stored.
        // Each dropped entry decodes independently, FailableDecodable style (as the proposal
        // seat receipt does): one malformed entry drops itself from the notice instead of
        // discarding every entry the save did report.  Absent, null, or a list that cannot
        // be read at all leaves the notice empty.
        if values.contains(.droppedEntries), (try? values.decodeNil(forKey: .droppedEntries)) != true,
           let rawEntries = try? values.decode([FailableDecodable<StrategyModelDroppedEntry>].self, forKey: .droppedEntries) {
            droppedEntries = rawEntries.compactMap(\.value)
        } else {
            droppedEntries = []
        }
        droppedEntriesTotal = try? values.decodeIfPresent(Int.self, forKey: .droppedEntriesTotal)
    }
}

/// The console's words for entries a save left out (src/lib/model-set-labels.ts), so the
/// website and the phone say the same thing about the same save.
enum StrategyModelSaveNotice {
    private static let fieldLabels = [
        "llmRotationModels": "Green Model(s)",
        "redTeamRotationModels": "Red Model(s)",
        "llmFallbackModels": "Green Team Fallback Models",
        "redTeamFallbackModels": "Red Team Fallback Models"
    ]

    /// Whether a message line is the drop notice, keyed on the heading the builder writes —
    /// the tint reads the CURRENT message, so a failed save's error can never inherit the
    /// previous save's warning tint from the stored receipt.
    static func isDropNotice(_ message: String?) -> Bool {
        message?.hasPrefix("Left Out When Saving") == true
    }

    /// A hand-typed entry is named without its `custom:` marker — the old draw marker is never shown.
    static func entryName(_ entry: String) -> String {
        var text = entry.trimmingCharacters(in: .whitespacesAndNewlines)
        if text == StrategyModelValues.rotationID { return "an old setting (not a model)" }
        while text.hasPrefix("custom:") {
            text = String(text.dropFirst("custom:".count)).trimmingCharacters(in: .whitespaces)
        }
        return text.isEmpty ? entry : text
    }

    /// One sentence per left-out entry, then the count sentence when the server listed only
    /// some.  Every save recomputes it, so a later clean save clears an earlier notice.
    static func message(for saved: StrategyModelReceipt) -> String {
        var lines: [String] = []
        for item in saved.droppedEntries {
            let label = fieldLabels[item.field] ?? item.field
            let name = entryName(item.entry)
            switch item.reason {
            case "duplicate":
                lines.append("\(label): \(name) is the same model as another entry, so the save kept only the other one.")
            case "legacy_entry":
                lines.append("\(label): \(name) was removed because it is no longer allowed in a model list.")
            default:
                lines.append("\(label): \(name) was left out.")
            }
        }
        if let total = saved.droppedEntriesTotal, total > saved.droppedEntries.count {
            let more = total - saved.droppedEntries.count
            lines.append("\(more) more \(more == 1 ? "entry was" : "entries were") also left out.")
        }
        guard !lines.isEmpty else { return "Model settings saved." }
        return (["Left Out When Saving"] + lines).joined(separator: "\n")
    }
}

struct StrategyModelValues: Codable, Equatable {
    var llmModel: String?
    var redTeamLlmModel: String?
    var llmReasoningEffort: String?
    var redTeamReasoningEffort: String?
    var llmFallbackModels: [String]?
    var redTeamFallbackModels: [String]?
    var llmRotationModels: [String]?
    var redTeamRotationModels: [String]?
    var llmRotationMode: String?
    var redTeamRotationMode: String?

    static let rotationID = "__rotate__"

    func changes(from original: Self) throws -> [String: Any] {
        let encoder = JSONEncoder()
        let after = try JSONSerialization.jsonObject(with: encoder.encode(self)) as? [String: Any] ?? [:]
        let before = try JSONSerialization.jsonObject(with: encoder.encode(original)) as? [String: Any] ?? [:]
        var changes: [String: Any] = [:]
        for key in Set(after.keys).union(before.keys) {
            let old = before[key] as? NSObject
            let new = after[key] as? NSObject
            if old != new { changes[key] = after[key] ?? NSNull() }
        }
        return changes
    }
}

struct StrategyModelSettingsView: View {
    @Environment(MobileStore.self) private var store
    let accountID: String?
    @State private var receipt: StrategyModelReceipt?
    @State private var values = StrategyModelValues()
    @State private var catalog: [StrategyModelOption] = []
    @State private var busy = false
    @State private var message: String?
    @State private var showingReload = false

    private var accountStillSelected: Bool {
        guard let accountID else { return false }
        return store.snapshot?.policy.connectedAccountId == accountID
    }

    var body: some View {
        Form {
            if accountID == nil {
                Text("Select a connected account to edit its strategy models.")
            } else if let receipt, receipt.accountId == accountID {
                StrategyTeamModelSection(
                    title: "Green Team", inheritsGreen: false, options: catalog,
                    model: $values.llmModel, effort: $values.llmReasoningEffort,
                    fallbacks: $values.llmFallbackModels, pool: $values.llmRotationModels,
                    mode: $values.llmRotationMode
                )
                .disabled(busy || !accountStillSelected)
                StrategyTeamModelSection(
                    title: "Red Team", inheritsGreen: true, options: catalog,
                    model: $values.redTeamLlmModel, effort: $values.redTeamReasoningEffort,
                    fallbacks: $values.redTeamFallbackModels, pool: $values.redTeamRotationModels,
                    mode: $values.redTeamRotationMode
                )
                .disabled(busy || !accountStillSelected)
                Section {
                    Button(busy ? "Saving…" : "Save Model Settings") { Task { await save() } }
                        .disabled(busy || !accountStillSelected || values == receipt.settings)
                    Button("Reload Saved Settings") {
                        if values != receipt.settings { showingReload = true }
                        else { Task { await load() } }
                    }
                    .disabled(busy || !accountStillSelected)
                    if !accountStillSelected {
                        Text("The selected account changed.  Go back and reopen this page.")
                            .foregroundStyle(.secondary)
                    }
                }
            } else if busy {
                ProgressView("Loading model settings…")
            } else {
                Button("Load Model Settings") { Task { await load() } }
                    .disabled(!accountStillSelected)
            }
            if let message {
                Section {
                    Text(message)
                        .foregroundStyle(StrategyModelSaveNotice.isDropNotice(message) ? AppPalette.warning : Color.secondary)
                }
            }
        }
        .navigationTitle("Strategy Models")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: accountID) { await load() }
        .confirmationDialog("Discard unsaved model changes?", isPresented: $showingReload) {
            Button("Discard and Reload", role: .destructive) { Task { await load() } }
        }
    }

    @MainActor private func load() async {
        guard let accountID, accountStillSelected, !busy else { return }
        busy = true
        defer { busy = false }
        message = nil
        do {
            let loaded = try await store.fetchStrategyModels(accountID: accountID)
            guard loaded.accountId == accountID, accountStillSelected else {
                message = "Couldn’t verify the selected account.  No settings were loaded."
                return
            }
            receipt = loaded
            values = loaded.settings
            catalog = loaded.catalog ?? []
        } catch {
            if !MobileAPIError.isUserCancellation(error) {
                message = error.localizedDescription
            }
        }
    }

    @MainActor private func save() async {
        guard let accountID, let receipt, receipt.accountId == accountID, accountStillSelected, !busy else { return }
        busy = true
        defer { busy = false }
        message = nil
        do {
            var edited = values
            edited.llmModel = edited.llmModel?.trimmingCharacters(in: .whitespacesAndNewlines)
            edited.redTeamLlmModel = edited.redTeamLlmModel?.trimmingCharacters(in: .whitespacesAndNewlines)
            if edited.llmModel == "" || edited.redTeamLlmModel == "" {
                message = "Enter a model ID or choose an option from the list."
                return
            }
            let patch = try edited.changes(from: receipt.settings)
            guard !patch.isEmpty else { return }
            let saved = try await store.saveStrategyModels(accountID: accountID, revision: receipt.revision, patch: patch)
            guard saved.accountId == accountID, accountStillSelected else {
                message = "The selected account changed.  Reload to verify its saved settings."
                return
            }
            self.receipt = saved
            values = saved.settings
            message = StrategyModelSaveNotice.message(for: saved)
        } catch {
            if !MobileAPIError.isUserCancellation(error) {
                message = error.localizedDescription
            }
        }
    }
}

private struct StrategyTeamModelSection: View {
    let title: String
    let inheritsGreen: Bool
    let options: [StrategyModelOption]
    @Binding var model: String?
    @Binding var effort: String?
    @Binding var fallbacks: [String]?
    @Binding var pool: [String]?
    @Binding var mode: String?

    private static let efforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
    private static let customTag = "__custom_model_input__"

    private var usesCustomModel: Bool {
        guard let model, model != StrategyModelValues.rotationID else { return false }
        return !options.contains(where: { $0.id == model })
    }

    private var selectedModel: Binding<String?> {
        Binding(
            get: { usesCustomModel ? Self.customTag : model },
            set: { model = $0 == Self.customTag ? "" : $0 }
        )
    }

    var body: some View {
        Section(title) {
            Picker("Model", selection: selectedModel) {
                Text(inheritsGreen ? "Same as Green Team" : "Not Set").tag(nil as String?)
                    .disabled(!inheritsGreen)
                Text("Rotate Models").tag(StrategyModelValues.rotationID as String?)
                ForEach(options) { option in
                    Text(option.optionText).tag(option.id as String?).disabled(!option.selectable)
                }
                Text("Custom Model ID").tag(Self.customTag as String?)
            }
            if usesCustomModel {
                TextField("Provider Model ID", text: Binding(
                    get: { model ?? "" },
                    set: { model = $0 }
                ))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            }
            Picker("Reasoning Effort", selection: $effort) {
                Text(inheritsGreen ? "Same as Green Team" : "Default").tag(nil as String?)
                ForEach(Self.efforts, id: \.self) { level in
                    Text(level == "xhigh" ? "Extra High" : level.capitalized).tag(level as String?)
                }
            }
            NavigationLink {
                StrategyModelListEditor(title: "Fallback Models", options: options, selection: $fallbacks)
            } label: {
                LabeledContent("Fallback Models", value: fallbacks.map { String($0.count) } ?? "Default")
            }
            if model == StrategyModelValues.rotationID {
                NavigationLink {
                    StrategyModelListEditor(title: "Rotation Pool", options: options, selection: $pool)
                } label: {
                    LabeledContent("Rotation Pool", value: pool.map { $0.isEmpty ? "Eligible Models" : String($0.count) } ?? "Eligible Models")
                }
                Picker("Rotation Mode", selection: $mode) {
                    Text("Default").tag(nil as String?)
                    Text("Random").tag("random" as String?)
                    Text("Favor Less-Used Models").tag("thin-history" as String?)
                }
            }
        }
    }
}

private struct StrategyModelListEditor: View {
    let title: String
    let options: [StrategyModelOption]
    @Binding var selection: [String]?

    var body: some View {
        List {
            Section("Selected") {
                ForEach(selection ?? [], id: \.self) { id in
                    Text(options.first(where: { $0.id == id })?.label ?? id)
                }
                .onMove { from, to in
                    var updated = selection ?? []
                    updated.move(fromOffsets: from, toOffset: to)
                    selection = updated
                }
                if selection == nil {
                    Text("Using the default list.").foregroundStyle(.secondary)
                }
                Button("Use Default") { selection = nil }.disabled(selection == nil)
            }
            Section("Available Models") {
                ForEach(options) { option in
                    let selected = (selection ?? []).contains(option.id)
                    Toggle(option.optionText, isOn: Binding(
                        get: { (selection ?? []).contains(option.id) },
                        set: { enabled in
                            var updated = selection ?? []
                            if enabled && !updated.contains(option.id) { updated.append(option.id) }
                            if !enabled { updated.removeAll { $0 == option.id } }
                            selection = updated
                        }
                    ))
                    .disabled(!option.selectable && !selected)
                }
            }
        }
        .navigationTitle(title)
        .toolbar { EditButton() }
    }
}
