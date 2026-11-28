# Mote Roadmap v4 — milestone gates and CI budget (2026-11-29)

## Current evidence

PR #12 stays draft, based on PR #11 head 207dfbd. CI 46145840747 (NB3C) full 10/10, Relay 200/200, CLI 4/4, both candidate bundles. NB3D-R1 CI 46147493487 emitted NATIVE_BETA_LOCAL_FLOW_PASS (actual local D1/DO/service-binding 101, synthetic Apple and lock result). Quota marker absent: assertion "Source limit must deny"; do not assume a cause without status distribution and window evidence. No remote changes; disabled CI #88 stack is historical deployed baseline. No physical lock or real Apple/edge proof.

## Four delivery milestones (old phase IDs remain evidence references)

1. **M1 — Native beta foundation:** close remaining NB3D/NB3E together: diagnose quota integration, global multi-source limit, persistence/restart, dependency failure, revocation/dispatch races and existing socket resource limits. Preserve all legacy/native tests; independently review; full exact-head CI before acceptance. NB1–NB3C already verified at their respective historical heads, not repeated phases.
2. **M2 — Windows+iPhone private beta:** NB4/P1/P2-W/P3A. Separately authorize disabled migration/deployment, source provenance/WAF/no bypass, pinned origin and operator issuance. Implement native client contract in parallel, real Apple login/QR/lock and offline/negative/credential recovery tests. Full CI plus real-device/remote evidence; no WARP/One Client. No enablement merely because CI succeeds.
3. **M3 — macOS + hardened beta:** P2-M/P3B. Same native contract, credential migration, two real users, session/device/account deletion and Apple revocation, restarts/hibernation, load/budget/abuse, self-host isolation. Full CI and actual beta evidence.
4. **M4 — Release:** P4/P5. Signed Windows/macOS packages and upgrades, notarization, App Store approval, privacy/support, free Cloud budget and Advanced Self-host docs, user-independent first lock. Public release remains BLOCKED.

## CI policy

Develop in meaningful batches, not one phase per function. Local/Cursor tests and typecheck before pushing; commit once per coherent repair or feature batch. Use one draft PR for M1, no autonomous merge. For the exact owner PR #12 and pinned base only, with approved cloud-only cumulative diff, default to three jobs: Repository consistency (including policy tests), Relay / Protocol (all unit tests, CLI, four compiler configs), Cloud staging (all dry runs, legacy and native real local integration). Other seven jobs skipped intentionally, not PASS. Unknown paths/PR/base/fork/diff error, non-draft PR, main/mote-v2 pushes, ready-for-review and manual runs use full original ten jobs. Optional ci:full label on PR #12 triggers full on label event and subsequent pushes; workflow_dispatch availability depends on default branch. Do not mark ready, merge, add labels, deploy or change branch protection without applicable authorization. Skipped jobs do not constitute full evidence; existing exact ten-successful-jobs deployment preflight is unchanged, main push deploy trigger unchanged. Full CI on milestone and before merge/release/remote operation. Do not infer branch protection from workflow; review repository settings before relying on automatic enforcement.

Historical sample CI 46145840747: 10.92 unweighted job minutes, retained jobs 1.17, estimated 89% raw runner-time reduction per eligible iteration (not billing; runtime varies, new tests add time). No cancellation of completed runs or change to past evidence. Actual savings require scoped run job logs.

M1 next: diagnose quota outcome distribution (200/429/503 and window bounds) rather than weaken assertions; combine fixes with remaining M1 work where coherent. No more full-platform run per tiny server-side fix.
