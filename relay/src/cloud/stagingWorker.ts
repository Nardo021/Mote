import { timingSafeEqual } from "node:crypto";

import {
  AppleIdentityError,
  fetchAppleJwks,
  verifyAppleIdentityToken,
  type AppleJwks,
} from "./appleIdentity.js";
import { CloudIdentityRepository, type CloudD1Database } from "./identityRepository.js";
import { LegacySchemaError, legacySchemaMode } from "./legacySchema.js";
import { CloudPairingRepository } from "./pairingRepository.js";
import { NativeBetaIdentityRepository } from "./nativeBetaIdentity.js";
import { authorizeCloudCommandAdmission, authorizeCloudDeviceAdmission, cloudTenantObjectKey, authorizeNativeCloudDeviceAdmission, authorizeNativeCloudCommandAdmission, listNativeDevices, revokeNativeDevice } from "./tenantAdmission.js";
import { NativeBetaPairingRepository } from "./nativeBetaPairing.js";

/**
 * Entirely separate staging-only Worker entrypoint. The original self-hosted
 * relay/src/worker/index.ts must NOT import, route to or deploy this handler.
 */
/** Real namespace binding is supplied by the isolated Cloud Worker config. */
export type CloudTenantNamespace = {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
};

export type CloudStagingEnv = Readonly<{
  CLOUD_DB?: CloudD1Database;
  MOTE_CLOUD_STAGING_ENABLED?: string;
  MOTE_CLOUD_STAGING_GATE?: string;
  APPLE_CLIENT_ID?: string;
  CLOUD_TENANTS?: CloudTenantNamespace;
  MOTE_CLOUD_INTERNAL_SECRET?: string;
}>;

type HandlerDependencies = Readonly<{
  jwks?: () => Promise<AppleJwks>;
  now?: () => number;
  /** Wall-clock budget for reading a request body, including a stalled stream. */
  bodyDeadlineMs?: number;
  /** Candidate identity-only harness; never selected by a deployed env/header. */
  nativeBetaIdentityOnly?: true;
  /** Explicit candidate entrypoint only; never selected by request or env. */
  nativeBetaFull?: true;
}>;

const BODY_MAX_BYTES = 16_384;
const BODY_DEADLINE_MS = 5_000;

class RequestBoundaryError extends Error {
  readonly status: 400 | 408;
  constructor(status: 400 | 408) {
    super(status === 408 ? "request_timeout" : "invalid_request");
    this.name = "RequestBoundaryError";
    this.status = status;
  }
}

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Type": "application/json; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
} as const;

function respond(status: number, body: unknown): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: SECURITY_HEADERS });
}

function gateMatches(provided: string | null, configured: string | undefined): boolean {
  if (!provided || !configured || configured.length < 32) return false;
  const expected = Buffer.from(configured, "utf8");
  const actual = Buffer.from(provided, "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function jsonBody(
  request: Request,
  clock: () => number,
  deadlineMs = BODY_DEADLINE_MS,
): Promise<Record<string, unknown> | null> {
  const declared = request.headers.get("Content-Length");
  if (declared !== null && (!/^\d{1,6}$/.test(declared) || Number(declared) > BODY_MAX_BYTES)) {
    throw new RequestBoundaryError(400);
  }
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) throw new RequestBoundaryError(408);
  if (!request.body) return null;
  const reader = request.body.getReader();
  const started = clock();
  const deadlineAt = started + deadlineMs;
  let observed = started;
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const remaining = (): number => {
    const now = clock();
    if (now > observed) observed = now;
    return deadlineAt - observed;
  };
  try {
    for (;;) {
      const left = remaining();
      if (!Number.isFinite(left) || left <= 0) throw new RequestBoundaryError(408);
      const pending = reader.read();
      const arrived = pending.then((value) => ({ kind: "chunk" as const, value }));
      pending.catch(() => undefined);
      arrived.catch(() => undefined);
      const outcome = await Promise.race([
        arrived,
        new Promise<{ kind: "timeout" }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: "timeout" }), left);
        }),
      ]);
      if (timer) clearTimeout(timer);
      timer = undefined;
      if (outcome.kind === "timeout" || remaining() <= 0) throw new RequestBoundaryError(408);
      if (outcome.value.done) break;
      total += outcome.value.value.byteLength;
      if (total > BODY_MAX_BYTES) throw new RequestBoundaryError(400);
      chunks.push(outcome.value.value);
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error instanceof RequestBoundaryError ? error : new RequestBoundaryError(400);
  } finally {
    if (timer) clearTimeout(timer);
    try { reader.releaseLock(); } catch { /* A cancelled read still owns the lock. */ }
  }
  if (total === 0) return null;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function bearerToken(request: Request): string | null {
  const authorization = request.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) return null;
  const token = authorization.slice(7);
  return /^[A-Za-z0-9_-]{32,128}$/.test(token) ? token : null;
}

