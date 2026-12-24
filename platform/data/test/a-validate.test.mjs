// Every rule of the source validator, each with a failing example, then the real files.
// Design notes that have no home in the files themselves (the schema has no notes key):
//  - hosts holds exactly the url's host (one entry): a second host would be dead surface.
//  - max_variants must cover every combination when the params are enums or lists, so the cap
//    is never smaller than what the params allow (this also holds each list to <= 64 items).
//  - a declared param must appear in some url (else it only multiplies cache rows).
//  - pick node shapes (same as pick.mjs): a field {from,type,...}; a list
//    {from:"...[*]",limit,fields}; a group {from?,fields} (an object, e.g. station{id,...}).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { validateSource, validateList, validateCatalog, parsePath } from "../src/validate-source.mjs";
import { buildCatalog } from "../src/catalog.mjs";
import { readCatalogFiles, loadCatalogFromDisk } from "../src/catalog-disk.mjs";

const dataDir = fileURLToPath(new URL("../", import.meta.url));

const list = { id: "harbours", title: "Harbours", items: [{ id: "100", name: "A, CA", lat: 1, lon: 2 }, { id: "200", name: "B, CA", lat: 3, lon: 4 }] };
const lists = new Map([["harbours", list]]);
const base = () => ({
  id: "demo",
  summary: "A demo",
  method: "GET",
  upstream: [{ hosts: ["api.example.gov"], url: "https://api.example.gov/x?station={station}&d={today_utc}&w={window}", accept: ["application/json"] }],
  pick: {
    station: { from: "meta", fields: { id: { from: "id", type: "string", max_len: 8 }, lat: { from: "lat", type: "number", transforms: ["to_number"] } } },
    t: { from: "data[0].t", type: "time", transforms: ["to_iso_time"] },
    v: { from: "data[-1].v", type: "number", transforms: ["to_number", { scale: 0.01 }, { round: 1 }] },
    events: { from: "events[*]", limit: 10, fields: { kind: { from: "type", type: "string", max_len: 4, transforms: [{ map: { H: "high" } }] } } },
    flow: { from: "series", type: "number", transforms: [{ find: { path: "code[0].value", equals: "00060" } }, { get: "values[0].value[-1].value" }, "to_number"] },
  },
  params: { station: { list: "harbours", default: "100" }, window: { enum: ["hour", "day"], default: "day" } },
  limits: { max_bytes: 4096, timeout_s: 3, min_interval_s: 30, max_variants: 4 },
  cache: { ttl_s: 60, max_stale_s: 600, on_error: "serve_stale" },
  licence: { name: "Public domain", url: "https://example.gov/terms", credit: "Demo: Example Agency", rules: "Show the credit.", redistribute: true },
  key: null,
  client: { user_agent: "akmon-platform/1", rate_note: "none" },
  reviewed: { date: "2026-12-23", by: "council review, live-data PR", terms_read: "2026-12-23" },
  fixture: "demo.upstream.json",
});
const run = (f) => {
  const s = base();
  f(s);
  return validateSource(s, { lists });
};
const bad = (f, re) => {
  const r = run(f);
  assert.equal(r.ok, false, "expected invalid");
  assert.ok(r.problems.every((p) => typeof p === "string" && p));
  if (re) assert.ok(r.problems.some((p) => re.test(p)), `no problem matched ${re}: ${r.problems.join(" | ")}`);
};

test("the base example is valid and normalizes into parts", () => {
  const r = run(() => {});
  assert.deepEqual(r.problems, []);
  assert.equal(r.source.parts.length, 1);
  assert.deepEqual(r.source.parts[0].pick, base().pick);
  assert.deepEqual(Object.keys(r.source.parts[0]), ["hosts", "url", "accept", "pick"]);
  assert.equal("upstream" in r.source, false);
  assert.equal("pick" in r.source, false);
});

test("pick may sit in the single part instead of at the top, not both, not neither", () => {
  const moved = run((s) => {
    s.upstream[0].pick = s.pick;
    delete s.pick;
  });
  assert.equal(moved.ok, true, moved.problems.join("|"));
  bad((s) => (s.upstream[0].pick = s.pick), /exactly once/);
  bad((s) => delete s.pick, /exactly once/);
});

