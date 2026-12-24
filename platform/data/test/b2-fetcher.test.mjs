import { test } from "node:test";
import assert from "node:assert/strict";
import { createFetcher } from "../src/fetcher.mjs";
import { canonicalParams } from "../src/params.mjs";
import { readRow, rowData, takeLock } from "../src/cachedb.mjs";
import { clock as mkClock, mini, newDb } from "./b2-util.mjs";

const QUAKES_DOC = { features: [{ id: "nn1", properties: { mag: 3.2 } }, { id: "nn2", properties: { mag: 1.1 } }] };
const Q = "min=2.5&window=day";

// A scripted safeFetch: `script(req)` returns an answer (or a promise of one). Every request is recorded.
function harness({ script, catalog = mini(), sleep, logs = [] } = {}) {
  const { db, clock } = newDb();
  const reqs = [];
  const safeFetch = async (req) => {
    reqs.push(req);
    return script ? script(req) : { ok: true, json: QUAKES_DOC, bytes: 100, contentType: "application/json" };
  };
  const f = createFetcher({ catalog, db, clock, safeFetch, sleep, log: (x) => logs.push(x) });
  return { f, db, clock, reqs, logs, catalog };
}
const quakes = (extra = {}) => ({ source: "quakes", params: Q, member: false, ...extra });

test("success writes a trimmed row, logs one clean line, sends the part's limits", async () => {
  const h = harness();
  const t = h.clock.now();
  const r = await h.f.refresh(quakes());
  assert.deepEqual(r, { ok: true, fetched_at: t });
  const row = await readRow(h.db, "quakes", Q);
  assert.deepEqual(JSON.parse(row.data), { events: [{ id: "nn1", mag: 3.2 }, { id: "nn2", mag: 1.1 }] });
  assert.equal(row.fetched_at, t);
  assert.equal(row.fails, 0);
  assert.equal(row.expires_at, t + 10800 + 3600);
  assert.equal(h.reqs.length, 1);
  assert.equal(h.reqs[0].url, "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson");
  assert.equal(h.reqs[0].maxBytes, 1048576);
  assert.equal(h.reqs[0].timeoutMs, 3000, "the platform caps at 3 s whatever the file says");
  assert.equal(h.reqs[0].connectMs, 1500);
  assert.equal(h.reqs[0].userAgent, "akmon-platform/1");
  assert.deepEqual(h.reqs[0].hosts, ["earthquake.usgs.gov"]);
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].source, "quakes");
  assert.equal(h.logs[0].outcome, "fetched");
  assert.equal(h.logs[0].reason, undefined);
  assert.equal(typeof h.logs[0].fetch_ms, "number");
  const line = JSON.stringify(h.logs[0]);
  assert.ok(!line.includes("usgs") && !line.includes("window") && !line.includes("2.5"));
});

test("a lock is always freed", async () => {
  const h = harness();
  await h.f.refresh(quakes());
  assert.equal(await takeLock(h.db, h.clock, "quakes", Q), true);
});

test("every upstream failure reason is returned and logged; the last good row stays", async () => {
  let answer = { ok: true, json: QUAKES_DOC };
  const h = harness({ script: () => answer });
  assert.equal((await h.f.refresh(quakes())).ok, true);
  const good = (await readRow(h.db, "quakes", Q)).data;
  for (const reason of ["address_refused", "dns_failed", "connect_failed", "timeout", "status", "redirect", "type_refused", "too_large", "bad_json", "no_match"]) {
    const row = await readRow(h.db, "quakes", Q);
    h.clock.set(Math.max(h.clock.now(), row.next_try_at || 0, row.fetched_at + 60) + 1);
    answer = { ok: false, reason };
    const r = await h.f.refresh(quakes());
    assert.deepEqual(r, { ok: false, reason });
    assert.equal(h.logs.at(-1).reason, reason);
    assert.equal(h.logs.at(-1).outcome, "failed");
    assert.equal((await readRow(h.db, "quakes", Q)).data, good);
  }
  // an unknown reason, text from upstream, or a non-object never leaks
  for (const bad of [{ ok: false, reason: "GET http://x.example/secret failed" }, { ok: false }, null, undefined, { ok: "yes" }]) {
    const row = await readRow(h.db, "quakes", Q);
    h.clock.set(row.next_try_at + 1);
    answer = bad;
    assert.deepEqual(await h.f.refresh(quakes()), { ok: false, reason: "internal" });
    assert.equal(h.logs.at(-1).reason, "internal");
  }
  assert.equal((await readRow(h.db, "quakes", Q)).data, good);
});

