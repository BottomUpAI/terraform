// Shared test helpers for the B2 tests: a mini catalog in the contract's shape,
// a controllable clock, and fakes for safeFetch and the pick module.
import { memoryDb } from "../../src/db.mjs";

export function mini() {
  const quakes = {
    id: "quakes",
    parts: [{ hosts: ["earthquake.usgs.gov"], url: "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/{min}_{window}.geojson", accept: ["application/json"], pick: { events: { from: "features[*]", limit: 100, fields: { id: { from: "id", type: "string", max_len: 24 }, mag: { from: "properties.mag", type: "number" } } } } }],
    params: { window: { enum: ["hour", "day", "week"], default: "day" }, min: { enum: ["all", "1.0", "2.5", "4.5", "significant"], default: "2.5" } },
    limits: { max_bytes: 1048576, timeout_s: 5, min_interval_s: 60, max_variants: 3 },
    cache: { ttl_s: 120, max_stale_s: 10800, on_error: "serve_stale" },
    client: { user_agent: "akmon-platform/1" },
  };
  const tides = {
    id: "tides-now",
    parts: [{ hosts: ["api.tidesandcurrents.noaa.gov"], url: "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?station={station}&date=latest&application=akmon-platform", accept: ["application/json"], pick: { lvl: { from: "data[0].v", type: "number", transforms: ["to_number"] } } }],
    params: { station: { list: "stations" } },
    limits: { max_bytes: 10000, timeout_s: 2, min_interval_s: 30, max_variants: 50 },
    cache: { ttl_s: 360, max_stale_s: 3600, on_error: "serve_stale" },
    client: { user_agent: "akmon-platform/1" },
  };
  const wind = {
    id: "space-wind",
    parts: [
      { hosts: ["services.swpc.noaa.gov"], url: "https://services.swpc.noaa.gov/products/summary/solar-wind-speed.json", accept: ["application/json"], pick: { speed: { from: "[0].proton_speed", type: "number" } } },
      { hosts: ["services.swpc.noaa.gov"], url: "https://services.swpc.noaa.gov/products/summary/solar-wind-mag-field.json", accept: ["application/json"], pick: { bt: { from: "[0].bt", type: "number" } } },
    ],
    params: {},
    limits: { max_bytes: 10000, timeout_s: 5, min_interval_s: 60, max_variants: 1 },
    cache: { ttl_s: 120, max_stale_s: 3600, on_error: "serve_stale" },
    client: { user_agent: "akmon-platform/1" },
  };
  const pat = {
    id: "pat",
    parts: [{ hosts: ["example.gov"], url: "https://example.gov/x/{site}/{d}", accept: ["application/json"], pick: { v: { from: "v", type: "number" } } }],
    params: { site: { pattern: "^[0-9]{8}$", max_len: 8 }, d: { pattern: "^[0-9]{1,3}(\\.[0-9]{1,2})?$", max_len: 6, default: "1" } },
    limits: { max_bytes: 10000, timeout_s: 3, min_interval_s: 10, max_variants: 5 },
    cache: { ttl_s: 60, max_stale_s: 600, on_error: "serve_stale" },
    client: { user_agent: "akmon-platform/1" },
  };
  const stations = { id: "stations", title: "Stations", items: [{ id: "9414290", name: "SF" }, { id: "8518750", name: "NY" }] };
  const sources = new Map([quakes, tides, wind, pat].map((s) => [s.id, s]));
  return { sources, lists: new Map([["stations", stations]]), ids: [...sources.keys()] };
}

export function clock(t = 1_800_000_000) {
  let now = t;
  return { now: () => now, set: (s) => { now = s; }, advance: (s) => { now += s; } };
}

export function newDb(c = clock()) {
  return { clock: c, db: memoryDb({ clock: c }) };
}

// A pick module whose "compiled" spec is the spec and whose picker takes `json.value` when present.
export const fakePick = {
  compilePick: (spec) => spec,
  pickDocument: (spec, json) => (json && typeof json === "object" && Object.hasOwn(json, "value") ? { ok: true, value: json.value } : { ok: false, reason: "no_match" }),
  mergeParts: (vs) => Object.assign(Object.create(null), ...vs),
};

export const okJson = (value) => ({ ok: true, json: { value }, bytes: 10, contentType: "application/json" });
