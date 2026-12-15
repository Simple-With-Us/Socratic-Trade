import SwiftUI

/// Data-source proxy settings over `/api/settings/proxy` (+ `/test`).
///
/// The GET route returns a masked view only: host, port, username, and a
/// `hasPassword` flag.  No credential value ever reaches this screen, and the
/// password field below starts empty — leaving it blank keeps the stored
/// password, because the write body omits the key.
struct ProxySettingsView: View {
    @Environment(MobileStore.self) private var store

    @State private var response: ProxySettingsResponse?
    @State private var isLoading = false
    @State private var isBusy = false
    @State private var errorMessage: String?
    @State private var notice: String?
    @State private var testResult: ProxyTestResult?

    @State private var enabled = true
    @State private var protocolName = "http"
    @State private var host = ""
    @State private var portText = ""
    @State private var username = ""
    @State private var password = ""
    @State private var failureMode = "fail_soft"
    @State private var confirmRemove = false

    var body: some View {
        Form {
            Section {
                if isLoading && response == nil {
                    HStack {
                        ProgressView()
                        Text("Loading proxy settings…")
                            .foregroundStyle(.secondary)
                    }
                } else if let response {
                    if let settings = response.settings {
                        LabeledContent("Saved Proxy", value: settings.displayHost)
                        LabeledContent("Protocol", value: settings.protocol)
                        LabeledContent("Username", value: settings.username ?? "none")
                        LabeledContent("Password", value: settings.hasPassword ? "saved" : "none")
                        LabeledContent("State", value: settings.enabled ? "on" : "off")
                    } else {
                        Text("No proxy saved.  Data-source traffic uses the operator default.")
                            .font(.appSubheadline)
                            .foregroundStyle(.secondary)
                    }
                    if let effective = response.effective {
                        LabeledContent("Effective Source", value: effective.source ?? "—")
                        if let proxyHost = effective.proxyHost {
                            LabeledContent("Effective Host", value: proxyHost)
                        }
                    }
                    if let excluded = response.excludedServices, !excluded.isEmpty {
                        LabeledContent("Bypassed Services", value: excluded.joined(separator: ", "))
                    }
                }
                if let errorMessage {
                    Text(errorMessage)
                        .font(.appCaption)
                        .foregroundStyle(AppPalette.negative)
                }
            } header: {
                Text("Current Proxy")
            }

            Section {
                Toggle("Enabled", isOn: $enabled)
                Picker("Protocol", selection: $protocolName) {
                    Text("HTTP").tag("http")
                    Text("HTTPS").tag("https")
                }
                TextField("Host or IP", text: $host)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                TextField("Port (optional)", text: $portText)
                    .keyboardType(.numberPad)
                TextField("Username (optional)", text: $username)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                SecureField("Password (blank keeps the saved one)", text: $password)
                Picker("On Failure", selection: $failureMode) {
                    Text("Fail soft — fall back to direct").tag("fail_soft")
                    Text("Fail closed — stop the request").tag("fail_closed")
                }
                Button("Save Proxy") { Task { await save() } }
                    .disabled(isBusy || host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                if response?.settings != nil {
                    Button("Remove Proxy", role: .destructive) { confirmRemove = true }
                        .disabled(isBusy)
                }
                if let notice {
                    Text(notice)
                        .font(.appCaption)
                        .foregroundStyle(.secondary)
                }
            } header: {
                Text("Proxy Settings")
            } footer: {
                Text("Enter a bare host or IP — no scheme, path, or credentials in the host field.  The password is sent once when you save and is never shown back.")
            }

            Section {
                Button("Test Connection") { Task { await test() } }
                    .disabled(isBusy)
                if let testResult {
                    LabeledContent("Result", value: testResult.ok ? "reachable" : "failed")
                    if let proxyHost = testResult.proxyHost {
                        LabeledContent("Proxy Host", value: proxyHost)
                    }
                    if let egressIp = testResult.egressIp {
                        LabeledContent("Egress IP", value: egressIp)
                    }
                    if let latencyMs = testResult.latencyMs {
                        LabeledContent("Latency", value: "\(latencyMs) ms")
                    }
                    if let error = testResult.error {
                        Text(error)
                            .font(.appCaption)
                            .foregroundStyle(AppPalette.negative)
                    }
                }
            } header: {
                Text("Connection Test")
            } footer: {
                Text("Runs a live check through the proxy your traffic currently uses and reports the egress IP it exits as.")
            }
        }
        .navigationTitle("Proxy")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .confirmationDialog("Remove Proxy", isPresented: $confirmRemove, titleVisibility: .visible) {
            Button("Remove Proxy", role: .destructive) { Task { await remove() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Remove your saved proxy?  Data-source traffic falls back to the operator default.")
        }
    }

    private func load() async {
        isLoading = true
        defer { isLoading = false }
        do {
            let next = try await store.client.proxySettings()
            apply(next)
            errorMessage = nil
        } catch {
            guard !MobileAPIError.isUserCancellation(error) else { return }
            errorMessage = error.localizedDescription
        }
    }

    private func apply(_ next: ProxySettingsResponse) {
        response = next
        if let settings = next.settings {
            enabled = settings.enabled
            protocolName = settings.protocol
            host = settings.host
            portText = settings.port.map(String.init) ?? ""
            username = settings.username ?? ""
            failureMode = settings.failureMode
        }
        password = ""
    }

    private func save() async {
        let port = Int(portText.trimmingCharacters(in: .whitespacesAndNewlines))
        if !portText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, port == nil {
            errorMessage = "Port must be a whole number between 1 and 65535."
            return
        }
        isBusy = true
        defer { isBusy = false }
        do {
            let body = SettingsSurfacePayloads.proxyBody(
                enabled: enabled,
                protocolName: protocolName,
                host: host,
                port: port,
                username: username,
                password: password.isEmpty ? nil : password,
                failureMode: failureMode
            )
            let next = try await store.client.saveProxySettings(body: body)
            apply(next)
            notice = "Proxy saved."
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func remove() async {
        isBusy = true
        defer { isBusy = false }
        do {
            let next = try await store.client.deleteProxySettings()
            apply(next)
            host = ""
            portText = ""
            username = ""
            notice = "Proxy removed."
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func test() async {
        isBusy = true
        defer { isBusy = false }
        do {
            testResult = try await store.client.testProxySettings()
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
