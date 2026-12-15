import SwiftUI

/// Strategy overlays over `/api/overlays`: list, create, edit, and delete.
/// An overlay is an owner-authored instruction template that applies in the
/// market regimes it is tagged with.
struct OverlaysView: View {
    @Environment(MobileStore.self) private var store

    @State private var overlays: [StrategyOverlayItem] = []
    @State private var isLoading = false
    @State private var busyId: String?
    @State private var errorMessage: String?
    @State private var editorTarget: OverlayEditorTarget?
    @State private var deleteTarget: StrategyOverlayItem?

    var body: some View {
        Form {
            Section {
                if isLoading && overlays.isEmpty {
                    HStack {
                        ProgressView()
                        Text("Loading overlays…")
                            .foregroundStyle(.secondary)
                    }
                } else if overlays.isEmpty {
                    Text("No overlays yet.  Add one below.")
                        .font(.appSubheadline)
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(overlays) { overlay in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 8) {
                                Text(overlay.name)
                                    .font(.appBody.weight(.medium))
                                if !overlay.enabled {
                                    StatusPill("Off", color: .secondary, systemImage: "pause.circle")
                                }
                                Spacer()
                                if busyId == overlay.id {
                                    ProgressView()
                                }
                            }
                            Text(overlay.marketRegimes.joined(separator: ", "))
                                .font(.appCaption)
                                .foregroundStyle(.secondary)
                            Text(overlay.instructions)
                                .font(.appCaption)
                                .foregroundStyle(.secondary)
                                .lineLimit(3)
                            HStack(spacing: 12) {
                                Button("Edit") { editorTarget = .edit(overlay) }
                                Button("Delete", role: .destructive) { deleteTarget = overlay }
                            }
                            .font(.appCaption.weight(.semibold))
                            .disabled(busyId != nil)
                        }
                        .padding(.vertical, 2)
                    }
                }
                if let errorMessage {
                    Text(errorMessage)
                        .font(.appCaption)
                        .foregroundStyle(AppPalette.negative)
                }
            } header: {
                Text("Strategy Overlays")
            } footer: {
                Text("Overlays are advisory instruction templates matched by market regime.  They never override risk limits.")
            }

            Section {
                Button("New Overlay") { editorTarget = .create }
            }
        }
        .navigationTitle("Overlays")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .sheet(item: $editorTarget) { target in
            OverlayEditorView(target: target) { saved in
                if let index = overlays.firstIndex(where: { $0.id == saved.id }) {
                    overlays[index] = saved
                } else {
                    overlays.append(saved)
                }
            }
        }
        .confirmationDialog(
            "Delete Overlay",
            isPresented: Binding(get: { deleteTarget != nil }, set: { if !$0 { deleteTarget = nil } }),
            titleVisibility: .visible,
            presenting: deleteTarget
        ) { overlay in
            Button("Delete Overlay", role: .destructive) {
                deleteTarget = nil
                Task { await delete(overlay) }
            }
            Button("Cancel", role: .cancel) { deleteTarget = nil }
        } message: { overlay in
            Text("Delete “\(overlay.name)”?")
        }
    }

    private func load() async {
        isLoading = true
        defer { isLoading = false }
        do {
            overlays = try await store.client.strategyOverlays().overlays
            errorMessage = nil
        } catch {
            guard !MobileAPIError.isUserCancellation(error) else { return }
            errorMessage = error.localizedDescription
        }
    }

    private func delete(_ overlay: StrategyOverlayItem) async {
        busyId = overlay.id
        defer { busyId = nil }
        do {
            _ = try await store.client.deleteStrategyOverlay(id: overlay.id)
            overlays.removeAll { $0.id == overlay.id }
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

enum OverlayEditorTarget: Identifiable {
    case create
    case edit(StrategyOverlayItem)

    var id: String {
        switch self {
        case .create: return "create"
        case .edit(let overlay): return "edit-\(overlay.id)"
        }
    }
}

private struct OverlayEditorView: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let target: OverlayEditorTarget
    let onSaved: (StrategyOverlayItem) -> Void

    @State private var name = ""
    @State private var instructions = ""
    @State private var regimes: Set<String> = ["any"]
    @State private var priorityText = ""
    @State private var enabled = true
    @State private var isSaving = false
    @State private var errorMessage: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("Overlay") {
                    TextField("Name", text: $name)
                    TextField("Instructions", text: $instructions, axis: .vertical)
                        .lineLimit(4...10)
                    TextField("Priority (optional, lower runs first)", text: $priorityText)
                        .keyboardType(.numberPad)
                    Toggle("Enabled", isOn: $enabled)
                }
                Section {
                    ForEach(SettingsSurfacePayloads.overlayRegimeTags, id: \.self) { tag in
                        Toggle(tag, isOn: Binding(
                            get: { regimes.contains(tag) },
                            set: { isOn in
                                if isOn { regimes.insert(tag) } else { regimes.remove(tag) }
                            }
                        ))
                    }
                } header: {
                    Text("Market Regimes")
                } footer: {
                    Text("The overlay applies when the current regime matches one of these tags.  Leave “any” on to apply in every regime.")
                }
                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.appCaption)
                            .foregroundStyle(AppPalette.negative)
                    }
                }
            }
            .navigationTitle(isCreate ? "New Overlay" : "Edit Overlay")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { await save() } }
                        .disabled(isSaving || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            || instructions.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .onAppear(perform: seed)
        }
    }

    private var isCreate: Bool {
        if case .create = target { return true }
        return false
    }

    private func seed() {
        if case .edit(let overlay) = target {
            name = overlay.name
            instructions = overlay.instructions
            regimes = Set(overlay.marketRegimes)
            priorityText = String(overlay.priority)
            enabled = overlay.enabled
        }
    }

    private func save() async {
        isSaving = true
        defer { isSaving = false }
        let body = SettingsSurfacePayloads.overlayBody(
            name: name,
            instructions: instructions,
            marketRegimes: SettingsSurfacePayloads.overlayRegimeTags.filter { regimes.contains($0) },
            priority: Int(priorityText.trimmingCharacters(in: .whitespacesAndNewlines)),
            enabled: enabled
        )
        do {
            let saved: StrategyOverlayItem
            switch target {
            case .create:
                saved = try await store.client.createStrategyOverlay(body: body).overlay
            case .edit(let overlay):
                saved = try await store.client.updateStrategyOverlay(id: overlay.id, body: body).overlay
            }
            onSaved(saved)
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
