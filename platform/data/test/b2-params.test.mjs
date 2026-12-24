import { test } from "node:test";
import assert from "node:assert/strict";
import { buildUrl, canonicalParams, makeMacros, splitCanonical } from "../src/params.mjs";
import { mini } from "./b2-util.mjs";

const cat = mini();
const q = (raw, src = "quakes") => canonicalParams(src, cat, raw);
const BAD = { ok: false, error: "bad params" };

test("defaults are applied before the key; order does not matter", () => {
  assert.equal(q({}).canonical, "min=2.5&window=day");
  assert.equal(q({ window: "day" }).canonical, "min=2.5&window=day");
  assert.equal(q([["window", "hour"], ["min", "all"]]).canonical, "min=all&window=hour");
  assert.equal(q(new URLSearchParams("min=4.5")).canonical, "min=4.5&window=day");
  assert.equal(q(null).canonical, "min=2.5&window=day");
  assert.deepEqual([...q({}).values], [["min", "2.5"], ["window", "day"]]);
  assert.equal(canonicalParams("space-wind", cat, []).canonical, "");
});

test("hostile and malformed values are all refused", () => {
  const bads = [
    { window: "" }, { window: "Day" }, { window: "day " }, { window: " day" }, { window: "day\n" }, { window: "da\0y" },
    { window: "%64ay" }, { window: "../day" }, { window: ".." }, { window: "." }, { window: "day/../week" },
    { window: "day\\x" }, { window: "ｄａｙ" }, { window: "day" + "a".repeat(100) }, { window: "week#x" }, { window: "day?x=1" },
    { window: "da\u0443" }, { window: "day\u200b" }, { window: 5 }, { window: null }, { window: undefined }, { window: {} }, { window: ["day"] },
    { min: "2,5" }, { min: "２.５" }, { min: "2.5\u0000" }, { min: "%32.5" }, { min: "ALL" },
    { "min[]": "1" }, { "min[0]": "1" }, { __proto__x: "1" }, { unknown: "1" }, { "": "x" }, { "window ": "day" },
    { constructor: "x" }, { prototype: "x" }, { toString: "x" }, { hasOwnProperty: "x" },
    { "%77indow": "day" }, { wіndow: "day" }, // cyrillic i
  ];
  for (const raw of bads) assert.deepEqual(q(raw), BAD, JSON.stringify(raw));
  // a real own "__proto__" key from JSON.parse
  assert.deepEqual(q(JSON.parse('{"__proto__": "x"}')), BAD);
  assert.deepEqual(q([["__proto__", "x"]]), BAD);
  assert.deepEqual(q([["constructor", "day"]]), BAD);
});

test("duplicates are refused, in every form", () => {
  assert.deepEqual(q([["window", "day"], ["window", "hour"]]), BAD);
  assert.deepEqual(q(new URLSearchParams("window=day&window=hour")), BAD);
  assert.deepEqual(q(new URLSearchParams("window=day&window=day")), BAD);
  assert.deepEqual(q({ window: ["day", "hour"] }), BAD);
  assert.deepEqual(q([["min", "1.0"], ["min", "1.0"]]), BAD);
});

test("non-query inputs are refused", () => {
  assert.deepEqual(q("window=day"), BAD);
  assert.deepEqual(q(7), BAD);
  assert.deepEqual(q([["a"]]), BAD);
  assert.deepEqual(q([["window", "day", "x"]]), BAD);
  assert.deepEqual(q([["window", "day"]], "nope"), BAD);
  assert.deepEqual(canonicalParams(undefined, cat, []), BAD);
  assert.deepEqual(q(Array.from({ length: 200 }, (_, i) => [`p${i}`, "x"])), BAD);
});

test("list ids: exact, case-sensitive; required without a default", () => {
  const t = (raw) => canonicalParams("tides-now", cat, raw);
  assert.equal(t({ station: "9414290" }).canonical, "station=9414290");
  assert.deepEqual(t({}), BAD);
  assert.deepEqual(t({ station: "9414291" }), BAD);
  assert.deepEqual(t({ station: "941429" }), BAD);
  assert.deepEqual(t({ station: "９４１４２９０" }), BAD);
  assert.deepEqual(t({ station: "9414290/../x" }), BAD);
  assert.deepEqual(t({ station: "9414290", extra: "1" }), BAD);
});

test("patterns match the whole value; max_len holds", () => {
  const p = (raw) => canonicalParams("pat", cat, raw);
  assert.equal(p({ site: "12345678" }).canonical, "d=1&site=12345678");
  assert.equal(p({ site: "12345678", d: "12.5" }).canonical, "d=12.5&site=12345678");
  assert.deepEqual(p({ site: "123456789" }), BAD);
  assert.deepEqual(p({ site: "1234567" }), BAD);
  assert.deepEqual(p({ site: "12345678\n" }), BAD);
  assert.deepEqual(p({ site: "12345678", d: "1234" }), BAD);
  assert.deepEqual(p({ site: "12345678", d: ".." }), BAD);
  // a loose (unanchored) pattern in a bad file still cannot let a partial match through
  const loose = { sources: new Map([["l", { params: { a: { pattern: "[0-9]+", max_len: 5 } } }]]), lists: new Map() };
  assert.deepEqual(canonicalParams("l", loose, { a: "12x" }), BAD);
  assert.equal(canonicalParams("l", loose, { a: "123" }).canonical, "a=123");
  const broken = { sources: new Map([["l", { params: { a: { pattern: "(" } } }]]), lists: new Map() };
  assert.deepEqual(canonicalParams("l", broken, { a: "1" }), BAD);
});

