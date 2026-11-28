import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { plan, issueOne } from "./issue-private-beta-invitation.mjs";

const env = { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "synthetic-test-only",
  MOTE_CLOUD_STAGING_DB_ID: "00000000-0000-0000-0000-000000000001",
  MOTE_STAGING_D1_CONFIRM: "mote-cloud-staging", MOTE_BETA_ISSUE_CONFIRM: "ISSUE_ONE_MOTE_STAGING_BETA_INVITATION" };
const config = plan(["--apply"], env, true);
const now = 1800000000000;
function fixture({ wrongDb = false, oldLedger = false, loseResponse = false, badReadback = false } = {}) {
  const db = new DatabaseSync(":memory:");
  const ledger = ["0001_core.sql","0002_auth.sql","0003_pairing_claim.sql","0004_native_beta_admission.sql"];
  for (const [i,name] of ledger.entries()) db.exec(readFileSync(new URL("../" + (i===3?"pending-migrations/":"migrations/") + name, import.meta.url),"utf8"));
  db.exec("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT)");
  for (const name of oldLedger ? ledger.slice(0,3) : ledger) db.prepare("INSERT INTO d1_migrations(name) VALUES (?)").run(name);
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({ url, options });
    if (!options.body) return Response.json({success:true,result:{name:wrongDb?"other":"mote-cloud-staging",uuid:config.database}});
    const {sql,params} = JSON.parse(options.body);
    const stmt = db.prepare(sql);
    if (sql.startsWith("INSERT")) {
      const result = stmt.run(...params);
      if (loseResponse) throw new Error("synthetic lost response");
      return Response.json({success:true,result:[{success:true,meta:{changes:Number(result.changes)}}]});
    }
    const results = stmt.all(...params);
    if (badReadback && sql.includes("invitation_hash")) results.length=0;
    return Response.json({success:true,result:[{success:true,results}]});
  };
  return {db,calls,run:()=>issueOne(config,{fetcher,clock:()=>now})};
}
test("operator requires exact confirmation, explicit apply and interactive output", () => {
  assert.throws(()=>plan([],env,true));
  assert.throws(()=>plan(["--apply"],env,false));
  assert.throws(()=>plan(["--apply"],{...env,MOTE_BETA_ISSUE_CONFIRM:"wrong"},true));
  assert.throws(()=>plan(["--apply"],{...env,MOTE_STAGING_D1_CONFIRM:"other"},true));
});
test("operator issues exactly one digest with bounded lifetimes and verifies readback",async()=>{
  const f=fixture();
  try {
    const issued=await f.run();
    assert.match(issued.invitation,/^[A-Za-z0-9_-]{43}$/);
    const rows=f.db.prepare("SELECT * FROM cloud_beta_invitations").all();
    assert.equal(rows.length,1);
    assert.equal(rows[0].invitation_hash,createHash("sha256").update(issued.invitation).digest("hex"));
    assert.equal(issued.expiresAtMs,now+86400000);
    assert.equal(issued.membershipExpiresAtMs,now+2592000000);
    assert.equal(JSON.stringify(f.calls).includes(issued.invitation),false);
    assert.equal(f.calls.filter(x=>x.options.body?.includes("INSERT")).length,1);
    assert.equal(f.calls.length,4);
  } finally {f.db.close();}
});
test("wrong target or missing candidate migration fails before writes",async()=>{
  for(const opts of [{wrongDb:true},{oldLedger:true}]){
    const f=fixture(opts);
    try {await assert.rejects(f.run());assert.equal(f.db.prepare("SELECT count(*) n FROM cloud_beta_invitations").get().n,0);}
    finally{f.db.close();}
  }
});
test("lost response or readback failure is uncertain and never retries",async()=>{
  for(const opts of [{loseResponse:true},{badReadback:true}]){
    const f=fixture(opts);
    try {
      await assert.rejects(f.run(),/^Error: ISSUANCE_UNCERTAIN_NO_RETRY digest=[0-9a-f]{64}$/);
      assert.equal(f.calls.filter(x=>x.options.body?.includes("INSERT")).length,1);
      assert.equal(f.db.prepare("SELECT count(*) n FROM cloud_beta_invitations").get().n,1);
    }finally{f.db.close();}
  }
});
