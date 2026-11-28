import SwiftUI
import VisionKit
import AuthenticationServices

@main
struct MoteApp: App {
    var body: some Scene {
        WindowGroup { HomeView() }
    }
}

@MainActor
final class MoteModel: ObservableObject {
    @Published private(set) var demo = false
    @Published private(set) var devices: [CloudDevice] = []
    @Published private(set) var busy = false
    @Published var message: String?
    @Published var pairing: PairingPreview?
    private var claim: PairingPayload?

    // No production URL or operator secret exists in this build. Demo is
    // deliberately absent from Release, and never makes a network request.
    #if DEBUG
    func startDemo() {
        demo = true
        devices = [
            .init(id: "44444444-4444-4444-8444-444444444444", name: "MacBook Pro", platform: "macos", status: "active"),
            .init(id: "55555555-5555-4555-8555-555555555555", name: "Windows PC", platform: "windows", status: "active")
        ]
    }
    #endif
    func signOut() {
        demo = false; devices = []; pairing = nil; claim = nil; message = nil
    }
    func preview(_ raw: String) {
        guard demo else { message = CloudError.unavailable.localizedDescription; return }
        do {
            claim = try PairingPayload.parse(raw)
            pairing = PairingPreview(deviceName: "Sample computer", platform: "windows",
                verificationCode: "123456", expiresAtMs: Int64(Date().timeIntervalSince1970 * 1000) + 300_000)
        } catch { claim = nil; pairing = nil; message = CloudError.invalidPairing.localizedDescription }
    }
    func cancelPairing() { pairing = nil; claim = nil }
    func approvePairing(confirmedCode: String) {
        guard demo, let preview = pairing, claim != nil,
              preview.expiresAtMs > Int64(Date().timeIntervalSince1970 * 1000),
              confirmedCode == preview.verificationCode else {
            message = "Check the confirmation code and pairing expiry."; return
        }
        devices.append(.init(id: UUID().uuidString.lowercased(), name: preview.deviceName,
                             platform: preview.platform, status: "active"))
        cancelPairing()
        message = "Demo: computer added. No real computer was paired."
    }
    func lock(_ device: CloudDevice) async {
        guard demo, !busy, devices.contains(device) else { return }
        busy = true
        defer { busy = false }
        if device.platform == "windows" {
            message = "Demo: computer is offline. Nothing was queued."
        } else {
            message = "Demo: simulated lock acknowledged. No computer was locked."
        }
    }
}

