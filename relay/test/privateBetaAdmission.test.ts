import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { PrivateBetaAdmissionRepository } from "../src/cloud/privateBetaAdmission.js";
import type { CloudD1Database, CloudD1Statement } from "../src/cloud/identityRepository.js";

type Value = string | number | null;
class Statement implements CloudD1Statement {
  constructor(private readonly raw: DatabaseSync, private readonly sql: string, private readonly args: Value[] = []) {}
  bind(...values: Value[]): CloudD1Statement { return new Statement(this.raw, this.sql, values); }
  async first<T>(): Promise<T | null> { return (this.raw.prepare(this.sql).get(...this.args) ?? null) as T | null; }
  async all<T>(): Promise<{ results: T[] }> { return { results: this.raw.prepare(this.sql).all(...this.args) as T[] }; }
  async run(): Promise<{ meta: { changes: number } }> {
    return { meta: { changes: Number(this.raw.prepare(this.sql).run(...this.args).changes) } };
  }
}
const now = 1_800_000_000_000;
const inviteEnd = now + 60_000;
const memberEnd = now + 600_000;
function fixture() {
  const raw = new DatabaseSync(":memory:");
  for (const path of ["migrations/0001_core.sql", "migrations/0002_auth.sql", "migrations/0003_pairing_claim.sql", "pending-migrations/0004_native_beta_admission.sql"]) {
    raw.exec(readFileSync(new URL("../../cloud/" + path, import.meta.url), "utf8"));
  }
  const binding: CloudD1Database = { prepare: sql => new Statement(raw, sql) };
  const repo = new PrivateBetaAdmissionRepository(binding);
  return { raw, repo, issue: () => repo.issueInvitation(now, inviteEnd, memberEnd) };
}

test("beta defaults deny; issued invitation stores only SHA-256 digest; membership has exact expiry", async () => {
  const { raw, repo, issue } = fixture();
  try {
    assert.equal(await repo.isActiveMember("verified-a", now), false);
    const issued = await issue();
    assert.match(issued.invitation, /^[A-Za-z0-9_-]{43}$/);
    const stored = raw.prepare("SELECT * FROM cloud_beta_invitations").get();
    assert.equal(stored?.invitation_hash, createHash("sha256").update(issued.invitation).digest("hex"));
    assert.equal(JSON.stringify(stored).includes(issued.invitation), false);
    assert.equal(await repo.redeemInvitation(issued.invitation, "verified-a", now + 1), true);
    assert.equal(await repo.isActiveMember("verified-a", now), false);
    assert.equal(await repo.isActiveMember("verified-a", memberEnd - 1), true);
    assert.equal(await repo.isActiveMember("verified-a", memberEnd), false);
    assert.equal(await repo.isActiveMember("verified-b", now + 1), false);
  } finally { raw.close(); }
});

test("one invitation admits exactly one subject, replay cannot change membership", async () => {
  const { raw, repo, issue } = fixture();
  try {
    const { invitation } = await issue();
    const results = await Promise.all([
      repo.redeemInvitation(invitation, "verified-a", now),
      repo.redeemInvitation(invitation, "verified-b", now),
    ]);
    assert.deepEqual(results.sort(), [false, true]);
    assert.equal(await repo.redeemInvitation(invitation, "verified-a", now), false);
    const count = raw.prepare("SELECT count(*) AS n FROM cloud_beta_invitations WHERE apple_subject IS NOT NULL").get();
    assert.equal(count?.n, 1);
    assert.throws(() => raw.prepare("UPDATE cloud_beta_invitations SET apple_subject = 'other' WHERE consumed_at_ms IS NOT NULL").run());
  } finally { raw.close(); }
});

test("invalid, expired, future, and revoked invites cannot be redeemed", async () => {
  const { raw, repo, issue } = fixture();
  try {
    const { invitation } = await issue();
    assert.equal(await repo.redeemInvitation("a".repeat(43), "verified-a", now), false);
    assert.equal(await repo.redeemInvitation(invitation, "", now), false);
    assert.equal(await repo.redeemInvitation(invitation, "verified-a", now - 1), false);
    assert.equal(await repo.redeemInvitation(invitation, "verified-a", inviteEnd), false);
    assert.equal(await repo.revokeUnusedInvitation(invitation, now + 1), true);
    assert.equal(await repo.redeemInvitation(invitation, "verified-a", now + 2), false);
    assert.throws(() => raw.prepare("UPDATE cloud_beta_invitations SET revoked_at_ms = NULL").run());
    await assert.rejects(repo.issueInvitation(now, now + 86_400_001, now + 90_000_000));
    await assert.rejects(repo.issueInvitation(now, inviteEnd, inviteEnd));
  } finally { raw.close(); }
});

test("subject uniqueness, explicit revocation, and no automatic re-admission", async () => {
  const { raw, repo, issue } = fixture();
  try {
    const a = await issue(), b = await issue();
    assert.notEqual(a.invitation, b.invitation);
    assert.equal(await repo.redeemInvitation(a.invitation, "verified-a", now), true);
    assert.equal(await repo.redeemInvitation(b.invitation, "verified-a", now), false);
    assert.equal(await repo.revokeMember("verified-a", now + 5), true);
    assert.equal(await repo.isActiveMember("verified-a", now + 5), false);
    assert.equal(await repo.redeemInvitation(b.invitation, "verified-a", now + 6), false);
    assert.equal(await repo.revokeMember("verified-a", now + 6), false);
    assert.equal(await repo.redeemInvitation(b.invitation, "verified-b", now + 6), true);
  } finally { raw.close(); }
});

test("database failures propagate; never grant from missing schema", async () => {
  const raw = new DatabaseSync(":memory:");
  try {
    const repo = new PrivateBetaAdmissionRepository({ prepare: sql => new Statement(raw, sql) });
    await assert.rejects(repo.isActiveMember("verified-a", now));
    await assert.rejects(repo.redeemInvitation("a".repeat(43), "verified-a", now));
  } finally { raw.close(); }
});
