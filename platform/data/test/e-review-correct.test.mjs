// Correctness review, round 1 (review-correct.md): the REAL source files, the REAL pick engine, fetcher and gate,
// fed hostile and wrong-shape documents, and held to exact VALUES (not just shapes) and to the numbers in the files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadCatalogFromDisk, readCatalogFiles } from "../src/catalog-disk.mjs";
import { TRANSFORMS, validateList, validateSource } from "../src/validate-source.mjs";
import { compilePick, pickDocument } from "../src/pick.mjs";
import { createFetcher } from "../src/fetcher.mjs";
import { buildUrl, canonicalParams, makeMacros } from "../src/params.mjs";
import { readRow, rowData, takeFetchToken, takeLock, writeRow } from "../src/cachedb.mjs";
import { log as realLog } from "../../src/log.mjs";
import { clock as mkClock, mini, newDb } from "./b2-util.mjs";
import { APP, bodyOf, req, world } from "./c-helpers.mjs";

const dir = fileURLToPath(new URL("..", import.meta.url));
const catalog = loadCatalogFromDisk(dir);
const files = readCatalogFiles(dir);
const fixture = (id) => JSON.parse(readFileSync(`${dir}/fixtures/${id}.upstream.json`, "utf8"));
const docsOf = (id) => (catalog.sources.get(id).parts.length === 1 ? [fixture(id)] : fixture(id));

// ------------------------------------------------------------------ a fetcher over the real source files

// docs[i] is the upstream answer of part i, or {fail: "status"} for a failed part, or {hang: true}.
function rig(id, { params = [], sleep } = {}) {
  const src = catalog.sources.get(id);
  const { db, clock } = newDb(mkClock());
  const parsed = canonicalParams(src, catalog, params);
  assert.equal(parsed.ok, true);
  const state = { docs: docsOf(id), urls: [] };
  const safeFetch = async (r) => {
    state.urls.push(r.url);
    const i = src.parts.findIndex((p) => buildUrl(p, parsed.values, makeMacros(clock.now())) === r.url);
    assert.ok(i >= 0, "a url the template makes");
    const d = state.docs[i];
    if (d && typeof d === "object" && !Array.isArray(d) && Object.keys(d).length === 1 && d.fail) return { ok: false, reason: d.fail };
    if (d && typeof d === "object" && !Array.isArray(d) && d.hang === true) return new Promise(() => {});
    return { ok: true, json: structuredClone(d), bytes: 10, contentType: "application/json" };
  };
  const logs = [];
  const f = createFetcher({ catalog, db, clock, safeFetch, sleep, log: (l) => logs.push(l) });
  const refresh = async (member = true) => f.refresh({ source: id, params: parsed.canonical, member });
  const row = () => readRow(db, id, parsed.canonical);
  const data = async () => rowData(await row());
  return { src, db, clock, state, refresh, row, data, logs, canonical: parsed.canonical };
}

// ------------------------------------------------------------------ finding 1: wrong-shape 200s never replace a good row