test("a bad default is refused rather than used", () => {
  const c = { sources: new Map([["l", { params: { a: { enum: ["x"], default: "y" } } }]]), lists: new Map() };
  assert.deepEqual(canonicalParams("l", c, {}), BAD);
});

test("splitCanonical", () => {
  assert.deepEqual(splitCanonical(""), []);
  assert.deepEqual(splitCanonical("a=1&b=2"), [["a", "1"], ["b", "2"]]);
  assert.equal(splitCanonical("a"), null);
  assert.equal(splitCanonical(5), null);
  assert.equal(splitCanonical("a=" + "x".repeat(2000)), null);
});

const part = cat.sources.get("quakes").parts[0];

test("buildUrl substitutes only validated values", () => {
  const v = q({ window: "week", min: "significant" }).values;
  assert.equal(buildUrl(part, v, makeMacros(0)), "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/significant_week.geojson");
  const t = cat.sources.get("tides-now").parts[0];
  const tv = canonicalParams("tides-now", cat, { station: "9414290" }).values;
  assert.match(buildUrl(t, tv, makeMacros(0)), /station=9414290&date=latest/);
});

test("macros: today_utc and offsets; unknown throws", () => {
  const m = makeMacros(Date.UTC(2026, 11, 31, 23, 0) / 1000);
  assert.equal(m.get("today_utc"), "20261231");
  assert.equal(m.get("today_utc_plus2"), "20270102");
  assert.equal(m.get("today_utc_minus1"), "20261230");
  const p = { hosts: ["h.gov"], url: "https://h.gov/a/{today_utc}/{today_utc_plus2}" };
  assert.equal(buildUrl(p, new Map(), m), "https://h.gov/a/20261231/20270102");
  assert.throws(() => buildUrl({ hosts: ["h.gov"], url: "https://h.gov/{nope}" }, new Map(), m));
  assert.throws(() => buildUrl({ hosts: ["h.gov"], url: "https://h.gov/{a" }, new Map(), m));
});

test("buildUrl refuses unsafe values even if a caller bypasses canonicalParams", () => {
  const p = { hosts: ["h.gov"], url: "https://h.gov/a/{x}" };
  for (const bad of ["a/b", "..", ".", "a?b", "a#b", "a@b", "a\\b", "a%2eb", "", "a b", "é", "x".repeat(33), 5, null]) {
    assert.throws(() => buildUrl(p, new Map([["x", bad]]), new Map()), undefined, String(bad));
  }
  // host built from a value cannot be changed or escaped
  assert.throws(() => buildUrl({ hosts: ["h.gov"], url: "https://{x}/a" }, new Map([["x", "evil.com"]]), new Map()));
  assert.throws(() => buildUrl({ hosts: ["h.gov"], url: "http://h.gov/a" }, new Map(), new Map()));
  assert.throws(() => buildUrl({ hosts: ["other.gov"], url: "https://h.gov/a" }, new Map(), new Map()));
  assert.throws(() => buildUrl({ hosts: ["h.gov"], url: "https://u@h.gov/a" }, new Map(), new Map()));
  assert.throws(() => buildUrl({ hosts: ["h.gov"], url: "https://h.gov:444/a" }, new Map(), new Map()));
  assert.throws(() => buildUrl({ hosts: ["h.gov"], url: "https://h.gov/a/./b" }, new Map(), new Map()));
});

// Seeded generator: no accepted value may ever put a char outside the safe set into a URL.
function lcg(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

test("randomized: accepted values are always safe, and URLs keep their shape", () => {
  const rnd = lcg(20261223);
  const alphabet = ["a", "b", "z", "0", "5", "9", ".", "-", "_", "/", "\\", "%", "?", "#", "@", ":", " ", "\n", "\0", "é", "ｑ", "２", "\u202e", "&", "=", "[", "]", "{", "}"];
  const pcat = cat;
  let accepted = 0;
  for (let i = 0; i < 20000; i++) {
    const len = 1 + Math.floor(rnd() * 12);
    let v = "";
    for (let j = 0; j < len; j++) v += alphabet[Math.floor(rnd() * alphabet.length)];
    for (const [src, name] of [["pat", "site"], ["pat", "d"], ["quakes", "min"], ["quakes", "window"], ["tides-now", "station"]]) {
      const raw = { [name]: v };
      if (src === "pat") raw.site ??= "12345678";
      if (src === "tides-now") raw.station = v;
      const r = canonicalParams(src, pcat, raw);
      if (!r.ok) continue;
      accepted++;
      assert.match(r.canonical, /^[A-Za-z0-9_.&=-]*$/);
      for (const val of r.values.values()) assert.match(val, /^[A-Za-z0-9_.-]{1,32}$/);
      const part = pcat.sources.get(src).parts[0];
      const url = buildUrl(part, r.values, makeMacros(0));
      const host = new URL(url).hostname;
      assert.ok(part.hosts.includes(host));
      assert.match(url, /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9_.\/?&=-]*$/);
    }
  }
  assert.ok(accepted > 100);
});
