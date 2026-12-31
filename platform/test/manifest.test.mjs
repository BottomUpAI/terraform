import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { validateManifest } from "../src/manifest.mjs";

const dir = new URL("./fixtures/manifests/", import.meta.url);
const files = readdirSync(dir);
const load = (n) => {
  const raw = readFileSync(new URL(files.find((f) => f.startsWith(`case-${n}-`)), dir));
  return { obj: JSON.parse(raw.toString("utf8")), len: raw.length };
};
const valid = load(1).obj;
const edit = (f) => {
  const m = structuredClone(valid);
  f(m);
  return m;
};
const small = 2 * 1024;
const bad = (obj, len = small) => {
  const r = validateManifest(obj, len);
  assert.equal(r.ok, false, "expected invalid");
  assert.ok(r.problems.length > 0 && r.problems.every((p) => typeof p === "string" && p));
  return r.problems;
};
const good = (obj, len = small) => {
  const r = validateManifest(obj, len);
  assert.equal(r.ok, true, r.problems?.join("; "));
  return r.manifest;
};

test("case 1: the night-shift sketch is valid", () => {
  const { obj, len } = load(1);
  good(obj, len);
});
test("case 2: platform 2 is invalid", () => {
  const { obj, len } = load(2);
  bad(obj, len);
});
test("case 3: an unknown top-level key is invalid", () => {
  const { obj, len } = load(3);
  bad(obj, len);
});
test("case 4: ai without auth is invalid", () => {
  const { obj, len } = load(4);
  bad(obj, len);
});
test("case 5: a template slot outside the allowed ones is invalid", () => {
  const { obj, len } = load(5);
  bad(obj, len);
});
test("case 6: posts.themes in a moot recipe is invalid", () => {
  const { obj, len } = load(6);
  bad(obj, len);
});
test("case 7: a cap over its limit is invalid", () => {
  const { obj, len } = load(7);
  bad(obj, len);
});
test("case 8: store_since above store_version is invalid", () => {
  const { obj, len } = load(8);
  bad(obj, len);
});
test("case 9: a 33 KB file is invalid", () => {
  // Generated rather than stored: the valid manifest padded with whitespace to 33 KB.
  const padded = JSON.stringify(valid) + " ".repeat(33 * 1024 - JSON.stringify(valid).length);
  const len = Buffer.byteLength(padded);
  assert.equal(len, 33 * 1024);
  bad(JSON.parse(padded), len);
  good(valid, 32 * 1024);
});
test("case 10: 21 choices is invalid", () => {
  const { obj, len } = load(10);
  bad(obj, len);
});

test("template_hash changes when the template changes", () => {
  const a = good(valid).recipes.room.template_hash;
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.equal(good(valid).recipes.room.template_hash, a);
  const b = good(edit((m) => (m.recipes.room.template += " more {{posts.themes}}"))).recipes.room.template_hash;
  assert.notEqual(a, b);
  const c = good(edit((m) => (m.recipes.room.max_tokens = 601))).recipes.room.template_hash;
  assert.notEqual(a, c);
});

test("defaults filled", () => {
  const m = good(
    edit((x) => {
      delete x.recipes.creature.size;
      delete x.recipes.room.max_tokens;
    }),
  );
  assert.equal(m.recipes.creature.size, "1024x1024");
  assert.equal(m.recipes.room.max_tokens, 600);
  assert.equal("max_tokens" in m.recipes.creature, false);
  assert.equal("size" in m.recipes.room, false);
});

test("the input is not modified", () => {
  const m = edit((x) => delete x.recipes.room.max_tokens);
  const before = JSON.stringify(m);
  good(m);
  assert.equal(JSON.stringify(m), before);
});

