import { test } from "node:test";
import assert from "node:assert/strict";
import { APP, ENV, ORIGIN_SECRET, bodyOf, req, world } from "./c-helpers.mjs";
import { rowPk, rowSk } from "../src/cachedb.mjs";

const QUAKES = "min=2.5&window=day";
const noStore = (r) => assert.equal(r.headers["cache-control"], "no-store");
const everyResponseOk = (r) => {
  assert.equal(r.headers["x-content-type-options"], "nosniff");
  assert.equal(r.headers["set-cookie"], undefined);
  assert.equal(r.cookies, undefined);
  assert.equal(r.headers.server, undefined);
};
// A lambda fake that "fetches": writes a fresh row.
const writes = (w, data = { events: [{ id: "a" }] }) => async (ev) => {
  await w.setRow({ source: ev.source, canonical: ev.params, age: 0, data });
  return { ok: true };
};
const lateWorld = (opts = {}) => {
  let w;
  const holder = { lambda: (ev, o) => w.lambdaImpl(ev, o) };
  w = world({ ...opts, lambda: holder.lambda });
  w.lambdaImpl = writes(w);
  return w;
};

test("fresh row: the full answer and cache headers", async () => {
  const w = world();
  await w.setRow({ age: 30, data: { events: [{ id: "q1" }] } });
  w.writes.length = 0;
  const r = await w.gate.handle(req());
  everyResponseOk(r);
  assert.equal(r.status, 200);
  assert.equal(r.headers["content-type"], "application/json");
  assert.equal(r.headers["cache-control"], "public, max-age=90, stale-if-error=0");
  const b = bodyOf(r);
  assert.equal(b.source, "quakes");
  assert.equal(b.ok, true);
  assert.equal(b.stale, false);
  assert.equal(b.age_s, 30);
  assert.equal(b.next_check_s, 90);
  assert.equal(b.fetched_at, new Date((w.clock.now() - 30) * 1000).toISOString().replace(".000Z", "Z"));
  assert.equal(b.credit, "Credit for quakes");
  assert.equal(b.notice, "Automatic locations can change.");
  assert.deepEqual(b.licence, { name: "Licence quakes", url: "https://example.gov/quakes" });
  assert.deepEqual(b.data, { events: [{ id: "q1" }] });
  assert.equal(w.invokes.length, 0);
  assert.deepEqual(w.writes, []);
});

test("explicit params give the same row as defaults; no notice key when the source has none", async () => {
  const w = world();
  await w.setRow({ age: 5 });
  assert.equal(bodyOf(await w.gate.handle(req({ query: "window=day&min=2.5" }))).ok, true);
  assert.equal(bodyOf(await w.gate.handle(req({ query: "min=2.5" }))).ok, true);
  await w.setRow({ source: "space-kp", canonical: "", age: 5 });
  const b = bodyOf(await w.gate.handle(req({ source: "space-kp" })));
  assert.equal(b.ok, true);
  assert.equal("notice" in b, false);
});

test("cache-control never exceeds 300 s and next_check_s is at least 1", async () => {
  const w = world();
  await w.setRow({ source: "space-kp", canonical: "", age: 0 }); // ttl 900
  let r = await w.gate.handle(req({ source: "space-kp" }));
  assert.equal(r.headers["cache-control"], "public, max-age=300, stale-if-error=0");
  assert.equal(bodyOf(r).next_check_s, 300);
  await w.setRow({ source: "space-kp", canonical: "", age: 900 }); // exactly ttl: still fresh, due now
  r = await w.gate.handle(req({ source: "space-kp" }));
  assert.equal(bodyOf(r).stale, false);
  assert.equal(bodyOf(r).next_check_s, 1);
  assert.equal(r.headers["cache-control"], "public, max-age=1, stale-if-error=0");
});

