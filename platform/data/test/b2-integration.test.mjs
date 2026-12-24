// The fetcher over the real catalog (files on disk), the real pick language and
// the real fixtures, with a fake safeFetch that serves each part's recorded
// upstream answer. Also: the real safeFetch accepts the requests the fetcher builds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadCatalogFromDisk } from "../src/catalog-disk.mjs";
import { createFetcher } from "../src/fetcher.mjs";
import { createSafeFetch } from "../src/safefetch.mjs";
import { canonicalParams, buildUrl, makeMacros } from "../src/params.mjs";
import { readRow, rowData } from "../src/cachedb.mjs";
import { clock as mkClock, newDb } from "./b2-util.mjs";

const dir = fileURLToPath(new URL("..", import.meta.url));
const catalog = loadCatalogFromDisk(dir);
const fixture = (id) => JSON.parse(readFileSync(`${dir}/fixtures/${id}.upstream.json`, "utf8"));

test("the catalog has the seven sources", () => {
  assert.deepEqual([...catalog.ids].sort(), ["quakes", "river-now", "space-kp", "space-wind", "tides-next", "tides-now", "weather-now"]);
});

for (const id of ["quakes", "river-now", "space-kp", "space-wind", "tides-next", "tides-now", "weather-now"]) {
  test(`${id}: refresh writes a row with exactly the declared output fields`, async () => {
    const src = catalog.sources.get(id);
    const doc = fixture(id);
    const docs = src.parts.length === 1 ? [doc] : doc; // merged sources: one recorded answer per part, in order
    const { db, clock } = newDb(mkClock());
    const urls = [];
    const safeFetch = async (req) => {
      urls.push(req.url);
      const i = src.parts.findIndex((p) => buildUrl(p, parsed.values, makeMacros(clock.now())) === req.url);
      assert.ok(i >= 0, "the url is one the template makes");
      return { ok: true, json: docs[i], bytes: 1, contentType: "application/json" };
    };
    const parsed = canonicalParams(src, catalog, []);
    assert.equal(parsed.ok, true, "the defaults alone are a valid request");
    const f = createFetcher({ catalog, db, clock, safeFetch, log() {} });
    const r = await f.refresh({ source: id, params: parsed.canonical, member: true });
    assert.deepEqual(r, { ok: true, fetched_at: clock.now() });
    const row = await readRow(db, id, parsed.canonical);
    const data = rowData(row);
    const declared = src.parts.flatMap((p) => Object.keys(p.pick)).sort();
    assert.deepEqual(Object.keys(data).sort(), declared);
    assert.ok(Object.values(data).some((v) => v !== null), "something resolved");
    assert.ok(row.data.length < 100_000);
    assert.equal(urls.length, src.parts.length);
  });

  test(`${id}: the real safeFetch accepts the request (and refuses a private address)`, async () => {
    const src = catalog.sources.get(id);
    const { db, clock } = newDb(mkClock());
    const seen = [];
    const real = createSafeFetch({ lookup: async (h) => { seen.push(h); return [{ address: "10.0.0.1", family: 4 }]; } });
    const f = createFetcher({ catalog, db, clock, safeFetch: real, log() {} });
    const parsed = canonicalParams(src, catalog, []);
    const r = await f.refresh({ source: id, params: parsed.canonical, member: true });
    assert.deepEqual(r, { ok: false, reason: "address_refused" }, "reached the address check, so the request was well formed");
    assert.ok(seen.length >= 1 && seen.every((h) => src.parts.some((p) => p.hosts.includes(h))));
  });
}

test("every listed value of every param builds a safe URL for its source", () => {
  for (const [id, src] of catalog.sources) {
    for (const [name, rule] of Object.entries(src.params)) {
      const vals = rule.enum ?? (rule.list ? catalog.lists.get(rule.list).items.map((i) => i.id) : []);
      for (const v of vals) {
        const p = canonicalParams(src, catalog, { [name]: v });
        assert.equal(p.ok, true, `${id} ${name}=${v}`);
        for (const part of src.parts) buildUrl(part, p.values, makeMacros(1_800_000_000));
      }
    }
  }
});
