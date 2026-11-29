import Combine
import Foundation

public protocol CloudDeviceAPI: AnyObject {
    func devices(token: String) async throws -> [CloudDevice]
    func issuePairingStart(token: String) async throws -> PairingStart
    func preview(_ pairing: PairingPayload, token: String) async throws -> PairingPreview
    func approve(_ pairing: PairingPayload, code: String, token: String) async throws
    func lock(_ deviceId: UUID, token: String) async throws -> LockOutcome
    func revoke(_ deviceId: UUID, token: String) async throws
}

extension CloudAPI: CloudDeviceAPI {}

/// In-memory Cloud device session. Demo mode never constructs this type.
/// The one-time pairing start and any invitation stay out of the Keychain.
@MainActor
public final class CloudController: ObservableObject {
    @Published public private(set) var devices: [CloudDevice] = []
    @Published public private(set) var pairingStart: String?
    @Published public private(set) var pairingExpiresAtMs: Int64?
    @Published public private(set) var preview: PairingPreview?
    @Published public private(set) var busy = false
    @Published public private(set) var notice: String?
    @Published public private(set) var sessionEndCount = 0

    private let login: CloudAppleLogin
    private let api: CloudDeviceAPI
    private var claim: PairingPayload?
    private var lockAttempts = 0

    public init(login: CloudAppleLogin, api: CloudDeviceAPI) {
        self.login = login
        self.api = api
    }

    /// Test witness: each explicit lock tap increments once and is never repeated by this type.
    public var explicitLockAttempts: Int { lockAttempts }

    public func refreshDevices() async {
        await run {
            let token = try await login.accessToken()
            devices = try await api.devices(token: token)
            notice = nil
        }
    }

    public func issuePairingStart() async {
        await run {
            let token = try await login.accessToken()
            let issued = try await api.issuePairingStart(token: token)
            guard CloudAPI.pairingStartToken(issued.pairingStart), issued.expiresAtMs > 0 else {
                pairingStart = nil
                pairingExpiresAtMs = nil
                throw CloudError.invalidResponse
            }
            pairingStart = issued.pairingStart
            pairingExpiresAtMs = issued.expiresAtMs
            notice = nil
        }
    }

    public func clearPairingMaterial() {
        pairingStart = nil
        pairingExpiresAtMs = nil
        preview = nil
        claim = nil
    }

    public func previewPairing(_ raw: String) async {
        await run {
            let parsed = try PairingPayload.parse(raw)
            let token = try await login.accessToken()
            let result = try await api.preview(parsed, token: token)
            claim = parsed
            preview = result
            notice = nil
        }
    }

    public func approvePairing(confirmedCode: String) async {
        guard let claim, let preview else {
            notice = "Scan the computer's QR code before approving."
            return
        }
        guard confirmedCode == preview.verificationCode else {
            notice = "The confirmation code does not match the computer."
            return
        }
        await run {
            let token = try await login.accessToken()
            try await api.approve(claim, code: confirmedCode, token: token)
            self.claim = nil
            self.preview = nil
            pairingStart = nil
            pairingExpiresAtMs = nil
            devices = try await api.devices(token: try await login.accessToken())
            notice = "Computer approved."
        }
    }

    public func lock(_ device: CloudDevice) async {
        guard !busy, devices.contains(device) else { return }
        busy = true
        defer { busy = false }
        lockAttempts += 1
        do {
            guard let id = UUID(uuidString: device.id) else { throw CloudError.notFound }
            let token = try await login.accessToken()
            notice = Self.lockNotice(try await api.lock(id, token: token))
        } catch {
            await note(error)
        }
    }

    public func revoke(_ device: CloudDevice) async {
        guard !busy, let id = UUID(uuidString: device.id) else { return }
        busy = true
        defer { busy = false }
        do {
            let token = try await login.accessToken()
            try await api.revoke(id, token: token)
            devices.removeAll { $0.id == device.id }
            notice = "Computer removed."
        } catch {
            await note(error)
        }
    }

    private func run(_ work: () async throws -> Void) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do { try await work() }
        catch { await note(error) }
    }

    private func note(_ error: Error) async {
        if let cloud = error as? CloudError {
            if cloud == .unauthenticated {
                await endSession(cloud.localizedDescription ?? "This session has expired or was revoked. Sign in again.")
                return
            }
            notice = cloud.localizedDescription
            if cloud == .invalidResponse || cloud == .invalidPairing {
                preview = nil
                claim = nil
            }
            return
        }
        if let lifecycle = error as? SessionLifecycleError {
            switch lifecycle {
            case .invalidSession:
                await endSession("The saved session is no longer valid. Sign in again.")
            case .storageFailure:
                await endSession("The saved session could not be stored. Sign in again.")
            case .busy:
                notice = "A session update is already in progress. Wait and try again."
            }
            return
        }
        notice = CloudError.transport.localizedDescription
    }

    /// Server rejection of a still-cached access token must remove the Keychain item.
    /// Otherwise an admitted member cannot start a new Apple login.
    private func endSession(_ message: String) async {
        clearPairingMaterial()
        if login.accountId != nil {
            _ = try? await login.signOut()
        }
        notice = message
        sessionEndCount += 1
    }

    private static func lockNotice(_ outcome: LockOutcome) -> String {
        switch outcome {
        case .completed: return "Lock completed."
        case .offline: return "The computer is offline. Nothing was queued."
        case .timeout: return "The computer did not finish locking. It was not retried."
        case .failed: return "The computer could not lock. It was not retried."
        case .expired: return "The lock request expired. It was not retried."
        case .invalid: return "The lock request was rejected. It was not retried."
        case .unsupported: return "This computer does not support lock."
        case .busy: return "This computer is already handling a command. It was not retried."
        case .permissionRequired: return "The computer needs permission before it can lock."
        }
    }
}