test("stale row: served at once with stale:true, one background refresh (wait:false) wins the lock", async () => {
  const w = world();
  await w.setRow({ age: 500 });
  const r = await w.gate.handle(req());
  const b = bodyOf(r);
  assert.equal(r.status, 200);
  assert.equal(b.ok, true);
  assert.equal(b.stale, true);
  assert.equal(b.age_s, 500);
  assert.equal(r.headers["cache-control"], "public, max-age=15, stale-if-error=0");
  assert.deepEqual(w.invokes, [{ source: "quakes", params: QUAKES, member: false, wait: false }]);
  await w.gate.handle(req());
  await w.gate.handle(req());
  assert.equal(w.invokes.length, 1, "the lock holds for 10 s");
  w.vt.ms += 11_000;
  await w.gate.handle(req());
  assert.equal(w.invokes.length, 2, "and then lets the next caller refresh");
});

test("stale refresh: a throwing or rejecting lambda is ignored, the answer is unchanged", async () => {
  for (const f of [() => { throw new Error("boom"); }, () => Promise.reject(new Error("boom")), () => new Promise(() => {})]) {
    const w = world({ lambda: f });
    await w.setRow({ age: 500 });
    const r = await w.gate.handle(req());
    assert.equal(r.status, 200);
    assert.equal(bodyOf(r).stale, true);
    assert.equal(w.invokes.length, 1);
  }
});

test("no row: the winner invokes with wait:true, re-reads and answers fresh", async () => {
  const w = lateWorld();
  const r = await w.gate.handle(req());
  const b = bodyOf(r);
  assert.equal(b.ok, true);
  assert.equal(b.stale, false);
  assert.equal(b.age_s, 0);
  assert.deepEqual(w.invokes, [{ source: "quakes", params: QUAKES, member: false, wait: true }]);
});

test("no row and a failing fetcher: ok:false with age_s null, status 200, max-age 15", async () => {
  for (const f of [async () => ({ ok: false, reason: "timeout" }), async () => { throw new Error("x"); }, () => { throw new Error("sync"); }]) {
    const w = world({ lambda: f });
    const r = await w.gate.handle(req());
    assert.equal(r.status, 200);
    const b = bodyOf(r);
    assert.equal(b.ok, false);
    assert.equal(b.data, null);
    assert.equal(b.age_s, null);
    assert.equal(b.fetched_at, null);
    assert.equal(r.headers["cache-control"], "public, max-age=15, stale-if-error=0");
    assert.equal(b.credit, "Credit for quakes");
  }
});

test("a failure marker row (no data) counts as no value", async () => {
  const w = world({ lambda: async () => ({ ok: false }) });
  await w.db.put({ pk: rowPk("quakes"), sk: rowSk(QUAKES), fails: 2, next_try_at: 0, expires_at: w.clock.now() + 1000 });
  const b = bodyOf(await w.gate.handle(req()));
  assert.equal(b.ok, false);
  assert.equal(b.age_s, null);
});

test("past max_stale: ok:false, data null, the true age; the row is fetched for", async () => {
  const w = world({ lambda: async () => ({ ok: false, reason: "status" }) });
  await w.setRow({ age: 4000 }); // max_stale 3600
  const r = await w.gate.handle(req());
  const b = bodyOf(r);
  assert.equal(r.status, 200);
  assert.equal(b.ok, false);
  assert.equal(b.data, null);
  assert.equal(b.age_s, 4000);
  assert.equal(w.invokes.length, 1);
  assert.equal(w.invokes[0].wait, true);
});

test("past max_stale and the fetch succeeds: the new row is served", async () => {
  const w = lateWorld();
  await w.setRow({ age: 4000, data: { events: ["old"] } });
  const b = bodyOf(await w.gate.handle(req()));
  assert.equal(b.ok, true);
  assert.equal(b.age_s, 0);
  assert.deepEqual(b.data, { events: [{ id: "a" }] });
});

