// Deployment evidence is anchored to GitHub's live main ref, never to the candidate HEAD.
export const TRUST_ANCHOR = "github:refs/heads/main";
export const REQUIRED_JOBS = ["Relay / Protocol", "Dashboard", "Cloudflare Worker", "macOS", "Windows",
  "Windows E2E", "Mote Cloud staging / bundle (dry-run)", "iOS / native bootstrap",
  "Repository consistency", "Windows Release Artifact / Windows release artifact"];
export const WORKFLOW_PATHS = [
  ".github/workflows/ci.yml",
  ".github/workflows/deploy-cloudflare.yml",
  ".github/workflows/build-windows-release.yml",
  ".github/workflows/release.yml",
  ".github/workflows/release-macos.yml",
];
const SHA = /^[0-9a-f]{40}$/;
const REPO = "Nardo021/Mote";

export function workflowJobs(yaml) {
  if (typeof yaml !== "string") return [];
  const jobs = [];
  let current = null;
  let inSteps = false;
  for (const line of yaml.split(/\r?\n/)) {
    const id = line.match(/^  ([A-Za-z0-9_-]+):\s*$/);
    if (id) {
      current = { id: id[1], name: null, uses: null, with: null, inWith: false, steps: [], stepIf: [] };
      jobs.push(current);
      inSteps = false;
      continue;
    }
    if (!current) continue;
    if (!inSteps) {
      const name = line.match(/^    name:\s+(.+)$/);
      if (name && current.name === null) { current.name = name[1].trim(); continue; }
      const uses = line.match(/^    uses:\s+(\S+)/);
      if (uses && current.uses === null) { current.uses = uses[1]; continue; }
      if (/^    with:\s*$/.test(line)) { current.with = {}; current.inWith = true; continue; }
      if (current.inWith) {
        const input = line.match(/^      ([A-Za-z0-9_]+):\s+(\S+)\s*$/);
        if (input) { current.with[input[1]] = input[2]; continue; }
        current.inWith = false;
      }
      if (/^    steps:\s*$/.test(line)) inSteps = true;
      continue;
    }
    const step = line.match(/^      - name:\s+(.+)$/);
    if (step) { current.steps.push(step[1].trim()); current.stepIf.push(null); continue; }
    const condition = line.match(/^        if:\s+(.+)$/);
    if (condition && current.stepIf.length > 0 && current.stepIf.at(-1) === null) current.stepIf[current.stepIf.length - 1] = condition[1].trim();
  }
  return jobs.filter((job) => job.name);
}

const RELEASE_JOB = "Windows Release Artifact / Windows release artifact";
const REVIEWED_RELEASE_SKIP = {
  "Refuse an unsigned official build": "inputs.mode == 'production'",
  "Test": "github.event_name == 'workflow_dispatch' || inputs.run_tests == true",
  "Upload production artifact": "inputs.mode == 'production'",
};

function releaseCall(yaml) {
  return workflowJobs(yaml).find((job) => job.uses === "./.github/workflows/build-windows-release.yml")?.with ?? null;
}

function reviewedReleaseSkip(apiName, stepName, stepIf, call, eventName) {
  if (apiName !== RELEASE_JOB || REVIEWED_RELEASE_SKIP[stepName] !== stepIf) return false;
  if (call?.mode !== "test" || call?.run_tests !== "false") return false;
  if (stepName === "Test" && eventName !== "push" && eventName !== "pull_request") return false;
  return true;
}

function sameBytes(left, right) {
  return typeof left === "string" && left.length > 0 && left === right;
}

