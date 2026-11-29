#!/usr/bin/env node
/** Isolated CI only: real workerd/D1/DO/service binding, synthetic Apple signatures.
 * Never touches remote D1 or performs physical OS locking. */
import assert from "node:assert/strict";
import {createHash,randomBytes,randomUUID,generateKeyPairSync,sign} from "node:crypto";
import {spawn,spawnSync} from "node:child_process";
import {mkdtempSync,rmSync,writeFileSync,unlinkSync,existsSync} from "node:fs";
import {tmpdir} from "node:os";
import {resolve,dirname,join} from "node:path";
import {fileURLToPath} from "node:url";
import http from "node:http";
import {once} from "node:events";
if(process.env.CI!=="true"||process.platform!=="linux"||process.argv.length!==2)throw new Error("Isolated CI only");
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..","..");
const wrangler=join(root,"node_modules/wrangler/bin/wrangler.js");
const backend="cloud/wrangler.native.integration.ci.jsonc";
const gateway="cloud/wrangler.native-gateway.integration.ci.jsonc";
const vars=join(root,"cloud/.dev.vars");
const port=8796,base="http://127.0.0.1:"+port;
const state=mkdtempSync(join(tmpdir(),"mote-native-ci-"));
const gate=randomBytes(32).toString("base64url"),internal=randomBytes(32).toString("base64url"),quotaKey=randomBytes(32).toString("base64url");
const inviteA=randomBytes(32).toString("base64url"),inviteB=randomBytes(32).toString("base64url");
const hash=s=>createHash("sha256").update(s).digest("hex");
const pair=generateKeyPairSync("rsa",{modulusLength:2048});
const keys=Buffer.from(JSON.stringify({keys:[{...pair.publicKey.export({format:"jwk"}),kid:"native-ci",alg:"RS256",use:"sig"}]})).toString("base64url");
const env={...process.env,CLOUDFLARE_API_TOKEN:"",CLOUDFLARE_ACCOUNT_ID:"",WRANGLER_SEND_METRICS:"false",CI:"true"};
let createdVars=false,worker;
const sockets=new Set();
function cli(args){
  const r=spawnSync(process.execPath,[wrangler,...args],{cwd:root,env,encoding:"utf8",maxBuffer:8_000_000,timeout:60_000});
  if(r.status!==0)throw new Error("Local Wrangler failed: "+args.slice(0,3).join(" "));
}
function appleToken(nonce,subject){
  const now=Math.floor(Date.now()/1000);
  const h=Buffer.from(JSON.stringify({alg:"RS256",kid:"native-ci",typ:"JWT"})).toString("base64url");
  const b=Buffer.from(JSON.stringify({iss:"https://appleid.apple.com",aud:"com.nardo021.mote.localci",sub:subject,nonce,iat:now-1,exp:now+300})).toString("base64url");
  return h+"."+b+"."+sign("RSA-SHA256",Buffer.from(h+"."+b),pair.privateKey).toString("base64url");
}
function wsFrame(value, opcode = 1) {
  const payload = Buffer.from(opcode === 1 ? JSON.stringify(value) : "");
  assert.ok(payload.length < 65536);
  const size = payload.length < 126 ? 2 : 4;
  const header = Buffer.alloc(size);
  header[0] = 0x80 | opcode;
  header[1] = 0x80 | (size === 2 ? payload.length : 126);
  if (size === 4) header.writeUInt16BE(payload.length, 2);
  const mask = randomBytes(4);
  const masked = Buffer.from(payload);
  for (let i = 0; i < payload.length; i++) masked[i] ^= mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}
