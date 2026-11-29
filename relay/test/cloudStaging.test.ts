import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";

import type { AppleJwks } from "../src/cloud/appleIdentity.js";
import { CloudIdentityRepository, type CloudD1Database, type CloudD1Statement } from "../src/cloud/identityRepository.js";
import { PrivateBetaAdmissionRepository } from "../src/cloud/privateBetaAdmission.js";
import { NativeBetaIdentityRepository } from "../src/cloud/nativeBetaIdentity.js";
import { authorizeCloudCommandAdmission, authorizeCloudDeviceAdmission, cloudTenantObjectKey } from "../src/cloud/tenantAdmission.js";
import {
  createCloudStagingHandler,
  type CloudStagingEnv,
} from "../src/cloud/stagingWorker.js";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const exported = publicKey.export({ format: "jwk" });
const jwks: AppleJwks = { keys: [{
  kid: "test-key", kty: "RSA", alg: "RS256", use: "sig", n: exported.n!, e: exported.e!,
}] };
const nowMs = 1_800_000_000_000;
const audience = "com.nardo021.mote.testing.ios";
const gate = "test-only-private-staging-gate-not-for-apps";
const db1 = readFileSync(new URL("../../cloud/migrations/0001_core.sql", import.meta.url), "utf8");
const db2 = readFileSync(new URL("../../cloud/migrations/0002_auth.sql", import.meta.url), "utf8");
const db3 = readFileSync(new URL("../../cloud/migrations/0003_pairing_claim.sql", import.meta.url), "utf8");

class SqliteStatement implements CloudD1Statement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    private readonly args: SQLInputValue[] = [],
    private readonly countTriggerWrites = false,
  ) {}
  bind(...values: Array<string | number | null>): CloudD1Statement {
    return new SqliteStatement(this.db, this.sql, values, this.countTriggerWrites);
  }
  async first<T>(): Promise<T | null> {
    return (this.db.prepare(this.sql).get(...this.args) ?? null) as T | null;
  }
  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.db.prepare(this.sql).all(...this.args) as T[] };
  }
  async run(): Promise<{ meta: { changes: number } }> {
    const result = this.db.prepare(this.sql).run(...this.args);
    // D1 counts both UPDATE and trigger INSERT; node:sqlite counts just UPDATE.
    const triggered = this.countTriggerWrites && result.changes > 0 &&
      this.sql.includes("UPDATE cloud_pairing_tickets") &&
      this.sql.includes("SET status = 'approved'");
    return { meta: { changes: Number(result.changes) + (triggered ? 1 : 0) } };
  }
}
function newDb(countTriggerWrites = false, nativeBeta = false): { raw: DatabaseSync; binding: CloudD1Database } {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  raw.exec(db1);
  raw.exec(db2);
  raw.exec(db3);
  if (nativeBeta) raw.exec(readFileSync(new URL("../../cloud/pending-migrations/0004_native_beta_admission.sql", import.meta.url), "utf8"));
  return { raw, binding: { prepare: (sql) => new SqliteStatement(raw, sql, [], countTriggerWrites) } };
}

function appleToken(nonce: string, subject: string): string {
  const header = Buffer.from(JSON.stringify({ kid: "test-key", alg: "RS256" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: "https://appleid.apple.com", aud: audience, sub: subject,
    iat: Math.floor(nowMs / 1_000) - 20, exp: Math.floor(nowMs / 1_000) + 600,
    nonce,
  })).toString("base64url");
  const message = `${header}.${payload}`;
  return `${message}.${sign("RSA-SHA256", Buffer.from(message), privateKey).toString("base64url")}`;
}

