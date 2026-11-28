import { boundedNativeBetaBody, NativeBetaRequestError, nativeBetaSourceKey, NATIVE_BETA_QUOTA_OBJECT } from "./nativeBetaRateLimit.js";

type Service = { fetch(request: Request): Promise<Response> };
type QuotaNamespace = { idFromName(name: string): unknown; get(id: unknown): Service };
export type NativeGatewayEnv = Readonly<{
  MOTE_NATIVE_GATEWAY_ENABLED?: string;
  MOTE_NATIVE_GATEWAY_HOST?: string;
  MOTE_CLOUD_STAGING_GATE?: string;
  MOTE_NATIVE_QUOTA_KEY?: string;
  MOTE_NATIVE_CLOUD?: Service;
  MOTE_NATIVE_QUOTA?: QuotaNamespace;
}>;
type Dependencies = Readonly<{ edgePeer?: (request: Request) => string | null; quotaDeadlineMs?: number }>;
const SECRET = /^[A-Za-z0-9_-]{43,128}$/;
const BEARER = /^Bearer [A-Za-z0-9_-]{32,128}$/;
const UUID = "[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
const GET = new RegExp("^/cloud/v1/(health|me|devices|ws/device/" + UUID + ")$");
const WS = new RegExp("^/cloud/v1/ws/device/" + UUID + "$");
const POST = new RegExp("^/cloud/v1/(auth/(challenge|apple)|session/(refresh|logout)|pairings(?:/start|/" + UUID + "/(?:preview|approve|status|cancel))?|devices/" + UUID + "/(?:commands|revoke))$");

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
/** Only for a direct Cloudflare HTTPS ingress. Never enable a service-binding,
 * workers.dev or preview alternative. Remote transition must verify direct
 * edge provenance and block Worker subrequests at WAF, including same-zone:
 * cf-connecting-ip may reflect a Worker-controlled x-real-ip otherwise.
 * These checks are defense in depth, not proof of live WAF configuration.
 */
export function directCloudflarePeer(request: Request): string | null {
  const cf: unknown = (request as Request & {cf?: unknown}).cf;
  if (!object(cf) || typeof cf.colo !== "string" || !/^[A-Z]{3}$/.test(cf.colo) ||
      cf.worker !== undefined || request.headers.has("CF-Worker") ||
      request.headers.has("X-Real-IP")) return null;
  const ip = request.headers.get("CF-Connecting-IP");
  if (!ip || ip === "2a06:98c0:3600::103") return null;
  return ip;
}
function reply(status: number, retry?: string): Response {
  const error = status === 503 ? "staging_unavailable" : status === 429 ? "rate_limited" :
    status === 404 ? "not_found" : status === 403 ? "access_denied" :
    status === 413 ? "request_too_large" : status === 408 ? "request_timeout" :
    status === 415 ? "unsupported_media_type" : "invalid_request";
  return new Response(JSON.stringify({error}), {status,headers:{
    "Content-Type":"application/json","Cache-Control":"no-store","X-Content-Type-Options":"nosniff",
    ...(retry === undefined ? {} : {"Retry-After":retry}),
  }});
}
async function charge(quota: QuotaNamespace, source: string, deadline: number): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const target = quota.get(quota.idFromName(NATIVE_BETA_QUOTA_OBJECT));
    const request = new Request("https://quota.internal/consume", {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({source}), redirect:"manual",
    });
    return await Promise.race([target.fetch(request), new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(new Error("quota timeout")), deadline);
    })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// DO transport can represent a bodyless 429 as an empty readable stream.
async function emptyQuotaResponse(response: Response, deadlineMs: number): Promise<boolean> {
  if (!response.body) return true;
  const reader=response.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout=new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("quota body timeout")),deadlineMs);});
  try {
    for (;;) {
      const {done,value}=await Promise.race([reader.read(),timeout]);
      if (done) return true;
      if (value.byteLength!==0) return false;
    }
  } catch { return false; }
  finally {
    if(timer!==undefined)clearTimeout(timer);
    void reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}