test("a hanging lambda: the gate answers by the 4 s deadline (never past 4.5 s)", async () => {
  const w = world({ lambda: () => new Promise(() => {}) });
  const t0 = w.vt.ms;
  const r = await w.gate.handle(req());
  const took = w.vt.ms - t0;
  assert.equal(bodyOf(r).ok, false);
  assert.equal(bodyOf(r).age_s, null);
  assert.ok(took >= 4000 && took <= 4500, `took ${took} ms`);
});

test("a lock-loser polls the row every 250 ms and answers when it lands, or ok:false at the deadline", async () => {
  // The lock is held by someone else (an earlier request); the fetcher is slow and lands at 1 s.
  const w = world();
  await w.db.put({ pk: "data#lock", sk: `gate#quakes#${QUAKES}`, expires_at: w.clock.now() + 10 });
  const t0 = w.vt.ms;
  const landed = (async () => {
    while (w.vt.ms - t0 < 1000) await new Promise((r) => setImmediate(r));
    await w.setRow({ age: 0 });
  })();
  const b = bodyOf(await w.gate.handle(req()));
  await landed;
  assert.equal(b.ok, true);
  assert.equal(w.invokes.length, 0, "a lock-loser never invokes");
  assert.ok(w.vt.ms - t0 <= 1500);

  const w2 = world();
  await w2.db.put({ pk: "data#lock", sk: `gate#quakes#${QUAKES}`, expires_at: w2.clock.now() + 10 });
  const t1 = w2.vt.ms;
  const b2 = bodyOf(await w2.gate.handle(req()));
  assert.equal(b2.ok, false);
  assert.ok(w2.vt.ms - t1 >= 4000 && w2.vt.ms - t1 <= 4500);
  assert.equal(w2.invokes.length, 0);
});

test("single flight: 50 concurrent gate calls with no row cause exactly one invoke", async () => {
  const w = lateWorld();
  const rs = await Promise.all(Array.from({ length: 50 }, () => w.gate.handle(req())));
  assert.equal(w.invokes.length, 1);
  // Review 1: the winner and at most one poller per row per container wait for the row; the other 48 answer ok:false
  // (max-age 15) at once, so a crowd cannot hold the gate's slots.
  for (const r of rs) assert.equal(r.status, 200);
  const good = rs.filter((r) => bodyOf(r).ok === true);
  assert.ok(good.length >= 1 && good.length <= 2, `${good.length} answered with the row`);
  for (const r of rs.filter((x) => bodyOf(x).ok === false)) assert.equal(r.headers["cache-control"], "public, max-age=15, stale-if-error=0");
});

test("single flight on a stale row: 50 concurrent calls, exactly one invoke, all answered stale", async () => {
  const w = world();
  await w.setRow({ age: 500 });
  const rs = await Promise.all(Array.from({ length: 50 }, () => w.gate.handle(req())));
  assert.equal(w.invokes.length, 1);
  assert.ok(rs.every((r) => bodyOf(r).stale === true));
});

test("corrupted rows are no row: bad JSON, not an object, null, an array, a missing or non-number fetched_at", async () => {
  for (const raw of ["{not json", "[1,2]", "null", "7", '"str"', ""]) {
    const w = world({ lambda: async () => ({ ok: false }) });
    await w.setRow({ raw, age: 10 });
    const r = await w.gate.handle(req());
    assert.equal(r.status, 200, raw);
    assert.equal(bodyOf(r).ok, false, raw);
    assert.equal(bodyOf(r).age_s, null, raw);
  }
  const w = world({ lambda: async () => ({ ok: false }) });
  await w.db.put({ pk: rowPk("quakes"), sk: rowSk(QUAKES), data: "{}", expires_at: w.clock.now() + 100 });
  await w.db.put({ pk: rowPk("space-kp"), sk: rowSk(""), data: "{}", fetched_at: "now", expires_at: w.clock.now() + 100 });
  assert.equal(bodyOf(await w.gate.handle(req())).ok, false);
  assert.equal(bodyOf(await w.gate.handle(req({ source: "space-kp" }))).ok, false);
});

