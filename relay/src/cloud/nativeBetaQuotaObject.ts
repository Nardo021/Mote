import { DurableObject } from "cloudflare:workers";
import { NativeBetaRateLimiter, boundedNativeBetaBody } from "./nativeBetaRateLimit.js";

/** Candidate only. No active config exports or binds this class.
 * Future gateway must use one server-pinned idFromName for ALL requests,
 * and must never expose this internal endpoint or caller-controlled keys.
 */
export class NativeBetaQuota extends DurableObject<Record<string, unknown>> {
  private readonly limiter: NativeBetaRateLimiter;
  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    this.limiter = new NativeBetaRateLimiter({
      exec: (sql,...args) => ctx.storage.sql.exec(sql,...args).toArray(),
      transactionSync: fn => ctx.storage.transactionSync(fn),
    });
  }
  override async fetch(request: Request): Promise<Response> {
    if (request.method!=="POST" || request.url!=="https://quota.internal/consume") return new Response(null,{status:404});
    try {
      const body=await boundedNativeBetaBody(request,128,1000);
      if (!body) return new Response(null,{status:400});
      const data: unknown=JSON.parse(new TextDecoder("utf-8",{fatal:true,ignoreBOM:false}).decode(body));
      if (!data || typeof data!=="object" || Array.isArray(data) || Object.keys(data).length!==1 ||
        !("source" in data) || typeof data.source!=="string" || !/^[0-9a-f]{64}$/.test(data.source)) return new Response(null,{status:400});
      const result=this.limiter.consume(data.source,Date.now());
      return result.allowed ? new Response(null,{status:204}) :
        new Response(null,{status:429,headers:{"Retry-After":String(result.retryAfterSeconds)}});
    } catch { return new Response(null,{status:503}); }
  }
}
