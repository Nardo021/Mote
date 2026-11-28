# Private staging ingress — draft, not deployed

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
