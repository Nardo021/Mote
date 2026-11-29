import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { CloudD1Database,CloudD1Statement } from "../src/cloud/identityRepository.js";
import { CloudIdentityRepository } from "../src/cloud/identityRepository.js";
import { NativeBetaIdentityRepository } from "../src/cloud/nativeBetaIdentity.js";
import { NativeBetaPairingRepository } from "../src/cloud/nativeBetaPairing.js";
import { PrivateBetaAdmissionRepository } from "../src/cloud/privateBetaAdmission.js";
import { CloudPairingRepository } from "../src/cloud/pairingRepository.js";
import { authorizeNativeCloudDeviceAdmission,authorizeNativeCloudCommandAdmission,nativeDeviceDigestMatches,cloudTenantObjectKey } from "../src/cloud/tenantAdmission.js";
import { CloudTenantRealtime,type CloudRealtimeSocket,type CloudSocketAttachment } from "../src/cloud/realtimeCore.js";
type V=string|number|null;
class Statement implements CloudD1Statement {
  constructor(private raw:DatabaseSync,private sql:string,private args:V[]=[]){}
  bind(...values:V[]):CloudD1Statement{return new Statement(this.raw,this.sql,values)}
  async first<T>():Promise<T|null>{return (this.raw.prepare(this.sql).get(...this.args)??null) as T|null}
  async all<T>():Promise<{results:T[]}>{return {results:this.raw.prepare(this.sql).all(...this.args) as T[]}}
  async run():Promise<{meta:{changes:number}}>{return {meta:{changes:Number(this.raw.prepare(this.sql).run(...this.args).changes)}}}
}
const now=1_800_000_000_000;
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
function legacySession(raw: DatabaseSync, accountId: string) {
  const accessToken = "L".repeat(43), refreshToken = "M".repeat(43);
  raw.prepare(`INSERT INTO cloud_sessions (id, account_id, refresh_token_hash, access_token_hash, created_at_ms, expires_at_ms, access_expires_at_ms, beta_invitation_hash)
    VALUES ('77777777-7777-4777-8777-777777777777', ?, ?, ?, ?, ?, ?, NULL)`).run(
    accountId, digest(refreshToken), digest(accessToken), now, now + 86_400_000, now + 900_000);
  return { accessToken, refreshToken };
}
const poll="p".repeat(43);
const reg={deviceId:"44444444-4444-4444-8444-444444444444",deviceName:"PC",platform:"windows" as const,
  deviceCredentialHash:digest("d".repeat(43)),pollSecretHash:digest(poll)};
