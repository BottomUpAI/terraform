// Review round 1 (security): gate findings 1, 3, 8, 9, 11, and the config flag of 2.
import { test } from "node:test";
import assert from "node:assert/strict";
import { APP, ENV, bodyOf, req, world } from "./c-helpers.mjs";
import { lockPk, rowPk, rowSk } from "../src/cachedb.mjs";

const QUAKES = "min=2.5&window=day";
const GATE_LOCK = `gate#quakes#${QUAKES}`;
const refused = async () => ({ ok: false, reason: "no_budget" });
const countGets = (w) => {
  const o = { n: 0, rows: 0, locks: 0 };
  const get = w.db.get;
  w.db.get = (pk, sk) => (o.n++, pk === lockPk ? o.locks++ : o.rows++, get(pk, sk));
  return o;
};

test("1: losers do not poll to the deadline once the winner's fetch was refused (virtual time and reads)", async () => {
  const w = world({ lambda: refused });
  const gets = countGets(w);
  // The winner and 9 more at once (each its own edge key for the same row would look the same here).
  const rs = await Promise.all(Array.from({ length: 10 }, () => w.gate.handle(req())));
  for (const r of rs) assert.equal(bodyOf(r).ok, false);
  assert.equal(w.invokes.length, 1);
  // Old behaviour: every loser slept 4 s in 250 ms steps, each holding a gate slot: 9 x 4000 ms.
  assert.ok(w.sleeps.poll <= 500, `requests polled ${w.sleeps.poll} ms in total`);
  assert.ok(gets.n <= 30, `${gets.n} reads`);
});

test("1: with a winner that never returns, at most one poller per row per container; the rest answer at once", async () => {
  const w = world({ lambda: () => new Promise(() => {}) });
  const gets = countGets(w);
  const rs = await Promise.all(Array.from({ length: 10 }, () => w.gate.handle(req())));
  for (const r of rs) assert.equal(bodyOf(r).ok, false);
  // The winner waits 4 s, one poller polls 4 s, eight answer at once: 8 s of slot time in all, not 40.
  assert.ok(w.sleeps.poll <= 4100, `requests polled ${w.sleeps.poll} ms in total (one poller, not nine)`);
  assert.ok(gets.rows <= 20, `${gets.rows} row reads`);
});

test("1: a loser still waits and answers when the winner's fetch lands (an in-flight lock)", async () => {
  const w = world();
  await w.db.put({ pk: lockPk, sk: GATE_LOCK, expires_at: w.clock.now() + 10 });
  const t0 = w.vt.ms;
  const landed = (async () => {
    while (w.vt.ms - t0 < 1000) await new Promise((r) => setImmediate(r));
    await w.setRow({ age: 0 });
  })();
  assert.equal(bodyOf(await w.gate.handle(req())).ok, true);
  await landed;
});

test("1: a loser also waits while the fetcher's own lock is held", async () => {
  const w = world();
  await w.db.put({ pk: lockPk, sk: GATE_LOCK, expires_at: w.clock.now() + 10, done: true });
  await w.db.put({ pk: lockPk, sk: `quakes#${QUAKES}`, expires_at: w.clock.now() + 10 });
  const t0 = w.vt.ms;
  const landed = (async () => {
    while (w.vt.ms - t0 < 500) await new Promise((r) => setImmediate(r));
    await w.setRow({ age: 0 });
  })();
  assert.equal(bodyOf(await w.gate.handle(req())).ok, true);
  await landed;
});

test("1: next_try_at in the future answers ok:false at once: no lock, no invoke, no sleeping", async () => {
  const w = world({ lambda: refused });
  await w.db.put({ pk: rowPk("quakes"), sk: rowSk(QUAKES), fails: 1, next_try_at: w.clock.now() + 100, expires_at: w.clock.now() + 4000 });
  w.writes.length = 0;
  const t0 = w.vt.ms;
  const r = await w.gate.handle(req());
  assert.equal(bodyOf(r).ok, false);
  assert.equal(r.headers["cache-control"], "public, max-age=15, stale-if-error=0");
  assert.equal(w.vt.ms, t0);
  assert.equal(w.invokes.length, 0);
  assert.deepEqual(w.writes, []);
  // The same for a row past max_stale that has a back-off.
  const w2 = world({ lambda: refused });
  await w2.setRow({ age: 4000 });
  const row = await w2.db.get(rowPk("quakes"), rowSk(QUAKES));
  await w2.db.put({ ...row, fails: 2, next_try_at: w2.clock.now() + 50 });
  const b = bodyOf(await w2.gate.handle(req()));
  assert.equal(b.ok, false);
  assert.equal(b.age_s, 4000);
  assert.equal(w2.invokes.length, 0);
});