test("a row never carries credit or licence: they come from the source file", async () => {
  const w = world();
  await w.setRow({ data: { events: [], credit: "forged" } });
  const b = bodyOf(await w.gate.handle(req()));
  assert.equal(b.credit, "Credit for quakes");
  assert.equal(b.data.credit, "forged", "only the row's own data object is passed, inside data");
});

test("HEAD: the same headers and status, no body", async () => {
  const w = world();
  await w.setRow({ age: 30 });
  const g = await w.gate.handle(req());
  const h = await w.gate.handle(req({ method: "HEAD" }));
  assert.equal(h.status, 200);
  assert.equal(h.body, "");
  assert.deepEqual(h.headers, g.headers);
  const e = await w.gate.handle(req({ method: "HEAD", source: "nope" }));
  assert.equal(e.body, "");
});

test("member apps stamp member_at (at most once a minute) and pass member:true", async () => {
  const w = world({ manifests: { [APP]: ["auth", "data.quakes"] } });
  await w.setRow({ age: 500 });
  await w.gate.handle(req());
  assert.equal(w.invokes[0].member, true);
  const row = await w.db.get(rowPk("quakes"), rowSk(QUAKES));
  assert.equal(row.member_at, w.clock.now());
  const before = w.writes.length;
  await w.gate.handle(req());
  assert.equal(w.writes.filter((x) => x[0] === "add").length, 1, "one stamp, not one per read");
  assert.ok(w.writes.length >= before);
});

test("a data-only app does not stamp and is not a member", async () => {
  const w = world();
  await w.setRow({ age: 500 });
  await w.gate.handle(req());
  assert.equal(w.invokes[0].member, false);
  const row = await w.db.get(rowPk("quakes"), rowSk(QUAKES));
  assert.equal(row.member_at, undefined);
});

test("lists: the items, cacheable 5 minutes; query refused; needs some data.* use", async () => {
  const w = world();
  const r = await w.gate.handle(req({ source: "stations" }));
  assert.equal(r.status, 200);
  assert.equal(r.headers["cache-control"], "public, max-age=300, stale-if-error=0");
  assert.deepEqual(bodyOf(r), { list: "stations", title: "Harbours", items: [{ id: "9414290", name: "San Francisco", lat: 37.8, lon: -122.4 }, { id: "x1", name: "Nowhere", lat: null, lon: null }] });
  assert.equal((await w.gate.handle(req({ source: "stations", query: "a=1" }))).status, 400);
  const w2 = world({ manifests: { [APP]: ["auth"] } });
  assert.equal((await w2.gate.handle(req({ source: "stations" }))).status, 403);
  assert.equal(w.invokes.length, 0);
});

test("a source parameter from a list: only listed ids", async () => {
  const w = world({ manifests: { [APP]: ["data.tides-now"] } });
  assert.equal((await w.gate.handle(req({ source: "tides-now", query: "station=9414290" }))).status, 200);
  assert.equal((await w.gate.handle(req({ source: "tides-now", query: "station=0000" }))).status, 400);
  assert.equal((await w.gate.handle(req({ source: "tides-now" }))).status, 400, "required and absent");
});

test("a database failure on the row read is 503 platform unavailable, no-store", async () => {
  const w = world();
  w.db.get = async () => { throw new Error("db down"); };
  const r = await w.gate.handle(req());
  assert.equal(r.status, 503);
  assert.deepEqual(bodyOf(r), { error: "platform unavailable" });
  noStore(r);
});

test("cookies are ignored: nothing changes with a session cookie, nothing is set", async () => {
  const w = world();
  await w.setRow({ age: 30 });
  const r1 = await w.gate.handle(req());
  const r2 = await w.gate.handle({ ...req(), cookies: { "__Host-akmon_session": "abc" } });
  assert.deepEqual(r1, r2);
  everyResponseOk(r2);
});