function harness(countTriggerWrites = false, nativeBeta = false, nativeFull = false, extraEnv: Partial<CloudStagingEnv> = {}) {
  const { raw, binding } = newDb(countTriggerWrites, nativeBeta || nativeFull);
  const env: CloudStagingEnv = {
    CLOUD_DB: binding,
    MOTE_CLOUD_STAGING_ENABLED: "true",
    MOTE_CLOUD_STAGING_GATE: gate,
    APPLE_CLIENT_ID: audience,
    ...extraEnv,
  };
  const handler = createCloudStagingHandler({ now: () => nowMs, jwks: async () => jwks,
    ...(nativeFull ? { nativeBetaFull: true as const } : nativeBeta ? { nativeBetaIdentityOnly: true as const } : {}) });
  async function request(
    path: string, method = "GET", body?: unknown, token?: string, customGate?: string,
  ): Promise<{ status: number; body: any }> {
    const response = await handler(new Request(`https://staging.mote.test${path}`, {
      method,
      headers: {
        "X-Mote-Staging-Gate": customGate ?? gate,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env);
    const result = await response.text();
    return { status: response.status, body: result ? JSON.parse(result) as unknown : null };
  }
  async function signIn(subject: string) {
    const challenge = await request("/cloud/v1/auth/challenge", "POST");
    assert.equal(challenge.status, 201);
    const login = await request("/cloud/v1/auth/apple", "POST", {
      challengeId: challenge.body.challengeId,
      identityToken: appleToken(challenge.body.nonce, subject),
    });
    assert.equal(login.status, 200);
    return { login: login.body, challenge };
  }
  return { raw, binding, env, handler, request, signIn };
}

test("staging Worker fails closed if not explicitly enabled or gate is invalid", async () => {
  const { raw, env, handler, request } = harness();
  try {
    assert.equal((await request("/cloud/v1/health", "GET", undefined, undefined, "invalid")).status, 503);
    // Same UTF-16 length but different UTF-8 byte length must not throw.
    assert.equal((await request("/cloud/v1/health", "GET", undefined, undefined,
      "é" + gate.slice(1))).status, 503);
    const oversized = await handler(new Request("https://staging.mote.test/cloud/v1/pairings", {
      method: "POST", headers: { "X-Mote-Staging-Gate": gate },
      body: JSON.stringify({ padding: "x".repeat(16_384) }),
    }), env);
    assert.equal(oversized.status, 400);
    const response = await handler(new Request("https://staging.mote.test/cloud/v1/health", {
      headers: { "X-Mote-Staging-Gate": gate },
    }), { ...env, MOTE_CLOUD_STAGING_ENABLED: "false" });
    assert.equal(response.status, 503);
    assert.deepEqual(await request("/cloud/v1/health"), {
      status: 200, body: { service: "mote-cloud", status: "staging" },
    });
    assert.equal((await request("/cloud/v1/devices")).status, 401);
    assert.equal((await request("/cloud/v1/pairings", "POST", {})).status, 400);
  } finally { raw.close(); }
});

test("Apple identity registers once and consumes its server nonce exactly once", async () => {
  const { raw, request, signIn } = harness();
  try {
    const { login, challenge } = await signIn("apple-subject-user-a");
    assert.equal(typeof login.accountId, "string");
    assert.equal(typeof login.accessToken, "string");
    const replay = await request("/cloud/v1/auth/apple", "POST", {
      challengeId: challenge.body.challengeId,
      identityToken: appleToken(challenge.body.nonce, "apple-subject-user-a"),
    });
    assert.equal(replay.status, 401);
    const second = await signIn("apple-subject-user-a");
    assert.equal(second.login.accountId, login.accountId);
    assert.equal(
      (raw.prepare("SELECT count(*) AS n FROM cloud_accounts").get() as { n: number }).n,
      1,
    );
    const me = await request("/cloud/v1/me", "GET", undefined, login.accessToken);
    assert.deepEqual(me, { status: 200, body: { accountId: login.accountId } });
  } finally { raw.close(); }
});

test("a wrong Apple subject cannot view another account's devices", async () => {
  const { raw, request, signIn } = harness();
  try {
    const a = (await signIn("apple-subject-a")).login;
    const b = (await signIn("apple-subject-b")).login;
    assert.notEqual(a.accountId, b.accountId);
    raw.prepare(
      `INSERT INTO cloud_devices
       (id, owner_account_id, name, platform, credential_hash, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "44444444-4444-4444-8444-444444444444", a.accountId,
      "Alice PC", "windows", "f".repeat(64), nowMs, nowMs,
    );
    const listA = await request("/cloud/v1/devices", "GET", undefined, a.accessToken);
    const listB = await request("/cloud/v1/devices", "GET", undefined, b.accessToken);
    assert.equal(listA.status, 200);
    assert.equal(listA.body.devices.length, 1);
    assert.deepEqual(listB, { status: 200, body: { devices: [] } });
    assert.equal(JSON.stringify(listA.body).includes("credential_hash"), false);
  } finally { raw.close(); }
});

test("refresh rotation invalidates old credentials, logout revokes, disabled account fails closed", async () => {
  const { raw, request, signIn } = harness();
  try {
    const { login } = await signIn("apple-subject-a");
    const refreshed = await request("/cloud/v1/session/refresh", "POST", {
      refreshToken: login.refreshToken,
    });
    assert.equal(refreshed.status, 200);
    assert.notEqual(refreshed.body.accessToken, login.accessToken);
    assert.equal((await request("/cloud/v1/me", "GET", undefined, login.accessToken)).status, 401);
    assert.equal((await request("/cloud/v1/session/refresh", "POST", {
      refreshToken: login.refreshToken,
    })).status, 401);
    assert.equal((await request("/cloud/v1/me", "GET", undefined, refreshed.body.accessToken)).status, 200);
    const logout = await request("/cloud/v1/session/logout", "POST", undefined, refreshed.body.accessToken);
    assert.equal(logout.status, 204);
    assert.equal((await request("/cloud/v1/me", "GET", undefined, refreshed.body.accessToken)).status, 401);
    const another = (await signIn("apple-subject-a")).login;
    raw.prepare("UPDATE cloud_accounts SET status = 'disabled' WHERE id = ?").run(another.accountId);
    assert.equal((await request("/cloud/v1/me", "GET", undefined, another.accessToken)).status, 401);
  } finally { raw.close(); }
});

function legacyShapedSession(raw: DatabaseSync, accountId: string) {
  const accessToken = "L".repeat(43);
  const refreshToken = "R".repeat(43);
  raw.prepare(`INSERT INTO cloud_sessions
    (id, account_id, refresh_token_hash, access_token_hash, created_at_ms, expires_at_ms, access_expires_at_ms, beta_invitation_hash)
    VALUES ('88888888-8888-4888-8888-888888888888', ?, ?, ?, ?, ?, ?, NULL)`).run(
    accountId, sha256(refreshToken), sha256(accessToken), nowMs, nowMs + 86_400_000, nowMs + 900_000);
  return { accessToken, refreshToken };
}
function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
function desktopRegistration(deviceId = "44444444-4444-4444-8444-444444444444") {
  const deviceSecret = "desktop-device-credential-" + "d".repeat(43);
  const pollSecret = "desktop-only-poll-secret-" + "p".repeat(43);
  return {
    deviceSecret,
    pollSecret,
    registration: {
      deviceId,
      deviceName: "Mote Test Windows",
      platform: "windows",
      deviceCredentialHash: sha256(deviceSecret),
      pollSecretHash: sha256(pollSecret),
    },
  };
}

test("desktop creates QR; signed-in iOS user previews and approves; only owner sees device", async () => {
  const { raw, request, signIn } = harness();
  try {
    const a = (await signIn("owner-a")).login;
    const b = (await signIn("owner-b")).login;
    const desktop = desktopRegistration();
    const created = await request("/cloud/v1/pairings", "POST", desktop.registration);
    assert.equal(created.status, 201);
    const { ticketId, claimSecret, verificationCode } = created.body;
    assert.equal(typeof claimSecret, "string");
    assert.match(verificationCode, /^\d{6}$/);
    assert.equal((await request(`/cloud/v1/pairings/${ticketId}/preview`, "POST", {
      claimSecret: "wrong-secret-" + "a".repeat(43),
    }, a.accessToken)).status, 404);
    assert.equal((await request(`/cloud/v1/pairings/${ticketId}/preview`, "POST", {
      claimSecret,
    })).status, 401);

    const preview = await request(`/cloud/v1/pairings/${ticketId}/preview`, "POST", {
      claimSecret,
    }, a.accessToken);
    assert.equal(preview.status, 200);
    assert.equal(preview.body.verificationCode, verificationCode);
    assert.equal(preview.body.deviceName, desktop.registration.deviceName);
    assert.equal((await request(`/cloud/v1/pairings/${ticketId}/approve`, "POST", {
      claimSecret, confirmedCode: "000000" === verificationCode ? "999999" : "000000",
    }, a.accessToken)).status, 400);

    const approved = await request(`/cloud/v1/pairings/${ticketId}/approve`, "POST", {
      claimSecret, confirmedCode: verificationCode,
    }, a.accessToken);
    assert.deepEqual(approved, { status: 200, body: { status: "approved" } });
    assert.deepEqual(await request(`/cloud/v1/pairings/${ticketId}/cancel`, "POST", {
      pollSecret: desktop.pollSecret,
    }), { status: 200, body: { status: "approved" } });
    assert.equal((await request(`/cloud/v1/pairings/${ticketId}/status`, "POST", {
      pollSecret: desktop.pollSecret,
    })).body.status, "approved");
    assert.equal((await request(`/cloud/v1/pairings/${ticketId}/status`, "POST", {
      pollSecret: "other-secret-" + "x".repeat(43),
    })).status, 404);
    const listA = await request("/cloud/v1/devices", "GET", undefined, a.accessToken);
    const listB = await request("/cloud/v1/devices", "GET", undefined, b.accessToken);
    assert.equal(listA.body.devices.length, 1);
    assert.equal(listB.body.devices.length, 0);
    assert.equal(listA.body.devices[0].id, desktop.registration.deviceId);
    assert.equal(JSON.stringify(listA.body).includes("hash"), false);
    const hashRow = raw.prepare("SELECT credential_hash FROM cloud_devices WHERE id = ?")
      .get(desktop.registration.deviceId) as { credential_hash: string };
    assert.equal(hashRow.credential_hash, desktop.registration.deviceCredentialHash);
    assert.equal(JSON.stringify(created.body).includes(desktop.registration.deviceCredentialHash), false);
  } finally { raw.close(); }
});

test("two accounts racing for same QR have one winner; replay never transfers ownership", async () => {
  const { raw, request, signIn } = harness();
  try {
    const a = (await signIn("race-a")).login;
    const b = (await signIn("race-b")).login;
    const desktop = desktopRegistration();
    const created = await request("/cloud/v1/pairings", "POST", desktop.registration);
    assert.equal(created.status, 201);
    const path = `/cloud/v1/pairings/${created.body.ticketId}/approve`;
    const proof = {
      claimSecret: created.body.claimSecret,
      confirmedCode: created.body.verificationCode,
    };
    const [first, second] = await Promise.all([
      request(path, "POST", proof, a.accessToken),
      request(path, "POST", proof, b.accessToken),
    ]);
    assert.equal([first.status, second.status].filter(x => x === 200).length, 1);
    assert.equal([first.status, second.status].filter(x => x !== 200).length, 1);
    const row = raw.prepare(
      "SELECT owner_account_id FROM cloud_devices WHERE id = ?",
    ).get(desktop.registration.deviceId) as { owner_account_id: string };
    assert.ok(row.owner_account_id === a.accountId || row.owner_account_id === b.accountId);
    assert.equal((await request(path, "POST", proof, a.accessToken)).status, 404);
    assert.equal((await request(path, "POST", proof, b.accessToken)).status, 404);
    assert.equal((await request("/cloud/v1/pairings", "POST", desktop.registration)).status, 409);
    assert.equal(
      (raw.prepare("SELECT count(*) AS n FROM cloud_devices").get() as { n: number }).n, 1,
    );
  } finally { raw.close(); }
});

test("expired ticket, malformed data and credential collisions do not create orphan devices", async () => {
  const { raw, request, signIn } = harness();
  try {
    const a = (await signIn("expiration-owner")).login;
    const first = desktopRegistration();
    const created = await request("/cloud/v1/pairings", "POST", first.registration);
    assert.equal(created.status, 201);
    const expiredAt = nowMs - 1;
    raw.prepare("UPDATE cloud_pairing_tickets SET created_at_ms = ?, expires_at_ms = ? WHERE id = ?")
      .run(nowMs - 10 * 60_000, expiredAt, created.body.ticketId);
    const approve = await request(`/cloud/v1/pairings/${created.body.ticketId}/approve`, "POST", {
      claimSecret: created.body.claimSecret,
      confirmedCode: created.body.verificationCode,
    }, a.accessToken);
    assert.equal(approve.status, 404);
    assert.deepEqual(await request(`/cloud/v1/pairings/${created.body.ticketId}/status`, "POST", {
      pollSecret: first.pollSecret,
    }), { status: 200, body: { status: "expired" } });

    const replacement = await request("/cloud/v1/pairings", "POST", first.registration);
    assert.equal(replacement.status, 201);
    const approved = await request(`/cloud/v1/pairings/${replacement.body.ticketId}/approve`, "POST", {
      claimSecret: replacement.body.claimSecret, confirmedCode: replacement.body.verificationCode,
    }, a.accessToken);
    assert.equal(approved.status, 200);

    const collision = desktopRegistration("55555555-5555-4555-8555-555555555555");
    const duplicateHash = await request("/cloud/v1/pairings", "POST", {
      ...collision.registration,
      deviceCredentialHash: first.registration.deviceCredentialHash,
    });
    assert.equal(duplicateHash.status, 201);
    const rejected = await request(`/cloud/v1/pairings/${duplicateHash.body.ticketId}/approve`, "POST", {
      claimSecret: duplicateHash.body.claimSecret,
      confirmedCode: duplicateHash.body.verificationCode,
    }, a.accessToken);
    assert.equal(rejected.status, 409);
    assert.equal(
      (raw.prepare("SELECT status FROM cloud_pairing_tickets WHERE id = ?")
        .get(duplicateHash.body.ticketId) as { status: string }).status,
      "pending",
    );
    assert.equal(
      (raw.prepare("SELECT count(*) AS n FROM cloud_devices").get() as { n: number }).n, 1,
    );

    assert.equal((await request("/cloud/v1/pairings", "POST", {
      ...collision.registration, deviceCredentialHash: "short",
    })).status, 409);
    assert.equal((await request("/cloud/v1/pairings", "POST", {
      ...collision.registration, platform: "linux",
    })).status, 400);
  } finally { raw.close(); }
});

test("tenant admissions use the server-owned account and device secret, not caller-supplied owner", async () => {
  const { raw, env, request, signIn } = harness();
  try {
    const a = (await signIn("socket-owner-a")).login;
    const b = (await signIn("socket-owner-b")).login;
    const desktop = desktopRegistration();
    const ticket = await request("/cloud/v1/pairings", "POST", desktop.registration);
    assert.equal(ticket.status, 201);
    assert.equal((await request(`/cloud/v1/pairings/${ticket.body.ticketId}/approve`, "POST", {
      claimSecret: ticket.body.claimSecret, confirmedCode: ticket.body.verificationCode,
    }, a.accessToken)).status, 200);
    const db = env.CLOUD_DB!;
    const admitted = await authorizeCloudDeviceAdmission(db, desktop.registration.deviceId, desktop.deviceSecret);
    assert.ok(admitted);
    assert.equal(admitted?.tenantAccountId, a.accountId);
    assert.equal(cloudTenantObjectKey(admitted!), `mote-cloud-account:${a.accountId}`);
    assert.throws(() => cloudTenantObjectKey({ ...admitted! }), /Unverified tenant admission/);
    assert.equal(await authorizeCloudDeviceAdmission(db, desktop.registration.deviceId, b.accessToken), null);
    assert.equal(await authorizeCloudDeviceAdmission(db, desktop.registration.deviceId, "wrong"), null);
    assert.equal(await authorizeCloudDeviceAdmission(db, b.accountId, desktop.deviceSecret), null);

    const ownerCommand = await authorizeCloudCommandAdmission(
      db, a.accessToken, desktop.registration.deviceId, "lock", nowMs,
    );
    assert.deepEqual(ownerCommand, {
      allowed: true, deviceId: desktop.registration.deviceId,
      tenantAccountId: a.accountId, action: "lock",
    });
    assert.deepEqual(await authorizeCloudCommandAdmission(
      db, b.accessToken, desktop.registration.deviceId, "lock", nowMs,
    ), { allowed: false, status: 404, reason: "not_found" });
    assert.deepEqual(await authorizeCloudCommandAdmission(
      db, a.accessToken, desktop.registration.deviceId, "unlock", nowMs,
    ), { allowed: false, status: 422, reason: "unsupported_action" });

    raw.prepare("UPDATE cloud_devices SET status = 'revoked' WHERE id = ?")
      .run(desktop.registration.deviceId);
    assert.equal(await authorizeCloudDeviceAdmission(db, desktop.registration.deviceId, desktop.deviceSecret), null);
    assert.deepEqual(await authorizeCloudCommandAdmission(
      db, a.accessToken, desktop.registration.deviceId, "lock", nowMs,
    ), { allowed: false, status: 404, reason: "not_found" });
    raw.prepare("UPDATE cloud_devices SET status = 'active' WHERE id = ?")
      .run(desktop.registration.deviceId);
    raw.prepare("UPDATE cloud_accounts SET status = 'disabled' WHERE id = ?")
      .run(a.accountId);
    assert.equal(await authorizeCloudDeviceAdmission(db, desktop.registration.deviceId, desktop.deviceSecret), null);
    assert.deepEqual(await authorizeCloudCommandAdmission(
      db, a.accessToken, desktop.registration.deviceId, "lock", nowMs,
    ), { allowed: false, status: 401, reason: "unauthenticated" });
  } finally { raw.close(); }
});

test("real D1 counts trigger INSERT as a second change; approval still returns success", async () => {
  const { raw, request, signIn } = harness(true);
  try {
    const owner = (await signIn("apple-real-d1-count-semantics")).login;
    const desktop = desktopRegistration("77777777-7777-4777-8777-777777777777");
    const ticket = await request("/cloud/v1/pairings", "POST", desktop.registration);
    assert.equal(ticket.status, 201);
    const approvalPath = "/cloud/v1/pairings/" + ticket.body.ticketId + "/approve";
    const proof = { claimSecret: ticket.body.claimSecret, confirmedCode: ticket.body.verificationCode };
    assert.deepEqual(await request(approvalPath, "POST", proof, owner.accessToken), {
      status: 200, body: { status: "approved" },
    });
    const row = raw.prepare("SELECT status, claimed_by_account_id FROM cloud_pairing_tickets WHERE id = ?")
      .get(ticket.body.ticketId) as { status: string; claimed_by_account_id: string };
    assert.equal(row.status, "approved");
    assert.equal(row.claimed_by_account_id, owner.accountId);
    assert.equal((await request(approvalPath, "POST", proof, owner.accessToken)).status, 404);
    assert.equal(
      (raw.prepare("SELECT count(*) AS n FROM cloud_devices WHERE id = ?")
        .get(desktop.registration.deviceId) as { n: number }).n,
      1,
    );
  } finally { raw.close(); }
});

test("desktop cancellation requires polling proof and prevents later approval", async () => {
  const { raw, request, signIn } = harness();
  try {
    const { login } = await signIn("cancel-owner");
    const desktop = desktopRegistration("77777777-7777-4777-8777-777777777777");
    const created = await request("/cloud/v1/pairings", "POST", desktop.registration);
    assert.equal(created.status, 201);
    const path = "/cloud/v1/pairings/" + created.body.ticketId;
    assert.equal((await request(path + "/cancel", "POST", { pollSecret: created.body.claimSecret })).status, 404);
    assert.deepEqual(await request(path + "/status", "POST", { pollSecret: desktop.pollSecret }),
      { status: 200, body: { status: "pending" } });
    assert.deepEqual(await request(path + "/cancel", "POST", { pollSecret: desktop.pollSecret }),
      { status: 200, body: { status: "rejected" } });
    assert.deepEqual(await request(path + "/cancel", "POST", { pollSecret: desktop.pollSecret }),
      { status: 200, body: { status: "rejected" } });
    assert.equal((await request(path + "/approve", "POST", {
      claimSecret: created.body.claimSecret, confirmedCode: created.body.verificationCode,
    }, login.accessToken)).status, 404);
    assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM cloud_devices").get() as { n: number }).n, 0);
  } finally { raw.close(); }
});

test("owner revocation is idempotent, hides device and prevents fresh admission", async () => {
  const { raw, request, signIn } = harness();
  try {
    const a = (await signIn("revoke-owner-a")).login;
    const b = (await signIn("revoke-owner-b")).login;
    const desktop = desktopRegistration();
    const created = await request("/cloud/v1/pairings", "POST", desktop.registration);
    assert.equal(created.status, 201);
    assert.equal((await request("/cloud/v1/pairings/" + created.body.ticketId + "/approve", "POST", {
      claimSecret: created.body.claimSecret, confirmedCode: created.body.verificationCode,
    }, a.accessToken)).status, 200);
    const id = desktop.registration.deviceId;
    const path = "/cloud/v1/devices/" + id + "/revoke";
    assert.equal((await request(path, "POST")).status, 401);
    assert.equal((await request(path, "POST", undefined, b.accessToken)).status, 404);
    assert.equal((await request("/cloud/v1/devices", "GET", undefined, a.accessToken)).body.devices.length, 1);
    assert.equal((await request(path, "POST", undefined, a.accessToken)).status, 204);
    assert.equal((await request(path, "POST", undefined, a.accessToken)).status, 204);
    assert.equal((await request(path, "POST", undefined, b.accessToken)).status, 404);
    assert.equal((await request("/cloud/v1/devices", "GET", undefined, a.accessToken)).body.devices.length, 0);
    assert.equal((await request("/cloud/v1/devices/" + id + "/commands", "POST", { action: "lock" }, a.accessToken)).status, 404);
    assert.equal((raw.prepare("SELECT status FROM cloud_devices WHERE id = ?").get(id) as { status: string }).status, "revoked");
    assert.equal((await request("/cloud/v1/pairings", "POST", desktop.registration)).status, 409);
    await request("/cloud/v1/session/logout", "POST", undefined, a.accessToken);
    assert.equal((await request(path, "POST", undefined, a.accessToken)).status, 401);
  } finally { raw.close(); }
});

test("native beta login requires verified Apple proof and active admission, no legacy fallback", async () => {
  const { raw, binding, request } = harness(false, true);
  const beta = new PrivateBetaAdmissionRepository(binding);
  try {
    const issued = await beta.issueInvitation(nowMs, nowMs + 60_000, nowMs + 600_000);
    async function login(subject: string, invitation?: string, wrongNonce = false) {
      const c = await request("/cloud/v1/auth/challenge", "POST");
      assert.equal(c.status, 201);
      const input = { challengeId: c.body.challengeId,
        identityToken: appleToken(wrongNonce ? "not-the-server-nonce-value" : c.body.nonce, subject),
        ...(invitation === undefined ? {} : { invitation }) };
      return { result: await request("/cloud/v1/auth/apple", "POST", input), input };
    }
    assert.equal((await login("native-a")).result.status, 403);
    assert.equal((await login("native-a", issued.invitation, true)).result.status, 401);
    assert.equal((raw.prepare("SELECT count(*) AS n FROM cloud_accounts").get())?.n, 0);
    assert.equal((raw.prepare("SELECT count(*) AS n FROM cloud_sessions").get())?.n, 0);
    const accepted = await login("native-a", issued.invitation);
    assert.equal(accepted.result.status, 200);
    const tokens = accepted.result.body;
    assert.equal(tokens.refreshExpiresAtMs, issued.membershipExpiresAtMs);
    assert.equal(tokens.accessExpiresAtMs, issued.membershipExpiresAtMs);
    assert.equal((await request("/cloud/v1/auth/apple", "POST", accepted.input)).status, 401);
    assert.equal((await login("native-b", issued.invitation)).result.status, 403);
    const again = await login("native-a");
    assert.equal(again.result.status, 200);
    assert.equal(again.result.body.accountId, tokens.accountId);
    assert.equal((await request("/cloud/v1/me", "GET", undefined, tokens.accessToken)).status, 200);
    // Legacy issuance is refused, and a leftover legacy-shaped session still cannot enter the candidate path.
    assert.equal(await new CloudIdentityRepository(binding).issueSession(tokens.accountId, nowMs), null);
    const old = legacyShapedSession(raw, tokens.accountId);
    assert.equal((await request("/cloud/v1/me", "GET", undefined, old.accessToken)).status, 401);
    assert.equal((await request("/cloud/v1/session/refresh", "POST", { refreshToken: old.refreshToken })).status, 401);
    assert.equal((await request("/cloud/v1/pairings", "POST", {})).status, 404);
    assert.equal((await request("/cloud/v1/devices", "GET", undefined, tokens.accessToken)).status, 404);
  } finally { raw.close(); }
});

test("native beta session refresh, expiry, logout, and membership revocation fail closed", async () => {
  const { raw, binding, request } = harness(false, true);
  try {
    const beta = new PrivateBetaAdmissionRepository(binding);
    const native = new NativeBetaIdentityRepository(binding);
    const issued = await beta.issueInvitation(nowMs, nowMs + 60_000, nowMs + 600_000);
    const login = await native.signInVerifiedSubject("native-a", issued.invitation, nowMs);
    assert.ok(login);
    assert.equal(await native.authenticateAccess(login.accessToken, issued.membershipExpiresAtMs), null);
    assert.equal(await native.rotateRefresh(login.refreshToken, issued.membershipExpiresAtMs), null);
    const r = await request("/cloud/v1/session/refresh", "POST", { refreshToken: login.refreshToken });
    assert.equal(r.status, 200);
    assert.equal(r.body.refreshExpiresAtMs, issued.membershipExpiresAtMs);
    assert.equal((await request("/cloud/v1/session/refresh", "POST", { refreshToken: login.refreshToken })).status, 401);
    assert.equal((await request("/cloud/v1/me", "GET", undefined, login.accessToken)).status, 401);
    assert.equal((await request("/cloud/v1/session/logout", "POST", undefined, r.body.accessToken)).status, 204);
    assert.equal((await request("/cloud/v1/me", "GET", undefined, r.body.accessToken)).status, 401);
    const next = await native.signInVerifiedSubject("native-a", undefined, nowMs);
    assert.ok(next);
    assert.equal(await beta.revokeMember("native-a", nowMs), true);
    assert.equal(await native.authenticateAccess(next.accessToken, nowMs), null);
    assert.equal(await native.rotateRefresh(next.refreshToken, nowMs), null);
    assert.equal(await native.signInVerifiedSubject("native-a", undefined, nowMs), null);
  } finally { raw.close(); }
});

test("native beta guarded issuance refuses a disabled account and remains fail closed on missing schema", async () => {
  const { raw, binding } = harness(false, true);
  try {
    const beta = new PrivateBetaAdmissionRepository(binding);
    const native = new NativeBetaIdentityRepository(binding);
    const issued = await beta.issueInvitation(nowMs, nowMs + 60_000, nowMs + 600_000);
    const accountId = await new CloudIdentityRepository(binding).createOrGetAccount("native-disabled", nowMs);
    raw.prepare("UPDATE cloud_accounts SET status='disabled' WHERE id=?").run(accountId);
    assert.equal(await native.signInVerifiedSubject("native-disabled", issued.invitation, nowMs), null);
    assert.equal(await beta.isActiveMember("native-disabled", nowMs), false);
    assert.equal((raw.prepare("SELECT count(*) AS n FROM cloud_sessions").get())?.n, 0);
  } finally { raw.close(); }
  const missing = newDb();
  try {
    const native = new NativeBetaIdentityRepository(missing.binding);
    await assert.rejects(native.signInVerifiedSubject("native-a", "a".repeat(43), nowMs));
    await assert.rejects(native.authenticateAccess("a".repeat(43), nowMs));
  } finally { missing.raw.close(); }
});

test("native HTTP flow enforces invitation, start, intended owner, polling and device revocation",async()=>{
  const {raw,binding,request}=harness(false,false,true);
  const beta=new PrivateBetaAdmissionRepository(binding);
  try{
    async function login(subject:string){
      const invite=await beta.issueInvitation(nowMs,nowMs+60_000,nowMs+600_000);
      const c=await request("/cloud/v1/auth/challenge","POST");
      const r=await request("/cloud/v1/auth/apple","POST",{challengeId:c.body.challengeId,
        identityToken:appleToken(c.body.nonce,subject),invitation:invite.invitation});
      assert.equal(r.status,200);return r.body;
    }
    const a=await login("native-http-a"),b=await login("native-http-b");
    const pc=desktopRegistration();
    const startPath="/cloud/v1/pairings/start";
    assert.equal(await new CloudIdentityRepository(binding).issueSession(a.accountId,nowMs), null);
    const legacy=legacyShapedSession(raw, a.accountId);
    assert.equal((await request(startPath,"POST",undefined,legacy.accessToken)).status,401);
    assert.equal((await request(startPath,"POST")).status,401);
    assert.equal((await request("/cloud/v1/pairings","POST",pc.registration)).status,400);
    const start=await request(startPath,"POST",undefined,a.accessToken);assert.equal(start.status,201);
    const t=await request("/cloud/v1/pairings","POST",{...pc.registration,pairingStart:start.body.pairingStart});assert.equal(t.status,201);
    assert.equal((await request("/cloud/v1/pairings","POST",{...pc.registration,pairingStart:start.body.pairingStart})).status,409);
    const p="/cloud/v1/pairings/"+t.body.ticketId;
    const claim={claimSecret:t.body.claimSecret,confirmedCode:t.body.verificationCode};
    assert.equal((await request(p+"/preview","POST",claim,b.accessToken)).status,404);
    assert.equal((await request(p+"/approve","POST",claim,b.accessToken)).status,404);
    assert.equal((await request(p+"/approve","POST",claim,legacy.accessToken)).status,401);
    assert.equal((await request(p+"/preview","POST",claim,a.accessToken)).status,200);
    assert.equal((await request(p+"/approve","POST",{...claim,confirmedCode:"wrong"},a.accessToken)).status,400);
    assert.equal((await request(p+"/approve","POST",claim,a.accessToken)).status,200);
    assert.equal((await request(p+"/status","POST",{pollSecret:pc.pollSecret})).body.status,"approved");
    assert.equal((await request(p+"/status","POST",{pollSecret:"x".repeat(43)})).status,404);
    const oldId="55555555-5555-4555-8555-555555555555";
    raw.prepare("INSERT INTO cloud_devices(id,owner_account_id,name,platform,credential_hash,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,?)")
      .run(oldId,a.accountId,"Old","windows",sha256("x".repeat(43)),nowMs,nowMs);
    const list=await request("/cloud/v1/devices","GET",undefined,a.accessToken);
    assert.equal(list.status,200);assert.deepEqual(list.body.devices.map((d:{id:string})=>d.id),[pc.registration.deviceId]);
    assert.equal((await request("/cloud/v1/devices","GET",undefined,b.accessToken)).body.devices.length,0);
    assert.equal((await request("/cloud/v1/devices/"+oldId+"/revoke","POST",undefined,a.accessToken)).status,404);
    const revoke="/cloud/v1/devices/"+pc.registration.deviceId+"/revoke";
    assert.equal((await request(revoke,"POST",undefined,b.accessToken)).status,404);
    assert.equal((await request(revoke,"POST",undefined,legacy.accessToken)).status,401);
    assert.equal((await request(revoke,"POST",undefined,a.accessToken)).status,204);
    assert.equal((await request(revoke,"POST",undefined,a.accessToken)).status,204);
    assert.equal((await request("/cloud/v1/devices","GET",undefined,a.accessToken)).body.devices.length,0);
    assert.equal((await request("/cloud/v1/me?token=invalid","GET",undefined,a.accessToken)).status,404);
    assert.equal((await request("/cloud/v1/admin/invitations","POST",{},a.accessToken)).status,404);
  }finally{raw.close()}
});

test("native HTTP forwards only admitted device and owner lock to server-derived tenant",async()=>{
  const seen:Array<{key:string;request:Request}>=[];
  const ns={idFromName:(name:string)=>name,get:(key:unknown)=>({async fetch(request:Request){
    seen.push({key:String(key),request});return new Response(JSON.stringify({status:"offline"}),{status:409});
  }})};
  const internal="server-only-candidate-internal-secret-123456";
  const {raw,binding,request,handler,env}=harness(false,false,true,{CLOUD_TENANTS:ns,MOTE_CLOUD_INTERNAL_SECRET:internal});
  try{
    const beta=new PrivateBetaAdmissionRepository(binding),identity=new NativeBetaIdentityRepository(binding);
    const admit=async(subject:string)=>{
      const invite=await beta.issueInvitation(nowMs,nowMs+60_000,nowMs+600_000);
      const login=await identity.signInVerifiedSubject(subject,invite.invitation,nowMs);assert.ok(login);return login;
    };
    const a=await admit("native-route-a"),b=await admit("native-route-b"),pc=desktopRegistration();
    const start=await request("/cloud/v1/pairings/start","POST",undefined,a.accessToken);
    const t=await request("/cloud/v1/pairings","POST",{...pc.registration,pairingStart:start.body.pairingStart});
    assert.equal((await request("/cloud/v1/pairings/"+t.body.ticketId+"/approve","POST",{claimSecret:t.body.claimSecret,confirmedCode:t.body.verificationCode},a.accessToken)).status,200);
    const cmd="/cloud/v1/devices/"+pc.registration.deviceId+"/commands";
    const ws="/cloud/v1/ws/device/"+pc.registration.deviceId;
    const upgrade=(token:string)=>handler(new Request("https://staging.mote.test"+ws,{headers:{
      Upgrade:"websocket",Authorization:"Bearer "+token,"X-Mote-Staging-Gate":gate,
      "X-Mote-Cloud-Owner":b.accountId,"X-Mote-Cloud-Internal":"forged"
    }}),env);
    assert.equal((await upgrade("x".repeat(43))).status,404);
    assert.equal((await request(cmd,"POST",{action:"lock"},b.accessToken)).status,404);
    assert.equal((await request(cmd,"POST",{action:"unlock"},a.accessToken)).status,422);
    assert.equal(seen.length,0);
    assert.equal((await upgrade(pc.deviceSecret)).status,409);
    assert.equal(seen[0]?.key,"mote-cloud-account:"+a.accountId);
    assert.equal(seen[0]?.request.headers.get("X-Mote-Cloud-Owner"),a.accountId);
    assert.equal(seen[0]?.request.headers.get("X-Mote-Cloud-Internal"),internal);
    assert.equal(seen[0]?.request.headers.has("X-Mote-Staging-Gate"),false);
    assert.equal((await request(cmd,"POST",{action:"lock",tenantAccountId:b.accountId},a.accessToken)).status,409);
    assert.equal(seen[1]?.key,"mote-cloud-account:"+a.accountId);
    assert.deepEqual(await seen[1]?.request.json(),{accessToken:a.accessToken,deviceId:pc.registration.deviceId,action:"lock"});
    assert.equal(await beta.revokeMember("native-route-a",nowMs),true);
    assert.equal((await upgrade(pc.deviceSecret)).status,404);
    assert.equal((await request(cmd,"POST",{action:"lock"},a.accessToken)).status,401);
    assert.equal(seen.length,2);
  }finally{raw.close()}
});