struct HomeView: View {
    // Production composition deliberately remains unconfigured until the
    // real App ID and an approved trusted service origin are available.
    private let cloudLogin: CloudAppleLogin?
    init(cloudLogin: CloudAppleLogin? = nil) { self.cloudLogin = cloudLogin }
    @StateObject private var model = MoteModel()
    @State private var showPairing = false
    @State private var showSettings = false
    @State private var selected: CloudDevice?
    var body: some View {
        NavigationStack {
            Group {
                if model.demo {
                    List {
                        Section {
                            Label("Demo mode · no real connections", systemImage: "info.circle")
                                .foregroundStyle(.secondary)
                        }
                        Section("Computers") {
                            ForEach(model.devices) { device in
                                HStack(spacing: 12) {
                                    Image(systemName: device.platform == "macos" ? "laptopcomputer" : "desktopcomputer")
                                        .font(.title2).foregroundStyle(.secondary)
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(device.name).font(.body.weight(.medium))
                                        Text("Demo · " + (device.platform == "macos" ? "Online" : "Offline"))
                                            .font(.caption).foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    Button { selected = device } label: { Image(systemName: "lock") }
                                        .buttonStyle(.bordered)
                                        .accessibilityLabel("Lock " + device.name)
                                        .disabled(model.busy || device.platform != "macos")
                                }.padding(.vertical, 4)
                            }
                            Button { showPairing = true } label: { Label("Add computer", systemImage: "plus") }
                        }
                    }
                } else if let cloudLogin {
                    CloudAppleSignInView(login: cloudLogin)
                } else {
                    VStack(spacing: 16) {
                        Image(systemName: "lock.laptopcomputer").font(.system(size: 42, weight: .light))
                        Text("Lock your computer.").font(.title2.weight(.semibold))
                        Text("Connect your Mac or Windows PC from your iPhone.")
                            .font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.center)
                        Button(action: {}) {
                            Label("Continue with Apple", systemImage: "apple.logo")
                                .frame(maxWidth: .infinity)
                        }.buttonStyle(.borderedProminent).disabled(true)
                        Text("Cloud sign-in is not configured in this development build.")
                            .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
                        #if DEBUG
                        Button("Explore demo") { model.startDemo() }.buttonStyle(.bordered)
                        #endif
                    }.padding(32).frame(maxWidth: 420)
                }
            }
            .navigationTitle("Mote")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showSettings = true } label: { Image(systemName: "gearshape") }
                        .accessibilityLabel("Settings")
                }
            }
            .sheet(isPresented: $showSettings) {
                NavigationStack {
                    Form {
                        Section("Account") {
                            Text(model.demo ? "Demo session" : "Not signed in")
                            if model.demo { Button("End demo") { model.signOut(); showSettings = false } }
                            Text("Account deletion is not available in this build.")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                        Section("Advanced") {
                            Label("Self-hosted Relay", systemImage: "server.rack")
                                .foregroundStyle(.secondary)
                            Text("Separate connection profile — planned, not connected.")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                    }.navigationTitle("Settings")
                        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showSettings = false } } }
                }
            }
            .sheet(isPresented: $showPairing, onDismiss: model.cancelPairing) {
                PairingView(model: model)
            }
            .alert("Lock computer?", isPresented: Binding(
                get: { selected != nil }, set: { if !$0 { selected = nil } }
            ), presenting: selected) { device in
                Button("Lock") { Task { await model.lock(device) }; selected = nil }
                Button("Cancel", role: .cancel) { selected = nil }
            } message: { device in Text("Send a demo lock request to " + device.name + "?") }
            .alert("Mote", isPresented: Binding(
                get: { model.message != nil }, set: { if !$0 { model.message = nil } }
            )) { Button("OK") { model.message = nil } } message: { Text(model.message ?? "") }
        }.tint(Color(red: 0.31, green: 0.486, blue: 1))
    }
}

/// AuthenticationServices adapter for an explicitly injected Cloud login.
/// No origin, gate, Apple token or fake authenticated identity is hardcoded.
/// Default HomeView() never constructs this flow.
@MainActor
struct CloudAppleSignInView: View {
    let login: CloudAppleLogin
    @State private var intent: AppleLoginIntent?
    @State private var busy = false
    @State private var restored = false
    @State private var signedIn = false
    @State private var message: String?

    var body: some View {
        VStack(spacing: 16) {
            if signedIn || restored {
                Label(signedIn ? "Signed in" : "Local session restored", systemImage: "person.crop.circle")
                    .font(.title2.weight(.semibold))
                Text("Device management requires the next Cloud integration step.")
                    .font(.footnote).foregroundStyle(.secondary)
                Button("Sign out", role: .destructive) { Task { await signOut() } }
                    .disabled(busy)
            } else {
                Text("Connect your account").font(.title2.weight(.semibold))
                if let current = intent {
                    SignInWithAppleButton(.continue) { request in
                        request.requestedScopes = []
                        request.nonce = current.nonce
                        request.state = current.state
                    } onCompletion: { result in
                        Task { await complete(current, result) }
                    }
                    .frame(height: 48)
                    .disabled(busy)
                    Button("Request a new challenge") {
                        login.cancel(current.id)
                        intent = nil
                        Task { await prepare() }
                    }.disabled(busy)
                } else if !busy {
                    Button("Prepare sign-in") { Task { await prepare() } }
                        .buttonStyle(.borderedProminent)
                    Button("Retry session restore") { Task { await restore() } }
                    if login.accountId != nil {
                        Button("Clear local session", role: .destructive) { Task { await signOut() } }
                    }
                }
            }
            if busy { ProgressView().accessibilityLabel("Authenticating") }
            if let message {
                Text(message).font(.footnote).foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
        }
        .padding(32)
        .frame(maxWidth: 420)
        .task { await restore() }
    }

    private func restore() async {
        guard !busy, intent == nil, !signedIn, !restored else { return }
        busy = true
        defer { busy = false }
        do {
            restored = try await login.restore()
            message = nil
        } catch { message = "Could not restore the saved session. Retry or sign out." }
    }

    private func prepare() async {
        guard !busy, intent == nil, !signedIn, !restored else { return }
        busy = true
        defer { busy = false }
        do { intent = try await login.prepare(); message = nil }
        catch { message = "Unable to prepare sign-in. Try again." }
    }

    private func complete(_ current: AppleLoginIntent, _ result: Result<ASAuthorization, Error>) async {
        guard !busy, intent?.id == current.id else { return }
        intent = nil
        busy = true
        defer { busy = false }
        switch result {
        case .success(let authorization):
            guard let credential = authorization.credential as? ASAuthorizationAppleIDCredential else {
                login.cancel(current.id)
                message = "Apple did not return an identity credential."
                return
            }
            do {
                try await login.complete(attemptId: current.id, returnedState: credential.state,
                                         identityToken: credential.identityToken)
                signedIn = true
                message = nil
            } catch {
                message = "Sign-in was not completed. Request a fresh challenge."
            }
        case .failure:
            login.cancel(current.id)
            message = "Sign-in was cancelled or could not complete."
        }
    }

    private func signOut() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let outcome = try await login.signOut()
            signedIn = false
            restored = false
            message = outcome == .localOnly
                ? "Local session removed. Server revocation could not be confirmed."
                : "Signed out."
        } catch {
            signedIn = false
            restored = false
            message = "Credential removal could not be confirmed. Retry before continuing."
        }
    }
}

