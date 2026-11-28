# Mote iOS — Cloud-first bootstrap (P1)

Updated 2026-11-28. The previous personal-only iOS design is historical, not the current product.

## Implemented in the bootstrap

- Native SwiftUI Xcode project under `ios/Mote.xcodeproj`, scheme `MoteIOS`, proposed iOS 17 minimum; iPhone only.
- Debug-only, explicitly labeled local demo: Cloud-first entry, device list, simulated lock/Offline feedback, camera QR scanning/manual paste, preview and visual confirmation, and Advanced Self-host settings placeholder.
- Foundation API contract and typed HTTPS adapter for challenge, Apple identity submission, refresh/logout, devices, pairing preview/approve and lock. Reject redirects, unsafe origins, invalid QR envelope and misleading HTTP command statuses. No automatic command retry. D1 active device status is NOT presence.
- Secure session lifecycle and origin-scoped, device-only Keychain adapter. Rotation persists both tokens as one item; overlapping operations fail closed; local-only logout is distinct from confirmed remote revocation.
- Apple login coordinator validates a one-time server challenge, sends the original nonce to AuthenticationServices (the server hashes it), correlates callback state, consumes each attempt before submitting the JWT and only installs a session after server acceptance. Eight isolated tests use fake transport; no real Apple token is fabricated or accepted locally.
- Native SignInWithAppleButton view supports injected login/session restore/sign-out. Default HomeView has no configured login dependency, so real authentication remains disabled. The injected UI is not a completed device management flow.
- Swift Package tests and Xcode unsigned Debug/Release simulator build in CI. CI #57 passed all 13 then-existing Swift tests and Debug build; Release failed to find a simulator destination before compiling. Explicit simulator SDK selection and runtime diagnostics have been added; a fresh CI result is required.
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

The build identifier `com.nardo021.mote.ios.dev` is provisional, not a registered App Store identity. The coordinator and secure storage source exist but no trusted service origin, verified App ID/team, signing entitlement, live Apple exchange, real Keychain access on an iPhone, online presence, device removal/account deletion, Self-host transport or physical lock is verified. No private staging gate may ship in any binary.

Next: verify the actual Apple Developer App ID and Sign in with Apple capability; approve a private staging access method that requires no embedded operator secret; connect and test the real login composition on a signed iPhone. Server-side authorization-code exchange/revocation and complete device management remain release gates. Do not infer real login from simulated tests or unsigned builds.

## Historical reference

Previous personal-only iOS plan remains available in [mote-v2 docs/ios.md](https://github.com/Nardo021/Mote/blob/mote-v2/docs/ios.md). Its self-host scoped send_command token model remains useful for Advanced, but is not the default Cloud account flow.