const WIND_OK = [[{ proton_speed: 563, time_tag: "2026-12-24T04:48:00Z" }], [{ bt: 13, bz_gsm: -3, time_tag: "2026-12-24T04:48:00Z" }]];
const kpRow = { time_tag: "2026-12-24T00:00:00", Kp: 4.33 };
const HOSTILE = [
  // [source, label, documents (one per part), expected: "no_match" | exact data]
  ["space-kp", "old array-of-arrays format", [[["time_tag", "Kp"], ["2026-12-22 00:00:00.000", "1.67"]]], "no_match"],
  ["space-kp", "empty array", [[]], "no_match"],
  ["space-kp", "Kp as a string", [[{ time_tag: "2026-12-24T00:00:00", Kp: "4.33" }]], "no_match"],
  ["space-kp", "renamed keys", [[{ time: "2026-12-24T00:00:00", kp_index: 4.33 }]], "no_match"],
  ["space-kp", "an object", [{ error: "maintenance" }], "no_match"],
  ["space-kp", "only the time", [[{ time_tag: "2026-12-24T00:00:00" }]], "no_match"],
  ["quakes", "features without the known keys", [{ features: [{ junk: 1 }] }], "no_match"],
  ["quakes", "no features", [{ error: "x" }], "no_match"],
  ["quakes", "features is a string", [{ features: "none" }], "no_match"],
  // a real empty feed is a real answer
  ["quakes", "an empty feed is fine", [{ type: "FeatureCollection", features: [] }], { events: [] }],
  ["tides-now", "metadata but data empty", [{ metadata: { id: "9414290", name: "San Francisco", lat: "37.8063", lon: "-122.4659" }, data: [] }], "no_match"],
  ["tides-now", "an error object", [{ error: { message: "No data was found." } }], "no_match"],
  ["tides-now", "a level that is not a number", [{ metadata: { id: "9414290" }, data: [{ t: "2026-12-24 04:48", v: "", f: "0,0,0,0" }] }], "no_match"],
  ["tides-next", "empty predictions", [{ predictions: [] }], "no_match"],
  ["tides-next", "predictions of the wrong shape", [{ predictions: [{ x: 1 }] }], "no_match"],
  ["tides-next", "an error object", [{ error: { message: "x" } }], "no_match"],
  ["space-wind", "speed file empty", [[], WIND_OK[1]], "no_match"],
  ["space-wind", "speed null", [[{ time_tag: "2026-12-24T04:48:00Z", proton_speed: null }], WIND_OK[1]], "no_match"],
  ["space-wind", "mag file all null: speed still served", [WIND_OK[0], [{ bt: null, bz_gsm: null, time_tag: "2026-12-24T04:48:00Z" }]], { t: "2026-12-24T04:48:00Z", speed_kms: 563, bt_nt: null, bz_nt: null }],
  ["space-wind", "mag file empty", [WIND_OK[0], []], { t: "2026-12-24T04:48:00Z", speed_kms: 563, bt_nt: null, bz_nt: null }],
  ["space-wind", "mag file wrong shape", [WIND_OK[0], { oops: 1 }], { t: "2026-12-24T04:48:00Z", speed_kms: 563, bt_nt: null, bz_nt: null }],
  ["space-wind", "mag file request failed: speed still served", [WIND_OK[0], { fail: "status" }], { t: "2026-12-24T04:48:00Z", speed_kms: 563, bt_nt: null, bz_nt: null }],
  ["space-wind", "speed file request failed", [{ fail: "timeout" }, WIND_OK[1]], "timeout"],
  ["weather-now", "no properties", [{ properties: {} }], "no_match"],
  ["weather-now", "a reading but no time", [{ properties: { temperature: { value: 5 }, textDescription: "Clear" } }], "no_match"],
  ["weather-now", "a problem document", [{ type: "https://api.weather.gov/problems/NotFound", title: "Not Found", status: 404 }], "no_match"],
  ["river-now", "no features", [{ type: "FeatureCollection", features: [] }], "no_match"],
  ["river-now", "readings with no time", [{ features: [{ properties: { parameter_code: "00060", value: "5" } }] }], "no_match"],
  ["river-now", "an error object", [{ code: "InvalidQuery", description: "x" }], "no_match"],
  ["river-now", "stage only: t comes from the stage series", [{ features: [{ properties: { parameter_code: "00065", value: "1.50", time: "2026-12-24T06:00:00+00:00" } }] }], { t: "2026-12-24T06:00:00Z", flow_cfs: null, flow_t: null, stage_ft: 1.5, stage_t: "2026-12-24T06:00:00Z" }],
  ["river-now", "flow only", [{ features: [{ properties: { parameter_code: "00060", value: "20", time: "2026-12-24T06:15:00+00:00" } }] }], { t: "2026-12-24T06:15:00Z", flow_cfs: 20, flow_t: "2026-12-24T06:15:00Z", stage_ft: null, stage_t: null }],
  ["river-now", "sentinel is no reading", [{ features: [{ properties: { parameter_code: "00060", value: "-999999", time: "2026-12-24T06:15:00+00:00" } }, { properties: { parameter_code: "00065", value: "2.5", time: "2026-12-24T06:15:00+00:00" } }] }], { t: "2026-12-24T06:15:00Z", flow_cfs: null, flow_t: "2026-12-24T06:15:00Z", stage_ft: 2.5, stage_t: "2026-12-24T06:15:00Z" }],
];

for (const [id, label, docs, expect] of HOSTILE) {
  test(`1: ${id}: ${label}`, async () => {
    const r = rig(id);
    r.state.docs = docs;
    const out = await r.refresh();
    if (typeof expect === "string") {
      assert.deepEqual(out, { ok: false, reason: expect });
      const row = await r.row();
      assert.ok(row === null || row === undefined || row.data === undefined, "no value was written");
    } else {
      assert.equal(out.ok, true, JSON.stringify(out));
      assert.deepEqual(JSON.parse(JSON.stringify(await r.data())), expect);
    }
  });
}

test("1: a wrong-shape 200 does not replace a good row, and backs off", async () => {
  for (const [id, label, docs, expect] of HOSTILE) {
    if (expect !== "no_match") continue;
    const r = rig(id);
    assert.equal((await r.refresh()).ok, true);
    const good = (await r.row()).data;
    r.clock.advance(r.src.cache.ttl_s + 5000);
    r.state.docs = docs;
    assert.deepEqual(await r.refresh(), { ok: false, reason: "no_match" }, `${id}: ${label}`);
    const row = await r.row();
    assert.equal(row.data, good, `${id}: ${label}: the good value is kept`);
    assert.equal(row.fails, 1);
    assert.ok(row.next_try_at > r.clock.now());
  }
});

test("1: required is only valid on a top-level entry, only as true; the engine and the validator agree", () => {
  const leaf = { from: "a", type: "number", required: true };
  assert.doesNotThrow(() => compilePick({ x: leaf }));
  assert.doesNotThrow(() => compilePick({ x: { from: "a[*]", limit: 2, required: true, fields: { v: { from: "v", type: "number" } } } }));
  assert.doesNotThrow(() => compilePick({ x: { from: "a", required: true, fields: { v: { from: "v", type: "number" } } } }));
  assert.throws(() => compilePick({ x: { ...leaf, required: false } }), /required/);
  assert.throws(() => compilePick({ x: { ...leaf, required: "yes" } }), /required/);
  assert.throws(() => compilePick({ x: { from: "a", fields: { v: { from: "v", type: "number", required: true } } } }), /unknown property/);
  const src = structuredClone(files.sources["space-kp"]);
  const lists = new Map(Object.entries(files.lists));
  assert.equal(validateSource(src, { lists }).ok, true);
  src.pick.kp_now.required = false;
  assert.equal(validateSource(src, { lists }).ok, false);
  const src2 = structuredClone(files.sources["space-kp"]);
  src2.pick.series.fields.kp.required = true;
  assert.equal(validateSource(src2, { lists }).ok, false);
});

