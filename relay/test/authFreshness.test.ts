import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";

import type { AppleJwks } from "../src/cloud/appleIdentity.js";
import { hashAppleNonce, verifyAppleIdentityToken } from "../src/cloud/appleIdentity.js";
import { createCloudStagingHandler, type CloudStagingEnv } from "../src/cloud/stagingWorker.js";
import { createStagingGateway } from "../src/cloud/stagingGateway.js";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { readFileSync } from "node:fs";
import type { CloudD1Database, CloudD1Statement } from "../src/cloud/identityRepository.js";

const start = 1_800_000_000_000;
const audience = "com.nardo021.mote.testing.ios";
const gate = "test-only-private-staging-gate-not-for-apps";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const exported = publicKey.export({ format: "jwk" });
const keys: AppleJwks = { keys: [{
  kid: "test-key", kty: "RSA", alg: "RS256", use: "sig", n: exported.n!, e: exported.e!,
}] };

class Statement implements CloudD1Statement {
  constructor(private readonly raw: DatabaseSync, private readonly sql: string, private readonly args: SQLInputValue[] = []) {}
  bind(...values: Array<string | number | null>): CloudD1Statement { return new Statement(this.raw, this.sql, values); }
  async first<T>(): Promise<T | null> { return (this.raw.prepare(this.sql).get(...this.args) ?? null) as T | null; }
  async all<T>(): Promise<{ results: T[] }> { return { results: this.raw.prepare(this.sql).all(...this.args) as T[] }; }
  async run(): Promise<{ meta: { changes: number } }> {
    return { meta: { changes: Number(this.raw.prepare(this.sql).run(...this.args).changes) } };
  }
}

function database(): { raw: DatabaseSync; db: CloudD1Database } {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  for (const name of ["0001_core.sql", "0002_auth.sql", "0003_pairing_claim.sql"]) {
    raw.exec(readFileSync(new URL(`../../cloud/migrations/${name}`, import.meta.url), "utf8"));
  }
  return { raw, db: { prepare: (sql) => new Statement(raw, sql) } };
}

function token(nonce: string, lifetimeSec: number, issuedAt = start): string {
  const header = Buffer.from(JSON.stringify({ kid: "test-key", alg: "RS256" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: "https://appleid.apple.com", aud: audience, sub: "fresh-user",
    iat: Math.floor(issuedAt / 1000) - 20,
    exp: Math.floor(issuedAt / 1000) + lifetimeSec,
    nonce,
  })).toString("base64url");
  const message = `${header}.${payload}`;
  return `${message}.${sign("RSA-SHA256", Buffer.from(message), privateKey).toString("base64url")}`;
}

function handlerFor(raw: DatabaseSync, db: CloudD1Database, clock: () => number, jwks: () => Promise<AppleJwks>) {
  const env: CloudStagingEnv = {
    CLOUD_DB: db, MOTE_CLOUD_STAGING_ENABLED: "true",
    MOTE_CLOUD_STAGING_GATE: gate, APPLE_CLIENT_ID: audience,
  };
  const handler = createCloudStagingHandler({ now: clock, jwks });
  return { env, handler };
}

async function challenge(raw: DatabaseSync, db: CloudD1Database, clock: () => number) {
  const { env, handler } = handlerFor(raw, db, clock, async () => keys);
  const response = await handler(new Request("https://staging.mote.test/cloud/v1/auth/challenge", {
    method: "POST", headers: { "X-Mote-Staging-Gate": gate },
  }), env);
  assert.equal(response.status, 201);
  return { ...(await response.json() as { challengeId: string; nonce: string; expiresAtMs: number }), env, handler };
}

