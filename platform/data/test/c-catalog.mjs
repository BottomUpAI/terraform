// A hand-made mini catalog in the contract's shape (so the gate tests do not depend on the real sources).
export function buildCatalogForTests() {
  const licence = (id) => ({ name: `Licence ${id}`, url: `https://example.gov/${id}`, credit: `Credit for ${id}`, rules: "r", redistribute: true });
  const quakes = {
    id: "quakes",
    summary: "quakes",
    method: "GET",
    parts: [],
    params: { window: { enum: ["hour", "day", "week"], default: "day" }, min: { enum: ["all", "2.5", "4.5"], default: "2.5" } },
    limits: { max_bytes: 1000, timeout_s: 3, min_interval_s: 60, max_variants: 15 },
    cache: { ttl_s: 120, max_stale_s: 3600, on_error: "serve_stale" },
    licence: { ...licence("quakes"), notice: "Automatic locations can change." },
  };
  const kp = {
    id: "space-kp",
    summary: "kp",
    method: "GET",
    parts: [],
    params: {},
    limits: { max_bytes: 1000, timeout_s: 3, min_interval_s: 60, max_variants: 1 },
    cache: { ttl_s: 900, max_stale_s: 7200, on_error: "serve_stale" },
    licence: licence("space-kp"),
  };
  const tides = {
    id: "tides-now",
    summary: "tides",
    method: "GET",
    parts: [],
    params: { station: { list: "stations" } },
    limits: { max_bytes: 1000, timeout_s: 3, min_interval_s: 60, max_variants: 15 },
    cache: { ttl_s: 360, max_stale_s: 3600, on_error: "serve_stale" },
    licence: licence("tides-now"),
  };
  const sources = new Map([quakes, kp, tides].map((s) => [s.id, s]));
  const lists = new Map([["stations", { id: "stations", title: "Harbours", items: [{ id: "9414290", name: "San Francisco", lat: 37.8, lon: -122.4 }, { id: "x1", name: "Nowhere" }] }]]);
  return { sources, lists, ids: [...sources.keys()].sort() };
}
