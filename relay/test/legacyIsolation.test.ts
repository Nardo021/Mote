import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";

import type { AppleJwks } from "../src/cloud/appleIdentity.js";
import { CloudIdentityRepository, type CloudD1Database, type CloudD1Statement } from "../src/cloud/identityRepository.js";
import { NativeBetaIdentityRepository } from "../src/cloud/nativeBetaIdentity.js";
import { NativeBetaPairingRepository } from "../src/cloud/nativeBetaPairing.js";
import { CloudPairingRepository, pairingVerificationCode } from "../src/cloud/pairingRepository.js";
import { PrivateBetaAdmissionRepository } from "../src/cloud/privateBetaAdmission.js";
import { CloudTenantRealtime, type CloudRealtimeSocket, type CloudSocketAttachment } from "../src/cloud/realtimeCore.js";
import { createCloudStagingHandler, type CloudStagingEnv } from "../src/cloud/stagingWorker.js";
import {
  authorizeCloudCommandAdmission,
  authorizeCloudDeviceAdmission,
} from "../src/cloud/tenantAdmission.js";

const now = 1_800_000_000_000;
const audience = "com.nardo021.mote.testing.ios";
const gate = "test-only-private-staging-gate-not-for-apps";
const digest = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const poll = "p".repeat(43);
const credential = "d".repeat(43);
const deviceId = "44444444-4444-4444-8444-444444444444";
const registration = {
  deviceId,
  deviceName: "PC",
  platform: "windows" as const,
  deviceCredentialHash: digest(credential),
  pollSecretHash: digest(poll),
};
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const exported = publicKey.export({ format: "jwk" });
const jwks: AppleJwks = { keys: [{
  kid: "test-key", kty: "RSA", alg: "RS256", use: "sig", n: exported.n!, e: exported.e!,
}] };

class Statement implements CloudD1Statement {
  constructor(
    private readonly raw: DatabaseSync,
    private readonly sql: string,
    private readonly args: SQLInputValue[] = [],
  ) {}
  bind(...values: Array<string | number | null>): CloudD1Statement {
    return new Statement(this.raw, this.sql, values);
  }
  async first<T>(): Promise<T | null> {
    return (this.raw.prepare(this.sql).get(...this.args) ?? null) as T | null;
  }
  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.raw.prepare(this.sql).all(...this.args) as T[] };
  }
  async run(): Promise<{ meta: { changes: number } }> {
    return { meta: { changes: Number(this.raw.prepare(this.sql).run(...this.args).changes) } };
  }
}

function open(native: boolean): { raw: DatabaseSync; db: CloudD1Database } {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  for (const path of ["migrations/0001_core.sql", "migrations/0002_auth.sql", "migrations/0003_pairing_claim.sql"]) {
    raw.exec(readFileSync(new URL("../../cloud/" + path, import.meta.url), "utf8"));
  }
  if (native) {
    raw.exec(readFileSync(new URL("../../cloud/pending-migrations/0004_native_beta_admission.sql", import.meta.url), "utf8"));
  }
  return { raw, db: { prepare: (sql) => new Statement(raw, sql) } };
}

function ticketState(raw: DatabaseSync, ticketId: string) {
  return raw.prepare(
    "SELECT status, claimed_by_account_id FROM cloud_pairing_tickets WHERE id = ?",
  ).get(ticketId) as { status: string; claimed_by_account_id: string | null };
}

function deviceState(raw: DatabaseSync) {
  return raw.prepare(
    "SELECT owner_account_id, status FROM cloud_devices WHERE id = ?",
  ).get(deviceId) as { owner_account_id: string; status: string } | undefined;
}

async function nativeTicket() {
  const opened = open(true);
  const beta = new PrivateBetaAdmissionRepository(opened.db);
  const native = new NativeBetaIdentityRepository(opened.db);
  const invite = await beta.issueInvitation(now, now + 60_000, now + 900_000);
  const victim = await native.signInVerifiedSubject("victim-subject", invite.invitation, now);
  assert.ok(victim);
  const pair = new NativeBetaPairingRepository(opened.db);
  const start = await pair.issueStart(victim.accessToken, now);
  assert.ok(start);
  const ticket = await pair.create(start.pairingStart, registration, now);
  assert.ok(ticket);
  return { ...opened, beta, native, victim, pair, ticket };
}

class Socket implements CloudRealtimeSocket {
  attachment: CloudSocketAttachment | null = null;
  sent: string[] = [];
  closed: number[] = [];
  send(data: string) { this.sent.push(data); }
  close(code?: number) { this.closed.push(code ?? 0); }
  serializeAttachment(value: CloudSocketAttachment) { this.attachment = value; }
  deserializeAttachment() { return this.attachment; }
}

