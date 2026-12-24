// "A source is added only by a reviewed change to one list": the catalog is built purely from
// the files handed to it (sources/*.json, lists/*.json). Nothing reads sources from the
// environment, an event or a request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCatalogFromDisk, readCatalogFiles } from "../src/catalog-disk.mjs";
import { buildCatalog } from "../src/catalog.mjs";
import { validateCatalog } from "../src/validate-source.mjs";

const dataDir = fileURLToPath(new URL("../", import.meta.url));
const srcDir = fileURLToPath(new URL("../src/", import.meta.url));

function copy() {
  const dir = mkdtempSync(join(tmpdir(), "live-data-catalog-"));
  for (const sub of ["sources", "lists", "fixtures"]) cpSync(join(dataDir, sub), join(dir, sub), { recursive: true });
  return dir;
}
const withCopy = (f) => {
  const dir = copy();
  try {
    return f(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const quakes = () => JSON.parse(readFileSync(join(dataDir, "sources/quakes.json"), "utf8"));

test("a new source file in the directory appears in the catalog, and only then", () => {
  const before = loadCatalogFromDisk(dataDir);
  assert.equal(before.sources.has("quakes-copy"), false);
  withCopy((dir) => {
    const s = { ...quakes(), id: "quakes-copy", fixture: "quakes-copy.upstream.json" };
    writeFileSync(join(dir, "sources/quakes-copy.json"), JSON.stringify(s));
    writeFileSync(join(dir, "fixtures/quakes-copy.upstream.json"), readFileSync(join(dataDir, "fixtures/quakes.upstream.json")));
    const cat = loadCatalogFromDisk(dir);
    assert.ok(cat.sources.has("quakes-copy"));
    assert.deepEqual(cat.ids, [...before.ids, "quakes-copy"].sort());
  });
  assert.equal(loadCatalogFromDisk(dataDir).sources.has("quakes-copy"), false, "the real directory is untouched");
});

test("a malformed source fails the catalog with a message naming the file", () => {
  withCopy((dir) => {
    const s = { ...quakes(), id: "bad-one", fixture: "bad-one.upstream.json", key: { ssm: "x", param: "y" }, licence: { ...quakes().licence, redistribute: false } };
    writeFileSync(join(dir, "sources/bad-one.json"), JSON.stringify(s));
    writeFileSync(join(dir, "fixtures/bad-one.upstream.json"), "{}");
    const r = readCatalogFiles(dir);
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => /^sources\/bad-one\.json: key must be null/.test(p)), r.problems.join("|"));
    assert.ok(r.problems.some((p) => /^sources\/bad-one\.json: licence\.redistribute must be true/.test(p)));
    assert.throws(() => loadCatalogFromDisk(dir), /sources\/bad-one\.json/);
    // the same through validateCatalog directly
    const v = validateCatalog({ sources: { "bad-one": s }, lists: {} });
    assert.equal(v.ok, false);
    assert.ok(v.problems.every((p) => p.startsWith("sources/bad-one.json: ")));
  });
});

test("syntax errors, stray files, a missing fixture and a mismatched id each name their file", () => {
  withCopy((dir) => {
    writeFileSync(join(dir, "sources/broken.json"), "{ not json");
    writeFileSync(join(dir, "sources/notes.txt"), "x");
    writeFileSync(join(dir, "lists/oops.json"), JSON.stringify({ id: "oops", title: "t", items: [{ id: "a", name: "n" }] }));
    writeFileSync(join(dir, "sources/other-name.json"), JSON.stringify({ ...quakes(), fixture: "quakes.upstream.json" }));
    const p = readCatalogFiles(dir).problems.join("\n");
    assert.match(p, /sources\/broken\.json: not readable JSON/);
    assert.match(p, /sources\/notes\.txt: only \.json files/);
    assert.match(p, /lists\/oops\.json: no source uses this list/);
    assert.match(p, /sources\/other-name\.json: id must equal the file name/);
  });
  withCopy((dir) => {
    rmSync(join(dir, "fixtures/quakes.upstream.json"));
    assert.match(readCatalogFiles(dir).problems.join("\n"), /sources\/quakes\.json: fixture file fixtures\/quakes\.upstream\.json is missing/);
  });
});

test("removing a source file removes it from the catalog (the list is the only authority)", () => {
  withCopy((dir) => {
    rmSync(join(dir, "sources/river-now.json"));
    rmSync(join(dir, "fixtures/river-now.upstream.json"));
    // its list is now unused, which is itself a failure: the change is one reviewed edit
    assert.match(readCatalogFiles(dir).problems.join("\n"), /lists\/gauges\.json: no source uses this list/);
    rmSync(join(dir, "lists/gauges.json"));
    const cat = loadCatalogFromDisk(dir);
    assert.equal(cat.sources.has("river-now"), false);
    assert.equal(cat.lists.has("gauges"), false);
  });
});

test("the catalog ignores the environment, and buildCatalog only reads sources and lists", () => {
  const sources = Object.fromEntries(readdirSync(join(dataDir, "sources")).map((f) => [f.slice(0, -5), JSON.parse(readFileSync(join(dataDir, "sources", f), "utf8"))]));
  const lists = Object.fromEntries(readdirSync(join(dataDir, "lists")).map((f) => [f.slice(0, -5), JSON.parse(readFileSync(join(dataDir, "lists", f), "utf8"))]));
  const baseline = buildCatalog({ sources, lists }).ids;
  const saved = { ...process.env };
  try {
    process.env.LIVE_DATA_SOURCES = JSON.stringify({ evil: quakes() });
    process.env.DATA_SOURCES = "evil";
    process.env.SOURCES = "evil";
    const cat = buildCatalog({ sources, lists, event: { data_fetch: { source: "evil" } }, request: { path: "/_platform/v1/data/evil" }, env: { SOURCES: "evil" } });
    assert.deepEqual(cat.ids, baseline);
    assert.equal(cat.sources.has("evil"), false);
    assert.deepEqual(loadCatalogFromDisk(dataDir).ids, baseline);
  } finally {
    for (const k of ["LIVE_DATA_SOURCES", "DATA_SOURCES", "SOURCES"]) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test("the catalog code has no network, no environment, no event and no eval; only the test loader touches disk", () => {
  for (const f of ["validate-source.mjs", "catalog.mjs", "catalog-disk.mjs"]) {
    const code = readFileSync(join(srcDir, f), "utf8").replace(/^\s*\/\/.*$/gm, "");
    for (const bad of [/process\.env/, /\bfetch\s*\(/, /node:https?\b/, /node:net\b/, /\beval\s*\(/, /new Function/, /\bimport\s*\(/, /require\s*\(/, /\bevent\b/]) {
      assert.doesNotMatch(code, bad, `${f} must not contain ${bad}`);
    }
  }
  assert.doesNotMatch(readFileSync(join(srcDir, "catalog.mjs"), "utf8"), /node:fs/);
  assert.doesNotMatch(readFileSync(join(srcDir, "validate-source.mjs"), "utf8"), /node:fs/);
  // nothing in src/ except the loader's own test use imports the disk loader
  for (const f of readdirSync(srcDir)) {
    if (f === "catalog-disk.mjs") continue;
    assert.doesNotMatch(readFileSync(join(srcDir, f), "utf8"), /catalog-disk/, `${f} must not import the disk loader`);
  }
});

// null_if and to_iso_time_utc: the two transforms the SWPC time and USGS sentinel need.
import { compilePick as _compilePick, pickDocument as _pickDocument } from "../src/pick.mjs";
test("null_if turns a source's no-reading sentinel into null, and only that value", () => {
  const spec = _compilePick({ v: { from: "x", type: "number", transforms: ["to_number", { null_if: -999999 }] }, w: { from: "y", type: "number" } });
  assert.equal(_pickDocument(spec, { x: "-999999.00", y: 1 }).value.v, null);
  assert.equal(_pickDocument(spec, { x: "12.5" }).value.v, 12.5);
});
test("space-kp reads SWPC's zone-less times as UTC", () => {
  const spec = _compilePick({ t: { from: "x", type: "time", transforms: ["to_iso_time_utc"] } });
  assert.equal(_pickDocument(spec, { x: "2026-12-22T03:00:00" }).value.t, "2026-12-22T03:00:00Z");
});
