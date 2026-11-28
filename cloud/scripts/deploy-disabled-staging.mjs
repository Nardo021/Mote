#!/usr/bin/env node
/**
 * Operator-only first disabled Cloud staging deployment.
 * No secrets are written to config, stdout, artifacts or arguments.
 * Dry-run is default; --apply additionally requires exact target confirmation.
 * Never deploys a Worker which already exists. No route or secret provisioning.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const name = "mote-cloud-staging";
const audience = "me.yanze.mote.ios";
const template = join(root, "cloud/wrangler.staging.example.jsonc");
const config = join(root, "cloud/wrangler.staging.jsonc");
const preflight = join(root, "cloud/scripts/check-staging-preflight.mjs");
const wrangler = join(root, "node_modules/wrangler/bin/wrangler.js");
const requiredJobs = new Set([
  "Relay / Protocol", "Dashboard", "Cloudflare Worker", "macOS", "Windows",
  "Windows E2E", "Mote Cloud staging / bundle (dry-run)", "iOS / native bootstrap",
  "Repository consistency", "Windows Release Artifact / Windows release artifact",
]);

function read(command, args) {
  try {
    return execFileSync(command, args, {
      cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 8 * 1024 * 1024, timeout: 30_000,
    }).trim();
  } catch {
    throw new Error("Required local command failed: " + command);
  }
}
function runNode(args) {
  execFileSync(process.execPath, args, { cwd: root, stdio: "inherit", timeout: 240_000 });
}
async function main() {
  const args = process.argv.slice(2);
  assert.ok(args.length === 1 || (args.length === 2 && args[1] === "--apply"),
    "Usage: node cloud/scripts/deploy-disabled-staging.mjs <successful CI run ID> [--apply]");
  const runId = args[0];
  assert.match(runId, /^[1-9][0-9]{0,19}$/);
  const apply = args[1] === "--apply";
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token,
    MOTE_CLOUD_STAGING_DB_ID: databaseId } = process.env;
  assert.ok(/^[0-9a-f]{32}$/i.test(account ?? "") && token &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(databaseId ?? ""),
    "Local scoped Cloudflare token, account and D1 IDs are required");
  assert.equal(process.env.MOTE_STAGING_D1_CONFIRM, name);
  assert.equal(process.env.APPLE_CLIENT_ID, audience);
  if (apply) assert.equal(process.env.MOTE_STAGING_DEPLOY_CONFIRM, name);
  assert.equal(read("git", ["status", "--porcelain", "--untracked-files=all"]), "",
    "Working tree must be clean");
  const sha = read("git", ["rev-parse", "HEAD"]);
  const apiPath = "repos/Nardo021/Mote/actions/runs/" + runId;
  const run = JSON.parse(read("gh", ["api", apiPath]));
  assert.equal(run.head_sha, sha, "CI must match this exact checkout");
  assert.equal(run.name, "CI");
  assert.equal(run.head_repository?.full_name, "Nardo021/Mote");
  assert.equal(run.status, "completed");
  assert.equal(run.conclusion, "success", "CI is not green");
  const jobs = JSON.parse(read("gh", ["api", apiPath + "/jobs?filter=latest&per_page=100"]));
  assert.equal(jobs.total_count, jobs.jobs.length, "Unexpected job pagination");
  assert.ok(jobs.jobs.length === requiredJobs.size &&
    jobs.jobs.every(j => requiredJobs.has(j.name) && j.status === "completed" && j.conclusion === "success") &&
    new Set(jobs.jobs.map(j => j.name)).size === requiredJobs.size, "Expected all ten CI jobs to pass");

  const cf = async (suffix) => {
    const res = await fetch("https://api.cloudflare.com/client/v4/accounts/" + account + suffix, {
      headers: { Authorization: "Bearer " + token },
      signal: AbortSignal.timeout(15_000),
    });
    const body = await res.json();
    if (!res.ok || !body.success) throw new Error("Cloudflare read failed (" + res.status + ")");
    return body.result;
  };
  async function workers() {
    const result = await cf("/workers/scripts");
    assert.ok(Array.isArray(result), "Unexpected Worker list");
    return result;
  }
  const previous = await workers();
  assert.ok(!previous.some(w => w.id === name), "Staging Worker already exists; stop and review, never overwrite");
  const personal = previous.find(w => w.id === "mote-rc")?.modified_on ?? null;
  assert.ok(!(await cf("/workers/domains?service=" + name)).length, "Staging custom domain already exists");

  runNode([preflight, "--verify-remote", ...(existsSync(config) ? [] : ["--render"])]);
  const expected = JSON.parse(readFileSync(template, "utf8"));
  expected.d1_databases[0].database_id = databaseId;
  const actual = JSON.parse(readFileSync(config, "utf8"));
  assert.deepEqual(actual, expected, "Generated configuration differs from approved disabled template");
  assert.equal(actual.name, name);
  assert.equal(actual.vars.MOTE_CLOUD_STAGING_ENABLED, "false");
  assert.equal(actual.workers_dev, false);
  assert.equal(actual.preview_urls, false);
  assert.ok(!actual.routes && !actual.route && !actual.triggers);
  assert.ok(existsSync(wrangler), "Run npm ci and npm ci --prefix relay first");
  runNode([wrangler, "deploy", "--config", config, "--dry-run"]);
  if (!apply) {
    console.log("DISABLED_STAGING_DRY_RUN_PASS: no Worker deployed");
    return;
  }
  // Recheck target and configuration immediately before writing.
  assert.ok(!(await workers()).some(w => w.id === name), "Staging Worker appeared during preflight");
  assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), expected);
  runNode([wrangler, "deploy", "--config", config]);
  const after = await workers();
  assert.ok(after.some(w => w.id === name), "New Worker not found");
  assert.equal(after.find(w => w.id === "mote-rc")?.modified_on ?? null, personal,
    "Personal Relay modification timestamp changed; investigate");
  const subdomain = await cf("/workers/scripts/" + name + "/subdomain");
  assert.equal(subdomain.enabled, false, "workers.dev unexpectedly enabled");
  assert.equal(subdomain.previews_enabled, false, "Version URLs unexpectedly enabled");
  const settings = await cf("/workers/scripts/" + name + "/settings");
  const bindings = settings.bindings;
  assert.ok(Array.isArray(bindings), "Cannot verify Worker bindings");
  const binding = name => bindings.find(b => b.name === name);
  assert.equal(binding("MOTE_CLOUD_STAGING_ENABLED")?.text, "false");
  assert.equal(binding("APPLE_CLIENT_ID")?.text, audience);
  assert.equal(binding("CLOUD_DB")?.type, "d1");
  assert.equal(binding("CLOUD_DB")?.database_id ?? binding("CLOUD_DB")?.id, databaseId);
  if (binding("CLOUD_DB")?.id !== undefined) assert.equal(binding("CLOUD_DB").id, databaseId);
  assert.equal(binding("CLOUD_TENANTS")?.type, "durable_object_namespace");
  assert.equal(binding("CLOUD_TENANTS")?.class_name, "MoteCloudTenant");
  assert.ok(!binding("CLOUD_TENANTS").script_name || binding("CLOUD_TENANTS").script_name === name,
    "Unexpected external Durable Object script");
  assert.ok(!binding("MOTE_CLOUD_STAGING_GATE") && !binding("MOTE_CLOUD_INTERNAL_SECRET"),
    "Unexpected operator secret bindings");
  assert.ok(!(await cf("/workers/domains?service=" + name)).length, "Unexpected custom domain");
  console.log("DISABLED_STAGING_DEPLOY_PASS: Worker exists; flag off; subdomain and previews disabled; bindings verified");
}
main().catch(error => {
  // An apply error may occur after Cloudflare accepted the upload. Never retry
  // blindly; inspect the target via Cloudflare dashboard/API first.
  console.error("DISABLED_STAGING_BLOCKED:", error.code === "ERR_ASSERTION" ? error.message.split("\n")[0] :
    error.message?.startsWith("Required local command failed:") || error.message?.startsWith("Cloudflare read failed") ? error.message :
      "Command or verification failed; inspect target without rerunning apply");
  process.exitCode = 1;
});