test("a failing source keeps serving the last row; back-off doubles to a x4 cap", async () => {
  let answer = { ok: true, json: QUAKES_DOC };
  const h = harness({ script: () => answer });
  await h.f.refresh(quakes());
  const fetchedAt = h.clock.now();
  answer = { ok: false, reason: "status" };
  h.clock.advance(120);
  const waits = [];
  for (let i = 0; i < 6; i++) {
    const before = h.clock.now();
    assert.deepEqual(await h.f.refresh(quakes()), { ok: false, reason: "status" });
    const row = await readRow(h.db, "quakes", Q);
    assert.equal(row.fails, i + 1);
    assert.equal(row.fetched_at, fetchedAt, "the good fetch time is kept");
    assert.equal(rowData(row).events.length, 2);
    waits.push(row.next_try_at - before);
    // before next_try_at: too soon; the budget is untouched
    h.clock.set(row.next_try_at - 1);
    assert.deepEqual(await h.f.refresh(quakes()), { ok: false, reason: "too_soon" });
    h.clock.set(row.next_try_at);
  }
  assert.deepEqual(waits, [120, 240, 480, 480, 480, 480]);
  // recovery clears the count
  answer = { ok: true, json: QUAKES_DOC };
  assert.equal((await h.f.refresh(quakes())).ok, true);
  assert.equal((await readRow(h.db, "quakes", Q)).fails, 0);
});

test("back-off is never below min_interval", async () => {
  const cat = mini();
  cat.sources.get("quakes").limits.min_interval_s = 900;
  const h = harness({ catalog: cat, script: () => ({ ok: false, reason: "status" }) });
  const t = h.clock.now();
  await h.f.refresh(quakes());
  assert.equal((await readRow(h.db, "quakes", Q)).next_try_at, t + 900);
});

test("a first-ever failure leaves a marker row without data, never an ok:false value", async () => {
  const h = harness({ script: () => ({ ok: false, reason: "timeout" }) });
  await h.f.refresh(quakes());
  const row = await readRow(h.db, "quakes", Q);
  assert.equal(row.data, undefined);
  assert.equal(row.fails, 1);
  assert.equal(rowData(row), null);
});

test("min_interval after a success", async () => {
  const h = harness();
  await h.f.refresh(quakes());
  h.clock.advance(59);
  assert.deepEqual(await h.f.refresh(quakes()), { ok: false, reason: "too_soon" });
  assert.equal(h.reqs.length, 1);
  h.clock.advance(1);
  assert.equal((await h.f.refresh(quakes())).ok, true);
  assert.equal(h.reqs.length, 2);
});

test("budget: per-source third and the seventh in a minute are refused; a refusal never fetches", async () => {
  const h = harness({ script: () => ({ ok: true, json: { features: [], data: [{ v: "1" }], v: 1, 0: 0 } }) });
  const m = (source, params) => ({ source, params, member: true });
  assert.equal((await h.f.refresh(m("quakes", "min=2.5&window=day"))).ok, true);
  assert.equal((await h.f.refresh(m("quakes", "min=all&window=day"))).ok, true);
  assert.deepEqual(await h.f.refresh(m("quakes", "min=1.0&window=day")), { ok: false, reason: "no_budget" });
  assert.equal(h.reqs.length, 2);
  assert.equal((await h.f.refresh(m("pat", "d=1&site=12345678"))).ok, true);
  assert.equal((await h.f.refresh(m("pat", "d=2&site=12345678"))).ok, true);
  assert.equal((await h.f.refresh(m("tides-now", "station=9414290"))).ok, true);
  assert.equal((await h.f.refresh(m("tides-now", "station=8518750"))).ok, true);
  assert.equal(h.reqs.length, 6);
  assert.deepEqual(await h.f.refresh(m("space-wind", "")), { ok: false, reason: "no_budget" });
  assert.equal(h.reqs.length, 6);
  h.clock.advance(60);
  assert.equal((await h.f.refresh(m("quakes", "min=1.0&window=day"))).ok, true);
});

