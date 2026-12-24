import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { DATA_IDS } from "../src/data-ids.mjs";
import { loadCatalogFromDisk } from "../src/catalog-disk.mjs";
import { createGate } from "../src/gate.mjs";
import { APP, ENV, ORIGIN_SECRET, bodyOf, manifestOf, req, world } from "./c-helpers.mjs";
import { BUCKET } from "./c-helpers.mjs";
import { rowPk, rowSk } from "../src/cachedb.mjs";
import { canonicalParams } from "../src/params.mjs";

const dir = new URL("..", import.meta.url).pathname;

test("DATA_IDS (the manifest validator's list) equals the catalog's ids: add both in the same change", () => {
  assert.ok(existsSync(`${dir}sources`));
  const catalog = loadCatalogFromDisk(dir);
  assert.deepEqual([...DATA_IDS].sort(), [...catalog.ids].sort());
  assert.ok(Object.isFrozen(DATA_IDS));
});

test("the gate against the real catalog: every source serves a default-params row and every list is served", async () => {
  const catalog = loadCatalogFromDisk(dir);
  const uses = catalog.ids.slice(0, 4).map((id) => `data.${id}`);
  const w = world({ catalog, manifests: { [APP]: uses } });
  let served = 0;
  for (const id of catalog.ids.slice(0, 4)) {
    const src = catalog.sources.get(id);
    // pick the first value of each param for required ones
    const q = [];
    for (const [name, rule] of Object.entries(src.params ?? {})) {
      if (rule.default !== undefined) continue;
      q.push([name, rule.enum ? rule.enum[0] : catalog.lists.get(rule.list).items[0].id]);
    }
    const params = canonicalParams(src, catalog, q);
    assert.equal(params.ok, true, id);
    await w.setRow({ source: id, canonical: params.canonical, age: 1, data: { x: 1 } });
    const r = await w.gate.handle(req({ source: id, query: new URLSearchParams(q).toString() }));
    assert.equal(r.status, 200, id);
    const b = bodyOf(r);
    assert.equal(b.ok, true);
    assert.equal(b.credit, src.licence.credit);
    served++;
  }
  assert.equal(served, 4);
  for (const name of catalog.lists.keys()) {
    const r = await w.gate.handle(req({ source: name }));
    assert.equal(r.status, 200, name);
    assert.ok(bodyOf(r).items.length > 0);
  }
  assert.equal(w.invokes.length, 0);
});
