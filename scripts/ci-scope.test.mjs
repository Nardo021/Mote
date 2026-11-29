import assert from "node:assert/strict";
import test from "node:test";
import {classify,determine} from "./ci-scope.mjs";
const base="207dfbd7d7da7029eb23e3233f103aca2faeccb0";
const event={number:12,action:"synchronize",pull_request:{draft:true,
 head:{ref:"feature/mote-private-staging-gateway-20261128",sha:"a".repeat(40),repo:{full_name:"Nardo021/Mote"}},
 base:{sha:base,repo:{full_name:"Nardo021/Mote"}},labels:[]}};
const paths=["relay/src/cloud/nativeBetaGateway.ts","cloud/scripts/test-native-beta-local.mjs","relay/tsconfig.json"];
const gates=[".github/workflows/ci.yml",".github/workflows/deploy-cloudflare.yml","scripts/ci-scope.mjs","scripts/ci-scope.test.mjs","docs/development-gates.md","cloud/scripts/deploy-disabled-private-stack.mjs","cloud/scripts/deploy-disabled-staging.mjs","cloud/scripts/deploy-disabled-native-stack.mjs","cloud/scripts/deploy-disabled-native-stack.test.mjs","cloud/scripts/check-staging-preflight.mjs","cloud/scripts/verify-staging-d1.mjs","cloud/scripts/ci-evidence.mjs","cloud/scripts/ci-evidence.test.mjs","cloud/scripts/native-beta-evidence.test.mjs"];
test("only known native draft scope is eligible",()=>{
 assert.equal(classify("pull_request",event,paths),"native-draft");
 for(const path of gates)assert.equal(classify("pull_request",event,[path]),"full");
 for(const path of ["windows/README.md","ios/a.swift","macos/a.swift","dashboard/a.ts","relay/src/worker/index.ts","package-lock.json","scripts/unrelated.mjs","cloud/migrations/0005.sql"])assert.equal(classify("pull_request",event,[...paths,path]),"full");
});
test("ready, manual, main, full label, fork, base drift and unknown events are full",()=>{
 for(const [name,e] of [["push",event],["workflow_dispatch",event],["pull_request",{...event,action:"ready_for_review"}],["pull_request",{...event,number:13}],["pull_request",{...event,pull_request:{...event.pull_request,draft:false}}],["pull_request",{...event,pull_request:{...event.pull_request,labels:[{name:"ci:full"}]}}],["pull_request",{...event,pull_request:{...event.pull_request,head:{...event.pull_request.head,repo:{full_name:"fork/Mote"}}}}],["pull_request",{...event,pull_request:{...event.pull_request,base:{...event.pull_request.base,sha:"b".repeat(40)}}}],["pull_request",{}]])assert.equal(classify(name,e,paths),"full");
});
test("git errors or incomplete diff force full, exact diff produces native draft",()=>{
 assert.equal(determine("pull_request",event,()=>{throw Error("git unavailable");}),"full");
 assert.equal(determine("pull_request",event,(_cmd,args)=>args[0]==="diff"?"relay/src/cloud/x.ts":"") ,"full");
 assert.equal(determine("pull_request",event,(_cmd,args)=>args[0]==="diff"?paths.join("\0")+"\0":"") ,"native-draft");
 assert.equal(classify("pull_request",event,[]),"full");
});
