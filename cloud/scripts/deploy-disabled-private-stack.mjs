#!/usr/bin/env node
/**
 * Upgrade the already deployed disabled staging backend and create the first
 * disabled gateway. No routing, migrations applied to D1, secrets, or Access
 * configuration. Dry-run by default. Any partial apply requires manual review.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const cloud = "mote-cloud-staging";
const gateway = "mote-cloud-staging-gateway";
const personal = "mote-rc";
const backendTemplate = join(root, "cloud/wrangler.staging.example.jsonc");
const backendConfig = join(root, "cloud/wrangler.staging.jsonc");
const gatewayConfig = join(root, "cloud/wrangler.gateway.example.jsonc");
const preflight = join(root, "cloud/scripts/check-staging-preflight.mjs");
const wrangler = join(root, "node_modules/wrangler/bin/wrangler.js");
const jobs = new Set(["Relay / Protocol", "Dashboard", "Cloudflare Worker", "macOS", "Windows",
  "Windows E2E", "Mote Cloud staging / bundle (dry-run)", "iOS / native bootstrap",
  "Repository consistency", "Windows Release Artifact / Windows release artifact"]);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const hex = /^[a-f0-9]{32}$/i;
const readJson = path => JSON.parse(readFileSync(path, "utf8"));
function run(command, args, capture = false) {
  try {
    return execFileSync(command, args, { cwd: root, encoding: "utf8",
      stdio: capture ? ["ignore","pipe","pipe"] : "inherit",
      timeout: 240_000, maxBuffer: 8*1024*1024,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    })?.trim();
  } catch { throw new Error("Command failed: " + command.split(/[\\/]/).pop()); }
}
function node(args) { run(process.execPath, args); }
function git(...args) { return run("git", args, true); }
function assertConfig() {
  const expected = {
    "$schema": "../node_modules/wrangler/config-schema.json",
    name: gateway, main: "../relay/src/cloud/stagingGateway.ts",
    compatibility_date: "2026-09-28", compatibility_flags: ["nodejs_compat"],
    workers_dev: false, preview_urls: false,
    vars: { MOTE_GATEWAY_ENABLED: "false", MOTE_GATEWAY_HOST: "mote-staging.yanze.me",
      MOTE_ACCESS_ISSUER: "", MOTE_ACCESS_AUD: "" },
    services: [{ binding: "MOTE_CLOUD", service: cloud }],
  };
  assert.deepEqual(readJson(gatewayConfig), expected, "Gateway config drift");
  node([preflight]);
}
function assertBackendConfig(db) {
  const expected = readJson(backendTemplate);
  expected.d1_databases[0].database_id = db;
  assert.deepEqual(readJson(backendConfig), expected, "Rendered backend config drift");
}
async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--check-config") {
    assertConfig();
    console.log("PRIVATE_STACK_CONFIG_PASS: offline disabled templates");
    return;
  }
  assert.ok(args.length === 1 || (args.length === 2 && args[1] === "--apply"),
    "Usage: node cloud/scripts/deploy-disabled-private-stack.mjs <successful CI run ID> [--apply]");
  const [runId] = args;
  assert.match(runId, /^[1-9][0-9]{0,19}$/);
  const apply = args.includes("--apply");
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token,
    MOTE_CLOUD_STAGING_DB_ID: db, MOTE_EXPECTED_STAGING_DEPLOYMENT_ID: oldDeployment,
    MOTE_EXPECTED_STAGING_VERSION_ID: oldVersion, MOTE_EXPECTED_STAGING_DO_ID: namespace,
  } = process.env;
  assert.ok(hex.test(account ?? "") && token && uuid.test(db ?? "") &&
    uuid.test(oldDeployment ?? "") && uuid.test(oldVersion ?? "") && hex.test(namespace ?? ""),
    "Require account, local API token, D1 ID, expected backend deployment/version/DO namespace");
  assert.equal(process.env.MOTE_STAGING_D1_CONFIRM, cloud, "D1 target not confirmed");
  assert.equal(process.env.APPLE_CLIENT_ID, "me.yanze.mote.ios", "Apple audience not confirmed");
  if (apply) assert.equal(process.env.MOTE_PRIVATE_STACK_CONFIRM,
    "UPDATE_DISABLED_BACKEND_AND_CREATE_DISABLED_GATEWAY", "Apply not explicitly confirmed");
  assert.equal(git("status","--porcelain","--untracked-files=all"), "", "Working tree must be clean");
  const sha = git("rev-parse","HEAD");
  const runPath = "repos/Nardo021/Mote/actions/runs/" + runId;
  const ci = JSON.parse(run("gh", ["api",runPath], true));
  assert.equal(ci.head_sha, sha, "CI must match this exact checkout");
  assert.equal(ci.name, "CI");
  assert.equal(ci.head_repository?.full_name, "Nardo021/Mote");
  assert.equal(ci.status, "completed");
  assert.equal(ci.conclusion, "success");
  const actualJobs = JSON.parse(run("gh", ["api",runPath+"/jobs?filter=latest&per_page=100"], true));
  assert.ok(actualJobs.total_count === jobs.size && actualJobs.jobs.length === jobs.size &&
    actualJobs.jobs.every(j=>jobs.has(j.name) && j.status==="completed" && j.conclusion==="success") &&
    new Set(actualJobs.jobs.map(j=>j.name)).size === jobs.size, "Expected exact ten green CI jobs");
  // The build must also be the gateway-capable revision and prove real E2E.
  for (const [name, marker] of [
    ["Mote Cloud staging / bundle (dry-run)", "CLOUD_GATEWAY_SERVICE_BINDING_PASS:"],
    ["Windows E2E", "CLOUD_WINDOWS_WORKER_TLS_PASS:"],
  ]) {
    const job = actualJobs.jobs.find(j=>j.name===name);
    const logs = run("gh", ["run","view",runId,"--repo","Nardo021/Mote","--job",String(job.id),"--log"],true);
    // Anchor to emitted marker rather than the echoed shell command or source.
    assert.ok(logs.split(/\r?\n/).some(line=>line.includes(marker) &&
      /(?:^|\s)\d{4}-\d\d-\d\dT[^ ]+Z\s+CLOUD_(?:GATEWAY_SERVICE_BINDING|WINDOWS_WORKER_TLS)_PASS:/.test(line)),
      "Missing executed E2E marker: " + name);
  }
  assertConfig();
  assert.ok(existsSync(wrangler), "Run npm ci and npm ci --prefix relay first");

  async function api(path) {
    const response = await fetch("https://api.cloudflare.com/client/v4" + path, {
      headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
    const body = await response.json();
    if (!response.ok || body.success !== true) throw new Error("Cloudflare read failed (" + response.status + ")");
    return body;
  }
  const prefix = "/accounts/" + account;
  const get = async path => (await api(prefix + path)).result;
  async function scripts() {
    const result = await get("/workers/scripts");
    assert.ok(Array.isArray(result), "Unexpected script list");
    return result;
  }
  async function noIngress() {
    for (const name of [cloud,gateway]) {
      const domains = await get("/workers/domains?service=" + name);
      assert.ok(Array.isArray(domains) && domains.length === 0, "Unexpected custom domain: " + name);
    }
    // Enumerate every account zone; insufficient API scope is a blocker.
    for (let page=1; page<=100; page++) {
      const result = await api("/zones?account.id="+account+"&per_page=50&page="+page);
      assert.ok(Array.isArray(result.result) && result.result_info?.page === page &&
        Number.isInteger(result.result_info?.total_pages), "Cannot prove complete zone enumeration");
      for (const zone of result.result) {
        assert.ok(hex.test(zone.id), "Invalid zone identifier");
        const routes = (await api("/zones/"+zone.id+"/workers/routes")).result;
        assert.ok(Array.isArray(routes), "Cannot enumerate zone routes");
        assert.ok(!routes.some(r=>r.script===cloud || r.script===gateway), "Staging has an unexpected zone route");
      }
      if(page >= result.result_info.total_pages) return;
    }
    throw new Error("Zone pagination exceeded safety bound");
  }
  async function verifyDisabled(name) {
    const sub = await get("/workers/scripts/"+name+"/subdomain");
    assert.equal(sub.enabled, false, "Unexpected workers.dev ingress");
    assert.equal(sub.previews_enabled, false, "Unexpected preview ingress");
    const settings = await get("/workers/scripts/"+name+"/settings");
    assert.ok(Array.isArray(settings.bindings), "Cannot verify bindings");
    return settings.bindings;
  }
  function exactBindings(bindings, names) {
    assert.deepEqual(bindings.map(x=>x.name).sort(), [...names].sort(), "Unexpected binding set");
    return name=>bindings.find(x=>x.name===name);
  }
  async function verifyBackend() {
    const b = exactBindings(await verifyDisabled(cloud),
      ["MOTE_CLOUD_STAGING_ENABLED","APPLE_CLIENT_ID","CLOUD_DB","CLOUD_TENANTS"]);
    assert.equal(b("MOTE_CLOUD_STAGING_ENABLED")?.type, "plain_text");
    assert.equal(b("MOTE_CLOUD_STAGING_ENABLED")?.text, "false");
    assert.equal(b("APPLE_CLIENT_ID")?.text, "me.yanze.mote.ios");
    assert.equal(b("CLOUD_DB")?.type, "d1");
    assert.equal(b("CLOUD_DB")?.database_id ?? b("CLOUD_DB")?.id, db);
    assert.equal(b("CLOUD_TENANTS")?.type, "durable_object_namespace");
    assert.equal(b("CLOUD_TENANTS")?.class_name, "MoteCloudTenant");
    assert.equal(b("CLOUD_TENANTS")?.namespace_id, namespace, "DO namespace identity changed");
    assert.ok(!b("CLOUD_TENANTS").script_name || b("CLOUD_TENANTS").script_name===cloud);
    return currentDeployment(cloud);
  }
  async function currentDeployment(name) {
    const result = await get("/workers/scripts/"+name+"/deployments?per_page=10&page=1");
    const first = result.deployments?.[0];
    assert.ok(first && uuid.test(first.id) && first.versions?.length===1 &&
      first.versions[0].percentage===100 && uuid.test(first.versions[0].version_id),
      "Expected one current version at 100%");
    return {deployment:first.id,version:first.versions[0].version_id};
  }
  async function verifyGateway() {
    const b = exactBindings(await verifyDisabled(gateway),
      ["MOTE_GATEWAY_ENABLED","MOTE_GATEWAY_HOST","MOTE_ACCESS_ISSUER","MOTE_ACCESS_AUD","MOTE_CLOUD"]);
    for (const [key,value] of Object.entries(readJson(gatewayConfig).vars)) {
      assert.equal(b(key)?.type, "plain_text");
      assert.equal(b(key)?.text,value);
    }
    assert.equal(b("MOTE_CLOUD")?.type,"service");
    assert.equal(b("MOTE_CLOUD")?.service,cloud);
    assert.ok(!b("MOTE_CLOUD")?.entrypoint, "Unexpected named service entrypoint");
    return currentDeployment(gateway);
  }
  const before = await scripts();
  assert.ok(before.some(x=>x.id===cloud) && !before.some(x=>x.id===gateway),
    "Expected existing backend and absent gateway. Do not rerun a partial apply.");
  const oldPersonal = before.find(x=>x.id===personal);
  assert.ok(oldPersonal?.modified_on, "Cannot verify personal relay baseline");
  async function unchangedPersonalAndGatewayAbsent() {
    const all = await scripts();
    assert.equal(all.find(x=>x.id===personal)?.modified_on,oldPersonal.modified_on,
      "Personal relay changed; stop");
    assert.ok(!all.some(x=>x.id===gateway),"Gateway appeared; stop");
  }
  await noIngress();
  const pinned = {deployment:oldDeployment,version:oldVersion};
  assert.deepEqual(await verifyBackend(),pinned,"Backend deployment changed; review before writing");
  node([preflight,"--verify-remote",...(existsSync(backendConfig)?[]:["--render"])]);
  assertBackendConfig(db);
  node([wrangler,"deploy","--config",backendConfig,"--dry-run"]);
  node([wrangler,"deploy","--config",gatewayConfig,"--dry-run"]);
  if (!apply) {
    console.log("PRIVATE_STACK_DRY_RUN_PASS: existing backend verified; both configs bundled; no deployment");
    return;
  }
  // Recheck immediately before each non-transactional mutation.
  await unchangedPersonalAndGatewayAbsent();
  await noIngress();
  assert.deepEqual(await verifyBackend(),pinned);
  assertBackendConfig(db);
  assertConfig();
  assert.equal(git("status","--porcelain","--untracked-files=all"),"");
  assert.equal(git("rev-parse","HEAD"),sha);
  node([wrangler,"deploy","--config",backendConfig]);
  const upgraded = await verifyBackend();
  assert.notEqual(upgraded.deployment,oldDeployment);
  assert.notEqual(upgraded.version,oldVersion);
  await unchangedPersonalAndGatewayAbsent();
  await noIngress();
  console.log("DISABLED_BACKEND_UPDATED: deployment="+upgraded.deployment+" version="+upgraded.version);
  assertConfig();
  assert.equal(git("status","--porcelain","--untracked-files=all"),"");
  assert.equal(git("rev-parse","HEAD"),sha);
  node([wrangler,"deploy","--config",gatewayConfig]);
  const created = await verifyGateway();
  assert.deepEqual(await verifyBackend(),upgraded,"Backend changed during gateway deployment");
  await noIngress();
  assert.equal((await scripts()).find(x=>x.id===personal)?.modified_on,oldPersonal.modified_on);
  node([preflight,"--verify-remote"]);
  console.log("PRIVATE_STACK_DISABLED_DEPLOY_PASS: backend and gateway disabled; exact bindings and no ingress verified");
  console.log("GATEWAY_DEPLOYMENT: deployment="+created.deployment+" version="+created.version);
}
main().catch(error=>{
  // Do not print assertion values, API replies, tokens or secrets. An error
  // after upload may leave one or both Workers created; inspect, never retry.
  console.error("PRIVATE_STACK_BLOCKED: "+(error?.code==="ERR_ASSERTION" ?
    "A precondition or verification failed; inspect target and CI" :
    typeof error?.message==="string" && /^(Usage:|Command failed:|Cloudflare read failed|Zone pagination)/.test(error.message)
      ? error.message : "Preflight or deployment failed; inspect before any retry"));
  process.exitCode=1;
});