test("1: required semantics: leaf, group, list", () => {
  const run = (spec, doc) => pickDocument(compilePick(spec), doc);
  const L = { from: "a[*]", limit: 5, required: true, fields: { v: { from: "v", type: "number" } } };
  assert.equal(run({ x: L, y: { from: "y", type: "number" } }, { a: [], y: 1 }).ok, false, "required list needs an element");
  assert.equal(run({ x: L }, { a: [{ v: 1 }] }).ok, true);
  assert.equal(run({ x: L, y: { from: "y", type: "number" } }, { a: [{ w: 1 }], y: 1 }).ok, false);
  // not required: empty because the input was empty is a real answer; empty because every element was dropped is not
  const N = { from: "a[*]", limit: 5, fields: { v: { from: "v", type: "number" } } };
  assert.deepEqual(run({ x: N }, { a: [] }).value.x, []);
  assert.equal(run({ x: N }, { a: [{ w: 1 }] }).ok, false);
  assert.equal(run({ x: N, y: { from: "y", type: "number" } }, { a: [{ w: 1 }], y: 1 }).ok, true, "another entry matched");
  assert.equal(run({ g: { from: "g", required: true, fields: { v: { from: "v", type: "number" } } }, y: { from: "y", type: "number" } }, { g: { v: "x" }, y: 1 }).ok, false);
  assert.equal(run({ y: { from: "y", type: "number", required: true }, z: { from: "z", type: "number" } }, { z: 1 }).ok, false);
});

// ------------------------------------------------------------------ finding 8: the values, not the shapes

const EXPECT = {
  quakes: { events: [
    { id: "us7000u89g", mag: 5.1, place: "88 km SE of Shinmachi, Japan", t_ms: 1798085189632, lon: 141.0788, lat: 34.6553, depth_km: 42.351 },
    { id: "us7000u89d", mag: 4.2, place: "western Xizang", t_ms: 1798082951270, lon: 86.715, lat: 34.418, depth_km: 10 },
    { id: "aka2026zjqezh", mag: 3.2, place: "68 km ENE of Chignik, Alaska", t_ms: 1798081891619, lon: -157.33, lat: 56.452, depth_km: 54.4 },
    { id: "nn00928521", mag: 3.17, place: "18 km SE of Silver Springs, Nevada", t_ms: 1798078609814, lon: -119.0737, lat: 39.3, depth_km: 7.1159 },
    { id: "us7000u890", mag: 4.6, place: "254 km SSE of Amahai, Indonesia", t_ms: 1798077851887, lon: 129.7653, lat: -5.4834, depth_km: 187.454 },
    { id: "us7000u88z", mag: 4.5, place: "9 km WNW of \u014czu, Japan", t_ms: 1798077345185, lon: 132.461, lat: 33.5463, depth_km: 48.282 },
  ] },
  "river-now": { t: "2026-12-24T06:00:00Z", flow_cfs: 14.9, flow_t: "2026-12-24T06:00:00Z", stage_ft: 1.91, stage_t: "2026-12-24T06:00:00Z" },
  "space-kp": { kp_now: 4.33, t: "2026-12-24T00:00:00Z", series: [
    ["2026-12-22T00:00:00Z", 0.33], ["2026-12-22T03:00:00Z", 1], ["2026-12-22T06:00:00Z", 1], ["2026-12-22T09:00:00Z", 0.67], ["2026-12-22T12:00:00Z", 0.33], ["2026-12-22T15:00:00Z", 0.33],
    ["2026-12-22T18:00:00Z", 0.67], ["2026-12-22T21:00:00Z", 0.67], ["2026-12-23T00:00:00Z", 0.67], ["2026-12-23T03:00:00Z", 0.67], ["2026-12-23T06:00:00Z", 1.33], ["2026-12-23T09:00:00Z", 1.67],
    ["2026-12-23T12:00:00Z", 3.33], ["2026-12-23T15:00:00Z", 4.67], ["2026-12-23T18:00:00Z", 3.67], ["2026-12-24T00:00:00Z", 4.33],
  ].map(([t, kp]) => ({ t, kp })) },
  "space-wind": { t: "2026-12-24T04:48:00Z", speed_kms: 563, bt_nt: 13, bz_nt: -3 },
  "tides-next": { events: [
    ["2026-12-24T00:53:00Z", "low", -0.53], ["2026-12-24T08:19:00Z", "high", 1.509], ["2026-12-24T12:27:00Z", "low", 0.95], ["2026-12-24T18:37:00Z", "high", 2.204],
    ["2026-12-25T01:42:00Z", "low", -0.557], ["2026-12-25T09:05:00Z", "high", 1.541], ["2026-12-25T13:23:00Z", "low", 0.912], ["2026-12-25T19:30:00Z", "high", 2.157],
    ["2026-12-26T02:29:00Z", "low", -0.519], ["2026-12-26T09:50:00Z", "high", 1.568], ["2026-12-26T14:21:00Z", "low", 0.861], ["2026-12-26T20:24:00Z", "high", 2.044],
  ].map(([t, kind, level_m]) => ({ t, kind, level_m })) },
  "tides-now": { station: { id: "9414290", name: "San Francisco", lat: 37.8063, lon: -122.4659 }, t: "2026-12-24T04:48:00Z", level_m: 0.658 },
  "weather-now": { t: "2026-12-24T04:35:00Z", text: "Mostly Clear", temp_c: 12, wind_kmh: 22.212, pressure_hpa: 1025.7 },
};