test("unknown keys are rejected at every level", () => {
  bad((s) => (s.extra = 1), /unknown keys/);
  bad((s) => (s.upstream[0].extra = 1), /upstream\[0\].*unknown keys/);
  bad((s) => (s.limits.extra = 1), /limits.*unknown keys/);
  bad((s) => (s.cache.extra = 1), /cache.*unknown keys/);
  bad((s) => (s.licence.extra = 1), /licence.*unknown keys/);
  bad((s) => (s.client.extra = 1), /client.*unknown keys/);
  bad((s) => (s.reviewed.extra = 1), /reviewed.*unknown keys/);
  bad((s) => (s.params.window.extra = 1), /params.window.*unknown keys/);
  bad((s) => (s.pick.t.extra = 1), /pick.t.*unknown keys/);
  bad((s) => (s.pick.events.extra = 1), /pick.events.*unknown keys/);
  bad((s) => (s.pick.events.fields.kind.extra = 1), /kind.*unknown keys/);
  assert.equal(validateSource("x").ok, false);
  assert.equal(validateSource([]).ok, false);
});

test("id, method, key", () => {
  for (const id of ["Upper", "-x", "a_b", "a".repeat(32), "", 5]) bad((s) => (s.id = id), /id must match/);
  bad((s) => (s.method = "POST"), /GET/);
  bad((s) => (s.method = "get"), /GET/);
  bad((s) => (s.key = { ssm: "x", param: "y" }), /key must be null/);
  bad((s) => delete s.key, /key must be null/);
});

test("urls: https only, the host exactly in hosts, no userinfo/port/IP, no placeholder in host", () => {
  bad((s) => (s.upstream[0].url = "http://api.example.gov/x?station={station}&d={today_utc}&w={window}"), /https/);
  bad((s) => (s.upstream[0].url = "https://other.example.gov/x?station={station}&d={today_utc}&w={window}"), /must equal the host/);
  bad((s) => (s.upstream[0].url = "https://api.example.gov@evil.example/x?station={station}&d={today_utc}&w={window}"), /user info|character/);
  bad((s) => (s.upstream[0].url = "https://api.example.gov:8443/x?station={station}&d={today_utc}&w={window}"), /port/);
  bad((s) => (s.upstream[0].url = "https://{station}.example.gov/x?d={today_utc}&w={window}"), /host/);
  bad((s) => (s.upstream[0].url = "https://api.example.gov{station}/x?d={today_utc}&w={window}"), /host/);
  bad((s) => (s.upstream[0].url = "https://api.example.gov"), /path/);
  bad((s) => (s.upstream[0].url = "https://api.example.gov/x y?station={station}&d={today_utc}&w={window}"), /plain ASCII|character/);
  bad((s) => (s.upstream[0].url = "https://api.example.gov/%2e%2e/x?station={station}&d={today_utc}&w={window}"), /character/);
  bad((s) => (s.upstream[0].url = "https://api.example.gov/a/../x?station={station}&d={today_utc}&w={window}"), /segment/);
  bad((s) => (s.upstream[0].url = "https://api.example.gov/x?station={station}&d={today_utc}&w={window}#f"), /character/);
  bad((s) => (s.upstream[0].url += "&q={nothere}"), /neither a declared param nor a macro/);
  bad((s) => (s.upstream[0].url += "&q={}"), /neither|braces/);
  bad((s) => (s.upstream[0].url += "&q={station"), /braces/);
  bad((s) => (s.upstream[0].url += "&q={{station}}"), /braces|neither/);
  bad((s) => (s.upstream[0].url = "https://api.example.gov/x?d={today_utc}&w={window}"), /station.*not used/);
  bad((s) => (s.upstream[0].url = 5), /url must be https/);
});

