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
    const legacy=await new CloudIdentityRepository(db).issueSession(a.accountId,now);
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