class NativeWs {
  constructor(socket, head) {
    this.socket = socket;
    this.pending = [];
    this.waiters = [];
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.closeCode = null;
    this.closeReason = null;
    socket.on("data", data => this.receive(data));
    socket.on("close", () => {
      this.closed = true;
      for (const waiter of this.waiters) {clearTimeout(waiter.timeout); waiter.reject(new Error("WS closed")); }
      this.waiters = [];
    });
    socket.on("error", () => { this.closed = true; });
    if (head?.length) this.receive(head);
  }
  receive(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const opcode = this.buffer[0] & 0x0f;
      const hasMask = (this.buffer[1] & 0x80) !== 0;
      let length = this.buffer[1] & 0x7f;
      let pos = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2); pos = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        assert.ok(big < 1_000_000n);
        length = Number(big); pos = 10;
      }
      if (hasMask) pos += 4;
      if (this.buffer.length < pos + length) return;
      let payload = this.buffer.subarray(pos, pos + length);
      if (hasMask) {
        const key = this.buffer.subarray(pos - 4, pos);
        payload = Buffer.from(payload);
        for (let i = 0; i < length; i++) payload[i] ^= key[i % 4];
      }
      this.buffer = this.buffer.subarray(pos + length);
      if (opcode === 8) { this.closeCode=payload.length>=2?payload.readUInt16BE(0):null;this.closeReason=payload.length>=2?payload.subarray(2).toString("utf8"):null;this.closed = true; this.socket.destroy(); return; }
      if (opcode === 9) { this.socket.write(wsFrame({}, 10)); continue; }
      if (opcode !== 1) continue;
      let msg;
      try { msg = JSON.parse(payload.toString("utf8")); }
      catch { continue; }
      const idx = this.waiters.findIndex(w => w.predicate(msg));
      if (idx >= 0) {
        const [w] = this.waiters.splice(idx, 1);
        clearTimeout(w.timeout); w.resolve(msg);
      } else this.pending.push(msg);
    }
  }
  send(msg) { this.socket.write(wsFrame(msg)); }
  probe(text) { const payload=Buffer.from(text);const header=Buffer.from([0x81,0x80|payload.length]);assert.ok(payload.length<126);const mask=randomBytes(4);for(let i=0;i<payload.length;i++)payload[i]^=mask[i%4];this.socket.write(Buffer.concat([header,mask,payload])); }
  waitFor(predicate, timeoutMs = 8_000) {
    const found = this.pending.findIndex(predicate);
    if (found >= 0) return Promise.resolve(this.pending.splice(found, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timeout: undefined };
      waiter.timeout = setTimeout(() => {
        this.waiters = this.waiters.filter(w => w !== waiter);
        reject(new Error("Expected WebSocket frame missing"));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }
  close() { if (!this.closed) {this.socket.write(wsFrame({}, 8)); this.socket.end();} }
}

function connect(id,credential){
  return new Promise((resolve,reject)=>{
    const r=http.request({host:"127.0.0.1",port,path:"/cloud/v1/ws/device/"+id,headers:{
      Connection:"Upgrade",Upgrade:"websocket","Sec-WebSocket-Version":"13","Sec-WebSocket-Key":randomBytes(16).toString("base64"),
      ...(credential?{Authorization:"Bearer "+credential}:{}),"X-Mote-Cloud-Owner":"spoofed","X-Mote-Cloud-Internal":"spoofed","X-Mote-Staging-Gate":"spoofed"}});
    r.setTimeout(10000,()=>r.destroy(new Error("Upgrade timeout")));
    r.once("upgrade",(response,socket,head)=>{
      if(response.statusCode!==101){socket.destroy();reject(new Error("Not upgraded"));return;}
      sockets.add(socket);socket.once("close",()=>sockets.delete(socket));resolve(new NativeWs(socket,head));
    });
    r.once("response",res=>{
      const chunks=[];
      res.on("data",chunk=>chunks.push(chunk));
      res.on("end",()=>reject(new Error("WebSocket HTTP "+res.statusCode+" "+Buffer.concat(chunks).toString("utf8"))));
    });
    r.once("error",reject);r.end();
  });
}
async function call(path,{method="GET",token,body,peer="flow",fault}={}){
  const r=await fetch(base+path,{method,headers:{
    ...(token?{Authorization:"Bearer "+token}:{}),...(body!==undefined?{"Content-Type":"application/json"}:{}),
    "X-Mote-Staging-Gate":"spoofed","X-Forwarded-For":"198.51.100.1","X-Mote-CI-Peer":peer,...(fault?{"X-Mote-CI-Fault":fault}:{}),
  },...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(15000)});
  const text=await r.text();
  return {status:r.status,body:text?JSON.parse(text):null,retry:r.headers.get("Retry-After"),witness:r.headers.get("X-Mote-CI-SQL-Witness")};
}
async function startWorker(){
  worker=spawn(process.execPath,[wrangler,"dev","--config",gateway,"--config",backend,"--local","--ip","127.0.0.1","--port",String(port),"--persist-to",state],{cwd:root,env,detached:true,stdio:["ignore","pipe","pipe"]});
  // Drain output but never print generated tokens or fixture SQL.
  worker.stdout.resume();worker.stderr.resume();
  for(let i=0;i<75;i++){
    if(worker.exitCode!==null)throw Error("Local native runtime exited");
    try{if((await call("/__native_ci_ready")).status===204)return;}catch{}
    await new Promise(r=>setTimeout(r,400));
  }
  throw Error("Local native runtime not ready");
}
async function stopWorker(){
  if(!worker)return;
  const current=worker;worker=undefined;
  // The test runner is Linux; terminate the whole isolated Wrangler process
  // group, not only its parent. Keep the temporary persistence directory.
  const exited=current.exitCode!==null||current.signalCode!==null?Promise.resolve():once(current,"exit");
  try{process.kill(-current.pid,"SIGKILL");}catch(error){if(error?.code!=="ESRCH")throw error;}
  await exited;
}
async function waitClosed(device,attempts=50){
  for(let i=0;i<attempts&&!device.closed;i++)await new Promise(r=>setTimeout(r,100));
  assert.ok(device.closed,"native socket must close");
}
async function login(subject,invitation,expected=200){
  const c=await call("/cloud/v1/auth/challenge",{method:"POST"});assert.equal(c.status,201);
  const r=await call("/cloud/v1/auth/apple",{method:"POST",body:{challengeId:c.body.challengeId,
    identityToken:appleToken(c.body.nonce,subject),...(invitation?{invitation}:{})}});
  assert.equal(r.status,expected);return r.body;
}
async function main(){
  if(existsSync(vars))throw Error("Refuse existing .dev.vars");
  writeFileSync(vars,`MOTE_CLOUD_STAGING_GATE="${gate}"\nMOTE_CLOUD_INTERNAL_SECRET="${internal}"\nMOTE_NATIVE_QUOTA_KEY="${quotaKey}"\nMOTE_TEST_APPLE_JWKS="${keys}"\n`,{flag:"wx",mode:0o600});
  createdVars=true;
  cli(["d1","migrations","apply","CLOUD_DB","--local","--config",backend,"--persist-to",state]);
  cli(["d1","execute","CLOUD_DB","--local","--config",backend,"--persist-to",state,"--file","cloud/pending-migrations/0004_native_beta_admission.sql"]);
  const now=Date.now(),seed=join(state,"seed.sql");
  writeFileSync(seed,`INSERT INTO cloud_beta_invitations(invitation_hash,created_at_ms,expires_at_ms,membership_expires_at_ms) VALUES ('${hash(inviteA)}',${now-1000},${now+600000},${now+3600000}),('${hash(inviteB)}',${now-1000},${now+600000},${now+3600000});`,{mode:0o600});
  cli(["d1","execute","CLOUD_DB","--local","--config",backend,"--persist-to",state,"--file",seed]);
  await startWorker();
  assert.equal((await call("/cloud/v1/health")).status,200);
  assert.equal((await call("/cloud/v1/health",{fault:"quota"})).status,503);
  await login("native-uninvited",undefined,403);
  const a=await login("native-ci-a",inviteA),b=await login("native-ci-b",inviteB);
  await login("native-replay",inviteA,403);
  assert.equal((await call("/cloud/v1/me",{token:a.accessToken})).body.accountId,a.accountId);
  assert.equal((await call("/cloud/v1/me")).status,401);
  const id=randomUUID(),deviceSecret=randomBytes(32).toString("base64url"),pollSecret=randomBytes(32).toString("base64url");
  const start=await call("/cloud/v1/pairings/start",{method:"POST",token:a.accessToken});assert.equal(start.status,201);
  const registration={deviceId:id,deviceName:"Synthetic PC",platform:"windows",deviceCredentialHash:hash(deviceSecret),pollSecretHash:hash(pollSecret),pairingStart:start.body.pairingStart};
  const ticket=await call("/cloud/v1/pairings",{method:"POST",body:registration});assert.equal(ticket.status,201);
  assert.equal((await call("/cloud/v1/pairings",{method:"POST",body:registration})).status,409);
  const path="/cloud/v1/pairings/"+ticket.body.ticketId;
  const claim={claimSecret:ticket.body.claimSecret,confirmedCode:ticket.body.verificationCode};
  assert.equal((await call(path+"/preview",{method:"POST",token:b.accessToken,body:claim})).status,404);
  assert.equal((await call(path+"/approve",{method:"POST",token:a.accessToken,body:claim})).status,200);
  assert.equal((await call(path+"/status",{method:"POST",body:{pollSecret}})).body.status,"approved");
  assert.deepEqual((await call("/cloud/v1/devices",{token:a.accessToken})).body.devices.map(x=>x.id),[id]);
  assert.deepEqual((await call("/cloud/v1/devices",{token:b.accessToken})).body.devices,[]);
  const cmd=(token,action="lock")=>call("/cloud/v1/devices/"+id+"/commands",{method:"POST",token,body:{action}});
  assert.equal((await cmd(a.accessToken)).status,409);
  assert.equal((await cmd(b.accessToken)).status,404);
  assert.equal((await cmd(a.accessToken,"unlock")).status,422);
  await assert.rejects(connect(id),/WebSocket HTTP 401/);
  await assert.rejects(connect(id,randomBytes(32).toString("base64url")),/WebSocket HTTP 404/);
  let device=await connect(id,deviceSecret);
  device.send({type:"auth",version:1,device_id:id,credential:deviceSecret,platform:"windows",actions:["lock"]});
  assert.equal((await device.waitFor(x=>x.type==="auth_result")).status,"ok");
  const pending=cmd(a.accessToken);
  const frame=await device.waitFor(x=>x.type==="command");
  assert.equal(frame.action,"lock");assert.equal(frame.device_id,id);
  assert.equal((await cmd(a.accessToken)).status,429,"concurrent dispatch must not issue another lock");
  device.send({type:"command_result",version:1,command_id:frame.id,status:"completed",completed_at:Date.now()});
  const completed=await pending;assert.equal(completed.status,200);assert.equal(completed.body.status,"completed");
  // Auth and result are two charged frames; 58 more are allowed, the next
  // frame is rejected. This uses the real WebSocket/tenant path, not HTTP quota.
  for(let i=0;i<58;i++){
    device.send({type:"heartbeat",version:1,device_id:id,sent_at:Date.now()});
    assert.equal((await device.waitFor(x=>x.type==="heartbeat_ack")).type,"heartbeat_ack");
  }
  device.send({type:"heartbeat",version:1,device_id:id,sent_at:Date.now()});
  await waitClosed(device);
  device=await connect(id,deviceSecret);
  device.send({type:"auth",version:1,device_id:id,credential:deviceSecret,platform:"windows",actions:["lock"]});
  assert.equal((await device.waitFor(x=>x.type==="auth_result")).status,"ok");
  assert.equal((await call("/cloud/v1/devices/"+id+"/revoke",{method:"POST",token:a.accessToken})).status,204);
  assert.equal((await cmd(a.accessToken)).status,404);
  device.send({type:"heartbeat",version:1,device_id:id,sent_at:Date.now()});
  await waitClosed(device);
  await assert.rejects(connect(id,deviceSecret),/WebSocket HTTP 404/);
  console.log("NATIVE_BETA_LOCAL_SOCKET_PASS: bounded frames, concurrent lock rejection, revoked socket closed");
  console.log("NATIVE_BETA_LOCAL_FLOW_PASS: synthetic Apple signature, real D1 admission/pairing, owner isolation, service binding 101, lock result, revoke admission");
  // A second real local member owns a separate device. Hold 16 pre-auth
  // sockets, reject the 17th, then close and use a fresh authenticated socket.
  const idB=randomUUID(),secretB=randomBytes(32).toString("base64url"),pollB=randomBytes(32).toString("base64url");
  const startB=await call("/cloud/v1/pairings/start",{method:"POST",token:b.accessToken});assert.equal(startB.status,201);
  const ticketB=await call("/cloud/v1/pairings",{method:"POST",body:{deviceId:idB,deviceName:"Synthetic PC B",platform:"windows",deviceCredentialHash:hash(secretB),pollSecretHash:hash(pollB),pairingStart:startB.body.pairingStart}});
  assert.equal(ticketB.status,201);
  assert.equal((await call("/cloud/v1/pairings/"+ticketB.body.ticketId+"/approve",{method:"POST",token:b.accessToken,body:{claimSecret:ticketB.body.claimSecret,confirmedCode:ticketB.body.verificationCode}})).status,200);
  const held=await Promise.all(Array.from({length:16},()=>connect(idB,secretB)));
  assert.equal(held.length,16);
  let denied=null;
  try{await connect(idB,secretB);}catch(error){denied=error;}
  try{
    assert.ok(denied instanceof Error,"17th socket must be rejected");
    const marker="WebSocket HTTP 429 ";
    assert.equal(denied.message.startsWith(marker),true,denied.message);
    assert.deepEqual(JSON.parse(denied.message.slice(marker.length)),{error:"connection_limit"});
    console.log("NATIVE_BETA_CONNECTION_LIMIT_WITNESS "+denied.message.slice(marker.length));
  }finally{for(const s of held)s.close();}
  await Promise.all(held.map(s=>waitClosed(s)));
  // Deterministically schedule nine production message handlers together;
  // no fixture bypass for the queue implementation itself.
  let wsB=await connect(idB,secretB);
  wsB.send({type:"auth",version:1,device_id:idB,credential:secretB,platform:"windows",actions:["lock"]});
  assert.equal((await wsB.waitFor(x=>x.type==="auth_result")).status,"ok");
  wsB.probe("__native_ci_queue_probe");await waitClosed(wsB);
  assert.equal(wsB.closeCode,4408);assert.equal(wsB.closeReason,"frame_backpressure");
  console.log("NATIVE_BETA_LOCAL_QUEUE_PASS: actual production queue rejects ninth concurrent handler");
  // Real oversized frame is rejected before queueing or D1 query.
  wsB=await connect(idB,secretB);
  wsB.send({type:"auth",version:1,device_id:idB,credential:secretB,platform:"windows",actions:["lock"]});
  assert.equal((await wsB.waitFor(x=>x.type==="auth_result")).status,"ok");
  wsB.send({type:"heartbeat",version:1,device_id:idB,sent_at:Date.now(),padding:"x".repeat(9000)});
  await waitClosed(wsB);
  wsB=await connect(idB,secretB);
  wsB.send({type:"auth",version:1,device_id:idB,credential:secretB,platform:"windows",actions:["lock"]});
  assert.equal((await wsB.waitFor(x=>x.type==="auth_result")).status,"ok");
  // Let the hibernatable socket go idle, then require a different constructor
  // marker on the SAME connection. No traffic on this tenant during the wait.
  wsB.probe("__native_ci_instance");
  const before=(await wsB.waitFor(x=>x.type==="ci_instance")).instance;
  await new Promise(r=>setTimeout(r,12000));
  wsB.probe("__native_ci_instance");
  const after=(await wsB.waitFor(x=>x.type==="ci_instance")).instance;
  assert.notEqual(after,before,"local runtime must actually reconstruct the tenant");
  wsB.send({type:"heartbeat",version:1,device_id:idB,sent_at:Date.now()});
  assert.equal((await wsB.waitFor(x=>x.type==="heartbeat_ack")).type,"heartbeat_ack");
  console.log("NATIVE_BETA_LOCAL_HIBERNATION_PASS: reconstructed instance, same live socket, revalidated heartbeat");
  assert.equal((await call("/__native_ci_revoke_b",{method:"POST"})).status,200);
  assert.equal((await call("/cloud/v1/me",{token:b.accessToken})).status,401);
  assert.equal((await call("/cloud/v1/devices/"+idB+"/commands",{method:"POST",token:b.accessToken,body:{action:"lock"}})).status,401);
  await assert.rejects(connect(idB,secretB),/WebSocket HTTP 404/);
  // Send no frame: the real tenant alarm must close idle revoked membership.
  await waitClosed(wsB,250);
  console.log("NATIVE_BETA_LOCAL_MEMBERSHIP_PASS: tenant connection cap, oversized frame, real D1 revocation and idle alarm closure");
  // Use a fresh UTC minute so the functional flow cannot charge these buckets.
  // Bounded parallel batches retain real concurrency without saturating the
  // local HTTP connection pool. Failure includes counts, not credentials.
  const remain=60000-Date.now()%60000;
  await new Promise(r=>setTimeout(r,remain+250));
  const window=Math.floor(Date.now()/60000);
  const batch=async(peer,n)=>{
    const out=[];
    for(let i=0;i<n;i+=10)out.push(...await Promise.all(Array.from({length:Math.min(10,n-i)},()=>call("/cloud/v1/health",{peer}))));
    assert.equal(Math.floor(Date.now()/60000),window,"quota test crossed fixed minute");
    const counts={};
    for(const x of out)counts[x.status]=(counts[x.status]??0)+1;
    console.log("NATIVE_QUOTA_STATUS_COUNTS "+JSON.stringify({peer,counts}));
    assert.ok(out.every(x=>x.status===200||(x.status===429&&Number(x.retry)>0)),"unexpected quota response "+JSON.stringify(counts));
    return out;
  };
  // Fail an actual SQLite write within the quota transaction before the
  // first valid request. Exact 60/120 counts below prove no partial charge.
  const failed=await call("/cloud/v1/health",{peer:"a",fault:"quota-sql"});
  assert.equal(failed.status,503,"real SQLite fault must fail closed");
  assert.equal(failed.witness,"installed,fired,rolled-back","trigger install, fire and rollback must be witnessed");
  console.log("NATIVE_BETA_SQL_ROLLBACK_WITNESS "+failed.witness);
  const aOut=await batch("a",70);
  assert.equal(aOut.filter(x=>x.status===200).length,60);
  assert.equal(aOut.filter(x=>x.status===429).length,10);
  const bOut=await batch("b",60);
  assert.equal(bOut.filter(x=>x.status===200).length,60);
  assert.equal((await batch("c",1))[0].status,429,"global cap across sources");
  await stopWorker();
  await startWorker();
  assert.equal(Math.floor(Date.now()/60000),window,"restart crossed fixed minute");
  assert.equal((await batch("c",1))[0].status,429,"persistent global cap after runtime restart");
  console.log("NATIVE_BETA_LOCAL_QUOTA_PASS: exact source/global caps, concurrent real SQLite DO, Retry-After, runtime restart");

}
try{await main();}finally{
  for(const socket of sockets)socket.destroy();
  await stopWorker();
  if(createdVars)unlinkSync(vars);
  rmSync(state,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