async function setup(){
  const raw=new DatabaseSync(":memory:");raw.exec("PRAGMA foreign_keys=ON");
  for(const path of ["migrations/0001_core.sql","migrations/0002_auth.sql","migrations/0003_pairing_claim.sql","pending-migrations/0004_native_beta_admission.sql"])
    raw.exec(readFileSync(new URL("../../cloud/"+path,import.meta.url),"utf8"));
  const db:CloudD1Database={prepare:sql=>new Statement(raw,sql)};
  const beta=new PrivateBetaAdmissionRepository(db),identity=new NativeBetaIdentityRepository(db);
  const signIn=async(subject:string)=>{
    const invite=await beta.issueInvitation(now,now+60_000,now+900_000);
    const session=await identity.signInVerifiedSubject(subject,invite.invitation,now);
    assert.ok(session);return session;
  };
  const a=await signIn("a"),b=await signIn("b");
  return {raw,db,beta,identity,a,b,pair:new NativeBetaPairingRepository(db)};
}
test("native pairing start requires tagged active session; one start admits one ticket",async()=>{
  const {raw,db,a,pair}=await setup();
  try{
    assert.equal(await new CloudIdentityRepository(db).issueSession(a.accountId,now),null);
    const legacy=legacySession(raw,a.accountId);
    assert.equal(await pair.issueStart(legacy.accessToken,now),null);
    assert.equal(await pair.issueStart("x".repeat(43),now),null);
    const start=await pair.issueStart(a.accessToken,now);assert.ok(start);
    assert.equal(raw.prepare("SELECT start_hash FROM cloud_beta_pairing_starts").get()?.start_hash,digest(start.pairingStart));
    assert.equal(await pair.create("x".repeat(43),reg,now),null);
    const results=await Promise.all([pair.create(start.pairingStart,reg,now),pair.create(start.pairingStart,{...reg,deviceId:"55555555-5555-4555-8555-555555555555"},now)]);
    assert.equal(results.filter(Boolean).length,1);
    const ticket=results.find(Boolean);assert.ok(ticket);
    assert.equal(await pair.cancel(ticket.ticketId,poll,now),"rejected");
    assert.equal(await pair.create(start.pairingStart,reg,now),null);
  }finally{raw.close()}
});
test("native QR preview and atomic device claim bind to intended beta account",async()=>{
  const {raw,a,b,pair}=await setup();
  try{
    const start=await pair.issueStart(a.accessToken,now);assert.ok(start);
    const t=await pair.create(start.pairingStart,reg,now);assert.ok(t);
    assert.equal(await pair.preview(t.ticketId,t.claimSecret,b.accessToken,now),null);
    assert.equal(await pair.approve(t.ticketId,t.claimSecret,b.accessToken,t.verificationCode,now),false);
    assert.equal(await pair.approve(t.ticketId,t.claimSecret,a.accessToken,"wrong",now),false);
    assert.equal((await pair.preview(t.ticketId,t.claimSecret,a.accessToken,now))?.verificationCode,t.verificationCode);
    assert.equal(await pair.approve(t.ticketId,t.claimSecret,a.accessToken,t.verificationCode,now),true);
    assert.equal(await pair.approve(t.ticketId,t.claimSecret,a.accessToken,t.verificationCode,now),false);
    assert.equal(raw.prepare("SELECT owner_account_id FROM cloud_devices").get()?.owner_account_id,a.accountId);
    assert.equal(await pair.poll(t.ticketId,poll,now),"approved");
    assert.equal(await pair.poll(t.ticketId,"x".repeat(43),now),null);
  }finally{raw.close()}
});
test("expiry, issuing-session logout, membership revocation and legacy tickets fail closed",async()=>{
  const {raw,db,beta,identity,a,b,pair}=await setup();
  try{
    const expired=await pair.issueStart(a.accessToken,now);assert.ok(expired);
    assert.equal(await pair.create(expired.pairingStart,reg,expired.expiresAtMs),null);
    const start=await pair.issueStart(a.accessToken,now);assert.ok(start);
    const ticket=await pair.create(start.pairingStart,reg,now);assert.ok(ticket);
    assert.equal(await identity.revokeAccessSession(a.accessToken,now+1),true);
    const again=await identity.signInVerifiedSubject("a",undefined,now+2);assert.ok(again);
    assert.equal(await pair.approve(ticket.ticketId,ticket.claimSecret,again.accessToken,ticket.verificationCode,now+2),false);
    const startB=await pair.issueStart(b.accessToken,now);assert.ok(startB);
    assert.equal(await beta.revokeMember("b",now+1),true);
    assert.equal(await pair.create(startB.pairingStart,{...reg,deviceId:"55555555-5555-4555-8555-555555555555"},now+2),null);
    const old=await new CloudPairingRepository(db).create({...reg,deviceId:"66666666-6666-4666-8666-666666666666"},now);assert.ok(old);
    assert.equal(await pair.preview(old.ticketId,old.claimSecret,again.accessToken,now+2),null);
    assert.equal(await pair.approve(old.ticketId,old.claimSecret,again.accessToken,old.verificationCode,now+2),false);
    assert.equal(await pair.poll(old.ticketId,poll,now+2),null);
  }finally{raw.close()}
});
test("device uniqueness collision rolls back approval",async()=>{
  const {raw,a,pair}=await setup();
  try{
    const start=await pair.issueStart(a.accessToken,now);assert.ok(start);
    const t=await pair.create(start.pairingStart,reg,now);assert.ok(t);
    raw.prepare("INSERT INTO cloud_devices(id,owner_account_id,name,platform,credential_hash,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,?)")
      .run("55555555-5555-4555-8555-555555555555",a.accountId,"Other","windows",reg.deviceCredentialHash,now,now);
    assert.equal(await pair.approve(t.ticketId,t.claimSecret,a.accessToken,t.verificationCode,now),false);
    assert.equal(await pair.poll(t.ticketId,poll,now),"pending");
    assert.equal(raw.prepare("SELECT count(*) AS n FROM cloud_devices").get()?.n,1);
  }finally{raw.close()}
});

