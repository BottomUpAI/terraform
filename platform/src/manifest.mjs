// Manifest v1: the app.json every app publishes. The builder checks the same rules before it
// publishes; this validator re-checks what the registry holds. Hand-written, no schema library.
//
// Two recipe keys are for creatures drawn from a moot, and only for a recipe
// with kind "image" and input "moot":
//   reference: "avatar"   the moot's avatar goes to the image model as the image
//                         input of an edit call (ai.mjs). "avatar" is the only value.
//   shared: true          one image per moot and recipe, made once and shown to every
//                         invited player of the app whose own list has that moot
//                         (ai.mjs). Only true: false or anything else is a problem
//                         (leave the key out instead). A shared recipe has no
//                         choices, so nothing a player picks can reach it; with
//                         input "moot" it already can't use {{posts.themes}}.
// And one for any image recipe:
//   background: "transparent"   the picture comes back with nothing behind it (a PNG with
//                         alpha). The only value; without the key the model decides.
// Each is in the normalized recipe only when present, and `reference` and `background` join
// template_hash only when present, so a recipe without them hashes as before.
import { createHash } from "node:crypto";

export const MAX_MANIFEST_BYTES = 32 * 1024;
// `data.<id>` in uses names a live-data source (plans/live-data.md); at most this many per app.
export const MAX_DATA_USES = 4;
// Any well-formed id is accepted here, known or not: a source removed from the catalog later must not make the
// manifests that name it fail (login, store and "Delete my data" would 404 for that app). Only the gate (its
// catalog) and the builder (sources.json) refuse an unknown id.
const DATA_ID = /^[a-z0-9][a-z0-9-]{0,30}$/;

const MANIFEST_KEYS = new Set(["platform", "title", "uses", "recipes", "store_version", "store_since", "store_change", "caps"]);
const USES = ["auth", "bsky.moots", "bsky.posts", "ai", "store", "interview"];
const RECIPE_KEYS = new Set(["kind", "input", "template", "size", "max_tokens", "choices", "reference", "shared", "background"]);
const REFERENCES = ["avatar"];
const RECIPE_NAME = /^[a-z0-9_-]{1,32}$/;
const PARAM_NAME = /^[a-z0-9_]{1,32}$/;
const IMAGE_SIZES = ["1024x1024", "1536x1024", "1024x1536"];
const DEFAULT_SIZE = "1024x1024";
const DEFAULT_MAX_TOKENS = 600;
const INPUT_NEEDS = new Map([
  ["moot", "bsky.moots"],
  ["player.posts", "bsky.posts"],
  ["none", null],
]);
const INPUT_SLOTS = new Map([
  ["moot", ["moot.handle", "moot.display_name", "moot.motifs"]],
  ["player.posts", ["posts.themes"]],
  ["none", []],
]);
const CAP_LIMITS = new Map([
  ["ai_usd_per_player_day", 5],
  ["ai_usd_per_app_month", 100],
]);

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
// JSON has one number type: 1.0 is the integer 1.
const isInt = (v) => typeof v === "number" && Number.isInteger(v);
const isNumber = (v) => typeof v === "number" && Number.isFinite(v);
// Well-formed text of lo..hi UTF-16 units (JS .length); lone surrogates are refused.
const isText = (v, lo, hi) => typeof v === "string" && v.isWellFormed() && v.length >= lo && v.length <= hi;

// Untrusted key names, made safe to log and send: printable ASCII, short.
const shown = (keys) =>
  [...keys]
    .map((k) => k.replace(/[^\x20-\x7e]/g, "?").slice(0, 40))
    .sort()
    .join(", ")
    .slice(0, 80);

