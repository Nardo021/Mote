// Mote PR #12 only. All unknown or unverified changes require full CI.
import { execFileSync } from "node:child_process";
import { readFileSync, appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const REPO = "Nardo021/Mote";
const BASE = "207dfbd7d7da7029eb23e3233f103aca2faeccb0";
const HEAD_REF = "feature/mote-private-staging-gateway-20261128";
const SHA = /^[0-9a-f]{40}$/;
const exact = new Set([
  "relay/tsconfig.json", "relay/tsconfig.test.json", "relay/tsconfig.worker.json",
]);
function gate(path) {
  return path.startsWith(".github/workflows/") ||
    path === "scripts/ci-scope.mjs" || path === "scripts/ci-scope.test.mjs" ||
    path === "docs/development-gates.md" ||
    /^cloud\/scripts\/(?:check-staging-preflight|deploy-disabled-.+|verify-staging-d1|ci-evidence(?:\.test)?|native-beta-evidence(?:\.test)?)\.mjs$/.test(path);
}
function allowed(path) {
  return typeof path === "string" && !gate(path) && (exact.has(path) ||
    /^(cloud\/(fixtures|scripts|pending-migrations)\/[^/]+|cloud\/wrangler\.[^/]+\.jsonc|docs\/cloud-[^/]+\.md|relay\/src\/cloud\/[^/]+\.ts|relay\/test\/(cloudStaging|stagingGateway|nativeBeta[A-Za-z]*|privateBetaAdmission)\.test\.ts)$/.test(path));
}
export function eligible(eventName,event) {
  const pr=event?.pull_request;
  return eventName==="pull_request" && event.number===12 &&
    ["opened","reopened","synchronize","labeled"].includes(event.action) &&
    pr?.draft===true && pr.head?.repo?.full_name===REPO &&
    pr.base?.repo?.full_name===REPO && pr.head.ref===HEAD_REF &&
    pr.base.sha===BASE && SHA.test(pr.head.sha??"") &&
    Array.isArray(pr.labels) && pr.labels.every(l=>typeof l?.name==="string"&&l.name!=="ci:full");
}
export function classify(eventName,event,paths) {
  return eligible(eventName,event) && Array.isArray(paths) && paths.length>0 &&
    paths.every(p=>typeof p==="string"&&allowed(p)) ? "native-draft" : "full";
}
export function determine(eventName,event,git=execFileSync) {
  if(!eligible(eventName,event)) return "full";
  try {
    const {base,head}=event.pull_request;
    git("git",["merge-base","--is-ancestor",base.sha,head.sha],{stdio:"ignore"});
    const raw=git("git",["diff","--name-only","-z","--no-renames",base.sha,head.sha,"--"],{encoding:"utf8",maxBuffer:2_000_000});
    if(typeof raw!=="string"||!raw.endsWith("\0"))return "full";
    return classify(eventName,event,raw.slice(0,-1).split("\0"));
  } catch {return "full";}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  let scope="full";
  try {scope=determine(process.env.GITHUB_EVENT_NAME,JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH,"utf8")));}
  catch {/* fail closed to full */}
  if(!process.env.GITHUB_OUTPUT)throw Error("Missing Actions output");
  appendFileSync(process.env.GITHUB_OUTPUT,"scope="+scope+"\n");
  console.log("MOTE_CI_SCOPE="+scope);
}