for (const id of Object.keys(EXPECT)) {
  test(`8: ${id}: the recorded answer picks into exactly these values`, async () => {
    const r = rig(id);
    assert.equal((await r.refresh()).ok, true);
    assert.deepEqual(JSON.parse(JSON.stringify(await r.data())), EXPECT[id]);
  });
}

// ttl, min_interval, max_stale, bytes, variants of each source: a change is a decision, not an accident
const COLUMNS = {
  quakes: { ttl_s: 120, min_interval_s: 60, max_stale_s: 10800, max_bytes: 1048576, max_variants: 9 },
  "river-now": { ttl_s: 900, min_interval_s: 300, max_stale_s: 21600, max_bytes: 16384, max_variants: 64 },
  "space-kp": { ttl_s: 300, min_interval_s: 60, max_stale_s: 21600, max_bytes: 65536, max_variants: 1 },
  "space-wind": { ttl_s: 120, min_interval_s: 30, max_stale_s: 7200, max_bytes: 4096, max_variants: 1 },
  "tides-next": { ttl_s: 21600, min_interval_s: 600, max_stale_s: 172800, max_bytes: 8192, max_variants: 64 },
  "tides-now": { ttl_s: 360, min_interval_s: 60, max_stale_s: 10800, max_bytes: 8192, max_variants: 64 },
  "weather-now": { ttl_s: 300, min_interval_s: 60, max_stale_s: 10800, max_bytes: 32768, max_variants: 64 },
};
test("8: ttl, min_interval, max_stale, max_bytes, max_variants and timeout of every source", () => {
  assert.deepEqual([...catalog.ids].sort(), Object.keys(COLUMNS).sort());
  for (const [id, want] of Object.entries(COLUMNS)) {
    const s = catalog.sources.get(id);
    assert.deepEqual(
      { ttl_s: s.cache.ttl_s, min_interval_s: s.limits.min_interval_s, max_stale_s: s.cache.max_stale_s, max_bytes: s.limits.max_bytes, max_variants: s.limits.max_variants },
      want,
      id,
    );
    assert.equal(s.limits.timeout_s, 3, id);
    assert.equal(s.cache.on_error, "serve_stale");
  }
});

test("8: the optional/required flags of the real files", () => {
  const flags = {};
  for (const s of catalog.sources.values()) {
    for (const [i, p] of s.parts.entries()) {
      for (const [k, n] of Object.entries(p.pick)) if (n.required) (flags[s.id] ??= []).push(k);
      if (p.optional) (flags[s.id] ??= []).push(`part${i}:optional`);
    }
  }
  assert.deepEqual(flags, {
    "river-now": ["t"],
    "space-kp": ["kp_now"],
    "space-wind": ["speed_kms", "part1:optional"],
    "tides-next": ["events"],
    "tides-now": ["level_m"],
    "weather-now": ["t"],
  });
});

// ------------------------------------------------------------------ 13a: optional parts in the fetcher

test("13a: an optional part that never answers does not hold the source back; a required one times it out", async () => {
  const quick = () => new Promise((res) => setImmediate(res));
  const a = rig("space-wind", { sleep: quick });
  a.state.docs = [WIND_OK[0], { hang: true }];
  assert.equal((await a.refresh()).ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(await a.data())), { t: "2026-12-24T04:48:00Z", speed_kms: 563, bt_nt: null, bz_nt: null });
  const b = rig("space-wind", { sleep: quick });
  b.state.docs = [{ hang: true }, WIND_OK[1]];
  assert.deepEqual(await b.refresh(), { ok: false, reason: "timeout" });
});

test("13a: the validator: optional is only true, never on the first part, never with a required output", () => {
  const lists = new Map(Object.entries(files.lists));
  const ok = (s) => validateSource(s, { lists });
  assert.equal(ok(structuredClone(files.sources["space-wind"])).ok, true);
  const mk = (f) => { const s = structuredClone(files.sources["space-wind"]); f(s); return ok(s); };
  assert.match(mk((s) => (s.upstream[1].optional = false)).problems.join("|"), /optional is only ever true/);
  assert.match(mk((s) => (s.upstream[0].optional = true)).problems.join("|"), /first part cannot be optional/);
  assert.match(mk((s) => (s.upstream[1].pick.bt_nt.required = true)).problems.join("|"), /optional part cannot have a required/);
  const single = structuredClone(files.sources["space-kp"]);
  single.upstream[0].optional = true;
  assert.equal(ok(single).ok, false);
});

// ------------------------------------------------------------------ 13b/13e: river-now on the new API

test("13e: river-now asks the keyless Water Data API; every gauge builds a USGS-<site> URL on that host", () => {
  const s = catalog.sources.get("river-now");
  assert.deepEqual(s.parts[0].hosts, ["api.waterdata.usgs.gov"]);
  assert.equal(s.key, null);
  const gauges = catalog.lists.get("gauges").items;
  assert.equal(gauges.length, 28);
  for (const g of gauges) {
    const p = canonicalParams(s, catalog, { site: g.id });
    assert.equal(p.ok, true);
    assert.equal(
      buildUrl(s.parts[0], p.values, makeMacros(1_800_000_000)),
      `https://api.waterdata.usgs.gov/ogcapi/v1/collections/latest-continuous/items?monitoring_location_id=USGS-${g.id}&parameter_code=00060,00065&f=json&limit=10`,
    );
  }
  assert.ok(!JSON.stringify(s).includes("waterservices.usgs.gov"), "the legacy host is gone");
});