function recipeProblems(name, r, uses, out) {
  if (!RECIPE_NAME.test(name)) return ["a recipe name isn't 1-32 of a-z, 0-9, _ and -"];
  if (!isObject(r)) return [`recipe ${name} isn't an object`];
  const problems = [];
  const extra = Object.keys(r).filter((k) => !RECIPE_KEYS.has(k));
  if (extra.length) problems.push(`recipe ${name} has unknown keys: ${shown(extra)}`);
  const kind = r.kind;
  const input = typeof r.input === "string" ? r.input : null;
  const has = (k) => Object.hasOwn(r, k);
  if (kind !== "image" && kind !== "text") problems.push(`recipe ${name}: kind must be image or text`);
  if (!INPUT_NEEDS.has(input)) {
    problems.push(`recipe ${name}: input must be moot, player.posts or none`);
  } else if (INPUT_NEEDS.get(input) && !uses.has(INPUT_NEEDS.get(input))) {
    problems.push(`recipe ${name}: input ${input} needs ${INPUT_NEEDS.get(input)} in uses`);
  }
  if (has("size") && (kind !== "image" || !IMAGE_SIZES.includes(r.size))) {
    problems.push(`recipe ${name}: size is for images only, one of ${IMAGE_SIZES.join(", ")}`);
  }
  if (has("max_tokens") && (kind !== "text" || !isInt(r.max_tokens) || r.max_tokens < 1 || r.max_tokens > 1000)) {
    problems.push(`recipe ${name}: max_tokens is for text only, 1-1000`);
  }
  const forMootImage = kind === "image" && input === "moot";
  if (has("reference") && (!forMootImage || !REFERENCES.includes(r.reference))) {
    problems.push(`recipe ${name}: reference must be avatar, on an image recipe with input moot`);
  }
  if (has("background") && (kind !== "image" || r.background !== "transparent")) {
    problems.push(`recipe ${name}: background must be transparent, on an image recipe`);
  }
  if (has("shared")) {
    if (r.shared !== true || !forMootImage) problems.push(`recipe ${name}: shared must be true, on an image recipe with input moot`);
    if (has("choices")) problems.push(`recipe ${name}: a shared recipe can't have choices`);
  }
  const params = new Set();
  if (has("choices")) {
    const ch = r.choices;
    if (!isObject(ch) || Object.keys(ch).length > 4) {
      problems.push(`recipe ${name}: choices must be an object of at most 4 params`);
    } else {
      for (const [p, opts] of Object.entries(ch)) {
        if (!PARAM_NAME.test(p)) {
          problems.push(`recipe ${name}: a choice name isn't 1-32 of a-z, 0-9 and _`);
        } else if (!Array.isArray(opts) || opts.length < 1 || opts.length > 20 || !opts.every((o) => isText(o, 1, 80))) {
          problems.push(`recipe ${name}: choice ${p} must list 1-20 strings of 1-80 characters`);
        } else {
          params.add(p);
        }
      }
    }
  }
  if (!isText(r.template, 1, 4000)) {
    problems.push(`recipe ${name}: template must be a string of 1-4000 characters`);
  } else {
    const allowed = new Set([...(INPUT_SLOTS.get(input) ?? []), ...[...params].map((p) => `params.${p}`)]);
    const slots = [...r.template.matchAll(/\{\{(.*?)\}\}/gs)].map((m) => m[1]);
    const leftover = r.template.replace(/\{\{(.*?)\}\}/gs, "");
    if (slots.some((s) => !allowed.has(s)) || leftover.includes("{{") || leftover.includes("}}")) {
      problems.push(`recipe ${name}: template has a slot it may not use`);
    }
  }
  if (!problems.length) {
    const size = kind === "image" ? (r.size ?? DEFAULT_SIZE) : null;
    const maxTokens = kind === "text" ? (r.max_tokens ?? DEFAULT_MAX_TOKENS) : null;
    const done = { kind, input, template: r.template };
    if (size) done.size = size;
    if (maxTokens !== null) done.max_tokens = maxTokens;
    if (has("choices")) {
      done.choices = Object.fromEntries(Object.entries(r.choices).map(([p, o]) => [p, [...o]]));
    }
    if (has("reference")) done.reference = r.reference;
    if (has("shared")) done.shared = true;
    if (has("background")) done.background = r.background;
    // Over every field that changes what the model is asked; JSON keeps the boundaries unambiguous.
    // `reference` and `background` only when present, so the hash of a recipe without them is unchanged.
    const hashed = [r.template, kind, input, size, maxTokens];
    if (has("reference")) hashed.push(r.reference);
    if (has("background")) hashed.push(r.background);
    done.template_hash = createHash("sha256")
      .update(JSON.stringify(hashed))
      .digest("hex")
      .slice(0, 16);
    out.push([name, done]);
  }
  return problems;
}

