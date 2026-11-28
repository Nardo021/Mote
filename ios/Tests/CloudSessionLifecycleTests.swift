import XCTest
@testable import MoteCore

@MainActor
private final class MemorySessionStore: CloudSessionStore {
    var value: CloudSession?
    var failSave = false
    var failClear = false
    func load() throws -> CloudSession? { value }
    func save(_ session: CloudSession) throws {
        if failSave { throw SessionLifecycleError.storageFailure }
        value = session
    }
    func clear() throws {
        if failClear { throw SessionLifecycleError.storageFailure }
        value = nil
    }
}
@MainActor
private final class FakeSessionTransport: CloudSessionTransport {
    var refreshCalls = 0
    var logoutCalls = 0
    var refreshError: CloudError?
    var logoutError: CloudError?
    var beforeRefresh: (() async -> Void)?
    var response = CloudRefreshTokens(
        accessToken: String(repeating: "c", count: 43),
        refreshToken: String(repeating: "d", count: 43),
        accessExpiresAtMs: 300, refreshExpiresAtMs: 1000)
    func refresh(token: String) async throws -> CloudRefreshTokens {
        refreshCalls += 1
        await beforeRefresh?()
        if let refreshError { throw refreshError }
        return response
    }
    func logout(token: String) async throws {
        logoutCalls += 1
        if let logoutError { throw logoutError }
    }
}

final class CloudSessionLifecycleTests: XCTestCase {
    private func fixture(accessExpiry: Int64 = 150, refreshExpiry: Int64 = 1000) -> CloudSession {
        CloudSession(accountId: "44444444-4444-4444-8444-444444444444",
            accessToken: String(repeating: "a", count: 43),
            refreshToken: String(repeating: "b", count: 43),
            accessExpiresAtMs: accessExpiry, refreshExpiresAtMs: refreshExpiry)
    }
    @MainActor
    func testRestoreAndValidAccessDoesNotRefresh() async throws {
        let store = MemorySessionStore()
        let api = FakeSessionTransport()
        let original = fixture()
        store.value = original
        let manager = CloudSessionManager(store: store, transport: api, now: { 100 })
        try manager.restore()
        XCTAssertEqual(manager.accountId, original.accountId)
        let token = try await manager.accessToken()
        XCTAssertEqual(token, original.accessToken)
        XCTAssertEqual(api.refreshCalls, 0)
    }
    @MainActor
    func testExpiredAccessRotatesAndPersistsTokenPair() async throws {
        let store = MemorySessionStore()
        let api = FakeSessionTransport()
        store.value = fixture(accessExpiry: 100)
        let manager = CloudSessionManager(store: store, transport: api, now: { 100 })
        try manager.restore()
        let token = try await manager.accessToken()
        XCTAssertEqual(token, api.response.accessToken)
        XCTAssertEqual(store.value?.refreshToken, api.response.refreshToken)
        XCTAssertEqual(store.value?.refreshExpiresAtMs, 1000)
        XCTAssertEqual(api.refreshCalls, 1)
        let next = try await manager.accessToken()
        XCTAssertEqual(next, token)
        XCTAssertEqual(api.refreshCalls, 1)
    }
    @MainActor
    func testOverlappingRefreshAndLogoutAreRejected() async throws {
        let store = MemorySessionStore()
        let api = FakeSessionTransport()
        store.value = fixture(accessExpiry: 100)
        let manager = CloudSessionManager(store: store, transport: api, now: { 100 })
        try manager.restore()
        api.beforeRefresh = {
            do { _ = try await manager.accessToken(); XCTFail("Second refresh accepted") }
            catch { XCTAssertEqual(error as? SessionLifecycleError, .busy) }
            do { _ = try await manager.signOut(); XCTFail("Overlapping logout accepted") }
            catch { XCTAssertEqual(error as? SessionLifecycleError, .busy) }
        }
        _ = try await manager.accessToken()
        XCTAssertEqual(api.refreshCalls, 1)
        XCTAssertEqual(api.logoutCalls, 0)
    }
    @MainActor
    func testExpiredRefreshClearsSession() async throws {
        let store = MemorySessionStore()
        store.value = fixture(refreshExpiry: 100)
        let api = FakeSessionTransport()
        let manager = CloudSessionManager(store: store, transport: api, now: { 100 })
        try manager.restore()
        XCTAssertNil(store.value)
        XCTAssertFalse(manager.hasSession)
        do { _ = try await manager.accessToken(); XCTFail("Expired session accepted") }
        catch { XCTAssertEqual(error as? CloudError, .unauthenticated) }
        XCTAssertEqual(api.refreshCalls, 0)
    }
    @MainActor
    func testUnauthorizedRefreshDiscardsSession() async throws {
        let store = MemorySessionStore()
        store.value = fixture(accessExpiry: 99)
        let api = FakeSessionTransport()
        api.refreshError = .unauthenticated
        let manager = CloudSessionManager(store: store, transport: api, now: { 100 })
        try manager.restore()
        do { _ = try await manager.accessToken(); XCTFail("Revoked refresh accepted") }
        catch { XCTAssertEqual(error as? CloudError, .unauthenticated) }
        XCTAssertNil(store.value)
        XCTAssertFalse(manager.hasSession)
    }
    @MainActor
    func testPersistenceFailureNeverReturnsRotatedToken() async throws {
        let store = MemorySessionStore()
        store.value = fixture(accessExpiry: 99)
        let api = FakeSessionTransport()
        let manager = CloudSessionManager(store: store, transport: api, now: { 100 })
        try manager.restore()
        store.failSave = true
        do { _ = try await manager.accessToken(); XCTFail("Unpersisted token accepted") }
        catch { XCTAssertEqual(error as? SessionLifecycleError, .storageFailure) }
        XCTAssertNil(store.value)
        XCTAssertFalse(manager.hasSession)
    }
    @MainActor
    func testRemoteLogoutFailureIsExplicitlyLocalOnly() async throws {
        let store = MemorySessionStore()
        let api = FakeSessionTransport()
        let manager = CloudSessionManager(store: store, transport: api, now: { 100 })
        try manager.install(fixture())
        api.logoutError = .transport
        let result = try await manager.signOut()
        XCTAssertEqual(result, .localOnly)
        XCTAssertNil(store.value)
        XCTAssertFalse(manager.hasSession)
        XCTAssertEqual(api.logoutCalls, 1)
    }
    @MainActor
    func testSuccessfulLogoutClearsLocalSession() async throws {
        let store = MemorySessionStore()
        let api = FakeSessionTransport()
        let manager = CloudSessionManager(store: store, transport: api, now: { 100 })
        try manager.install(fixture())
        let result = try await manager.signOut()
        XCTAssertEqual(result, .revoked)
        XCTAssertNil(store.value)
        XCTAssertFalse(manager.hasSession)
    }
    @MainActor
    func testRefreshCannotExtendFixedLifetime() async throws {
        let store = MemorySessionStore()
        store.value = fixture(accessExpiry: 99)
        let api = FakeSessionTransport()
        api.response = CloudRefreshTokens(accessToken: api.response.accessToken,
            refreshToken: api.response.refreshToken, accessExpiresAtMs: 300, refreshExpiresAtMs: 2000)
        let manager = CloudSessionManager(store: store, transport: api, now: { 100 })
        try manager.restore()
        do { _ = try await manager.accessToken(); XCTFail("Extended lifetime accepted") }
        catch { XCTAssertEqual(error as? SessionLifecycleError, .invalidSession) }
        XCTAssertNil(store.value)
    }
}
