import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public struct CloudChallenge: Decodable, Equatable {
    public let challengeId: String
    public let nonce: String
    public let expiresAtMs: Int64
}
public struct CloudSession: Codable, Equatable {
    public let accountId: String
    public let accessToken: String
    public let refreshToken: String
    public let accessExpiresAtMs: Int64
    public let refreshExpiresAtMs: Int64
}
public struct CloudDevice: Codable, Identifiable, Equatable {
    public let id: String
    public let name: String
    public let platform: String
    // "active" means registered, NOT online.
    public let status: String
    public init(id: String, name: String, platform: String, status: String) {
        self.id = id; self.name = name; self.platform = platform; self.status = status
    }
}
public struct PairingStart: Decodable, Equatable {
    public let pairingStart: String
    public let expiresAtMs: Int64
}
public struct PairingPreview: Decodable, Equatable {
    public let deviceName: String
    public let platform: String
    public let verificationCode: String
    public let expiresAtMs: Int64
    public init(deviceName: String, platform: String, verificationCode: String, expiresAtMs: Int64) {
        self.deviceName = deviceName; self.platform = platform
        self.verificationCode = verificationCode; self.expiresAtMs = expiresAtMs
    }
}
/// Proposed QR envelope shared with the future desktop client. Never follows
/// URLs from the camera; the signed app controls the service origin.
public struct PairingPayload: Codable, Equatable {
    public let type: String
    public let version: Int
    public let ticketId: String
    public let claimSecret: String

    public static func parse(_ raw: String) throws -> Self {
        guard raw.utf8.count <= 1024,
              let data = raw.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              Set(object.keys) == Set(["type", "version", "ticketId", "claimSecret"]),
              let value = try? JSONDecoder().decode(Self.self, from: data),
              value.type == "mote-cloud-pairing", value.version == 1,
              value.ticketId == value.ticketId.lowercased(),
              UUID(uuidString: value.ticketId) != nil,
              validProof(value.claimSecret) else { throw CloudError.invalidPairing }
        return value
    }
    private static func validProof(_ value: String) -> Bool {
        let bytes = value.utf8
        return (32...128).contains(bytes.count) && bytes.allSatisfy {
            (65...90).contains($0) || (97...122).contains($0) ||
            (48...57).contains($0) || $0 == 45 || $0 == 95
        }
    }
}
public enum LockOutcome: String, Decodable, Equatable {
    case completed, offline, timeout, failed, expired, invalid, unsupported, busy
    case permissionRequired = "permission_required"
}
public enum CloudError: Error, Equatable, LocalizedError {
    case unavailable, invalidOrigin, invalidPairing, unauthenticated, notFound
    case rejected, invalidResponse, transport, betaAdmissionRequired, rateLimited, timedOut
    public var errorDescription: String? {
        switch self {
        case .unavailable: return "Cloud service is not available."
        case .invalidOrigin: return "The service address is invalid."
        case .invalidPairing: return "This is not a valid Mote pairing code."
        case .unauthenticated: return "This session has expired or was revoked. Sign in again."
        case .notFound: return "This device or pairing is no longer available."
        case .rejected: return "The request was not accepted."
        case .invalidResponse: return "The service returned an unexpected response."
        case .transport: return "Connection failed. Check your network."
        case .betaAdmissionRequired: return "A valid invitation is required for this Apple account."
        case .rateLimited: return "Too many requests. Wait and try again. The lock was not retried."
        case .timedOut: return "The service timed out. The lock was not retried."
        }
    }
}
/// Only explicit, trusted HTTPS origins can be injected. The app does not yet
/// configure a real origin, and no operator-only staging credential is accepted.
public struct CloudRoutes {
    private let origin: URL
    public init(origin: URL) throws {
        guard let parts = URLComponents(url: origin, resolvingAgainstBaseURL: false),
              parts.scheme == "https", let host = parts.host, !host.isEmpty,
              parts.user == nil, parts.password == nil,
              parts.query == nil, parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/" else { throw CloudError.invalidOrigin }
        self.origin = origin
    }
    public func challenge() -> URL { endpoint(["auth", "challenge"]) }
    public func apple() -> URL { endpoint(["auth", "apple"]) }
    public func devices() -> URL { endpoint(["devices"]) }
    public func refresh() -> URL { endpoint(["session", "refresh"]) }
    public func logout() -> URL { endpoint(["session", "logout"]) }
    public func pairing(_ id: UUID, approve: Bool) -> URL {
        endpoint(["pairings", id.uuidString.lowercased(), approve ? "approve" : "preview"])
    }
    public func lock(_ id: UUID) -> URL {
        endpoint(["devices", id.uuidString.lowercased(), "commands"])
    }
    public func pairingStart() -> URL { endpoint(["pairings", "start"]) }
    public func revoke(_ id: UUID) -> URL {
        endpoint(["devices", id.uuidString.lowercased(), "revoke"])
    }
    private func endpoint(_ parts: [String]) -> URL {
        (["cloud", "v1"] + parts).reduce(origin) { $0.appendingPathComponent($1) }
    }
}
public enum CloudResponse {
    public static func lock(status: Int, data: Data) throws -> LockOutcome {
        struct ResultBody: Decodable { let status: LockOutcome }
        struct ErrorBody: Decodable { let error: String? }
        if status == 401 { throw CloudError.unauthenticated }
        if status == 404 { throw CloudError.notFound }
        if status == 503 { throw CloudError.unavailable }
        if status == 429, (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error == "rate_limited" {
            throw CloudError.rateLimited
        }
        guard let body = try? JSONDecoder().decode(ResultBody.self, from: data) else {
            throw CloudError.invalidResponse
        }
        switch (status, body.status) {
        case (200, .completed), (200, .failed), (200, .expired), (200, .invalid),
             (200, .unsupported), (200, .permissionRequired),
             (409, .offline), (429, .busy), (504, .timeout), (422, .unsupported):
            return body.status
        default: throw CloudError.invalidResponse
        }
    }
}

public struct CloudRefreshTokens: Decodable {
    public let accessToken: String
    public let refreshToken: String
    public let accessExpiresAtMs: Int64
    public let refreshExpiresAtMs: Int64
}
private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        // Do not forward credentials to redirected origins.
        completionHandler(nil)
    }
}

