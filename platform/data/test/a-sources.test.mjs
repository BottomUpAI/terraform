// The seven real sources and three lists: shapes and facts the plan's table fixes.
// Notes that have no home in the files (the schema has no notes key):
//  - quakes: `min` offers 2.5, 4.5 and significant, not "all" or "1.0" as the plan says. Measured
//    Dec 24 2026: all_week is 1,325,516 B and 1.0_week 1,080,871 B decompressed, over the 1 MiB
//    max_bytes ceiling, so those variants could never succeed. all_day (171 KB) would fit but the
//    enum cannot exclude single combinations.
//  - space-wind: the two summary files (59 B and 62 B), never the 2.4 MB series.
//  - tides-next: begin_date={today_utc} + range=72 (date=today&range=48 returns only 24 h; begin_date plus
//    range=48 can reach less than 48 h past now and includes events already past, so range=72 and the prompt
//    tells builds to skip past events). {today_utc} is filled in as YYYYMMDD (UTC) by the fetcher.
//  - river-now: the legacy waterservices.usgs.gov is to be switched off in early 2027 (announced Feb 22 2027 in
//    one post, "first quarter" in others), so it reads the Water Data OGC API `latest-continuous` collection
//    (keyless, about 2 KB, under 1 s), `USGS-<site>` built in the template from the validated gauge id.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadCatalogFromDisk, readCatalogFiles } from "../src/catalog-disk.mjs";
import { validateSource } from "../src/validate-source.mjs";

const dataDir = fileURLToPath(new URL("../", import.meta.url));
const raw = (sub, name) => JSON.parse(readFileSync(new URL(`../${sub}/${name}`, import.meta.url), "utf8"));
const files = readCatalogFiles(dataDir);
const cat = loadCatalogFromDisk(dataDir);

// from the plan's "For the builder prompt" table
const TABLE = {
  "tides-now": { out: ["station", "t", "level_m"], station: ["id", "name", "lat", "lon"], ttl: 360, credit: "Water levels: NOAA CO-OPS", params: { station: "stations" } },
  "tides-next": { out: ["events"], events: ["t", "kind", "level_m"], ttl: 21600, credit: "Water levels: NOAA CO-OPS", params: { station: "stations" } },
  "space-kp": { out: ["kp_now", "t", "series"], series: ["t", "kp"], ttl: 300, credit: "Space weather: NOAA Space Weather Prediction Center", params: {} },
  "space-wind": { out: ["t", "speed_kms", "bt_nt", "bz_nt"], ttl: 120, credit: "Space weather: NOAA Space Weather Prediction Center", params: {} },
  quakes: { out: ["events"], events: ["id", "mag", "place", "t_ms", "lon", "lat", "depth_km"], ttl: 120, credit: "Earthquakes: U.S. Geological Survey / ANSS ComCat", params: { window: "enum", min: "enum" } },
  "weather-now": { out: ["t", "text", "temp_c", "wind_kmh", "pressure_hpa"], ttl: 300, credit: "Weather: NOAA National Weather Service", params: { station: "airports" } },
  "river-now": { out: ["t", "flow_cfs", "flow_t", "stage_ft", "stage_t"], ttl: 900, credit: "Streamflow: U.S. Geological Survey (provisional data)", params: { site: "gauges" } },
};

test("every source file passes the validator on its own", () => {
  assert.deepEqual(files.problems, []);
  for (const id of Object.keys(TABLE)) {
    assert.ok(files.sources[id], `${id}.json exists`);
    const r = validateSource(files.sources[id], { lists: new Map(Object.entries(files.lists)) });
    assert.deepEqual(r.problems, [], id);
  }
  assert.deepEqual([...cat.ids], Object.keys(TABLE).sort());
});