test("13b/13e: river-now reads values by parameter code, whatever the order; null for a missing series", () => {
  const f = (a, b) => ({ features: [a, b].filter(Boolean).map(([code, value]) => ({ properties: { parameter_code: code, value, time: "2026-12-24T06:00:00+00:00" } })) });
  const run = (doc) => pickDocument(compilePick(catalog.sources.get("river-now").parts[0].pick), doc);
  assert.deepEqual({ ...run(f(["00060", "10"], ["00065", "2"])).value }, { t: "2026-12-24T06:00:00Z", flow_cfs: 10, flow_t: "2026-12-24T06:00:00Z", stage_ft: 2, stage_t: "2026-12-24T06:00:00Z" });
  assert.deepEqual({ ...run(f(["00065", "2"], ["00060", "10"])).value }, { t: "2026-12-24T06:00:00Z", flow_cfs: 10, flow_t: "2026-12-24T06:00:00Z", stage_ft: 2, stage_t: "2026-12-24T06:00:00Z" });
  assert.deepEqual({ ...run(f(["00065", "2"])).value }, { t: "2026-12-24T06:00:00Z", flow_cfs: null, flow_t: null, stage_ft: 2, stage_t: "2026-12-24T06:00:00Z" });
  assert.deepEqual({ ...run(f(["00060", "ice"], ["00065", "2"])).value }, { t: "2026-12-24T06:00:00Z", flow_cfs: null, flow_t: "2026-12-24T06:00:00Z", stage_ft: 2, stage_t: "2026-12-24T06:00:00Z" });
});

test("11: tides-next asks 72 hours from the start of today (UTC) and the limit holds them all", () => {
  const s = catalog.sources.get("tides-next");
  assert.match(s.parts[0].url, /&begin_date=\{today_utc\}&range=72$/);
  assert.equal(s.parts[0].pick.events.required, true);
  // 4 turns a day at most (two highs, two lows) over 72 h plus the partial day: far below the limit
  assert.ok(s.parts[0].pick.events.limit >= 4 * 4);
  assert.ok(fixture("tides-next").predictions.length <= s.parts[0].pick.events.limit);
});

// ------------------------------------------------------------------ finding 9: the schema and the files agree

const SUBSET = new Set(["$schema", "$id", "$defs", "$ref", "title", "description", "type", "const", "enum", "required", "properties", "additionalProperties", "propertyNames", "items", "minItems", "maxItems", "uniqueItems", "minLength", "maxLength", "pattern", "minimum", "maximum", "exclusiveMinimum", "minProperties", "maxProperties", "oneOf", "format"]);
function check(schema, v, root, at = "$") {
  const out = [];
  const bad = (m) => out.push(`${at}: ${m}`);
  for (const k of Object.keys(schema)) if (!SUBSET.has(k)) throw new Error(`schema keyword ${k} is outside the subset the checker knows`);
  if (schema.$ref !== undefined) {
    const target = schema.$ref.split("/").slice(1).reduce((o, k) => o[k], root);
    return check(target, v, root, at);
  }
  if (schema.oneOf) {
    const n = schema.oneOf.filter((s) => check(s, v, root, at).length === 0).length;
    if (n !== 1) bad(`matches ${n} of oneOf`);
    return out;
  }
  const isT = (t) => (t === "object" ? v !== null && typeof v === "object" && !Array.isArray(v) : t === "array" ? Array.isArray(v) : t === "integer" ? Number.isInteger(v) : t === "number" ? typeof v === "number" : t === "null" ? v === null : t === "boolean" ? typeof v === "boolean" : typeof v === t);
  if (schema.type !== undefined && ![].concat(schema.type).some(isT)) return [`${at}: wrong type`];
  if ("const" in schema && JSON.stringify(v) !== JSON.stringify(schema.const)) bad("const");
  if (schema.enum && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(v))) bad("enum");
  if (typeof v === "string") {
    if (schema.minLength !== undefined && v.length < schema.minLength) bad("minLength");
    if (schema.maxLength !== undefined && v.length > schema.maxLength) bad("maxLength");
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(v)) bad(`pattern ${schema.pattern}`);
    if (schema.format === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(v)) bad("date");
  }
  if (typeof v === "number") {
    if (schema.minimum !== undefined && v < schema.minimum) bad("minimum");
    if (schema.maximum !== undefined && v > schema.maximum) bad("maximum");
    if (schema.exclusiveMinimum !== undefined && v <= schema.exclusiveMinimum) bad("exclusiveMinimum");
  }
  if (Array.isArray(v)) {
    if (schema.minItems !== undefined && v.length < schema.minItems) bad("minItems");
    if (schema.maxItems !== undefined && v.length > schema.maxItems) bad("maxItems");
    if (schema.uniqueItems && new Set(v.map((x) => JSON.stringify(x))).size !== v.length) bad("uniqueItems");
    if (schema.items) v.forEach((x, i) => out.push(...check(schema.items, x, root, `${at}[${i}]`)));
  }
  if (v !== null && typeof v === "object" && !Array.isArray(v)) {
    const keys = Object.keys(v);
    for (const r of schema.required ?? []) if (!keys.includes(r)) bad(`missing ${r}`);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) bad("minProperties");
    if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) bad("maxProperties");
    for (const k of keys) {
      if (schema.propertyNames && check(schema.propertyNames, k, root, `${at}.${k}(name)`).length) bad(`property name ${k}`);
      if (schema.properties && Object.hasOwn(schema.properties, k)) out.push(...check(schema.properties[k], v[k], root, `${at}.${k}`));
      else if (schema.additionalProperties === false) bad(`unexpected ${k}`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === "object") out.push(...check(schema.additionalProperties, v[k], root, `${at}.${k}`));
    }
  }
  return out;
}