test("challenge expiry during JWKS is not consumed and creates no session", async () => {
  const { raw, db } = database();
  let clock = start;
  try {
    const issued = await challenge(raw, db, () => clock);
    const { env, handler } = handlerFor(raw, db, () => clock, async () => {
      clock = issued.expiresAtMs + 1_000;
      return keys;
    });
    const response = await handler(new Request("https://staging.mote.test/cloud/v1/auth/apple", {
      method: "POST",
      headers: { "X-Mote-Staging-Gate": gate, "Content-Type": "application/json" },
      body: JSON.stringify({ challengeId: issued.challengeId, identityToken: token(issued.nonce, 900) }),
    }), env);
    assert.equal(response.status, 401);
    assert.equal(raw.prepare("SELECT used_at_ms FROM cloud_auth_challenges").get()?.used_at_ms, null);
    assert.equal(raw.prepare("SELECT count(*) AS n FROM cloud_sessions").get()?.n, 0);
  } finally { raw.close(); }
});

test("apple exp iat and nbf are judged with the clock after signature verification", async () => {
  const { raw, db } = database();
  let clock = start;
  try {
    const issued = await challenge(raw, db, () => clock);
    const { env, handler } = handlerFor(raw, db, () => clock, async () => {
      clock = start + 30_000;
      return keys;
    });
    const response = await handler(new Request("https://staging.mote.test/cloud/v1/auth/apple", {
      method: "POST",
      headers: { "X-Mote-Staging-Gate": gate, "Content-Type": "application/json" },
      body: JSON.stringify({ challengeId: issued.challengeId, identityToken: token(issued.nonce, 20) }),
    }), env);
    assert.equal(response.status, 401);
    assert.equal(raw.prepare("SELECT used_at_ms FROM cloud_auth_challenges").get()?.used_at_ms, null);
    const nonce = "post-verify-nonce-value-123456";
    let afterAwait = false;
    queueMicrotask(() => { afterAwait = true; });
    const identity = await verifyAppleIdentityToken(token(nonce, 600), keys, {
      audience, expectedNonceHash: hashAppleNonce(nonce), now: () => afterAwait ? start : start + 700_000,
    });
    assert.equal(identity.subject, "fresh-user");
  } finally { raw.close(); }
});

test("slow body hits the deadline, cancels the reader and leaves the challenge unused", async () => {
  const { raw, db } = database();
  let clock = start;
  let cancelled = false;
  try {
    const issued = await challenge(raw, db, () => clock);
    const { env, handler } = handlerFor(raw, db, () => clock, async () => keys);
    const body = new ReadableStream({
      pull(controller) {
        clock = start + 6_000;
        controller.enqueue(new TextEncoder().encode(JSON.stringify({
          challengeId: issued.challengeId, identityToken: token(issued.nonce, 600),
        })));
      },
      cancel() { cancelled = true; },
    });
    const response = await handler(new Request("https://staging.mote.test/cloud/v1/auth/apple", {
      method: "POST", headers: { "X-Mote-Staging-Gate": gate, "Content-Type": "application/json" }, body, duplex: "half",
    }), env);
    assert.equal(response.status, 408);
    assert.equal(cancelled, true);
    assert.equal(raw.prepare("SELECT used_at_ms FROM cloud_auth_challenges").get()?.used_at_ms, null);
    const oversized = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(20_000));
      },
      cancel() { cancelled = true; },
    });
    cancelled = false;
    const tooLarge = await handler(new Request("https://staging.mote.test/cloud/v1/auth/apple", {
      method: "POST", headers: { "X-Mote-Staging-Gate": gate }, body: oversized, duplex: "half",
    }), env);
    assert.equal(tooLarge.status, 400);
    assert.equal(cancelled, true);
  } finally { raw.close(); }
});