test("1: a stale row in back-off is served and no refresh is asked for", async () => {
  const w = world();
  await w.setRow({ age: 500 });
  const row = await w.db.get(rowPk("quakes"), rowSk(QUAKES));
  await w.db.put({ ...row, fails: 1, next_try_at: w.clock.now() + 100 });
  const b = bodyOf(await w.gate.handle(req()));
  assert.equal(b.ok, true);
  assert.equal(b.stale, true);
  assert.equal(w.invokes.length, 0);
});

test("1: the winner shortens its lock when its own fetch returned; a refused fetch is not re-invoked at once", async () => {
  const w = world({ lambda: refused });
  await w.gate.handle(req());
  const lock = await w.db.get(lockPk, GATE_LOCK);
  assert.ok(lock && lock.done === true && lock.expires_at - w.clock.now() <= 2, JSON.stringify(lock));
  await w.gate.handle(req());
  assert.equal(w.invokes.length, 1, "inside the short lock nothing is invoked again");
  w.vt.ms += 3000;
  await w.gate.handle(req());
  assert.equal(w.invokes.length, 2, "after it the next caller may ask again");
});

test("1: after a fetch that landed the lock is gone", async () => {
  let w;
  w = world({ lambda: async (ev) => (await w.setRow({ source: ev.source, canonical: ev.params, age: 0 }), { ok: true }) });
  assert.equal(bodyOf(await w.gate.handle(req())).ok, true);
  assert.equal(await w.db.get(lockPk, GATE_LOCK), null);
});

test("1: a timed-out fetch (no result) keeps the full lock", async () => {
  const w = world({ lambda: () => new Promise(() => {}) });
  await w.gate.handle(req());
  const lock = await w.db.get(lockPk, GATE_LOCK);
  assert.ok(lock && lock.done !== true && lock.expires_at - w.clock.now() >= 5);
});

test("3: the gate awaits the Event invoke before it returns (a frozen Lambda would never send it)", async () => {
  let sent = false;
  const w = world({ lambda: () => new Promise((res) => setImmediate(() => { sent = true; res(); })) });
  await w.setRow({ age: 500 });
  const r = await w.gate.handle(req());
  assert.equal(bodyOf(r).stale, true);
  assert.equal(sent, true, "the invoke had completed when the answer was returned");
});

test("3: a stale-path invoke that hangs ends at the deadline and the answer is still the stale row", async () => {
  const w = world({ lambda: () => new Promise(() => {}) });
  await w.setRow({ age: 500 });
  const t0 = w.vt.ms;
  const r = await w.gate.handle(req());
  assert.equal(bodyOf(r).stale, true);
  assert.ok(w.vt.ms - t0 <= 4500);
});

test("8: a raw query with %, + or non-ASCII is 400 bad params, before any row read", async () => {
  for (const q of ["window=h%6Fur", "window=hour&min=2%2E5", "window=a+b", "window=h\u00f6ur", "x=%00", "window=day&\u2603=1"]) {
    const w = world();
    await w.setRow({ age: 5 });
    const gets = countGets(w);
    const r = await w.gate.handle({ ...req({ query: "window=day" }), rawQuery: q });
    assert.equal(r.status, 400, q);
    assert.deepEqual(bodyOf(r), { error: "bad params" });
    assert.equal(r.headers["cache-control"], "no-store");
    assert.equal(gets.n, 0, `no db read for ${q}`);
    assert.equal(w.invokes.length, 0);
  }
});

test("8: plain raw queries still work (order and spelled-out defaults stay bounded variants)", async () => {
  const w = world();
  await w.setRow({ age: 5 });
  for (const q of ["", "window=day", "min=2.5&window=day", "window=day&min=2.5"]) {
    const r = await w.gate.handle({ ...req({ query: q }), rawQuery: q });
    assert.equal(r.status, 200, q);
  }
});

test("8: lists refuse a % or + query too", async () => {
  const w = world();
  const r = await w.gate.handle({ ...req({ source: "stations" }), rawQuery: "a=%41" });
  assert.equal(r.status, 400);
});

