import { createHash } from "node:crypto";
import { authorizeCloudLock, type CloudLockAuthorization } from "./authorization.js";
import { CloudIdentityRepository, type CloudD1Database } from "./identityRepository.js";
import { isolatedClause, legacySchemaMode } from "./legacySchema.js";
import { isUuid } from "../utils/ids.js";
import { NativeBetaIdentityRepository } from "./nativeBetaIdentity.js";

const RAW_PROOF = /^[A-Za-z0-9_-]{32,128}$/;
// Non-serializable proof: only this module can mint a verified admission.
const verifiedAdmissions = new WeakSet<object>();

export type VerifiedCloudDeviceAdmission = Readonly<{
  deviceId: string;
  /** Authoritative owner from D1, never client-supplied. */
  tenantAccountId: string;
}>;

/**
 * Fail-closed admission decision for a future Cloud device WebSocket.
 * Must run before entering any tenant Durable Object, and again after a
 * connection restart / credential revocation. It does NOT accept a socket.
 *
 * The desktop's raw credential MUST be read from the existing v1 "auth"
 * frame or another authenticated transport, not a URL query parameter.
 */
export async function authorizeCloudDeviceAdmission(
  db: CloudD1Database,
  deviceId: string,
  rawCredential: string,
): Promise<VerifiedCloudDeviceAdmission | null> {
  if (!isUuid(deviceId) || !RAW_PROOF.test(rawCredential)) return null;
  const credentialHash = createHash("sha256").update(rawCredential, "utf8").digest("hex");
  const legacyOnly = isolatedClause(await legacySchemaMode(db), `
       AND NOT EXISTS (
         SELECT 1 FROM cloud_pairing_tickets t
         WHERE t.device_id = d.id AND t.beta_start_hash IS NOT NULL
       )
       AND NOT EXISTS (
         SELECT 1 FROM cloud_beta_invitations b WHERE b.apple_subject = a.apple_subject
       )`);
  const row = await db.prepare(
    `SELECT d.id, d.owner_account_id
     FROM cloud_devices d
     INNER JOIN cloud_accounts a ON a.id = d.owner_account_id
     WHERE d.id = ? AND d.credential_hash = ?
       AND d.status = 'active' AND a.status = 'active'${legacyOnly}`,
  ).bind(deviceId, credentialHash).first<{ id: string; owner_account_id: string }>();
  if (!row || !isUuid(row.owner_account_id)) return null;
  const admission: VerifiedCloudDeviceAdmission = Object.freeze({
    deviceId: row.id, tenantAccountId: row.owner_account_id,
  });
  verifiedAdmissions.add(admission);
  return admission;
}

/**
 * Only a verified session can obtain the tenant's name for command dispatch.
 * This is a policy/composition function, not the command execution endpoint.
 */
export async function authorizeCloudCommandAdmission(
  db: CloudD1Database,
  accessToken: string,
  deviceId: string,
  action: unknown,
  nowMs: number,
): Promise<CloudLockAuthorization> {
  const identity = new CloudIdentityRepository(db);
  const session = await identity.authenticateAccess(accessToken, nowMs);
  // Never look up device metadata for unauthenticated callers.
  if (!session) return { allowed: false, status: 401, reason: "unauthenticated" };
  const device = isUuid(deviceId) ? await identity.getActiveDevice(deviceId) : null;
  return authorizeCloudLock({ session, device, requestedDeviceId: deviceId, requestedAction: action, nowMs });
}

/** Use ONLY verified admissions' tenantAccountId as idFromName input. */
export function cloudTenantObjectKey(admission: VerifiedCloudDeviceAdmission): string {
  if (!verifiedAdmissions.has(admission) ||
      !isUuid(admission.deviceId) || !isUuid(admission.tenantAccountId)) {
    throw new Error("Unverified tenant admission.");
  }
  return `mote-cloud-account:${admission.tenantAccountId}`;
}

// Candidate native device authority: the approved ticket must match the
// original device ID, credential digest, account and exact beta membership.
// Unlike pairing creation, an approved device does not require the issuing
// phone session to remain logged in. Membership revocation/expiry is global.
const NATIVE_DEVICE_JOIN = `FROM cloud_devices d
  JOIN cloud_accounts a ON a.id=d.owner_account_id
  JOIN cloud_pairing_tickets t ON t.device_id=d.id AND t.status='approved'
    AND t.claimed_by_account_id=a.id AND t.device_credential_hash=d.credential_hash
  JOIN cloud_beta_pairing_starts p ON p.start_hash=t.beta_start_hash AND p.account_id=a.id
  JOIN cloud_beta_invitations b ON b.invitation_hash=p.membership_hash AND b.apple_subject=a.apple_subject`;
const NATIVE_ACTIVE = `d.status='active' AND a.status='active'
  AND b.consumed_at_ms<=? AND b.revoked_at_ms IS NULL AND b.membership_expires_at_ms>?`;
const validNow = (now: number) => Number.isSafeInteger(now) && now > 0;
const digest = (s: string) => createHash("sha256").update(s,"utf8").digest("hex");