test("a blocked read after a late partial chunk keeps the original absolute deadline", async () => {
  const { raw, db } = database();
  let clock = start;
  let pulls = 0;
  let cancelled = false;
  try {
    const issued = await challenge(raw, db, () => clock);
    const { env, handler } = handlerFor(raw, db, () => clock, async () => keys);
    const body = new ReadableStream({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          clock = start + 4_999;
          controller.enqueue(new TextEncoder().encode("{"));
          return;
        }
      },
      cancel() {
        cancelled = true;
        return new Promise(() => undefined);
      },
    });
    const started = Date.now();
    const response = await Promise.race([
      handler(new Request("https://staging.mote.test/cloud/v1/auth/apple", {
        method: "POST", headers: { "X-Mote-Staging-Gate": gate, "Content-Type": "application/json" }, body, duplex: "half",
      }), env),
      new Promise<Response>((_, reject) => {
        setTimeout(() => reject(new Error("deadline extended")), 1_500);
      }),
    ]);
    assert.equal(response.status, 408);
    assert.equal(pulls >= 2, true);
    assert.equal(cancelled, true);
    assert.equal(Date.now() - started < 1_500, true);
    assert.equal(raw.prepare("SELECT used_at_ms FROM cloud_auth_challenges").get()?.used_at_ms, null);
  } finally { raw.close(); }
});

test("challenge replay loses and a normal login stamps the post-wait clock", async () => {
  const { raw, db } = database();
  let clock = start;
  try {
    const issued = await challenge(raw, db, () => clock);
    const { env, handler } = handlerFor(raw, db, () => clock, async () => {
      clock = start + 5_000;
      return keys;
    });
    const body = { challengeId: issued.challengeId, identityToken: token(issued.nonce, 600) };
    const first = await handler(new Request("https://staging.mote.test/cloud/v1/auth/apple", {
      method: "POST", headers: { "X-Mote-Staging-Gate": gate, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }), env);
    assert.equal(first.status, 200);
    const second = await handler(new Request("https://staging.mote.test/cloud/v1/auth/apple", {
      method: "POST", headers: { "X-Mote-Staging-Gate": gate, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }), env);
    assert.equal(second.status, 401);
    const row = raw.prepare("SELECT c.used_at_ms AS used_at_ms, s.created_at_ms AS created_at_ms FROM cloud_auth_challenges c, cloud_sessions s").get() as {
      used_at_ms: number; created_at_ms: number;
    };
    assert.equal(row.used_at_ms >= start + 5_000, true);
    assert.equal(row.created_at_ms >= start + 5_000, true);
    assert.notEqual(row.created_at_ms, start);
    assert.equal(raw.prepare("SELECT count(*) AS n FROM cloud_sessions").get()?.n, 1);
  } finally { raw.close(); }
});

test("access gateway rechecks exp after the key fetch", async () => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...pair.publicKey.export({ format: "jwk" }), kid: "gw", alg: "RS256", use: "sig" };
  const issuer = "https://example.cloudflareaccess.com";
  const aud = "b".repeat(64);
  let nowSec = 1_800_000_000;
  let forwards = 0;
  const head = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "gw" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({
    iss: issuer, aud: [aud], type: "app", sub: "gateway-user", iat: nowSec - 10, exp: nowSec + 20,
  })).toString("base64url");
  const message = `${head}.${body}`;
  const jwt = `${message}.${sign("RSA-SHA256", Buffer.from(message), pair.privateKey).toString("base64url")}`;
  const handler = createStagingGateway({
    now: () => nowSec * 1000,
    fetchKeys: async () => {
      nowSec += 30;
      return Response.json({ keys: [jwk] });
    },
  });
  const response = await handler(new Request("https://mote-test.example.test/cloud/v1/pairings", {
    method: "POST",
    headers: { "Cf-Access-Jwt-Assertion": jwt, "Content-Type": "application/json" },
    body: "{}",
  }), {
    MOTE_GATEWAY_ENABLED: "true", MOTE_GATEWAY_HOST: "mote-test.example.test",
    MOTE_ACCESS_ISSUER: issuer, MOTE_ACCESS_AUD: aud, MOTE_CLOUD_STAGING_GATE: "g".repeat(43),
    MOTE_CLOUD: { fetch: async () => { forwards += 1; return Response.json({ ok: true }); } },
  });
  assert.equal(response.status, 403);
  assert.equal(forwards, 0);
});