/// Typed HTTP adapter for future integration. Not wired to the app until a
/// trusted deployed service and real Apple app identity have been verified.
/// Does not accept the operator-only staging gate or retry lock requests.
public final class CloudAPI {
    private let routes: CloudRoutes
    private let session: URLSession

    public convenience init(trustedOrigin: URL) throws {
        try self.init(trustedOrigin: trustedOrigin, session: nil)
    }
    init(trustedOrigin: URL, session injected: URLSession?) throws {
        routes = try CloudRoutes(origin: trustedOrigin)
        if let injected {
            session = injected
            return
        }
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 15
        config.timeoutIntervalForResource = 20
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        session = URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
    }
    deinit { session.invalidateAndCancel() }

    public func challenge() async throws -> CloudChallenge {
        try await decode(CloudChallenge.self, url: routes.challenge(), method: "POST", expected: 201)
    }
    public func signIn(identityToken: String, challengeId: String, invitation: String? = nil) async throws -> CloudSession {
        var body = ["identityToken": identityToken, "challengeId": challengeId]
        if let invitation {
            guard Self.pairingStartToken(invitation) else { throw CloudError.rejected }
            body["invitation"] = invitation
        }
        return try await decode(CloudSession.self, url: routes.apple(), method: "POST",
                                 body: body, expected: 200)
    }
    public func refresh(token: String) async throws -> CloudRefreshTokens {
        try await decode(CloudRefreshTokens.self, url: routes.refresh(), method: "POST",
                         body: ["refreshToken": token], expected: 200)
    }
    public func devices(token: String) async throws -> [CloudDevice] {
        struct List: Decodable { let devices: [CloudDevice] }
        return try await decode(List.self, url: routes.devices(), method: "GET",
                                token: token, expected: 200).devices
    }
    public func preview(_ pairing: PairingPayload, token: String) async throws -> PairingPreview {
        guard let id = UUID(uuidString: pairing.ticketId) else { throw CloudError.invalidPairing }
        return try await decode(PairingPreview.self, url: routes.pairing(id, approve: false),
                                method: "POST", token: token, body: ["claimSecret": pairing.claimSecret],
                                expected: 200)
    }
    public func approve(_ pairing: PairingPayload, code: String, token: String) async throws {
        struct Approval: Decodable { let status: String }
        guard let id = UUID(uuidString: pairing.ticketId) else { throw CloudError.invalidPairing }
        let result = try await decode(Approval.self, url: routes.pairing(id, approve: true),
                                      method: "POST", token: token,
                                      body: ["claimSecret": pairing.claimSecret, "confirmedCode": code],
                                      expected: 200)
        guard result.status == "approved" else { throw CloudError.invalidResponse }
    }
    public func lock(_ deviceId: UUID, token: String) async throws -> LockOutcome {
        let (status, data) = try await send(routes.lock(deviceId), method: "POST", token: token,
                                            body: ["action": "lock"])
        return try CloudResponse.lock(status: status, data: data)
    }
    public func issuePairingStart(token: String) async throws -> PairingStart {
        let issued = try await decode(PairingStart.self, url: routes.pairingStart(), method: "POST",
                                       token: token, expected: 201)
        guard Self.pairingStartToken(issued.pairingStart), issued.expiresAtMs > 0 else {
            throw CloudError.invalidResponse
        }
        return issued
    }
    public func revoke(_ deviceId: UUID, token: String) async throws {
        let (status, data) = try await send(routes.revoke(deviceId), method: "POST", token: token)
        try checkStatus(status, data: data, expected: 204)
    }
    public func logout(token: String) async throws {
        let (status, data) = try await send(routes.logout(), method: "POST", token: token)
        try checkStatus(status, data: data, expected: 204)
    }