test("rules the shared cases do not reach", () => {
  const cases = {
    "not an object": [],
    "platform true": edit((m) => (m.platform = true)),
    "empty title": edit((m) => (m.title = "")),
    "title of 81": edit((m) => (m.title = "x".repeat(81))),
    "lone surrogate title": edit((m) => (m.title = "\ud800")),
    "empty uses": edit((m) => (m.uses = [])),
    "repeated uses": edit((m) => (m.uses = ["auth", "auth", "ai"])),
    "unknown use": edit((m) => (m.uses = ["auth", "dm"])),
    "empty recipes": edit((m) => (m.recipes = {})),
    "ai without recipes": edit((m) => delete m.recipes),
    "recipes without ai": edit((m) => (m.uses = ["auth", "bsky.moots", "bsky.posts", "store"])),
    "17 recipes": edit((m) => {
      m.recipes = {};
      for (let i = 0; i < 17; i++) m.recipes[`r${i}`] = { kind: "text", input: "none", template: "hi" };
    }),
    "bad recipe name": edit((m) => (m.recipes.Room = m.recipes.room)),
    "recipe not an object": edit((m) => (m.recipes.room = "x")),
    "bad kind": edit((m) => (m.recipes.room.kind = "video")),
    "kind a list": edit((m) => (m.recipes.room.kind = [])),
    "missing input": edit((m) => delete m.recipes.room.input),
    "input a list": edit((m) => (m.recipes.room.input = [])),
    "input an inherited name": edit((m) => (m.recipes.room.input = "constructor")),
    "moot input without bsky.moots": edit((m) => (m.uses = ["auth", "bsky.posts", "ai", "store"])),
    "posts input without bsky.posts": edit((m) => (m.uses = ["auth", "bsky.moots", "ai", "store"])),
    "missing template": edit((m) => delete m.recipes.room.template),
    "empty template": edit((m) => (m.recipes.room.template = "")),
    "template of 4001": edit((m) => (m.recipes.room.template = "x".repeat(4001))),
    "stray open braces": edit((m) => (m.recipes.room.template = "a {{ b")),
    "stray close braces": edit((m) => (m.recipes.room.template = "a }} b")),
    "size on text": edit((m) => (m.recipes.room.size = "1024x1024")),
    "bad size": edit((m) => (m.recipes.creature.size = "512x512")),
    "max_tokens on image": edit((m) => (m.recipes.creature.max_tokens = 10)),
    "max_tokens 0": edit((m) => (m.recipes.room.max_tokens = 0)),
    "max_tokens 1001": edit((m) => (m.recipes.room.max_tokens = 1001)),
    "max_tokens 1.5": edit((m) => (m.recipes.room.max_tokens = 1.5)),
    "unknown recipe key": edit((m) => (m.recipes.room.extra = 1)),
    "5 choice params": edit((m) => (m.recipes.room.choices = { a: ["x"], b: ["x"], c: ["x"], d: ["x"], e: ["x"] })),
    "choices a list": edit((m) => (m.recipes.room.choices = [])),
    "bad param name": edit((m) => (m.recipes.room.choices = { Mood: ["x"] })),
    "empty choice list": edit((m) => (m.recipes.room.choices = { mood: [] })),
    "choice of 81": edit((m) => (m.recipes.room.choices = { mood: ["x".repeat(81)] })),
    "empty choice": edit((m) => (m.recipes.room.choices = { mood: [""] })),
    "choice not a string": edit((m) => (m.recipes.room.choices = { mood: [1] })),
    "choice lone surrogate": edit((m) => (m.recipes.room.choices = { mood: ["\udc00"] })),
    "param slot without choice": edit((m) => (m.recipes.room.template = "{{params.mood}}")),
    "store_version 0": edit((m) => (m.store_version = 0)),
    "store_version 1001": edit((m) => (m.store_version = 1001)),
    "store without version": edit((m) => delete m.store_version),
    "store without since": edit((m) => delete m.store_since),
    "store_since 0": edit((m) => (m.store_since = 0)),
    "store_version without store": edit((m) => (m.uses = ["auth", "bsky.moots", "bsky.posts", "ai"])),
    "store_change without store": edit((m) => {
      m.uses = ["auth", "bsky.moots", "bsky.posts", "ai"];
      delete m.store_version;
      delete m.store_since;
      m.store_change = "reset";
    }),
    "bad store_change": edit((m) => (m.store_change = "wipe")),
    "caps a list": edit((m) => (m.caps = [])),
    "unknown cap": edit((m) => (m.caps = { other: 1 })),
    "negative cap": edit((m) => (m.caps = { ai_usd_per_app_month: -1 })),
    "month cap 101": edit((m) => (m.caps = { ai_usd_per_app_month: 101 })),
    "month cap 100.01": edit((m) => (m.caps = { ai_usd_per_app_month: 100.01 })),
    "cap infinite": edit((m) => (m.caps = { ai_usd_per_app_month: Infinity })),
    "cap a string": edit((m) => (m.caps = { ai_usd_per_app_month: "1" })),
  };
  for (const [label, obj] of Object.entries(cases)) {
    assert.equal(validateManifest(obj, small).ok, false, label);
  }
});

test("accepted edge values", () => {
  good(edit((m) => (m.platform = 1.0)));
  good(edit((m) => (m.recipes.room.max_tokens = 1000)));
  good(edit((m) => (m.recipes.room.max_tokens = 1.0)));
  good(edit((m) => (m.store_version = 1000)), small);
  good(edit((m) => (m.store_change = "migrate")));
  good(edit((m) => (m.caps = { ai_usd_per_player_day: 0, ai_usd_per_app_month: 100.0 })));
  good(edit((m) => (m.title = "x".repeat(80))));
  good(edit((m) => (m.recipes.room.template = "x".repeat(4000))));
  good(edit((m) => (m.recipes.room.choices = { mood: ["calm", "x".repeat(80)] })));
  good(edit((m) => (m.recipes.room.template += " {{params.mood}}") && (m.recipes.room.choices = { mood: ["calm"] })));
});

