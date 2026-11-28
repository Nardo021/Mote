import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isUuid } from "../utils/ids.js";
import type { CloudD1Database } from "./identityRepository.js";
import { pairingVerificationCode, type CloudPairingRegistration, type PairingPreview } from "./pairingRepository.js";

const RAW = /^[A-Za-z0-9_-]{32,128}$/;
const START = /^[A-Za-z0-9_-]{43}$/;
const HEX = /^[a-f0-9]{64}$/;
const TTL = 300_000;
const hash = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const random = () => randomBytes(32).toString("base64url");
const time = (n: number) => Number.isSafeInteger(n) && n > 0 && n < Number.MAX_SAFE_INTEGER - TTL;

// SQL fragments are constants; all caller input is parameter-bound.
// Require the issuing session still active until pairing completes.
const START_AUTH = `FROM cloud_beta_pairing_starts p
  JOIN cloud_accounts a ON a.id = p.account_id
  JOIN cloud_sessions s ON s.id = p.session_id AND s.account_id = a.id
  JOIN cloud_beta_invitations b ON b.invitation_hash = p.membership_hash
    AND b.invitation_hash = s.beta_invitation_hash AND b.apple_subject = a.apple_subject`;
const ACTIVE = `a.status = 'active' AND s.revoked_at_ms IS NULL
  AND s.expires_at_ms > ? AND b.revoked_at_ms IS NULL
  AND b.consumed_at_ms <= ? AND b.membership_expires_at_ms > ?`;
const CALLER = `EXISTS (SELECT 1 FROM cloud_sessions caller
  WHERE caller.account_id = p.account_id
    AND caller.beta_invitation_hash = p.membership_hash
    AND caller.access_token_hash = ? AND caller.revoked_at_ms IS NULL
    AND caller.access_expires_at_ms > ? AND caller.expires_at_ms > ?)`;

type State = "pending" | "approved" | "rejected" | "expired";
export type NativePairingTicket = PairingPreview & { ticketId: string; claimSecret: string };

/** Isolated candidate. No HTTP handler or deployment mode selects it yet. */
export class NativeBetaPairingRepository {
  constructor(private readonly db: CloudD1Database) {}

  /** An admitted mobile account explicitly requests one short-lived desktop start. */
  async issueStart(accessToken: string, now: number): Promise<{ pairingStart: string; expiresAtMs: number } | null> {
    if (!RAW.test(accessToken) || !time(now)) return null;
    const pairingStart = random();
    const row = await this.db.prepare(
      `INSERT INTO cloud_beta_pairing_starts
        (start_hash, account_id, session_id, membership_hash, created_at_ms, expires_at_ms)
       SELECT ?, a.id, s.id, b.invitation_hash, ?, MIN(?, s.expires_at_ms, b.membership_expires_at_ms)
       FROM cloud_sessions s JOIN cloud_accounts a ON a.id=s.account_id
       JOIN cloud_beta_invitations b ON b.invitation_hash=s.beta_invitation_hash AND b.apple_subject=a.apple_subject
       WHERE s.access_token_hash=? AND s.access_expires_at_ms > ? AND ${ACTIVE}
       RETURNING expires_at_ms`,
    ).bind(hash(pairingStart), now, now+TTL, hash(accessToken), now, now, now, now)
      .first<{expires_at_ms:number}>();
    return row ? { pairingStart, expiresAtMs: row.expires_at_ms } : null;
  }

  /** A single INSERT SELECT both binds the intended account and consumes the start.
   * A uniqueness/constraint failure cannot burn a start. No raw proof stored. */
  async create(start: string, reg: CloudPairingRegistration, now: number): Promise<NativePairingTicket | null> {
    if (!START.test(start) || !time(now) || !isUuid(reg.deviceId) ||
        typeof reg.deviceName !== "string" || !reg.deviceName || reg.deviceName.length > 120 ||
        reg.deviceName.trim() !== reg.deviceName ||
        (reg.platform !== "macos" && reg.platform !== "windows") ||
        !HEX.test(reg.deviceCredentialHash) || !HEX.test(reg.pollSecretHash) ||
        reg.deviceCredentialHash === reg.pollSecretHash) return null;
    const ticketId = randomUUID(), claimSecret = random();
    // Release only stale pending slots, never delete their one-use tombstones.
    await this.db.prepare(`UPDATE cloud_pairing_tickets SET status='expired'
      WHERE device_id=? AND status='pending' AND expires_at_ms<=?`).bind(reg.deviceId, now).run();
    const row = await this.db.prepare(
      `INSERT INTO cloud_pairing_tickets
        (id,device_id,device_name,device_platform,claim_secret_hash,poll_secret_hash,
         device_credential_hash,status,created_at_ms,expires_at_ms,beta_start_hash)
       SELECT ?,?,?,?,?,?,?,'pending',?,MIN(?,p.expires_at_ms),p.start_hash
       ${START_AUTH}
       WHERE p.start_hash=? AND p.created_at_ms<=? AND p.expires_at_ms>? AND ${ACTIVE}
         AND NOT EXISTS(SELECT 1 FROM cloud_devices WHERE id=?)
         AND NOT EXISTS(SELECT 1 FROM cloud_pairing_tickets WHERE device_id=? AND status='pending')
         AND NOT EXISTS(SELECT 1 FROM cloud_pairing_tickets WHERE beta_start_hash=p.start_hash)
       ON CONFLICT DO NOTHING RETURNING expires_at_ms`,
    ).bind(ticketId,reg.deviceId,reg.deviceName,reg.platform,hash(claimSecret),reg.pollSecretHash,
      reg.deviceCredentialHash,now,now+TTL,hash(start),now,now,now,now,now,reg.deviceId,reg.deviceId)
      .first<{expires_at_ms:number}>();
    return row ? { ticketId,claimSecret,deviceName:reg.deviceName,platform:reg.platform,
      expiresAtMs:row.expires_at_ms,verificationCode:pairingVerificationCode(ticketId,claimSecret) } : null;
  }