test("hosts: lower-case names only, no IP literals, exactly one", () => {
  bad((s) => (s.upstream[0].hosts = ["API.example.gov"]), /hosts/);
  bad((s) => (s.upstream[0].hosts = ["10.0.0.1"]), /hosts|IP/);
  bad((s) => ((s.upstream[0].hosts = ["127.0.0.1"]), (s.upstream[0].url = s.upstream[0].url.replace("api.example.gov", "127.0.0.1"))), /IP/);
  bad((s) => ((s.upstream[0].hosts = ["1.2.3.4"]), (s.upstream[0].url = s.upstream[0].url.replace("api.example.gov", "1.2.3.4"))), /IP/);
  bad((s) => (s.upstream[0].hosts = ["localhost"]), /hosts/);
  bad((s) => (s.upstream[0].hosts = ["api.example.gov", "b.example.gov"]), /exactly one/);
  bad((s) => (s.upstream[0].hosts = []), /exactly one/);
  bad((s) => (s.upstream[0].hosts = "api.example.gov"), /exactly one/);
  bad((s) => (s.upstream[0].hosts = ["api.example.gov:443"]), /hosts/);
  bad((s) => (s.upstream[0].hosts = ["[::1]"]), /hosts/);
});

test("accept: lower-case media types", () => {
  bad((s) => (s.upstream[0].accept = []), /accept/);
  bad((s) => (s.upstream[0].accept = ["Application/JSON"]), /accept/);
  bad((s) => (s.upstream[0].accept = ["json"]), /accept/);
  bad((s) => (s.upstream[0].accept = ["application/json", "application/json"]), /distinct/);
});

test("param names and enum rules", () => {
  bad((s) => (s.params.Bad = { enum: ["a"] }), /parameter name/);
  bad((s) => (s.params.constructor = { enum: ["a"] }), /constructor|not used|parameter name/);
  bad((s) => (s.params.window.enum = ["hour", "a/b"]), /enum values/);
  bad((s) => (s.params.window.enum = ["hour", "."]), /enum values/);
  bad((s) => (s.params.window.enum = ["hour", ".."]), /enum values/);
  bad((s) => (s.params.window.enum = ["hour", "x".repeat(33)]), /enum values/);
  bad((s) => (s.params.window.enum = ["hour", ""]), /enum values/);
  bad((s) => (s.params.window.enum = ["hour", "hour"]), /distinct/);
  bad((s) => (s.params.window.enum = []), /enum must list/);
  bad((s) => (s.params.window.default = "week"), /default must be one of/);
  bad((s) => (s.params.window = { enum: ["a"], list: "harbours" }), /exactly one/);
  bad((s) => (s.params.window = {}), /exactly one/);
  bad((s) => (s.params = { station: 3 }), /rule is an object/);
  bad((s) => (s.params.a = s.params.b = s.params.c = s.params.window), /at most 4/);
  assert.equal(run((s) => ((s.params.window.enum = ["2.5", "1.0", "all", "a-b_c"]), (s.params.window.default = "2.5"), (s.limits.max_variants = 8))).ok, true);
});

test("list params: list exists, default is an item id", () => {
  bad((s) => (s.params.station.list = "nope"), /does not exist/);
  bad((s) => (s.params.station.default = "999"), /default must be an id/);
  bad((s) => (s.params.station.default = 100), /default must be an id/);
  const r = validateSource(base(), { lists: {} });
  assert.equal(r.ok, false);
});

test("pattern params: anchored, safe subset, never matching . or ..", () => {
  const withPattern = (pattern, extra = {}) => (s) => {
    s.params.window = { pattern, max_len: 8, ...extra };
  };
  assert.equal(run(withPattern("^[a-z0-9]{1,8}$", { default: "ab12" })).ok, true);
  assert.equal(run(withPattern("^[0-9]{1,3}\\.[0-9]{1,3}$", { default: "1.5" })).ok, true);
  assert.equal(run(withPattern("^[A-Z]{4}$")).ok, true);
  for (const p of ["[a-z]{1,8}", "^[a-z]{1,8}", "[a-z]{1,8}$", "^[a-z]+\\$", "^.+$", "^(a|b)$", "^[^a]+$", "^\\S+$", "^[a-z/]+$", "^[a-z.]+$", "^\\.+$", "^[.a]+$", "^\\.{1,2}$", "^(?=a)a$", "^a*b*$\n", "^[a-z]{1,8}$|x", "^[a-z]{1,8}$|^x"]) {
    bad(withPattern(p), /pattern/);
  }
  bad(withPattern("^[a-z]{1,8}$", { max_len: undefined }), /max_len/);
  bad((s) => (s.params.window = { pattern: "^[a-z]{1,8}$", max_len: 65 }), /max_len/);
  // review 12b: params.mjs caps every value at 32, so a longer max_len promises more than the gate accepts
  bad((s) => (s.params.window = { pattern: "^[a-z]{1,8}$", max_len: 33 }), /max_len 1-32/);
  assert.equal(run((s) => (s.params.window = { pattern: "^[a-z]{1,8}$", max_len: 32 })).ok, true);
  bad(withPattern("^[a-z]{1,8}$", { default: "ABC" }), /default must match/);
  bad(withPattern("^[a-z]{1,8}$", { default: "abcdefghijk" }), /default must match/);
  bad(withPattern("^[a-z]{1,8}$", { enum: ["a"] }), /exactly one/);
});

