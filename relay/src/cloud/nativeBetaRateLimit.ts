import { createHmac } from "node:crypto";
import { isIP } from "node:net";

const MINUTE = 60_000;
const DAY = 86_400_000;
export const NATIVE_BETA_QUOTA_OBJECT = "native-beta-quota-v1";
export const NATIVE_BETA_MAX_BODY = 16_384;
export const NATIVE_BETA_LIMITS = { sourceMinute: 60, globalMinute: 120, globalDay: 3000 } as const;
const DIGEST = /^[0-9a-f]{64}$/;

/** Caller must supply platform-derived IP, never X-Forwarded-For or a client ID.
 * IPv6 addresses are grouped by /64; mapped IPv4 is normalized to IPv4.
 * No IP is persisted, and the HMAC key must be stable and server-only.
 */
export function nativeBetaSourceKey(ip: string, secret: string): string {
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(secret) || ip.includes("%")) throw new Error("invalid quota source");
  const family = isIP(ip);
  let source: string;
  if (family === 4) source = "v4:" + ip;
  else if (family === 6) {
    const canonical = new URL("http://[" + ip + "]/").hostname.slice(1,-1);
    const [left = "", right = ""] = canonical.split("::");
    const a = left ? left.split(":") : [];
    const b = right ? right.split(":") : [];
    const parts = canonical.includes("::") ? [...a,...Array<string>(8-a.length-b.length).fill("0"),...b] : a;
    const words = parts.map(x => Number.parseInt(x,16));
    if (words.length !== 8 || words.some(x => !Number.isInteger(x) || x < 0 || x > 65535)) throw new Error("invalid IPv6");
    if (words.slice(0,5).every(x => x===0) && words[5]===65535) {
      const high = words[6]!, low = words[7]!;
      source = "v4:" + [high>>>8,high&255,low>>>8,low&255].join(".");
    } else source = "v6/64:" + words.slice(0,4).map(x=>x.toString(16)).join(":");
  } else throw new Error("invalid quota source");
  return createHmac("sha256",secret).update("mote-native-beta-source-v1\0"+source).digest("hex");
}

type Value = string | number;
export interface NativeBetaQuotaStorage {
  exec(sql: string, ...params: Value[]): Iterable<Record<string, unknown>>;
  transactionSync<T>(fn: () => T): T;
}
type Decision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

/** Single SQLite DO storage; not an in-memory limiter or a per-instance counter.
 * Each admitted attempt charges all three buckets in one synchronous transaction.
 * Denied attempts never allocate source rows. No refund after downstream failure.
 */
export class NativeBetaRateLimiter {
  constructor(private readonly store: NativeBetaQuotaStorage) {
    this.store.exec("CREATE TABLE IF NOT EXISTS quota_buckets (bucket TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, hits INTEGER NOT NULL CHECK(hits>0), PRIMARY KEY(bucket,start_ms))");
    this.store.exec("CREATE INDEX IF NOT EXISTS quota_expiry ON quota_buckets(end_ms)");
    this.store.exec("CREATE TABLE IF NOT EXISTS quota_clock (id INTEGER PRIMARY KEY CHECK(id=1), last_ms INTEGER NOT NULL)");
  }
  consume(source: string, now: number): Decision {
    if (!DIGEST.test(source) || !Number.isSafeInteger(now) || now <= 0 || !Number.isSafeInteger(now+DAY)) throw new Error("invalid quota input");
    const minute = Math.floor(now/MINUTE)*MINUTE, day = Math.floor(now/DAY)*DAY;
    const buckets = [
      { key: "global-minute", start: minute, end: minute+MINUTE, max: NATIVE_BETA_LIMITS.globalMinute },
      { key: "global-day", start: day, end: day+DAY, max: NATIVE_BETA_LIMITS.globalDay },
      { key: "source:"+source, start: minute, end: minute+MINUTE, max: NATIVE_BETA_LIMITS.sourceMinute },
    ];
    return this.store.transactionSync<Decision>(() => {
      const clock = [...this.store.exec("SELECT last_ms FROM quota_clock WHERE id=1")][0];
      if (clock && (typeof clock.last_ms !== "number" || clock.last_ms > now)) throw new Error("quota clock rollback");
      this.store.exec("INSERT INTO quota_clock(id,last_ms) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET last_ms=excluded.last_ms",now);
      // Prune only expired windows; persistent high-water clock prevents rollback reopening a bucket.
      this.store.exec("DELETE FROM quota_buckets WHERE end_ms<=?", now);
      let blockedUntil = 0;
      for (const b of buckets) {
        const row = [...this.store.exec("SELECT hits FROM quota_buckets WHERE bucket=? AND start_ms=?",b.key,b.start)][0];
        if (row) {
          if (typeof row.hits !== "number" || !Number.isSafeInteger(row.hits) || row.hits<=0) throw new Error("quota state corrupt");
          if (row.hits>=b.max) blockedUntil=Math.max(blockedUntil,b.end);
        }
      }
      if (blockedUntil) return { allowed:false,retryAfterSeconds:Math.max(1,Math.ceil((blockedUntil-now)/1000)) };
      for (const b of buckets) {
        this.store.exec("INSERT INTO quota_buckets(bucket,start_ms,end_ms,hits) VALUES(?,?,?,1) ON CONFLICT(bucket,start_ms) DO UPDATE SET hits=hits+1",b.key,b.start,b.end);
      }
      return { allowed:true };
    });
  }
}

