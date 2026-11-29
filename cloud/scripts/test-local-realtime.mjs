#!/usr/bin/env node
/**
 * LOCAL workerd + D1 + Durable Object + Protocol v1 integration test.
 * No remote Cloudflare API calls, Apple login or physical OS locking.
 * A private temporary database and two synthetic account sessions are used.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID, generateKeyPairSync, sign } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, unlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import https from "node:https";
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { once } from "node:events";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const config = "cloud/wrangler.integration.ci.jsonc";
const wrangler = join(root, "node_modules/wrangler/bin/wrangler.js");
const devVars = join(root, "cloud/.dev.vars");
const state = mkdtempSync(join(tmpdir(), "mote-cloud-ci-"));
const gatewayMode = process.argv.includes("--gateway");
const port = gatewayMode ? 8799 : 8798;
const base = `http://127.0.0.1:${port}`;
const gate = randomBytes(32).toString("base64url");
const internal = randomBytes(32).toString("base64url");
const tokenA = randomBytes(32).toString("base64url");
const tokenB = randomBytes(32).toString("base64url");
const credentialA = randomBytes(32).toString("base64url");
const credentialB = randomBytes(32).toString("base64url");
const A = randomUUID(), B = randomUUID(), DA = randomUUID(), DB = randomUUID();
const now = Date.now();
const hash = value => createHash("sha256").update(value).digest("hex");
let worker;
let proxy;
const proxySockets = new Set();
const windowsClient = process.argv.includes('--windows-client');
if (gatewayMode && (windowsClient || process.env.CI !== 'true')) throw new Error('Gateway test is restricted to isolated CI');
if (windowsClient && (process.platform !== 'win32' || process.env.CI !== 'true')) throw new Error('Windows client integration is restricted to a disposable Windows CI runner');
let createdVars = false;
let workerOutput = "";
const gatewayIssuer = "https://mote-local-ci.cloudflareaccess.com";
const gatewayAud = "a".repeat(64);
const keyPair = gatewayMode ? generateKeyPairSync("rsa", { modulusLength: 2048 }) : null;
const gatewayKeys = keyPair ? Buffer.from(JSON.stringify({keys: [{
  ...keyPair.publicKey.export({format:"jwk"}), kid:"local-ci", alg:"RS256", use:"sig",
}]})).toString("base64url") : "";
function accessJwt(changes = {}) {
  const time = Math.floor(Date.now()/1000);
  const head = Buffer.from(JSON.stringify({alg:"RS256",typ:"JWT",kid:"local-ci"})).toString("base64url");
  const body = Buffer.from(JSON.stringify({iss:gatewayIssuer,aud:[gatewayAud],type:"app",
    sub:"local-ci-tester",iat:time-1,exp:time+600,...changes})).toString("base64url");
  return head+"."+body+"."+sign("RSA-SHA256",Buffer.from(head+"."+body),keyPair.privateKey).toString("base64url");
}
const env = {
  ...process.env,
  CLOUDFLARE_API_TOKEN: "",
  CLOUDFLARE_ACCOUNT_ID: "",
  WRANGLER_SEND_METRICS: "false",
  CI: "true",
};
function cli(args) {
  const result = spawnSync(process.execPath, [wrangler, ...args], {
    cwd: root, env, encoding: "utf8", maxBuffer: 8_000_000, timeout: 60_000,
  });
  if (result.status !== 0) {
    // Never print generated credentials or fixture SQL.
    throw new Error(`Local Wrangler command failed: ${args.slice(0, 3).join(" ")}: ${(result.stderr ?? "").slice(-1300)}`);
  }
}
function wsFrame(value, opcode = 1) {
  const payload = Buffer.from(opcode === 1 ? JSON.stringify(value) : "");
  assert.ok(payload.length < 65536);
  const size = payload.length < 126 ? 2 : 4;
  const header = Buffer.alloc(size);
  header[0] = 0x80 | opcode;
  header[1] = 0x80 | (size === 2 ? payload.length : 126);
  if (size === 4) header.writeUInt16BE(payload.length, 2);
  const mask = randomBytes(4);
  const masked = Buffer.from(payload);
  for (let i = 0; i < payload.length; i++) masked[i] ^= mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}
class NativeWs {
  constructor(socket, head) {
    this.socket = socket;
    this.pending = [];
    this.waiters = [];
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    socket.on("data", data => this.receive(data));
    socket.on("close", () => {
      this.closed = true;
      for (const waiter of this.waiters) {clearTimeout(waiter.timeout); waiter.reject(new Error("WS closed")); }
      this.waiters = [];
    });
    socket.on("error", () => { this.closed = true; });
    if (head?.length) this.receive(head);
  }
  receive(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const opcode = this.buffer[0] & 0x0f;
      const hasMask = (this.buffer[1] & 0x80) !== 0;
      let length = this.buffer[1] & 0x7f;
      let pos = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2); pos = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        assert.ok(big < 1_000_000n);
        length = Number(big); pos = 10;
      }
      if (hasMask) pos += 4;
      if (this.buffer.length < pos + length) return;
      let payload = this.buffer.subarray(pos, pos + length);
      if (hasMask) {
        const key = this.buffer.subarray(pos - 4, pos);
        payload = Buffer.from(payload);
        for (let i = 0; i < length; i++) payload[i] ^= key[i % 4];
      }
      this.buffer = this.buffer.subarray(pos + length);
      if (opcode === 8) { this.closed = true; this.socket.destroy(); return; }
      if (opcode === 9) { this.socket.write(wsFrame({}, 10)); continue; }
      if (opcode !== 1) continue;
      let msg;
      try { msg = JSON.parse(payload.toString("utf8")); }
      catch { continue; }
      const idx = this.waiters.findIndex(w => w.predicate(msg));
      if (idx >= 0) {
        const [w] = this.waiters.splice(idx, 1);
        clearTimeout(w.timeout); w.resolve(msg);
      } else this.pending.push(msg);
    }
  }
  send(msg) { this.socket.write(wsFrame(msg)); }
  waitFor(predicate, timeoutMs = 8_000) {
    const found = this.pending.findIndex(predicate);
    if (found >= 0) return Promise.resolve(this.pending.splice(found, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timeout: undefined };
      waiter.timeout = setTimeout(() => {
        this.waiters = this.waiters.filter(w => w !== waiter);
        reject(new Error("Expected WebSocket frame missing"));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }
  close() { if (!this.closed) {this.socket.write(wsFrame({}, 8)); this.socket.end();} }
}
function connect(deviceId, credential, forgedHeaders = false, assertion = gatewayMode ? accessJwt() : null) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port,
      path: `/cloud/v1/ws/device/${deviceId}`,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        "X-Mote-Staging-Gate": gatewayMode ? "caller-spoof" : gate,
        ...(assertion ? { "Cf-Access-Jwt-Assertion": assertion } : {}),
        ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
        ...(forgedHeaders ? { "X-Mote-Cloud-Owner": B,
          "X-Mote-Cloud-Internal": "forged-by-desktop" } : {}),
      },
    });
    req.once("upgrade", (response, socket, head) => {
      if (response.statusCode !== 101) {socket.destroy();reject(new Error("Not upgraded"));return;}
      resolve(new NativeWs(socket, head));
    });
    req.once("response", res => {res.resume();reject(new Error(`WebSocket HTTP ${res.statusCode}`));});
    req.once("error", reject);
    req.end();
  });
}
async function call(path, { method = "GET", token, body, withGate = true, assertion = gatewayMode ? accessJwt() : null } = {}) {
  const resp = await fetch(base + path, {
    method,
    headers: {
      ...(withGate ? { "X-Mote-Staging-Gate": gatewayMode ? "caller-spoof" : gate } : {}),
      ...(assertion ? { "Cf-Access-Jwt-Assertion": assertion } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(12_000),
  });
  const payload = await resp.text();
  return { status: resp.status, body: payload ? JSON.parse(payload) : null };
}
async function awaitServer() {
  for (let i = 0; i < 75; i++) {
    if (worker.exitCode !== null) throw new Error("Local workerd exited early");
    try {
      const response = await call("/cloud/v1/health");
      if (response.status === 200) return;
    } catch {/* starting */}
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  throw new Error(gatewayMode ? "Local gateway/workerd failed to become ready" : "Local workerd failed to become ready: " + workerOutput.slice(-2000));
}
// Test-only TLS ingress. The synthetic gate stays in this process. No system
// trust-store changes, live Cloudflare calls or shared production credentials.
async function runWindowsClient() {
  const keyPath = join(state, "loopback-key.pem");
  const certPath = join(state, "loopback-cert.pem");
  const gitOpenSsl = "C:\\Program Files\\Git\\usr\\bin\\openssl.exe";
  const gen = spawnSync(existsSync(gitOpenSsl) ? gitOpenSsl : "openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath,
    "-out", certPath, "-days", "1", "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1",
  ], { stdio: "ignore", timeout: 30_000 });
  if (gen.status !== 0) throw new Error("Loopback certificate generation failed");
  const cert = readFileSync(certPath);
  const pin = new X509Certificate(cert).fingerprint256.replaceAll(":", "");
  function forwardHeaders(req) {
    const headers = { ...req.headers, host: "127.0.0.1:" + port };
    delete headers["x-mote-cloud-internal"];
    delete headers["x-mote-cloud-owner"];
    headers["x-mote-staging-gate"] = gate;
    return headers;
  }
  function allowed(req) {
    return typeof req.url === "string" && req.url.startsWith("/cloud/v1/") &&
      !req.url.includes("?") && !req.url.includes("#") && !req.url.includes("\\");
  }
  proxy = https.createServer({ key: readFileSync(keyPath), cert }, (req, res) => {
    if (!allowed(req)) { res.writeHead(404).end(); return; }
    const upstream = http.request({ host: "127.0.0.1", port, path: req.url,
      method: req.method, headers: forwardHeaders(req) }, response => {
      res.writeHead(response.statusCode, response.headers); response.pipe(res);
    });
    upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
  proxy.on("connection", socket => {
    proxySockets.add(socket); socket.once("close", () => proxySockets.delete(socket));
  });
  proxy.on("upgrade", (req, socket, head) => {
    if (!allowed(req)) { socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n"); return; }
    const upstream = http.request({ host: "127.0.0.1", port, path: req.url,
      method: req.method, headers: forwardHeaders(req) });
    upstream.once("upgrade", (response, peer, initial) => {
      proxySockets.add(peer); peer.once("close", () => proxySockets.delete(peer));
      let headers = "HTTP/1.1 101 Switching Protocols\r\n";
      for (let i = 0; i < response.rawHeaders.length; i += 2)
        headers += response.rawHeaders[i] + ": " + response.rawHeaders[i + 1] + "\r\n";
      socket.write(headers + "\r\n");
      if (initial.length) socket.write(initial);
      if (head.length) peer.write(head);
      socket.on("error", () => peer.destroy());
      peer.on("error", () => socket.destroy());
      socket.on("close", () => peer.destroy());
      peer.on("close", () => socket.destroy());
      socket.pipe(peer); peer.pipe(socket);
    });
    upstream.once("response", response => {
      response.resume();
      socket.end("HTTP/1.1 " + response.statusCode + " Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    });
    upstream.once("error", () => socket.destroy());
    upstream.end();
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const child = spawn("dotnet", [
    "test", "windows/tests/Mote.Windows.IntegrationTests/Mote.Windows.IntegrationTests.csproj",
    "--configuration", "Release", "--filter", "FullyQualifiedName~CloudWorkerdEndToEndTests", "--verbosity", "normal",
    "--results-directory", state, "--logger", "trx;LogFileName=cloud-windows-e2e.trx",
  ], { cwd: root, env: { ...env, MOTE_CLOUD_E2E_ORIGIN: "https://127.0.0.1:" + proxy.address().port + "/",
    MOTE_CLOUD_E2E_PIN: pin, MOTE_CLOUD_E2E_OWNER_TOKEN: tokenA, MOTE_CLOUD_E2E_OTHER_TOKEN: tokenB },
    stdio: "inherit" });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, "Windows Cloud integration failed");
  // dotnet test can exit zero when a filter matches no tests. Require actual
  // test execution evidence before emitting the success marker.
  const trx = readFileSync(join(state, "cloud-windows-e2e.trx"), "utf8");
  assert.match(trx, /<UnitTestResult\b[^>]*testName="[^"]*CloudWorkerdEndToEndTests\.PairApproveAuthenticateLockDisconnectAndRevoke"[^>]*outcome="Passed"/);

  console.log("CLOUD_WINDOWS_WORKER_TLS_PASS: pairing, approved identity, WSS, lock result, offline, revoke");
}

async function main() {
  if (existsSync(devVars)) {
    throw new Error("Refusing to overwrite any existing .dev.vars");
  }
  writeFileSync(devVars, `MOTE_CLOUD_STAGING_GATE="${gate}"\nMOTE_CLOUD_INTERNAL_SECRET="${internal}"\n` + (gatewayMode ? `MOTE_TEST_JWKS="${gatewayKeys}"\n` : ""),
    { flag: "wx", mode: 0o600 });
  createdVars = true;
  cli(["d1", "migrations", "apply", "CLOUD_DB", "--local", "--config", config, "--persist-to", state]);
  const fixture = join(state, "fixture.sql");
  writeFileSync(fixture, `
    INSERT INTO cloud_accounts (id, apple_subject, status, created_at_ms)
    VALUES ('${A}','local-a','active',${now}),('${B}','local-b','active',${now});
    INSERT INTO cloud_devices (id, owner_account_id, name, platform, credential_hash, status, created_at_ms, updated_at_ms)
    VALUES ('${DA}','${A}','A PC','windows','${hash(credentialA)}','active',${now},${now}),
           ('${DB}','${B}','B PC','macos','${hash(credentialB)}','active',${now},${now});
    INSERT INTO cloud_sessions (id, account_id, refresh_token_hash, access_token_hash, created_at_ms, expires_at_ms, access_expires_at_ms)
    VALUES ('${randomUUID()}','${A}','${hash("refresh-a")}', '${hash(tokenA)}',${now},${now+600000},${now+600000}),
           ('${randomUUID()}','${B}','${hash("refresh-b")}', '${hash(tokenB)}',${now},${now+600000},${now+600000});
  `, { mode: 0o600 });
  cli(["d1", "execute", "CLOUD_DB", "--local", "--config", config, "--persist-to", state, "--file", fixture]);
  const configArgs = gatewayMode ? ["--config", "cloud/wrangler.gateway.integration.ci.jsonc", "--config", config] : ["--config", config];
  worker = spawn(process.execPath, [wrangler, "dev", ...configArgs, "--local",
    "--ip", "127.0.0.1", "--port", String(port), "--persist-to", state], {
    cwd: root, env, stdio: ["ignore","pipe","pipe"],
  });
  for (const stream of [worker.stdout, worker.stderr]) {
    stream.on("data", chunk => {workerOutput = (workerOutput + chunk.toString("utf8")).slice(-8000);});
  }
  await awaitServer();
  if (gatewayMode) {
    assert.equal((await call("/cloud/v1/health", { assertion:null })).status, 403);
    assert.equal((await call("/cloud/v1/health", { assertion:accessJwt({aud:["b".repeat(64)]}) })).status, 403);
    assert.equal((await call("/cloud/v1/health", { assertion:accessJwt({exp:Math.floor(Date.now()/1000)-1}) })).status, 403);
    assert.equal((await call("/cloud/v1/health?proof=ignored")).status, 404);
    assert.equal((await call("/internal/ws/forbidden")).status, 404);
    assert.equal((await call("/cloud/v1/health", { withGate:false })).status, 200);
    await assert.rejects(connect(DA, credentialA, false, null), /WebSocket HTTP 403/);
    await assert.rejects(connect(DA, credentialA, false, accessJwt({aud:["b".repeat(64)]})), /WebSocket HTTP 403/);
  } else {
    assert.equal((await call("/cloud/v1/health", { withGate:false })).status, 503);
  }
  assert.equal((await call("/cloud/v1/health")).status, 200);
  const listA = await call("/cloud/v1/devices", { token: tokenA });
  const listB = await call("/cloud/v1/devices", { token: tokenB });
  assert.equal(listA.status, 200); assert.equal(listB.status, 200);
  assert.deepEqual(listA.body.devices.map(d => d.id), [DA]);
  assert.deepEqual(listB.body.devices.map(d => d.id), [DB]);
  const command = (token,deviceId) => call(`/cloud/v1/devices/${deviceId}/commands`, {
    method:"POST", token, body:{ action:"lock" },
  });
  assert.equal((await command(tokenA, DA)).status, 409, "Offline must not enqueue");
  assert.equal((await command(tokenB, DA)).status, 404, "Other tenant must be denied");
  await assert.rejects(connect(DA), /WebSocket HTTP 401/);
  await assert.rejects(connect(DA, credentialB), /WebSocket HTTP 404/);
  const wrong = await connect(DA, credentialA);
  wrong.send({type:"auth",version:1,device_id:DA,credential:credentialB,platform:"windows",actions:["lock"]});
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.ok(wrong.closed, "Incorrect device proof must disconnect");
  // Verify caller-controlled internal headers cannot redirect the tenant.
  const device = await connect(DA, credentialA, true);
  try {
    device.send({type:"auth",version:1,device_id:DA,credential:credentialA,platform:"windows",actions:["lock"]});
    const auth = await device.waitFor(x => x.type === "auth_result");
    assert.equal(auth.status,"ok");
    device.send({type:"heartbeat",version:1,device_id:DA,sent_at:Date.now()});
    assert.equal((await device.waitFor(x=>x.type==="heartbeat_ack")).type,"heartbeat_ack");
    const pending = command(tokenA, DA);
    const frame = await device.waitFor(x=>x.type==="command",8_000);
    assert.equal(frame.action,"lock");assert.equal(frame.device_id,DA);
    assert.equal(frame.expires_at-frame.created_at,10_000);
    device.send({type:"command_result",version:1,command_id:frame.id,status:"completed",completed_at:Date.now()});
    const response = await pending;
    assert.equal(response.status,200);assert.equal(response.body.status,"completed");
    assert.equal((await command(tokenB, DA)).status,404);
    // Both tenants are simultaneously connected: B cannot receive A's
    // command and an independent B command cannot reach A's socket.
    const deviceB = await connect(DB, credentialB);
    try {
      deviceB.send({type:"auth",version:1,device_id:DB,
        credential:credentialB,platform:"macos",actions:["lock"]});
      assert.equal((await deviceB.waitFor(x=>x.type==="auth_result")).status,"ok");
      const pendingB = command(tokenB, DB);
      const frameB = await deviceB.waitFor(x=>x.type==="command");
      assert.equal(frameB.device_id,DB);
      assert.equal(device.pending.filter(x=>x.type==="command").length,0);
      deviceB.send({type:"command_result",version:1,command_id:frameB.id,
        status:"completed",completed_at:Date.now()});
      assert.equal((await pendingB).status,200);
      assert.equal((await command(tokenA, DB)).status,404);
    } finally { deviceB.close(); }
  } finally {
    device.close();
  }
  await new Promise(resolve=>setTimeout(resolve,350));
  assert.equal((await command(tokenA,DA)).status,409,"Disconnected commands must not queue");
  if (windowsClient) await runWindowsClient();
  console.log(gatewayMode ? "CLOUD_GATEWAY_SERVICE_BINDING_PASS: signed JWT/denials/real 101/D1+DO/auth/lock/owner/offline" : "CLOUD_WORKER_LOCAL_REALTIME_PASS: D1+DO+WebSocket auth/lock/owner/offline");
}
try {await main();}
catch(error){ console.error("CLOUD_WORKER_LOCAL_REALTIME_FAIL: "+String(error?.message??error));process.exitCode=1; }
finally{
  for (const socket of proxySockets) socket.destroy();
  if(proxy) proxy.close();
  if(worker){
    if (process.platform === "win32" && worker.pid)
      spawnSync("taskkill", ["/PID", String(worker.pid), "/T", "/F"], { stdio: "ignore", timeout: 15_000 });
    else worker.kill("SIGTERM");
  }
  if(createdVars){try{unlinkSync(devVars);}catch{}}
  rmSync(state,{recursive:true,force:true});
}