test("legacy approve, preview, poll and cancel cannot retarget a native ticket", async () => {
  const { raw, db, victim, ticket } = await nativeTicket();
  try {
    const legacyIdentity = new CloudIdentityRepository(db);
    const attackerId = await legacyIdentity.createOrGetAccount("attacker-subject", now);
    assert.ok(attackerId);
    const attacker = await legacyIdentity.issueSession(attackerId, now);
    assert.ok(attacker);
    const legacy = new CloudPairingRepository(db);
    assert.equal(await legacy.preview(ticket.ticketId, ticket.claimSecret, now), null);
    assert.equal(await legacy.approve(
      ticket.ticketId, ticket.claimSecret, attackerId, now,
    ), false);
    assert.equal(await legacy.poll(ticket.ticketId, poll, now), null);
    assert.equal(await legacy.cancel(ticket.ticketId, poll, now), null);
    assert.equal(await legacy.create(registration, now), null);
    const state = ticketState(raw, ticket.ticketId);
    assert.equal(state.status, "pending");
    assert.equal(state.claimed_by_account_id, null);
    assert.equal(deviceState(raw), undefined);
    assert.equal(pairingVerificationCode(ticket.ticketId, ticket.claimSecret), ticket.verificationCode);
    assert.equal(raw.prepare("SELECT owner_account_id FROM cloud_devices").get(), undefined);
    void victim;
  } finally { raw.close(); }
});

test("database trigger rejects a raw native approval for a different owner", async () => {
  const { raw, victim, ticket } = await nativeTicket();
  try {
    const attacker = randomUUID();
    raw.prepare(
      "INSERT INTO cloud_accounts (id, apple_subject, status, created_at_ms) VALUES (?, 'raw-attacker', 'active', ?)",
    ).run(attacker, now);
    assert.throws(() => raw.prepare(
      "UPDATE cloud_pairing_tickets SET status = 'approved', claimed_by_account_id = ? WHERE id = ?",
    ).run(attacker, ticket.ticketId));
    const state = ticketState(raw, ticket.ticketId);
    assert.equal(state.status, "pending");
    assert.equal(state.claimed_by_account_id, null);
    assert.equal(deviceState(raw), undefined);
    assert.equal(victim.accountId.length > 0, true);
  } finally { raw.close(); }
});

test("revoked and expired beta subjects stay out of every legacy session and device path", async () => {
  const { raw, db, beta, native, victim, pair, ticket } = await nativeTicket();
  try {
    assert.equal(await pair.approve(
      ticket.ticketId, ticket.claimSecret, victim.accessToken, ticket.verificationCode, now,
    ), true);
    assert.equal(deviceState(raw)?.owner_account_id, victim.accountId);
    const legacy = new CloudIdentityRepository(db);
    assert.equal(await legacy.issueSession(victim.accountId, now), null);
    assert.equal(await beta.revokeMember("victim-subject", now + 1), true);
    assert.equal(await native.authenticateAccess(victim.accessToken, now + 1), null);
    assert.equal(await legacy.authenticateAccess(victim.accessToken, now + 1), null);
    assert.equal(await legacy.rotateRefresh(victim.refreshToken, now + 1), null);
    assert.equal(await legacy.revokeAccessSession(victim.accessToken, now + 1), false);
    assert.equal((await legacy.listActiveDevices(victim.accountId)).length, 0);
    assert.equal(await legacy.revokeDevice(victim.accessToken, deviceId, now + 1), false);
    assert.equal(await authorizeCloudDeviceAdmission(db, deviceId, credential), null);
    const command = await authorizeCloudCommandAdmission(db, victim.accessToken, deviceId, "lock", now + 1);
    assert.equal(command.allowed, false);
    assert.equal(deviceState(raw)?.owner_account_id, victim.accountId);
    assert.equal(deviceState(raw)?.status, "active");
    assert.equal(await native.authenticateAccess(victim.accessToken, now + 1), null);

    const expired = open(true);
    try {
      const expiredBeta = new PrivateBetaAdmissionRepository(expired.db);
      const expiredNative = new NativeBetaIdentityRepository(expired.db);
      const invite = await expiredBeta.issueInvitation(now, now + 60_000, now + 120_000);
      const member = await expiredNative.signInVerifiedSubject("expired-subject", invite.invitation, now);
      assert.ok(member);
      const later = now + 120_000;
      const legacyExpired = new CloudIdentityRepository(expired.db);
      assert.equal(await legacyExpired.createOrGetAccount("expired-subject", later), null);
      assert.equal(await legacyExpired.issueSession(member.accountId, later), null);
      assert.equal(await legacyExpired.authenticateAccess(member.accessToken, later), null);
    } finally { expired.raw.close(); }
  } finally { raw.close(); }
});

