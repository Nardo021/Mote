// CI-only adapter: fixed loopback source, synthetic HTTPS origin, no public entrypoint.
import { createNativeBetaGateway } from "../../relay/src/cloud/nativeBetaGateway.js";
export { NativeBetaQuota } from "../../relay/src/cloud/nativeBetaQuotaObject.js";
type Env=Parameters<ReturnType<typeof createNativeBetaGateway>>[1];
export default {
  async fetch(request:Request,env:Env):Promise<Response>{
    const url=new URL(request.url);
    if(url.protocol!=="http:"||url.hostname!=="127.0.0.1"||
        env.MOTE_NATIVE_GATEWAY_HOST!=="mote-native-local.example.test") return new Response(null,{status:503});
    // Fixture only, selected by compiled test entrypoint, not inbound headers.
    const handle=createNativeBetaGateway({edgePeer:()=> "192.0.2.1"});
    return handle(new Request("https://mote-native-local.example.test"+url.pathname+url.search,request),env);
  },
};
