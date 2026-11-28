# Apple identity namespace migration — 2026-11-28

Owner decision: use the reverse-DNS namespace `me.yanze` for future app projects. Mote iOS is `me.yanze.mote.ios`, macOS is `me.yanze.mote`, macOS tests are `me.yanze.mote.tests`. Apple registration and signing remain unverified. The Windows Credential Manager target remains unchanged for installed Windows users; no public protocol or Cloudflare resource renaming.

## macOS migration

- Keychain: canonical service wins; historical `com.nardo021.mote` then placeholder `com.example.mote` are legacy-only. A read error propagates rather than silently taking a potentially wrong older credential. Existing copy/read-back/delete semantics apply. Explicit user credential deletion removes exact known old items before the current item to prevent resurrection; errors are surfaced.
- Preferences: copy only missing values from the latest existing prior domain, once. Preserve device ID, display name, connection intent, relay URL. Do not merge older cleared fields, remove old preference files, or change Relay ownership.
- Different signing identifiers can require new Keychain authorization, Accessibility permission, and login-item registration. Do not grant these automatically or loosen ACL. Quit old app and disable its login item before starting the new build; do not run both simultaneously. If migration fails use the existing explicit credential recovery flow. Keep a recoverable old build; successful credential migration may remove the old item's copy, so rollback may require re-pairing.
- Existing Apple signing identities are not evidence of access to the new App ID. Do not ship the migration or notarized artifacts until actual signed Mac upgrade/recovery/restart and iPhone signing are checked.

## Validation

CI covers bundle identities, ordered in-memory Keychain fixtures, canonical precedence, copy verification and preferences. It does not prove old signed Keychain access or TCC behavior. On the actual Mac, first note device ID and relay configuration (never copy credential plaintext into a log). Quit the old app, turn off its login item, install new signed build, authorize Keychain access if prompted, compare device ID and settings, re-enable Accessibility/Login Item as required, verify connection and manual lock, relaunch and test clearing credentials on a disposable fixture. Do not test destructive cleanup on the only working credential without a recovery method.
