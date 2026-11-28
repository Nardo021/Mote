# P0 integration review — 2026-11-28

Status: review in progress; no merge, cloud deployment, or production access authorized by this document.

## Reviewed baseline

P0C3C head `4bf132f3b943a1d972f64b1425257fad0d7098f8`, CI #50 (9/9 green), 73 commits ahead and 0 behind mote-v2 as checked on 2026-11-28. PRs #2–#8 are a stack; #1 is the separate historical plan. The cumulative diff contains Cloud API, tests, config, docs and build changes, not desktop agent or personal Worker source changes.

## Findings addressed in this review

- Timing-safe private gate comparison used JavaScript string length rather than UTF-8 byte length: same-character-count non-ASCII input could throw before the handler's exception boundary. Compare byte lengths first. Regression: wrong multibyte gate returns 503.
- Request JSON was read in full before checking its actual size. Bound streaming reads to 16 KiB, validate UTF-8, reject oversized input and malformed JSON.
- First DO owner binding could reinitialize the in-memory realtime hub when concurrent requests passed the outer check. Recheck inside the input gate before initialization.
- Commands could use a stale/superseded socket after an awaited D1 read and before the next alarm. Recheck mapped socket and heartbeat; reject stale authentication before accepting the first frame.

## P0C3D admission hardening

- Cloud WebSocket upgrade now requires a device Bearer credential, verified in D1 before resolving the tenant key and again inside the DO before owner binding. First Protocol v1 frame must match the upgrade credential hash. Credentials are not accepted in query parameters or persisted in plaintext; an authenticated socket still rechecks D1. Existing personal Relay is unchanged.
- Regression coverage: missing/wrong upgrade credential cannot enter a tenant; forged routing headers are replaced; rotated credentials cannot substitute the first frame; late/closed authentication and exact expiry boundary fail closed. Local workerd test now requires the header and covers the two rejection cases. New CI is required.

## Remaining blockers (not resolved by this review)

- Auth/session/ownership checks are distributed across D1 and DO: revocation is not an atomic fencing protocol. Add immediate owner-scoped device revoke/disconnect, account deletion and session lifecycle; verify races and forced DO hibernation/restart in real Cloudflare.
- Public admission, rate/connection quotas, request/response idempotency and cost tests are not ready. Current staging gate must never be bundled in iOS/desktop. No live public device presence endpoint; D1 device status active means registered, not online.
- Sign in with Apple genuine token, authorization-code handling/revocation and App ID/entitlements must be verified; no actual iOS device in this CI. No real Cloud Worker or DO deployed. No physical locks through Cloud.
- Run dependency/security review before merge or activation. CI/npm audit notices are not a complete supply-chain audit.
- P1 UI may start independently against a mock transport; no production origin, gate, or Apple identity is assumed.

## Integration sequence

Review this branch and CI; then review #2 → #3 → #4 → #5 → #6 → #7 → #8 (and review fixes), or use a single reviewed cumulative integration PR to mote-v2. Do not merge stacked PRs out of order or merge to main. No merge in this task. Preserve the legacy Worker and production deploy workflow. The next milestone is a native client and an operator-reviewed isolated disabled staging deployment, not additional speculative P0 subdivisions.
