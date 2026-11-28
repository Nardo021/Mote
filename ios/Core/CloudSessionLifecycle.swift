import Foundation
#if canImport(Security)
import Security
#endif

/// One session per trusted Cloud origin. Self-host credentials must use a
/// separate store and must never be read by this manager.
@MainActor
public protocol CloudSessionStore: AnyObject {
    func load() throws -> CloudSession?
    func save(_ session: CloudSession) throws
    func clear() throws
}

@MainActor
public protocol CloudSessionTransport: AnyObject {
    func refresh(token: String) async throws -> CloudRefreshTokens
    func logout(token: String) async throws
}
extension CloudAPI: CloudSessionTransport {}

public enum SessionLifecycleError: Error, Equatable {
    case busy, invalidSession, storageFailure
}
public enum CloudLogoutOutcome: Equatable {
    case revoked, localOnly, noSession
}

/// Serialized foreground lifecycle: refuse overlapping operations rather than
/// risk two refresh requests consuming the same single-use refresh token.
/// No implicit retry of refresh or of any lock/pairing command.
@MainActor
public final class CloudSessionManager {
    private let store: CloudSessionStore
    private let transport: CloudSessionTransport
    private let now: () -> Int64
    private var session: CloudSession?
    private var operating = false

    public init(store: CloudSessionStore, transport: CloudSessionTransport,
                now: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }) {
        self.store = store
        self.transport = transport
        self.now = now
    }
    public var accountId: String? { session?.accountId }
    public var hasSession: Bool { session != nil }

    public func restore() throws {
        guard !operating else { throw SessionLifecycleError.busy }
        session = nil
        let saved: CloudSession?
        do { saved = try store.load() }
        catch { throw SessionLifecycleError.storageFailure }
        guard let saved else { return }
        guard Self.valid(saved), saved.refreshExpiresAtMs > now() else {
            try discard()
            return
        }
        session = saved
    }

    /// Only call after successful, server-verified identity exchange.
    public func install(_ verified: CloudSession) throws {
        guard !operating else { throw SessionLifecycleError.busy }
        guard session == nil, Self.valid(verified),
              verified.refreshExpiresAtMs > now(),
              verified.accessExpiresAtMs > now() else {
            throw SessionLifecycleError.invalidSession
        }
        try persist(verified)
    }

    /// Never return an expired access token or an unpersisted rotated token.
    /// Callers should handle busy explicitly and must not replay lock requests.
    public func accessToken() async throws -> String {
        guard !operating else { throw SessionLifecycleError.busy }
        guard let current = session else { throw CloudError.unauthenticated }
        let time = now()
        guard current.refreshExpiresAtMs > time else {
            try discard()
            throw CloudError.unauthenticated
        }
        if current.accessExpiresAtMs > time { return current.accessToken }

        operating = true
        defer { operating = false }
        let rotated: CloudRefreshTokens
        do { rotated = try await transport.refresh(token: current.refreshToken) }
        catch {
            if (error as? CloudError) == .unauthenticated {
                try discard()
            }
            throw error
        }
        let updated = CloudSession(accountId: current.accountId,
            accessToken: rotated.accessToken, refreshToken: rotated.refreshToken,
            accessExpiresAtMs: rotated.accessExpiresAtMs,
            refreshExpiresAtMs: rotated.refreshExpiresAtMs)
        let after = now()
        guard Self.valid(updated),
              updated.refreshExpiresAtMs == current.refreshExpiresAtMs,
              updated.refreshExpiresAtMs > after, updated.accessExpiresAtMs > after,
              updated.accessToken != current.accessToken,
              updated.refreshToken != current.refreshToken else {
            try discard()
            throw SessionLifecycleError.invalidSession
        }
        // A successful rotation invalidates the old token. If persistence
        // fails, fail closed; do not use the replacement just in memory.
        try persist(updated)
        return updated.accessToken
    }

    /// Local credential deletion is required even if remote revocation fails.
    /// A local-only outcome must NOT be presented as server-side revocation.
    public func signOut() async throws -> CloudLogoutOutcome {
        guard !operating else { throw SessionLifecycleError.busy }
        operating = true
        defer { operating = false }
        let current = session
        try discard()
        guard let current else { return .noSession }
        let time = now()
        guard current.accessExpiresAtMs > time, current.refreshExpiresAtMs > time else {
            return .localOnly
        }
        do {
            try await transport.logout(token: current.accessToken)
            return .revoked
        } catch {
            return .localOnly
        }
    }

    private func persist(_ value: CloudSession) throws {
        do { try store.save(value); session = value }
        catch {
            session = nil
            // Best effort deletion of stale token; report failure regardless.
            try? store.clear()
            throw SessionLifecycleError.storageFailure
        }
    }
    private func discard() throws {
        session = nil
        do { try store.clear() }
        catch { throw SessionLifecycleError.storageFailure }
    }
    private static func valid(_ session: CloudSession) -> Bool {
        UUID(uuidString: session.accountId) != nil &&
        proof(session.accessToken) && proof(session.refreshToken) &&
        session.accessToken != session.refreshToken &&
        session.accessExpiresAtMs > 0 && session.refreshExpiresAtMs > 0
    }
    private static func proof(_ value: String) -> Bool {
        (32...128).contains(value.utf8.count) && value.utf8.allSatisfy {
            (65...90).contains($0) || (97...122).contains($0) ||
            (48...57).contains($0) || $0 == 45 || $0 == 95
        }
    }
}

#if canImport(Security)
/// Keychain implementation for an explicit trusted HTTPS origin. The entire
/// token pair is saved as one item, avoiding split-token rotation writes.
/// ThisDeviceOnly prevents migration to another device. Never logs credentials.
@MainActor
public final class KeychainCloudSessionStore: CloudSessionStore {
    private let service: String
    private let account: String

    public init(bundleIdentifier: String, trustedOrigin: URL) throws {
        _ = try CloudRoutes(origin: trustedOrigin)
        guard !bundleIdentifier.isEmpty,
              let parts = URLComponents(url: trustedOrigin, resolvingAgainstBaseURL: false),
              let host = parts.host?.lowercased() else { throw CloudError.invalidOrigin }
        service = bundleIdentifier + ".cloud.session"
        account = "https://" + host + ":" + String(parts.port ?? 443)
    }
    private var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: account,
         kSecAttrSynchronizable as String: false]
    }
    public func load() throws -> CloudSession? {
        var read = query
        read[kSecReturnData as String] = true
        read[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(read as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else {
            throw SessionLifecycleError.storageFailure
        }
        do { return try JSONDecoder().decode(CloudSession.self, from: data) }
        catch { throw SessionLifecycleError.storageFailure }
    }
    public func save(_ session: CloudSession) throws {
        let data = try JSONEncoder().encode(session)
        let attributes: [String: Any] = [kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecSuccess { return }
        guard status == errSecItemNotFound else { throw SessionLifecycleError.storageFailure }
        var insert = query
        attributes.forEach { insert[$0.key] = $0.value }
        guard SecItemAdd(insert as CFDictionary, nil) == errSecSuccess else {
            throw SessionLifecycleError.storageFailure
        }
    }
    public func clear() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw SessionLifecycleError.storageFailure
        }
    }
}
#endif