test("lengths count UTF-16 units", () => {
  // 40 emoji are 80 units; 41 are 82.
  good(edit((m) => (m.title = "\u{1F600}".repeat(40))));
  bad(edit((m) => (m.title = "\u{1F600}".repeat(41))));
});

test("a recipe named like an object prototype member is kept as data", () => {
  const m = good(
    edit((x) => {
      x.recipes = JSON.parse('{"__proto__": {"kind":"text","input":"none","template":"hi"}}');
    }),
  );
  assert.deepEqual(Object.keys(m.recipes), ["__proto__"]);
  assert.equal(Object.getPrototypeOf(m.recipes), Object.prototype);
});

test("reference and shared: on image recipes with input moot only", () => {
  const portrait = { kind: "image", input: "moot", template: "A creature drawn from this picture, shaped by {{moot.motifs}}." };
  const withPortrait = (r) => edit((m) => (m.recipes.portrait = { ...portrait, ...r }));
  const problems = (r) => bad(withPortrait(r));
  const REF = "recipe portrait: reference must be avatar, on an image recipe with input moot";
  const SHARED = "recipe portrait: shared must be true, on an image recipe with input moot";
  const CHOICES = "recipe portrait: a shared recipe can't have choices";
  for (const [label, r, want] of [
    ["reference other", { reference: "banner" }, REF],
    ["reference true", { reference: true }, REF],
    ["reference on text", { kind: "text", reference: "avatar" }, REF],
    ["reference on posts", { input: "player.posts", template: "x {{posts.themes}}", reference: "avatar" }, REF],
    ["reference on none", { input: "none", template: "x", reference: "avatar" }, REF],
    ["shared false", { shared: false }, SHARED],
    ["shared a string", { shared: "true" }, SHARED],
    ["shared 1", { shared: 1 }, SHARED],
    ["shared on text", { kind: "text", shared: true }, SHARED],
    ["shared on posts", { input: "player.posts", template: "x {{posts.themes}}", shared: true }, SHARED],
    ["shared on none", { input: "none", template: "x", shared: true }, SHARED],
    ["shared with choices", { shared: true, choices: { mood: ["calm"] } }, CHOICES],
    ["shared with choices, no slot", { shared: true, choices: { mood: ["calm"] }, template: "x {{params.mood}}" }, CHOICES],
  ]) {
    assert.ok(problems(r).includes(want), `${label}: ${problems(r).join("; ")}`);
  }
  // posts.themes stays impossible in a moot recipe, shared or not.
  assert.ok(problems({ shared: true, template: "x {{posts.themes}}" }).includes("recipe portrait: template has a slot it may not use"));
  // Accepted, and kept in the normalized recipe only when present.
  const m = good(withPortrait({ reference: "avatar", shared: true }));
  assert.equal(m.recipes.portrait.reference, "avatar");
  assert.equal(m.recipes.portrait.shared, true);
  assert.equal("reference" in m.recipes.creature, false);
  assert.equal("shared" in m.recipes.creature, false);
  good(withPortrait({ reference: "avatar" }));
  good(withPortrait({ shared: true }));
  // template_hash: unchanged without reference (so existing gens stay), changed with it; shared doesn't enter it.
  const plain = good(withPortrait({})).recipes.portrait.template_hash;
  assert.equal(plain, createHash("sha256").update(JSON.stringify([portrait.template, "image", "moot", "1024x1024", null])).digest("hex").slice(0, 16));
  assert.equal(good(withPortrait({ shared: true })).recipes.portrait.template_hash, plain);
  assert.notEqual(good(withPortrait({ reference: "avatar" })).recipes.portrait.template_hash, plain);
});

test("background: transparent only, on any image recipe", () => {
  const portrait = { kind: "image", input: "moot", template: "A creature shaped by {{moot.motifs}}." };
  const withPortrait = (r) => edit((m) => (m.recipes.portrait = { ...portrait, ...r }));
  const BG = "recipe portrait: background must be transparent, on an image recipe";
  for (const r of [{ background: "opaque" }, { background: true }, { background: null }, { kind: "text", background: "transparent" }]) {
    assert.ok(bad(withPortrait(r)).includes(BG), JSON.stringify(r));
  }
  const m = good(withPortrait({ background: "transparent" }));
  assert.equal(m.recipes.portrait.background, "transparent");
  assert.equal("background" in m.recipes.creature, false);
  good(withPortrait({ input: "none", template: "A lamp.", background: "transparent" }));
  // It asks for another picture, so it has another hash; a recipe without it hashes as before (the test above).
  assert.notEqual(m.recipes.portrait.template_hash, good(withPortrait({})).recipes.portrait.template_hash);
});

test("a missing or malformed byte length fails closed", () => {
  const { obj, len } = load(1);
  assert.equal(validateManifest(obj, len).ok, true);
  for (const bad of [undefined, null, NaN, -1, "10", "", 1.5, [], true]) {
    assert.equal(validateManifest(obj, bad).ok, false, String(bad));
  }
});
