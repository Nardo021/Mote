# P2-W — Windows Cloud onboarding (2026-11-28)

Baseline: CI #76, c8d8204da97bbd3410d764af2f627ea82d29ef22. The deployed disabled Worker remains version fd5707c9-b0c6-4bb7-ad46-61d1216cec64. This change is client foundation only; not a new deployment or a default-mode switch.

## First slice

- Separate trusted HTTPS origin, fixed Cloud v1 routes, bounded JSON responses, 15-second operation deadline, no redirects/cookies or automatic application retry.
- Generate a fresh Cloud device UUID per pairing attempt, plus independent random 256-bit device credential and polling proof. Create submits SHA-256 digests, poll submits polling proof in body; QR matches iOS exact JSON contract. The display code is checked against server derivation.
- Save the approved identity and credential as one origin-scoped Credential Manager entry in me.yanze.mote/cloud/<origin SHA-256>. Read-back verification, no overwrite of a different or unreadable identity. Legacy Self-host TargetName and settings remain unchanged.
- No concrete service origin, staging gate, Access service token, internal secret, real native lock, QR renderer, WPF composition or real WSS handshake yet. The origin helper only defines WSS routing. Test fakes exercise the contract; CI is required.
- Pending proofs are saved/read back in the same origin-scoped Credential Manager item before displaying QR. Restart polls before resuming display or promoting approval. Terminal server rejection/expiry clears pending; network uncertainty preserves it. Approval replaces the pending item without intermediate deletion. Lost create response before QR exposure can leave an unclaimable ticket until expiry. Real Credential Manager crash behavior still needs hardware verification.
- POST /cloud/v1/pairings/:ticketId/cancel requires polling proof and atomically rejects only unexpired pending tickets; if approval wins, preserve approved identity. Owner-authorized revocation now has a D1 tombstone route (see below). The deployed disabled Worker does not yet contain cancellation. Do not enroll real devices; current app still uses Self-host.

## Next

Review recovery/cancellation and test failure boundaries, then wire explicit mode/identity separation into settings and agent composition. QR renderer, pairing display/poll UI, independent Cloud WSS transport (Bearer on upgrade and matching first frame), generation fencing, error states and workerd integration tests. No published service origin until protected HTTPS ingress is verified.

## Private ingress boundary

Proposed: a separate gateway Worker with a service binding to the unrouted Cloud Worker, authenticated tester admission (including native HTTP/WSS), server-side gate injection only; test rejecting spoofed/absent/expired operator auth and verify no bypass. The native tester authentication mechanism and gateway implementation remain undecided. No DNS/Access/Worker mutations in this PR.

## Device revocation and WSS foundation

- POST /cloud/v1/devices/:deviceId/revoke checks a currently valid owner access token inside the same D1 UPDATE; repeated revocation is idempotent, a different account gets 404, unauthenticated gets 401. The row is retained, so re-pairing cannot reuse the revoked UUID. Existing device admission and command checks reject revoked devices. Already transmitted commands cannot be recalled; eager DO disconnection, concurrent dispatch fencing and real workerd verification are still outstanding. An approved ticket is historical, not proof of current active status.
- CloudSocketPolicy constrains destination to the exact trusted WSS device URL. WebSocketTransport's internal Cloud constructor sends Bearer on upgrade, disables redirects/cookies using a dedicated SocketsHttpHandler, checks the first frame matches the same device credential, bounds incoming text to 8 KiB and maps Cloud close codes without trusting peer text. Legacy constructor unchanged in intended wire behavior. CloudAgentSession now composes the existing RelayClient and CommandProcessor via an explicit AgentHost factory; actual TLS and WPF production mode selection remain unverified.
- New regression cases use synthetic credentials. No real Cloud device, deployed route or service origin. Existing disabled deployment unchanged. CI pending.

## Agent session composition

