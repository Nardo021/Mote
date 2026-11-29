import XCTest
@testable import MoteCore

@MainActor
private final class AppleTestStore: CloudSessionStore {
    var session: CloudSession?
    var failSave = false
    func load() throws -> CloudSession? { session }
    func save(_ value: CloudSession) throws {
        if failSave { throw SessionLifecycleError.storageFailure }
        session = value
    }
    func clear() throws { session = nil }
}

@MainActor
private final class AppleTestTransport: CloudAppleTransport, CloudSessionTransport {
    var issued = CloudChallenge(challengeId: "11111111-1111-4111-8111-111111111111",
        nonce: String(repeating: "a", count: 43), expiresAtMs: 1000)
    let verified = CloudSession(accountId: "22222222-2222-4222-8222-222222222222",
        accessToken: String(repeating: "b", count: 43), refreshToken: String(repeating: "c", count: 43),
        accessExpiresAtMs: 900, refreshExpiresAtMs: 2000)
    var exchanges = 0
    var sentToken: String?
    var sentChallenge: String?
    var sentInvitation: String?
    var failure: CloudError?
    func challenge() async throws -> CloudChallenge { issued }
    func signIn(identityToken: String, challengeId: String, invitation: String?) async throws -> CloudSession {
        exchanges += 1
        sentToken = identityToken
        sentChallenge = challengeId
        sentInvitation = invitation
        if let failure { throw failure }
        return verified
    }
    func refresh(token: String) async throws -> CloudRefreshTokens { throw CloudError.unavailable }
    func logout(token: String) async throws {}
}

final class CloudAppleLoginTests: XCTestCase {
    @MainActor
    private func fixture(now: @escaping () -> Int64 = { 100 })
        -> (CloudAppleLogin, AppleTestTransport, AppleTestStore) {
        let transport = AppleTestTransport()
        let store = AppleTestStore()
        let sessions = CloudSessionManager(store: store, transport: transport, now: now)
        return (CloudAppleLogin(transport: transport, sessions: sessions, now: now), transport, store)
    }
    // Syntactically JWT-shaped fixture ONLY; the fake server controls acceptance.
    private var token: Data { Data("header.payload.signature".utf8) }