test("limits", () => {
  bad((s) => (s.limits.max_bytes = 1048577), /max_bytes/);
  bad((s) => (s.limits.max_bytes = 0), /max_bytes/);
  bad((s) => (s.limits.timeout_s = 3.5), /timeout_s/);
  bad((s) => (s.limits.timeout_s = 5), /timeout_s/);
  bad((s) => (s.limits.timeout_s = 0), /timeout_s/);
  bad((s) => (s.limits.min_interval_s = 29), /min_interval_s/);
  bad((s) => (s.limits.max_variants = 0), /max_variants/);
  bad((s) => (s.limits.max_variants = 65), /max_variants/);
  bad((s) => (s.limits.max_variants = 3), /below the 4 combinations/);
  bad((s) => delete s.limits.max_bytes, /max_bytes/);
  assert.equal(run((s) => (s.limits.max_bytes = 1048576)).ok, true);
  assert.equal(run((s) => (s.limits.timeout_s = 2.5)).ok, true);
  // pattern params: combinations are unbounded, so only the 1..64 range applies
  assert.equal(run((s) => ((s.params.window = { pattern: "^[a-z]{1,8}$", max_len: 8 }), (s.limits.max_variants = 2))).ok, true);
});

test("cache", () => {
  bad((s) => (s.cache.ttl_s = 29), /ttl_s must be at least/);
  bad((s) => (s.cache.ttl_s = 0), /ttl_s/);
  bad((s) => (s.cache.max_stale_s = 59), /max_stale_s must be at least/);
  bad((s) => (s.cache.on_error = "fail"), /on_error/);
  bad((s) => delete s.cache.on_error, /on_error/);
  assert.equal(run((s) => ((s.cache.ttl_s = 30), (s.cache.max_stale_s = 30))).ok, true);
});

test("licence: redistribute true, credit present, https link", () => {
  bad((s) => (s.licence.redistribute = false), /redistribute/);
  bad((s) => delete s.licence.redistribute, /redistribute/);
  bad((s) => (s.licence.redistribute = "yes"), /redistribute/);
  bad((s) => (s.licence.credit = ""), /credit/);
  bad((s) => delete s.licence.credit, /credit/);
  bad((s) => (s.licence.url = "http://example.gov"), /licence.url/);
  bad((s) => (s.licence.notice = ""), /notice/);
  assert.equal(run((s) => (s.licence.notice = "Careful.")).ok, true);
  bad((s) => delete s.licence, /licence/);
});

test("reviewed and client", () => {
  bad((s) => (s.reviewed.by = ""), /reviewed.by/);
  bad((s) => delete s.reviewed.by, /reviewed.by/);
  bad((s) => (s.reviewed.terms_read = "yesterday"), /terms_read/);
  bad((s) => (s.reviewed.terms_read = "2026-02-30"), /terms_read/);
  bad((s) => (s.reviewed.date = 20261223), /reviewed.date/);
  bad((s) => delete s.reviewed.terms_read, /terms_read/);
  bad((s) => (s.client.user_agent = "me <me@example.com>"), /user_agent/);
});

test("fixture name", () => {
  bad((s) => (s.fixture = "other.upstream.json"), /<id>.upstream.json/);
  bad((s) => (s.fixture = "../x.upstream.json"), /fixture/);
  bad((s) => delete s.fixture, /fixture/);
});

