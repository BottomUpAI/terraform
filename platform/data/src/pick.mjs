// The pick language: trims a parsed upstream JSON document down to the fields a source file
// names, with types, length limits and a few named transforms. Nothing else passes through.
// Grammar (copy kept at live-data-notes/pick-grammar.md for the authors of source files):
//
// A pick spec is a JSON object: `outputKey -> entry`. Output keys match `^[A-Za-z][A-Za-z0-9_]{0,31}$` (never `constructor`, `prototype`). 1..16 entries, at most 64 leaves in all.
// Every entry is exactly one of three shapes:
//
// 1. LEAF   `{ "from": PATH, "type": TYPE, "max_len": N?, "transforms": [T, ...]? }`
// 2. LIST   `{ "from": "PATH[*]", "limit": 1..1000, "fields": { key: LEAF, ... } }`   -> output array of objects. The `from` must END in the single `[*]`; the leaves' `from` are relative to each element and may not contain `[*]`. Only the first `limit` elements are looked at. Elements whose leaves are all null are dropped.
// 3. GROUP  `{ "from": PATH?, "fields": { key: LEAF, ... } }`  (no `limit`) -> output object. `from` (optional, no `[*]`) is the base object (root when absent); the leaves' `from` are relative to it. A base that does not resolve to an object gives `null` for the whole entry.
//
// A top-level entry (leaf, group or list; not a field inside one) may carry `"required": true`: when the entry resolves to nothing (a leaf or group with every value null, a list with no elements kept) the whole document is `no_match`, so a 200 in a wrong shape can never replace a good row with nulls. A list counts as resolved when it is empty only because the input array was empty, or when it kept at least one element; a required list must keep at least one.
//
// PATH: `$` (the document root, only on its own) or keys joined by dots, with `[n]` (index; negative counts from the end; `[0]`, `[-1]`) and `[*]` after any key or at the start (`[0].x`, `[*].kp_index`). Keys: `[A-Za-z0-9_@-]+`, never `__proto__`, `constructor`, `prototype`. At most 12 segments, 200 chars, at most one `[*]`. A leaf (outside LIST fields) may contain one `[*]`: it then yields an ARRAY of the non-null values found (at most 100000 elements scanned); use `first`/`last` to reduce it. An array that is not reduced fails any type and becomes null.
// Traversal uses own properties only and only plain objects/arrays.
//
// TYPE: `string` (requires `max_len` 1..1000; only for JSON strings; control chars, U+007F-009F, bidi U+202A-202E/U+2066-2069, U+2028/9 and U+FEFF are stripped; cut at max_len code points; a string with a lone surrogate becomes null), `number` (finite JSON number; -0 becomes 0), `integer` (safe integer), `bool`, `time` (the string must already be exactly `YYYY-MM-DDTHH:MM:SSZ`, a real date in 2000..2100; get it with the `to_iso_time` transform). `max_len` is only allowed with `string`. A value failing its type is null. Nothing is coerced except by a named transform.
//
// TRANSFORMS (applied in order to a non-null value; a transform that cannot apply gives null; at most 8):
// - `"to_number"`: string matching `^-?\d+(\.\d+)?$` -> finite number (a number passes through).
// - `{"scale": x}` multiply by finite x (number only). `{"round": 0..6}` round to that many decimals (number only).
// - `{"map": {"H":"high","L":"low"}}` table of at most 64 string keys -> string/number/bool values; input must be a string or number; no match -> null.
// - `"first"`, `"last"`: an array -> its first/last element (empty -> null).
// - `{"find": {"path": PATH, "equals": v}}`: an array -> the first element whose `path` (no `[*]`) equals v (string/number/bool, strict equality). The element stays an object: continue with `get`.
// - `{"get": PATH}`: descend into the current value (object/array) by PATH (no `[*]`, `$` not allowed).
// - `{"null_if": n}`: the number n (a source's "no reading" sentinel, USGS sends -999999) becomes null; any other value passes (put it after `to_number`).
// - `"to_iso_time_utc"`: like `to_iso_time`, and also accepts an ISO 8601 time with NO zone (`2026-12-22T03:00:00`, as SWPC sends), read as UTC. Use only for a source documented to be in UTC.
// - `"to_iso_time"`: epoch ms integer (2000..2100), `YYYY-MM-DD HH:MM` (GMT), or ISO 8601 `YYYY-MM-DDTHH:MM[:SS[.fff]]` + `Z` or `+HH:MM`/`-HH:MM` (converted to UTC) -> `YYYY-MM-DDTHH:MM:SSZ`.
//
// Result of `pickDocument`: `{ok:true, value}` (value: null-prototype object; unresolved entries are `null`; a LIST that resolved to an array is an array) or `{ok:false, reason:"no_match"}` when no entry resolved to a non-null value (a GROUP counts if any leaf is non-null) or a `required` entry did not resolve, or the document is not an object/array. A LIST counts as matched when the input array was empty or it kept at least one element.
// `mergeParts([v1, v2, ...])` joins the part objects; throws if two parts share an output key.
//
// Examples covering the seven sources:
// ```
// tides-now : {"station":{"from":"metadata","fields":{"id":{"from":"id","type":"string","max_len":16},"name":{"from":"name","type":"string","max_len":60},"lat":{"from":"lat","type":"number","transforms":["to_number"]},"lon":{"from":"lon","type":"number","transforms":["to_number"]}}},
//              "t":{"from":"data[0].t","type":"time","transforms":["to_iso_time"]},"level_m":{"from":"data[0].v","type":"number","transforms":["to_number"]}}
// tides-next: {"events":{"from":"predictions[*]","limit":40,"fields":{"t":{"from":"t","type":"time","transforms":["to_iso_time"]},"v":{"from":"v","type":"number","transforms":["to_number"]},"kind":{"from":"type","type":"string","max_len":8,"transforms":[{"map":{"H":"high","L":"low"}}]}}}}
// space-kp  : {"kp_now":{"from":"[*].kp_index","type":"number","transforms":["last"]}}
// quakes    : the plan's example, unchanged
// river-now : {"flow":{"from":"value.timeSeries","type":"number","transforms":[{"find":{"path":"variable.variableCode[0].value","equals":"00060"}},{"get":"values[0].value"},"last",{"get":"value"},"to_number"]}}
// ```