async function approved(pair:NativeBetaPairingRepository,access:string){
  const s=await pair.issueStart(access,now);assert.ok(s);
  const t=await pair.create(s.pairingStart,reg,now);assert.ok(t);
  assert.equal(await pair.approve(t.ticketId,t.claimSecret,access,t.verificationCode,now),true);
}
class Socket implements CloudRealtimeSocket{
  attachment:CloudSocketAttachment|null=null;
  sent:string[]=[];closed:number[]=[];
  send(data:string){this.sent.push(data)}
  close(code?:number){this.closed.push(code??0)}
  serializeAttachment(a:CloudSocketAttachment){this.attachment=a}
  deserializeAttachment(){return this.attachment}
}
async function connect(hub:CloudTenantRealtime){
  const socket=new Socket();hub.accept(socket,reg.deviceId,"d".repeat(43));
  await hub.onMessage(socket,JSON.stringify({type:"auth",version:1,device_id:reg.deviceId,credential:"d".repeat(43),platform:"windows",actions:["lock"]}));
  return socket;
}
test("native device and command admission require approved bound ticket, exact proof and tagged owner session",async()=>{
  const {raw,db,a,b,pair,identity}=await setup();
  try{
    const oldId="55555555-5555-4555-8555-555555555555";
    raw.prepare("INSERT INTO cloud_devices(id,owner_account_id,name,platform,credential_hash,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,?)")
      .run(oldId,a.accountId,"Legacy","windows",digest("x".repeat(43)),now,now);
    assert.equal(await authorizeNativeCloudDeviceAdmission(db,oldId,"x".repeat(43),now),null);
    assert.equal((await authorizeNativeCloudCommandAdmission(db,a.accessToken,oldId,"lock",now)).allowed,false);
    await approved(pair,a.accessToken);
    const adm=await authorizeNativeCloudDeviceAdmission(db,reg.deviceId,"d".repeat(43),now);assert.ok(adm);
    assert.equal(cloudTenantObjectKey(adm),"mote-cloud-account:"+a.accountId);
    assert.equal(await authorizeNativeCloudDeviceAdmission(db,reg.deviceId,"x".repeat(43),now),null);
    assert.equal(await nativeDeviceDigestMatches(db,reg.deviceId,b.accountId,reg.deviceCredentialHash,now),false);
    assert.equal((await authorizeNativeCloudCommandAdmission(db,b.accessToken,reg.deviceId,"lock",now)).allowed,false);
    assert.equal(await new CloudIdentityRepository(db).issueSession(a.accountId,now),null);
    const legacy=legacySession(raw,a.accountId);
    assert.equal((await authorizeNativeCloudCommandAdmission(db,legacy.accessToken,reg.deviceId,"lock",now)).allowed,false);
    assert.equal((await authorizeNativeCloudCommandAdmission(db,a.accessToken,reg.deviceId,"unlock",now)).allowed,false);
    assert.equal((await authorizeNativeCloudCommandAdmission(db,a.accessToken,reg.deviceId,"lock",now,digest("wrong"))).allowed,false);
    assert.equal((await authorizeNativeCloudCommandAdmission(db,a.accessToken,reg.deviceId,"lock",now,reg.deviceCredentialHash)).allowed,true);
    assert.equal(await identity.revokeAccessSession(a.accessToken,now+1),true);
    assert.ok(await authorizeNativeCloudDeviceAdmission(db,reg.deviceId,"d".repeat(43),now+1));
    assert.equal((await authorizeNativeCloudCommandAdmission(db,a.accessToken,reg.deviceId,"lock",now+1)).allowed,false);
  }finally{raw.close()}
});
test("native realtime denies expired and revoked membership, including restored idle sockets",async()=>{
  const {raw,db,a,pair,beta}=await setup();
  let clock=now;
  try{
    await approved(pair,a.accessToken);
    const hub=new CloudTenantRealtime(db,a.accountId,()=>clock,true);
    const ws=await connect(hub);assert.equal(JSON.parse(ws.sent[0]??"{}").status,"ok");
    const legacyHub=new CloudTenantRealtime(db,a.accountId,()=>clock);
    const legacy=await connect(legacyHub);
    hub.restore(legacy);assert.equal(legacy.closed.at(-1),4401);
    const restored=new CloudTenantRealtime(db,a.accountId,()=>clock,true);restored.restore(ws);
    const pending=restored.command(a.accessToken,reg.deviceId,"lock");
    for(let i=0;i<20&&!ws.sent.some(x=>JSON.parse(x).type==="command");i++)await new Promise<void>(r=>setImmediate(r));
    const cmd=ws.sent.map(x=>JSON.parse(x)).find(x=>x.type==="command");assert.ok(cmd);
    await restored.onMessage(ws,JSON.stringify({type:"command_result",version:1,command_id:cmd.id,status:"completed",completed_at:now+1}));
    assert.equal((await pending).status,"completed");
    clock=now+2;assert.equal(await beta.revokeMember("a",clock),true);
    assert.equal(await authorizeNativeCloudDeviceAdmission(db,reg.deviceId,"d".repeat(43),clock),null);
    const sent=ws.sent.length;
    assert.equal((await restored.command(a.accessToken,reg.deviceId,"lock")).httpStatus,401);
    await restored.sweepNativeAdmission([ws]);assert.equal(ws.closed.at(-1),4401);
    assert.equal(ws.sent.length,sent);
  }finally{raw.close()}
});
test("native device admission denies membership expiry and revoked device",async()=>{
  const {raw,db,a,pair}=await setup();
  try{
    await approved(pair,a.accessToken);
    assert.equal(await nativeDeviceDigestMatches(db,reg.deviceId,a.accountId,reg.deviceCredentialHash,now+900_000),false);
    const hub=new CloudTenantRealtime(db,a.accountId,()=>now,true);
    const socket=await connect(hub);
    raw.prepare("UPDATE cloud_devices SET status='revoked' WHERE id=?").run(reg.deviceId);
    await hub.onMessage(socket,JSON.stringify({type:"heartbeat",version:1,device_id:reg.deviceId,sent_at:now}));
    assert.equal(socket.closed.at(-1),4401);
    assert.equal(await authorizeNativeCloudDeviceAdmission(db,reg.deviceId,"d".repeat(43),now),null);
  }finally{raw.close()}
});