- Explicit internal AgentHost.CreateCloudSession loads only an approved origin-scoped identity. CloudAgentSession uses an in-memory AppSettings projection (fixed Cloud UUID/origin, independent connection intent) and reuses RelayClient generation fencing, heartbeat, network/power transitions, retry and existing lock-only CommandProcessor. Re-read the approved identity on each connect and before a lock; never fall back to the legacy store or switch identity mid-session.
- Cloud RelayClient path chooses the exact Cloud WSS URI and handles terminal 401/404 upgrade classification. Late connection completion after invalidation closes the old transport. Existing legacy constructor and route remain unchanged.
- Tests use scripted transports and fake lock boundary for authenticated command/result, pre-auth rejection, suspend/resume, stale generation, removed identity, and terminal handshake. These are not TLS/workerd end-to-end tests.
- The internal factory is not called by default AgentHost startup. No user-facing Cloud mode or QR UI, persistent mode/connection intent, monitor subscription or mutually exclusive mode switch yet. Dispose the previous session before composing the next; no concurrent Cloud/Self-host runtime. The next slice must implement this production composition/UI before any real enrollment. No deployed changes.

## Desktop mode selection and startup

- Separate connection-mode.json contains only mode and Cloud connection intent; Self-host settings and credentials are untouched. Existing installations default Self-host. A new installation defaults Cloud only after a trusted app-controlled origin is configured. A malformed mode file blocks both, and explicitly selected Cloud without a configured origin stays unavailable (no fallback).
- AgentHost selects one factory for the process lifetime, with explicit next-launch selection instead of hot switching. Mode selector in WPF, Cloud status/connection button, and tray projection use the active mode; legacy controls are hidden and guarded when not in Self-host. The user must quit and reopen Mote to switch. No auto-relaunch or new executable.
- Current App startup intentionally has no trusted Cloud origin. Cloud button is unavailable, but an explicit persisted Cloud mode is blocked safely and can be recovered to Self-host. Cloud session monitor hooks exist for the future configured composition. Actual Cloud startup/pairing UI with an available trusted origin remains pending; no live service or user enrollment. CI pending.

## WPF QR onboarding

- QRCoder 1.9.0 pinned for local PNG rendering; quiet zones, monochrome, no external QR service or clipboard. Package restore, vulnerability/license check and actual iPhone scanning remain acceptance gates.
- Cloud host lazily composes independent identity/transport/coordinator plus network and power monitor factories; persisted pending attempt resumes before any new create. Explicit Start/resume displays QR and six-digit code after durable save; two-second polling while window visible; local expiry hides QR and polls server once. Hiding window clears displayed QR and stops polling without claiming cancellation. Cancel resolves server outcome and preserves approval if it won. Approved identity composes existing session with saved connection intent; no native UI is allowed to expose secrets other than the short-lived claim QR/code.
- Disconnect save failure pauses current session and displays persistence warning; durable preference may still be stale on restart. Trusted origin remains null in default application. Actual QR scan, live TLS, UI thread behavior and full Cloud integration remain unverified. No deployment.

## M2 native pairing start

Production Cloud create now requires the iPhone-issued 43-character `pairingStart` in the `POST /cloud/v1/pairings` body. The Settings field keeps it only until the request starts, then clears it. Credential Manager still stores the device credential, poll secret, and QR claim; it does not store the pairing start. QR, six-digit confirmation, poll, cancel, restart resume, and WSS lock-only behavior stay. A 409 does not retry and does not switch the request to the legacy body. `CloudPairingContract.LegacyFixture` is an explicit test constructor for the old integration harness. HTTP 429 is reported as rate limited, not command busy. Cloud setup failure still does not start Self-host.

## CI #83 review and real Windows client integration

CI #83 Windows: 190/192, both failures are the historical blanket PackageReference prohibition; all three new host tests passed. Replace the blanket assertion with an exact one-package QRCoder 1.9.0 allowlist; preserve no-service/no-elevation/single-file gates. CI restore audits direct and transitive dependencies with warnings-as-errors. The new Windows E2E step invokes the existing local workerd harness with --windows-client: synthetic account sessions, isolated Credential Manager target, loopback TLS reverse proxy, temporary pinned certificate only in the integration test handler, no certificate-store edits, gate server-side, real CloudPairingTransport/CloudAgentSession/WebSocketTransport and fake native lock. No iPhone or physical lock, no remote deployment. Run only on disposable Windows CI; normal legacy E2E filter stays intact. Pending new CI; actual result required.
