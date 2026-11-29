import assert from "node:assert/strict";
import test from "node:test";
import { createNativeBetaGateway, directCloudflarePeer, type NativeGatewayEnv } from "../src/cloud/nativeBetaGateway.js";
import { nativeBetaSourceKey, NATIVE_BETA_QUOTA_OBJECT } from "../src/cloud/nativeBetaRateLimit.js";

const host="mote-test.example.test",gate="g".repeat(43),key="k".repeat(43),token="a".repeat(43);
const id="00000000-0000-4000-8000-000000000001";
const url="https://"+host;
function fixture(){
  const quotaRequests:Request[]=[];const names:string[]=[];const forwards:Request[]=[];
  let result:()=>Promise<Response>=async()=>new Response(null,{status:204});
  const downstream=new Response("fixture",{status:201});
  let service:()=>Promise<Response>=async()=>downstream;
  const env:NativeGatewayEnv={
    MOTE_NATIVE_GATEWAY_ENABLED:"true",MOTE_NATIVE_GATEWAY_HOST:host,MOTE_CLOUD_STAGING_GATE:gate,MOTE_NATIVE_QUOTA_KEY:key,
    MOTE_NATIVE_QUOTA:{idFromName(name){names.push(name);return name;},get(objectId){
      assert.equal(objectId,NATIVE_BETA_QUOTA_OBJECT);
      return {fetch:async request=>{quotaRequests.push(request);return result();}};
    }},
    MOTE_NATIVE_CLOUD:{fetch:async request=>{forwards.push(request);return service();}},
  };
  const handler=createNativeBetaGateway({edgePeer:()=> "192.0.2.1",quotaDeadlineMs:20});
  return {env,handler,quotaRequests,names,forwards,downstream,quota:(fn:()=>Promise<Response>)=>{result=fn;},service:(fn:()=>Promise<Response>)=>{service=fn;}};
}
function req(path:string,method="GET",headers:Record<string,string>={},body?:string){
  return new Request(url+path,{method,headers,...(body===undefined?{}:{body})});
}