/**
 * P0B staging identity API. Disabled unless BOTH the explicit enable flag
 * and the private non-shipped staging gate secret are configured.
 *
 * NEVER embed MOTE_CLOUD_STAGING_GATE in a public application.
 * Rate-limit and pairing hardening precede removing this staging-only gate.
 */
export function createCloudStagingHandler(deps: HandlerDependencies = {}) {
  return async function handle(request: Request, env: CloudStagingEnv): Promise<Response> {
    if (
      env.MOTE_CLOUD_STAGING_ENABLED !== "true" ||
      !env.CLOUD_DB ||
      !env.APPLE_CLIENT_ID ||
      !gateMatches(request.headers.get("X-Mote-Staging-Gate"), env.MOTE_CLOUD_STAGING_GATE)
    ) {
      return respond(503, { error: "staging_unavailable" });
    }
    const url = new URL(request.url);
    if (url.protocol !== "https:" &&
        !(url.hostname === "127.0.0.1" || url.hostname === "localhost")) {
      return respond(400, { error: "https_required" });
    }
    const clock = deps.now ?? Date.now;
    const repo = new CloudIdentityRepository(env.CLOUD_DB);
    const pairing = new CloudPairingRepository(env.CLOUD_DB);
    const nativeFull = deps.nativeBetaFull === true;
    const native = nativeFull || deps.nativeBetaIdentityOnly === true ? new NativeBetaIdentityRepository(env.CLOUD_DB) : null;
    const nativePairing = nativeFull ? new NativeBetaPairingRepository(env.CLOUD_DB) : null;

    try {
      // Incomplete native mode must never fall through to old pairing, device,
      // or command paths. This option is only used by the isolated tests.
      if (native && url.search) return respond(404, { error: "not_found" });
      if (native && !nativeFull && !((request.method === "GET" && ["/cloud/v1/health", "/cloud/v1/me"].includes(url.pathname)) ||
        (request.method === "POST" && ["/cloud/v1/auth/challenge", "/cloud/v1/auth/apple",
          "/cloud/v1/session/refresh", "/cloud/v1/session/logout"].includes(url.pathname)))) {
        return respond(404, { error: "not_found" });
      }
      if (url.pathname === "/cloud/v1/health" && request.method === "GET") {
        return respond(200, { service: "mote-cloud", status: "staging" });
      }

      if (url.pathname === "/cloud/v1/auth/challenge" && request.method === "POST") {
        return respond(201, await repo.createChallenge(clock()));
      }

      if (url.pathname === "/cloud/v1/auth/apple" && request.method === "POST") {
        const body = await jsonBody(request, clock, deps.bodyDeadlineMs);
        if (typeof body?.identityToken !== "string" ||
            typeof body.challengeId !== "string" ||
            (native && body.invitation !== undefined && typeof body.invitation !== "string")) {
          return respond(400, { error: "invalid_request" });
        }
        const expectedNonceHash = await repo.pendingChallengeHash(body.challengeId, clock());
        if (!expectedNonceHash) return respond(401, { error: "authentication_failed" });
        const identity = await verifyAppleIdentityToken(
          body.identityToken, await (deps.jwks ?? fetchAppleJwks)(),
          { audience: env.APPLE_CLIENT_ID, expectedNonceHash, now: clock },
        );
        if (!native) await legacySchemaMode(env.CLOUD_DB);
        const consumedAt = clock();
        if (!(await repo.consumeChallenge(body.challengeId, expectedNonceHash, consumedAt))) {
          return respond(401, { error: "authentication_failed" });
        }
        const issuedAt = clock();
        if (native) {
          const login = await native.signInVerifiedSubject(identity.subject,
            typeof body.invitation === "string" ? body.invitation : undefined, issuedAt);
          return login ? respond(200, login) : respond(403, { error: "beta_admission_required" });
        }
        const accountId = await repo.createOrGetAccount(identity.subject, issuedAt);
        if (!accountId) return respond(403, { error: "account_disabled" });
        const session = await repo.issueSession(accountId, clock());
        if (!session) return respond(403, { error: "account_disabled" });
        return respond(200, { accountId, ...session });
      }

      if (url.pathname === "/cloud/v1/session/refresh" && request.method === "POST") {
        const body = await jsonBody(request, clock, deps.bodyDeadlineMs);
        if (typeof body?.refreshToken !== "string") return respond(400, { error: "invalid_request" });
        const refreshedAt = clock();
        const tokens = native ? await native.rotateRefresh(body.refreshToken, refreshedAt) : await repo.rotateRefresh(body.refreshToken, refreshedAt);
        return tokens ? respond(200, tokens) : respond(401, { error: "unauthenticated" });
      }

      if (url.pathname === "/cloud/v1/session/logout" && request.method === "POST") {
        const raw = bearerToken(request);
        if (native) {
          return raw && await native.revokeAccessSession(raw, clock())
            ? respond(204, null) : respond(401, { error: "unauthenticated" });
        }
        if (!raw || !(await repo.authenticateAccess(raw, clock()))) {
          return respond(401, { error: "unauthenticated" });
        }
        await repo.revokeAccessSession(raw, clock());
        return respond(204, null);
      }

      if (
        (url.pathname === "/cloud/v1/me" || url.pathname === "/cloud/v1/devices") &&
        request.method === "GET"
      ) {
        const raw = bearerToken(request);
        const session = raw ? await (native ?? repo).authenticateAccess(raw, clock()) : null;
        if (!session) return respond(401, { error: "unauthenticated" });
        if (url.pathname === "/cloud/v1/me") {
          return respond(200, { accountId: session.accountId });
        }
        return respond(200, { devices: nativeFull && raw
          ? await listNativeDevices(env.CLOUD_DB,raw,clock())
          : await repo.listActiveDevices(session.accountId) });
      }

      if (nativePairing && url.pathname === "/cloud/v1/pairings/start" && request.method === "POST") {
        const raw = bearerToken(request);
        const start = raw ? await nativePairing.issueStart(raw,clock()) : null;
        return start ? respond(201,start) : respond(401,{error:"unauthenticated"});
      }

      // Staging-only pairing. The gate must never ship in user applications.
      // Pairing creation is desktop-internal and subject to pre-public rate-limit
      // work. Proof material is only accepted in request bodies, never URLs.
      if (url.pathname === "/cloud/v1/pairings" && request.method === "POST") {
        const body = await jsonBody(request, clock, deps.bodyDeadlineMs);
        if (typeof body?.deviceId !== "string" ||
            typeof body.deviceName !== "string" ||
            (body.platform !== "macos" && body.platform !== "windows") ||
            typeof body.deviceCredentialHash !== "string" ||
            typeof body.pollSecretHash !== "string") {
          return respond(400, { error: "invalid_request" });
        }
        const registration = {
          deviceId: body.deviceId,
          deviceName: body.deviceName,
          platform: body.platform,
          deviceCredentialHash: body.deviceCredentialHash,
          pollSecretHash: body.pollSecretHash,
        } as const;
        if (nativePairing && typeof body.pairingStart !== "string") return respond(400,{error:"invalid_request"});
        const created = nativePairing
          ? await nativePairing.create(body.pairingStart as string,registration,clock())
          : await pairing.create(registration,clock());
        return created ? respond(201, created) : respond(409, { error: "pairing_unavailable" });
      }

      const pairingPath = /^\/cloud\/v1\/pairings\/([a-f0-9-]{36})\/(preview|approve|status|cancel)$/.exec(url.pathname);
      if (pairingPath && request.method === "POST") {
        const [, ticketId, operation] = pairingPath;
        if (!ticketId) return respond(404, { error: "not_found" });
        const body = await jsonBody(request, clock, deps.bodyDeadlineMs);
        if (operation === "status" || operation === "cancel") {
          if (typeof body?.pollSecret !== "string") {
            return respond(400, { error: "invalid_request" });
          }
          const selected = nativePairing ?? pairing;
          const status = operation === "cancel"
            ? await selected.cancel(ticketId, body.pollSecret, clock())
            : await selected.poll(ticketId, body.pollSecret, clock());
          return status ? respond(200, { status }) : respond(404, { error: "not_found" });
        }

        const raw = bearerToken(request);
        const session = raw ? await (native ?? repo).authenticateAccess(raw, clock()) : null;
        if (!session || !raw) return respond(401, { error: "unauthenticated" });
        if (typeof body?.claimSecret !== "string") {
          return respond(400, { error: "invalid_request" });
        }
        const preview = nativePairing
          ? await nativePairing.preview(ticketId,body.claimSecret,raw,clock())
          : await pairing.preview(ticketId, body.claimSecret, clock());
        if (!preview) return respond(404, { error: "not_found" });
        if (operation === "preview") return respond(200, preview);

        // Explicit visual code confirmation in the iOS pairing UI.
        if (body.confirmedCode !== preview.verificationCode) {
          return respond(400, { error: "confirmation_required" });
        }
        const approved = nativePairing
          ? await nativePairing.approve(ticketId,body.claimSecret,raw,preview.verificationCode,clock())
          : await pairing.approve(ticketId, body.claimSecret, session.accountId, clock());
        return approved ? respond(200, { status: "approved" }) : respond(409, { error: "pairing_unavailable" });
      }


      // Authenticate the upgrade before resolving any tenant. The original
      // credential is forwarded only on the internal server-to-DO request;
      // the DO independently verifies it and binds the first frame to it.
      const wsRoute = /^\/cloud\/v1\/ws\/device\/([a-f0-9-]{36})$/i.exec(url.pathname);
      if (wsRoute && request.method === "GET") {
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
          return respond(426, { error: "upgrade_required" });
        }
        const deviceId = wsRoute[1];
        if (!deviceId || !env.CLOUD_TENANTS ||
            !env.MOTE_CLOUD_INTERNAL_SECRET ||
            env.MOTE_CLOUD_INTERNAL_SECRET.length < 32) {
          return respond(503, { error: "service_unavailable" });
        }
        const credential = bearerToken(request);
        if (!credential || url.search) return respond(401, { error: "unauthenticated" });
        const admission = nativeFull
          ? await authorizeNativeCloudDeviceAdmission(env.CLOUD_DB,deviceId,credential,clock())
          : await authorizeCloudDeviceAdmission(env.CLOUD_DB, deviceId, credential);
        if (!admission) return respond(404, { error: "not_found" });
        const key = cloudTenantObjectKey(admission);
        const stub = env.CLOUD_TENANTS.get(env.CLOUD_TENANTS.idFromName(key));
        // Copy the original upgrade request (including WebSocket handshake),
        // but REPLACE all privileged headers with server-owned values.
        const target = new URL(`/internal/ws/${deviceId}`, request.url);
        const forwarded = new Request(target, request);
        const headers = new Headers(forwarded.headers);
        headers.delete("Authorization");
        headers.delete("X-Mote-Staging-Gate");
        headers.delete("X-Mote-Cloud-Internal");
        headers.delete("X-Mote-Cloud-Owner");
        headers.set("X-Mote-Cloud-Internal", env.MOTE_CLOUD_INTERNAL_SECRET);
        headers.set("X-Mote-Cloud-Owner", admission.tenantAccountId);
        headers.set("Authorization", `Bearer ${credential}`);
        return stub.fetch(new Request(forwarded, { headers }));
      }

      // A D1 tombstone is authoritative for future admissions. Existing
      // sockets are revalidated on frames/dispatch; this does not recall a
      // command already sent or guarantee instantaneous disconnect.
      const revokeRoute = /^\/cloud\/v1\/devices\/([a-f0-9-]{36})\/revoke$/.exec(url.pathname);
      if (revokeRoute && request.method === "POST") {
        const raw = bearerToken(request);
        if (!raw || !(await (native ?? repo).authenticateAccess(raw, clock()))) {
          return respond(401, { error: "unauthenticated" });
        }
        if (!revokeRoute[1] || !(nativeFull
          ? await revokeNativeDevice(env.CLOUD_DB,raw,revokeRoute[1],clock())
          : await repo.revokeDevice(raw,revokeRoute[1],clock()))) {
          return respond(404, { error: "not_found" });
        }
        return respond(204, null);
      }

      const commandRoute = /^\/cloud\/v1\/devices\/([a-f0-9-]{36})\/commands$/i.exec(url.pathname);
      if (commandRoute && request.method === "POST") {
        const deviceId = commandRoute[1];
        const accessToken = bearerToken(request);
        if (!accessToken) return respond(401, { error: "unauthenticated" });
        if (!deviceId) return respond(404, { error: "not_found" });
        const body = await jsonBody(request, clock, deps.bodyDeadlineMs);
        if (!body || body.action === undefined) {
          return respond(400, { error: "invalid_request" });
        }
        const allowed = nativeFull
          ? await authorizeNativeCloudCommandAdmission(env.CLOUD_DB,accessToken,deviceId,body.action,clock())
          : await authorizeCloudCommandAdmission(env.CLOUD_DB, accessToken, deviceId, body.action, clock());
        if (!allowed.allowed) {
          return respond(allowed.status, { error: allowed.reason });
        }
        if (!env.CLOUD_TENANTS || !env.MOTE_CLOUD_INTERNAL_SECRET ||
            env.MOTE_CLOUD_INTERNAL_SECRET.length < 32) {
          return respond(503, { error: "service_unavailable" });
        }
        const stub = env.CLOUD_TENANTS.get(
          env.CLOUD_TENANTS.idFromName(`mote-cloud-account:${allowed.tenantAccountId}`),
        );
        return stub.fetch(new Request("https://mote-cloud.internal/internal/command", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Mote-Cloud-Internal": env.MOTE_CLOUD_INTERNAL_SECRET,
            "X-Mote-Cloud-Owner": allowed.tenantAccountId,
          },
          body: JSON.stringify({ accessToken, deviceId: allowed.deviceId, action: "lock" }),
        }));
      }

      // Account deletion and public enrollment remain unimplemented.
      // Never delegate Cloud routes to the personal Relay singleton.
      return respond(404, { error: "not_found" });
    } catch (error) {
      if (error instanceof RequestBoundaryError) {
        return respond(error.status, { error: error.message });
      }
      if (error instanceof AppleIdentityError) {
        return respond(401, { error: "authentication_failed" });
      }
      if (error instanceof LegacySchemaError) {
        return respond(503, { error: "service_unavailable" });
      }
      console.error("mote cloud staging request failed", {
        path: url.pathname, errorName: error instanceof Error ? error.name : "unknown",
      });
      return respond(503, { error: "service_unavailable" });
    }
  };
}

const handler = createCloudStagingHandler();
export default { fetch: handler };