const schema = JSON.parse(readFileSync(`${dir}/source.schema.json`, "utf8"));

test("9: every source file passes the schema AND the hand validator", () => {
  const lists = new Map(Object.entries(files.lists));
  for (const [id, json] of Object.entries(files.sources)) {
    assert.deepEqual(check(schema, json, schema), [], `${id} against the schema`);
    assert.deepEqual(validateSource(json, { lists }).problems, [], `${id} against the validator`);
  }
});

test("9: every list file passes the schema's list definition AND the hand validator", () => {
  for (const [name, json] of Object.entries(files.lists)) {
    assert.deepEqual(check(schema.$defs.list, json, schema), [], `${name} against the schema`);
    assert.deepEqual(validateList(json).problems, [], `${name} against the validator`);
  }
});

test("9: the schema refuses what the validator refuses (a few samples), so the two are not both empty", () => {
  const bad = (f) => { const s = structuredClone(files.sources["river-now"]); f(s); return check(schema, s, schema).length > 0; };
  assert.equal(bad(() => {}), false);
  assert.equal(bad((s) => (s.licence.redistribute = false)), true);
  assert.equal(bad((s) => (s.key = "k")), true);
  assert.equal(bad((s) => (s.upstream[0].optional = false)), true);
  assert.equal(bad((s) => (s.pick.t.required = false)), true);
  assert.equal(bad((s) => (s.pick.flow_cfs.transforms.push({ null_if: "x" }))), true);
  assert.equal(bad((s) => (s.pick.flow_cfs.transforms.push("rm_rf"))), true);
  assert.equal(bad((s) => (s.limits.timeout_s = 9)), true);
  assert.equal(bad((s) => (s.surprise = 1)), true);
});

test("9: the schema's transform names are exactly the validator's TRANSFORMS", () => {
  const names = [];
  for (const t of schema.$defs.transform.oneOf) {
    if (t.enum) names.push(...t.enum);
    else names.push(...t.required);
  }
  assert.deepEqual([...names].sort(), [...TRANSFORMS].sort());
});

// ------------------------------------------------------------------ finding 3: stale-if-error=0 on every 200

test("3: every 200 the gate sends (fresh, stale, ok:false, list) says stale-if-error=0; errors are no-store", async () => {
  const w = world();
  await w.setRow({ age: 10 });
  const fresh = await w.gate.handle(req());
  await w.setRow({ age: 500 });
  const stale = await w.gate.handle(req());
  await w.setRow({ age: 99999 });
  const gone = await w.gate.handle(req());
  const none = await w.gate.handle(req({ source: "space-kp" }));
  const list = await w.gate.handle(req({ source: "stations" }));
  for (const r of [fresh, stale, gone, none, list]) {
    assert.equal(r.status, 200);
    assert.match(r.headers["cache-control"], /^public, max-age=\d+, stale-if-error=0$/);
  }
  assert.equal(bodyOf(none).ok, false);
  const e = await w.gate.handle(req({ source: "nope" }));
  assert.equal(e.status, 404);
  assert.equal(e.headers["cache-control"], "no-store");
});

// ------------------------------------------------------------------ finding 4: the member reserve follows the row

test("4: the invoke carries member:true when the row was read by a member app in the last hour, whoever asks", async () => {
  const cases = [
    // [manifest uses, member_at offset (s before now) or null, expected member flag]
    [["data.quakes"], null, false],
    [["data.quakes"], 100, true],
    [["data.quakes"], 3599, true],
    [["data.quakes"], 3601, false],
    [["data.quakes", "auth"], null, true],
    [["data.quakes", "auth"], 5000, true],
  ];
  for (const [uses, off, want] of cases) {
    const w = world({ manifests: { [APP]: uses } });
    await w.setRow({ age: 500, ...(off === null ? {} : { member_at: w.clock.now() - off }) });
    const r = await w.gate.handle(req());
    assert.equal(bodyOf(r).stale, true);
    assert.equal(w.invokes.length, 1, JSON.stringify(uses));
    assert.equal(w.invokes[0].member, want, `${JSON.stringify(uses)} member_at ${off}`);
  }
});

test("4: a public app cannot make a member-read row lose the reserve, and cannot stamp member_at itself", async () => {
  const w = world({ manifests: { [APP]: ["data.quakes"] } });
  await w.setRow({ age: 500, member_at: w.clock.now() - 60 });
  await w.gate.handle(req());
  assert.equal(w.invokes[0].member, true);
  const { rowPk, rowSk } = await import("../src/cachedb.mjs");
  assert.equal((await w.db.get(rowPk("quakes"), rowSk("min=2.5&window=day"))).member_at, w.clock.now() - 60, "unchanged");
});