test("budget: a non-member gets 3 of the 6, members the rest", async () => {
  const h = harness({ script: () => ({ ok: true, json: { features: [], data: [{ v: "1" }], v: 1 } }) });
  const n = (source, params) => ({ source, params, member: false });
  assert.equal((await h.f.refresh(n("quakes", "min=2.5&window=day"))).ok, true);
  assert.equal((await h.f.refresh(n("quakes", "min=all&window=day"))).ok, true);
  assert.equal((await h.f.refresh(n("pat", "d=1&site=12345678"))).ok, true);
  assert.deepEqual(await h.f.refresh(n("pat", "d=2&site=12345678")), { ok: false, reason: "no_budget" });
  assert.equal((await h.f.refresh({ source: "pat", params: "d=2&site=12345678", member: true })).ok, true);
});

test("a spent token is not refunded when the fetch fails", async () => {
  const h2 = harness({ script: () => ({ ok: false, reason: "status" }) });
  await h2.f.refresh({ source: "quakes", params: "min=2.5&window=day", member: true });
  await h2.f.refresh({ source: "quakes", params: "min=all&window=day", member: true });
  assert.deepEqual(await h2.f.refresh({ source: "quakes", params: "min=1.0&window=day", member: true }), { ok: false, reason: "no_budget" });
});

test("variants cap: a new variant past max_variants is refused; existing ones refresh", async () => {
  const h = harness();
  const ps = ["min=2.5&window=day", "min=all&window=day", "min=1.0&window=day"];
  for (const p of ps) {
    assert.equal((await h.f.refresh({ source: "quakes", params: p, member: true })).ok, true, p);
    h.clock.advance(61);
  }
  const n = h.reqs.length;
  assert.deepEqual(await h.f.refresh({ source: "quakes", params: "min=4.5&window=day", member: true }), { ok: false, reason: "no_variant_room" });
  assert.equal(h.reqs.length, n);
  assert.equal((await h.f.refresh({ source: "quakes", params: ps[0], member: true })).ok, true);
});

test("lock contention: 20 concurrent refreshes of one row fetch once", async () => {
  let release;
  const hold = new Promise((r) => (release = r));
  const h = harness({ script: async () => { await hold; return { ok: true, json: QUAKES_DOC }; } });
  const all = Array.from({ length: 20 }, () => h.f.refresh({ source: "quakes", params: Q, member: true }));
  await new Promise((r) => setTimeout(r, 20));
  release();
  const rs = await Promise.all(all);
  assert.equal(rs.filter((r) => r.ok).length, 1);
  assert.equal(rs.filter((r) => !r.ok && r.reason === "lock_held").length, 19);
  assert.equal(h.reqs.length, 1);
});

test("hostile answers never replace a good row", async () => {
  const hostile = [
    {}, [], [1, 2], "x", 5, null, true,
    JSON.parse('{"__proto__": {"features": [{"id": "x"}]}}'),
    JSON.parse('{"constructor": {"features": []}}'),
    { features: "nope" }, { features: { id: "x" } }, { features: 5 }, { other: [{ id: "x" }] },
  ];
  let doc = QUAKES_DOC;
  const h = harness({ script: () => ({ ok: true, json: doc }) });
  await h.f.refresh(quakes());
  const good = (await readRow(h.db, "quakes", Q)).data;
  for (const d of hostile) {
    const cur = await readRow(h.db, "quakes", Q);
    h.clock.set(Math.max(h.clock.now(), cur.next_try_at, cur.fetched_at + 60) + 1);
    doc = d;
    const r = await h.f.refresh(quakes());
    assert.deepEqual(r, { ok: false, reason: "no_match" }, JSON.stringify(d));
    assert.equal((await readRow(h.db, "quakes", Q)).data, good);
  }
  // an array that resolved but is empty is a valid answer
  const cur = await readRow(h.db, "quakes", Q);
  h.clock.set(Math.max(h.clock.now(), cur.next_try_at) + 1);
  doc = { features: [] };
  assert.equal((await h.f.refresh(quakes())).ok, true);
  assert.deepEqual(rowData(await readRow(h.db, "quakes", Q)), { events: [] });
});

