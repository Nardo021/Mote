# Private staging ingress — native beta decision

## 2026-11-28 — owner decision: no WARP / Cloudflare One Client

**Accepted product constraint:** Neither private testers nor public users are required to install Cloudflare One Client, enroll a device into Zero Trust, or configure a VPN. The earlier Access/WARP approach is superseded, not a pending task. The existing Access JWT gateway code and CI are historical implementation evidence, not acceptance of the replacement.

**Verified remote baseline:** CI #88 (a8c5a6d) deployed both disabled Workers. Backend version 61d4dfc6-701a-45c5-ae59-7ad2619778d8, gateway version d63e6623-645b-4139-a867-f5a2b35cc256. No routes, custom domains or previews. Existing Mote-specific Access app was created and org WARP session duration set to 24h with global WARP default false. No enrollment application or enrolled devices were found. Leave these existing settings and both disabled Workers intact until a separately approved transition; do not create enrollment rules or enable Access bypass.

## Replacement design (proposed, implementation and tests pending)

- Retain native Apple authentication, challenge/nonce binding, server-side account/device credentials, D1/DO isolation, exact HTTPS host and route/method allowlist, private Service Binding, server-only gate/internal secret, header stripping and direct 101 forwarding. Existing Access JWT is no longer a required client credential. No fixed beta secret, Access token, or API key in desktop/mobile bundles.
- Private beta admission is enforced by backend state, not by hidden URLs, client flags, email alone, or possession of an Apple ID. Use verified Apple issuer/audience/subject plus server-side tester membership. Proposed bootstrap: operator issues a short-lived single-use high-entropy invitation, stored as a hash with purpose, expiry and atomic consumption; redemption is coupled to verified Apple identity and account/session issuance. Never authorize by unverified email or store raw Apple tokens/invites.
- Separate pre-auth desktop pairing creation from authorized claim: proposed one-time, bounded-lifetime pairing-start authorization issued by an already admitted iOS account; desktop receives it through a deliberate beta-only user action, and only then creates the existing QR ticket. Keep QR secret, independent polling proof, device proof and visual confirmation; bind approval to the intended beta account. Reject replay, expiry, cross-account claims, and old unscoped pending tickets. The permanent public onboarding UX is a separate decision, not a requirement to type credentials routinely.
- Protect unauthenticated challenge/invitation/pairing entry points with bounded bodies, expiry, per-source plus global quotas, atomic rate enforcement, and fail-closed dependency errors before enabling a reachable host. Apply membership/revocation checks to sessions, pairing, device connections and lock admission; address existing sockets and dispatch races. No offline queue, unlock or arbitrary commands.
- Do not merely remove Access JWT checks and inject the gate for every request. Define a new native gateway/backend contract, tests and separate disabled deployment/transition script. Test missing/invalid/replayed invites, nonmember Apple identities, expired/revoked membership, rate limits, spoofed headers, native HTTP/real service-binding 101, cross-account/device proof, revocation and lock/offline boundaries. Existing CI #87/#88 does not prove native beta admission.
- Only after the replacement passes local/CI acceptance: independently review actual Cloudflare configuration, switch the dedicated hostname away from Access with separate authorization while backend/gateway are disabled; no other apps or organizational settings changed; verify disabled responses and absence of alternate ingress. Then separately approve controlled enablement and real iOS/Windows test. Public release remains blocked. The unused Mote Access app and organization session setting are cleanup candidates, not automatic deletions/rollback.

---

## Historical Access/WARP implementation (superseded)

The following original document is retained as historical evidence; its instructions to enroll WARP or run the first-deploy script are NOT current actions. Both Workers are now deployed disabled; never repeat the first-upgrade script.

2026-11-28. Base: Windows Cloud TLS E2E passed on CI #85 (207dfbd); remaining CI jobs must finish. No Cloudflare mutations in this PR.

## Decision

Use a separate hostname-level Access application for mote-staging.yanze.me, with the Cloudflare One Client (WARP) authenticated on the two explicitly enrolled test devices. This is private-beta-only infrastructure, not a requirement for public Mote. Worker-level Access currently rejects WebSocket upgrades (403), so do not use that policy type. Verify native WARP HTTP and WSS before enabling anything. No assumption that browser cookies reach URLSession or ClientWebSocket.

Official references:
- https://developers.cloudflare.com/workers/configuration/cloudflare-access/
- https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/
- https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
- https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/

Read-only account review: Zero Trust organization exists; no matching Mote Access app, gateway Worker or custom domain was found. Existing mote-cloud-staging and mote-rc unchanged. No organization-wide setting changes.

## Gateway implementation

- Default disabled, no routes/custom domains, workers.dev and previews disabled. Service binding points only to mote-cloud-staging.
- Exact hostname, HTTPS, route/method allowlist, no query, no cross-origin browser requests. Validate RS256 Access application JWT against fixed team issuer/JWKS and application AUD, expiry, issuance and nonempty subject. Keys fetched from configured team only, redirects denied, bounded response; no caching yet. No trust in a raw header or browser cookie alone. Exact tester identity authorization comes from dedicated Access app policy (no bypass/service-token policies).
- Forward only Mote app Authorization, content-type and upgrade headers; inject server gate after verification. Never send Access JWT, cookies, inbound gate, owner or internal secret downstream. Do not modify the downstream 101 response.
- Native application Bearer authentication remains separate; Access does not replace Apple account or device authorization. No Access service secret or gate in app builds.

