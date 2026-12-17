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
    /// The Settings → Delivery daily-digest switch (zc/4741-ios-parity-2) — deliberately NOT an
    /// event in `events` above: `watchlist_digest` exists in the event vocabulary for label
    /// consistency, but its on/off is the separate notification_prefs flag
    /// (`notification_prefs.watchlist_digest_enabled`, src/lib/types.ts comment), which the
    /// server adds to this receipt additively.  nil on an older server → the toggle renders off
    /// and says so, never invented.
    var watchlistDigestEnabled: Bool?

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
    @State private var webhookText = ""
    @State private var webhookLoaded = false
    @State private var webhookBusy = false
    @State private var webhookSaved = false
    @State private var webhookError: String?
    @State private var digestBusy = false
    @State private var digestError: String?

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
            digestSection
            webhookSection
        }
        .navigationTitle("Event Notifications")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            if settings == nil { await load() }
            if !webhookLoaded { await loadWebhook() }
        }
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

    // MARK: - Daily Watchlist Digest

    /// The web Settings → Delivery card's digest toggle (app/console/settings/delivery.tsx),
    /// mirrored on the phone.  The flag lives in `notification_prefs`
    /// (`watchlist_digest_enabled`) — deliberately OUTSIDE the policy and the event
    /// vocabulary — and is written through the SAME `policy.patch` command the webhook edit
    /// uses: the server's policy.patch bridge pops `watchlistDigestEnabled` out of the
    /// notificationSettings subset and forwards it to the same `setNotifyPrefs` writer the
    /// web's POST /api/notifications uses (src/lib/mobile-api.ts).  No second write path.
    private var digestSection: some View {
        Section {
            Toggle("Daily Watchlist Digest", isOn: Binding(
                get: { settings?.watchlistDigestEnabled ?? false },
                set: { on in Task { await setDigestEnabled(on) } }
            ))
            .disabled(digestBusy || settings == nil)
            if digestBusy { ProgressView() }
            if let digestError { Text(digestError).foregroundStyle(.red) }
        } header: {
            Text("Delivery")
        } footer: {
            Text(digestFooterText)
        }
    }

    private var digestFooterText: String {
        if settings?.watchlistDigestEnabled == true {
            return "Sends once a day, after US market close (3:15pm Central).\u{00A0} Covers every symbol on your watchlist using only data the app already collected."
        }
        return "Off — no digest is sent.\u{00A0} When on, it delivers through the channels set on the website's Settings → Delivery page."
    }

    @MainActor
    private func setDigestEnabled(_ on: Bool) async {
        guard !digestBusy, settings != nil, settings?.watchlistDigestEnabled != on else { return }
        digestBusy = true
        digestError = nil
        defer { digestBusy = false }
        let ok = await store.submit(
            PolicyTightening.commandType,
            payload: ["patch": ["notificationSettings": ["watchlistDigestEnabled": on]]],
            operationID: PolicyTightening.operationID("watchlistDigestEnabled")
        )
        if ok {
            settings?.watchlistDigestEnabled = on
        } else {
            digestError = store.error ?? "The digest setting was not accepted."
        }
    }

    // MARK: - Webhook URL

    /// The delivery webhook lives in the policy's `notificationSettings`, not in
    /// the event-selection payload above: it is read from the full policy and
    /// written through the same `policy.patch` command the guardrail editors
    /// use (the server accepts `webhookUrl` inside a `notificationSettings`
    /// subset; an empty string clears it).
    @ViewBuilder
    private var webhookSection: some View {
        Section {
            TextField("https://example.com/hook", text: $webhookText)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .disabled(webhookBusy)
                .onChange(of: webhookText) { _, _ in webhookSaved = false }
            Button("Set Webhook URL") { Task { await saveWebhook(webhookText) } }
                .disabled(webhookBusy || webhookText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Button("Clear Webhook URL", role: .destructive) { Task { await saveWebhook("") } }
                .disabled(webhookBusy)
            if webhookBusy { ProgressView() }
            if webhookSaved { Label("Saved", systemImage: "checkmark.circle").foregroundStyle(.secondary) }
            if let webhookError { Text(webhookError).foregroundStyle(.red) }
        } header: {
            Text("Webhook URL")
        } footer: {
            Text("Alerts are also posted to this URL when one is set.  Leave it unset to deliver through the app channels only.")
        }
    }

    @MainActor
    private func loadWebhook() async {
        do {
            let policy = try await client.notificationWebhookPolicy()
            webhookText = policy.notificationSettings?.webhookUrl ?? ""
            webhookLoaded = true
        } catch {
            // The event toggles are the primary surface here; a failed webhook
            // read leaves the field empty rather than blocking the page.
            webhookError = error.localizedDescription
        }
    }

    @MainActor
    private func saveWebhook(_ rawValue: String) async {
        guard !webhookBusy else { return }
        let value = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
        webhookBusy = true
        webhookError = nil
        defer { webhookBusy = false }
        let ok = await store.submit(
            PolicyTightening.commandType,
            payload: ["patch": ["notificationSettings": ["webhookUrl": value]]],
            operationID: PolicyTightening.operationID("webhookUrl")
        )
        if ok {
            webhookText = value
            webhookSaved = true
        } else {
            webhookError = store.error ?? "The webhook change was not accepted."
        }
    }
}
