import { timingSafeEqual } from "node:crypto";
import { DurableObject } from "cloudflare:workers";

import { isUuid } from "../utils/ids.js";
import type { CloudD1Database } from "./identityRepository.js";
import { authorizeCloudDeviceAdmission, authorizeNativeCloudDeviceAdmission } from "./tenantAdmission.js";
import {
  CloudTenantRealtime,
  type CloudRealtimeSocket,
} from "./realtimeCore.js";

type TenantEnv = {
  CLOUD_DB?: CloudD1Database;
  MOTE_CLOUD_INTERNAL_SECRET?: string;
};

const ALARM_INTERVAL_MS = 15_000;
const NATIVE_MAX_SOCKETS=16;
const NATIVE_MAX_QUEUED_FRAMES=8;
const NATIVE_MAX_FRAME_BYTES=8192;
const OWNER_KEY = "moteCloudTenantOwnerId";

function verifiedInternalRequest(request: Request, secret: string | undefined): boolean {
  const provided = request.headers.get("X-Mote-Cloud-Internal");
  if (!secret || secret.length < 32 || !provided ||
      Buffer.byteLength(provided) !== Buffer.byteLength(secret)) return false;
  return timingSafeEqual(Buffer.from(provided), Buffer.from(secret));
}
function reply(status: number, payload: object): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
function asCloudSocket(socket: WebSocket): CloudRealtimeSocket {
  return socket as unknown as CloudRealtimeSocket;
}

/**
 * One distinct hibernating DO per account. The gateway must derive owner
 * solely from D1, not a user-supplied tenant ID. This DO independently
 * revalidates all device credentials and phone session tokens using D1.
 */
export class MoteCloudTenant extends DurableObject<TenantEnv> {
  #ownerId: string | undefined;
  #realtime: CloudTenantRealtime | undefined;
  #queues = new WeakMap<WebSocket, Promise<void>>();
  #nativeQueued = new WeakMap<WebSocket, number>();
  #nativeRejected = new WeakSet<WebSocket>();

