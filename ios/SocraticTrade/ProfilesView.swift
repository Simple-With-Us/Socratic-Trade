import SwiftUI

/// Strategy profiles (web "Presets") over `/api/profiles`: list, create,
/// rename, apply to a connected account, activate, and delete.  Applying a
/// profile is the web UI's "Apply to this account" — it writes the chosen
/// account's live strategy state and preserves that account's run-state.
struct ProfilesView: View {
    @Environment(MobileStore.self) private var store

    @State private var profiles: [StrategyProfileItem] = []
    @State private var isLoading = false
    @State private var busyId: String?
    @State private var errorMessage: String?
    @State private var notice: String?
    @State private var newName = ""
    @State private var applyTarget: StrategyProfileItem?
    @State private var renameTarget: StrategyProfileItem?
    @State private var renameText = ""
    @State private var deleteTarget: StrategyProfileItem?

    private var accounts: [ConnectedAccount] {
        store.snapshot?.connectedAccounts ?? []
    }

    var body: some View {
        Form {
            Section {
                if isLoading && profiles.isEmpty {
                    HStack {
                        ProgressView()
                        Text("Loading profiles…")
                            .foregroundStyle(.secondary)
                    }
                } else if profiles.isEmpty {
                    Text("No saved profiles yet.  Create one below, or save one from the website.")
                        .font(.appSubheadline)
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(profiles) { profile in
                        profileRow(profile)
                    }
                }
                if let errorMessage {
                    Text(errorMessage)
                        .font(.appCaption)
                        .foregroundStyle(AppPalette.negative)
                }
                if let notice {
                    Text(notice)
                        .font(.appCaption)
                        .foregroundStyle(.secondary)
                }
            } header: {
                Text("Saved Profiles")
            } footer: {
                Text("The active profile is the library default.  Applying a profile to an account writes that account's live strategy settings and never changes its run-state.")
            }

            Section("New Profile") {
                TextField("Profile name", text: $newName)
                    .autocorrectionDisabled()
                Button("Create Profile") {
                    Task { await create() }
                }
                .disabled(newName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busyId != nil)
            }
        }
        .navigationTitle("Profiles")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .confirmationDialog(
            "Apply to Account",
            isPresented: Binding(get: { applyTarget != nil }, set: { if !$0 { applyTarget = nil } }),
            titleVisibility: .visible,
            presenting: applyTarget
        ) { profile in
            ForEach(accounts) { account in
                Button(account.label) {
                    applyTarget = nil
                    Task { await apply(profile, to: account) }
                }
            }
            Button("Cancel", role: .cancel) { applyTarget = nil }
        } message: { profile in
            Text("Apply “\(profile.name)” to which connected account?")
        }
        .alert(
            "Rename Profile",
            isPresented: Binding(get: { renameTarget != nil }, set: { if !$0 { renameTarget = nil } }),
            presenting: renameTarget
        ) { profile in
            TextField("Profile name", text: $renameText)
                .autocorrectionDisabled()
            Button("Save") {
                let name = renameText
                renameTarget = nil
                Task { await rename(profile, to: name) }
            }
            Button("Cancel", role: .cancel) { renameTarget = nil }
        }
        .confirmationDialog(
            "Delete Profile",
            isPresented: Binding(get: { deleteTarget != nil }, set: { if !$0 { deleteTarget = nil } }),
            titleVisibility: .visible,
            presenting: deleteTarget
        ) { profile in
            Button("Delete Profile", role: .destructive) {
                deleteTarget = nil
                Task { await delete(profile) }
            }
            Button("Cancel", role: .cancel) { deleteTarget = nil }
        } message: { profile in
            Text("Delete “\(profile.name)”?  Accounts already using it keep their current settings.")
        }
    }

    private func profileRow(_ profile: StrategyProfileItem) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text(profile.name)
                    .font(.appBody.weight(.medium))
                if profile.active {
                    StatusPill("Active", color: AppPalette.positive, systemImage: "checkmark")
                }
                Spacer()
                if busyId == profile.id {
                    ProgressView()
                }
            }
            HStack(spacing: 12) {
                if !profile.active {
                    Button("Activate") { Task { await activate(profile) } }
                }
                Button("Apply to Account") { applyTarget = profile }
                    .disabled(accounts.isEmpty)
                Button("Rename") {
                    renameText = profile.name
                    renameTarget = profile
                }
                Button("Delete", role: .destructive) { deleteTarget = profile }
            }
            .font(.appCaption.weight(.semibold))
            .disabled(busyId != nil)
        }
        .padding(.vertical, 2)
    }

    private func load() async {
        isLoading = true
        defer { isLoading = false }
        do {
            profiles = try await store.client.strategyProfiles()
            errorMessage = nil
        } catch {
            guard !MobileAPIError.isUserCancellation(error) else { return }
            errorMessage = error.localizedDescription
        }
    }

    private func create() async {
        busyId = "create"
        defer { busyId = nil }
        do {
            let created = try await store.client.createStrategyProfile(name: newName)
            profiles.append(created)
            newName = ""
            notice = "Created “\(created.name)”."
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func rename(_ profile: StrategyProfileItem, to name: String) async {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != profile.name else { return }
        busyId = profile.id
        defer { busyId = nil }
        do {
            let updated = try await store.client.updateStrategyProfile(id: profile.id, name: trimmed, prompt: nil)
            replace(updated)
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func activate(_ profile: StrategyProfileItem) async {
        busyId = profile.id
        defer { busyId = nil }
        do {
            let updated = try await store.client.activateStrategyProfile(id: profile.id)
            notice = "“\(updated.name)” is now the active profile."
            await load()
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func apply(_ profile: StrategyProfileItem, to account: ConnectedAccount) async {
        busyId = profile.id
        defer { busyId = nil }
        do {
            _ = try await store.client.copyStrategyProfile(id: profile.id, toAccount: account.id)
            notice = "Applied “\(profile.name)” to \(account.label)."
            errorMessage = nil
            await store.load()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func delete(_ profile: StrategyProfileItem) async {
        busyId = profile.id
        defer { busyId = nil }
        do {
            try await store.client.deleteStrategyProfile(id: profile.id)
            profiles.removeAll { $0.id == profile.id }
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func replace(_ updated: StrategyProfileItem) {
        profiles = profiles.map { $0.id == updated.id ? updated : $0 }
    }
}
