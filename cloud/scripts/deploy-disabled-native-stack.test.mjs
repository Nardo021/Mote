import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assessNativeConfigs, loadNativeConfigs, MIGRATION_GATES } from "./deploy-disabled-native-stack.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const script = fileURLToPath(new URL("./deploy-disabled-native-stack.mjs", import.meta.url));

function run(arg) {
  return spawnSync(process.execPath, [script, arg], { cwd: root, encoding: "utf8" });
}

test("disabled native configs stay isolated and fail closed", () => {
  const loaded = loadNativeConfigs(root);
  assert.equal(assessNativeConfigs(loaded).ok, true);
  assert.deepEqual(loaded.migrationGates, MIGRATION_GATES);
  const legacyService = structuredClone(loaded);
  legacyService.gateway.services[0].service = "mote-cloud-staging";
  assert.equal(assessNativeConfigs(legacyService).ok, false);
  const preview = structuredClone(loaded);
  preview.backend.workers_dev = true;
  preview.gateway.preview_urls = true;
  assert.equal(assessNativeConfigs(preview).ok, false);
  const promoted = structuredClone(loaded);
  promoted.activeMigrations = [...loaded.activeMigrations, "0004_native_beta_admission.sql"];
  assert.equal(assessNativeConfigs(promoted).ok, false);
  const secret = structuredClone(loaded);
  secret.gateway.vars.MOTE_NATIVE_QUOTA_KEY = "not-a-real-secret";
  assert.equal(assessNativeConfigs(secret).ok, false);
  const source = readFileSync(script, "utf8");
  assert.equal(source.includes("deploy-disabled-private-stack"), false);
  assert.equal(source.includes("deploy-disabled-staging"), false);
  const check = run("--check-config");
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /NATIVE_STACK_CONFIG_PASS/);
  const apply = run("--apply");
  assert.equal(apply.status, 1);
  assert.match(apply.stderr, /NATIVE_STACK_PREFLIGHT_BLOCKED/);
  assert.match(apply.stderr, /stop-legacy-ingress/);
  assert.match(apply.stderr, /backup-d1-and-read-it-back/);
});