test("a slow source: the fetcher's own 3 s deadline fires, reason timeout, lock freed", async () => {
  const sleeps = [];
  let fire;
  const sleep = (ms) => new Promise((res) => { sleeps.push(ms); fire = res; });
  let aborted = false;
  const h = harness({
    sleep,
    script: (req) => new Promise(() => req.signal.addEventListener("abort", () => (aborted = true))), // never resolves
  });
  const p = h.f.refresh(quakes());
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(sleeps, [3000]);
  fire();
  assert.deepEqual(await p, { ok: false, reason: "timeout" });
  assert.equal(aborted, true);
  assert.equal(h.logs.at(-1).reason, "timeout");
  assert.equal(await takeLock(h.db, h.clock, "quakes", Q), true);
  assert.equal((await readRow(h.db, "quakes", Q)).fails, 1);
});

test("a source with timeout_s under 3 uses its own, smaller deadline", async () => {
  const sleeps = [];
  const h = harness({ sleep: (ms) => { sleeps.push(ms); return new Promise(() => {}); } });
  await h.f.refresh({ source: "tides-now", params: "station=9414290", member: true });
  assert.deepEqual(sleeps, [2000]);
  assert.equal(h.reqs[0].timeoutMs, 2000);
  assert.equal(h.reqs[0].connectMs, 1500);
});

test("a throwing safeFetch is `internal`, with no text, and the lock is freed", async () => {
  const h = harness({ script: () => { throw new Error("secret https://x.example/?token=abc"); } });
  assert.deepEqual(await h.f.refresh(quakes()), { ok: false, reason: "internal" });
  assert.equal(JSON.stringify(h.logs).includes("secret"), false);
  assert.equal(await takeLock(h.db, h.clock, "quakes", Q), true);
  const h2 = harness({ script: () => Promise.reject(new Error("boom")) });
  assert.deepEqual(await h2.f.refresh(quakes()), { ok: false, reason: "internal" });
});

test("a db that throws is `internal`", async () => {
  const h = harness();
  const f = createFetcher({ catalog: h.catalog, db: { ...h.db, get: async () => { throw new Error("db text"); } }, clock: h.clock, safeFetch: async () => ({ ok: true, json: QUAKES_DOC }), log: (x) => h.logs.push(x) });
  assert.deepEqual(await f.refresh(quakes()), { ok: false, reason: "internal" });
  assert.equal(JSON.stringify(h.logs).includes("db text"), false);
});

const WIND = { source: "space-wind", params: "", member: true };
test("merged source: parts run together, results joined", async () => {
  const h = harness({ script: (req) => ({ ok: true, json: req.url.includes("speed") ? [{ proton_speed: 528 }] : [{ bt: 4.1 }] }) });
  assert.equal((await h.f.refresh(WIND)).ok, true);
  assert.equal(h.reqs.length, 2);
  assert.deepEqual(rowData(await readRow(h.db, "space-wind", "")), { speed: 528, bt: 4.1 });
});

