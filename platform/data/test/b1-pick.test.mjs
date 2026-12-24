import { test } from "node:test";
import assert from "node:assert/strict";
import { compilePick, pickDocument, mergeParts } from "../src/pick.mjs";

const S = (from, max_len = 50, extra = {}) => ({ from, type: "string", max_len, ...extra });
const run = (spec, doc) => pickDocument(compilePick(spec), doc);
const val = (spec, doc) => {
  const r = run(spec, doc);
  assert.equal(r.ok, true);
  return r.value;
};
const one = (leaf, doc) => {
  const r = run({ x: leaf }, doc);
  return r.ok ? r.value.x : null;
};

test("quakes example from the plan", () => {
  const spec = { events: { from: "features[*]", limit: 2, fields: {
    id: S("id", 24), mag: { from: "properties.mag", type: "number" }, place: S("properties.place", 120),
    t_ms: { from: "properties.time", type: "integer" }, lon: { from: "geometry.coordinates[0]", type: "number" },
    lat: { from: "geometry.coordinates[1]", type: "number" }, depth_km: { from: "geometry.coordinates[2]", type: "number" } } } };
  const doc = { features: [1, 2, 3].map((n) => ({ id: "nn" + n, extra: "x", properties: { mag: 3.17, place: "18 km SE", time: 1798078609318 }, geometry: { coordinates: [-119.1, 39.2, 5.5] } })) };
  const v = val(spec, doc);
  assert.equal(v.events.length, 2);
  assert.deepEqual({ ...v.events[0] }, { id: "nn1", mag: 3.17, place: "18 km SE", t_ms: 1798078609318, lon: -119.1, lat: 39.2, depth_km: 5.5 });
  assert.equal(Object.getPrototypeOf(v), null);
  assert.equal(Object.getPrototypeOf(v.events[0]), null);
  assert.deepEqual(Object.keys(v), ["events"]);
});

test("tides-now: group from metadata, time and to_number", () => {
  const spec = {
    station: { from: "metadata", fields: { id: S("id", 16), name: S("name", 60), lat: { from: "lat", type: "number", transforms: ["to_number"] }, lon: { from: "lon", type: "number", transforms: ["to_number"] } } },
    t: { from: "data[0].t", type: "time", transforms: ["to_iso_time"] },
    level_m: { from: "data[0].v", type: "number", transforms: ["to_number"] },
  };
  const v = val(spec, { metadata: { id: "9414290", name: "San Francisco", lat: "37.8063", lon: "-122.4659" }, data: [{ t: "2026-12-24 02:18", v: "-0.29", s: "0.047" }] });
  assert.deepEqual({ ...v.station }, { id: "9414290", name: "San Francisco", lat: 37.8063, lon: -122.4659 });
  assert.equal(v.t, "2026-12-24T02:18:00Z");
  assert.equal(v.level_m, -0.29);
});

test("tides-next: list with map", () => {
  const spec = { events: { from: "predictions[*]", limit: 40, fields: { t: { from: "t", type: "time", transforms: ["to_iso_time"] }, v: { from: "v", type: "number", transforms: ["to_number"] }, kind: S("type", 8, { transforms: [{ map: { H: "high", L: "low" } }] }) } } };
  const v = val(spec, { predictions: [{ t: "2026-12-24 04:10", v: "1.5", type: "H" }, { t: "2026-12-24 10:10", v: "-0.1", type: "L" }, { t: "2026-12-24 16:10", v: "1.0", type: "X" }] });
  assert.deepEqual(v.events.map((e) => e.kind), ["high", "low", null]);
  assert.equal(v.events[1].v, -0.1);
});

test("space-kp: last of a wildcard series; space-wind merge", () => {
  const kp = { kp_now: { from: "[*].kp_index", type: "number", transforms: ["last"] } };
  assert.equal(val(kp, [{ kp_index: 1 }, { kp_index: 2 }, { time_tag: "x" }]).kp_now, 2);
  const a = val({ speed: { from: "[0].proton_speed", type: "number" } }, [{ proton_speed: 528 }]);
  const b = val({ bz: { from: "[0].bz_gsm", type: "number" } }, [{ bz_gsm: -3.2 }]);
  assert.deepEqual({ ...mergeParts([a, b]) }, { speed: 528, bz: -3.2 });
  assert.throws(() => mergeParts([a, a]), /collide/);
  assert.throws(() => mergeParts([a, null]), /bad part/);
  assert.throws(() => mergeParts("x"), /bad parts/);
  assert.equal(Object.getPrototypeOf(mergeParts([a])), null);
});

