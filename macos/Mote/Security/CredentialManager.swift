import Foundation

actor CredentialManager {
    static let account = AppIdentity.keychainAccount

    private let store: any KeychainStoring
    private let legacyStores: [any KeychainStoring]

    init(store: any KeychainStoring, legacyStore: (any KeychainStoring)? = nil) {
        self.store = store
        self.legacyStores = legacyStore.map { [$0] } ?? []
    }

    init(store: any KeychainStoring, legacyStores: [any KeychainStoring]) {
        self.store = store
        self.legacyStores = legacyStores
    }

    static func live() -> CredentialManager {
        CredentialManager(
            store: KeychainStore(service: AppIdentity.keychainService),
            legacyStores: AppIdentity.legacyKeychainServices.map { KeychainStore(service: $0) as any KeychainStoring }
        )
    }

    func load() throws -> String? {
        if let canonical = try readCredential(from: store) {
            return canonical
        }
        // Newest former identity first. A read error (e.g. ACL denial) is
        // not "missing": propagate it rather than choosing an older secret.
        for legacyStore in legacyStores {
            if let legacy = try readCredential(from: legacyStore) {
                return try migrateLegacyCredential(legacy, from: legacyStore)
            }
        }
        return nil
    }

    func save(_ credential: String) throws {
        let trimmed = credential.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            try delete()
            return
        }
        guard let data = trimmed.data(using: .utf8) else {
            throw KeychainStore.StoreError.invalidItem
        }
        try store.save(data, account: Self.account)
        MoteLog.security.info("Device credential saved")
    }

    func delete() throws {
        // Explicit credential removal covers the exact known historical items
        // too, otherwise a subsequent load could resurrect a stale credential.
        // Clear historical items first; an ACL failure must be reported.
        for legacyStore in legacyStores.reversed() {
            try legacyStore.delete(account: Self.account)
        }
        try store.delete(account: Self.account)
        MoteLog.security.info("Device credential deleted")
    }

    func exists() -> Bool {
        store.exists(account: Self.account)
    }

    #if DEBUG
    func debugFallbackFromEnvironment() -> String? {
        guard let value = ProcessInfo.processInfo.environment[RelayDefaults.environmentCredentialKey] else {
            return nil
        }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
    #endif

    /// One-way copy onto the canonical service. The legacy item is removed only
    /// after the new item reads back as the same credential. A failed write or
    /// a failed verify leaves the legacy item in place.
    private func migrateLegacyCredential(_ legacy: String, from legacyStore: any KeychainStoring) throws -> String {
        guard let data = legacy.data(using: .utf8) else {
            throw KeychainStore.StoreError.invalidItem
        }
        do {
            try store.save(data, account: Self.account)
        } catch {
            MoteLog.security.error("Credential migration save failed; legacy item kept")
            return legacy
        }

        let saved: String?
        do {
            saved = try readCredential(from: store)
        } catch {
            try? store.delete(account: Self.account)
            MoteLog.security.error("Credential migration verify failed; legacy item kept")
            return legacy
        }
        guard saved == legacy else {
            try? store.delete(account: Self.account)
            MoteLog.security.error("Credential migration verify failed; legacy item kept")
            return legacy
        }

        do {
            try legacyStore.delete(account: Self.account)
            MoteLog.security.info("Migrated device credential to canonical keychain identity")
        } catch {
            MoteLog.security.error("Credential migration copied but legacy delete failed")
        }
        return legacy
    }

    private func readCredential(from store: any KeychainStoring) throws -> String? {
        guard let data = try store.read(account: Self.account) else {
            return nil
        }
        guard let credential = String(data: data, encoding: .utf8) else {
            throw KeychainStore.StoreError.invalidItem
        }
        let trimmed = credential.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}