/** Check a parsed app.json. `rawBytesLength` is the byte length of the file it came from. */
export function validateManifest(data, rawBytesLength) {
  const problems = [];
  if (!Number.isInteger(rawBytesLength) || rawBytesLength < 0 || rawBytesLength > MAX_MANIFEST_BYTES) problems.push("it is over 32 KB");
  if (!isObject(data)) return { ok: false, problems: [...problems, "it isn't a JSON object"] };
  const extra = Object.keys(data).filter((k) => !MANIFEST_KEYS.has(k));
  if (extra.length) problems.push(`unknown keys: ${shown(extra)}`);
  const has = (k) => Object.hasOwn(data, k);
  if (!isInt(data.platform) || data.platform !== 1) problems.push("platform must be 1");
  if (!isText(data.title, 1, 80)) problems.push("title must be a string of 1-80 characters");
  const rawUses = data.uses;
  let uses = new Set();
  const isDataUse = (u) => u.startsWith("data.") && DATA_ID.test(u.slice(5));
  if (
    !Array.isArray(rawUses) ||
    rawUses.length === 0 ||
    !rawUses.every((u) => typeof u === "string" && (USES.includes(u) || isDataUse(u))) ||
    new Set(rawUses).size !== rawUses.length
  ) {
    problems.push(`uses must list some of ${USES.join(", ")}, or data.<source>, each once`);
  } else {
    uses = new Set(rawUses);
    if (rawUses.filter((u) => u.startsWith("data.")).length > MAX_DATA_USES) problems.push(`uses may name at most ${MAX_DATA_USES} data sources`);
    // data.* alone needs no login; anything else in uses still does.
    if (!uses.has("auth") && rawUses.some((u) => !u.startsWith("data."))) problems.push("uses must include auth to use the others");
  }
  if (uses.has("ai") && !has("recipes")) problems.push("an app that uses ai needs recipes");
  const recipes = [];
  if (has("recipes")) {
    if (!uses.has("ai")) {
      problems.push("recipes need ai in uses");
    } else if (!isObject(data.recipes) || Object.keys(data.recipes).length < 1 || Object.keys(data.recipes).length > 16) {
      problems.push("recipes must be an object of 1-16 recipes");
    } else {
      for (const [name, r] of Object.entries(data.recipes)) problems.push(...recipeProblems(name, r, uses, recipes));
    }
  }
  if (uses.has("store")) {
    const v = data.store_version;
    const since = data.store_since;
    if (!isInt(v) || v < 1 || v > 1000) problems.push("store_version must be an integer 1-1000");
    else if (!isInt(since) || since < 1 || since > v) problems.push("store_since must be an integer from 1 to store_version");
  } else {
    for (const k of ["store_version", "store_since", "store_change"]) {
      if (has(k)) problems.push(`${k} needs store in uses`);
    }
  }
  if (has("store_change") && data.store_change !== "migrate" && data.store_change !== "reset") {
    problems.push("store_change must be migrate or reset");
  }
  if (has("caps")) {
    const caps = data.caps;
    if (!isObject(caps) || Object.keys(caps).some((k) => !CAP_LIMITS.has(k))) {
      problems.push(`caps may hold only ${[...CAP_LIMITS.keys()].join(", ")}`);
    } else {
      for (const [k, v] of Object.entries(caps)) {
        if (!isNumber(v) || v < 0 || v > CAP_LIMITS.get(k)) {
          problems.push(`caps.${k} must be a number from 0 to ${CAP_LIMITS.get(k)}`);
        }
      }
    }
  }
  if (problems.length) return { ok: false, problems };
  const manifest = {
    platform: 1,
    title: data.title,
    uses: [...data.uses],
  };
  if (has("recipes")) manifest.recipes = Object.fromEntries(recipes);
  if (uses.has("store")) {
    manifest.store_version = data.store_version;
    manifest.store_since = data.store_since;
  }
  if (has("store_change")) manifest.store_change = data.store_change;
  if (has("caps")) manifest.caps = { ...data.caps };
  return { ok: true, manifest };
}