export function assessDeploymentEvidence(input) {
  const errors = [];
  const files = Array.isArray(input?.files) ? input.files : [];
  const jobs = Array.isArray(input?.jobs) ? input.jobs : [];
  if (input?.trustAnchor !== TRUST_ANCHOR) errors.push("untrusted anchor");
  if (!SHA.test(input?.remoteMainSha ?? "") || !SHA.test(input?.headSha ?? "") ||
      input.mainWorkflowSha !== input.remoteMainSha || input.headWorkflowSha !== input.headSha) {
    errors.push("untrusted ref");
  }
  if (!sameBytes(input?.localScript, input?.mainScript)) errors.push("deploy script is not the trusted main copy");
  const run = input?.run;
  if (run?.head_sha !== input?.headSha || run?.name !== "CI" || run?.status !== "completed" ||
      run?.conclusion !== "success" || run?.head_repository?.full_name !== REPO) errors.push("run");
  if (files.length !== WORKFLOW_PATHS.length) errors.push("workflow set");
  for (const path of WORKFLOW_PATHS) {
    const matches = files.filter((file) => file?.path === path);
    if (matches.length !== 1 || !sameBytes(matches[0].mainBytes, matches[0].headBytes)) errors.push("workflow bytes " + path);
  }
  const ci = files.find((file) => file?.path === ".github/workflows/ci.yml");
  const call = releaseCall(ci?.mainBytes ?? "");
  const seen = new Set();
  for (const job of workflowJobs(ci?.mainBytes ?? "")) {
    let apiName = job.name;
    let steps = job.steps;
    let stepIf = job.stepIf;
    if (job.uses) {
      const path = job.uses.replace(/^\.\//, "");
      const calledFile = files.find((file) => file?.path === path);
      const called = workflowJobs(calledFile?.mainBytes ?? "");
      if (!WORKFLOW_PATHS.includes(path) || called.length !== 1) {
        errors.push("untrusted reusable workflow " + path);
        continue;
      }
      apiName = job.name + " / " + called[0].name;
      steps = called[0].steps;
      stepIf = called[0].stepIf;
    }
    seen.add(apiName);
    const found = jobs.filter((candidate) => candidate?.name === apiName);
    if (found.length !== 1 || found[0].status !== "completed" || found[0].conclusion !== "success") {
      errors.push("job " + apiName);
      continue;
    }
    const reported = found[0].steps ?? [];
    const named = new Set(steps);
    for (const step of reported) {
      if (step?.conclusion === "skipped" && !named.has(step?.name)) errors.push("unexpected skipped " + apiName + " / " + step?.name);
    }
    for (let index = 0; index < steps.length; index += 1) {
      const stepName = steps[index];
      const wanted = reviewedReleaseSkip(apiName, stepName, stepIf[index], call, run?.event) ? "skipped" : "success";
      const matched = reported.filter((step) => step?.name === stepName && step.conclusion === wanted);
      const other = reported.filter((step) => step?.name === stepName && step.conclusion !== wanted);
      if (matched.length !== 1 || other.length !== 0) errors.push("step " + apiName + " / " + stepName);
    }
  }
  for (const name of REQUIRED_JOBS) if (!seen.has(name)) errors.push("workflow missing " + name);
  if (jobs.length !== REQUIRED_JOBS.length || input?.jobCount !== jobs.length ||
      new Set(jobs.map((job) => job?.name)).size !== jobs.length) errors.push("job count");
  for (const job of jobs) if (!REQUIRED_JOBS.includes(job?.name)) errors.push("unknown job " + job?.name);
  return { ok: errors.length === 0, errors };
}

export async function collectCiEvidence({ headSha, run, jobs, localScript, scriptPath, read }) {
  const refRaw = await read(["api", "repos/" + REPO + "/git/ref/heads/main"]);
  let remoteMainSha = "";
  try { remoteMainSha = JSON.parse(refRaw)?.object?.sha ?? ""; } catch { remoteMainSha = ""; }
  const readAt = (path, ref) => read(["api", "-H", "Accept: application/vnd.github.raw",
    "repos/" + REPO + "/contents/" + path + "?ref=" + ref]);
  const files = [];
  for (const path of WORKFLOW_PATHS) {
    files.push({ path, mainBytes: await readAt(path, remoteMainSha), headBytes: await readAt(path, headSha) });
  }
  return {
    trustAnchor: TRUST_ANCHOR,
    remoteMainSha,
    mainWorkflowSha: remoteMainSha,
    headSha,
    headWorkflowSha: headSha,
    files,
    localScript,
    mainScript: await readAt(scriptPath, remoteMainSha),
    run,
    jobs: jobs?.jobs,
    jobCount: jobs?.total_count,
  };
}
