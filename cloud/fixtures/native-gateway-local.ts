// CI-only adapter: fixed loopback source, synthetic HTTPS origin, no public entrypoint.
import { createNativeBetaGateway } from "../../relay/src/cloud/nativeBetaGateway.js";
import { NativeBetaQuota as ProductionQuota } from "../../relay/src/cloud/nativeBetaQuotaObject.js";
// Test-only subclass, bound solely to the isolated loopback configuration.
// A real SQLite trigger aborts the second bucket write; production catch path
// must fail closed and the transaction must roll back the first write.
const QUOTA_FAULT_TRIGGER = "CREATE TEMP TRIGGER ci_quota_fault BEFORE INSERT ON quota_buckets WHEN NEW.bucket='global-day' BEGIN SELECT RAISE(ABORT,'ci quota fault'); END";
function quotaSnapshot(exec:(query:string)=>{toArray():Array<Record<string,unknown>>}):string{
  const hits=exec("SELECT COALESCE(SUM(hits),0) AS hits FROM quota_buckets").toArray()[0]?.hits;
  const clock=exec("SELECT COALESCE(MAX(last_ms),0) AS last_ms FROM quota_clock").toArray()[0]?.last_ms;
  return String(hits)+":"+String(clock);
}
export class NativeBetaQuota extends ProductionQuota {
  override async fetch(request:Request):Promise<Response>{
    if(request.headers.get("X-Mote-CI-SQL-Fault")!=="1")return super.fetch(request);
    const sql=this.ctx.storage.sql;
    const original=sql.exec.bind(sql);
    const drop=()=>{try{sql.exec=original;original("DROP TRIGGER IF EXISTS ci_quota_fault");}catch{/* witness is the header */}};
    let response:Response|undefined;
    let fired=false;
    let before="";
    try{
      original(QUOTA_FAULT_TRIGGER);
      const definition=String(original("SELECT sql FROM sqlite_temp_master WHERE type='trigger' AND name='ci_quota_fault'").toArray()[0]?.sql??"");
      const installed=definition.includes("ci_quota_fault")&&definition.includes("RAISE(ABORT,'ci quota fault')");
      if(!installed)return new Response(null,{status:503,headers:{"X-Mote-CI-SQL-Witness":"unproven"}});
      before=quotaSnapshot(original);
      (sql as {exec:typeof sql.exec}).exec=((query:string,...args:Array<string|number>)=>{
        try{return original(query,...args);}
        catch(error){
          const message=error instanceof Error?error.message:String(error);
          if(message.includes("ci quota fault")&&query.includes("INSERT INTO quota_buckets"))fired=true;
          throw error;
        }
      }) as typeof sql.exec;
      response=await super.fetch(request);
    }finally{drop();}
    const rolledBack=fired&&response?.status===503&&before!==""&&quotaSnapshot(original)===before;
    const headers=new Headers(response?.headers);
    headers.set("X-Mote-CI-SQL-Witness",rolledBack?"installed,fired,rolled-back":"unproven");
    return new Response(response?.body??null,{status:response?.status??503,headers});
  }
}
type Env=Parameters<ReturnType<typeof createNativeBetaGateway>>[1];
export default {
  async fetch(request:Request,env:Env):Promise<Response>{
    const url=new URL(request.url);
    if(url.protocol!=="http:"||url.hostname!=="127.0.0.1"||
        env.MOTE_NATIVE_GATEWAY_HOST!=="mote-native-local.example.test") return new Response(null,{status:503});
    // Only this CI fixture selects synthetic peers and a deliberately invalid
    // DO request. Neither adapter nor its test headers is in deployed config.
    if(url.pathname==="/__native_ci_ready" && request.method==="GET")return new Response(null,{status:204});
    if(url.pathname==="/__native_ci_revoke_b" && request.method==="POST" && env.MOTE_NATIVE_CLOUD && env.MOTE_CLOUD_STAGING_GATE){
      return env.MOTE_NATIVE_CLOUD.fetch(new Request("https://mote-native-local.example.test/__native_ci_revoke_b",{
        method:"POST",headers:{"X-Mote-Staging-Gate":env.MOTE_CLOUD_STAGING_GATE}
      }));
    }
    const peer=request.headers.get("X-Mote-CI-Peer")??"flow";
    const ip=({"flow":"192.0.2.1","a":"192.0.2.2","b":"192.0.2.3","c":"192.0.2.4"} as Record<string,string>)[peer];
    if(!ip)return new Response(null,{status:400});
    const handle=createNativeBetaGateway({edgePeer:()=>ip});
    let selected=env;
    if(request.headers.get("X-Mote-CI-Fault")==="quota" && env.MOTE_NATIVE_QUOTA){
      const q=env.MOTE_NATIVE_QUOTA;
      selected={...env,MOTE_NATIVE_QUOTA:{idFromName:name=>q.idFromName(name),get:id=>({fetch:()=>q.get(id).fetch(new Request("https://quota.internal/invalid"))})}};
    }
    let sqlWitness:string|null=null;
    if(request.headers.get("X-Mote-CI-Fault")==="quota-sql" && env.MOTE_NATIVE_QUOTA){
      const q=env.MOTE_NATIVE_QUOTA;
      selected={...env,MOTE_NATIVE_QUOTA:{idFromName:name=>q.idFromName(name),get:id=>({fetch:async req=>{
        const headers=new Headers(req.headers);headers.set("X-Mote-CI-SQL-Fault","1");
        const response=await q.get(id).fetch(new Request(req,{headers}));
        sqlWitness=response.headers.get("X-Mote-CI-SQL-Witness");
        return response;
      }})}};
    }
    const out=await handle(new Request("https://mote-native-local.example.test"+url.pathname+url.search,request),selected);
    if(request.headers.get("X-Mote-CI-Fault")!=="quota-sql")return out;
    const headers=new Headers(out.headers);
    headers.set("X-Mote-CI-SQL-Witness",sqlWitness??"unproven");
    return new Response(out.body,{status:out.status,headers});
  },
};
