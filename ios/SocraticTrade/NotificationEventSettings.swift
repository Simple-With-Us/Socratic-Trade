import SwiftUI

struct NotificationEventSettings: Decodable {
    struct Event: Decodable, Identifiable {
        let id: String
        let label: String
        let enabled: Bool
    }

    struct Change: Equatable {
        let id: String
        let enabled: Bool
    }

    let revision: String
    let events: [Event]

    func changes(for selection: Set<String>) -> [Change] {
        events.compactMap { event in
            let enabled = selection.contains(event.id)
            return enabled == event.enabled ? nil : Change(id: event.id, enabled: enabled)
        }
    }
}

struct NotificationEventSettingsPage: View {
    let client: MobileAPIClient
    @Environment(MobileStore.self) private var store
    @State private var settings: NotificationEventSettings?
    @State private var selection = Set<String>()
    @State private var busy = false
    @State private var errorMessage: String?
    @State private var confirmReload = false
    @State private var saved = false

    private var changes: [NotificationEventSettings.Change] {
        settings?.changes(for: selection) ?? []
    }

    var body: some View {
        Form {
            if let settings {
                Section {
                    ForEach(settings.events) { event in
                        Toggle(event.label, isOn: Binding(
                            get: { selection.contains(event.id) },
                            set: { isOn in
                                saved = false
                                if isOn { selection.insert(event.id) }
                                else { selection.remove(event.id) }
                            }
                        ))
                    }
                } footer: {
                    Text("Choose which events can send alerts across all your accounts.  This doesn’t change where alerts are sent.")
                }
                .disabled(busy)
                Section {
                    Button("Save Changes") { Task { await save() } }
                        .disabled(busy || changes.isEmpty)
                    Button("Reload") {
                        if changes.isEmpty { Task { await load() } }
                        else { confirmReload = true }
                    }
                    .disabled(busy)
                    if saved { Label("Saved", systemImage: "checkmark.circle").foregroundStyle(.secondary) }
                }
            } else if !busy {
                Button("Try Again") { Task { await load() } }
            }
            if busy { ProgressView() }
            if let errorMessage { Text(errorMessage).foregroundStyle(.red) }
        }
        .navigationTitle("Event Notifications")
        .navigationBarTitleDisplayMode(.inline)
        .task { if settings == nil { await load() } }
        .confirmationDialog("Discard unsaved changes?", isPresented: $confirmReload, titleVisibility: .visible) {
            Button("Discard and Reload", role: .destructive) { Task { await load() } }
            Button("Cancel", role: .cancel) {}
        }
    }

    @MainActor
    private func load() async {
        guard !busy else { return }
        let epoch = store.sessionEpoch
        busy = true
        errorMessage = nil
        saved = false
        defer { busy = false }
        do {
            let next = try await client.notificationEventSettings()
            guard epoch == store.sessionEpoch && !Task.isCancelled else { return }
            apply(next)
        } catch is CancellationError {
            return
        } catch {
            guard epoch == store.sessionEpoch && !Task.isCancelled else { return }
            errorMessage = error.localizedDescription
        }
    }

    @MainActor
    private func save() async {
        guard !busy, let settings, !changes.isEmpty else { return }
        let epoch = store.sessionEpoch
        busy = true
        errorMessage = nil
        defer { busy = false }
        do {
            let next = try await client.saveNotificationEventSettings(expectedRevision: settings.revision, changes: changes)
            guard epoch == store.sessionEpoch && !Task.isCancelled else { return }
            apply(next)
            saved = true
        } catch is CancellationError {
            return
        } catch {
            guard epoch == store.sessionEpoch && !Task.isCancelled else { return }
            errorMessage = error.localizedDescription
        }
    }

    private func apply(_ value: NotificationEventSettings) {
        settings = value
        selection = Set(value.events.filter(\.enabled).map(\.id))
    }
}