// ---------------------------------------------------------------- code

const KEY_RE = /^[A-Za-z0-9_@-]+$/;
const OUT_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
const TYPES = new Set(["string", "number", "integer", "bool", "time"]);
const MAX_ENTRIES = 16;
const MAX_LEAVES = 64;
const MAX_TRANSFORMS = 8;
const MAX_SEGMENTS = 12;
const WILDCARD_SCAN = 100000;
const TIME_MIN = Date.UTC(2000, 0, 1);
const TIME_MAX = Date.UTC(2100, 0, 1);

const bad = (what) => new Error(`pick spec: ${what}`);
const isPlain = (v) => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};
const onlyKeys = (o, allowed, what) => {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw bad(`unknown property in ${what}`);
  if (Object.getOwnPropertySymbols(o).length) throw bad(`unknown property in ${what}`);
};
const isInt = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;

/** PATH text -> [{k:"key",name}|{k:"idx",n}|{k:"all"}]; "$" -> []. */
function parsePath(s, { wildcard }) {
  if (typeof s !== "string" || s.length < 1 || s.length > 200) throw bad("path");
  if (s === "$") return [];
  const segs = [];
  let i = 0;
  let canKey = true; // a key may start here
  let afterDot = false;
  while (i < s.length) {
    const c = s[i];
    if (c === "[") {
      const j = s.indexOf("]", i);
      if (j < 0) throw bad("path");
      const inner = s.slice(i + 1, j);
      if (afterDot) throw bad("path");
      if (inner === "*") {
        if (!wildcard) throw bad("wildcard not allowed here");
        segs.push({ k: "all" });
      } else if (/^(0|-?[1-9][0-9]{0,5})$/.test(inner)) {
        segs.push({ k: "idx", n: Number(inner) });
      } else throw bad("path");
      i = j + 1;
      canKey = false;
    } else if (c === ".") {
      if (canKey || afterDot) throw bad("path"); // leading dot or "..": refuse
      afterDot = true;
      canKey = true;
      i++;
    } else {
      if (!canKey) throw bad("path");
      let j = i;
      while (j < s.length && s[j] !== "." && s[j] !== "[") j++;
      const name = s.slice(i, j);
      if (!KEY_RE.test(name) || FORBIDDEN.has(name)) throw bad("path");
      segs.push({ k: "key", name });
      i = j;
      canKey = false;
      afterDot = false;
    }
  }
  if (afterDot) throw bad("path");
  if (segs.length > MAX_SEGMENTS) throw bad("path");
  if (segs.filter((x) => x.k === "all").length > 1) throw bad("path");
  return segs;
}

