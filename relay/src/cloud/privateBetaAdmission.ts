import { createHash, randomBytes } from "node:crypto";
import type { CloudD1Database } from "./identityRepository.js";

const INVITATION = /^[A-Za-z0-9_-]{43}$/;
const DAY_MS = 86_400_000;
function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
function validTime(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}
function validSubject(value: string): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

export type IssuedBetaInvitation = Readonly<{
  invitation: string;
  expiresAtMs: number;
  membershipExpiresAtMs: number;
}>;

/**
 * Isolated candidate data layer. Not imported by any deployed request handler.
 * The caller MUST first verify Apple's issuer, audience, signature and nonce,
 * and atomically consume its challenge; a caller-supplied subject is NOT proof.
 * Membership is scoped to this isolated database and pinned Apple audience.
 */
export class PrivateBetaAdmissionRepository {
  constructor(private readonly db: CloudD1Database) {}

  /** Operator-only primitive; do not expose as an unauthenticated endpoint. */
  async issueInvitation(nowMs: number, expiresAtMs: number, membershipExpiresAtMs: number): Promise<IssuedBetaInvitation> {
    if (![nowMs, expiresAtMs, membershipExpiresAtMs].every(validTime) ||
        expiresAtMs <= nowMs || expiresAtMs - nowMs > DAY_MS ||
        membershipExpiresAtMs <= expiresAtMs ||
        membershipExpiresAtMs - nowMs > 30 * DAY_MS) {
      throw new Error("Invalid beta invitation lifetime");
    }
    const invitation = randomBytes(32).toString("base64url");
    const result = await this.db.prepare(
      `INSERT INTO cloud_beta_invitations
       (invitation_hash, created_at_ms, expires_at_ms, membership_expires_at_ms)
       VALUES (?, ?, ?, ?)`,
    ).bind(digest(invitation), nowMs, expiresAtMs, membershipExpiresAtMs).run();
    if (result.meta.changes !== 1) throw new Error("Beta invitation issuance failed");
    return { invitation, expiresAtMs, membershipExpiresAtMs };
  }

  /**
   * A single conditional UPDATE is both consumption and membership creation.
   * No read-then-write gap. UNIQUE subject prevents a second membership even
   * across invitations, and an expired/revoked member cannot silently rejoin.
   * Never fall back to granting on a database error.
   */
  async redeemInvitation(invitation: string, verifiedAppleSubject: string, nowMs: number): Promise<boolean> {
    if (!INVITATION.test(invitation) || !validSubject(verifiedAppleSubject) || !validTime(nowMs)) return false;
    const row = await this.db.prepare(
      `UPDATE cloud_beta_invitations
       SET apple_subject = ?, consumed_at_ms = ?
       WHERE invitation_hash = ? AND consumed_at_ms IS NULL AND revoked_at_ms IS NULL
         AND created_at_ms <= ? AND expires_at_ms > ?
         AND NOT EXISTS (
           SELECT 1 FROM cloud_beta_invitations existing WHERE existing.apple_subject = ?
         )
       RETURNING apple_subject`,
    ).bind(verifiedAppleSubject, nowMs, digest(invitation), nowMs, nowMs, verifiedAppleSubject)
      .first<{ apple_subject: string }>();
    return row?.apple_subject === verifiedAppleSubject;
  }

  async isActiveMember(verifiedAppleSubject: string, nowMs: number): Promise<boolean> {
    if (!validSubject(verifiedAppleSubject) || !validTime(nowMs)) return false;
    const row = await this.db.prepare(
      `SELECT apple_subject FROM cloud_beta_invitations
       WHERE apple_subject = ? AND consumed_at_ms <= ?
         AND revoked_at_ms IS NULL AND membership_expires_at_ms > ?`,
    ).bind(verifiedAppleSubject, nowMs, nowMs).first<{ apple_subject: string }>();
    return row?.apple_subject === verifiedAppleSubject;
  }

  /** Revokes a membership, including expired memberships. No reactivation. */
  async revokeMember(verifiedAppleSubject: string, nowMs: number): Promise<boolean> {
    if (!validSubject(verifiedAppleSubject) || !validTime(nowMs)) return false;
    const row = await this.db.prepare(
      `UPDATE cloud_beta_invitations SET revoked_at_ms = ?
       WHERE apple_subject = ? AND consumed_at_ms <= ? AND revoked_at_ms IS NULL
       RETURNING apple_subject`,
    ).bind(nowMs, verifiedAppleSubject, nowMs).first<{ apple_subject: string }>();
    return row?.apple_subject === verifiedAppleSubject;
  }

  async revokeUnusedInvitation(invitation: string, nowMs: number): Promise<boolean> {
    if (!INVITATION.test(invitation) || !validTime(nowMs)) return false;
    const row = await this.db.prepare(
      `UPDATE cloud_beta_invitations SET revoked_at_ms = ?
       WHERE invitation_hash = ? AND consumed_at_ms IS NULL AND revoked_at_ms IS NULL
         AND created_at_ms <= ?
       RETURNING invitation_hash`,
    ).bind(nowMs, digest(invitation), nowMs).first<{ invitation_hash: string }>();
    return row?.invitation_hash === digest(invitation);
  }
}
