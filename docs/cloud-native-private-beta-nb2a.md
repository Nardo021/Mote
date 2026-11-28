# NB2A — candidate native beta Apple / session identity

2026-11-28. NB1 Relay CI: 174/174 tests (5/5 new NB1), Worker and staging bundle green; other platform jobs not yet verified when this slice began.

The native identity repository is connected to the existing signed Apple challenge flow only through a code-selected test factory option. The deployed default handler and Access gateway behavior are unchanged. Native identity-only mode rejects every route except health, Apple challenge/login, session refresh/logout and me. No pairing, device or command path can fall through to the legacy handler in this mode. No configuration/header enables the candidate.

After verifying Apple JWT and consuming the challenge, admission is required. Conditional account INSERT SELECT and session INSERT SELECT each recheck membership at the write, and native sessions are tagged with the exact invitation digest. Session expiry is clamped to membership expiry. Access, rotation and logout predicates recheck active account, membership, session, digest binding and expiry. Old untagged sessions are rejected even for an admitted account. An interrupted login may leave consumed membership and/or account, not a usable session without admission; the verified same subject can retry with a fresh challenge. This is not a single transaction across challenge, redemption, account and session; real D1 race testing remains required. No invite redemption endpoint, no operator provisioning command, no raw secrets stored.

The existing candidate migration remains OUTSIDE the active migration directory. Added beta_invitation_hash to candidate session schema. Signed synthetic Apple JWT + SQLite candidate handler tests cover missing invite, wrong nonce, replay, cross-subject, known member sign-in, old session rejection, route denial, expiry, refresh, logout and revocation. Actual CI results pending.

NB2B: operator provisioning plus device/command/DO membership checks, and guarded approval/pairing start. NB3: source/global quotas, gateway-native path and real service binding/101, revocation races. Do not deploy or remove Access gate yet.