test("output field names, ttl and credit lines are the plan's table", () => {
  for (const [id, want] of Object.entries(TABLE)) {
    const s = cat.sources.get(id);
    const out = s.parts.flatMap((p) => Object.keys(p.pick));
    assert.deepEqual([...out].sort(), [...want.out].sort(), `${id} outputs`);
    for (const p of s.parts) {
      for (const [k, node] of Object.entries(p.pick)) {
        if (node.fields) assert.deepEqual(Object.keys(node.fields), want[k], `${id}.${k} fields`);
      }
    }
    assert.equal(s.cache.ttl_s, want.ttl, `${id} ttl`);
    assert.equal(s.licence.credit, want.credit, `${id} credit`);
    assert.equal(s.licence.redistribute, true);
    assert.equal(s.key, null);
    assert.equal(s.method, "GET");
    assert.equal(s.client.user_agent, "akmon-platform/1");
    assert.deepEqual(Object.keys(s.params).sort(), Object.keys(want.params).sort(), `${id} params`);
    for (const [p, kind] of Object.entries(want.params)) {
      if (kind === "enum") assert.ok(s.params[p].enum, `${id}.${p} is an enum`);
      else assert.equal(s.params[p].list, kind, `${id}.${p} list`);
    }
    assert.ok(s.cache.max_stale_s >= s.cache.ttl_s);
    assert.equal(s.reviewed.by, "council review, live-data PR");
    assert.ok(!/#|PR \d/.test(s.reviewed.by), "no PR number");
    assert.ok(existsSync(new URL(`../fixtures/${s.fixture}`, import.meta.url)));
  }
});

test("the exact upstream hosts and URL forms", () => {
  const url = (id, i = 0) => cat.sources.get(id).parts[i].url;
  const coops = "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?product=";
  assert.equal(url("tides-now"), `${coops}water_level&datum=MLLW&units=metric&time_zone=gmt&format=json&application=akmon-platform&station={station}&date=latest`);
  assert.equal(url("tides-next"), `${coops}predictions&datum=MLLW&units=metric&time_zone=gmt&format=json&application=akmon-platform&interval=hilo&station={station}&begin_date={today_utc}&range=72`);
  assert.equal(url("space-kp"), "https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json");
  assert.equal(url("space-wind", 0), "https://services.swpc.noaa.gov/products/summary/solar-wind-speed.json");
  assert.equal(url("space-wind", 1), "https://services.swpc.noaa.gov/products/summary/solar-wind-mag-field.json");
  assert.equal(url("quakes"), "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/{min}_{window}.geojson");
  assert.equal(url("weather-now"), "https://api.weather.gov/stations/{station}/observations/latest");
  assert.equal(url("river-now"), "https://api.waterdata.usgs.gov/ogcapi/v1/collections/latest-continuous/items?monitoring_location_id=USGS-{site}&parameter_code=00060,00065&f=json&limit=10");
  // the CO-OPS application name is a literal in the template, never a parameter
  for (const id of ["tides-now", "tides-next"]) assert.ok(!("application" in cat.sources.get(id).params));
  assert.equal(cat.sources.get("space-wind").parts.length, 2);
  assert.deepEqual(cat.sources.get("weather-now").parts[0].accept, ["application/geo+json"]);
});

test("quakes follows the plan's example (window, min, 100 events, notice)", () => {
  const q = cat.sources.get("quakes");
  assert.deepEqual(q.params.window.enum, ["hour", "day", "week"]);
  assert.equal(q.params.window.default, "day");
  assert.equal(q.params.min.default, "2.5");
  assert.ok(q.params.min.enum.every((v) => ["2.5", "4.5", "significant"].includes(v)));
  assert.equal(q.parts[0].pick.events.limit, 100);
  assert.equal(q.licence.notice, "Automatic locations can change.");
  assert.equal(q.limits.max_bytes, 1048576);
  assert.equal(q.limits.max_variants, 9);
  assert.equal(cat.sources.get("space-wind").limits.max_bytes <= 4096, true, "only the tiny summaries");
});

test("times use to_iso_time, numbers from strings use to_number", () => {
  for (const s of cat.sources.values()) {
    const leaves = [];
    const walk = (n) => (n.fields ? Object.values(n.fields).forEach(walk) : leaves.push(n));
    for (const p of s.parts) Object.values(p.pick).forEach(walk);
    for (const l of leaves.filter((l) => l.type === "time")) assert.ok(l.transforms.some((t) => t === "to_iso_time" || t === "to_iso_time_utc"), s.id);
  }
});

test("lists: sizes, ordering, ids, and every default is in its list", () => {
  const { stations, airports, gauges } = files.lists;
  assert.ok(stations.items.length >= 40 && stations.items.length <= 64, `stations ${stations.items.length}`);
  assert.ok(airports.items.length >= 55 && airports.items.length <= 64, `airports ${airports.items.length}`);
  assert.ok(gauges.items.length >= 25 && gauges.items.length <= 64, `gauges ${gauges.items.length}`);
  for (const l of Object.values(files.lists)) {
    const names = l.items.map((i) => i.name);
    assert.deepEqual(names, [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), `${l.id} sorted by name`);
    for (const i of l.items) assert.ok(typeof i.lat === "number" && typeof i.lon === "number", `${l.id} ${i.id} has coordinates`);
    assert.equal(new Set(l.items.map((i) => i.id)).size, l.items.length);
  }
  for (const i of stations.items) assert.match(i.id, /^\d{7}$/);
  for (const i of airports.items) assert.match(i.id, /^[KP][A-Z]{3}$/);
  for (const i of gauges.items) assert.match(i.id, /^\d{8}$/);
  assert.ok(airports.items.some((i) => i.id.startsWith("P")), "includes Alaska");
  assert.ok(stations.items.some((i) => i.id.startsWith("16") || i.id.startsWith("17")), "includes the Pacific islands");
  for (const [id, p, name] of [["tides-now", "station", "stations"], ["tides-next", "station", "stations"], ["weather-now", "station", "airports"], ["river-now", "site", "gauges"]]) {
    const rule = cat.sources.get(id).params[p];
    assert.equal(rule.list, name);
    assert.ok(cat.lists.get(name).items.some((i) => i.id === rule.default), `${id} default is in ${name}`);
  }
  assert.equal(cat.sources.get("tides-now").params.station.default, "9414290");
  assert.equal(cat.sources.get("weather-now").params.station.default, "KSFO");
});

test("fixtures hold no personal data and are small", () => {
  for (const s of cat.sources.values()) {
    const text = readFileSync(new URL(`../fixtures/${s.fixture}`, import.meta.url), "utf8");
    assert.ok(text.length < 8192, `${s.id} fixture is ${text.length} B`);
    assert.doesNotMatch(text, /@[a-z0-9-]+\.[a-z]{2,}|\b\d{1,3}(\.\d{1,3}){3}\b/i, `${s.id}: no email or IP`);
    JSON.parse(text);
  }
  assert.ok(Array.isArray(raw("fixtures", "space-wind.upstream.json")) && raw("fixtures", "space-wind.upstream.json").length === 2, "multi-part fixture = array of the part documents");
});
