// Private beta ingress only. The downstream Cloud Worker is unrouted.
type RecordValue = Record<string, unknown>;
type Service = { fetch(request: Request): Promise<Response> };
type GatewayEnv = Readonly<{
  MOTE_GATEWAY_ENABLED?: string;
  MOTE_GATEWAY_HOST?: string;
  MOTE_ACCESS_ISSUER?: string;
  MOTE_ACCESS_AUD?: string;
  MOTE_CLOUD_STAGING_GATE?: string;
  MOTE_CLOUD?: Service;
}>;
type Dependencies = Readonly<{ fetchKeys?: typeof fetch; now?: () => number }>;

const UUID = "[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
const GET = new RegExp("^/cloud/v1/(health|me|devices|ws/device/" + UUID + ")$");
const POST = new RegExp("^/cloud/v1/(auth/(challenge|apple)|session/(refresh|logout)|pairings(?:/" + UUID + "/(?:preview|approve|status|cancel))?|devices/" + UUID + "/(?:commands|revoke))$");
const TOKEN = /^[A-Za-z0-9_-]+$/;
function object(x: unknown): x is RecordValue {
  return x !== null && typeof x === "object" && !Array.isArray(x);
}
function json(s: string): unknown {
  if (!TOKEN.test(s)) throw new Error("bad encoding");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(Buffer.from(s, "base64url"))) as unknown;
}
function reply(status: number): Response {
  return new Response(JSON.stringify({ error: status === 503 ? "staging_unavailable" : status === 404 ? "not_found" : "access_denied" }), {
    status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}
async function boundedKeys(issuer: string, fetcher: typeof fetch): Promise<unknown[]> {
  const r = await fetcher(issuer + "/cdn-cgi/access/certs", {
    redirect: "error", signal: AbortSignal.timeout(4000), headers: { Accept: "application/json" },
  });
  if (!r.ok || !r.body) throw new Error("keys unavailable");
  const reader = r.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let bytes = 0, payload = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 65_536) { await reader.cancel(); throw new Error("key size"); }
      payload += decoder.decode(value, { stream: true });
    }
    payload += decoder.decode();
  } finally { reader.releaseLock(); }
  const document: unknown = JSON.parse(payload);
  if (!object(document) || !Array.isArray(document.keys) || document.keys.length > 32)
    throw new Error("invalid keyset");
  return document.keys as unknown[];
}
async function verify(token: string, issuer: string, audience: string, now: () => number, fetcher: typeof fetch): Promise<boolean> {
  if (token.length > 16_384 || typeof now !== "function") return false;
  const parts = token.split(".");
  const [head, payload, sig] = parts;
  if (parts.length !== 3 || !head || !payload || !sig || !TOKEN.test(sig)) return false;
  const header = json(head), claims = json(payload);
  if (!object(header) || !object(claims) || header.alg !== "RS256" ||
      typeof header.kid !== "string" || !header.kid || header.kid.length > 128 ||
      header.crit !== undefined || header.jku !== undefined || header.jwk !== undefined ||
      header.x5u !== undefined || (header.typ !== undefined && header.typ !== "JWT")) return false;
  const { iss, aud, exp, iat, nbf, sub, type } = claims;
  if (iss !== issuer || !Array.isArray(aud) || !aud.includes(audience) ||
      type !== "app" || typeof sub !== "string" || sub.length < 1 || sub.length > 256 ||
      !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) ||
      Number(exp) <= Number(iat) || Number(exp) - Number(iat) > 86400) return false;
  const keys = (await boundedKeys(issuer, fetcher)).filter(k => object(k) && k.kid === header.kid);
  const key = keys[0];
  if (keys.length !== 1 || !object(key) || key.kty !== "RSA" ||
      typeof key.n !== "string" || typeof key.e !== "string" ||
      (key.alg !== undefined && key.alg !== "RS256") ||
      (key.use !== undefined && key.use !== "sig")) return false;
  const publicKey = await crypto.subtle.importKey("jwk",
    { kty: "RSA", n: key.n, e: key.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const verified = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", publicKey,
    Buffer.from(sig, "base64url"), new TextEncoder().encode(head + "." + payload));
  if (!verified) return false;
  const nowSec = Math.floor(now() / 1000);
  if (!Number.isSafeInteger(nowSec) || nowSec <= 0) return false;
  return Number(iat) <= nowSec + 30 && Number(exp) > nowSec &&
    (nbf === undefined || (Number.isSafeInteger(nbf) && Number(nbf) <= nowSec));
}

export function createStagingGateway(deps: Dependencies = {}) {
  return async (request: Request, env: GatewayEnv): Promise<Response> => {
    const { MOTE_GATEWAY_HOST: host, MOTE_ACCESS_ISSUER: issuer, MOTE_ACCESS_AUD: aud,
      MOTE_CLOUD_STAGING_GATE: gate, MOTE_CLOUD: cloud } = env;
    // Strictly pinned server configuration; no defaults or caller-selected origin.
    if (env.MOTE_GATEWAY_ENABLED !== "true" || !host ||
        !/^[a-z0-9.-]+$/.test(host) || !issuer ||
        !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer) ||
        !aud || !/^[a-f0-9]{64}$/.test(aud) ||
        !gate || !/^[A-Za-z0-9_-]{43,128}$/.test(gate) || !cloud) return reply(503);
    const url = new URL(request.url);
    if (url.origin !== "https://" + host || url.search || url.hash ||
        !(request.method === "GET" && GET.test(url.pathname) ||
          request.method === "POST" && POST.test(url.pathname))) return reply(404);
    // Native clients are the only intended consumers. Do not enable CORS or
    // accept a cross-origin browser request using an ambient Access session.
    const origin = request.headers.get("Origin");
    if ((origin !== null && origin !== url.origin) || request.headers.get("Sec-Fetch-Site") === "cross-site")
      return reply(403);
    const jwt = request.headers.get("Cf-Access-Jwt-Assertion");
    if (!jwt) return reply(403);
    try {
      if (!await verify(jwt, issuer, aud, deps.now ?? Date.now, deps.fetchKeys ?? fetch))
        return reply(403);
    } catch { return reply(403); }

    // Strip all inbound credentials except the app's own Bearer token and
    // protocol headers. Never forward Access JWT/cookies or caller gate.
    const headers = new Headers();
    for (const name of ["Authorization", "Content-Type", "Upgrade", "Connection",
      "Sec-WebSocket-Key", "Sec-WebSocket-Version", "Sec-WebSocket-Protocol", "Sec-WebSocket-Extensions"]) {
      const v = request.headers.get(name);
      if (v !== null) headers.set(name, v);
    }
    headers.set("X-Mote-Staging-Gate", gate);
    // Preserve the request stream/upgrade and return the binding's response
    // directly (rebuilding a 101 response would drop its WebSocket).
    try { return await cloud.fetch(new Request(request, { headers, redirect: "manual" })); }
    catch { return reply(503); }
  };
}

export default { fetch: createStagingGateway() };
