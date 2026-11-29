import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { assessDeploymentEvidence, collectCiEvidence, TRUST_ANCHOR, workflowJobs } from "./ci-evidence.mjs";

const main = "a".repeat(40);
const head = "b".repeat(40);
const names = ["Relay / Protocol", "Dashboard", "Cloudflare Worker", "macOS", "Windows", "Windows E2E",
  "Mote Cloud staging / bundle (dry-run)", "iOS / native bootstrap", "Repository consistency",
  "Windows Release Artifact / Windows release artifact"];
const ci = `name: CI
on:
  pull_request:
jobs:
${names.filter((name) => name !== "Windows Release Artifact / Windows release artifact").map((name, index) => `  job${index}:
    name: ${name}
    steps:
      - name: Test
        run: npm test`).join("\n")}
  windows-release:
    name: Windows Release Artifact
    uses: ./.github/workflows/build-windows-release.yml
`;
const release = `name: Build Windows release
jobs:
  release:
    name: Windows release artifact
    steps:
      - name: Test
        run: npm test
`;
function jobs(mutate = (job) => job) {
  return names.map((name) => mutate({
    name, status: "completed", conclusion: "success",
    steps: [{ name: "Test", conclusion: "success" }],
  }));
}
function evidence(overrides = {}) {
  return {
    trustAnchor: TRUST_ANCHOR,
    remoteMainSha: main,
    mainWorkflowSha: main,
    headSha: head,
    headWorkflowSha: head,
    files: [
      { path: ".github/workflows/ci.yml", mainBytes: ci, headBytes: ci },
      { path: ".github/workflows/build-windows-release.yml", mainBytes: release, headBytes: release },
      { path: ".github/workflows/deploy-cloudflare.yml", mainBytes: "deploy", headBytes: "deploy" },
      { path: ".github/workflows/release.yml", mainBytes: "release", headBytes: "release" },
      { path: ".github/workflows/release-macos.yml", mainBytes: "macos", headBytes: "macos" },
    ],
    localScript: "trusted-script",
    mainScript: "trusted-script",
    run: { head_sha: head, name: "CI", status: "completed", conclusion: "success", head_repository: { full_name: "Nardo021/Mote" } },
    jobs: jobs(),
    jobCount: names.length,
    ...overrides,
  };
}

test("trusted main workflow, exact head and successful steps pass", () => {
  assert.equal(assessDeploymentEvidence(evidence()).ok, true);
});

test("missing skipped unknown and self-asserted evidence fail closed", () => {
  assert.equal(assessDeploymentEvidence(evidence({ trustAnchor: "head" })).ok, false);
  assert.equal(assessDeploymentEvidence(evidence({
    files: evidence().files.map((file) => file.path.endsWith("ci.yml") ? { ...file, headBytes: "gutted" } : file),
  })).ok, false);
  assert.equal(assessDeploymentEvidence(evidence({
    jobs: jobs().filter((job) => job.name !== "Windows E2E"), jobCount: names.length - 1,
  })).ok, false);
  assert.equal(assessDeploymentEvidence(evidence({
    jobs: jobs((job) => job.name === "Relay / Protocol" ? { ...job, conclusion: "skipped" } : job),
  })).ok, false);
  assert.equal(assessDeploymentEvidence(evidence({
    jobs: jobs((job) => job.name === "Relay / Protocol" ? { ...job, steps: [{ name: "Test", conclusion: "skipped" }] } : job),
  })).ok, false);
  assert.equal(assessDeploymentEvidence(evidence({
    jobs: [...jobs(), { name: "Forged", status: "completed", conclusion: "success", steps: [] }],
    jobCount: names.length + 1,
  })).ok, false);
  assert.equal(assessDeploymentEvidence(evidence({ localScript: "branch-rewritten", mainScript: "trusted-script" })).ok, false);
  const logged = assessDeploymentEvidence(evidence({
    jobs: jobs((job) => job.name === "Windows E2E" ? { ...job, steps: [], logs: "2026-11-28T00:00:00Z CLOUD_WINDOWS_WORKER_TLS_PASS:" } : job),
  }));
  assert.equal(logged.ok, false);
});

test("collector takes workflow bytes from GitHub refs/heads/main", async () => {
  const reads = [];
  const evidenceResult = await collectCiEvidence({
    headSha: head,
    run: evidence().run,
    jobs: { total_count: 1, jobs: [] },
    localScript: "local",
    scriptPath: "cloud/scripts/deploy-disabled-private-stack.mjs",
    read(args) {
      reads.push(args.join(" "));
      const target = args.at(-1) ?? "";
      if (target.endsWith("/git/ref/heads/main")) return JSON.stringify({ object: { sha: main } });
      return target.includes(main) ? "main-bytes" : "head-bytes";
    },
  });
  assert.equal(evidenceResult.trustAnchor, TRUST_ANCHOR);
  assert.equal(evidenceResult.remoteMainSha, main);
  assert.equal(evidenceResult.files.every((file) => file.mainBytes === "main-bytes" && file.headBytes === "head-bytes"), true);
  assert.equal(reads.some((line) => line.includes("refs/heads/main") || line.includes("/git/ref/heads/main")), true);
  assert.equal(assessDeploymentEvidence(evidenceResult).ok, false);
});

test("parser reads the real workflow step names", () => {
  const yaml = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const relay = workflowJobs(yaml).find((job) => job.name === "Relay / Protocol");
  assert.deepEqual(relay?.steps, ["Install", "Test", "Native beta operator provisioning (synthetic only)", "CI evidence fail-closed rules", "Typecheck"]);
  const releaseJob = workflowJobs(yaml).find((job) => job.name === "Windows Release Artifact");
  assert.equal(releaseJob?.uses, "./.github/workflows/build-windows-release.yml");
  const called = workflowJobs(readFileSync(new URL("../../.github/workflows/build-windows-release.yml", import.meta.url), "utf8"));
  assert.equal(called.some((job) => job.steps.includes("Test")), true);
});
