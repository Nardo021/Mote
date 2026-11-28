# Mote iOS — Cloud-first bootstrap (P1)

Updated 2026-11-28. The previous personal-only iOS design is historical, not the current product.

## Implemented in the bootstrap

- Native SwiftUI Xcode project under `ios/Mote.xcodeproj`, scheme `MoteIOS`, proposed iOS 17 minimum; iPhone only.
- Debug-only, explicitly labeled local demo: Cloud-first entry, device list, simulated lock/Offline feedback, camera QR scanning/manual paste, preview and visual confirmation, and Advanced Self-host settings placeholder.
- Foundation API contract and typed HTTPS adapter for challenge, Apple identity submission, refresh/logout, devices, pairing preview/approve and lock. Reject redirects, unsafe origins, invalid QR envelope and misleading HTTP command statuses. No automatic command retry. D1 active device status is NOT presence.
- Swift Package tests and Xcode unsigned Debug/Release simulator build in CI.
- App source does not contain a real service origin, private staging gate, operator secret, or fake Apple identity. Demo UI is unavailable in Release. Real sign-in is intentionally disabled until deployment and Apple identity are verified.

## Run

Open `ios/Mote.xcodeproj` in Xcode; select MoteIOS and an iPhone simulator. Debug → Explore demo. Demo uses no network and never locks a real device.

```sh
swift test --package-path ios
xcodebuild build -project ios/Mote.xcodeproj -scheme MoteIOS -configuration Debug -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO
```

## Proposed QR contract (coordinate with desktop P2 before finalizing)

JSON exactly: type = mote-cloud-pairing, version = 1, ticketId = lowercase UUID, claimSecret = 32–128 ASCII base64url characters. No URL/host/extra fields; service origin is trusted configuration only. Claim is short-lived, never logged. Phone must inspect preview and enter matching six-digit code from desktop. The six-digit value alone is not an authentication credential.

## Release blockers / next

The build identifier `com.nardo021.mote.ios.dev` is a provisional development identifier, not a registered App Store identity. No Team ID, signing capability, live Sign in with Apple flow, Keychain persistence, real service access, real online presence endpoint, device removal/account deletion, Self-host transport or physical lock is implemented/verified by this bootstrap. The typed Cloud API adapter is not yet wired into the UI. Do not ship the private staging gate inside any binary. Design authenticated private testing with operator-held access before live integration.

Next: confirm Apple Developer account and real Bundle ID/capability, implement SIWA challenge/nonce flow, secure Keychain session rotation and logout; then connect to protected staging using a reviewed access method and add a real presence/revocation API. Independent real iPhone and macOS/Windows E2E required before P1/P3 completion.

## Historical reference

Previous personal-only iOS plan remains available in [mote-v2 docs/ios.md](https://github.com/Nardo021/Mote/blob/mote-v2/docs/ios.md). Its self-host scoped send_command token model remains useful for Advanced, but is not the default Cloud account flow.