export async function authorizeNativeCloudDeviceAdmission(
  db: CloudD1Database, deviceId: string, rawCredential: string, now: number,
): Promise<VerifiedCloudDeviceAdmission | null> {
  if (!isUuid(deviceId) || !RAW_PROOF.test(rawCredential) || !validNow(now)) return null;
  const row=await db.prepare(
    `SELECT d.id,d.owner_account_id ${NATIVE_DEVICE_JOIN}
     WHERE d.id=? AND d.credential_hash=? AND ${NATIVE_ACTIVE}`,
  ).bind(deviceId,digest(rawCredential),now,now).first<{id:string;owner_account_id:string}>();
  if (!row || !isUuid(row.owner_account_id)) return null;
  const admission=Object.freeze({deviceId:row.id,tenantAccountId:row.owner_account_id});
  verifiedAdmissions.add(admission);
  return admission;
}

/** Hibernating sockets carry a digest, never the raw credential. */
export async function nativeDeviceDigestMatches(
  db:CloudD1Database,deviceId:string,owner:string,credentialHash:string,now:number,
):Promise<boolean>{
  if(!isUuid(deviceId)||!isUuid(owner)||!(/^[a-f0-9]{64}$/).test(credentialHash)||!validNow(now))return false;
  const row=await db.prepare(`SELECT d.id ${NATIVE_DEVICE_JOIN}
    WHERE d.id=? AND d.owner_account_id=? AND d.credential_hash=? AND ${NATIVE_ACTIVE}`)
    .bind(deviceId,owner,credentialHash,now,now).first<{id:string}>();
  return row?.id===deviceId;
}

/** Candidate command gate. The second SELECT checks membership, exact
 * session and device in the same statement, not just a previous session read.
 * Optional socket digest is required by the final realtime dispatch check. */
export async function authorizeNativeCloudCommandAdmission(
  db:CloudD1Database,accessToken:string,deviceId:string,action:unknown,now:number,
  socketCredentialHash?:string,
):Promise<CloudLockAuthorization>{
  const identity=new NativeBetaIdentityRepository(db);
  const session=await identity.authenticateAccess(accessToken,now);
  if(!session)return {allowed:false,status:401,reason:"unauthenticated"};
  if(!isUuid(deviceId)|| (socketCredentialHash!==undefined&&!/^[a-f0-9]{64}$/.test(socketCredentialHash)))
    return {allowed:false,status:404,reason:"not_found"};
  const row=await db.prepare(
    `SELECT d.id,d.owner_account_id,d.status ${NATIVE_DEVICE_JOIN}
     JOIN cloud_sessions s ON s.account_id=a.id AND s.beta_invitation_hash=b.invitation_hash
     WHERE d.id=? AND a.id=? AND s.id=? AND s.access_token_hash=?
       AND s.revoked_at_ms IS NULL AND s.access_expires_at_ms>? AND s.expires_at_ms>?
       AND ${NATIVE_ACTIVE}
       AND (? IS NULL OR d.credential_hash=?)`,
  ).bind(deviceId,session.accountId,session.sessionId,digest(accessToken),now,now,now,now,
    socketCredentialHash??null,socketCredentialHash??null)
    .first<{id:string;owner_account_id:string;status:"active"}>();
  return authorizeCloudLock({session,device:row?{id:row.id,ownerAccountId:row.owner_account_id,status:row.status}:null,
    requestedDeviceId:deviceId,requestedAction:action,nowMs:now});
}

const NATIVE_CALLER_JOIN = `JOIN cloud_sessions s ON s.account_id=a.id AND s.beta_invitation_hash=b.invitation_hash`;
const NATIVE_CALLER_ACTIVE = `s.access_token_hash=? AND s.revoked_at_ms IS NULL
  AND s.access_expires_at_ms>? AND s.expires_at_ms>?`;

/** Native device listing never includes legacy device rows or credential hashes. */
export async function listNativeDevices(db:CloudD1Database,accessToken:string,now:number):Promise<ReadonlyArray<{
  id:string;name:string;platform:"windows"|"macos";status:"active";
}>>{
  if(!RAW_PROOF.test(accessToken)||!validNow(now))return [];
  const result=await db.prepare(`SELECT DISTINCT d.id,d.name,d.platform,d.status
    ${NATIVE_DEVICE_JOIN} ${NATIVE_CALLER_JOIN}
    WHERE ${NATIVE_CALLER_ACTIVE} AND ${NATIVE_ACTIVE}
    ORDER BY d.created_at_ms DESC`).bind(digest(accessToken),now,now,now,now)
    .all<{id:string;name:string;platform:"windows"|"macos";status:"active"}>();
  return result.results;
}

/** Idempotent tombstone with ownership, native ticket and active session and
 * membership checked within the same write. Never revokes legacy devices. */
export async function revokeNativeDevice(db:CloudD1Database,accessToken:string,deviceId:string,now:number):Promise<boolean>{
  if(!RAW_PROOF.test(accessToken)||!isUuid(deviceId)||!validNow(now))return false;
  const row=await db.prepare(`UPDATE cloud_devices SET status='revoked',
      updated_at_ms=CASE WHEN status='active' THEN MAX(updated_at_ms,?) ELSE updated_at_ms END
    WHERE id=? AND EXISTS(SELECT 1 ${NATIVE_DEVICE_JOIN} ${NATIVE_CALLER_JOIN}
      WHERE d.id=cloud_devices.id AND ${NATIVE_CALLER_ACTIVE}
        AND a.status='active' AND b.consumed_at_ms<=? AND b.revoked_at_ms IS NULL AND b.membership_expires_at_ms>?)
    RETURNING id`).bind(now,deviceId,digest(accessToken),now,now,now,now).first<{id:string}>();
  return row?.id===deviceId;
}