  async preview(ticketId: string, claim: string, accessToken: string, now: number): Promise<PairingPreview | null> {
    if (!isUuid(ticketId) || !RAW.test(claim) || !RAW.test(accessToken) || !time(now)) return null;
    const row = await this.db.prepare(
      `SELECT t.device_name,t.device_platform,t.expires_at_ms
       ${START_AUTH} JOIN cloud_pairing_tickets t ON t.beta_start_hash=p.start_hash
       WHERE t.id=? AND t.claim_secret_hash=? AND t.status='pending' AND t.expires_at_ms>?
         AND ${ACTIVE} AND ${CALLER}`,
    ).bind(ticketId,hash(claim),now,now,now,now,hash(accessToken),now,now)
      .first<{device_name:string;device_platform:"windows"|"macos";expires_at_ms:number}>();
    return row ? {deviceName:row.device_name,platform:row.device_platform,expiresAtMs:row.expires_at_ms,
      verificationCode:pairingVerificationCode(ticketId,claim)} : null;
  }

  /** Approval validates account, exact membership and both sessions in the
   * same UPDATE that fires the existing atomic device-creation trigger. */
  async approve(ticketId:string,claim:string,accessToken:string,confirmedCode:string,now:number):Promise<boolean> {
    if (!isUuid(ticketId)||!RAW.test(claim)||!RAW.test(accessToken)||!time(now)||
        confirmedCode!==pairingVerificationCode(ticketId,claim)) return false;
    try {
      const row=await this.db.prepare(
        `UPDATE cloud_pairing_tickets
         SET status='approved',claimed_by_account_id=(SELECT account_id FROM cloud_beta_pairing_starts WHERE start_hash=beta_start_hash)
         WHERE id=? AND claim_secret_hash=? AND status='pending' AND expires_at_ms>?
           AND EXISTS(SELECT 1 ${START_AUTH} WHERE p.start_hash=cloud_pairing_tickets.beta_start_hash
             AND ${ACTIVE} AND ${CALLER})
           AND NOT EXISTS(SELECT 1 FROM cloud_devices WHERE id=cloud_pairing_tickets.device_id)
         RETURNING id`,
      ).bind(ticketId,hash(claim),now,now,now,now,hash(accessToken),now,now).first<{id:string}>();
      return row?.id===ticketId;
    } catch { return false; }
  }

  async poll(ticketId:string,pollSecret:string,now:number):Promise<State|null>{
    if(!isUuid(ticketId)||!RAW.test(pollSecret)||!time(now))return null;
    const row=await this.db.prepare(
      `SELECT t.status,t.expires_at_ms FROM cloud_pairing_tickets t
       JOIN cloud_beta_pairing_starts p ON p.start_hash=t.beta_start_hash
       JOIN cloud_accounts a ON a.id=p.account_id
       JOIN cloud_beta_invitations b ON b.invitation_hash=p.membership_hash AND b.apple_subject=a.apple_subject
       WHERE t.id=? AND t.poll_secret_hash=? AND a.status='active'
        AND b.revoked_at_ms IS NULL AND b.consumed_at_ms<=? AND b.membership_expires_at_ms>?`,
    ).bind(ticketId,hash(pollSecret),now,now).first<{status:State;expires_at_ms:number}>();
    if(!row)return null;
    return row.status==="pending"&&row.expires_at_ms<=now?"expired":row.status;
  }

  async cancel(ticketId:string,pollSecret:string,now:number):Promise<State|null>{
    if(!isUuid(ticketId)||!RAW.test(pollSecret)||!time(now))return null;
    await this.db.prepare(`UPDATE cloud_pairing_tickets SET status='rejected'
      WHERE id=? AND poll_secret_hash=? AND beta_start_hash IS NOT NULL
        AND status='pending' AND expires_at_ms>?`).bind(ticketId,hash(pollSecret),now).run();
    return this.poll(ticketId,pollSecret,now);
  }
}