test("pick paths: grammar", () => {
  for (const ok of ["a", "a.b", "a[0]", "a[-1].b", "[0].a", "[-1]", "[*]", "a[*]", "a.b[2].c-d", "@id", "a_b", "x[0][1]"]) assert.ok(parsePath(ok), ok);
  for (const no of ["", ".", "a.", ".a", "a..b", "a[", "a[x]", "a[1", "a[]", "a b", "a/b", "a%2e", "__proto__", "a.__proto__", "constructor", "a.constructor.b", "prototype", "a[0]b", "a[*", "a['b']", "[0]a", "a.[0]"]) {
    assert.equal(parsePath(no), null, no);
  }
  assert.equal(parsePath("a".repeat(121)), null);
  assert.equal(parsePath(5), null);
  bad((s) => (s.pick.t.from = "a.__proto__.b"), /from is not a valid path/);
  bad((s) => (s.pick.v.from = "data[x]"), /from is not a valid path/);
});

test("pick: wildcards, limits, types, max_len", () => {
  bad((s) => (s.pick.v.from = "data[*].v[*].w"), /at most one/);
  bad((s) => delete s.pick.events.limit, /limit/);
  bad((s) => (s.pick.events.limit = 101), /limit/);
  bad((s) => (s.pick.events.limit = 0), /limit/);
  bad((s) => (s.pick.events.from = "events[*].x[*]"), /exactly one \[\*\]|last piece/);
  bad((s) => (s.pick.events.from = "events[*].x"), /last piece/);
  bad((s) => (s.pick.station.limit = 3), /from is not a valid path|limit/);
  bad((s) => (s.pick.station.from = "meta[*]"), /limit/);
  bad((s) => (s.pick.events.fields.kind.from = "a[*]"), /single field/);
  assert.equal(run((s) => (s.pick.v.from = "data[*].v")).ok, true, "one [*] in a top-level field is an array to reduce");
  bad((s) => (s.pick.v.type = "object"), /type must be/);
  bad((s) => delete s.pick.v.type, /type must be/);
  bad((s) => (s.pick.events.fields.kind.max_len = undefined), /max_len/);
  bad((s) => (s.pick.events.fields.kind.max_len = 501), /max_len/);
  bad((s) => (s.pick.v.max_len = 5), /max_len is only for strings/);
  bad((s) => (s.pick.station.fields.id.fields = {}), /can't nest/);
  bad((s) => (s.pick.__proto__x = { from: "a", type: "bool" }), /output name/);
  bad((s) => (s.pick.constructor = { from: "a", type: "bool" }), /output name/);
  bad((s) => (s.pick.Bad = { from: "a", type: "bool" }), /output name/);
  bad((s) => (s.pick.events.fields.constructor = { from: "a", type: "bool" }), /field name/);
  bad((s) => (s.pick = {}), /pick must be/);
  for (const type of ["string", "number", "integer", "bool"]) {
    const r = run((s) => (s.pick.x = type === "string" ? { from: "a", type, max_len: 9 } : { from: "a", type }));
    assert.equal(r.ok, true, type + r.problems.join("|"));
  }
  // a group may leave out from (fields relative to the document root)
  assert.equal(run((s) => (s.pick.root = { fields: { a: { from: "a", type: "bool" } } })).ok, true);
});

test("pick: transforms only from the fixed set, with correct arguments", () => {
  const on = (tr, type = "number") => (s) => (s.pick.v = { from: "a", type, transforms: tr });
  assert.equal(run(on(["to_number"])).ok, true);
  assert.equal(run(on([{ scale: 0.01 }, { round: 2 }])).ok, true);
  assert.equal(run(on(["first"])).ok, true);
  assert.equal(run(on(["last", "to_number"])).ok, true);
  assert.equal(run(on([{ get: "a.b[0]" }, "to_number"])).ok, true);
  assert.equal(run(on([{ find: { path: "a", equals: 5 } }, { get: "b" }])).ok, true);
  bad(on(["to_float"]), /not known/);
  bad(on(["scale"]), /not known or needs arguments/);
  bad(on([{ scale: "2" }]), /scale needs/);
  bad(on([{ scale: 0 }]), /scale needs/);
  bad(on([{ round: 7 }]), /round needs/);
  bad(on([{ round: 1.5 }]), /round needs/);
  bad(on([{ eval: "1+1" }]), /not in the fixed set/);
  bad(on([{ scale: 2, round: 1 }]), /one key/);
  bad(on([{ map: {} }]), /map needs/);
  bad(on([{ map: { a: { b: 1 } } }], "string"), /map needs/);
  bad(on([{ map: { a: "x".repeat(33) } }], "string"), /map needs/);
  bad(on([{ find: { path: "a" } }]), /find needs/);
  bad(on([{ find: { path: "a[*]", equals: "x" } }]), /find needs/);
  bad(on([{ find: { path: "__proto__", equals: "x" } }]), /find needs/);
  bad(on([{ find: { path: "a", equals: {} } }]), /find needs/);
  bad(on([{ find: { path: "a", equals: "x", get: "b" } }]), /find needs/);
  bad(on([{ get: "a[*]" }]), /get needs/);
  bad(on([{ get: "__proto__" }]), /get needs/);
  bad(on([{ get: 5 }]), /get needs/);
  bad(on([]), /transforms must be/);
  bad(on(["to_number", "to_number"]), /twice/);
  bad(on("to_number"), /transforms must be/);
  bad(on(Array(7).fill({ scale: 2 })), /transforms must be/);
  // type/transform pairing
  bad(on(["to_iso_time"]), /to_iso_time needs type time/);
  bad(on(["to_number"], "string"), /to_number needs type/);
  bad((s) => (s.pick.v = { from: "a", type: "time" }), /type time needs/);
  bad((s) => (s.pick.v = { from: "a", type: "time", transforms: ["first"] }), /type time needs/);
});

test("merged sources: each part has its own pick, output keys must not collide", () => {
  const merged = () => {
    const s = base();
    s.params = {};
    s.limits.max_variants = 1;
    s.upstream = [
      { hosts: ["api.example.gov"], url: "https://api.example.gov/a.json", accept: ["application/json"], pick: { x: { from: "[0].x", type: "number" } } },
      { hosts: ["api.example.gov"], url: "https://api.example.gov/b.json", accept: ["application/json"], pick: { y: { from: "[0].y", type: "number" } } },
    ];
    delete s.pick;
    return s;
  };
  const ok = validateSource(merged(), { lists });
  assert.equal(ok.ok, true, ok.problems.join("|"));
  assert.equal(ok.source.parts.length, 2);
  const collide = merged();
  collide.upstream[1].pick = { x: { from: "[0].y", type: "number" } };
  assert.ok(validateSource(collide, { lists }).problems.some((p) => /collide/.test(p)));
  const topPick = merged();
  topPick.pick = { z: { from: "a", type: "bool" } };
  assert.ok(validateSource(topPick, { lists }).problems.some((p) => /inside each upstream part/.test(p)));
  const noPick = merged();
  delete noPick.upstream[1].pick;
  assert.ok(validateSource(noPick, { lists }).problems.some((p) => /needs its own pick/.test(p)));
  const four = merged();
  four.upstream.push(four.upstream[0], four.upstream[0]);
  assert.ok(validateSource(four, { lists }).problems.some((p) => /1-3 parts/.test(p)));
});

test("validateList", () => {
  const bl = (f) => {
    const l = structuredClone(list);
    f(l);
    const r = validateList(l);
    assert.equal(r.ok, false);
    return r.problems.join("|");
  };
  assert.equal(validateList(list).ok, true);
  assert.match(bl((l) => (l.items[0].id = "a/b")), /id must match/);
  assert.match(bl((l) => (l.items[0].id = "..")), /id must match/);
  assert.match(bl((l) => (l.items[0].id = "x".repeat(17))), /id must match/);
  assert.match(bl((l) => (l.items[1].id = "100")), /duplicate/);
  assert.match(bl((l) => (l.items[0].name = "")), /name/);
  assert.match(bl((l) => (l.items[0].lat = 91)), /lat/);
  assert.match(bl((l) => (l.items[0].lon = 181)), /lon/);
  assert.match(bl((l) => delete l.items[0].lon), /together/);
  assert.match(bl((l) => (l.items[0].extra = 1)), /unknown keys/);
  assert.match(bl((l) => (l.extra = 1)), /unknown keys/);
  assert.match(bl((l) => (l.items = [])), /items/);
  assert.match(bl((l) => (l.items = Array.from({ length: 65 }, (_, i) => ({ id: `i${i}`, name: "n" })))), /items/);
  assert.match(bl((l) => (l.id = "Bad Name")), /id must match/);
  assert.match(bl((l) => (l.items[0].url_values = { code: "a/b" })), /url_values/);
  assert.equal(validateList({ ...list, items: [{ id: "x", name: "n", url_values: { code: "AB-1" } }] }).ok, true);
  assert.equal(validateList(null).ok, false);
});

test("validateCatalog: ids unique by file, list name never a source id, every list used, fixtures present", () => {
  const sources = { demo: base() };
  const ok = validateCatalog({ sources, lists: { harbours: list }, fixtures: ["demo.upstream.json"] });
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.ok, true);
  const msg = (r) => r.problems.join("|");
  // file name and id must agree (so ids are unique by construction of the directory)
  assert.match(msg(validateCatalog({ sources: { other: base() }, lists: { harbours: list } })), /sources\/other\.json: id must equal the file name/);
  assert.match(msg(validateCatalog({ sources, lists: { other: { ...list, id: "harbours" } } })), /lists\/other\.json: id must equal the file name/);
  // a list name equal to a source id
  const s2 = base();
  s2.id = "harbours";
  s2.fixture = "harbours.upstream.json";
  assert.match(msg(validateCatalog({ sources: { harbours: s2, demo: base() }, lists: { harbours: list } })), /must not equal a source id/);
  // an unused list
  assert.match(msg(validateCatalog({ sources, lists: { harbours: list, spare: { ...list, id: "spare" } } })), /lists\/spare\.json: no source uses/);
  // a missing fixture
  assert.match(msg(validateCatalog({ sources, lists: { harbours: list }, fixtures: [] })), /sources\/demo\.json: fixture file fixtures\/demo\.upstream\.json is missing/);
  // problems name the file
  const broken = base();
  broken.method = "POST";
  assert.match(msg(validateCatalog({ sources: { demo: broken }, lists: { harbours: list } })), /^sources\/demo\.json: method must be GET/);
  // a source naming a list that is absent
  assert.match(msg(validateCatalog({ sources, lists: {} })), /sources\/demo\.json: .*does not exist/);
});