## Enablement gates (not authorized/executed by this PR)

1. Review CI and gateway threat model; dry-run bundle. Verify exact Cloud Worker versions and D1 ledger, no public routes on either Worker. Establish least-privilege dedicated hostname Access app with approved testers only, session <=24h. Verify WARP enrollment and native Access assertion semantics; if native WSS is unsupported, HOLD rather than bypass or ship credentials. Do not change account-wide Access settings without separate approval.
2. Deploy gateway disabled, no route. Configure issuer and audience from that specific Access app; provision random gate in both Workers and internal secret only in Cloud Worker, out of band. Verify disabled endpoints and unauthenticated/expired/wrong aud/forged assertions cannot reach backend. Configure hostname only behind exact reviewed policy; verify no bypass using direct domains/previews/routes.
3. Enable only in isolated private beta after approval. Verify actual HTTP/WSS service binding upgrade, WARP disconnection/re-auth, unauthorized and two-account tests, no sensitive logs, no public routing or changes to personal relay. Session expiry/revocation on already-open sockets is NOT guaranteed by JWT check at upgrade; close/fence/reauth policy remains a blocker before public release. Disable gateway and backend on test failure.

## Known limits

Unit tests use signed synthetic JWT and mock service binding (not real Access, WARP or 101); no gateway bundle or live verification yet. WARP may require additional enrollment/client configuration and exact current claim shape must be validated. No user enrollment, DNS, policy, secrets or deployment performed.

## CI #86 and local service binding acceptance

CI #86: 8/10 jobs passed; Relay and Worker typecheck both failed because generated Workers TextDecoder options require ignoreBOM. Match the existing strict UTF-8 decoder contract. Gateway dry-run and previous Windows E2E passed. New isolated CI-only multi-Worker local harness uses Wrangler's service binding to the real Cloud Worker, a separately scoped test entrypoint that maps loopback to the synthetic canonical HTTPS origin and supplies an ephemeral RSA public JWKS, and real signed JWTs. It verifies missing/wrong audience/expired assertion and route denial, spoofed gate/internal headers, legitimate access, actual 101 upgrade, D1 tenant admission, device auth/heartbeat, command/result, account isolation and offline denial. No external key fetch, real Access, WARP, real TLS at gateway, native Apple login or remote mutation. Only emit CLOUD_GATEWAY_SERVICE_BINDING_PASS after the tests run successfully. The CI fixture must never be deployed or included in a production config. Current CI pending.


## Guarded disabled stack upgrade (operator-only)

CI #87 (7582ee2) 10/10 passed, including CLOUD_GATEWAY_SERVICE_BINDING_PASS and Windows local E2E. The original remote backend is still disabled and predates the new cancellation/revocation routes. Never reuse the first-deploy-only script. The new deploy-disabled-private-stack.mjs performs an exact successful CI/checkout/job/marker check, remote D1 schema/ledger and pinned backend deployment/version/DO namespace verification, full account zone route enumeration, both disabled config dry runs, then (only with explicit apply confirmation) updates the backend and creates the disabled gateway. No new D1 migration, no secrets, no DNS, no Access app or settings changes. It checks namespace identity after backend upgrade and refuses to overwrite an existing gateway. Partial apply is not transactional: stop and inspect rather than rerun or blindly roll back. Operator needs Worker script write only for apply, read permissions for Worker settings/deployments/domains, D1 and all account zone routes, plus authenticated gh.

Required local environment (set from the independently checked account and current deployment; do not paste secrets in chat):
- CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, MOTE_CLOUD_STAGING_DB_ID
- MOTE_STAGING_D1_CONFIRM=mote-cloud-staging, APPLE_CLIENT_ID=me.yanze.mote.ios
- MOTE_EXPECTED_STAGING_DEPLOYMENT_ID=8a4c7f72-598b-4586-843f-dffba1ee94fd
- MOTE_EXPECTED_STAGING_VERSION_ID=fd5707c9-b0c6-4bb7-ad46-61d1216cec64
- MOTE_EXPECTED_STAGING_DO_ID=dc642ae541be41458f0baa3c009417a3
- MOTE_PRIVATE_STACK_CONFIRM=UPDATE_DISABLED_BACKEND_AND_CREATE_DISABLED_GATEWAY (only for separately approved apply)

From a clean detached worktree of the exact new successful CI revision: npm ci; npm ci --prefix relay; node cloud/scripts/deploy-disabled-private-stack.mjs <run-id>. Require PRIVATE_STACK_DRY_RUN_PASS. After reviewed authorization only, repeat with --apply. Require PRIVATE_STACK_DISABLED_DEPLOY_PASS and independently check both Workers, active versions, bindings, no ingress, old personal relay unchanged. Do not use the previous CI #87 run ID for the new script commit. No live apply or actual operator dry-run has yet occurred. Offline config check added to CI; actual API response shape and operator permissions may require correction after dry-run.

Access/WARP remains an independently authorized configuration step. Both Workers must remain disabled after this phase. No client origin is enabled.