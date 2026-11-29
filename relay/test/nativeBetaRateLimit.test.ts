import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { NativeBetaRateLimiter, nativeBetaSourceKey, boundedNativeBetaBody, NativeBetaRequestError, NATIVE_BETA_LIMITS, type NativeBetaQuotaStorage } from "../src/cloud/nativeBetaRateLimit.js";

const now=1_800_000_000_000;
const key=(n:number)=>n.toString(16).padStart(64,"0");
const secret="s".repeat(43);
function fixture(){
  const db=new DatabaseSync(":memory:");
  let fail=false;
  const store:NativeBetaQuotaStorage={
    exec(sql,...args){
      if(fail && sql.startsWith("INSERT INTO quota_buckets") && args[0]==="global-day") throw new Error("synthetic storage failure");
      const stmt=db.prepare(sql);
      if(sql.startsWith("SELECT")) return stmt.all(...args);
      stmt.run(...args); return [];
    },
    transactionSync<T>(fn:()=>T):T{
      db.exec("BEGIN IMMEDIATE");
      try{const result=fn();db.exec("COMMIT");return result;}catch(error){db.exec("ROLLBACK");throw error;}
    },
  };
  return {db,store,limiter:new NativeBetaRateLimiter(store),fail:()=>{fail=true;}};
}
test("native quota normalizes IP and IPv6 prefix with secret-separated pseudonym",()=>{
  const a=nativeBetaSourceKey("192.0.2.1",secret);
  assert.equal(a,nativeBetaSourceKey("::ffff:192.0.2.1",secret));
  assert.equal(nativeBetaSourceKey("2001:db8:abcd:1::1",secret),nativeBetaSourceKey("2001:0db8:abcd:0001:beef::2",secret));
  assert.notEqual(a,nativeBetaSourceKey("192.0.2.1","t".repeat(43)));
  assert.notEqual(a,nativeBetaSourceKey("192.0.2.2",secret));
  assert.throws(()=>nativeBetaSourceKey("192.0.2.1, 192.0.2.2",secret));
  assert.throws(()=>nativeBetaSourceKey("192.0.2.1","weak"));
});
test("source and global minute limits share one transaction across limiter instances",()=>{
  const f=fixture();
  try{
    const second=new NativeBetaRateLimiter(f.store);
    for(let i=0;i<NATIVE_BETA_LIMITS.sourceMinute;i++)assert.equal(f.limiter.consume(key(1),now).allowed,true);
    assert.equal(second.consume(key(1),now).allowed,false);
    for(let i=0;i<NATIVE_BETA_LIMITS.sourceMinute;i++)assert.equal(second.consume(key(2),now).allowed,true);
    assert.equal(f.limiter.consume(key(3),now).allowed,false);
    assert.equal(f.db.prepare("SELECT count(*) n FROM quota_buckets WHERE bucket LIKE 'source:%'").get()?.n,2);
    assert.equal(second.consume(key(3),now+60000).allowed,true);
    assert.equal(f.db.prepare("SELECT count(*) n FROM quota_buckets WHERE end_ms<=?").get(now+60000)?.n,0);
  }finally{f.db.close();}
});
test("global daily cap persists across minute rollover and fresh limiter",()=>{
  const f=fixture();
  try{
    const day=Math.floor(now/86400000)*86400000;
    for(let i=0;i<NATIVE_BETA_LIMITS.globalDay;i++){
      const minute=Math.floor(i/60);
      assert.equal(f.limiter.consume(key(i%60),day+minute*60000+1).allowed,true);
    }
    const reopened=new NativeBetaRateLimiter(f.store);
    assert.equal(reopened.consume(key(7000),day+60*60000).allowed,false);
    assert.equal(reopened.consume(key(7000),day+86400000).allowed,true);
    assert.throws(()=>reopened.consume(key(1),day+60000));
  }finally{f.db.close();}
});
test("storage failure rolls back all bucket charges; invalid source cannot allocate",()=>{
  const f=fixture();
  try{
    assert.throws(()=>f.limiter.consume("raw-ip",now));
    f.fail();
    assert.throws(()=>f.limiter.consume(key(1),now));
    assert.equal(f.db.prepare("SELECT count(*) n FROM quota_buckets").get()?.n,0);
  }finally{f.db.close();}
});
const post=(body:string,headers:Record<string,string>={"Content-Type":"application/json"})=>new Request("https://example.test",{method:"POST",headers,body});
test("bounded body preserves bytes and accepts bodyless GET or POST",async()=>{
  const bytes=await boundedNativeBetaBody(post('{"x":1}'));
  assert.equal(new TextDecoder().decode(bytes!), '{"x":1}');
  assert.equal(await boundedNativeBetaBody(new Request("https://example.test")),null);
  assert.equal(await boundedNativeBetaBody(new Request("https://example.test",{method:"POST"})),null);
});
test("bounded body rejects actual oversize, false length, encodings and wrong content type",async()=>{
  const status=(n:number)=>(e:unknown)=>e instanceof NativeBetaRequestError&&e.status===n;
  await assert.rejects(boundedNativeBetaBody(post("12345"),4),status(413));
  await assert.rejects(boundedNativeBetaBody(post("12345",{"Content-Type":"application/json","Content-Length":"1"}),8),status(400));
  await assert.rejects(boundedNativeBetaBody(post("x",{"Content-Type":"application/json","Content-Length":"99999"})),status(413));
  await assert.rejects(boundedNativeBetaBody(post("x",{"Content-Type":"application/json","Content-Encoding":"gzip"})),status(415));
  await assert.rejects(boundedNativeBetaBody(post("x",{"Content-Type":"text/plain"})),status(415));
});
test("bounded body stops a stalled stream at its deadline",async()=>{
  const stream=new ReadableStream<Uint8Array>({start(){}});
  const request=new Request("https://example.test",{method:"POST",headers:{"Content-Type":"application/json"},body:stream,duplex:"half"} as RequestInit & {duplex:"half"});
  await assert.rejects(boundedNativeBetaBody(request,128,10),(e:unknown)=>e instanceof NativeBetaRequestError&&e.status===408);
});

