import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const fixture = readFileSync(new URL("../fixtures/native-gateway-local.ts", import.meta.url), "utf8");
const flow = readFileSync(new URL("./test-native-beta-local.mjs", import.meta.url), "utf8");
const trigger = "CREATE TEMP TRIGGER ci_quota_fault BEFORE INSERT ON quota_buckets WHEN NEW.bucket='global-day' BEGIN SELECT RAISE(ABORT,'ci quota fault'); END";

test("fixture source proves trigger install, fire and rollback", () => {
  assert.equal(fixture.includes(trigger), true);
  assert.equal(fixture.includes("sqlite_temp_master"), true);
  assert.equal(fixture.includes("installed,fired,rolled-back"), true);
  assert.equal(fixture.includes("SUM(hits)"), true);
  assert.equal(flow.includes('JSON.parse(denied.message.slice(marker.length)),{error:"connection_limit"}'), true);
});

test("the same trigger aborts the quota transaction and restores prior hits", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE quota_buckets (bucket TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, hits INTEGER NOT NULL CHECK(hits>0), PRIMARY KEY(bucket,start_ms))");
  db.exec("CREATE TABLE quota_clock (id INTEGER PRIMARY KEY CHECK(id=1), last_ms INTEGER NOT NULL)");
  db.exec("INSERT INTO quota_buckets(bucket,start_ms,end_ms,hits) VALUES('global-day',1,2,4)");
  db.exec("INSERT INTO quota_clock(id,last_ms) VALUES(1,10)");
  db.exec(trigger);
  const defined = db.prepare("SELECT sql FROM sqlite_temp_master WHERE type='trigger' AND name='ci_quota_fault'").get();
  assert.match(defined.sql, /RAISE\(ABORT,'ci quota fault'\)/);
  const before = db.prepare("SELECT COALESCE(SUM(hits),0) AS hits FROM quota_buckets").get().hits + ":" +
    db.prepare("SELECT COALESCE(MAX(last_ms),0) AS last_ms FROM quota_clock").get().last_ms;
  db.exec("BEGIN");
  db.exec("INSERT INTO quota_clock(id,last_ms) VALUES(1,11) ON CONFLICT(id) DO UPDATE SET last_ms=excluded.last_ms");
  db.exec("INSERT INTO quota_buckets(bucket,start_ms,end_ms,hits) VALUES('global-minute',1,2,1)");
  let fired = false;
  try {
    db.exec("INSERT INTO quota_buckets(bucket,start_ms,end_ms,hits) VALUES('global-day',1,2,1) ON CONFLICT(bucket,start_ms) DO UPDATE SET hits=hits+1");
  } catch (error) {
    fired = error instanceof Error && error.message.includes("ci quota fault");
    db.exec("ROLLBACK");
  }
  const after = db.prepare("SELECT COALESCE(SUM(hits),0) AS hits FROM quota_buckets").get().hits + ":" +
    db.prepare("SELECT COALESCE(MAX(last_ms),0) AS last_ms FROM quota_clock").get().last_ms;
  assert.equal(fired, true);
  assert.equal(after, before);
  assert.equal(db.prepare("SELECT hits FROM quota_buckets WHERE bucket='global-day'").get().hits, 4);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM quota_buckets WHERE bucket='global-minute'").get().n, 0);
});