export function createNativeBetaGateway(deps: Dependencies = {}) {
  return async (request: Request, env: NativeGatewayEnv): Promise<Response> => {
    const {MOTE_NATIVE_GATEWAY_HOST:host,MOTE_CLOUD_STAGING_GATE:gate,MOTE_NATIVE_QUOTA_KEY:key,
      MOTE_NATIVE_CLOUD:cloud,MOTE_NATIVE_QUOTA:quota}=env;
    if (env.MOTE_NATIVE_GATEWAY_ENABLED!=="true" || !host ||
      !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) || host.length>253 ||
      !gate || !SECRET.test(gate) || !key || !SECRET.test(key) || key===gate || !cloud || !quota) return reply(503);
    const url=new URL(request.url);
    if (url.origin!=="https://"+host || url.username || url.password || url.search || url.hash ||
      !((request.method==="GET" && GET.test(url.pathname)) || (request.method==="POST" && POST.test(url.pathname)))) return reply(404);
    const origin=request.headers.get("Origin");
    if ((origin!==null && origin!==url.origin) || request.headers.get("Sec-Fetch-Site")==="cross-site") return reply(403);

    // Derive source before any body parsing, and charge even malformed or failed
    // native authentication attempts. No caller-supplied source, bucket or clock.
    let source: string;
    try {
      const ip=(deps.edgePeer ?? directCloudflarePeer)(request);
      if (!ip) return reply(403);
      source=nativeBetaSourceKey(ip,key);
    } catch { return reply(403); }
    try {
      const result=await charge(quota,source,deps.quotaDeadlineMs ?? 2000);
      if (result.status===429) {
        const retry=result.headers.get("Retry-After");
        if (!retry || !/^[1-9][0-9]{0,4}$/.test(retry) || Number(retry)>86400) {
          if(result.body)void result.body.cancel().catch(()=>{});
          return reply(503);
        }
        if(!await emptyQuotaResponse(result,Math.min(500,deps.quotaDeadlineMs ?? 2000)))return reply(503);
        return reply(429,retry);
      }
      if (result.status!==204 || result.body!==null) {
        if (result.body) void result.body.cancel().catch(()=>{});
        return reply(503);
      }
    } catch { return reply(503); }

    // Do not preserve cookies, Access assertions, origin, IP, caller gates,
    // internal owner headers, worker-version overrides or arbitrary headers.
    const headers=new Headers();
    const auth=request.headers.get("Authorization");
    if (auth!==null) {
      if (!BEARER.test(auth)) return reply(400);
      headers.set("Authorization",auth);
    }
    const ws=WS.test(url.pathname);
    const upgrade=request.headers.get("Upgrade");
    if (ws) {
      if (upgrade?.toLowerCase()!=="websocket") return reply(400);
      headers.set("Upgrade","websocket");
      headers.set("Connection","Upgrade");
      for (const name of ["Sec-WebSocket-Key","Sec-WebSocket-Version","Sec-WebSocket-Protocol","Sec-WebSocket-Extensions"]) {
        const value=request.headers.get(name);
        if (value!==null) {
          if (value.length>1024) return reply(400);
          headers.set(name,value);
        }
      }
    } else if (upgrade!==null) return reply(400);
    let body: ArrayBuffer | null;
    try { body=await boundedNativeBetaBody(request); }
    catch(error) { return reply(error instanceof NativeBetaRequestError ? error.status : 503); }
    if (body!==null) {
      const type=request.headers.get("Content-Type");
      if (!type) return reply(400);
      headers.set("Content-Type",type);
    }
    headers.set("X-Mote-Staging-Gate",gate);
    try {
      // Keep the runtime's upgrade request and response object intact.
      // POST reconstructs only already-bounded bytes, never original stream.
      const forwarded=request.method==="GET" ? new Request(request,{headers,redirect:"manual"}) :
        new Request(url.toString(),{method:"POST",headers,body,redirect:"manual"});
      return await cloud.fetch(forwarded);
    } catch { return reply(503); }
  };
}