test("legacy apple login rejects every existing beta subject and still admits a non-member", async () => {
  const opened = open(true);
  const beta = new PrivateBetaAdmissionRepository(opened.db);
  const native = new NativeBetaIdentityRepository(opened.db);
  const env: CloudStagingEnv = {
    CLOUD_DB: opened.db,
    MOTE_CLOUD_STAGING_ENABLED: "true",
    MOTE_CLOUD_STAGING_GATE: gate,
    APPLE_CLIENT_ID: audience,
  };
  const handler = createCloudStagingHandler({ now: () => now, jwks: async () => jwks });
  async function login(subject: string) {
    const challenge = await handler(new Request("https://staging.mote.test/cloud/v1/auth/challenge", {
      method: "POST", headers: { "X-Mote-Staging-Gate": gate },
    }), env);
    const issued = await challenge.json() as { challengeId: string; nonce: string };
    const header = Buffer.from(JSON.stringify({ kid: "test-key", alg: "RS256" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({
      iss: "https://appleid.apple.com", aud: audience, sub: subject,
      iat: Math.floor(now / 1000) - 20, exp: Math.floor(now / 1000) + 600, nonce: issued.nonce,
    })).toString("base64url");
    const message = `${header}.${payload}`;
    const identityToken = `${message}.${sign("RSA-SHA256", Buffer.from(message), privateKey).toString("base64url")}`;
    const response = await handler(new Request("https://staging.mote.test/cloud/v1/auth/apple", {
      method: "POST",
      headers: { "X-Mote-Staging-Gate": gate, "Content-Type": "application/json" },
      body: JSON.stringify({ challengeId: issued.challengeId, identityToken }),
    }), env);
    return response.status;
  }
  try {
    const invite = await beta.issueInvitation(now, now + 60_000, now + 900_000);
    assert.ok(await native.signInVerifiedSubject("legacy-blocked", invite.invitation, now));
    assert.equal(await beta.revokeMember("legacy-blocked", now + 1), true);
    assert.notEqual(await login("legacy-blocked"), 200);
    assert.equal(await login("ordinary-legacy-user"), 200);
    assert.equal(opened.raw.prepare(
      `SELECT count(*) AS n FROM cloud_sessions s JOIN cloud_accounts a ON a.id = s.account_id
       WHERE a.apple_subject = 'legacy-blocked' AND s.beta_invitation_hash IS NULL`,
    ).get()?.n, 0);
    assert.equal(opened.raw.prepare(
      `SELECT count(*) AS n FROM cloud_sessions s JOIN cloud_accounts a ON a.id = s.account_id
       WHERE a.apple_subject = 'legacy-blocked' AND s.beta_invitation_hash IS NOT NULL`,
    ).get()?.n, 1);
  } finally { opened.raw.close(); }
});

test("legacy realtime admission and hibernation restore reject a native device credential", async () => {
  const { raw, db, victim, pair, ticket } = await nativeTicket();
  try {
    assert.equal(await pair.approve(
      ticket.ticketId, ticket.claimSecret, victim.accessToken, ticket.verificationCode, now,
    ), true);
    const hub = new CloudTenantRealtime(db, victim.accountId, () => now);
    const socket = new Socket();
    hub.accept(socket, deviceId, credential);
    await hub.onMessage(socket, JSON.stringify({
      type: "auth", version: 1, device_id: deviceId, credential, platform: "windows", actions: ["lock"],
    }));
    assert.equal(socket.sent.some((frame) => JSON.parse(frame).status === "ok"), false);
    assert.equal(socket.closed.at(-1), 4401);

    const restored = new Socket();
    const hash = digest(credential);
    restored.attachment = {
      kind: "cloud-device",
      expectedDeviceId: deviceId,
      ownerAccountId: victim.accountId,
      connectionId: "55555555-5555-4555-8555-555555555555",
      openedAtMs: now,
      upgradeCredentialHash: hash,
      authenticatedDeviceId: deviceId,
      credentialHash: hash,
      lastHeartbeatMs: now,
      actions: ["lock"],
    };
    const resumed = new CloudTenantRealtime(db, victim.accountId, () => now);
    resumed.restore(restored);
    assert.equal(restored.closed.length, 0);
    await resumed.onMessage(restored, JSON.stringify({
      type: "heartbeat", version: 1, device_id: deviceId, sent_at: now,
    }));
    assert.equal(restored.closed.at(-1), 4401);
    const legacy = new CloudIdentityRepository(db);
    const attackerId = await legacy.createOrGetAccount("realtime-attacker", now);
    assert.ok(attackerId);
    const attacker = await legacy.issueSession(attackerId, now);
    assert.ok(attacker);
    const outcome = await resumed.command(attacker.accessToken, deviceId, "lock");
    assert.notEqual(outcome.httpStatus, 200);
    assert.equal(deviceState(raw)?.owner_account_id, victim.accountId);
    assert.equal(deviceState(raw)?.status, "active");
  } finally { raw.close(); }
});

test("pre-0004 legacy login and pairing keep working", async () => {
  const { raw, db } = open(false);
  const env: CloudStagingEnv = {
    CLOUD_DB: db, MOTE_CLOUD_STAGING_ENABLED: "true",
    MOTE_CLOUD_STAGING_GATE: gate, APPLE_CLIENT_ID: audience,
  };
  const handler = createCloudStagingHandler({ now: () => now, jwks: async () => jwks });
  try {
    const challenge = await handler(new Request("https://staging.mote.test/cloud/v1/auth/challenge", {
      method: "POST", headers: { "X-Mote-Staging-Gate": gate },
    }), env);
    const issued = await challenge.json() as { challengeId: string; nonce: string };
    const header = Buffer.from(JSON.stringify({ kid: "test-key", alg: "RS256" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({
      iss: "https://appleid.apple.com", aud: audience, sub: "legacy-only",
      iat: Math.floor(now / 1000) - 20, exp: Math.floor(now / 1000) + 600, nonce: issued.nonce,
    })).toString("base64url");
    const message = `${header}.${payload}`;
    const response = await handler(new Request("https://staging.mote.test/cloud/v1/auth/apple", {
      method: "POST",
      headers: { "X-Mote-Staging-Gate": gate, "Content-Type": "application/json" },
      body: JSON.stringify({
        challengeId: issued.challengeId,
        identityToken: `${message}.${sign("RSA-SHA256", Buffer.from(message), privateKey).toString("base64url")}`,
      }),
    }), env);
    assert.equal(response.status, 200);
    const pairing = new CloudPairingRepository(db);
    const created = await pairing.create({ ...registration, deviceId: "66666666-6666-4666-8666-666666666666" }, now);
    assert.ok(created);
    const body = await response.json() as { accountId: string };
    assert.equal(await pairing.approve(created.ticketId, created.claimSecret, body.accountId, now), true);
  } finally { raw.close(); }
});

test("partial schema, unknown schema and probe failure do not fall back to unisolated SQL", async () => {
  const partial = open(true);
  try {
    partial.raw.exec("DROP TRIGGER cloud_beta_invitation_immutable");
    const handler = createCloudStagingHandler({ now: () => now, jwks: async () => jwks });
    const env = {
      CLOUD_DB: partial.db, MOTE_CLOUD_STAGING_ENABLED: "true",
      MOTE_CLOUD_STAGING_GATE: gate, APPLE_CLIENT_ID: audience,
    };
    const challenge = await handler(new Request("https://staging.mote.test/cloud/v1/auth/challenge", {
      method: "POST", headers: { "X-Mote-Staging-Gate": gate },
    }), env);
    const issued = await challenge.json() as { challengeId: string; nonce: string };
    const header = Buffer.from(JSON.stringify({ kid: "test-key", alg: "RS256" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({
      iss: "https://appleid.apple.com", aud: audience, sub: "partial-schema",
      iat: Math.floor(now / 1000) - 20, exp: Math.floor(now / 1000) + 600, nonce: issued.nonce,
    })).toString("base64url");
    const message = `${header}.${payload}`;
    const response = await handler(new Request("https://staging.mote.test/cloud/v1/auth/apple", {
      method: "POST",
      headers: { "X-Mote-Staging-Gate": gate, "Content-Type": "application/json" },
      body: JSON.stringify({
        challengeId: issued.challengeId,
        identityToken: `${message}.${sign("RSA-SHA256", Buffer.from(message), privateKey).toString("base64url")}`,
      }),
    }), env);
    assert.equal(response.status, 503);
    assert.equal(partial.raw.prepare("SELECT count(*) AS n FROM cloud_accounts").get()?.n, 0);
    assert.equal(partial.raw.prepare("SELECT used_at_ms FROM cloud_auth_challenges").get()?.used_at_ms, null);
  } finally { partial.raw.close(); }

  const calls: string[] = [];
  const failing: CloudD1Database = {
    prepare(sql: string) {
      calls.push(sql);
      if (sql.includes("sqlite_master")) throw new Error("probe unavailable");
      return new Statement(new DatabaseSync(":memory:"), sql);
    },
  };
  await assert.rejects(() => new CloudIdentityRepository(failing).createOrGetAccount("subject", now));
  await assert.rejects(() => new CloudPairingRepository(failing).approve(deviceId, credential, randomUUID(), now));
  assert.equal(calls.some((sql) => sql.startsWith("INSERT INTO cloud_accounts") && !sql.includes("cloud_beta_invitations")), false);
  assert.equal(calls.some((sql) => sql.includes("UPDATE cloud_pairing_tickets") && !sql.includes("beta_start_hash")), false);
});
