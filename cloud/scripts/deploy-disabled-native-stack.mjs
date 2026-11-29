#!/usr/bin/env node
/** Disabled Native backend and gateway preparation. Never calls the Access
 * gateway deploy script and never creates or updates a Cloudflare resource. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const LEGACY_WORKER = "mote-cloud-staging";
export const LEGACY_GATEWAY = "mote-cloud-staging-gateway";
export const PERSONAL_WORKER = "mote-rc";
export const ROOT_WORKER = "mote";
export const NATIVE_BACKEND = "mote-cloud-native-staging";
export const NATIVE_GATEWAY = "mote-cloud-native-gateway";
export const D1_SENTINEL = "00000000-0000-4000-8000-0000000000d1";
export const UNCONFIGURED_HOST = "native-staging.invalid";
export const ACTIVE_MIGRATIONS = ["0001_core.sql", "0002_auth.sql", "0003_pairing_claim.sql"];
export const PENDING_MIGRATION = "0004_native_beta_admission.sql";
export const MIGRATION_GATES = [
  "stop-legacy-ingress",
  "drain-requests-and-sockets",
  "backup-d1-and-read-it-back",
  "keep-0004-pending-until-those-gates",
  "on-failure-restore-backup-and-leave-legacy-disabled",
];
const SECRET_KEYS = ["MOTE_CLOUD_STAGING_GATE", "MOTE_CLOUD_INTERNAL_SECRET", "MOTE_NATIVE_QUOTA_KEY",
  "MOTE_ACCESS_ISSUER", "MOTE_ACCESS_AUD", "CLOUDFLARE_API_TOKEN"];
const RESERVED = new Set([LEGACY_WORKER, LEGACY_GATEWAY, PERSONAL_WORKER, ROOT_WORKER]);

export function assessNativeConfigs(input) {
  const errors = [];
  const backend = input?.backend;
  const gateway = input?.gateway;
  const text = JSON.stringify({ backend, gateway });
  if (backend?.name !== NATIVE_BACKEND) errors.push("backend name");
  if (gateway?.name !== NATIVE_GATEWAY) errors.push("gateway name");
  if (RESERVED.has(backend?.name) || RESERVED.has(gateway?.name)) errors.push("reserved worker");
  if (backend?.main !== "../relay/src/cloud/nativeBetaWorker.ts") errors.push("backend entrypoint");
  if (gateway?.main !== "../relay/src/cloud/nativeBetaGatewayWorker.ts") errors.push("gateway entrypoint");
  for (const config of [backend, gateway]) {
    if (config?.workers_dev !== false) errors.push("workers.dev " + config?.name);
    if (config?.preview_urls !== false) errors.push("preview " + config?.name);
    if (config?.routes || config?.route || config?.triggers) errors.push("ingress " + config?.name);
  }
  if (backend?.vars?.MOTE_CLOUD_STAGING_ENABLED !== "false") errors.push("backend enabled");
  if (backend?.vars?.APPLE_CLIENT_ID !== "me.yanze.mote.ios") errors.push("apple audience");
  if (!Array.isArray(input?.bundleIds) || input.bundleIds.length !== 2 ||
      input.bundleIds.some((id) => id !== "me.yanze.mote.ios")) errors.push("ios bundle id");
  const db = backend?.d1_databases;
  if (!Array.isArray(db) || db.length !== 1 || db[0]?.binding !== "CLOUD_DB" ||
      db[0]?.database_name !== LEGACY_WORKER || db[0]?.database_id !== D1_SENTINEL ||
      db[0]?.migrations_dir !== "migrations" || db[0]?.migrations_table !== "d1_migrations") errors.push("d1 binding");
  const backendDo = backend?.durable_objects?.bindings;
  if (!Array.isArray(backendDo) || backendDo.length !== 1 || backendDo[0]?.name !== "CLOUD_TENANTS" ||
      backendDo[0]?.class_name !== "NativeBetaCloudTenant") errors.push("backend durable object");
  if (backend?.migrations?.length !== 1 || backend.migrations[0]?.new_sqlite_classes?.[0] !== "NativeBetaCloudTenant") errors.push("backend migration tag");
  if (gateway?.vars?.MOTE_NATIVE_GATEWAY_ENABLED !== "false") errors.push("gateway enabled");
  if (gateway?.vars?.MOTE_NATIVE_GATEWAY_HOST !== UNCONFIGURED_HOST) errors.push("gateway host");
  const service = gateway?.services;
  if (!Array.isArray(service) || service.length !== 1 || service[0]?.binding !== "MOTE_NATIVE_CLOUD" ||
      service[0]?.service !== NATIVE_BACKEND || service[0]?.service === LEGACY_WORKER) errors.push("service binding");
  const quota = gateway?.durable_objects?.bindings;
  if (!Array.isArray(quota) || quota.length !== 1 || quota[0]?.name !== "MOTE_NATIVE_QUOTA" ||
      quota[0]?.class_name !== "NativeBetaQuota") errors.push("quota durable object");
  if (text.includes("MoteCloudTenant") || text.includes("stagingGateway.ts") || text.includes("cloudWorker.ts")) errors.push("legacy binding");
  if (SECRET_KEYS.some((key) => text.includes(key))) errors.push("secret material");
  const active = [...(input?.activeMigrations ?? [])].sort();
  const pending = [...(input?.pendingMigrations ?? [])].sort();
  if (active.join() !== [...ACTIVE_MIGRATIONS].sort().join()) errors.push("active migrations");
  if (!pending.includes(PENDING_MIGRATION) || active.includes(PENDING_MIGRATION)) errors.push("0004 placement");
  if (!Array.isArray(input?.migrationGates) || input.migrationGates.join() !== MIGRATION_GATES.join()) errors.push("migration gates");
  return { ok: errors.length === 0, errors };
}

export function loadNativeConfigs(root) {
  const read = (path) => JSON.parse(readFileSync(path, "utf8"));
  const ios = readFileSync(join(root, "ios/Mote.xcodeproj/project.pbxproj"), "utf8");
  return {
    backend: read(join(root, "cloud/wrangler.native.staging.example.jsonc")),
    gateway: read(join(root, "cloud/wrangler.native-gateway.staging.example.jsonc")),
    bundleIds: [...ios.matchAll(/PRODUCT_BUNDLE_IDENTIFIER = ([^;]+);/g)].map((match) => match[1].trim()),
    activeMigrations: readdirSync(join(root, "cloud/migrations")),
    pendingMigrations: readdirSync(join(root, "cloud/pending-migrations")),
    migrationGates: MIGRATION_GATES,
  };
}

function fail(reason) {
  console.error("NATIVE_STACK_PREFLIGHT_BLOCKED: " + reason);
  process.exitCode = 1;
}

function dryRun(root) {
  const wrangler = join(root, "node_modules/wrangler/bin/wrangler.js");
  assert.ok(existsSync(wrangler), "Run npm ci before a local dry-run");
  const out = mkdtempSync(join(tmpdir(), "mote-native-dry-run-"));
  try {
    for (const config of ["cloud/wrangler.native.staging.example.jsonc", "cloud/wrangler.native-gateway.staging.example.jsonc"]) {
      execFileSync(process.execPath, [wrangler, "deploy", "--config", config, "--dry-run", "--outdir", out], {
        cwd: root,
        env: { ...process.env, CLOUDFLARE_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "", WRANGLER_SEND_METRICS: "false" },
        stdio: "pipe",
        timeout: 120_000,
      });
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
  console.log("NATIVE_STACK_DRY_RUN_PASS: bundles only; no Cloudflare write");
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const args = process.argv.slice(2);
  if (args.length !== 1 || !["--check-config", "--dry-run", "--apply"].includes(args[0])) {
    fail("usage: --check-config or --dry-run");
    return;
  }
  if (args[0] === "--apply") {
    fail("apply is not authorized; gates: " + MIGRATION_GATES.join(","));
    return;
  }
  const verdict = assessNativeConfigs(loadNativeConfigs(root));
  if (!verdict.ok) {
    fail(verdict.errors.join("; "));
    return;
  }
  if (args[0] === "--check-config") {
    console.log("NATIVE_STACK_CONFIG_PASS: disabled backend and gateway; 0004 stays pending");
    return;
  }
  try { dryRun(root); }
  catch { fail("dry-run failed"); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
