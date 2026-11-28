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
- CloudSocketPolicy constrains destination to the exact trusted WSS device URL. WebSocketTransport's internal Cloud constructor sends Bearer on upgrade, disables redirects/cookies using a dedicated SocketsHttpHandler, checks the first frame matches the same device credential, bounds incoming text to 8 KiB and maps Cloud close codes without trusting peer text. Legacy constructor unchanged in intended wire behavior. This is not yet wired into RelayClient/AgentHost, and actual TLS handshake, reconnect classification and mode composition are not verified.
- New regression cases use synthetic credentials. No real Cloud device, deployed route or service origin. Existing disabled deployment unchanged. CI pending.
