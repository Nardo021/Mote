// CI-only adapter: real native handler and real tenant DO; synthetic Apple keys only.
import { createCloudStagingHandler, type CloudStagingEnv } from "../../relay/src/cloud/stagingWorker.js";
import type { AppleJwks } from "../../relay/src/cloud/appleIdentity.js";
import { PrivateBetaAdmissionRepository } from "../../relay/src/cloud/privateBetaAdmission.js";
export { NativeBetaCloudTenant } from "../../relay/src/cloud/tenantDurableObject.js";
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
