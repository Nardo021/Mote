# M2 remote readiness

Local preparation from mote-v2 `a836c1869b1633f46b9b1477520a347ad29c3a35`. Nothing in this document creates a Cloudflare resource, changes a GitHub ruleset, enables Native Gateway, configures a public origin, or issues an invitation.

## Deployment evidence

Current CI calls `.github/workflows/build-windows-release.yml` with `mode: test` and `run_tests: false`. That reusable workflow therefore skips exactly three named steps: `Refuse an unsigned official build`, `Test`, and `Upload production artifact`. `cloud/scripts/ci-evidence.mjs` accepts those three skips only for the job `Windows Release Artifact / Windows release artifact`, only when the trusted `ci.yml` still has those inputs, and only when the CI run event is `push` or `pull_request`. The Windows job's own `Test` step must succeed. Every other named step must succeed, all ten jobs must succeed, workflow bytes must equal `refs/heads/main`, and the deploy script bytes must equal the copy on that same main ref. A skipped Publish step, a skipped Windows test, or a global skip still fails closed.

## Disabled Native stack

Use `cloud/wrangler.native.staging.example.jsonc` and `cloud/wrangler.native-gateway.staging.example.jsonc` with `cloud/scripts/deploy-disabled-native-stack.mjs`. Do not point the old Access script `deploy-disabled-private-stack.mjs` at Native. `--apply` is rejected.

Isolation, checked offline and by `wrangler deploy --dry-run`:

| Binding | Native | Kept separate |
| --- | --- | --- |
| Worker | `mote-cloud-native-staging` and `mote-cloud-native-gateway` | Legacy `mote-cloud-staging`, Access gateway `mote-cloud-staging-gateway`, personal `mote-rc`, root `mote` |
| D1 | `CLOUD_DB` names the existing `mote-cloud-staging` ledger, with sentinel id `00000000-0000-4000-8000-0000000000d1` and `migrations_dir` `migrations` | Active ledger stays `0001`–`0003`. `0004_native_beta_admission.sql` stays in `cloud/pending-migrations` |
| Durable Object | Backend `NativeBetaCloudTenant`; gateway `NativeBetaQuota` | Legacy class remains `MoteCloudTenant` |
| Service | `MOTE_NATIVE_CLOUD` targets only `mote-cloud-native-staging` | No binding to the Legacy worker or `mote-rc` |
| Secret | Not present in either config | `MOTE_CLOUD_STAGING_GATE`, `MOTE_CLOUD_INTERNAL_SECRET`, and `MOTE_NATIVE_QUOTA_KEY` stay out of Git and out of these files |
| Ingress | `workers_dev` false, `preview_urls` false, no route, flag false, host `native-staging.invalid` | No public hostname is configured |

The sentinel D1 id is not the live database. A later authorized dry-run must substitute the existing staging database id explicitly and still must not apply `0004`.

## Before migration 0004

Do not apply `0004` until all of these have happened, in order:

1. Stop Legacy ingress. The Legacy worker and Access gateway stay disabled, with no workers.dev, preview URL, custom domain, or zone route.
2. Drain in-flight Legacy requests and existing device sockets. No old binary may open the database during the migration.
3. Back up the staging D1 database and read the backup back before changing it.
4. Apply only `0004_native_beta_admission.sql` to that backup-verified database. Leave the file in `pending-migrations` until that command is separately authorized.
5. On any failure, restore the backup, keep Legacy ingress disabled, and do not enable the Native gateway.

`--apply` prints these gates and exits non-zero. This script does not perform them.

## Main trust bootstrap

`c5df1da302324e137a21e1d5c9583e122cf95c3d` is an ancestor of the candidate. The range is 170 commits and 400 files (`+34528/-6358`). It includes the v2 relay, dashboard, Windows, iOS, macOS, and cloud work. It is not a cloud-only patch.

Checked on 2026-11-30: GitHub branch protection for `main` returns HTTP 404, and the repository rulesets list is empty. Those facts are not a protection design. No ruleset was edited.

The candidate's `deploy-cloudflare.yml` is still live on a future main push. After CI succeeds for a push to `main`, and if `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` exist, it runs `npx wrangler deploy` from the repository root. That root `wrangler.jsonc` deploys worker `mote` from `relay/src/worker/index.ts` with `workers_dev: true`. It does not deploy the Native staging configs, but a main promotion would still publish the changed relay worker automatically.

Required before any main promotion, each as its own authorization:

1. Add a main ruleset that requires the ten CI job names, rejects a skipped job, requires a review, and blocks force pushes. Do not treat the current 404 as protection.
2. Change `deploy-cloudflare.yml` so a successful main CI run does not deploy. Deployment of worker `mote` should wait for a separate protected `workflow_dispatch`. Do not add the Native configs to that workflow.
3. Keep deployment evidence anchored to `refs/heads/main`. Until these workflow bytes and the deploy script are on that ref, preflight fails closed. Do not special-case the candidate SHA.
4. Run the deploy script only from a clean checkout of that protected main. Native deployment remains the disabled script above, after the migration gates, and is not the root `wrangler deploy`.

## Physical beta prerequisites

These are unmet. This batch does not satisfy them.

- Apple App ID `me.yanze.mote.ios` is already the iOS bundle id and the Cloud audience. No Apple signing team is selected, and CI still builds the simulator with signing disabled. A real device build needs a team, a provisioning profile, and a successful signed install on the iPhone that will join the beta.
- Windows production signing remains `UNSIGNED_RC`. The test-mode release artifact is not an official signed build.
- iOS `HomeView()` does not construct a Cloud origin. Windows `App.xaml.cs` keeps `trustedOrigin` null. A later change must set one HTTPS origin in both clients, with no workers.dev or preview hostname.
- Native ingress does not exist. The disabled gateway host is `native-staging.invalid`. A real hostname needs DNS, a route only to `mote-cloud-native-gateway`, workers.dev and preview URLs still false, and no route to Legacy or `mote-rc`.
- WAF proof is still required before enablement: direct Cloudflare edge provenance, no client-controlled `X-Real-IP`, and a block on Worker subrequests including same-zone `cf.worker.upstream_zone`. Local fixtures are not that proof.
- Invitation issuance stays the existing operator CLI. Do not run it, and do not store an invitation, pairing start, or secret in the repo.
- Physical acceptance is one Windows PC and one iPhone: Apple login, invitation, pairing start, QR approval, lock, revoke, and offline failure, with no Legacy fallback. The Windows workerd test still uses `CloudPairingContract.LegacyFixture`, so it is not this proof.
