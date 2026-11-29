import Foundation

@MainActor
public protocol CloudAppleTransport: AnyObject {
    func challenge() async throws -> CloudChallenge
    func signIn(identityToken: String, challengeId: String, invitation: String?) async throws -> CloudSession
}
extension CloudAPI: CloudAppleTransport {}

public struct AppleLoginIntent: Equatable {
    public let id: UUID
    public let nonce: String
    public let state: String
    public let expiresAtMs: Int64
}
public enum AppleLoginError: Error, Equatable {
    case busy, alreadyAuthenticated, invalidChallenge, expired, staleAttempt, invalidCredential
}

/// Only the server's verified token exchange may install a session. The
/// server stores SHA-256(nonce) and compares SHA-256(the Apple JWT nonce);
/// pass the ORIGINAL server nonce to AuthenticationServices, not its hash.
/// Every attempt is consumed before exchange, including failed exchanges.
/// No local JWT decoding, identity inference, or automatic token replay.
@MainActor
public final class CloudAppleLogin {
    private let transport: CloudAppleTransport
    private let sessions: CloudSessionManager
    private let now: () -> Int64
    private var pending: (intent: AppleLoginIntent, challengeId: String)?
    private var operating = false

    public init(transport: CloudAppleTransport, sessions: CloudSessionManager,
                now: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }) {
        self.transport = transport
        self.sessions = sessions
        self.now = now
    }
    public var accountId: String? { sessions.accountId }

    public func restore() async throws -> Bool {
        guard !operating, pending == nil else { throw AppleLoginError.busy }
        operating = true
        defer { operating = false }
        try sessions.restore()
        guard sessions.hasSession else { return false }
        // Refresh if needed; a cached account ID alone is not authentication.
        _ = try await sessions.accessToken()
        return true
    }

    public func prepare() async throws -> AppleLoginIntent {
        guard !operating, pending == nil else { throw AppleLoginError.busy }
        guard !sessions.hasSession else { throw AppleLoginError.alreadyAuthenticated }
        operating = true
        defer { operating = false }
        let challenge = try await transport.challenge()
        let time = now()
        guard UUID(uuidString: challenge.challengeId) != nil,
              (32...128).contains(challenge.nonce.utf8.count),
              challenge.nonce.utf8.allSatisfy({
                  (65...90).contains($0) || (97...122).contains($0) ||
                  (48...57).contains($0) || $0 == 45 || $0 == 95
              }),
              challenge.expiresAtMs > time,
              challenge.expiresAtMs - time <= 300_000 else {
            throw AppleLoginError.invalidChallenge
        }
        let intent = AppleLoginIntent(id: UUID(), nonce: challenge.nonce,
            state: UUID().uuidString.lowercased(), expiresAtMs: challenge.expiresAtMs)
        pending = (intent, challenge.challengeId)
        return intent
    }

    public func cancel(_ attemptId: UUID) {
        if pending?.intent.id == attemptId { pending = nil }
    }

    public func accessToken() async throws -> String {
        try await sessions.accessToken()
    }

    /// `invitation` is sent at most once and is not stored on this object or in the Keychain.
    public func complete(attemptId: UUID, returnedState: String?,
                         identityToken: Data?, invitation: String? = nil) async throws {
        guard !operating else { throw AppleLoginError.busy }
        guard let attempt = pending, attempt.intent.id == attemptId else {
            throw AppleLoginError.staleAttempt
        }
        pending = nil
        guard attempt.intent.expiresAtMs > now() else { throw AppleLoginError.expired }
        guard returnedState == attempt.intent.state,
              let identityToken, (1...12_288).contains(identityToken.count),
              let token = String(data: identityToken, encoding: .utf8),
              token.utf8.allSatisfy({
                  (65...90).contains($0) || (97...122).contains($0) ||
                  (48...57).contains($0) || $0 == 45 || $0 == 95 || $0 == 46
              }),
              token.split(separator: ".", omittingEmptySubsequences: false).count == 3,
              token.split(separator: ".", omittingEmptySubsequences: false).allSatisfy({ !$0.isEmpty }) else {
            throw AppleLoginError.invalidCredential
        }
        guard !sessions.hasSession else { throw AppleLoginError.alreadyAuthenticated }
        if let invitation, !CloudAPI.pairingStartToken(invitation) {
            throw AppleLoginError.invalidCredential
        }
        operating = true
        defer { operating = false }
        let session = try await transport.signIn(identityToken: token, challengeId: attempt.challengeId,
                                                  invitation: invitation)
        try sessions.install(session)
    }

    public func signOut() async throws -> CloudLogoutOutcome {
        guard !operating, pending == nil else { throw AppleLoginError.busy }
        operating = true
        defer { operating = false }
        return try await sessions.signOut()
    }
}
