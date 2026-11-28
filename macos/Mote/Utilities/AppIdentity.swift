import Foundation

/// Canonical identity uses the developer-owned me.yanze namespace.
/// Previous production and placeholder identifiers are legacy migration inputs only.
enum AppIdentity {
    static let bundleID = "me.yanze.mote"
    static let previousBundleID = "com.nardo021.mote"
    static let legacyBundleID = "com.example.mote"
    static let legacyBundleIDs = [previousBundleID, legacyBundleID]
    static let keychainService = bundleID
    static let legacyKeychainServices = legacyBundleIDs
    static let keychainAccount = "device_connection"
    static let logSubsystem = bundleID
}
