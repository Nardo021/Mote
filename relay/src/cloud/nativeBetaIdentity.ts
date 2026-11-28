import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AuthenticatedCloudSession } from "./authorization.js";
import type { CloudD1Database, CloudSessionTokens } from "./identityRepository.js";
import { PrivateBetaAdmissionRepository } from "./privateBetaAdmission.js";

const ACCESS_MS = 15 * 60_000;
const REFRESH_MS = 30 * 86_400_000;
const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const hash = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const randomToken = () => randomBytes(32).toString("base64url");
const validTime = (now: number) => Number.isSafeInteger(now) && now > 0;

/**
 * Candidate native beta identity service. Only the trusted Apple verifier may
 * supply subject, after signature/audience/nonce verification and challenge
 * consumption. No HTTP route for operator invitation issuance.
 *
 * Every granting write uses a membership predicate in the SAME SQL statement.
 * The sequence is intentionally recoverable, not a cross-statement transaction:
 * a consumed invite survives an interrupted login; fresh Apple proof from its
 * bound active subject can retry. A failed write never falls back to legacy auth.
 */
export class NativeBetaIdentityRepository {
  constructor(private readonly db: CloudD1Database) {}

  async signInVerifiedSubject(subject: string, invitation: string | undefined, now: number): Promise<({ accountId: string } & CloudSessionTokens) | null> {
    if (!validTime(now) || typeof subject !== "string" || !subject || subject.length > 256) return null;
    const beta = new PrivateBetaAdmissionRepository(this.db);
    const prior = await this.db.prepare("SELECT status FROM cloud_accounts WHERE apple_subject = ?")
      .bind(subject).first<{ status: string }>();
    if (prior && prior.status !== "active") return null;
    if (!await beta.isActiveMember(subject, now)) {
      if (!invitation || !await beta.redeemInvitation(invitation, subject, now)) return null;
    }
    // Do not create an account unless membership is active at insertion.
    await this.db.prepare(
      `INSERT INTO cloud_accounts (id, apple_subject, status, created_at_ms)
       SELECT ?, b.apple_subject, 'active', ?
       FROM cloud_beta_invitations b
       WHERE b.apple_subject = ? AND b.consumed_at_ms <= ?
         AND b.revoked_at_ms IS NULL AND b.membership_expires_at_ms > ?
       ON CONFLICT(apple_subject) DO NOTHING`,
    ).bind(randomUUID(), now, subject, now, now).run();

    const accessToken = randomToken(), refreshToken = randomToken();
    // Tag the session to this exact membership; pre-beta sessions cannot be
    // upgraded merely because an account later becomes an active beta member.
    const row = await this.db.prepare(
      `INSERT INTO cloud_sessions
       (id, account_id, refresh_token_hash, access_token_hash, created_at_ms,
        expires_at_ms, access_expires_at_ms, beta_invitation_hash)
       SELECT ?, a.id, ?, ?, ?,
         MIN(?, b.membership_expires_at_ms), MIN(?, b.membership_expires_at_ms), b.invitation_hash
       FROM cloud_accounts a JOIN cloud_beta_invitations b ON b.apple_subject = a.apple_subject
       WHERE a.apple_subject = ? AND a.status = 'active' AND b.consumed_at_ms <= ?
         AND b.revoked_at_ms IS NULL AND b.membership_expires_at_ms > ?
       RETURNING account_id, expires_at_ms, access_expires_at_ms`,
    ).bind(randomUUID(), hash(refreshToken), hash(accessToken), now, now + REFRESH_MS,
      now + ACCESS_MS, subject, now, now).first<{
        account_id: string; expires_at_ms: number; access_expires_at_ms: number;
      }>();
    return row ? { accountId: row.account_id, accessToken, refreshToken,
      accessExpiresAtMs: row.access_expires_at_ms, refreshExpiresAtMs: row.expires_at_ms } : null;
  }

  async authenticateAccess(raw: string, now: number): Promise<AuthenticatedCloudSession | null> {
    if (!TOKEN.test(raw) || !validTime(now)) return null;
    const row = await this.db.prepare(
      `SELECT s.id AS session_id, s.account_id, s.expires_at_ms, s.revoked_at_ms
       FROM cloud_sessions s JOIN cloud_accounts a ON a.id = s.account_id
       JOIN cloud_beta_invitations b ON b.invitation_hash = s.beta_invitation_hash AND b.apple_subject = a.apple_subject
       WHERE s.access_token_hash = ? AND s.access_expires_at_ms > ? AND s.expires_at_ms > ?
         AND s.revoked_at_ms IS NULL AND a.status = 'active'
         AND b.consumed_at_ms <= ? AND b.revoked_at_ms IS NULL AND b.membership_expires_at_ms > ?`,
    ).bind(hash(raw), now, now, now, now).first<{
      session_id: string; account_id: string; expires_at_ms: number; revoked_at_ms: number | null;
    }>();
    return row ? { sessionId: row.session_id, accountId: row.account_id,
      expiresAtMs: row.expires_at_ms, revokedAtMs: row.revoked_at_ms, accountStatus: "active" } : null;
  }

  async rotateRefresh(raw: string, now: number): Promise<CloudSessionTokens | null> {
    if (!TOKEN.test(raw) || !validTime(now)) return null;
    const accessToken = randomToken(), refreshToken = randomToken();
    const row = await this.db.prepare(
      `UPDATE cloud_sessions
       SET refresh_token_hash = ?, access_token_hash = ?, access_expires_at_ms = MIN(?, expires_at_ms)
       WHERE refresh_token_hash = ? AND revoked_at_ms IS NULL AND expires_at_ms > ?
         AND EXISTS (
           SELECT 1 FROM cloud_accounts a JOIN cloud_beta_invitations b
             ON b.apple_subject = a.apple_subject
           WHERE a.id = cloud_sessions.account_id AND a.status = 'active'
             AND b.invitation_hash = cloud_sessions.beta_invitation_hash
             AND b.consumed_at_ms <= ? AND b.revoked_at_ms IS NULL AND b.membership_expires_at_ms > ?
         )
       RETURNING expires_at_ms, access_expires_at_ms`,
    ).bind(hash(refreshToken), hash(accessToken), now + ACCESS_MS, hash(raw), now, now, now)
      .first<{ expires_at_ms: number; access_expires_at_ms: number }>();
    return row ? { accessToken, refreshToken, accessExpiresAtMs: row.access_expires_at_ms,
      refreshExpiresAtMs: row.expires_at_ms } : null;
  }

  async revokeAccessSession(raw: string, now: number): Promise<boolean> {
    if (!TOKEN.test(raw) || !validTime(now)) return false;
    const row = await this.db.prepare(
      `UPDATE cloud_sessions SET revoked_at_ms = ?
       WHERE access_token_hash = ? AND beta_invitation_hash IS NOT NULL
         AND revoked_at_ms IS NULL AND access_expires_at_ms > ? AND expires_at_ms > ?
         AND EXISTS (
           SELECT 1 FROM cloud_accounts a JOIN cloud_beta_invitations b
             ON b.apple_subject = a.apple_subject
           WHERE a.id = cloud_sessions.account_id AND a.status = 'active'
             AND b.invitation_hash = cloud_sessions.beta_invitation_hash
             AND b.consumed_at_ms <= ? AND b.revoked_at_ms IS NULL AND b.membership_expires_at_ms > ?
         )
       RETURNING id`,
    ).bind(now, hash(raw), now, now, now, now).first<{ id: string }>();
    return !!row;
  }
}