/** Follow segs from v; undefined when anything is missing or not plain. No wildcards here. */
function walk(v, segs, from = 0, to = segs.length) {
  let cur = v;
  for (let i = from; i < to; i++) {
    const s = segs[i];
    if (s.k === "key") {
      if (!isPlain(cur) || !Object.hasOwn(cur, s.name)) return undefined;
      cur = cur[s.name];
    } else if (s.k === "idx") {
      if (!Array.isArray(cur)) return undefined;
      const idx = s.n < 0 ? cur.length + s.n : s.n;
      if (idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else return undefined;
  }
  return cur;
}

/** A leaf's value before type check: undefined (missing), a value, or (with [*]) an array. */
function resolve(doc, leaf) {
  const w = leaf.wild;
  if (w < 0) return walk(doc, leaf.segs);
  const arr = walk(doc, leaf.segs, 0, w);
  if (!Array.isArray(arr)) return undefined;
  const out = [];
  const n = Math.min(arr.length, WILDCARD_SCAN);
  for (let i = 0; i < n; i++) {
    const x = walk(arr[i], leaf.segs, w + 1);
    if (x !== undefined && x !== null) out.push(x);
  }
  return out;
}

// ---- time

const RE_GMT = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/;
const RE_ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;
const RE_NAIVE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?$/;
const RE_CANON = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function fromParts(y, mo, d, h, mi, s, offMin) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  const t = Date.UTC(y, mo - 1, d, h, mi, s);
  const chk = new Date(t);
  if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== d) return null;
  return t - offMin * 60000;
}

function toMs(v, naiveUtc = false) {
  if (typeof v === "number") return Number.isInteger(v) ? v : null;
  if (typeof v !== "string" || v.length > 40) return null;
  let m = RE_GMT.exec(v);
  if (m) return fromParts(+m[1], +m[2], +m[3], +m[4], +m[5], 0, 0);
  m = RE_ISO.exec(v);
  if (!m && naiveUtc) {
    m = RE_NAIVE.exec(v); // `YYYY-MM-DDTHH:MM[:SS]` with no zone, only for to_iso_time_utc
    if (m) return fromParts(+m[1], +m[2], +m[3], +m[4], +m[5], m[6] === undefined ? 0 : +m[6], 0);
  }
  if (!m) return null;
  let off = 0;
  if (m[7] !== "Z") {
    const oh = +m[7].slice(1, 3);
    const om = +m[7].slice(4, 6);
    if (oh > 23 || om > 59) return null;
    off = (m[7][0] === "-" ? -1 : 1) * (oh * 60 + om);
  }
  return fromParts(+m[1], +m[2], +m[3], +m[4], +m[5], m[6] === undefined ? 0 : +m[6], off);
}

function toIsoTime(v, naiveUtc = false) {
  const ms = toMs(v, naiveUtc);
  if (ms === null || !(ms >= TIME_MIN && ms < TIME_MAX)) return null;
  return new Date(ms).toISOString().slice(0, 19) + "Z";
}

// ---- strings

// eslint-disable-next-line no-control-regex
const STRIP = /[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/g;

function cleanString(v, maxLen) {
  if (typeof v !== "string" || !v.isWellFormed()) return null;
  const s = v.replace(STRIP, "");
  if (s.length <= maxLen) return s;
  let n = 0;
  let i = 0;
  for (const ch of s) {
    if (n === maxLen) break;
    n++;
    i += ch.length;
  }
  return s.slice(0, i);
}

// ---- transforms

const DECIMAL = /^-?\d+(\.\d+)?$/;

function compileTransform(t) {
  if (typeof t === "string") {
    if (["to_number", "to_iso_time", "to_iso_time_utc", "first", "last"].includes(t)) return { op: t };
    throw bad("unknown transform");
  }
  if (!isPlain(t)) throw bad("transform");
  const keys = Object.keys(t);
  if (keys.length !== 1) throw bad("transform");
  const [name] = keys;
  const arg = t[name];
  switch (name) {
    case "scale":
      if (typeof arg !== "number" || !Number.isFinite(arg)) throw bad("scale");
      return { op: "scale", factor: arg };
    case "round":
      if (!isInt(arg, 0, 6)) throw bad("round");
      return { op: "round", digits: arg };
    case "map": {
      if (!isPlain(arg)) throw bad("map");
      const ks = Object.keys(arg);
      if (ks.length < 1 || ks.length > 64) throw bad("map");
      const table = new Map();
      for (const k of ks) {
        const v = arg[k];
        const okVal = v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.length <= 120);
        if (k.length > 64 || !okVal) throw bad("map");
        table.set(k, v);
      }
      return { op: "map", table };
    }
    case "find": {
      if (!isPlain(arg)) throw bad("find");
      onlyKeys(arg, ["path", "equals"], "find");
      const eq = arg.equals;
      if (!(typeof eq === "string" || typeof eq === "boolean" || (typeof eq === "number" && Number.isFinite(eq)))) throw bad("find");
      const segs = parsePath(arg.path, { wildcard: false });
      if (segs.length === 0) throw bad("find");
      return { op: "find", segs, equals: eq };
    }
    case "get": {
      const segs = parsePath(arg, { wildcard: false });
      if (segs.length === 0) throw bad("get");
      return { op: "get", segs };
    }
    case "null_if":
      // A number that means "no reading" (USGS sends -999999): the value becomes null, never a number an app could plot.
      if (typeof arg !== "number" || !Number.isFinite(arg)) throw bad("null_if");
      return { op: "null_if", value: arg };
    default:
      throw bad("unknown transform");
  }
}