test("4: a row with no row yet and an app with login: the member flag is sent, and member_at is stamped after the fetch", async () => {
  const lambda = async (p) => {
    await writeRow(w.db, "quakes", "min=2.5&window=day", { data: { events: [] }, fetched_at: w.clock.now(), expires_at: w.clock.now() + 99999 });
    return { ok: true, fetched_at: w.clock.now() };
  };
  const w = world({ manifests: { [APP]: ["data.quakes", "auth"] }, lambda });
  const r = await w.gate.handle(req());
  assert.equal(bodyOf(r).ok, true);
  assert.equal(w.invokes[0].member, true);
  const { rowPk, rowSk } = await import("../src/cachedb.mjs");
  const row = await w.db.get(rowPk("quakes"), rowSk("min=2.5&window=day"));
  assert.equal(row.member_at, w.clock.now(), "a first fetch for a member is a member read");
});

// ------------------------------------------------------------------ the gate's answers, literal

test("8: the sentences and numbers of the three kinds of answer (literal)", async () => {
  const w = world();
  // nothing yet and a fetcher that does nothing: first-ever ok:false is stale with no age
  const none = bodyOf(await w.gate.handle(req()));
  assert.deepEqual(
    { ok: none.ok, stale: none.stale, fetched_at: none.fetched_at, age_s: none.age_s, next_check_s: none.next_check_s, data: none.data },
    { ok: false, stale: true, fetched_at: null, age_s: null, next_check_s: 15, data: null },
  );
  // a stale row
  w.vt.ms += 20_000;
  await w.setRow({ age: 500, data: { events: [{ id: "a" }] } });
  const s2 = bodyOf(await w.gate.handle(req()));
  assert.deepEqual({ ok: s2.ok, stale: s2.stale, age_s: s2.age_s, next_check_s: s2.next_check_s }, { ok: true, stale: true, age_s: 500, next_check_s: 15 });
  // past max_stale
  w.vt.ms += 20_000;
  await w.setRow({ age: 3700 });
  const g = bodyOf(await w.gate.handle(req()));
  assert.deepEqual({ ok: g.ok, stale: g.stale, age_s: g.age_s, next_check_s: g.next_check_s, data: g.data }, { ok: false, stale: true, age_s: 3700, next_check_s: 15, data: null });
});

test("8: a header-less request cannot name its app in the query (?app= is never read)", async () => {
  const w = world();
  await w.setRow({ age: 10 });
  const r = req({ query: `app=${APP}`, rawQuery: `app=${APP}` });
  delete r.headers["x-akmon-app"];
  const res = await w.gate.handle(r);
  assert.equal(res.status, 403);
  assert.deepEqual(bodyOf(res), { error: "data not enabled" });
  assert.equal(w.invokes.length, 0);
  const r2 = req({ query: "min=2.5", headers: { "x-akmon-app": "not a name!" } });
  assert.equal((await w.gate.handle(r2)).status, 403);
});

test("8: a pattern param longer than its max_len is refused even when the pattern matches", () => {
  const cat = mini();
  const src = { ...cat.sources.get("quakes"), params: { code: { pattern: "^[a-z]+$", max_len: 4 } } };
  assert.equal(canonicalParams(src, cat, { code: "abcd" }).ok, true);
  assert.equal(canonicalParams(src, cat, { code: "abcde" }).ok, false);
  assert.equal(canonicalParams(src, cat, { code: "abcdefghijkl" }).ok, false);
});

// ------------------------------------------------------------------ finding 12: outcomes

test("12: outcomes: refused before a token, failed after one, fetched on success; lock_not_freed is its own", async () => {
  const cat = mini();
  const mk = (script) => {
    const { db, clock } = newDb(mkClock());
    const logs = [];
    const f = createFetcher({ catalog: cat, db, clock, safeFetch: script ?? (async () => ({ ok: true, json: { features: [{ id: "a", properties: { mag: 1 } }] }, bytes: 1, contentType: "application/json" })), log: (l) => logs.push(l) });
    return { db, clock, logs, f };
  };
  const Q = "min=2.5&window=day";
  const last = (h) => h.logs.at(-1);
  // fetched
  let h = mk();
  await h.f.refresh({ source: "quakes", params: Q, member: false });
  assert.equal(last(h).outcome, "fetched");
  // not_listed, bad_params
  h = mk();
  await h.f.refresh({ source: "nope", params: "", member: false });
  assert.deepEqual([last(h).outcome, last(h).reason], ["refused", "not_listed"]);
  await h.f.refresh({ source: "quakes", params: "window=decade", member: false });
  assert.deepEqual([last(h).outcome, last(h).reason], ["refused", "bad_params"]);
  // lock_held
  h = mk();
  await takeLock(h.db, h.clock, "quakes", Q);
  await h.f.refresh({ source: "quakes", params: Q, member: false });
  assert.deepEqual([last(h).outcome, last(h).reason], ["refused", "lock_held"]);
  // too_soon
  h = mk();
  await h.f.refresh({ source: "quakes", params: Q, member: false });
  h.clock.advance(5);
  await h.f.refresh({ source: "quakes", params: Q, member: false });
  assert.deepEqual([last(h).outcome, last(h).reason], ["refused", "too_soon"]);
  // no_budget (the per-source cap of 2 a minute is spent)
  h = mk();
  assert.equal(await takeFetchToken(h.db, h.clock, { source: "quakes", member: true }), true);
  assert.equal(await takeFetchToken(h.db, h.clock, { source: "quakes", member: true }), true);
  await h.f.refresh({ source: "quakes", params: Q, member: true });
  assert.deepEqual([last(h).outcome, last(h).reason], ["refused", "no_budget"]);
  // no_variant_room (3 variants live for quakes in the mini catalog)
  h = mk();
  for (const c of ["min=2.5&window=hour", "min=2.5&window=week", "min=4.5&window=day"]) await writeRow(h.db, "quakes", c, { data: {}, fetched_at: h.clock.now(), expires_at: h.clock.now() + 9999 });
  await h.f.refresh({ source: "quakes", params: Q, member: false });
  assert.deepEqual([last(h).outcome, last(h).reason], ["refused", "no_variant_room"]);
  // failed: a token was spent
  h = mk(async () => ({ ok: false, reason: "status" }));
  await h.f.refresh({ source: "quakes", params: Q, member: false });
  assert.deepEqual([last(h).outcome, last(h).reason], ["failed", "status"]);
  h = mk(async () => ({ ok: true, json: { nothing: 1 }, bytes: 1, contentType: "application/json" }));
  await h.f.refresh({ source: "quakes", params: Q, member: false });
  assert.deepEqual([last(h).outcome, last(h).reason], ["failed", "no_match"]);
});