test("native gateway disabled or incomplete configuration never charges or forwards",async()=>{
  const h=fixture();
  for(const env of [{...h.env,MOTE_NATIVE_GATEWAY_ENABLED:"false"},{...h.env,MOTE_NATIVE_QUOTA_KEY:gate},{...h.env,MOTE_NATIVE_GATEWAY_HOST:""},{...h.env,MOTE_NATIVE_CLOUD:undefined}]) {
    const clean=Object.fromEntries(Object.entries(env).filter(([,v])=>v!==undefined)) as NativeGatewayEnv;
    assert.equal((await h.handler(req("/cloud/v1/health"),clean)).status,503);
  }
  assert.equal(h.quotaRequests.length,0);assert.equal(h.forwards.length,0);
});
test("native gateway exact HTTPS origin, route, method and browser origin restrictions",async()=>{
  const h=fixture();
  for(const request of [new Request("http://"+host+"/cloud/v1/health"),new Request("https://other.example.test/cloud/v1/health"),req("/cloud/v1/health?x=1"),req("/cloud/v1/health","POST"),req("/internal/consume","POST"),req("/cloud/v1/invitations","POST"),req("/cloud/v1/pairings/start"),req("/cloud/v1/devices/"+id+"/commands","DELETE"),req("/cloud/v1/%68ealth")]){
    assert.equal((await h.handler(request,h.env)).status,404);
  }
  assert.equal((await h.handler(req("/cloud/v1/health","GET",{Origin:"https://attacker.example.test"}),h.env)).status,403);
  assert.equal(h.quotaRequests.length,0);assert.equal(h.forwards.length,0);
});
test("direct edge peer adapter refuses unproven metadata and known worker markers",()=>{
  const r=req("/cloud/v1/health","GET",{"CF-Connecting-IP":"192.0.2.1","X-Forwarded-For":"198.51.100.2"});
  assert.equal(directCloudflarePeer(r),null);
  Object.defineProperty(r,"cf",{value:{colo:"SYD"}});
  assert.equal(directCloudflarePeer(r),"192.0.2.1");
  for(const extra of [{"CF-Worker":"example.test"},{"X-Real-IP":"198.51.100.1"},{"CF-Connecting-IP":"2a06:98c0:3600::103"}]){
    const x=req("/cloud/v1/health","GET",{"CF-Connecting-IP":"192.0.2.1",...extra});
    Object.defineProperty(x,"cf",{value:{colo:"SYD"}});
    assert.equal(directCloudflarePeer(x),null);
  }
  const w=req("/cloud/v1/health","GET",{"CF-Connecting-IP":"192.0.2.1"});
  Object.defineProperty(w,"cf",{value:{colo:"SYD",worker:{upstream_zone:"example.test"}}});
  assert.equal(directCloudflarePeer(w),null);
});
test("native gateway charges fixed singleton and strips spoofed headers while preserving native request bytes",async()=>{
  const h=fixture();
  const body='{"example":"value"}';
  const response=await h.handler(req("/cloud/v1/pairings/start","POST",{
    "Content-Type":"application/json","Authorization":"Bearer "+token,"X-Mote-Staging-Gate":"forged",
    "X-Mote-Cloud-Owner":"forged","X-Mote-Cloud-Internal":"forged","Cookie":"bad=1",
    "Cf-Access-Jwt-Assertion":"ignored","X-Forwarded-For":"198.51.100.1","CF-Connecting-IP":"198.51.100.2",
    "Cloudflare-Workers-Version-Overrides":"forged","X-Mote-Source":"fake",
  },body),h.env);
  assert.equal(response,h.downstream);
  assert.deepEqual(h.names,[NATIVE_BETA_QUOTA_OBJECT]);
  const q=h.quotaRequests[0]!;
  assert.equal(q.url,"https://quota.internal/consume");
  assert.deepEqual(await q.json(),{source:nativeBetaSourceKey("192.0.2.1",key)});
  const forwarded=h.forwards[0]!;
  assert.equal(await forwarded.text(),body);
  assert.equal(forwarded.headers.get("Authorization"),"Bearer "+token);
  assert.equal(forwarded.headers.get("X-Mote-Staging-Gate"),gate);
  for(const name of ["Cookie","Cf-Access-Jwt-Assertion","X-Mote-Cloud-Owner","X-Mote-Cloud-Internal","X-Forwarded-For","CF-Connecting-IP","Cloudflare-Workers-Version-Overrides","X-Mote-Source"])assert.equal(forwarded.headers.get(name),null);
});
test("native gateway rate refusal, invalid quota reply, dependency error and timeout fail closed",async()=>{
  const h=fixture();
  h.quota(async()=>new Response(null,{status:429,headers:{"Retry-After":"30"}}));
  const denied=await h.handler(req("/cloud/v1/health"),h.env);
  assert.equal(denied.status,429);assert.equal(denied.headers.get("Retry-After"),"30");
  for(const fn of [async()=>new Response(null,{status:429}),async()=>new Response(null,{status:429,headers:{"Retry-After":"86401"}}),async()=>new Response("bad",{status:200}),async()=>{throw new Error("storage");},async()=>new Promise<Response>(()=>{})]){
    h.quota(fn);assert.equal((await h.handler(req("/cloud/v1/health"),h.env)).status,503);
  }
  assert.equal(h.quotaRequests.length,6);assert.equal(h.forwards.length,0);
});
test("native gateway charges before reading malformed, oversize or failed native requests",async()=>{
  const h=fixture();
  assert.equal((await h.handler(req("/cloud/v1/auth/apple","POST",{"Content-Type":"application/json"},"x".repeat(16385)),h.env)).status,413);
  assert.equal((await h.handler(req("/cloud/v1/pairings","POST",{"Content-Type":"text/plain"},"x"),h.env)).status,415);
  assert.equal((await h.handler(req("/cloud/v1/me","GET",{Authorization:"wrong"}),h.env)).status,400);
  h.service(async()=>{throw new Error("backend unavailable");});
  assert.equal((await h.handler(req("/cloud/v1/auth/challenge","POST"),h.env)).status,503);
  assert.equal(h.quotaRequests.length,4);assert.equal(h.forwards.length,1);
});
test("native gateway upgrade restricted to device route and downstream response is returned unchanged",async()=>{
  const h=fixture(),path="/cloud/v1/ws/device/"+id;
  assert.equal((await h.handler(req(path),h.env)).status,400);
  assert.equal((await h.handler(req("/cloud/v1/health","GET",{Upgrade:"websocket"}),h.env)).status,400);
  const response=await h.handler(req(path,"GET",{Upgrade:"websocket",Connection:"Upgrade",Authorization:"Bearer "+token,"Sec-WebSocket-Version":"13"}),h.env);
  assert.equal(response,h.downstream);
  assert.equal(h.forwards.length,1);
  assert.equal(h.forwards[0]!.headers.get("Upgrade"),"websocket");
  assert.equal(h.forwards[0]!.headers.get("Authorization"),"Bearer "+token);
  assert.equal(h.quotaRequests.length,3);
});

test("native quota denial accepts verified empty transport stream but rejects data or stalled stream",async()=>{
  const h=fixture(),headers={"Retry-After":"30"};
  const stream=(bytes?:Uint8Array)=>new ReadableStream<Uint8Array>({start(c){if(bytes)c.enqueue(bytes);c.close();}});
  for(const body of [stream(),stream(new Uint8Array(0))]){
    h.quota(async()=>new Response(body,{status:429,headers}));
    const r=await h.handler(req("/cloud/v1/health"),h.env);
    assert.equal(r.status,429);assert.equal(r.headers.get("Retry-After"),"30");
  }
  for(const body of [stream(new Uint8Array([1])),new ReadableStream<Uint8Array>({start(){}})]){
    h.quota(async()=>new Response(body,{status:429,headers}));
    assert.equal((await h.handler(req("/cloud/v1/health"),h.env)).status,503);
  }
  assert.equal(h.forwards.length,0);
});