function applyTransform(t, v) {
  switch (t.op) {
    case "to_number":
      if (typeof v === "number") return Number.isFinite(v) ? v : null;
      if (typeof v !== "string" || v.length > 40 || !DECIMAL.test(v)) return null;
      return Number.isFinite(Number(v)) ? Number(v) : null;
    case "scale": {
      if (typeof v !== "number") return null;
      const r = v * t.factor;
      return Number.isFinite(r) ? r : null;
    }
    case "round": {
      if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) >= 1e15) return null;
      return Number(v.toFixed(t.digits));
    }
    case "map": {
      let key;
      if (typeof v === "string") key = v;
      else if (typeof v === "number" && Number.isFinite(v)) key = String(v);
      else return null;
      return t.table.has(key) ? t.table.get(key) : null;
    }
    case "first":
      return Array.isArray(v) && v.length ? v[0] : null;
    case "last":
      return Array.isArray(v) && v.length ? v[v.length - 1] : null;
    case "find": {
      if (!Array.isArray(v)) return null;
      const n = Math.min(v.length, WILDCARD_SCAN);
      for (let i = 0; i < n; i++) {
        if (walk(v[i], t.segs) === t.equals) return v[i];
      }
      return null;
    }
    case "get": {
      const r = walk(v, t.segs);
      return r === undefined ? null : r;
    }
    case "null_if":
      return v === t.value ? null : v;
    case "to_iso_time":
      return toIsoTime(v);
    case "to_iso_time_utc":
      return toIsoTime(v, true);
    default:
      return null;
  }
}

function finalize(type, maxLen, v) {
  switch (type) {
    case "string":
      return cleanString(v, maxLen);
    case "number":
      return typeof v === "number" && Number.isFinite(v) ? (v === 0 ? 0 : v) : null;
    case "integer":
      return Number.isSafeInteger(v) ? (v === 0 ? 0 : v) : null;
    case "bool":
      return typeof v === "boolean" ? v : null;
    case "time":
      return typeof v === "string" && RE_CANON.test(v) && toIsoTime(v) === v ? v : null;
    default:
      return null;
  }
}

// ---- compile

function compileLeaf(f, { wildcard }, counter) {
  if (!isPlain(f)) throw bad("field");
  onlyKeys(f, ["from", "type", "max_len", "transforms"], "field");
  if (!TYPES.has(f.type)) throw bad("type");
  let maxLen = 0;
  if (f.type === "string") {
    if (!isInt(f.max_len, 1, 1000)) throw bad("max_len");
    maxLen = f.max_len;
  } else if (f.max_len !== undefined) throw bad("max_len");
  const segs = parsePath(f.from, { wildcard });
  const transforms = [];
  if (f.transforms !== undefined) {
    if (!Array.isArray(f.transforms) || f.transforms.length > MAX_TRANSFORMS) throw bad("transforms");
    for (const t of f.transforms) transforms.push(compileTransform(t));
  }
  if (++counter.n > MAX_LEAVES) throw bad("too many fields");
  return { segs, wild: segs.findIndex((s) => s.k === "all"), type: f.type, maxLen, transforms };
}

function compileFields(fields, opts, counter) {
  if (!isPlain(fields)) throw bad("fields");
  const keys = Object.keys(fields);
  if (keys.length < 1 || keys.length > 32) throw bad("fields");
  const out = [];
  for (const k of keys) {
    if (!OUT_KEY_RE.test(k) || FORBIDDEN.has(k)) throw bad("output key");
    out.push([k, compileLeaf(fields[k], opts, counter)]);
  }
  return out;
}

// `required` is only ever `true` (absent otherwise) and only on a top-level entry.
function reqFlag(e) {
  if (!Object.hasOwn(e, "required")) return false;
  if (e.required !== true) throw bad("required");
  return true;
}

