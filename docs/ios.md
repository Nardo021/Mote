# Mote iOS — Cloud-first bootstrap (P1)

Updated 2026-11-28. The previous personal-only iOS design is historical, not the current product.

## Implemented in the bootstrap

- Native SwiftUI Xcode project under `ios/Mote.xcodeproj`, scheme `MoteIOS`, proposed iOS 17 minimum; iPhone only.
- Debug-only, explicitly labeled local demo: Cloud-first entry, device list, simulated lock/Offline feedback, camera QR scanning/manual paste, preview and visual confirmation, and Advanced Self-host settings placeholder.
- Foundation API contract and typed HTTPS adapter for challenge, Apple identity submission, refresh/logout, devices, pairing preview/approve and lock. Reject redirects, unsafe origins, invalid QR envelope and misleading HTTP command statuses. No automatic command retry. D1 active device status is NOT presence.
- Secure session lifecycle and origin-scoped, device-only Keychain adapter. Rotation persists both tokens as one item; overlapping operations fail closed; local-only logout is distinct from confirmed remote revocation.
- Apple login coordinator validates a one-time server challenge, sends the original nonce to AuthenticationServices (the server hashes it), correlates callback state, consumes each attempt before submitting the JWT and only installs a session after server acceptance. Eight isolated tests use fake transport; no real Apple token is fabricated or accepted locally.
- Native SignInWithAppleButton view supports injected login/session restore/sign-out. Default HomeView has no configured login dependency and no service origin, so real authentication stays disabled until a trusted origin is injected. Debug demo remains a separate local flow and cannot approve a real computer or report a Cloud success.
- Swift Package tests and Xcode unsigned Debug/Release simulator build in CI. CI #57 passed all 13 then-existing Swift tests and Debug build; Release failed to find a simulator destination before compiling. Explicit simulator SDK selection and runtime diagnostics have been added; a fresh CI result is required.
- App source does not contain a real service origin, private staging gate, operator secret, or fake Apple identity. Demo UI is unavailable in Release. Real sign-in is intentionally disabled until deployment and Apple identity are verified.

## Run

Open `ios/Mote.xcodeproj` in Xcode; select MoteIOS and an iPhone simulator. Debug → Explore demo. Demo uses no network and never locks a real device.

```sh
swift test --package-path ios
xcodebuild build -project ios/Mote.xcodeproj -scheme MoteIOS -configuration Debug -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO
```

## M2 native client contract

Optional 43-character invitation is sent only on `POST /cloud/v1/auth/apple` and is not written to the Keychain. An already admitted member omits it. Authenticated `POST /cloud/v1/pairings/start` returns the 43-character `pairingStart` for the user to type into Windows. The iPhone shows it in memory only: no Keychain, URL, or shortened PIN. Device list, QR preview, confirmation, one lock request, revoke, and logout use the existing Cloud routes. HTTP 429 `error=rate_limited` is not command `status=busy`. A failed lock is not automatically retried. Session refresh, expiry, revocation, and offline stay explicit errors or lock outcomes.

## Proposed QR contract (coordinate with desktop P2 before finalizing)

JSON exactly: type = mote-cloud-pairing, version = 1, ticketId = lowercase UUID, claimSecret = 32–128 ASCII base64url characters. No URL/host/extra fields; service origin is trusted configuration only. Claim is short-lived, never logged. Phone must inspect preview and enter matching six-digit code from desktop. The six-digit value alone is not an authentication credential.

## Signing and first real device — operator handoff

The current Xcode target has `Mote/Mote.entitlements` with the native Sign in with Apple entitlement and both build configurations reference it. This prepares signing but does not establish that Apple's registered App ID or provisioning profile has this capability.

1. In [Apple Developer Identifiers](https://developer.apple.com/account/resources/identifiers/list), register an explicit iOS App ID or confirm an existing one. Canonical Bundle ID selected by the owner: `me.yanze.mote.ios`; owner reported registration complete on 2026-11-28; Apple portal and signed device evidence are not independently verified. Mac canonical ID is `me.yanze.mote` with legacy migration support.
2. Enable Sign in with Apple and configure it as the primary App ID if this is a standalone new app. Do not create a web Services ID just for this native flow.
3. In Xcode, select the MoteIOS target, Signing & Capabilities, select the paid Developer team, use the exact registered Bundle ID, and let automatic signing obtain a development profile. Confirm Sign in with Apple is enabled. Do not commit certificates, profiles, private keys or personal account credentials.
4. Build and run on a trusted iPhone. Default HomeView is still fail-closed: the Apple login UI dependency is not composed with a real Cloud origin. The first signed build is a device/signing check only, not a successful login.
5. Provide only the registered Bundle ID and capability/signing success status to the project. The Worker must use that exact ID as APPLE_CLIENT_ID. Never publish a staging gate or embed it in the app.

Apple references: [Register an App ID](https://developer.apple.com/help/account/identifiers/register-an-app-id), [Enable app capabilities](https://developer.apple.com/help/account/identifiers/enable-app-capabilities/).

## Private Staging boundary

The isolated Cloud Worker has not been deployed. Its example and CI configuration explicitly disable both workers.dev and Version URLs (preview_urls), with the service disabled by default. Before any real device login, review admission/revocation/rate controls and choose an operator-controlled private HTTPS access path that injects the gate server-side after authenticating each tester; no gate in client configuration or distribution. This is a design requirement, not an implemented gateway. Verify routes, bindings and real Apple audience before activation. No change to mote-rc.

## CI evidence and remaining gates

CI #70 passed all 10 jobs on the me.yanze identity migration, including iOS tests and simulator builds and macOS CI. The staging configuration and preflight now require the exact owner-confirmed native audience `me.yanze.mote.ios` and match both iOS Xcode configurations. No signed iPhone build, live Apple exchange, production origin, device presence, account removal, Apple authorization-code revocation, Self-host transport or physical lock has been verified.

## Historical reference

Previous personal-only iOS plan remains available in [mote-v2 docs/ios.md](https://github.com/Nardo021/Mote/blob/mote-v2/docs/ios.md). Its self-host scoped send_command token model remains useful for Advanced, but is not the default Cloud account flow.