  constructor(ctx: DurableObjectState, env: TenantEnv, private readonly nativeBeta = false) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const ownerId = await ctx.storage.get<string>(OWNER_KEY);
      if (ownerId && isUuid(ownerId) && env.CLOUD_DB) {
        this.#ownerId = ownerId;
        this.#realtime = new CloudTenantRealtime(env.CLOUD_DB, ownerId, Date.now, this.nativeBeta);
        for (const socket of ctx.getWebSockets()) {
          this.#realtime.restore(asCloudSocket(socket));
        }
      } else {
        // Do not accept old sockets when the owner boundary is unknown.
        for (const socket of ctx.getWebSockets()) {
          try { socket.close(4401, "invalid_tenant"); } catch { /* ignore */ }
        }
      }
    });
  }

  private async bindOwner(ownerId: string): Promise<boolean> {
    if (!isUuid(ownerId) || !this.env.CLOUD_DB) return false;
    if (this.#ownerId !== undefined) return this.#ownerId === ownerId;
    // Durable Object storage is the stable tenant boundary across hibernation.
    return this.ctx.blockConcurrencyWhile(async () => {
      // A concurrent first request may already have initialized the live hub
      // while this request waited for the input gate. Never replace it.
      if (this.#ownerId !== undefined) return this.#ownerId === ownerId;
      const stored = await this.ctx.storage.get<string>(OWNER_KEY);
      if (stored !== undefined && stored !== ownerId) return false;
      if (stored === undefined) await this.ctx.storage.put(OWNER_KEY, ownerId);
      this.#ownerId = ownerId;
      this.#realtime = new CloudTenantRealtime(this.env.CLOUD_DB!, ownerId, Date.now, this.nativeBeta);
      return true;
    });
  }

  override async fetch(request: Request): Promise<Response> {
    if (!verifiedInternalRequest(request, this.env.MOTE_CLOUD_INTERNAL_SECRET)) {
      return reply(404, { error: "not_found" });
    }
    const owner = request.headers.get("X-Mote-Cloud-Owner") ?? "";
    if (!isUuid(owner) || !this.env.CLOUD_DB) return reply(404, { error: "not_found" });
    const url = new URL(request.url);

    if (request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const match = /^\/internal\/ws\/([0-9a-f-]{36})$/i.exec(url.pathname);
      if (!match || !match[1] || !isUuid(match[1])) return reply(404, { error: "not_found" });
      const deviceId = match[1];
      const authorization = request.headers.get("Authorization");
      const credential = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
      const admission = this.nativeBeta
        ? await authorizeNativeCloudDeviceAdmission(this.env.CLOUD_DB,deviceId,credential,Date.now())
        : await authorizeCloudDeviceAdmission(this.env.CLOUD_DB,deviceId,credential);
      if (!admission || admission.tenantAccountId !== owner ||
          !(await this.bindOwner(owner)) || !this.#realtime) {
        return reply(404, { error: "not_found" });
      }
      if(this.nativeBeta && this.ctx.getWebSockets().length>=NATIVE_MAX_SOCKETS)return reply(429,{error:"connection_limit"});
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      this.ctx.acceptWebSocket(server);
      this.#realtime.accept(asCloudSocket(server), deviceId, credential);
      const deadline=Date.now()+ALARM_INTERVAL_MS;
      if(!this.nativeBeta)await this.ctx.storage.setAlarm(deadline);
      else {
        const existing=await this.ctx.storage.getAlarm();
        if(existing===null||existing>deadline)await this.ctx.storage.setAlarm(deadline);
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    if (request.method === "POST" && url.pathname === "/internal/command") {
      let body: unknown;
      try {
        const raw = await request.text();
        if (Buffer.byteLength(raw, "utf8") > 4096) return reply(413, { error: "invalid_request" });
        body = JSON.parse(raw);
      } catch {
        return reply(400, { error: "invalid_request" });
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return reply(400, { error: "invalid_request" });
      }
      const record = body as Record<string, unknown>;
      if (typeof record.accessToken !== "string" ||
          typeof record.deviceId !== "string" ||
          record.action !== "lock") {
        return reply(400, { error: "invalid_request" });
      }
      if (!(await this.bindOwner(owner)) || !this.#realtime) {
        return reply(404, { error: "not_found" });
      }
      const outcome = await this.#realtime.command(
        record.accessToken, record.deviceId, record.action,
      );
      return reply(outcome.httpStatus, {
        status: outcome.status,
        ...(outcome.commandId ? { command_id: outcome.commandId } : {}),
      });
    }
    return reply(404, { error: "not_found" });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (!this.#realtime) {
      try { ws.close(4401, "invalid_tenant"); } catch { /* ignore */ }
      return;
    }
    if(this.nativeBeta){
      if(this.#nativeRejected.has(ws))return;
      const queued=this.#nativeQueued.get(ws)??0;
      const bytes=typeof message==="string"?Buffer.byteLength(message,"utf8"):message.byteLength;
      if(queued>=NATIVE_MAX_QUEUED_FRAMES||bytes>NATIVE_MAX_FRAME_BYTES){
        this.#nativeRejected.add(ws);
        this.#realtime.disconnect(asCloudSocket(ws),4408,"frame_backpressure");return;
      }
      this.#nativeQueued.set(ws,queued+1);
    }
    // Serializes frames per device, including the initial asynchronous D1
    // credential check; a heartbeat cannot leap ahead of the auth frame.
    const predecessor = this.#queues.get(ws) ?? Promise.resolve();
    const current = predecessor.then(
      () => this.#realtime!.onMessage(asCloudSocket(ws), message),
    );
    this.#queues.set(ws, current.catch(() => {
      this.#realtime?.disconnect(asCloudSocket(ws), 1011, "validation_failed");
    }));
    try {await current.catch(() => undefined);}
    finally {
      if(this.nativeBeta)this.#nativeQueued.set(ws,Math.max(0,(this.#nativeQueued.get(ws)??1)-1));
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    this.#realtime?.onClose(asCloudSocket(ws));
  }

  override async alarm(): Promise<void> {
    const sockets=this.ctx.getWebSockets().map(asCloudSocket);
    this.#realtime?.sweep(sockets);
    if (this.nativeBeta) await this.#realtime?.sweepNativeAdmission(sockets);
    if (this.ctx.getWebSockets().length > 0) {
      await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
    }
  }
}

/** Candidate only. Not exported by the deployed Cloud Worker entrypoint. */
export class NativeBetaCloudTenant extends MoteCloudTenant {
  constructor(ctx: DurableObjectState, env: TenantEnv) { super(ctx,env,true); }
}
