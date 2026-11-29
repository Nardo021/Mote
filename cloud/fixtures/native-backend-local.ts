// CI-only adapter: real native handler and real tenant DO; synthetic Apple keys only.
import { createCloudStagingHandler, type CloudStagingEnv } from "../../relay/src/cloud/stagingWorker.js";
import type { AppleJwks } from "../../relay/src/cloud/appleIdentity.js";
import { PrivateBetaAdmissionRepository } from "../../relay/src/cloud/privateBetaAdmission.js";
import { NativeBetaCloudTenant as ProductionTenant } from "../../relay/src/cloud/tenantDurableObject.js";
// CI-only lifecycle and deterministic queue probe. The test uses the real
// production superclass, same socket and storage. No probe is exported by
// the actual native backend. Instance marker changes only on construction.
export class NativeBetaCloudTenant extends ProductionTenant {
  private readonly ciInstance=crypto.randomUUID();
  override async webSocketMessage(ws:WebSocket,message:string|ArrayBuffer):Promise<void>{
    if(typeof message==="string" && message==="__native_ci_instance"){
      ws.send(JSON.stringify({type:"ci_instance",instance:this.ciInstance}));
      return;
    }
    if(typeof message==="string" && message==="__native_ci_queue_probe"){
      // Start nine handlers in the same event, without yielding between
      // admissions. Production queue counts one in-flight plus seven waiting;
      // the ninth must close with frame_backpressure, not reach D1.
      const a=ws.deserializeAttachment() as {authenticatedDeviceId?:string}|null;
      if(!a?.authenticatedDeviceId){ws.close(4401,"ci_missing_auth");return;}
      const frame=JSON.stringify({type:"heartbeat",version:1,device_id:a.authenticatedDeviceId,sent_at:Date.now()});
      await Promise.all(Array.from({length:9},()=>super.webSocketMessage(ws,frame)));
      return;
    }
    return super.webSocketMessage(ws,message);
  }
}
type Env=CloudStagingEnv & { MOTE_TEST_APPLE_JWKS?:string };
export default {
  async fetch(request:Request,env:Env):Promise<Response>{
    if(env.APPLE_CLIENT_ID!=="com.nardo021.mote.localci"||!env.MOTE_TEST_APPLE_JWKS)
      return new Response(null,{status:503});
    if(new URL(request.url).pathname==="/__native_ci_revoke_b" && request.method==="POST"){
      if(!env.CLOUD_DB||!env.MOTE_CLOUD_STAGING_GATE||request.headers.get("X-Mote-Staging-Gate")!==env.MOTE_CLOUD_STAGING_GATE)return new Response(null,{status:403});
      const revoked=await new PrivateBetaAdmissionRepository(env.CLOUD_DB).revokeMember("native-ci-b",Date.now());
      return new Response(JSON.stringify({revoked}),{status:revoked?200:409,headers:{"Content-Type":"application/json"}});
    }
    const keys=JSON.parse(Buffer.from(env.MOTE_TEST_APPLE_JWKS,"base64url").toString("utf8")) as AppleJwks;
    return createCloudStagingHandler({nativeBetaFull:true,jwks:async()=>keys})(request,env);
  },
};