test("9: every 200 and list answer carries stale-if-error=0 (so an origin 5xx is never masked by an expired edge copy); lists are cached 300 s", async () => {
  const w = world();
  await w.setRow({ age: 30 });
  await w.setRow({ source: "space-kp", canonical: "", age: 0 });
  const seen = [];
  seen.push(await w.gate.handle(req()));
  seen.push(await w.gate.handle(req({ source: "space-kp" })));
  await w.setRow({ age: 500 });
  seen.push(await w.gate.handle(req()));
  const list = await w.gate.handle(req({ source: "stations" }));
  seen.push(list);
  for (const r of seen) assert.match(r.headers["cache-control"], /^public, max-age=\d+, stale-if-error=0$/);
  assert.equal(list.headers["cache-control"], "public, max-age=300, stale-if-error=0");
  // the closed answer is a 503 with no-store: nothing for the edge to keep or to mask it with
  w.ssmConfig({ platform_enabled: false, apps: {}, data_apps: [APP] });
  w.vt.ms += 61_000;
  const closed = await w.gate.handle(req());
  assert.equal(closed.status, 503);
  assert.equal(closed.headers["cache-control"], "no-store");
});

test("11: an S3 403 on the registry read is 'not enabled' (403), cached 60 s, logged at most once a minute", async () => {
  const w = world({ manifests: {} });
  const denied = Object.assign(new Error("denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
  w.s3.objects[`${ENV.BUCKET}/registry/${APP}.json`] = denied;
  const lines = [];
  const orig = console.log;
  console.log = (s) => lines.push(String(s));
  let r1;
  let r2;
  try {
    r1 = await w.gate.handle(req());
    const calls = w.s3.calls;
    r2 = await w.gate.handle(req());
    assert.equal(w.s3.calls, calls, "the negative answer is cached");
    w.vt.ms += 61_000;
    await w.gate.handle(req());
    assert.equal(w.s3.calls, calls + 1, "and expires after 60 s");
  } finally {
    console.log = orig;
  }
  for (const r of [r1, r2]) {
    assert.equal(r.status, 403);
    assert.deepEqual(bodyOf(r), { error: "data not enabled" });
  }
  assert.equal(lines.filter((l) => l.includes("registry_missing")).length, 2, "one line per minute, not per request");
});

test("11: another S3 failure is still 503 and not cached", async () => {
  const w = world({ manifests: {} });
  w.s3.objects[`${ENV.BUCKET}/registry/${APP}.json`] = Object.assign(new Error("boom"), { name: "InternalError", $metadata: { httpStatusCode: 500 } });
  const r = await w.gate.handle(req());
  assert.equal(r.status, 503);
  const calls = w.s3.calls;
  await w.gate.handle(req());
  assert.equal(w.s3.calls, calls + 1);
});

test("11: a missing registry entry (NoSuchKey) is cached 60 s too", async () => {
  const w = world({ manifests: {} });
  assert.equal((await w.gate.handle(req())).status, 403);
  const calls = w.s3.calls;
  assert.equal((await w.gate.handle(req())).status, 403);
  assert.equal(w.s3.calls, calls);
});

test("2: a config whose data_apps is malformed answers the data gate 503 platform unavailable (fail closed)", async () => {
  for (const bad of [[12], [true], "x", [APP, APP], null]) {
    const w = world({ config: { platform_enabled: true, apps: {}, data_apps: bad } });
    const r = await w.gate.handle(req());
    assert.equal(r.status, 503, JSON.stringify(bad));
    assert.deepEqual(bodyOf(r), { error: "platform unavailable" });
    assert.equal(r.headers["cache-control"], "no-store");
  }
});

test("r3-1: a fetcher lock older than 4 s does not count as a fetch in flight (a loser stops polling)", async () => {
  const w = world();
  await w.db.put({ pk: lockPk, sk: GATE_LOCK, expires_at: w.clock.now() + 10, done: true });
  // taken 5 s ago: expires_at = take time + 10
  await w.db.put({ pk: lockPk, sk: `quakes#${QUAKES}`, expires_at: w.clock.now() + 5 });
  const t0 = w.vt.ms;
  const r = await w.gate.handle(req());
  assert.equal(bodyOf(r).ok, false);
  assert.ok(w.vt.ms - t0 <= 500, `waited ${w.vt.ms - t0} ms for a stale lock`);
});

test("r3-2: a raw query with an empty segment or a segment that is not name=value is 400 bad params, before any db read", async () => {
  for (const q of ["&", "&&", "window=day&&min=2.5", "&window=day", "window=day&", "x", "=v", "a=", "window=day&x", "window=day&=1", "window=day&min="]) {
    const w = world();
    await w.setRow({ age: 5 });
    const gets = countGets(w);
    const r = await w.gate.handle({ ...req({ query: "window=day" }), rawQuery: q });
    assert.equal(r.status, 400, q);
    assert.deepEqual(bodyOf(r), { error: "bad params" });
    assert.equal(r.headers["cache-control"], "no-store");
    assert.equal(gets.n, 0, `no db read for ${q}`);
    assert.equal(w.invokes.length, 0);
  }
});