    @MainActor
    func testOriginalNonceAndSingleExchange() async throws {
        let (login, api, store) = fixture()
        let intent = try await login.prepare()
        XCTAssertEqual(intent.nonce, api.issued.nonce)
        try await login.complete(attemptId: intent.id, returnedState: intent.state, identityToken: token)
        XCTAssertEqual(api.sentChallenge, api.issued.challengeId)
        XCTAssertEqual(api.sentToken, String(data: token, encoding: .utf8))
        XCTAssertEqual(store.session, api.verified)
        XCTAssertEqual(login.accountId, api.verified.accountId)
        do {
            try await login.complete(attemptId: intent.id, returnedState: intent.state, identityToken: token)
            XCTFail("Repeated exchange accepted")
        } catch { XCTAssertEqual(error as? AppleLoginError, .staleAttempt) }
        XCTAssertEqual(api.exchanges, 1)
    }
    @MainActor
    func testStateMismatchConsumesAttemptWithoutExchange() async throws {
        let (login, api, store) = fixture()
        let intent = try await login.prepare()
        do {
            try await login.complete(attemptId: intent.id, returnedState: "different", identityToken: token)
            XCTFail("Invalid callback accepted")
        } catch { XCTAssertEqual(error as? AppleLoginError, .invalidCredential) }
        XCTAssertEqual(api.exchanges, 0)
        XCTAssertNil(store.session)
        let retry = try await login.prepare()
        XCTAssertNotEqual(retry.id, intent.id)
        XCTAssertNotEqual(retry.state, intent.state)
    }
    @MainActor
    func testCancelAndOldCallbackDoNotAffectNewAttempt() async throws {
        let (login, api, _) = fixture()
        let first = try await login.prepare()
        login.cancel(first.id)
        let second = try await login.prepare()
        do {
            try await login.complete(attemptId: first.id, returnedState: first.state, identityToken: token)
            XCTFail("Stale callback accepted")
        } catch { XCTAssertEqual(error as? AppleLoginError, .staleAttempt) }
        try await login.complete(attemptId: second.id, returnedState: second.state, identityToken: token)
        XCTAssertEqual(api.exchanges, 1)
    }
    @MainActor
    func testExpiredChallengeNeverExchanges() async throws {
        var time: Int64 = 100
        let (login, api, _) = fixture(now: { time })
        let intent = try await login.prepare()
        time = intent.expiresAtMs
        do {
            try await login.complete(attemptId: intent.id, returnedState: intent.state, identityToken: token)
            XCTFail("Expired challenge accepted")
        } catch { XCTAssertEqual(error as? AppleLoginError, .expired) }
        XCTAssertEqual(api.exchanges, 0)
    }
    @MainActor
    func testMalformedChallengeRejected() async throws {
        let (login, api, _) = fixture()
        api.issued = CloudChallenge(challengeId: api.issued.challengeId, nonce: "invalid", expiresAtMs: 1000)
        do { _ = try await login.prepare(); XCTFail("Malformed challenge accepted") }
        catch { XCTAssertEqual(error as? AppleLoginError, .invalidChallenge) }
    }
    @MainActor
    func testServerRejectionCannotCreateSessionOrRetry() async throws {
        let (login, api, store) = fixture()
        api.failure = .unauthenticated
        let intent = try await login.prepare()
        do {
            try await login.complete(attemptId: intent.id, returnedState: intent.state, identityToken: token)
            XCTFail("Rejected identity accepted")
        } catch { XCTAssertEqual(error as? CloudError, .unauthenticated) }
        XCTAssertNil(store.session)
        XCTAssertNil(login.accountId)
        XCTAssertEqual(api.exchanges, 1)
        do {
            try await login.complete(attemptId: intent.id, returnedState: intent.state, identityToken: token)
            XCTFail("Rejected attempt retried")
        } catch { XCTAssertEqual(error as? AppleLoginError, .staleAttempt) }
        XCTAssertEqual(api.exchanges, 1)
    }
    @MainActor
    func testStorageFailureDoesNotAuthenticate() async throws {
        let (login, _, store) = fixture()
        store.failSave = true
        let intent = try await login.prepare()
        do {
            try await login.complete(attemptId: intent.id, returnedState: intent.state, identityToken: token)
            XCTFail("Unpersisted session accepted")
        } catch { XCTAssertEqual(error as? SessionLifecycleError, .storageFailure) }
        XCTAssertNil(login.accountId)
        XCTAssertNil(store.session)
    }
    @MainActor
    func testDuplicatePrepareRejected() async throws {
        let (login, _, _) = fixture()
        _ = try await login.prepare()
        do { _ = try await login.prepare(); XCTFail("Duplicate challenge accepted") }
        catch { XCTAssertEqual(error as? AppleLoginError, .busy) }
    }
    @MainActor
    func testInvitationIsSubmittedOnceAndNotStored() async throws {
        let (login, api, store) = fixture()
        let invite = String(repeating: "i", count: 43)
        let intent = try await login.prepare()
        try await login.complete(attemptId: intent.id, returnedState: intent.state,
                                 identityToken: token, invitation: invite)
        XCTAssertEqual(api.sentInvitation, invite)
        XCTAssertEqual(api.exchanges, 1)
        let saved = String(data: try JSONEncoder().encode(XCTUnwrap(store.session)), encoding: .utf8)
        XCTAssertFalse(saved?.contains(invite) ?? true)
    }
    @MainActor
    func testShortInvitationNeverReachesTheServer() async throws {
        let (login, api, store) = fixture()
        let intent = try await login.prepare()
        do {
            try await login.complete(attemptId: intent.id, returnedState: intent.state,
                                     identityToken: token, invitation: "123456")
            XCTFail("Short invitation accepted")
        } catch { XCTAssertEqual(error as? AppleLoginError, .invalidCredential) }
        XCTAssertEqual(api.exchanges, 0)
        XCTAssertNil(store.session)
    }
}
