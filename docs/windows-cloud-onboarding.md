# P2-W — Windows Cloud onboarding (2026-11-28)

Baseline: CI #76, c8d8204da97bbd3410d764af2f627ea82d29ef22. The deployed disabled Worker remains version fd5707c9-b0c6-4bb7-ad46-61d1216cec64. This change is client foundation only; not a new deployment or a default-mode switch.

## First slice

- Separate trusted HTTPS origin, fixed Cloud v1 routes, bounded JSON responses, 15-second operation deadline, no redirects/cookies or automatic application retry.
- Generate a fresh Cloud device UUID per pairing attempt, plus independent random 256-bit device credential and polling proof. Create submits SHA-256 digests, poll submits polling proof in body; QR matches iOS exact JSON contract. The display code is checked against server derivation.
- Save the approved identity and credential as one origin-scoped Credential Manager entry in me.yanze.mote/cloud/<origin SHA-256>. Read-back verification, no overwrite of a different or unreadable identity. Legacy Self-host TargetName and settings remain unchanged.
- No concrete service origin, staging gate, Access service token, internal secret, real native lock, QR renderer, WPF composition or real WSS handshake yet. The origin helper only defines WSS routing. Test fakes exercise the contract; CI is required.
- Pending proof is in memory only. On process exit or uncertain create/approval, the server ticket/device can outlive the client; do not automatically re-pair an existing device or claim cancel/revoke. The next implementation must add crash recovery and server-side authenticated cancel/removal before wiring this to the UI. Do not use the current coordinator for actual enrollment. The existing app still starts in its unchanged Self-host mode.

## Next

Wire explicit mode/identity separation into settings and agent composition only after reviewed crash recovery semantics. QR renderer, pairing display/poll UI, independent Cloud WSS transport (Bearer on upgrade and matching first frame), generation fencing, error states and workerd integration tests. No published service origin until protected HTTPS ingress is verified.

## Private ingress boundary

Proposed: a separate gateway Worker with a service binding to the unrouted Cloud Worker, authenticated tester admission (including native HTTP/WSS), server-side gate injection only; test rejecting spoofed/absent/expired operator auth and verify no bypass. The native tester authentication mechanism and gateway implementation remain undecided. No DNS/Access/Worker mutations in this PR.