test("12: the three outcomes pass the log module untouched, and the filters can tell them apart", () => {
  const lines = [];
  const orig = console.log;
  console.log = (l) => lines.push(JSON.parse(l));
  try {
    for (const outcome of ["fetched", "failed", "refused", "lock_not_freed"]) realLog({ call: "data fetch", outcome, source: "quakes" });
  } finally {
    console.log = orig;
  }
  assert.deepEqual(lines.map((l) => l.outcome), ["fetched", "failed", "refused", "lock_not_freed"]);
  // the planned metric filter `?"fetched" ?"failed"` counts attempts: neither refused nor lock_not_freed contains either word
  for (const o of ["refused", "lock_not_freed"]) assert.ok(!/fetched|failed/.test(o), o);
});

test("river-now: each reading carries its own time (a stale series never lends its time to the other)", () => {
  const run = (doc) => pickDocument(compilePick(catalog.sources.get("river-now").parts[0].pick), doc).value;
  const feat = (code, time, value = "1") => ({ properties: { parameter_code: code, value, time } });
  const v = run({ features: [feat("00060", "2019-01-01T00:00:00+00:00", "7"), feat("00065", "2026-12-24T07:00:00+00:00", "2")] });
  assert.equal(v.t, "2019-01-01T00:00:00Z", "t is only the first feature's time");
  assert.equal(v.flow_t, "2019-01-01T00:00:00Z");
  assert.equal(v.stage_t, "2026-12-24T07:00:00Z");
  const w = run({ features: [feat("00065", "2026-12-24T07:00:00+00:00", "2"), feat("00060", "2019-01-01T00:00:00+00:00", "7")] });
  assert.equal(w.t, "2026-12-24T07:00:00Z");
  assert.equal(w.flow_t, "2019-01-01T00:00:00Z");
  assert.equal(w.stage_t, "2026-12-24T07:00:00Z");
});

test("13b: river-now t is the first reading time found, flow or stage, whichever series is there", () => {
  const run = (doc) => pickDocument(compilePick(catalog.sources.get("river-now").parts[0].pick), doc).value;
  const feat = (code, time) => ({ properties: { parameter_code: code, value: "1", time } });
  assert.equal(run({ features: [feat("00060", "2026-12-24T06:00:00+00:00"), feat("00065", "2026-12-24T07:00:00+00:00")] }).t, "2026-12-24T06:00:00Z");
  assert.equal(run({ features: [feat("00065", "2026-12-24T07:00:00+00:00"), feat("00060", "2026-12-24T06:00:00+00:00")] }).t, "2026-12-24T07:00:00Z");
  assert.equal(run({ features: [feat("00065", "2026-12-24T07:00:00+00:00")] }).t, "2026-12-24T07:00:00Z");
  assert.equal(run({ features: [{ properties: { parameter_code: "00060", value: "1" } }, feat("00065", "2026-12-24T07:00:00+00:00")] }).t, "2026-12-24T07:00:00Z", "a series with no time is skipped");
});

// ------------------------------------------------------------------ round 3: a failed optional part leaves a trace

test("r3-4: a failed optional part puts its fixed failure code as reason on the fetched line", async () => {
  const a = rig("space-wind");
  a.state.docs = [WIND_OK[0], { fail: "status" }];
  assert.equal((await a.refresh()).ok, true);
  const line = a.logs.at(-1);
  assert.equal(line.outcome, "fetched");
  assert.equal(line.reason, "status");
  const b = rig("space-wind");
  b.state.docs = [WIND_OK[0], WIND_OK[1]];
  await b.refresh();
  assert.equal(b.logs.at(-1).outcome, "fetched");
  assert.equal(Object.hasOwn(b.logs.at(-1), "reason"), false, "no reason when every part worked");
  const quick = () => new Promise((res) => setImmediate(res));
  const c = rig("space-wind", { sleep: quick });
  c.state.docs = [WIND_OK[0], { hang: true }];
  await c.refresh();
  assert.equal(c.logs.at(-1).reason, "timeout", "an optional part still running at the deadline");
});
