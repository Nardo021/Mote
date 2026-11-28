// CI-only adapter: fixed loopback source, synthetic HTTPS origin, no public entrypoint.
import { createNativeBetaGateway } from "../../relay/src/cloud/nativeBetaGateway.js";
export { NativeBetaQuota } from "../../relay/src/cloud/nativeBetaQuotaObject.js";
type Env=Parameters<ReturnType<typeof createNativeBetaGateway>>[1];
export default {
  async fetch(request:Request,env:Env):Promise<Response>{
    const url=new URL(request.url);
    if(url.protocol!=="http:"||url.hostname!=="127.0.0.1"||
        env.MOTE_NATIVE_GATEWAY_HOST!=="mote-native-local.example.test") return new Response(null,{status:503});
    // Only this CI fixture selects synthetic peers and a deliberately invalid
    // DO request. Neither adapter nor its test headers is in deployed config.
    if(url.pathname==="/__native_ci_ready" && request.method==="GET")return new Response(null,{status:204});
    const peer=request.headers.get("X-Mote-CI-Peer")??"flow";
    const ip=({"flow":"192.0.2.1","a":"192.0.2.2","b":"192.0.2.3","c":"192.0.2.4"} as Record<string,string>)[peer];
    if(!ip)return new Response(null,{status:400});
    const handle=createNativeBetaGateway({edgePeer:()=>ip});
    let selected=env;
    if(request.headers.get("X-Mote-CI-Fault")==="quota" && env.MOTE_NATIVE_QUOTA){
      const q=env.MOTE_NATIVE_QUOTA;
      selected={...env,MOTE_NATIVE_QUOTA:{idFromName:name=>q.idFromName(name),get:id=>({fetch:()=>q.get(id).fetch(new Request("https://quota.internal/invalid"))})}};
    }
    return handle(new Request("https://mote-native-local.example.test"+url.pathname+url.search,request),selected);
  },
};