test("final native dispatch SQL rejects revocation or D1 failure before frame emission",async()=>{
  for(const fault of ["membership","session","storage"] as const){
    const {raw,db,a,pair,beta,identity}=await setup();
    let injected=false;
    try{
      await approved(pair,a.accessToken);
      // Bind a hook to the final exact socket-digest query only. The initial
      // session and device checks succeed; then commit revocation before SQL.
      const wrapped:CloudD1Database={prepare(sql){
        const prepared=db.prepare(sql);
        if(!sql.includes("AND (? IS NULL OR d.credential_hash=?)"))return prepared;
        return {
          bind(...args:V[]){
            const bound=prepared.bind(...args);
            return {
              bind:(...more:V[])=>bound.bind(...more),
              all:<T>()=>bound.all<T>(),run:()=>bound.run(),
              async first<T>(){
                if(args.at(-1)===reg.deviceCredentialHash){
                  injected=true;
                  if(fault==="storage")throw new Error("synthetic D1 query fault");
                  if(fault==="membership")assert.equal(await beta.revokeMember("a",now),true);
                  else assert.equal(await identity.revokeAccessSession(a.accessToken,now),true);
                }
                return bound.first<T>();
              },
            };
          },
          first:<T>()=>prepared.first<T>(),all:<T>()=>prepared.all<T>(),run:()=>prepared.run(),
        };
      }};
      const hub=new CloudTenantRealtime(wrapped,a.accountId,()=>now,true);
      const ws=await connect(hub);
      assert.equal(JSON.parse(ws.sent[0]??"{}").status,"ok");
      if(fault==="storage")await assert.rejects(hub.command(a.accessToken,reg.deviceId,"lock"),/synthetic D1 query fault/);
      else assert.equal((await hub.command(a.accessToken,reg.deviceId,"lock")).httpStatus,404);
      assert.ok(injected);
      assert.equal(ws.sent.filter(x=>JSON.parse(x).type==="command").length,0);
    }finally{raw.close()}
  }
});
test("restored native attachment retains frame quota, not a fresh per-instance counter",async()=>{
  const {raw,db,a,pair}=await setup();
  try{
    await approved(pair,a.accessToken);
    const hub=new CloudTenantRealtime(db,a.accountId,()=>now,true);
    const ws=await connect(hub);
    const heartbeat=JSON.stringify({type:"heartbeat",version:1,device_id:reg.deviceId,sent_at:now});
    for(let i=0;i<59;i++)await hub.onMessage(ws,heartbeat);
    assert.equal(ws.attachment?.nativeFrameCount,60);
    const restored=new CloudTenantRealtime(db,a.accountId,()=>now,true);
    restored.restore(ws);
    const count=ws.sent.length;
    await restored.onMessage(ws,heartbeat);
    assert.equal(ws.closed.at(-1),4408);assert.equal(ws.sent.length,count);
  }finally{raw.close()}
});
