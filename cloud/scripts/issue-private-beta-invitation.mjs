#!/usr/bin/env node
// Operator-only candidate. No HTTP issuance route, migration, deployment or retry.
import { createHash, randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

const DAY = 86_400_000;
const LEDGER = ["0001_core.sql", "0002_auth.sql", "0003_pairing_claim.sql", "0004_native_beta_admission.sql"];
const CONFIRM = "ISSUE_ONE_MOTE_STAGING_BETA_INVITATION";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function plan(args, env, isTTY) {
  if (args.length !== 1 || args[0] !== "--apply") throw new Error("Explicit --apply required");
  if (!isTTY) throw new Error("Interactive terminal required; do not redirect invitation output");
  if (env.MOTE_STAGING_D1_CONFIRM !== "mote-cloud-staging" ||
      env.MOTE_BETA_ISSUE_CONFIRM !== CONFIRM ||
      !/^[0-9a-f]{32}$/i.test(env.CLOUDFLARE_ACCOUNT_ID ?? "") ||
      !UUID.test(env.MOTE_CLOUD_STAGING_DB_ID ?? "") || !env.CLOUDFLARE_API_TOKEN) {
    throw new Error("Staging-only operator confirmation and credentials required");
  }
  return { account: env.CLOUDFLARE_ACCOUNT_ID, database: env.MOTE_CLOUD_STAGING_DB_ID,
    token: env.CLOUDFLARE_API_TOKEN };
}

export async function issueOne({ account, database, token }, { fetcher = fetch, clock = Date.now } = {}) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}`;
  async function request(path, body) {
    const response = await fetcher(base + path, {
      method: body === undefined ? "GET" : "POST", redirect: "error",
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : {"Content-Type": "application/json"}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) throw new Error("D1 request rejected");
    const data = await response.json();
    if (data.success !== true) throw new Error("D1 request failed");
    return data.result;
  }
  async function query(sql, params = []) {
    const result = await request("/query", { sql, params: params.map(String) });
    if (!Array.isArray(result) || result.length !== 1 || result[0]?.success !== true)
      throw new Error("D1 query failed");
    return result[0];
  }
  const db = await request("");
  if (db?.name !== "mote-cloud-staging" || db?.uuid !== database)
    throw new Error("D1 target mismatch");
  const ledger = await query("SELECT name FROM d1_migrations ORDER BY id");
  if (JSON.stringify(ledger.results?.map(r => r.name)) !== JSON.stringify(LEDGER))
    throw new Error("D1 candidate migration ledger mismatch");
  const now = clock();
  if (!Number.isSafeInteger(now) || now <= 0 || !Number.isSafeInteger(now + 30 * DAY))
    throw new Error("Invalid operator clock");
  const expiresAtMs = now + DAY;
  const membershipExpiresAtMs = now + 30 * DAY;
  const invitation = randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(invitation).digest("hex");
  // This is the same bounded INSERT contract as PrivateBetaAdmissionRepository.
  // No raw invitation, token, or Apple subject is sent to D1.
  try {
    const insert = await query(
      "INSERT INTO cloud_beta_invitations (invitation_hash, created_at_ms, expires_at_ms, membership_expires_at_ms) VALUES (?,?,?,?)",
      [hash, now, expiresAtMs, membershipExpiresAtMs]);
    if (insert.meta?.changes !== 1) throw new Error("Unexpected insert count");
    const check = await query(
      "SELECT invitation_hash, created_at_ms, expires_at_ms, membership_expires_at_ms, apple_subject, consumed_at_ms, revoked_at_ms FROM cloud_beta_invitations WHERE invitation_hash=?",
      [hash]);
    const r = check.results?.[0];
    if (check.results?.length !== 1 || r.invitation_hash !== hash ||
        r.created_at_ms !== now || r.expires_at_ms !== expiresAtMs ||
        r.membership_expires_at_ms !== membershipExpiresAtMs ||
        r.apple_subject !== null || r.consumed_at_ms !== null || r.revoked_at_ms !== null)
      throw new Error("Readback mismatch");
  } catch {
    // An uncertain write may have committed. Never retry or output the invitation.
    // Hash only is available for explicit operator investigation/revocation.
    throw new Error("ISSUANCE_UNCERTAIN_NO_RETRY digest=" + hash);
  }
  return { invitation, expiresAtMs, membershipExpiresAtMs };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const config = plan(process.argv.slice(2), process.env, process.stdout.isTTY === true);
    const issued = await issueOne(config);
    // Only the operator's interactive terminal sees the raw credential, once.
    console.log(JSON.stringify({ status: "BETA_INVITATION_ISSUED", ...issued }));
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    console.error(/^ISSUANCE_UNCERTAIN_NO_RETRY digest=[0-9a-f]{64}$/.test(message)
      ? message : "BETA_INVITATION_BLOCKED: preflight or request failed; do not blindly retry");
    process.exitCode = 1;
  }
}
