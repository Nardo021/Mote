# M2 native client contract

Native client contract now on mote-v2 `a836c1869b1633f46b9b1477520a347ad29c3a35`. No new authentication protocol, origin, migration, or deployment. Remote readiness is a separate document and does not enable the gateway.

## Joint flow

1. iPhone: Apple login. First join sends the optional 43-character invitation. An active member omits it and can sign in again.
2. iPhone: authenticated `POST /cloud/v1/pairings/start`. The response `pairingStart` is 43 characters and expires in at most five minutes.
3. The user types that code into Windows. It is not shortened to a numeric PIN, put in a URL, written to logs, or stored in Keychain or Credential Manager.
4. Windows: `POST /cloud/v1/pairings` includes `pairingStart` plus the existing device registration digests, then shows the QR and six-digit confirmation code.
5. iPhone scans the QR, previews, and approves with the matching code.
6. Windows opens the existing WSS device socket and accepts only lock.
7. iPhone sends one lock command. Offline, busy, timeout, and rate limit stay visible. The client does not automatically retry lock.

## Errors

- HTTP 401 ends the iPhone session as expired or revoked.
- HTTP 403 `beta_admission_required` asks for an invitation. It is not a successful login.
- HTTP 409 `pairing_unavailable` means the one-time authorization was not accepted. Windows does not send a second legacy request.
- HTTP 429 `error=rate_limited` is request quota. Command `status=busy` with HTTP 429 is a computer already handling a command. Clients must not treat those as the same outcome.
- Demo mode never calls these routes and cannot mark a Cloud pairing or lock as successful.

## Compatibility

macOS and Windows Self-host settings and credentials stay separate. The old Windows Cloud workerd integration test opts into `CloudPairingContract.LegacyFixture`. Production Cloud transport is native. A native failure does not fall back to Legacy Cloud or Self-host.
