import XCTest
@testable import MoteCore

@MainActor
private final class AccountStore: CloudSessionStore {
    var session: CloudSession?
    func load() throws -> CloudSession? { session }
    func save(_ value: CloudSession) throws { session = value }
    func clear() throws { session = nil }
}

@MainActor
private final class AccountTransport: CloudAppleTransport, CloudSessionTransport, CloudDeviceAPI {
    let session = CloudSession(accountId: "22222222-2222-4222-8222-222222222222",
        accessToken: String(repeating: "b", count: 43), refreshToken: String(repeating: "c", count: 43),
        accessExpiresAtMs: 900, refreshExpiresAtMs: 2000)
    var devicesResult = [CloudDevice(id: "44444444-4444-4444-8444-444444444444",
                                     name: "Windows PC", platform: "windows", status: "active")]
    var start = PairingStart(pairingStart: String(repeating: "p", count: 43), expiresAtMs: 500)
    var lockResult: Result<LockOutcome, CloudError> = .success(.offline)
    var refreshResult: Result<CloudRefreshTokens, Error> = .failure(CloudError.unavailable)
    var lockCalls = 0
    var revokeCalls = 0
    var previewCalls = 0
    var approveCalls = 0
    func challenge() async throws -> CloudChallenge {
        CloudChallenge(challengeId: "11111111-1111-4111-8111-111111111111",
                       nonce: String(repeating: "a", count: 43), expiresAtMs: 1000)
    }
    func signIn(identityToken: String, challengeId: String, invitation: String?) async throws -> CloudSession { session }
    func refresh(token: String) async throws -> CloudRefreshTokens { try refreshResult.get() }
    func logout(token: String) async throws {}
    func devices(token: String) async throws -> [CloudDevice] { devicesResult }
    func issuePairingStart(token: String) async throws -> PairingStart { start }
    func preview(_ pairing: PairingPayload, token: String) async throws -> PairingPreview {
        previewCalls += 1
        return PairingPreview(deviceName: "Windows PC", platform: "windows",
                               verificationCode: "123456", expiresAtMs: 900)
    }
    func approve(_ pairing: PairingPayload, code: String, token: String) async throws { approveCalls += 1 }
    func lock(_ deviceId: UUID, token: String) async throws -> LockOutcome {
        lockCalls += 1
        return try lockResult.get()
    }
    func revoke(_ deviceId: UUID, token: String) async throws { revokeCalls += 1 }
}

final class CloudAccountTests: XCTestCase {
    private let device = CloudDevice(id: "44444444-4444-4444-8444-444444444444",
                                     name: "Windows PC", platform: "windows", status: "active")

    @MainActor
    private func signedIn() async throws -> (CloudController, AccountTransport, AccountStore) {
        let api = AccountTransport()
        let store = AccountStore()
        let sessions = CloudSessionManager(store: store, transport: api, now: { 100 })
        let login = CloudAppleLogin(transport: api, sessions: sessions, now: { 100 })
        let intent = try await login.prepare()
        try await login.complete(attemptId: intent.id, returnedState: intent.state,
                                 identityToken: Data("header.payload.signature".utf8))
        return (CloudController(login: login, api: api), api, store)
    }

    @MainActor
    func testShortPairingStartIsNotDisplayed() async throws {
        let (cloud, api, _) = try await signedIn()
        api.start = PairingStart(pairingStart: "123456", expiresAtMs: 500)
        await cloud.issuePairingStart()
        XCTAssertNil(cloud.pairingStart)
        XCTAssertEqual(cloud.notice, CloudError.invalidResponse.localizedDescription)
    }

    @MainActor
    func testPairingStartStaysOutOfTheSessionStore() async throws {
        let (cloud, api, store) = try await signedIn()
        await cloud.issuePairingStart()
        XCTAssertEqual(cloud.pairingStart, api.start.pairingStart)
        let saved = String(data: try JSONEncoder().encode(XCTUnwrap(store.session)), encoding: .utf8)
        XCTAssertFalse(saved?.contains(api.start.pairingStart) ?? true)
        cloud.clearPairingMaterial()
        XCTAssertNil(cloud.pairingStart)
    }