test("workerd-style empty POST stream does not require JSON media type or trust declared zero",async()=>{
  const streamRequest=(chunks:Uint8Array[],headers:Record<string,string>={})=>new Request("https://example.test",{
    method:"POST",headers,body:new ReadableStream<Uint8Array>({start(controller){
      for(const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    }}),duplex:"half",
  } as RequestInit & {duplex:"half"});
  for(const headers of [{},{"Content-Length":"0"},{"Content-Type":"application/json"},{"Content-Type":"text/plain"}]){
    assert.equal(await boundedNativeBetaBody(streamRequest([],headers)),null);
    assert.equal(await boundedNativeBetaBody(streamRequest([new Uint8Array(0)],headers)),null);
  }
  const bytes=new TextEncoder().encode("{}");
  await assert.rejects(boundedNativeBetaBody(streamRequest([bytes])),(e:unknown)=>e instanceof NativeBetaRequestError&&e.status===415);
  await assert.rejects(boundedNativeBetaBody(streamRequest([bytes],{"Content-Length":"0"})),(e:unknown)=>e instanceof NativeBetaRequestError&&e.status===415);
  await assert.rejects(boundedNativeBetaBody(streamRequest([bytes],{"Content-Length":"0","Content-Type":"application/json"})),(e:unknown)=>e instanceof NativeBetaRequestError&&e.status===400);
  await assert.rejects(boundedNativeBetaBody(streamRequest([],{"Content-Length":"1","Content-Type":"application/json"})),(e:unknown)=>e instanceof NativeBetaRequestError&&e.status===400);
  await assert.rejects(boundedNativeBetaBody(streamRequest([],{"Content-Encoding":"gzip"})),(e:unknown)=>e instanceof NativeBetaRequestError&&e.status===415);
});
test("untyped POST stream with declared zero still requires EOF before deadline",async()=>{
  const request=new Request("https://example.test",{method:"POST",headers:{"Content-Length":"0"},
    body:new ReadableStream<Uint8Array>({start(){}}),duplex:"half"} as RequestInit & {duplex:"half"});
  await assert.rejects(boundedNativeBetaBody(request,128,10),(e:unknown)=>e instanceof NativeBetaRequestError&&e.status===408);
});