/** Validate a pick spec strictly and return a frozen compiled form; throws Error("pick spec: ...") otherwise. */
export function compilePick(spec) {
  if (!isPlain(spec)) throw bad("not an object");
  const keys = Object.keys(spec);
  if (keys.length < 1 || keys.length > MAX_ENTRIES) throw bad("entry count");
  const counter = { n: 0 };
  const entries = [];
  for (const k of keys) {
    if (!OUT_KEY_RE.test(k) || FORBIDDEN.has(k)) throw bad("output key");
    const e = spec[k];
    if (!isPlain(e)) throw bad("entry");
    if (Object.hasOwn(e, "fields")) {
      if (Object.hasOwn(e, "limit")) {
        onlyKeys(e, ["from", "limit", "fields", "required"], "list");
        if (!isInt(e.limit, 1, 1000)) throw bad("limit");
        const segs = parsePath(e.from, { wildcard: true });
        if (segs.length < 1 || segs[segs.length - 1].k !== "all" || segs.filter((s) => s.k === "all").length !== 1) throw bad("list from");
        entries.push({ key: k, required: reqFlag(e), kind: "list", segs: segs.slice(0, -1), limit: e.limit, fields: compileFields(e.fields, { wildcard: false }, counter) });
      } else {
        onlyKeys(e, ["from", "fields", "required"], "group");
        const segs = e.from === undefined ? [] : parsePath(e.from, { wildcard: false });
        entries.push({ key: k, required: reqFlag(e), kind: "group", segs, fields: compileFields(e.fields, { wildcard: true }, counter) });
      }
    } else {
      const { required, ...rest } = e;
      entries.push({ key: k, required: reqFlag(e), kind: "leaf", leaf: compileLeaf(rest, { wildcard: true }, counter) });
    }
  }
  return Object.freeze({ entries: Object.freeze(entries) });
}

// ---- run

function evalLeaf(doc, leaf) {
  let v = resolve(doc, leaf);
  if (v === undefined || v === null) return null;
  for (const t of leaf.transforms) {
    v = applyTransform(t, v);
    if (v === null || v === undefined) return null;
  }
  return finalize(leaf.type, leaf.maxLen, v);
}

function evalFields(base, fields) {
  const o = Object.create(null);
  let any = false;
  for (const [k, leaf] of fields) {
    const v = evalLeaf(base, leaf);
    o[k] = v;
    if (v !== null) any = true;
  }
  return { o, any };
}

/** compiled pick + parsed JSON -> {ok:true, value} | {ok:false, reason:"no_match"}. Never throws. */
export function pickDocument(compiled, json) {
  try {
    if (typeof json !== "object" || json === null) return { ok: false, reason: "no_match" };
    const value = Object.create(null);
    let matched = false;
    for (const e of compiled.entries) {
      if (e.kind === "leaf") {
        const v = evalLeaf(json, e.leaf);
        value[e.key] = v;
        if (v !== null) matched = true;
        else if (e.required) return { ok: false, reason: "no_match" };
      } else if (e.kind === "group") {
        const base = walk(json, e.segs);
        if (e.segs.length ? !isPlain(base) : !(isPlain(base) || Array.isArray(base))) {
          value[e.key] = null;
          if (e.required) return { ok: false, reason: "no_match" };
          continue;
        }
        const { o, any } = evalFields(base, e.fields);
        value[e.key] = o;
        if (any) matched = true;
        else if (e.required) return { ok: false, reason: "no_match" };
      } else {
        const arr = walk(json, e.segs);
        if (!Array.isArray(arr)) {
          value[e.key] = null;
          if (e.required) return { ok: false, reason: "no_match" };
          continue;
        }
        const out = [];
        const n = Math.min(arr.length, e.limit);
        for (let i = 0; i < n; i++) {
          const { o, any } = evalFields(arr[i], e.fields);
          if (any) out.push(o);
        }
        value[e.key] = out;
        // Resolved only when the input array was empty (a real "none") or something was kept: an array whose every
        // element was dropped is a document of the wrong shape, not an empty answer.
        if (e.required && out.length === 0) return { ok: false, reason: "no_match" }; // required means at least one element
        if (arr.length === 0 || out.length > 0) matched = true;
      }
    }
    return matched ? { ok: true, value } : { ok: false, reason: "no_match" };
  } catch {
    return { ok: false, reason: "no_match" };
  }
}

/** Join the parts' output objects; throws when two parts share a key. */
export function mergeParts(values) {
  if (!Array.isArray(values)) throw new Error("pick merge: bad parts");
  const out = Object.create(null);
  for (const v of values) {
    if (!isPlain(v)) throw new Error("pick merge: bad part");
    for (const k of Object.keys(v)) {
      if (k in out) throw new Error("pick merge: output keys collide");
      out[k] = v[k];
    }
  }
  return out;
}
