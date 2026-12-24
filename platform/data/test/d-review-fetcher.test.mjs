// Review round 1 (security): fetcher and cache findings 4, 6 (code half), 12a, 12b, 12d.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFetcher } from "../src/fetcher.mjs";
import { createSafeFetch } from "../src/safefetch.mjs";
import { lockPk, lockSk, readRow, rowPk, rowSk } from "../src/cachedb.mjs";
import { clock as mkClock, fakePick, mini, newDb, okJson } from "./b2-util.mjs";

const Q = "min=2.5&window=day";

test("4 (poc-backoff-lost): a failure on a row past expires_at but not yet deleted keeps the back-off", async () => {
  const c = mkClock();
  const { db } = newDb(c);
  let calls = 0;
  const f = createFetcher({ catalog: mini(), db, clock: c, pick: fakePick, log: () => {}, safeFetch: async () => (calls++, { ok: false, reason: "status" }) });
  const fetched_at = c.now() - (10800 + 3600 + 60);
  await db.put({ pk: rowPk("quakes"), sk: rowSk(Q), data: '{"events":[]}', fetched_at, fails: 3, next_try_at: 0, expires_at: fetched_at + 10800 + 3600 });
  assert.equal(await readRow(db, "quakes", Q), null, "hidden");
  await f.refresh({ source: "quakes", params: Q, member: false });
  const row = await readRow(db, "quakes", Q);
  assert.ok(row, "the failure is now a visible row");
  assert.ok(row.next_try_at > c.now());
  assert.ok(row.expires_at >= row.next_try_at + 3600);
  for (let minute = 0; minute < 10; minute++) {
    c.advance(61);
    await f.refresh({ source: "quakes", params: Q, member: false });
  }
  assert.ok(calls <= 4, `${calls} upstream calls in 10 minutes (was 10)`);
});

test("4: a failure on a live row never shortens its expires_at", async () => {
  const c = mkClock();
  const { db } = newDb(c);
  const f = createFetcher({ catalog: mini(), db, clock: c, pick: fakePick, log: () => {}, safeFetch: async () => ({ ok: false, reason: "status" }) });
  const fetched_at = c.now() - 1000;
  const expires_at = fetched_at + 10800 + 3600;
  await db.put({ pk: rowPk("quakes"), sk: rowSk(Q), data: '{"events":[]}', fetched_at, fails: 0, next_try_at: 0, expires_at });
  await f.refresh({ source: "quakes", params: Q, member: false });
  const row = await readRow(db, "quakes", Q);
  assert.equal(row.fails, 1);
  assert.equal(row.expires_at, expires_at);
  assert.equal(row.data, '{"events":[]}');
});

test("6: a lock that cannot be freed is logged once, with a fixed reason, and the result is unchanged", async () => {
  const c = mkClock();
  const { db } = newDb(c);
  const del = db.delete;
  db.delete = async (pk, sk) => {
    if (pk === lockPk) throw new Error("AccessDeniedException: secret table arn");
    return del(pk, sk);
  };
  const logs = [];
  const f = createFetcher({ catalog: mini(), db, clock: c, pick: fakePick, log: (x) => logs.push(x), safeFetch: async () => okJson({ events: [] }) });
  const r = await f.refresh({ source: "quakes", params: Q, member: false });
  assert.equal(r.ok, true);
  const freed = logs.filter((l) => l.outcome === "lock_not_freed");
  assert.equal(freed.length, 1);
  assert.equal(freed[0].reason, "lock_stuck");
  assert.equal(freed[0].source, "quakes");
  assert.ok(!JSON.stringify(logs).includes("AccessDenied"));
});

test("6: the log module lets the lock_not_freed line through intact", async () => {
  const { log } = await import("../../src/log.mjs");
  const out = [];
  const o = console.log;
  console.log = (s) => out.push(JSON.parse(s));
  try {
    log({ call: "data fetch", outcome: "lock_not_freed", reason: "lock_stuck", source: "quakes" });
  } finally {
    console.log = o;
  }
  assert.deepEqual(out[0], { call: "data fetch", outcome: "lock_not_freed", reason: "lock_stuck", source: "quakes" });
});

test("12a: a fetch that finishes after a newer row landed does not overwrite it", async () => {
  const c = mkClock();
  const { db } = newDb(c);
  const logs = [];
  const f = createFetcher({
    catalog: mini(), db, clock: c, pick: fakePick, log: (x) => logs.push(x),
    safeFetch: async () => {
      c.advance(5);
      await db.put({ pk: rowPk("quakes"), sk: rowSk(Q), data: '{"events":["newer"]}', fetched_at: c.now(), fails: 0, next_try_at: 0, expires_at: c.now() + 20000 });
      return okJson({ events: ["older"] });
    },
  });
  const r = await f.refresh({ source: "quakes", params: Q, member: false });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "superseded");
  assert.equal((await readRow(db, "quakes", Q)).data, '{"events":["newer"]}');
  assert.equal(logs[0].reason, "superseded", "a known fixed reason, not 'internal'");
});

test("12d: safeFetch honours a signal: an aborted one never connects, an abort mid-flight destroys the socket", async () => {
  let looked = 0;
  const destroyed = [];
  const request = () => {
    const handlers = {};
    return { on: (e, f) => ((handlers[e] = f), undefined), end() {}, destroy: () => destroyed.push("req") };
  };
  const sf = createSafeFetch({ lookup: async () => (looked++, ["93.184.216.34"]), addressAllowed: () => true, request });
  const mk = (signal) => ({ url: "https://h.example/x", hosts: ["h.example"], accept: ["application/json"], maxBytes: 1000, timeoutMs: 5000, connectMs: 2000, userAgent: "t/1", signal });
  const pre = new AbortController();
  pre.abort();
  assert.equal((await sf(mk(pre.signal))).ok, false);
  assert.equal(looked, 0, "no lookup for an already aborted signal");
  const ac = new AbortController();
  const p = sf(mk(ac.signal));
  await new Promise((r) => setTimeout(r, 20));
  const t = Date.now();
  ac.abort();
  const r = await p;
  assert.equal(r.ok, false);
  assert.ok(Date.now() - t < 500, "settled by the abort, not by the 2 s connect timer");
  assert.ok(destroyed.includes("req"));
});

test("r3-1: the stuck-lock line has its own fixed reason, lock_stuck, which no attempts filter can match", async () => {
  const c = mkClock();
  const { db } = newDb(c);
  const del = db.delete;
  db.delete = async (pk, sk) => {
    if (pk === lockPk) throw new Error("AccessDeniedException");
    return del(pk, sk);
  };
  const logs = [];
  const f = createFetcher({ catalog: mini(), db, clock: c, pick: fakePick, log: (x) => logs.push(x), safeFetch: async () => okJson({ events: [] }) });
  await f.refresh({ source: "quakes", params: Q, member: false });
  const line = logs.find((l) => l.outcome === "lock_not_freed");
  assert.equal(line.reason, "lock_stuck");
  assert.ok(!/fetched|failed/.test(JSON.stringify(line)), "the filter ?\"fetched\" ?\"failed\" cannot match it");
  const { REASONS } = await import("../../src/log.mjs");
  assert.ok(REASONS.has("lock_stuck"));
});