test("merged source: one failing part fails the whole source, no half row", async () => {
  const h = harness({ script: (req) => (req.url.includes("speed") ? { ok: true, json: [{ proton_speed: 528 }] } : { ok: false, reason: "status" }) });
  assert.deepEqual(await h.f.refresh(WIND), { ok: false, reason: "status" });
  assert.equal(rowData(await readRow(h.db, "space-wind", "")), null);
  // and with a good row in place it is not touched
  const h2 = harness({ script: (req) => ({ ok: true, json: req.url.includes("speed") ? [{ proton_speed: 1 }] : [{ bt: 2 }] }) });
  await h2.f.refresh(WIND);
  const good = (await readRow(h2.db, "space-wind", "")).data;
  h2.clock.advance(100);
  const f = createFetcher({ catalog: h2.catalog, db: h2.db, clock: h2.clock, log() {}, safeFetch: async (req) => (req.url.includes("speed") ? { ok: true, json: [{ proton_speed: 9 }] } : { ok: true, json: [] }) });
  assert.deepEqual(await f.refresh(WIND), { ok: false, reason: "no_match" });
  assert.equal((await readRow(h2.db, "space-wind", "")).data, good);
});

test("merged source: colliding keys fail as internal", async () => {
  const cat = mini();
  cat.sources.get("space-wind").parts[1].pick = { speed: { from: "[0].bt", type: "number" } };
  const h = harness({ catalog: cat, script: () => ({ ok: true, json: [{ proton_speed: 1, bt: 2 }] }) });
  assert.deepEqual(await h.f.refresh(WIND), { ok: false, reason: "internal" });
});

test("a trimmed answer too big for a row is too_large and not written", async () => {
  const cat = mini();
  cat.sources.get("quakes").parts[0].pick = { events: { from: "features[*]", limit: 1000, fields: { p: { from: "p", type: "string", max_len: 1000 } } } };
  const big = { features: Array.from({ length: 200 }, () => ({ p: "x".repeat(900) })) };
  const h = harness({ catalog: cat, script: () => ({ ok: true, json: big }) });
  assert.deepEqual(await h.f.refresh(quakes()), { ok: false, reason: "too_large" });
  assert.equal((await readRow(h.db, "quakes", Q)).data, undefined);
});

test("not_listed and bad_params: refused before the lock, the budget or any fetch", async () => {
  const h = harness();
  const cases = [
    [{ source: "nope", params: "" }, "not_listed"],
    [{ source: "__proto__", params: "" }, "not_listed"],
    [{ source: "constructor", params: "" }, "not_listed"],
    [{ source: 5, params: "" }, "not_listed"],
    [undefined, "not_listed"],
    [{ source: "quakes", params: "window=day" }, "bad_params"], // not canonical (defaults missing)
    [{ source: "quakes", params: "window=day&min=2.5" }, "bad_params"], // not sorted
    [{ source: "quakes", params: "min=2.5&window=day&x=1" }, "bad_params"],
    [{ source: "quakes", params: "min=2.5&window=day&window=day" }, "bad_params"],
    [{ source: "quakes", params: "min=2.5&window=../x" }, "bad_params"],
    [{ source: "quakes", params: "min=2.5&window=%64ay" }, "bad_params"],
    [{ source: "quakes", params: "__proto__=1&min=2.5&window=day" }, "bad_params"],
    [{ source: "quakes", params: 5 }, "bad_params"],
    [{ source: "quakes" }, "bad_params"],
    [{ source: "tides-now", params: "" }, "bad_params"],
  ];
  for (const [req, reason] of cases) {
    assert.deepEqual(await h.f.refresh(req), { ok: false, reason }, JSON.stringify(req));
  }
  assert.equal(h.reqs.length, 0);
  assert.equal(await takeLock(h.db, h.clock, "quakes", Q), true);
  // the not_listed log line carries no source text
  assert.ok(h.logs.every((l) => l.source === undefined || h.catalog.sources.has(l.source)));
});

test("the row's member_at survives a refresh", async () => {
  const h = harness();
  await h.f.refresh(quakes());
  const { markMember } = await import("../src/cachedb.mjs");
  await markMember(h.db, h.clock, "quakes", Q);
  const at = (await readRow(h.db, "quakes", Q)).member_at;
  assert.ok(at);
  h.clock.advance(200);
  await h.f.refresh(quakes());
  assert.equal((await readRow(h.db, "quakes", Q)).member_at, at);
});

test("canonical string from the gate and a re-parse agree", () => {
  const cat = mini();
  assert.equal(canonicalParams("quakes", cat, {}).canonical, Q);
});