test("river-now: find on variable code, then last of series", () => {
  const spec = { flow: { from: "value.timeSeries", type: "number", transforms: [
    { find: { path: "variable.variableCode[0].value", equals: "00060" } }, { get: "values[0].value" }, "last", { get: "value" }, "to_number"] } };
  const doc = { value: { timeSeries: [
    { variable: { variableCode: [{ value: "00065" }] }, values: [{ value: [{ value: "9.18" }] }] },
    { variable: { variableCode: [{ value: "00060" }] }, values: [{ value: [{ value: "1.0" }, { value: "123" }] }] }] } };
  assert.equal(val(spec, doc).flow, 123);
  const none = JSON.parse(JSON.stringify(doc));
  none.value.timeSeries[1].variable.variableCode[0].value = "x";
  assert.equal(run(spec, none).ok, false);
});

test("no_match rules", () => {
  const spec = { events: { from: "features[*]", limit: 5, fields: { id: S("id") } }, n: { from: "count", type: "integer" } };
  assert.deepEqual(run(spec, {}), { ok: false, reason: "no_match" });
  assert.deepEqual(run(spec, []), { ok: false, reason: "no_match" });
  assert.equal(run(spec, null).ok, false);
  assert.equal(run(spec, "str").ok, false);
  assert.equal(run(spec, 5).ok, false);
  const r = run(spec, { features: [] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.value.events, []);
  assert.equal(r.value.n, null);
  assert.equal(run(spec, { features: {} }).ok, false); // [*] over an object
  assert.equal(run(spec, { features: "abc" }).ok, false);
  assert.equal(run(spec, { count: 3 }).ok, true);
  // a group with no non-null leaf does not match
  assert.equal(run({ g: { from: "m", fields: { a: S("a") } } }, { m: {} }).ok, false);
  assert.equal(run({ g: { from: "m", fields: { a: S("a") } } }, { m: [] }).ok, false);
  assert.equal(run({ g: { from: "m", fields: { a: S("a") } } }, { m: { a: "x" } }).ok, true);
});

test("types: strict, no silent coercion", () => {
  assert.equal(one(S("a"), { a: 5 }), null);
  assert.equal(one({ from: "a", type: "number" }, { a: "5" }), null);
  assert.equal(one({ from: "a", type: "number" }, { a: 5 }), 5);
  assert.equal(one({ from: "a", type: "integer" }, { a: 5.5 }), null);
  assert.equal(one({ from: "a", type: "integer" }, { a: 2 ** 53 }), null);
  assert.equal(one({ from: "a", type: "integer" }, { a: 2 ** 53 - 1 }), 2 ** 53 - 1);
  assert.equal(one({ from: "a", type: "bool" }, { a: true }), true);
  assert.equal(one({ from: "a", type: "bool" }, { a: 1 }), null);
  assert.equal(one({ from: "a", type: "bool" }, { a: "true" }), null);
  assert.equal(one({ from: "a", type: "number" }, { a: null }), null);
  assert.equal(one({ from: "a", type: "number" }, { a: { b: 1 } }), null);
  assert.equal(one({ from: "a", type: "number" }, { a: [1] }), null);
  assert.equal(one({ from: "a", type: "number" }, { a: 1e308 }), 1e308);
  assert.equal(one({ from: "a", type: "number" }, JSON.parse('{"a":1e999}')), null); // Infinity
  assert.ok(Object.is(one({ from: "a", type: "number" }, JSON.parse('{"a":-0}')), 0));
  assert.ok(Object.is(one({ from: "a", type: "integer" }, JSON.parse('{"a":-0}')), 0));
  // time must already be canonical
  assert.equal(one({ from: "a", type: "time" }, { a: "2026-12-24T02:18:00Z" }), "2026-12-24T02:18:00Z");
  assert.equal(one({ from: "a", type: "time" }, { a: "2026-12-24 02:18" }), null);
  assert.equal(one({ from: "a", type: "time" }, { a: "2026-02-30T02:18:00Z" }), null);
});

test("strings: strip, cut by code points, lone surrogates", () => {
  const f = S("a", 5);
  assert.equal(one(f, { a: "a\u0000b\u001fc\u007fd\u0085e" }), "abcde");
  assert.equal(one(f, { a: "\u202Eevil\u202C\u2066x\u2069\uFEFF" }), "evilx");
  assert.equal(one(f, { a: "abcdefghij" }), "abcde");
  assert.equal(one(f, { a: "😀😀😀😀😀😀😀" }), "😀😀😀😀😀");
  assert.equal(one(f, { a: "ab😀" }), "ab😀");
  assert.equal(one(f, { a: "ab\ud800" }), null);
  assert.equal(one(f, { a: "\udc00ab" }), null);
  assert.equal(one(f, JSON.parse('{"a":"ab\\ud800"}')), null);
  assert.equal(one(f, { a: "" }), "");
  assert.equal(one(S("a", 10), { a: "x".repeat(5e6) }), "x".repeat(10));
  assert.equal(one(S("a", 3), { a: "\u0000".repeat(1e5) + "abcd" }), "abc");
});

test("transforms: to_number, scale, round, map, first/last", () => {
  const n = (transforms, a) => one({ from: "a", type: "number", transforms }, { a });
  for (const ok of ["1", "-1", "0.5", "-0.25", "123456.789"]) assert.equal(n(["to_number"], ok), Number(ok));
  for (const nope of ["", " 1", "1 ", "1e3", "0x10", "Infinity", "NaN", "+1", ".5", "5.", "1,5", "--1", "1_0", "\u0661", "1\n", "-"]) assert.equal(n(["to_number"], nope), null, nope);
  assert.equal(n(["to_number"], "9".repeat(400)), null);
  assert.equal(n(["to_number"], true), null);
  assert.equal(n([{ scale: 0.01 }], 101300), 1013);
  assert.equal(n([{ scale: 1e308 }], 1e10), null);
  assert.equal(n([{ scale: 2 }], "5"), null);
  assert.equal(n([{ round: 2 }], 1.23456), 1.23);
  assert.equal(n([{ round: 0 }], 2.5), 3);
  assert.equal(n([{ round: 3 }], 1e20), null);
  assert.equal(n(["to_number", { scale: 0.01 }, { round: 1 }], "1013.26"), 10.1);
  assert.equal(n([{ map: { a: 1, b: 2 } }], "b"), 2);
  assert.equal(n([{ map: { a: 1 } }], "zzz"), null);
  assert.equal(n([{ map: { a: 1 } }], "constructor"), null);
  assert.equal(n([{ map: { a: 1 } }], "__proto__"), null);
  assert.equal(n(["first"], [4, 5]), 4);
  assert.equal(n(["last"], [4, 5]), 5);
  assert.equal(n(["last"], []), null);
  assert.equal(n(["last"], 5), null);
  assert.equal(n(["first", "first"], [[7]]), 7);
  assert.equal(n(["to_number", "nope"].slice(0, 1), "1"), 1);
});

test("to_iso_time forms and ranges", () => {
  const t = (a) => one({ from: "a", type: "time", transforms: ["to_iso_time"] }, { a });
  assert.equal(t(1798078609318), "2026-12-24T02:16:49Z");
  assert.equal(t("2026-12-24 02:18"), "2026-12-24T02:18:00Z");
  assert.equal(t("2026-12-24T02:18:00Z"), "2026-12-24T02:18:00Z");
  assert.equal(t("2026-12-24T02:18Z"), "2026-12-24T02:18:00Z");
  assert.equal(t("2026-12-24T02:18:30.123Z"), "2026-12-24T02:18:30Z");
  assert.equal(t("2026-12-23T17:00:00.000-08:00"), "2026-12-24T01:00:00Z");
  assert.equal(t("2026-12-24T05:30:00+05:30"), "2026-12-24T00:00:00Z");
  assert.equal(t("2026-12-31T23:30:00-01:00"), "2027-01-01T00:30:00Z");
  assert.equal(t("2024-02-29 12:00"), "2024-02-29T12:00:00Z");
  for (const bad of [1.5, 0, -1, 4102444800000, 946684799999, NaN, "2026-02-29 12:00", "2026-13-01 00:00", "2026-12-24 24:00", "2026-12-24 02:18:00",
    "2026-12-24T02:18:00", "2026-12-24T02:18:60Z", "2026-12-24T02:18:00+24:00", "2026-12-24T02:18:00+00:60", "2026-12-24t02:18:00z", " 2026-12-24 02:18",
    "2026-12-24 02:18 ", "1999-12-31 23:59", "2100-01-01 00:00", "0050-01-01 00:00", "12/24/2026", "tomorrow", "", true, null, [1], {}]) {
    assert.equal(t(bad), null, String(bad));
  }
  assert.equal(t(946684800000), "2000-01-01T00:00:00Z");
  assert.equal(t("2099-12-31 23:59"), "2099-12-31T23:59:00Z");
});

test("paths: negative index, leading index, $, own properties only", () => {
  const n = (from, doc) => one({ from, type: "number" }, doc);
  assert.equal(n("a[-1]", { a: [1, 2, 3] }), 3);
  assert.equal(n("a[-3]", { a: [1, 2, 3] }), 1);
  assert.equal(n("a[-4]", { a: [1, 2, 3] }), null);
  assert.equal(n("a[3]", { a: [1, 2, 3] }), null);
  assert.equal(n("[1]", [1, 2]), 2);
  assert.equal(n("a[0][1]", { a: [[1, 2]] }), 2);
  assert.equal(n("a.b", { a: [1] }), null); // key on an array
  assert.equal(n("a[0]", { a: { 0: 1 } }), null); // index on an object
  assert.equal(n("$", 5), null);
  assert.equal(n("a@b-c_d", { "a@b-c_d": 4 }), 4);
  // inherited properties are never followed (also on documents built by hand)
  assert.equal(one(S("toString"), {}), null);
  assert.equal(one(S("length"), []), null);
  assert.equal(n("a.length", { a: [1] }), null);
  assert.equal(one(S("a"), Object.create({ a: "inherited" })), null);
  // proto-named keys in the DOCUMENT are only data and never reachable
  const evil = JSON.parse('{"__proto__":{"polluted":"x"},"constructor":{"prototype":{"y":"z"}},"a":"ok"}');
  assert.equal(val({ a: S("a") }, evil).a, "ok");
  assert.equal(({}).polluted, undefined);
  const o = val({ a: S("a") }, evil);
  assert.equal(o.polluted, undefined);
});

test("compile refuses bad specs with fixed text", () => {
  const bads = [
    null, [], "x", {}, { x: null }, { x: [] }, { x: {} }, { x: { from: "a" } }, { x: { from: "a", type: "date" } },
    { x: { from: "a", type: "string" } }, { x: { from: "a", type: "string", max_len: 0 } }, { x: { from: "a", type: "string", max_len: 1001 } },
    { x: { from: "a", type: "string", max_len: 1.5 } }, { x: { from: "a", type: "number", max_len: 5 } },
    { x: { from: "a", type: "number", extra: 1 } }, { x: { from: "__proto__", type: "number" } }, { x: { from: "a.constructor", type: "number" } },
    { x: { from: "a.prototype.b", type: "number" } }, { x: { from: "a[__proto__]", type: "number" } }, { x: { from: "", type: "number" } },
    { x: { from: ".a", type: "number" } }, { x: { from: "a.", type: "number" } }, { x: { from: "a..b", type: "number" } },
    { x: { from: "a b", type: "number" } }, { x: { from: "a/b", type: "number" } }, { x: { from: "a%2e", type: "number" } },
    { x: { from: "a[01]", type: "number" } }, { x: { from: "a[-0]", type: "number" } }, { x: { from: "a[]", type: "number" } },
    { x: { from: "a[1", type: "number" } }, { x: { from: "a[1]b", type: "number" } }, { x: { from: "a.[1]", type: "number" } },
    { x: { from: "a[*][*]", type: "number" } }, { x: { from: "$.a", type: "number" } }, { x: { from: "a".repeat(201), type: "number" } },
    { x: { from: "a.b.c.d.e.f.g.h.i.j.k.l.m", type: "number" } }, { x: { from: "a\n", type: "number" } }, { x: { from: 5, type: "number" } },
    { __proto__x: 1 }, { "bad key": { from: "a", type: "number" } }, { constructor: { from: "a", type: "number" } }, { "": { from: "a", type: "number" } },
    { x: { from: "a", type: "number", transforms: ["nope"] } }, { x: { from: "a", type: "number", transforms: [{ scale: "2" }] } },
    { x: { from: "a", type: "number", transforms: [{ scale: Infinity }] } }, { x: { from: "a", type: "number", transforms: [{ round: 7 }] } },
    { x: { from: "a", type: "number", transforms: [{ round: -1 }] } }, { x: { from: "a", type: "number", transforms: [{ map: {} }] } },
    { x: { from: "a", type: "number", transforms: [{ map: { a: {} } }] } }, { x: { from: "a", type: "number", transforms: [{ scale: 1, round: 1 }] } },
    { x: { from: "a", type: "number", transforms: "last" } }, { x: { from: "a", type: "number", transforms: new Array(9).fill("first") } },
    { x: { from: "a", type: "number", transforms: [{ find: { path: "a", equals: {} } }] } }, { x: { from: "a", type: "number", transforms: [{ find: { path: "a[*]", equals: 1 } }] } },
    { x: { from: "a", type: "number", transforms: [{ get: "a[*]" }] } }, { x: { from: "a", type: "number", transforms: [{ get: "$" }] } },
    { x: { from: "a", type: "number", transforms: [{ eval: "1" }] } }, { x: { from: "a", type: "number", transforms: [null] } },
    { x: { from: "a[*]", limit: 5, fields: { id: S("id") } , extra: 1 } }, { x: { from: "a[*]", limit: 0, fields: { id: S("id") } } },
    { x: { from: "a[*]", limit: 1001, fields: { id: S("id") } } }, { x: { from: "a[*]", fields: { id: S("id") }, limit: "5" } },
    { x: { from: "a", limit: 5, fields: { id: S("id") } } }, { x: { from: "a[*].b", limit: 5, fields: { id: S("id") } } },
    { x: { from: "a[*]", limit: 5, fields: {} } }, { x: { from: "a[*]", limit: 5, fields: { id: S("b[*]") } } },
    { x: { from: "a[*]", limit: 5, fields: { id: { from: "b", limit: 1, fields: { c: S("c") } } } } },
    { x: { from: "[0]", limit: 5, fields: { id: S("id") } } }, { x: { from: "a[*]", limit: 5 } },
    { x: { fields: { id: S("id") }, extra: 1 } }, { x: { from: "m[*]", fields: { id: S("id") } } },
    { x: { from: "m", fields: { __proto__: null } } },
    { x: { fields: { "a b": S("id") } } }, { x: { fields: { constructor: S("id") } } },
  ];
  for (const b of bads) {
    assert.throws(() => compilePick(b), (e) => e instanceof Error && /^pick spec: [a-z_ ]+$/.test(e.message), JSON.stringify(b));
  }
  // too many entries / leaves
  const big = {};
  for (let i = 0; i < 17; i++) big["k" + i] = { from: "a", type: "number" };
  assert.throws(() => compilePick(big), /pick spec/);
  const leaves = {};
  for (let i = 0; i < 32; i++) leaves["f" + i] = { from: "a", type: "number" };
  assert.throws(() => compilePick({ a: { fields: leaves }, b: { fields: leaves }, c: { fields: { z: { from: "q", type: "number" } } } }), /too many fields/);
  // JSON.parse'd specs with own __proto__ key
  assert.throws(() => compilePick(JSON.parse('{"__proto__":{"from":"a","type":"number"}}')), /pick spec/);
  // a getter-bearing/class spec is refused
  assert.throws(() => compilePick(new (class X { x = { from: "a", type: "number" }; })()), /pick spec/);
});

test("compiled form is frozen and independent of the spec after compile", () => {
  const spec = { x: { from: "a", type: "string", max_len: 3, transforms: [{ map: { a: "b" } }] } };
  const c = compilePick(spec);
  spec.x.from = "zzz";
  spec.x.transforms[0].map.a = "evil";
  assert.equal(pickDocument(c, { a: "a", zzz: "q" }).value.x, "b");
  assert.ok(Object.isFrozen(c));
});

test("bounded work: 1e6 elements with limit 100", () => {
  const arr = new Array(1e6);
  let touched = 0;
  for (let i = 0; i < arr.length; i++) arr[i] = { id: "x" };
  const spec = { events: { from: "a[*]", limit: 100, fields: { id: S("id") } } };
  const proxyish = { a: new Proxy(arr, { get(t, k, r) { if (typeof k === "string" && /^\d+$/.test(k)) touched++; return Reflect.get(t, k, r); } }) };
  const t0 = Date.now();
  const r = val(spec, proxyish);
  assert.equal(r.events.length, 100);
  assert.ok(touched <= 400, `touched ${touched}`);
  assert.ok(Date.now() - t0 < 1000);
  // wildcard leaf over a big array stays bounded (scan cap 100000)
  const r2 = val({ k: { from: "a[*].id", type: "string", max_len: 3, transforms: ["last"] } }, { a: arr });
  assert.equal(r2.k, "x");
});

test("hostile shapes never throw", () => {
  const spec = { e: { from: "a[*]", limit: 10, fields: { id: S("id"), n: { from: "b.c[0]", type: "number" } } }, g: { from: "g", fields: { s: S("s") } }, l: { from: "l[*].v", type: "number", transforms: ["last"] } };
  const docs = [{ a: [[], [[]], "s", 5, null, [{ id: 1 }], { id: {} }] }, { a: [[[[[1]]]]], g: [], l: [[]] }, { a: {}, g: "str", l: "x" }, { a: [{ id: "ok", b: { c: [1] } }], l: [{ v: 1 }, { v: "x" }, 5, null] }, [], [[]], [null]];
  for (const d of docs) assert.doesNotThrow(() => run(spec, d));
  assert.equal(val(spec, docs[3]).l, null); // last is "x", not a number
  // nested arrays where an object is expected, string where array expected
  assert.equal(val(spec, docs[3]).e[0].n, 1);
  // every element dropped and nothing else resolved: a wrong-shaped document, not an empty answer
  assert.deepEqual(run(spec, docs[0]), { ok: false, reason: "no_match" });
});

// ---------------------------------------------------------------- property test
function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("property: random documents x random valid specs never throw, never leak keys", () => {
  const rnd = mulberry32(20261223);
  const pickOf = (a) => a[Math.floor(rnd() * a.length)];
  const KEYS = ["a", "b", "id", "a", "b", "id", "__proto__", "constructor"];
  const STR = ["", "abc", "1.5", "-3", "2026-12-24 02:18", "2026-12-24T02:18:00Z", "\u202Eevil", "x".repeat(300), "\ud800", "H", "00060", "1e3"];
  const gen = (d) => {
    const r = d === 0 ? 0.5 + rnd() * 0.5 : rnd();
    if (d > 4 || r < 0.25) return pickOf([null, true, false, 0, -0, 1, -1.5, 1e308, 2 ** 53, 1798078609318, pickOf(STR), pickOf(STR)]);
    if (r < 0.65) return Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => gen(d + 1));
    const o = {};
    for (let i = 0, n = 1 + Math.floor(rnd() * 4); i < n; i++) Object.defineProperty(o, pickOf(KEYS), { value: gen(d + 1), enumerable: true, writable: true, configurable: true });
    return o;
  };
  const goodKeys = ["a", "b", "id"];
  const path = (wild) => {
    const parts = [];
    for (let i = 0, n = rnd() < 0.7 ? 1 : 2; i < n; i++) parts.push(pickOf(goodKeys));
    let p = parts.join(".");
    if (rnd() < 0.3) p += `[${pickOf(["0", "1", "-1", "5"])}]`;
    if (wild && rnd() < 0.25) p += "[*]." + pickOf(goodKeys);
    return p;
  };
  const transforms = () => {
    const pool = ["to_number", "to_iso_time", "first", "last", { scale: 0.5 }, { round: 2 }, { map: { H: "high", 1: 2 } }, { find: { path: "id", equals: "x" } }, { get: "a" }];
    return Array.from({ length: Math.floor(rnd() * 4) }, () => pickOf(pool));
  };
  const leaf = (wild) => {
    const type = pickOf(["string", "number", "integer", "bool", "time"]);
    const l = { from: path(wild), type };
    if (type === "string") l.max_len = pickOf([1, 5, 50]);
    if (rnd() < 0.6) l.transforms = transforms();
    return l;
  };
  const fieldSet = () => Object.fromEntries(Array.from({ length: 1 + Math.floor(rnd() * 3) }, (_, i) => ["f" + i, leaf(false)]));
  let matched = 0;
  for (let it = 0; it < 8000; it++) {
    const spec = {};
    for (let i = 0, n = 1 + Math.floor(rnd() * 4); i < n; i++) {
      const r = rnd();
      spec["k" + i] = r < 0.4 ? leaf(true) : r < 0.7 ? { from: path(false) + "[*]", limit: 1 + Math.floor(rnd() * 5), fields: fieldSet() } : { ...(rnd() < 0.7 ? { from: path(false) } : {}), fields: fieldSet() };
    }
    const c = compilePick(spec);
    const doc = gen(0);
    const r = pickDocument(c, doc);
    if (!r.ok) { assert.equal(r.reason, "no_match"); continue; }
    matched++;
    assert.equal(Object.getPrototypeOf(r.value), null);
    assert.deepEqual(Object.keys(r.value), Object.keys(spec));
    const check = (v, ent) => {
      if (v === null) return;
      if (ent.fields) {
        const items = ent.limit ? v : [v];
        if (ent.limit) { assert.ok(Array.isArray(v)); assert.ok(v.length <= ent.limit); }
        for (const it2 of items) {
          assert.equal(Object.getPrototypeOf(it2), null);
          assert.deepEqual(Object.keys(it2), Object.keys(ent.fields));
          for (const [k, lf] of Object.entries(ent.fields)) typeOk(it2[k], lf);
        }
      } else typeOk(v, ent);
    };
    const typeOk = (v, lf) => {
      if (v === null) return;
      const ty = { string: "string", number: "number", integer: "number", bool: "boolean", time: "string" }[lf.type];
      assert.equal(typeof v, ty);
      if (lf.type === "string") assert.ok([...v].length <= lf.max_len && !/[\u0000-\u001f\u007f-\u009f]/.test(v));
      if (lf.type === "time") assert.match(v, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      if (typeof v === "number") assert.ok(Number.isFinite(v) && !Object.is(v, -0));
    };
    for (const [k, ent] of Object.entries(spec)) check(r.value[k], ent);
  }
  assert.ok(matched > 50, `only ${matched} documents matched; generator too weak`);
  assert.equal(({}).polluted, undefined);
});

test("to_iso_time_utc accepts a zone-less ISO time as UTC; to_iso_time does not", () => {
  const f = (tr, a) => one({ from: "a", type: "time", transforms: [tr] }, { a });
  assert.equal(f("to_iso_time_utc", "2026-12-22T03:00:00"), "2026-12-22T03:00:00Z");
  assert.equal(f("to_iso_time_utc", "2026-12-22T03:00"), "2026-12-22T03:00:00Z");
  assert.equal(f("to_iso_time_utc", "2026-12-22T03:00:00Z"), "2026-12-22T03:00:00Z");
  assert.equal(f("to_iso_time_utc", "2026-12-22T03:00:00-08:00"), "2026-12-22T11:00:00Z");
  assert.equal(f("to_iso_time_utc", "2026-12-22 03:00"), "2026-12-22T03:00:00Z");
  assert.equal(f("to_iso_time_utc", "2026-02-30T03:00:00"), null);
  assert.equal(f("to_iso_time_utc", "2026-12-22T25:00:00"), null);
  assert.equal(f("to_iso_time", "2026-12-22T03:00:00"), null);
});
