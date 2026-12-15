import SwiftUI

/// Sign out everywhere, over POST /api/auth/sessions/revoke-all.
///
/// Verified semantics (route + `revokeAllSessionsForEmail` in
/// src/lib/auth/session-sign-out.ts): the route revokes EVERY server session
/// for the signed-in user — there is no exclusion for the calling session —
/// and the response clears all session cookies.  This phone's session dies
/// with the rest, so on success this section signs out locally too.  The copy
/// below says exactly that; it does not promise the phone stays signed in.
struct SessionsRevokeView: View {
    @Environment(MobileStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    @State private var isBusy = false
    @State private var errorMessage: String?
    @State private var confirmRevoke = false

    var body: some View {
        Section {
            Text("Revoking all sessions signs you out on every device and browser, including this iPhone.  You will need to sign in again here.")
                .font(.appSubheadline)
                .foregroundStyle(.secondary)
            Button("Revoke All Sessions", role: .destructive) {
                confirmRevoke = true
            }
            .disabled(isBusy)
            if isBusy {
                ProgressView()
            }
            if let errorMessage {
                Text(errorMessage)
                    .font(.appCaption)
                    .foregroundStyle(AppPalette.negative)
            }
        } header: {
            Text("Sessions")
        } footer: {
            Text("Use this if a device is lost or a session may have been shared.  Broker and provider keys stay with your account.")
        }
        .confirmationDialog("Revoke All Sessions", isPresented: $confirmRevoke, titleVisibility: .visible) {
            Button("Revoke All Sessions", role: .destructive) {
                Task { await revoke() }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Every session will be revoked, including this iPhone's.  You will be signed out here.")
        }
    }

    private func revoke() async {
        isBusy = true
        defer { isBusy = false }
        do {
            _ = try await store.client.revokeAllSessions()
        } catch {
            errorMessage = error.localizedDescription
            return
        }
        // The calling session was revoked server-side too — mirror that locally
        // instead of leaving the app holding a dead session.
        await store.signOut()
        dismiss()
    }
}