export class NativeBetaRequestError extends Error {
  constructor(readonly status: 400 | 408 | 413 | 415) { super("invalid request boundary"); }
}

/** Before forwarding, enforce a real byte cap even when length is absent or
 * false. Returns exact bytes, never a parsed/re-serialized JSON body.
 * Caller charges quota before reading; GET/upgrade must remain bodyless.
 */
export async function boundedNativeBetaBody(request: Request, maxBytes = NATIVE_BETA_MAX_BODY, deadlineMs = 5000): Promise<ArrayBuffer | null> {
  const length = request.headers.get("Content-Length");
  if (length !== null && (!/^\d{1,10}$/.test(length) || !Number.isSafeInteger(Number(length)))) throw new NativeBetaRequestError(400);
  if (length !== null && Number(length)>maxBytes) throw new NativeBetaRequestError(413);
  const encoding = request.headers.get("Content-Encoding");
  if (encoding !== null && encoding.toLowerCase()!=="identity") throw new NativeBetaRequestError(415);
  if (request.method==="GET") {
    if (request.body || (length!==null && Number(length)!==0)) throw new NativeBetaRequestError(400);
    return null;
  }
  if (request.method!=="POST") throw new NativeBetaRequestError(400);
  if (!request.body) {
    if (length!==null && Number(length)!==0) throw new NativeBetaRequestError(400);
    return null;
  }
  const type = request.headers.get("Content-Type")?.toLowerCase();
  const jsonType = type !== undefined && /^application\/json(?:\s*;\s*charset=utf-8)?$/.test(type);
  // workerd may represent a bodyless POST as an empty stream. Never trust
  // Content-Length: 0 alone; establish actual EOF under the same byte/deadline bounds.
  if (!jsonType && length !== null && Number(length)>0) throw new NativeBetaRequestError(415);
  const reader = request.body.getReader();
  const buffer = new Uint8Array(maxBytes);
  let total=0, timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_,reject)=>{ timer=setTimeout(()=>reject(new NativeBetaRequestError(408)),deadlineMs); });
  try {
    for (;;) {
      const {done,value}=await Promise.race([reader.read(),timeout]);
      if (done) break;
      if (value.byteLength>maxBytes-total) throw new NativeBetaRequestError(413);
      if (value.byteLength>0 && !jsonType) throw new NativeBetaRequestError(415);
      buffer.set(value,total); total+=value.byteLength;
    }
    if (length!==null && Number(length)!==total) throw new NativeBetaRequestError(400);
    return total===0 ? null : buffer.buffer.slice(0,total);
  } catch(error) {
    void reader.cancel().catch(()=>{});
    throw error instanceof NativeBetaRequestError ? error : new NativeBetaRequestError(400);
  } finally {
    if (timer!==undefined) clearTimeout(timer);
    reader.releaseLock();
  }
}
