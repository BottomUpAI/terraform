// Runs the real pick engine (pick.mjs, part B) over each source's recorded upstream answer.
// Fixture layout: a single-part source's file is the upstream document as received; a merged
// source's file is an array of the part documents, in part order.
// Skipped when pick.mjs is not there.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadCatalogFromDisk } from "../src/catalog-disk.mjs";

const dataDir = fileURLToPath(new URL("../", import.meta.url));
const pickUrl = new URL("../src/pick.mjs", import.meta.url);
const skip = existsSync(pickUrl) ? false : "src/pick.mjs is not there yet";

// Fields that may legitimately be null for the recorded sample (the plan says "any may be
// null" for weather and river readings). Everything else must be present.
const MAY_BE_NULL = {
  "weather-now": ["text", "temp_c", "wind_kmh", "pressure_hpa"],
  "river-now": ["flow_cfs", "flow_t", "stage_ft", "stage_t"],
};
// No known gaps: SWPC's zone-less times are read as UTC by to_iso_time_utc.
const KNOWN_GAP = {};

test("every fixture picks into exactly the declared fields", { skip }, async () => {
  const { compilePick, pickDocument, mergeParts } = await import(pickUrl);
  const cat = loadCatalogFromDisk(dataDir);
  for (const s of cat.sources.values()) {
    const fx = JSON.parse(readFileSync(new URL(`../fixtures/${s.fixture}`, import.meta.url), "utf8"));
    const docs = s.parts.length === 1 ? [fx] : fx;
    assert.equal(docs.length, s.parts.length, `${s.id}: one document per part`);
    const values = s.parts.map((p, i) => {
      const r = pickDocument(compilePick(structuredClone(p.pick)), docs[i]);
      assert.equal(r.ok, true, `${s.id} part ${i} picks`);
      return r.value;
    });
    const v = s.parts.length === 1 ? values[0] : mergeParts(values);
    const declared = s.parts.flatMap((p) => Object.keys(p.pick));
    assert.deepEqual(Object.keys(v).sort(), [...declared].sort(), `${s.id}: exactly the declared outputs`);
    const gaps = KNOWN_GAP[s.id] ?? [];
    const nullable = MAY_BE_NULL[s.id] ?? [];
    const check = (path, val) => {
      if (val === null) assert.ok(gaps.includes(path) || nullable.includes(path), `${s.id}.${path} is null`);
    };
    for (const p of s.parts) {
      for (const [k, node] of Object.entries(p.pick)) {
        if (!node.fields) {
          assert.ok(typeof v[k] !== "undefined");
          check(k, v[k]);
        } else if (node.from.endsWith("[*]")) {
          assert.ok(Array.isArray(v[k]) && v[k].length > 0, `${s.id}.${k} has items`);
          assert.ok(v[k].length <= node.limit);
          for (const item of v[k]) {
            assert.deepEqual(Object.keys(item), Object.keys(node.fields), `${s.id}.${k} item fields`);
            for (const f of Object.keys(item)) check(`${k}.${f}`, item[f]);
          }
        } else {
          assert.deepEqual(Object.keys(v[k]), Object.keys(node.fields), `${s.id}.${k} fields`);
          for (const f of Object.keys(v[k])) check(`${k}.${f}`, v[k][f]);
        }
      }
    }
    // the output survives JSON and is small
    assert.ok(JSON.stringify(v).length < 16384, `${s.id} output is small`);
  }
});

test("spot values from the recorded samples", { skip }, async () => {
  const { compilePick, pickDocument } = await import(pickUrl);
  const cat = loadCatalogFromDisk(dataDir);
  const one = (id) => {
    const s = cat.sources.get(id);
    const fx = JSON.parse(readFileSync(new URL(`../fixtures/${s.fixture}`, import.meta.url), "utf8"));
    return pickDocument(compilePick(structuredClone(s.parts[0].pick)), s.parts.length === 1 ? fx : fx[0]).value;
  };
  const tn = one("tides-now");
  assert.equal(tn.station.id, "9414290");
  assert.equal(typeof tn.station.lat, "number");
  assert.match(tn.t, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00Z$/);
  assert.equal(typeof tn.level_m, "number");
  const tx = one("tides-next");
  assert.ok(tx.events.every((e) => e.kind === "high" || e.kind === "low"));
  assert.deepEqual(tx.events.map((e) => e.kind), tx.events.map((_, i) => (i % 2 ? tx.events[1].kind : tx.events[0].kind)));
  const kp = one("space-kp");
  assert.equal(typeof kp.kp_now, "number");
  assert.match(kp.t, /Z$/);
  assert.ok(kp.series.every((r) => /Z$/.test(r.t)));
  assert.equal(kp.series.length, 16);
  const rv = one("river-now");
  assert.equal(rv.flow_cfs, 14.9);
  assert.equal(rv.stage_ft, 1.91);
  assert.match(rv.t, /Z$/);
  assert.deepEqual([rv.t, rv.flow_t, rv.stage_t], ["2026-12-24T06:00:00Z", "2026-12-24T06:00:00Z", "2026-12-24T06:00:00Z"]);
  const wx = one("weather-now");
  assert.equal(typeof wx.pressure_hpa, "number");
  assert.ok(wx.pressure_hpa > 900 && wx.pressure_hpa < 1100, "Pa scaled to hPa");
  const qk = one("quakes");
  assert.ok(qk.events.length >= 1 && qk.events.every((e) => Number.isInteger(e.t_ms)));
});