struct PairingView: View {
    @ObservedObject var model: MoteModel
    @Environment(\.dismiss) private var dismiss
    @State private var raw = ""
    @State private var code = ""
    @State private var scan = false
    var body: some View {
        NavigationStack {
            Form {
                if let preview = model.pairing {
                    Section("Confirm computer") {
                        LabeledContent("Name", value: preview.deviceName)
                        LabeledContent("Platform", value: preview.platform)
                        LabeledContent("Demo code", value: preview.verificationCode)
                        TextField("Matching code", text: $code).keyboardType(.numberPad)
                        Button("Approve demo pairing") {
                            model.approvePairing(confirmedCode: code)
                            if model.pairing == nil { dismiss() }
                        }
                    }
                } else {
                    Section("Pair computer") {
                        Button { scan = true } label: { Label("Scan QR code", systemImage: "qrcode.viewfinder") }
                            .disabled(!DataScannerViewController.isSupported || !DataScannerViewController.isAvailable)
                        TextField("Paste pairing payload", text: $raw, axis: .vertical)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                        Button("Preview") { model.preview(raw) }.disabled(raw.isEmpty)
                        #if DEBUG
                        Button("Use sample pairing") {
                            raw = "{\"type\":\"mote-cloud-pairing\",\"version\":1,\"ticketId\":\"44444444-4444-4444-8444-444444444444\",\"claimSecret\":\"" + String(repeating: "a", count: 43) + "\"}"
                            model.preview(raw)
                        }
                        #endif
                    }
                    Text("Pairing is simulated. Do not scan a real device's credentials.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            .navigationTitle("Add computer")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            .sheet(isPresented: $scan) {
                QRScanner { value in scan = false; raw = value; model.preview(value) }
            }
        }
    }
}

struct QRScanner: UIViewControllerRepresentable {
    let onCode: (String) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(onCode: onCode) }
    func makeUIViewController(context: Context) -> DataScannerViewController {
        let controller = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])])
        controller.delegate = context.coordinator
        try? controller.startScanning()
        return controller
    }
    func updateUIViewController(_ controller: DataScannerViewController, context: Context) {}
    static func dismantleUIViewController(_ controller: DataScannerViewController, coordinator: Coordinator) {
        controller.stopScanning()
    }
    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let onCode: (String) -> Void
        private var delivered = false
        init(onCode: @escaping (String) -> Void) { self.onCode = onCode }
        func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
            guard !delivered else { return }
            for item in addedItems {
                if case .barcode(let barcode) = item, let value = barcode.payloadStringValue {
                    delivered = true
                    dataScanner.stopScanning()
                    onCode(value)
                    break
                }
            }
        }
    }
}
