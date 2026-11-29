import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { createStagingGateway } from "../src/cloud/stagingGateway.js";

const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...pair.publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" };
const issuer = "https://example.cloudflareaccess.com";
const aud = "a".repeat(64);
const host = "mote-test.example.test";
const now = 1_800_000_000;
const gate = "g".repeat(43);
const proof = "p".repeat(43);
const route = "/cloud/v1/pairings";
function jwt(changes: Record<string, unknown> = {}, headerChanges: Record<string, unknown> = {}) {
  const head = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: jwk.kid, ...headerChanges })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ iss: issuer, aud: [aud], type: "app",
    sub: "tester-id", iat: now - 10, exp: now + 3600, ...changes })).toString("base64url");
  return head + "." + body + "." + sign("RSA-SHA256", Buffer.from(head + "." + body), pair.privateKey).toString("base64url");
}
function harness() {
  let forwards = 0, keyFetches = 0;
  let last: Request | undefined;
  const handler = createStagingGateway({
    now: () => now * 1000,
    fetchKeys: async (input, init) => {
      keyFetches++;
      assert.equal(input, issuer + "/cdn-cgi/access/certs");
      assert.equal(init?.redirect, "error");
      return Response.json({ keys: [jwk] });
    },
  });
  const env = { MOTE_GATEWAY_ENABLED: "true", MOTE_GATEWAY_HOST: host,
    MOTE_ACCESS_ISSUER: issuer, MOTE_ACCESS_AUD: aud, MOTE_CLOUD_STAGING_GATE: gate,
    MOTE_CLOUD: { fetch: async (req: Request) => { forwards++; last = req; return Response.json({ ok: true }); } } };
  const request = (token?: string, path = route, method = "POST", headers: Record<string, string> = {}) =>
    new Request("https://" + host + path, { method, headers: { ...(token ? { "Cf-Access-Jwt-Assertion": token } : {}), ...headers },
      ...(method === "POST" ? { body: "{}" } : {}) });
  return { handler, env, request, forwards: () => forwards, keyFetches: () => keyFetches, last: () => last };
}
test("disabled or incomplete gateway never requests keys or invokes service", async () => {
  const h = harness();
  for (const config of [{ ...h.env, MOTE_GATEWAY_ENABLED: "false" },
    { ...h.env, MOTE_ACCESS_AUD: "" }, { ...h.env, MOTE_CLOUD_STAGING_GATE: "" }]) {
    assert.equal((await h.handler(h.request(jwt()), config)).status, 503);
  }
  assert.equal(h.forwards(), 0);
  assert.equal(h.keyFetches(), 0);
});
test("wrong audience, issuer, type, expiry, signature, or missing assertion never reaches service", async () => {
  const h = harness();
  const valid = jwt();
  const invalid = valid.slice(0, valid.lastIndexOf(".") + 1) + "A".repeat(342);
  for (const token of [undefined, jwt({ aud: ["b".repeat(64)] }), jwt({ iss: "https://other.cloudflareaccess.com" }),
    jwt({ exp: now }), jwt({ sub: "" }), jwt({ type: "org" }), jwt({ iat: now + 60 }),
    jwt({ nbf: now + 1 }), jwt({}, { alg: "none" }), jwt({}, { kid: "wrong" }), invalid]) {
    assert.equal((await h.handler(h.request(token), h.env)).status, 403);
  }
  assert.equal(h.forwards(), 0);
});
test("valid Access JWT keeps native application authorization and replaces privileged headers", async () => {
  const h = harness();
  const r = await h.handler(h.request(jwt(), route, "POST", {
    Authorization: "Bearer " + proof, "Content-Type": "application/json",
    "X-Mote-Staging-Gate": "spoof", "X-Mote-Cloud-Owner": "spoof", "X-Mote-Cloud-Internal": "spoof",
    Cookie: "CF_Authorization=untrusted", "CF-Access-Client-Secret": "spoof",
  }), h.env);
  assert.equal(r.status, 200);
  assert.equal(h.forwards(), 1);
  const req = h.last()!;
  assert.equal(req.headers.get("Authorization"), "Bearer " + proof);
  assert.equal(req.headers.get("X-Mote-Staging-Gate"), gate);
  for (const name of ["Cf-Access-Jwt-Assertion", "Cookie", "CF-Access-Client-Secret", "X-Mote-Cloud-Owner", "X-Mote-Cloud-Internal"])
    assert.equal(req.headers.get(name), null);
  assert.equal(await req.text(), "{}");
});
test("gateway restricts host, method, path, query and browser origin", async () => {
  const h = harness();
  for (const req of [h.request(jwt(), "/internal/ws/a", "GET"),
    h.request(jwt(), route + "?secret=value"), h.request(jwt(), route, "GET"),
    new Request("https://wrong.example.test/cloud/v1/health", { headers: { "Cf-Access-Jwt-Assertion": jwt() } })]) {
    assert.equal((await h.handler(req, h.env)).status, 404);
  }
  assert.equal((await h.handler(h.request(jwt(), route, "POST", { Origin: "https://wrong.example.test" }), h.env)).status, 403);
  assert.equal(h.forwards(), 0);
  assert.equal(h.keyFetches(), 0);
});
test("WebSocket upgrade header and app credential reach service unchanged", async () => {
  const h = harness();
  const path = "/cloud/v1/ws/device/11111111-1111-4111-8111-111111111111";
  assert.equal((await h.handler(h.request(jwt(), path, "GET", {
    Upgrade: "websocket", Connection: "Upgrade", Authorization: "Bearer " + proof,
    "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "synthetic",
  }), h.env)).status, 200);
  assert.equal(h.last()?.headers.get("Upgrade"), "websocket");
  assert.equal(h.last()?.headers.get("Authorization"), "Bearer " + proof);
});