    static func pairingStartToken(_ value: String) -> Bool {
        value.utf8.count == 43 && value.utf8.allSatisfy {
            (65...90).contains($0) || (97...122).contains($0) ||
            (48...57).contains($0) || $0 == 45 || $0 == 95
        }
    }

    private func decode<T: Decodable>(_ type: T.Type, url: URL, method: String,
                                      token: String? = nil, body: [String: String]? = nil,
                                      expected: Int) async throws -> T {
        let (status, data) = try await send(url, method: method, token: token, body: body)
        try checkStatus(status, data: data, expected: expected)
        do { return try JSONDecoder().decode(type, from: data) }
        catch { throw CloudError.invalidResponse }
    }
    private struct ErrorBody: Decodable { let error: String? }
    private func checkStatus(_ status: Int, data: Data, expected: Int) throws {
        guard status != expected else { return }
        let code = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error
        switch status {
        case 401: throw CloudError.unauthenticated
        case 403 where code == "beta_admission_required": throw CloudError.betaAdmissionRequired
        case 404: throw CloudError.notFound
        case 408: throw CloudError.timedOut
        case 429 where code == "rate_limited": throw CloudError.rateLimited
        case 503: throw CloudError.unavailable
        default: throw CloudError.rejected
        }
    }
    private func send(_ url: URL, method: String, token: String? = nil,
                      body: [String: String]? = nil) async throws -> (Int, Data) {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token {
            guard (32...128).contains(token.utf8.count), token.utf8.allSatisfy({
                (65...90).contains($0) || (97...122).contains($0) ||
                (48...57).contains($0) || $0 == 45 || $0 == 95
            }) else { throw CloudError.unauthenticated }
            request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }
        let data: Data
        let response: URLResponse
        do { (data, response) = try await session.data(for: request) }
        catch { throw CloudError.transport }
        guard let http = response as? HTTPURLResponse, data.count <= 1_048_576,
              http.url == url else { throw CloudError.invalidResponse }
        return (http.statusCode, data)
    }
}
