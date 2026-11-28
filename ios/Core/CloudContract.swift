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
    case rejected, invalidResponse, transport
    public var errorDescription: String? {
        switch self {
        case .unavailable: return "Cloud service is not available."
        case .invalidOrigin: return "The service address is invalid."
        case .invalidPairing: return "This is not a valid Mote pairing code."
        case .unauthenticated: return "Please sign in again."
        case .notFound: return "This device or pairing is no longer available."
        case .rejected: return "The request was not accepted."
        case .invalidResponse: return "The service returned an unexpected response."
        case .transport: return "Connection failed. Check your network."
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
    private func endpoint(_ parts: [String]) -> URL {
        (["cloud", "v1"] + parts).reduce(origin) { $0.appendingPathComponent($1) }
    }
}
public enum CloudResponse {
    public static func lock(status: Int, data: Data) throws -> LockOutcome {
        struct ResultBody: Decodable { let status: LockOutcome }
        if status == 401 { throw CloudError.unauthenticated }
        if status == 404 { throw CloudError.notFound }
        if status == 503 { throw CloudError.unavailable }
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