test("buildCatalog: frozen, read-only maps, sorted ids, throws naming the file", () => {
  const cat = buildCatalog({ sources: { demo: base() }, lists: { harbours: list } });
  assert.deepEqual(cat.ids, ["demo"]);
  assert.ok(Object.isFrozen(cat) && Object.isFrozen(cat.ids));
  assert.ok(cat.sources instanceof Map && cat.lists instanceof Map);
  assert.equal(cat.sources.get("demo").parts[0].hosts[0], "api.example.gov");
  assert.ok(Object.isFrozen(cat.sources.get("demo")) && Object.isFrozen(cat.sources.get("demo").parts[0].pick.t));
  assert.ok(Object.isFrozen(cat.lists.get("harbours").items[0]));
  assert.throws(() => cat.sources.set("x", {}), /read-only/);
  assert.throws(() => cat.sources.delete("demo"), /read-only/);
  assert.throws(() => cat.lists.clear(), /read-only/);
  assert.throws(() => {
    cat.sources.get("demo").limits.max_bytes = 1;
  }, TypeError);
  const input = base();
  buildCatalog({ sources: { demo: input }, lists: { harbours: list } });
  assert.equal(Object.isFrozen(input), false, "the input is not touched");
  assert.throws(() => buildCatalog({ sources: { demo: { ...base(), key: "k" } }, lists: { harbours: list } }), /sources\/demo\.json: key must be null/);
});

test("the real files all pass", () => {
  const r = readCatalogFiles(dataDir);
  assert.deepEqual(r.problems, []);
  const cat = loadCatalogFromDisk(dataDir);
  assert.deepEqual(cat.ids, ["quakes", "river-now", "space-kp", "space-wind", "tides-next", "tides-now", "weather-now"]);
  assert.deepEqual([...cat.lists.keys()].sort(), ["airports", "gauges", "stations"]);
  for (const s of cat.sources.values()) assert.ok(s.parts.length >= 1 && s.parts.every((p) => p.pick));
});