    @MainActor
    func testRateLimitIsNotCommandBusyAndLockIsNotRetried() async throws {
        let (cloud, api, _) = try await signedIn()
        await cloud.refreshDevices()
        api.lockResult = .failure(.rateLimited)
        await cloud.lock(device)
        XCTAssertEqual(api.lockCalls, 1)
        XCTAssertEqual(cloud.explicitLockAttempts, 1)
        XCTAssertTrue(cloud.notice?.contains("Too many requests") ?? false)
        XCTAssertFalse(cloud.notice?.contains("already handling") ?? true)
        api.lockResult = .success(.busy)
        await cloud.lock(device)
        XCTAssertEqual(api.lockCalls, 2)
        XCTAssertTrue(cloud.notice?.contains("already handling a command") ?? false)
        XCTAssertFalse(cloud.notice?.contains("Too many requests") ?? true)
    }

    @MainActor
    func testOfflineAndRevocationStayExplicit() async throws {
        let (cloud, api, _) = try await signedIn()
        await cloud.refreshDevices()
        await cloud.lock(device)
        XCTAssertEqual(cloud.notice, "The computer is offline. Nothing was queued.")
        XCTAssertEqual(api.lockCalls, 1)
        await cloud.revoke(device)
        XCTAssertEqual(api.revokeCalls, 1)
        XCTAssertTrue(cloud.devices.isEmpty)
    }

    @MainActor
    func testServerRejectionClearsKeychainSoMemberCanSignInAgain() async throws {
        let (cloud, api, store) = try await signedIn()
        await cloud.refreshDevices()
        await cloud.issuePairingStart()
        api.lockResult = .failure(CloudError.unauthenticated)
        await cloud.lock(device)
        XCTAssertNil(store.session)
        XCTAssertNil(cloud.pairingStart)
        XCTAssertEqual(cloud.sessionEndCount, 1)
        XCTAssertFalse(cloud.notice?.contains("Connection failed") ?? true)
        let again = CloudAppleLogin(transport: api,
            sessions: CloudSessionManager(store: store, transport: api, now: { 100 }), now: { 100 })
        let intent = try await again.prepare()
        XCTAssertNotNil(intent.nonce)
    }

    @MainActor
    func testInvalidRefreshIsNotReportedAsANetworkFailure() async throws {
        let api = AccountTransport()
        let store = AccountStore()
        store.session = CloudSession(accountId: api.session.accountId,
            accessToken: api.session.accessToken, refreshToken: api.session.refreshToken,
            accessExpiresAtMs: 50, refreshExpiresAtMs: 2000)
        api.refreshResult = .success(CloudRefreshTokens(accessToken: String(repeating: "d", count: 43),
            refreshToken: String(repeating: "e", count: 43), accessExpiresAtMs: 900, refreshExpiresAtMs: 1500))
        let sessions = CloudSessionManager(store: store, transport: api, now: { 100 })
        try sessions.restore()
        let cloud = CloudController(login: CloudAppleLogin(transport: api, sessions: sessions, now: { 100 }), api: api)
        await cloud.refreshDevices()
        XCTAssertNil(store.session)
        XCTAssertEqual(cloud.sessionEndCount, 1)
        XCTAssertFalse(cloud.notice?.contains("Connection failed") ?? true)
    }

    @MainActor
    func testMismatchedConfirmationDoesNotApprove() async throws {
        let (cloud, api, _) = try await signedIn()
        let raw = """
        {"type":"mote-cloud-pairing","version":1,"ticketId":"44444444-4444-4444-8444-444444444444","claimSecret":"\(String(repeating: "a", count: 43))"}
        """
        await cloud.previewPairing(raw)
        XCTAssertEqual(api.previewCalls, 1)
        await cloud.approvePairing(confirmedCode: "000000")
        XCTAssertEqual(api.approveCalls, 0)
        XCTAssertNotNil(cloud.preview)
    }
}
