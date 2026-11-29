// LOCAL INTEGRATION ONLY. Never a deployment entry point.
// The real gateway performs all JWT and header checks. This adapter provides
// a synthetic JWKS and a canonical HTTPS URL inside the local runtime.
import { createStagingGateway } from "../../relay/src/cloud/stagingGateway.js";

type Env = Parameters<ReturnType<typeof createStagingGateway>>[1] & {
  MOTE_TEST_JWKS?: string;
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname !== "127.0.0.1" || url.protocol !== "http:" ||
        env.MOTE_GATEWAY_HOST !== "mote-gateway-local.example.test" ||
        env.MOTE_ACCESS_ISSUER !== "https://mote-local-ci.cloudflareaccess.com" ||
        !env.MOTE_TEST_JWKS) return new Response(null, { status: 503 });
    const handle = createStagingGateway({
      fetchKeys: async (input) => {
        if (input !== "https://mote-local-ci.cloudflareaccess.com/cdn-cgi/access/certs")
          throw new Error("Unexpected synthetic key URL");
        return new Response(Buffer.from(env.MOTE_TEST_JWKS!, "base64url").toString("utf8"),
          { headers: { "Content-Type": "application/json" } });
      },
    });
    // No external network, no production TLS override. Preserve WS headers
    // and body. The real service binding forwards the actual 101 response.
    return handle(new Request("https://mote-gateway-local.example.test" + url.pathname + url.search, request), env);
  },
};
