// data/src/pick.mjs
var KEY_RE = /^[A-Za-z0-9_@-]+$/;
var OUT_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
var FORBIDDEN = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);
var TYPES = /* @__PURE__ */ new Set(["string", "number", "integer", "bool", "time"]);
var MAX_ENTRIES = 16;
var MAX_LEAVES = 64;
var MAX_TRANSFORMS = 8;
var MAX_SEGMENTS = 12;
var TIME_MIN = Date.UTC(2e3, 0, 1);
var TIME_MAX = Date.UTC(2100, 0, 1);
var bad = (what) => new Error(`pick spec: ${what}`);
var isPlain = (v) => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};
var onlyKeys = (o, allowed, what) => {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw bad(`unknown property in ${what}`);
  if (Object.getOwnPropertySymbols(o).length) throw bad(`unknown property in ${what}`);
};
var isInt = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;
function parsePath(s, { wildcard }) {
  if (typeof s !== "string" || s.length < 1 || s.length > 200) throw bad("path");
  if (s === "$") return [];
  const segs = [];
  let i = 0;
  let canKey = true;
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
      if (canKey || afterDot) throw bad("path");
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
      const table = /* @__PURE__ */ new Map();
      for (const k of ks) {
        const v = arg[k];
        const okVal = v === null || typeof v === "boolean" || typeof v === "number" && Number.isFinite(v) || typeof v === "string" && v.length <= 120;
        if (k.length > 64 || !okVal) throw bad("map");
        table.set(k, v);
      }
      return { op: "map", table };
    }
    case "find": {
      if (!isPlain(arg)) throw bad("find");
      onlyKeys(arg, ["path", "equals"], "find");
      const eq = arg.equals;
      if (!(typeof eq === "string" || typeof eq === "boolean" || typeof eq === "number" && Number.isFinite(eq))) throw bad("find");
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
      if (typeof arg !== "number" || !Number.isFinite(arg)) throw bad("null_if");
      return { op: "null_if", value: arg };
    default:
      throw bad("unknown transform");
  }
}
function compileLeaf(f, { wildcard }, counter) {
  if (!isPlain(f)) throw bad("field");
  onlyKeys(f, ["from", "type", "max_len", "transforms"], "field");
  if (!TYPES.has(f.type)) throw bad("type");
  let maxLen = 0;
  if (f.type === "string") {
    if (!isInt(f.max_len, 1, 1e3)) throw bad("max_len");
    maxLen = f.max_len;
  } else if (f.max_len !== void 0) throw bad("max_len");
  const segs = parsePath(f.from, { wildcard });
  const transforms = [];
  if (f.transforms !== void 0) {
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
function reqFlag(e) {
  if (!Object.hasOwn(e, "required")) return false;
  if (e.required !== true) throw bad("required");
  return true;
}
function compilePick(spec) {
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
        if (!isInt(e.limit, 1, 1e3)) throw bad("limit");
        const segs = parsePath(e.from, { wildcard: true });
        if (segs.length < 1 || segs[segs.length - 1].k !== "all" || segs.filter((s) => s.k === "all").length !== 1) throw bad("list from");
        entries.push({ key: k, required: reqFlag(e), kind: "list", segs: segs.slice(0, -1), limit: e.limit, fields: compileFields(e.fields, { wildcard: false }, counter) });
      } else {
        onlyKeys(e, ["from", "fields", "required"], "group");
        const segs = e.from === void 0 ? [] : parsePath(e.from, { wildcard: false });
        entries.push({ key: k, required: reqFlag(e), kind: "group", segs, fields: compileFields(e.fields, { wildcard: true }, counter) });
      }
    } else {
      const { required, ...rest } = e;
      entries.push({ key: k, required: reqFlag(e), kind: "leaf", leaf: compileLeaf(rest, { wildcard: true }, counter) });
    }
  }
  return Object.freeze({ entries: Object.freeze(entries) });
}

// data/src/validate-source.mjs
var SOURCE_ID = /^[a-z0-9][a-z0-9-]{0,30}$/;
var LIST_ITEM_ID = /^[A-Za-z0-9_-]{1,16}$/;
var PARAM_NAME = /^[a-z][a-z0-9_]{0,23}$/;
var ENUM_VALUE = /^[A-Za-z0-9_.-]{1,32}$/;
var MACROS = Object.freeze(["today_utc"]);
var TRANSFORMS = Object.freeze(["to_number", "scale", "round", "map", "first", "last", "find", "get", "null_if", "to_iso_time", "to_iso_time_utc"]);
var PICK_TYPES = Object.freeze(["string", "number", "integer", "bool", "time"]);
var MAX_BYTES_CEILING = 1048576;
var TIMEOUT_CEILING_S = 3;
var MIN_INTERVAL_FLOOR_S = 30;
var MAX_VARIANTS_CEILING = 64;
var LIST_LIMIT_CEILING = 100;
var SOURCE_KEYS = ["id", "summary", "method", "upstream", "pick", "params", "limits", "cache", "licence", "key", "client", "reviewed", "fixture"];
var PART_KEYS = ["hosts", "url", "accept", "pick", "optional"];
var LIMIT_KEYS = ["max_bytes", "timeout_s", "min_interval_s", "max_variants"];
var CACHE_KEYS = ["ttl_s", "max_stale_s", "on_error"];
var LICENCE_KEYS = ["name", "url", "credit", "notice", "rules", "redistribute"];
var CLIENT_KEYS = ["user_agent", "rate_note"];
var REVIEWED_KEYS = ["date", "by", "terms_read"];
var LIST_KEYS = ["id", "title", "items"];
var ITEM_KEYS = ["id", "name", "lat", "lon", "url_values"];
var HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
var MEDIA_TYPE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/;
var OUT_NAME = /^[a-z][a-z0-9_]{0,31}$/;
var POISON = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);
var URL_CHARS = /^[A-Za-z0-9._~\-/?&=,:{}]+$/;
var USER_AGENT = /^[A-Za-z0-9._/-]{1,60}$/;
var FIXTURE_NAME = /^[a-z0-9][a-z0-9-]{0,30}\.upstream\.json$/;
var isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var isInt2 = (v) => typeof v === "number" && Number.isInteger(v);
var isNumber = (v) => typeof v === "number" && Number.isFinite(v);
var isText = (v, lo, hi) => typeof v === "string" && v.isWellFormed() && v.length >= lo && v.length <= hi && !/[\x00-\x1f\x7f]/.test(v);
var has = (o, k) => Object.hasOwn(o, k);
var isDate = (v) => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = /* @__PURE__ */ new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
};
var isHttps = (v) => typeof v === "string" && v.length <= 300 && /^https:\/\/[a-z0-9]/.test(v) && /^[\x21-\x7e]+$/.test(v);
var isDots = (v) => v === "." || v === "..";
var shown = (keys) => [...keys].map((k) => String(k).replace(/[^\x20-\x7e]/g, "?").slice(0, 40)).sort().join(", ").slice(0, 100);
function unknownKeys(obj, allowed, where, problems) {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (extra.length) problems.push(`${where}: unknown keys: ${shown(extra)}`);
}
function parsePath2(s) {
  if (typeof s !== "string" || s.length < 1 || s.length > 120) return null;
  const segs = [];
  const pieces = s.split(".");
  for (let i = 0; i < pieces.length; i++) {
    const m = /^([A-Za-z0-9_@-]*)((?:\[(?:-?\d{1,6}|\*)\])*)$/.exec(pieces[i]);
    if (!m) return null;
    const [, key, brackets] = m;
    if (key === "" && (i !== 0 || brackets === "")) return null;
    if (key !== "") {
      if (POISON.has(key)) return null;
      segs.push({ key });
    }
    for (const b of brackets.matchAll(/\[(-?\d+|\*)\]/g)) segs.push(b[1] === "*" ? { star: true } : { index: Number(b[1]) });
  }
  return segs.length <= 16 ? segs : null;
}
var stars = (segs) => segs.filter((s) => s.star).length;
function transformProblems(t, where, field, problems) {
  if (!Array.isArray(t) || t.length < 1 || t.length > 6) return problems.push(`${where}: transforms must be a list of 1-6`);
  const names = [];
  for (const tr of t) {
    if (typeof tr === "string") {
      if (!["to_number", "first", "last", "to_iso_time", "to_iso_time_utc"].includes(tr)) {
        problems.push(`${where}: transform ${shown([tr])} is not known or needs arguments`);
      }
      names.push(tr);
      continue;
    }
    if (!isObject(tr) || Object.keys(tr).length !== 1) {
      problems.push(`${where}: a transform with arguments is an object with one key`);
      continue;
    }
    const [name, arg] = Object.entries(tr)[0];
    names.push(name);
    if (name === "scale") {
      if (!isNumber(arg) || arg === 0) problems.push(`${where}: scale needs a non-zero number`);
    } else if (name === "round") {
      if (!isInt2(arg) || arg < 0 || arg > 6) problems.push(`${where}: round needs an integer 0-6 (decimal places)`);
    } else if (name === "map") {
      const ok = isObject(arg) && Object.keys(arg).length >= 1 && Object.keys(arg).length <= 16 && Object.entries(arg).every(([k, v]) => isText(k, 1, 16) && (v === null || isText(v, 0, 32) || isNumber(v) || typeof v === "boolean"));
      if (!ok) problems.push(`${where}: map needs a table of 1-16 short keys to short values`);
    } else if (name === "find") {
      const p = isObject(arg) ? parsePath2(arg.path) : null;
      const ok = isObject(arg) && Object.keys(arg).every((k) => ["path", "equals"].includes(k)) && has(arg, "path") && has(arg, "equals") && p && stars(p) === 0 && (isText(arg.equals, 1, 32) || isNumber(arg.equals) || typeof arg.equals === "boolean");
      if (!ok) problems.push(`${where}: find needs {path, equals}: a wildcard-free path and a short value`);
    } else if (name === "null_if") {
      if (!isNumber(arg)) problems.push(`${where}: null_if needs a number (the value that means no reading)`);
    } else if (name === "get") {
      const p = parsePath2(arg);
      if (!p || stars(p)) problems.push(`${where}: get needs a wildcard-free path`);
    } else {
      problems.push(`${where}: transform ${shown([name])} is not in the fixed set`);
    }
  }
  if (new Set(names).size !== names.length) problems.push(`${where}: a transform is listed twice`);
  const timeT = names.some((n) => n === "to_iso_time" || n === "to_iso_time_utc");
  if (timeT && field.type !== "time") problems.push(`${where}: to_iso_time needs type time`);
  if (field.type === "time" && !timeT) problems.push(`${where}: type time needs the to_iso_time transform`);
  if (names.includes("to_number") && !["number", "integer"].includes(field.type)) problems.push(`${where}: to_number needs type number or integer`);
  if (names.includes("scale") && field.type !== "number") problems.push(`${where}: scale needs type number`);
  if (names.includes("round") && !["number", "integer"].includes(field.type)) problems.push(`${where}: round needs type number or integer`);
}
function requiredProblem(node, where, problems) {
  if (has(node, "required") && node.required !== true) problems.push(`${where}: required is only ever true`);
}
function fieldProblems(f, where, problems, top = false, inList = false) {
  if (!isObject(f)) return problems.push(`${where}: a field is an object`);
  unknownKeys(f, top ? ["from", "type", "max_len", "transforms", "required"] : ["from", "type", "max_len", "transforms"], where, problems);
  if (top) requiredProblem(f, where, problems);
  const segs = parsePath2(f.from);
  if (!segs) problems.push(`${where}: from is not a valid path`);
  else if (inList && stars(segs)) problems.push(`${where}: a single field can't use [*] inside a list`);
  else if (stars(segs) > 1) problems.push(`${where}: a field can use at most one [*]`);
  if (!PICK_TYPES.includes(f.type)) problems.push(`${where}: type must be one of ${PICK_TYPES.join(", ")}`);
  if (f.type === "string") {
    if (!isInt2(f.max_len) || f.max_len < 1 || f.max_len > 500) problems.push(`${where}: a string needs max_len 1-500`);
  } else if (has(f, "max_len")) {
    problems.push(`${where}: max_len is only for strings`);
  }
  if (has(f, "transforms")) transformProblems(f.transforms, where, f, problems);
  else if (f.type === "time") problems.push(`${where}: type time needs the to_iso_time transform`);
}
function fieldsProblems(fields, where, problems, inList = false) {
  if (!isObject(fields) || Object.keys(fields).length < 1 || Object.keys(fields).length > 16) {
    return problems.push(`${where}: fields must be an object of 1-16 fields`);
  }
  for (const [name, f] of Object.entries(fields)) {
    if (!OUT_NAME.test(name) || POISON.has(name)) problems.push(`${where}: field name ${shown([name])} is not allowed`);
    else if (isObject(f) && has(f, "fields")) problems.push(`${where}.${name}: fields can't nest`);
    else fieldProblems(f, `${where}.${name}`, problems, false, inList);
  }
}
function pickProblems(pick, where, problems) {
  if (!isObject(pick) || Object.keys(pick).length < 1 || Object.keys(pick).length > 16) {
    problems.push(`${where}: pick must be an object of 1-16 outputs`);
    return [];
  }
  for (const [name, node] of Object.entries(pick)) {
    const w = `${where}.${name}`;
    if (!OUT_NAME.test(name) || POISON.has(name)) {
      problems.push(`${where}: output name ${shown([name])} is not allowed`);
      continue;
    }
    if (!isObject(node)) {
      problems.push(`${w}: an output is an object`);
      continue;
    }
    if (!has(node, "fields")) {
      fieldProblems(node, w, problems, true);
      continue;
    }
    unknownKeys(node, ["from", "fields", "limit", "required"], w, problems);
    requiredProblem(node, w, problems);
    const segs = has(node, "from") || has(node, "limit") ? parsePath2(node.from) : [];
    if (!segs) problems.push(`${w}: from is not a valid path`);
    else if (segs.length && segs[segs.length - 1].star) {
      if (stars(segs) !== 1) problems.push(`${w}: a list path has exactly one [*], at the end`);
      if (!isInt2(node.limit) || node.limit < 1 || node.limit > LIST_LIMIT_CEILING) {
        problems.push(`${w}: a [*] list needs limit 1-${LIST_LIMIT_CEILING}`);
      }
    } else {
      if (stars(segs)) problems.push(`${w}: [*] may only be the last piece of a list path`);
      if (has(node, "limit")) problems.push(`${w}: limit is only for [*] lists`);
    }
    fieldsProblems(node.fields, w, problems, Boolean(segs && segs.length && segs[segs.length - 1].star));
  }
  return Object.keys(pick);
}
function patternProblem(p) {
  if (typeof p !== "string" || p.length < 3 || p.length > 100) return "pattern must be a string of 3-100 characters";
  if (p[0] !== "^" || p[p.length - 1] !== "$" || p.endsWith("\\$")) return "pattern must start with ^ and end with $";
  const body = p.slice(1, -1);
  const member = "(?:[A-Za-z0-9_-]|\\\\\\.|\\\\d|\\\\w)";
  const cls = `\\[(?:${member}|[A-Za-z0-9]-[A-Za-z0-9])+\\]`;
  const atom = `(?:[A-Za-z0-9_-]|\\\\\\.|\\\\d|\\\\w|${cls})`;
  const quant = "(?:[?*+]|\\{\\d{1,2}(?:,\\d{1,2})?\\})?";
  if (!new RegExp(`^(?:${atom}${quant})+$`).test(body)) return "pattern uses something outside the allowed subset (literals, \\., \\d, \\w, [classes], ? * + {n,m})";
  let re;
  try {
    re = new RegExp(p);
  } catch {
    return "pattern does not compile";
  }
  if (re.test(".") || re.test("..")) return "pattern could match . or ..";
  return null;
}
function paramProblems(name, rule, lists, problems) {
  const w = `params.${name}`;
  if (!PARAM_NAME.test(name) || POISON.has(name)) return problems.push(`${w}: parameter name is not allowed`), 0;
  if (!isObject(rule)) return problems.push(`${w}: a rule is an object`), 0;
  const kinds = ["enum", "list", "pattern"].filter((k) => has(rule, k));
  if (kinds.length !== 1) return problems.push(`${w}: give exactly one of enum, list, pattern`), 0;
  const kind = kinds[0];
  unknownKeys(rule, [kind, "default", ...kind === "pattern" ? ["max_len"] : []], w, problems);
  let combos = 0;
  if (kind === "enum") {
    const e = rule.enum;
    if (!Array.isArray(e) || e.length < 1 || e.length > MAX_VARIANTS_CEILING) return problems.push(`${w}: enum must list 1-${MAX_VARIANTS_CEILING} values`), 0;
    if (!e.every((v) => typeof v === "string" && ENUM_VALUE.test(v) && !isDots(v))) problems.push(`${w}: enum values must match ${ENUM_VALUE} and not be . or ..`);
    if (new Set(e).size !== e.length) problems.push(`${w}: enum values must be distinct`);
    if (has(rule, "default") && !e.includes(rule.default)) problems.push(`${w}: default must be one of the enum values`);
    combos = e.length;
  } else if (kind === "list") {
    const l = typeof rule.list === "string" ? lists.get(rule.list) : void 0;
    if (!l) return problems.push(`${w}: list ${shown([rule.list])} does not exist`), 0;
    const ids = l.items.map((i) => i.id);
    if (has(rule, "default") && !ids.includes(rule.default)) problems.push(`${w}: default must be an id in the list`);
    combos = ids.length;
  } else {
    const bad3 = patternProblem(rule.pattern);
    if (bad3) problems.push(`${w}: ${bad3}`);
    if (!isInt2(rule.max_len) || rule.max_len < 1 || rule.max_len > 32) problems.push(`${w}: a pattern needs max_len 1-32 (a parameter value is at most 32 characters)`);
    if (!bad3 && has(rule, "default")) {
      const d = rule.default;
      const fits = typeof d === "string" && isInt2(rule.max_len) && d.length <= rule.max_len && new RegExp(rule.pattern).test(d) && !isDots(d);
      if (!fits) problems.push(`${w}: default must match the pattern within max_len`);
    }
    combos = Infinity;
  }
  return combos;
}
function urlProblems(url, where, declared, usedParams, problems) {
  if (typeof url !== "string" || url.length > 300 || !/^https:\/\/[\x21-\x7e]+$/.test(url)) {
    return problems.push(`${where}: url must be https:// and plain ASCII`), null;
  }
  if (!URL_CHARS.test(url)) problems.push(`${where}: url has a character outside A-Z a-z 0-9 . _ ~ - / ? & = , : { }`);
  const rest = url.slice("https://".length);
  const hostPart = rest.split(/[/?#]/)[0];
  if (/[{}]/.test(hostPart)) problems.push(`${where}: no placeholder is allowed in the host`);
  if (/[@:]/.test(hostPart)) problems.push(`${where}: no user info or port in the host`);
  if (!/^\//.test(rest.slice(hostPart.length))) problems.push(`${where}: url needs a path after the host`);
  let left = url;
  for (const m of url.matchAll(/\{([^{}]*)\}/g)) {
    const n = m[1];
    if (declared.has(n)) usedParams.add(n);
    else if (!MACROS.includes(n)) problems.push(`${where}: placeholder ${shown([n])} is neither a declared param nor a macro`);
    left = left.replace(m[0], "");
  }
  if (/[{}]/.test(left)) problems.push(`${where}: unbalanced or empty braces in url`);
  if (url.split(/[?#]/)[0].split("/").some((s) => isDots(s))) problems.push(`${where}: url has a . or .. path segment`);
  return hostPart;
}
function validateSource(json, { lists = /* @__PURE__ */ new Map() } = {}) {
  const problems = [];
  const listMap = lists instanceof Map ? lists : new Map(Object.entries(lists));
  if (!isObject(json)) return { ok: false, problems: ["the source is not a JSON object"] };
  unknownKeys(json, SOURCE_KEYS, "source", problems);
  if (typeof json.id !== "string" || !SOURCE_ID.test(json.id)) problems.push("id must match ^[a-z0-9][a-z0-9-]{0,30}$");
  if (!isText(json.summary, 1, 120)) problems.push("summary must be a string of 1-120 characters");
  if (json.method !== "GET") problems.push("method must be GET");
  if (json.key !== null) problems.push("key must be null (a source that needs a key is not allowed yet)");
  let combos = 1;
  const declared = /* @__PURE__ */ new Set();
  if (!isObject(json.params) || Object.keys(json.params).length > 4) problems.push("params must be an object of at most 4 parameters");
  else {
    for (const [n, rule] of Object.entries(json.params)) {
      declared.add(n);
      combos *= paramProblems(n, rule, listMap, problems);
    }
  }
  const parts = [];
  const usedParams = /* @__PURE__ */ new Set();
  const outNames = [];
  if (!Array.isArray(json.upstream) || json.upstream.length < 1 || json.upstream.length > 3) {
    problems.push("upstream must be a list of 1-3 parts");
  } else {
    const multi = json.upstream.length > 1;
    if (multi && has(json, "pick")) problems.push("a merged source keeps pick inside each upstream part, not at the top");
    json.upstream.forEach((part, i) => {
      const w = `upstream[${i}]`;
      if (!isObject(part)) return problems.push(`${w}: a part is an object`);
      unknownKeys(part, PART_KEYS, w, problems);
      const host = urlProblems(part.url, w, declared, usedParams, problems);
      if (!Array.isArray(part.hosts) || part.hosts.length !== 1 || typeof part.hosts[0] !== "string" || !HOST.test(part.hosts[0]) || part.hosts[0].length > 253) {
        problems.push(`${w}: hosts must be a list of exactly one lower-case host name`);
      } else if (/^[0-9.]+$/.test(part.hosts[0]) || /^[0-9]+$/.test(part.hosts[0].split(".").pop())) {
        problems.push(`${w}: a host may not be an IP address`);
      } else if (host !== null && host !== part.hosts[0]) {
        problems.push(`${w}: the url host must equal the host in hosts`);
      }
      if (!Array.isArray(part.accept) || part.accept.length < 1 || part.accept.length > 4 || !part.accept.every((a) => typeof a === "string" && MEDIA_TYPE.test(a)) || new Set(part.accept).size !== part.accept.length) {
        problems.push(`${w}: accept must list 1-4 distinct lower-case media types`);
      }
      let pick = part.pick;
      if (has(part, "optional")) {
        if (part.optional !== true) problems.push(`${w}: optional is only ever true`);
        else if (i === 0) problems.push(`${w}: the first part cannot be optional`);
        else if (pick !== void 0 && isObject(pick) && Object.values(pick).some((n) => isObject(n) && has(n, "required"))) problems.push(`${w}: an optional part cannot have a required output`);
      }
      if (!multi) {
        if (has(part, "pick") === has(json, "pick")) problems.push("give pick exactly once: at the top or in the part");
        else if (has(json, "pick")) pick = json.pick;
      } else if (!has(part, "pick")) problems.push(`${w}: a merged part needs its own pick`);
      if (pick !== void 0) {
        const before = problems.length;
        outNames.push(...pickProblems(pick, `${w}.pick`, problems));
        if (problems.length === before) {
          try {
            compilePick(pick);
          } catch (e) {
            problems.push(`${w}.pick: the pick engine refuses it (${shown([String(e?.message ?? "").slice(0, 80)])})`);
          }
        }
      }
      parts.push({ hosts: part.hosts, url: part.url, accept: part.accept, pick, ...part.optional === true ? { optional: true } : {} });
    });
    if (new Set(outNames).size !== outNames.length) problems.push("output keys collide across upstream parts");
  }
  for (const n of declared) if (!usedParams.has(n)) problems.push(`params.${n}: is not used in any url`);
  const L = json.limits;
  if (!isObject(L)) problems.push("limits must be an object");
  else {
    unknownKeys(L, LIMIT_KEYS, "limits", problems);
    if (!isInt2(L.max_bytes) || L.max_bytes < 1 || L.max_bytes > MAX_BYTES_CEILING) problems.push(`limits.max_bytes must be an integer 1-${MAX_BYTES_CEILING}`);
    if (!isNumber(L.timeout_s) || L.timeout_s <= 0 || L.timeout_s > TIMEOUT_CEILING_S) problems.push(`limits.timeout_s must be above 0 and at most ${TIMEOUT_CEILING_S}`);
    if (!isInt2(L.min_interval_s) || L.min_interval_s < MIN_INTERVAL_FLOOR_S) problems.push(`limits.min_interval_s must be an integer of at least ${MIN_INTERVAL_FLOOR_S}`);
    if (!isInt2(L.max_variants) || L.max_variants < 1 || L.max_variants > MAX_VARIANTS_CEILING) problems.push(`limits.max_variants must be an integer 1-${MAX_VARIANTS_CEILING}`);
    else if (Number.isFinite(combos) && L.max_variants < combos) {
      problems.push(`limits.max_variants (${L.max_variants}) is below the ${combos} combinations the params allow`);
    }
  }
  const C = json.cache;
  if (!isObject(C)) problems.push("cache must be an object");
  else {
    unknownKeys(C, CACHE_KEYS, "cache", problems);
    if (!isInt2(C.ttl_s) || C.ttl_s < 1 || C.ttl_s > 86400) problems.push("cache.ttl_s must be an integer 1-86400");
    else if (isObject(L) && isInt2(L.min_interval_s) && C.ttl_s < L.min_interval_s) problems.push("cache.ttl_s must be at least limits.min_interval_s");
    if (!isInt2(C.max_stale_s) || C.max_stale_s > 604800) problems.push("cache.max_stale_s must be an integer up to 604800");
    else if (isInt2(C.ttl_s) && C.max_stale_s < C.ttl_s) problems.push("cache.max_stale_s must be at least cache.ttl_s");
    if (C.on_error !== "serve_stale") problems.push("cache.on_error must be serve_stale");
  }
  const Li = json.licence;
  if (!isObject(Li)) problems.push("licence must be an object");
  else {
    unknownKeys(Li, LICENCE_KEYS, "licence", problems);
    if (!isText(Li.name, 1, 200)) problems.push("licence.name must be a string of 1-200 characters");
    if (!isHttps(Li.url)) problems.push("licence.url must be an https:// link");
    if (!isText(Li.credit, 1, 200)) problems.push("licence.credit must be a non-empty string of up to 200 characters");
    if (has(Li, "notice") && !isText(Li.notice, 1, 200)) problems.push("licence.notice, when given, must be a string of 1-200 characters");
    if (!isText(Li.rules, 1, 300)) problems.push("licence.rules must be a string of 1-300 characters");
    if (Li.redistribute !== true) problems.push("licence.redistribute must be true (a source we may not serve is not listed)");
  }
  const Cl = json.client;
  if (!isObject(Cl)) problems.push("client must be an object");
  else {
    unknownKeys(Cl, CLIENT_KEYS, "client", problems);
    if (typeof Cl.user_agent !== "string" || !USER_AGENT.test(Cl.user_agent)) problems.push("client.user_agent must be a short name like akmon-platform/1");
    if (!isText(Cl.rate_note, 1, 200)) problems.push("client.rate_note must be a string of 1-200 characters");
  }
  const R = json.reviewed;
  if (!isObject(R)) problems.push("reviewed must be an object");
  else {
    unknownKeys(R, REVIEWED_KEYS, "reviewed", problems);
    if (!isDate(R.date)) problems.push("reviewed.date must be a YYYY-MM-DD date");
    if (!isText(R.by, 1, 120)) problems.push("reviewed.by must be a non-empty string");
    if (!isDate(R.terms_read)) problems.push("reviewed.terms_read must be a YYYY-MM-DD date");
  }
  if (typeof json.fixture !== "string" || !FIXTURE_NAME.test(json.fixture)) problems.push("fixture must be a file name like <id>.upstream.json");
  else if (typeof json.id === "string" && json.fixture !== `${json.id}.upstream.json`) problems.push("fixture must be <id>.upstream.json");
  if (problems.length) return { ok: false, problems };
  const source = {
    id: json.id,
    summary: json.summary,
    method: "GET",
    parts,
    params: json.params,
    limits: json.limits,
    cache: json.cache,
    licence: json.licence,
    key: null,
    client: json.client,
    reviewed: json.reviewed,
    fixture: json.fixture
  };
  return { ok: true, problems, source };
}
function validateList(json) {
  const problems = [];
  if (!isObject(json)) return { ok: false, problems: ["the list is not a JSON object"] };
  unknownKeys(json, LIST_KEYS, "list", problems);
  if (typeof json.id !== "string" || !SOURCE_ID.test(json.id)) problems.push("id must match ^[a-z0-9][a-z0-9-]{0,30}$");
  if (!isText(json.title, 1, 80)) problems.push("title must be a string of 1-80 characters");
  if (!Array.isArray(json.items) || json.items.length < 1 || json.items.length > MAX_VARIANTS_CEILING) {
    problems.push(`items must be a list of 1-${MAX_VARIANTS_CEILING} entries`);
  } else {
    const seen = /* @__PURE__ */ new Set();
    json.items.forEach((it, i) => {
      const w = `items[${i}]`;
      if (!isObject(it)) return problems.push(`${w}: an item is an object`);
      unknownKeys(it, ITEM_KEYS, w, problems);
      if (typeof it.id !== "string" || !LIST_ITEM_ID.test(it.id)) problems.push(`${w}: id must match ^[A-Za-z0-9_-]{1,16}$`);
      else if (seen.has(it.id)) problems.push(`${w}: duplicate id ${it.id}`);
      else seen.add(it.id);
      if (!isText(it.name, 1, 80)) problems.push(`${w}: name must be a string of 1-80 characters`);
      if (has(it, "lat") !== has(it, "lon")) problems.push(`${w}: give lat and lon together`);
      if (has(it, "lat") && (!isNumber(it.lat) || it.lat < -90 || it.lat > 90)) problems.push(`${w}: lat must be a number from -90 to 90`);
      if (has(it, "lon") && (!isNumber(it.lon) || it.lon < -180 || it.lon > 180)) problems.push(`${w}: lon must be a number from -180 to 180`);
      if (has(it, "url_values")) {
        const uv = it.url_values;
        const ok = isObject(uv) && Object.keys(uv).length <= 4 && Object.entries(uv).every(([k, v]) => PARAM_NAME.test(k) && typeof v === "string" && ENUM_VALUE.test(v) && !isDots(v));
        if (!ok) problems.push(`${w}: url_values must be up to 4 short safe values`);
      }
    });
  }
  if (problems.length) return { ok: false, problems };
  return { ok: true, problems, list: { id: json.id, title: json.title, items: json.items } };
}
function validateCatalog({ sources = {}, lists = {}, fixtures } = {}) {
  const problems = [];
  const good = /* @__PURE__ */ new Map();
  for (const key of Object.keys(lists).sort()) {
    const where = `lists/${key}.json`;
    const r = validateList(lists[key]);
    if (!r.ok) problems.push(...r.problems.map((p) => `${where}: ${p}`));
    else if (r.list.id !== key) problems.push(`${where}: id must equal the file name (${key})`);
    else good.set(key, r.list);
  }
  const used = /* @__PURE__ */ new Set();
  const ids = /* @__PURE__ */ new Set();
  const norm = /* @__PURE__ */ new Map();
  for (const key of Object.keys(sources).sort()) {
    const where = `sources/${key}.json`;
    const r = validateSource(sources[key], { lists: good });
    if (!r.ok) {
      problems.push(...r.problems.map((p) => `${where}: ${p}`));
      continue;
    }
    if (r.source.id !== key) problems.push(`${where}: id must equal the file name (${key})`);
    ids.add(key);
    norm.set(key, r.source);
    for (const rule of Object.values(r.source.params)) if (has(rule, "list")) used.add(rule.list);
    if (fixtures !== void 0 && !new Set(fixtures).has(r.source.fixture)) problems.push(`${where}: fixture file fixtures/${r.source.fixture} is missing`);
  }
  for (const name of good.keys()) {
    if (ids.has(name) || has(sources, name)) problems.push(`lists/${name}.json: a list name must not equal a source id`);
    if (!used.has(name) && norm.size === Object.keys(sources).length) problems.push(`lists/${name}.json: no source uses this list`);
  }
  return { ok: problems.length === 0, problems, sources: norm, lists: good };
}

// data/src/catalog.mjs
var sealed = /* @__PURE__ */ new WeakSet();
var FrozenMap = class extends Map {
  set(k, v) {
    if (sealed.has(this)) throw new TypeError("the catalog is read-only");
    return super.set(k, v);
  }
  delete() {
    throw new TypeError("the catalog is read-only");
  }
  clear() {
    throw new TypeError("the catalog is read-only");
  }
};
function deepFreeze(v) {
  if (v !== null && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}
function buildCatalog({ sources = {}, lists = {}, fixtures } = {}) {
  const r = validateCatalog({ sources, lists, fixtures });
  if (!r.ok) throw new Error(`live-data catalog is invalid:
${r.problems.map((p) => `  ${p}`).join("\n")}`);
  const s = new FrozenMap();
  const l = new FrozenMap();
  for (const [k, v] of r.sources) s.set(k, deepFreeze(structuredClone(v)));
  for (const [k, v] of r.lists) l.set(k, deepFreeze(structuredClone(v)));
  sealed.add(s);
  sealed.add(l);
  return Object.freeze({ sources: s, lists: l, ids: Object.freeze([...s.keys()].sort()) });
}

// catalog-data:catalog:data
var catalog_data_default = buildCatalog({ sources: { "quakes": { "id": "quakes", "summary": "USGS earthquakes, newest first", "method": "GET", "upstream": [{ "hosts": ["earthquake.usgs.gov"], "url": "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/{min}_{window}.geojson", "accept": ["application/json"] }], "pick": { "events": { "from": "features[*]", "limit": 100, "fields": { "id": { "from": "id", "type": "string", "max_len": 24 }, "mag": { "from": "properties.mag", "type": "number" }, "place": { "from": "properties.place", "type": "string", "max_len": 120 }, "t_ms": { "from": "properties.time", "type": "integer" }, "lon": { "from": "geometry.coordinates[0]", "type": "number" }, "lat": { "from": "geometry.coordinates[1]", "type": "number" }, "depth_km": { "from": "geometry.coordinates[2]", "type": "number" } } } }, "params": { "window": { "enum": ["hour", "day", "week"], "default": "day" }, "min": { "enum": ["2.5", "4.5", "significant"], "default": "2.5" } }, "limits": { "max_bytes": 1048576, "timeout_s": 3, "min_interval_s": 60, "max_variants": 9 }, "cache": { "ttl_s": 120, "max_stale_s": 10800, "on_error": "serve_stale" }, "licence": { "name": "US Government public domain (USGS-authored data); ANSS ComCat reuse assumed, not confirmed", "url": "https://www.usgs.gov/information-policies-and-instructions/copyrights-and-credits", "credit": "Earthquakes: U.S. Geological Survey / ANSS ComCat", "notice": "Automatic locations can change.", "rules": "Show the credit. No USGS logo.", "redistribute": true }, "key": null, "client": { "user_agent": "akmon-platform/1", "rate_note": "none published; the feed says updated every minute; one fetch per minute at most" }, "reviewed": { "date": "2026-12-23", "by": "council review, live-data PR", "terms_read": "2026-12-23" }, "fixture": "quakes.upstream.json" }, "river-now": { "id": "river-now", "summary": "USGS river gauge: flow and gage height", "method": "GET", "upstream": [{ "hosts": ["api.waterdata.usgs.gov"], "url": "https://api.waterdata.usgs.gov/ogcapi/v1/collections/latest-continuous/items?monitoring_location_id=USGS-{site}&parameter_code=00060,00065&f=json&limit=10", "accept": ["application/json"] }], "pick": { "t": { "from": "features[*].properties.time", "type": "time", "required": true, "transforms": ["first", "to_iso_time"] }, "flow_cfs": { "from": "features", "type": "number", "transforms": [{ "find": { "path": "properties.parameter_code", "equals": "00060" } }, { "get": "properties.value" }, "to_number", { "null_if": -999999 }] }, "flow_t": { "from": "features", "type": "time", "transforms": [{ "find": { "path": "properties.parameter_code", "equals": "00060" } }, { "get": "properties.time" }, "to_iso_time"] }, "stage_ft": { "from": "features", "type": "number", "transforms": [{ "find": { "path": "properties.parameter_code", "equals": "00065" } }, { "get": "properties.value" }, "to_number", { "null_if": -999999 }] }, "stage_t": { "from": "features", "type": "time", "transforms": [{ "find": { "path": "properties.parameter_code", "equals": "00065" } }, { "get": "properties.time" }, "to_iso_time"] } }, "params": { "site": { "list": "gauges", "default": "11162500" } }, "limits": { "max_bytes": 16384, "timeout_s": 3, "min_interval_s": 300, "max_variants": 64 }, "cache": { "ttl_s": 900, "max_stale_s": 21600, "on_error": "serve_stale" }, "licence": { "name": "US Government public domain (USGS-authored data)", "url": "https://www.usgs.gov/information-policies-and-instructions/copyrights-and-credits", "credit": "Streamflow: U.S. Geological Survey (provisional data)", "rules": "Show the credit. Say the data is provisional. Null means no reading: show it as missing. Each reading has its own time (flow_t, stage_t); show each one's age from its own time, never from t, which is only the first feature's.", "redistribute": true }, "key": null, "client": { "user_agent": "akmon-platform/1", "rate_note": "keyless API, rate limited per IP per hour (limit not published; a key only raises it); gauges update every 15 minutes to hourly; one fetch per gauge per 15 minutes" }, "reviewed": { "date": "2026-12-23", "by": "council review, live-data PR", "terms_read": "2026-12-24" }, "fixture": "river-now.upstream.json" }, "space-kp": { "id": "space-kp", "summary": "NOAA planetary K index, 3-hour series", "method": "GET", "upstream": [{ "hosts": ["services.swpc.noaa.gov"], "url": "https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json", "accept": ["application/json"] }], "pick": { "kp_now": { "from": "[-1].Kp", "type": "number", "required": true }, "t": { "from": "[-1].time_tag", "type": "time", "transforms": ["to_iso_time_utc"] }, "series": { "from": "[*]", "limit": 100, "fields": { "t": { "from": "time_tag", "type": "time", "transforms": ["to_iso_time_utc"] }, "kp": { "from": "Kp", "type": "number" } } } }, "params": {}, "limits": { "max_bytes": 65536, "timeout_s": 3, "min_interval_s": 60, "max_variants": 1 }, "cache": { "ttl_s": 300, "max_stale_s": 21600, "on_error": "serve_stale" }, "licence": { "name": "US Government public domain (NOAA SWPC, under the NWS disclaimer)", "url": "https://www.weather.gov/disclaimer", "credit": "Space weather: NOAA Space Weather Prediction Center", "rules": "Show the credit. Do not claim the data as your own, imply NOAA endorsement, or present edited data as official.", "redistribute": true }, "key": null, "client": { "user_agent": "akmon-platform/1", "rate_note": "no limit published; the file is cached 60 s upstream, one fetch per 5 minutes" }, "reviewed": { "date": "2026-12-23", "by": "council review, live-data PR", "terms_read": "2026-12-23" }, "fixture": "space-kp.upstream.json" }, "space-wind": { "id": "space-wind", "summary": "Solar wind speed and magnetic field, latest minute", "method": "GET", "upstream": [{ "hosts": ["services.swpc.noaa.gov"], "url": "https://services.swpc.noaa.gov/products/summary/solar-wind-speed.json", "accept": ["application/json"], "pick": { "t": { "from": "[0].time_tag", "type": "time", "transforms": ["to_iso_time"] }, "speed_kms": { "from": "[0].proton_speed", "type": "number", "required": true } } }, { "hosts": ["services.swpc.noaa.gov"], "url": "https://services.swpc.noaa.gov/products/summary/solar-wind-mag-field.json", "accept": ["application/json"], "pick": { "bt_nt": { "from": "[0].bt", "type": "number" }, "bz_nt": { "from": "[0].bz_gsm", "type": "number" } }, "optional": true }], "params": {}, "limits": { "max_bytes": 4096, "timeout_s": 3, "min_interval_s": 30, "max_variants": 1 }, "cache": { "ttl_s": 120, "max_stale_s": 7200, "on_error": "serve_stale" }, "licence": { "name": "US Government public domain (NOAA SWPC, under the NWS disclaimer)", "url": "https://www.weather.gov/disclaimer", "credit": "Space weather: NOAA Space Weather Prediction Center", "rules": "Show the credit. Do not claim the data as your own, imply NOAA endorsement, or present edited data as official.", "redistribute": true }, "key": null, "client": { "user_agent": "akmon-platform/1", "rate_note": "two tiny summary files cached 60 s upstream; one fetch per 2 minutes" }, "reviewed": { "date": "2026-12-23", "by": "council review, live-data PR", "terms_read": "2026-12-23" }, "fixture": "space-wind.upstream.json" }, "tides-next": { "id": "tides-next", "summary": "NOAA CO-OPS predicted highs and lows at a harbour, the next 48 hours and more (from the start of today, UTC)", "method": "GET", "upstream": [{ "hosts": ["api.tidesandcurrents.noaa.gov"], "url": "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?product=predictions&datum=MLLW&units=metric&time_zone=gmt&format=json&application=akmon-platform&interval=hilo&station={station}&begin_date={today_utc}&range=72", "accept": ["application/json"] }], "pick": { "events": { "from": "predictions[*]", "limit": 40, "fields": { "t": { "from": "t", "type": "time", "transforms": ["to_iso_time"] }, "kind": { "from": "type", "type": "string", "max_len": 4, "transforms": [{ "map": { "H": "high", "L": "low" } }] }, "level_m": { "from": "v", "type": "number", "transforms": ["to_number"] } }, "required": true } }, "params": { "station": { "list": "stations", "default": "9414290" } }, "limits": { "max_bytes": 8192, "timeout_s": 3, "min_interval_s": 600, "max_variants": 64 }, "cache": { "ttl_s": 21600, "max_stale_s": 172800, "on_error": "serve_stale" }, "licence": { "name": "US Government public domain (NOAA CO-OPS)", "url": "https://tidesandcurrents.noaa.gov/disclaimers.html", "credit": "Water levels: NOAA CO-OPS", "rules": "Show the credit. Do not edit the data and present it as official government material.", "redistribute": true }, "key": null, "client": { "user_agent": "akmon-platform/1", "rate_note": "API asks for an application name and no heavy use; predictions are computed, one fetch per station per 6 hours" }, "reviewed": { "date": "2026-12-23", "by": "council review, live-data PR", "terms_read": "2026-12-23" }, "fixture": "tides-next.upstream.json" }, "tides-now": { "id": "tides-now", "summary": "NOAA CO-OPS water level at a harbour, now", "method": "GET", "upstream": [{ "hosts": ["api.tidesandcurrents.noaa.gov"], "url": "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?product=water_level&datum=MLLW&units=metric&time_zone=gmt&format=json&application=akmon-platform&station={station}&date=latest", "accept": ["application/json"] }], "pick": { "station": { "from": "metadata", "fields": { "id": { "from": "id", "type": "string", "max_len": 8 }, "name": { "from": "name", "type": "string", "max_len": 60 }, "lat": { "from": "lat", "type": "number", "transforms": ["to_number"] }, "lon": { "from": "lon", "type": "number", "transforms": ["to_number"] } } }, "t": { "from": "data[0].t", "type": "time", "transforms": ["to_iso_time"] }, "level_m": { "from": "data[0].v", "type": "number", "transforms": ["to_number"], "required": true } }, "params": { "station": { "list": "stations", "default": "9414290" } }, "limits": { "max_bytes": 8192, "timeout_s": 3, "min_interval_s": 60, "max_variants": 64 }, "cache": { "ttl_s": 360, "max_stale_s": 10800, "on_error": "serve_stale" }, "licence": { "name": "US Government public domain (NOAA CO-OPS)", "url": "https://tidesandcurrents.noaa.gov/disclaimers.html", "credit": "Water levels: NOAA CO-OPS", "rules": "Show the credit. Do not edit the data and present it as official government material.", "redistribute": true }, "key": null, "client": { "user_agent": "akmon-platform/1", "rate_note": "API asks for an application name and no heavy use; one fetch per station per 6 minutes at most" }, "reviewed": { "date": "2026-12-23", "by": "council review, live-data PR", "terms_read": "2026-12-23" }, "fixture": "tides-now.upstream.json" }, "weather-now": { "id": "weather-now", "summary": "NWS latest observation at one airport station", "method": "GET", "upstream": [{ "hosts": ["api.weather.gov"], "url": "https://api.weather.gov/stations/{station}/observations/latest", "accept": ["application/geo+json"] }], "pick": { "t": { "from": "properties.timestamp", "type": "time", "transforms": ["to_iso_time"], "required": true }, "text": { "from": "properties.textDescription", "type": "string", "max_len": 60 }, "temp_c": { "from": "properties.temperature.value", "type": "number" }, "wind_kmh": { "from": "properties.windSpeed.value", "type": "number" }, "pressure_hpa": { "from": "properties.barometricPressure.value", "type": "number", "transforms": [{ "scale": 0.01 }, { "round": 1 }] } }, "params": { "station": { "list": "airports", "default": "KSFO" } }, "limits": { "max_bytes": 32768, "timeout_s": 3, "min_interval_s": 60, "max_variants": 64 }, "cache": { "ttl_s": 300, "max_stale_s": 10800, "on_error": "serve_stale" }, "licence": { "name": "US Government public domain (NOAA National Weather Service)", "url": "https://www.weather.gov/disclaimer", "credit": "Weather: NOAA National Weather Service", "rules": "Show the credit. Do not imply NWS endorsement or present edited data as official. A User-Agent is required.", "redistribute": true }, "key": null, "client": { "user_agent": "akmon-platform/1", "rate_note": "reasonable rate limits, not published; one fetch per station per 5 minutes at most" }, "reviewed": { "date": "2026-12-23", "by": "council review, live-data PR", "terms_read": "2026-12-23" }, "fixture": "weather-now.upstream.json" } }, lists: { "airports": { "id": "airports", "title": "Weather stations (NWS, airports)", "items": [{ "id": "KABQ", "name": "Albuquerque, NM", "lat": 35.04, "lon": -106.62 }, { "id": "PANC", "name": "Anchorage, AK", "lat": 61.17, "lon": -150.03 }, { "id": "KATL", "name": "Atlanta, GA", "lat": 33.63, "lon": -84.44 }, { "id": "KAUS", "name": "Austin, TX", "lat": 30.18, "lon": -97.68 }, { "id": "KBWI", "name": "Baltimore, MD", "lat": 39.17, "lon": -76.68 }, { "id": "KBIL", "name": "Billings, MT", "lat": 45.81, "lon": -108.55 }, { "id": "KBOI", "name": "Boise, ID", "lat": 43.57, "lon": -116.24 }, { "id": "KBOS", "name": "Boston, MA", "lat": 42.36, "lon": -71.01 }, { "id": "KBUF", "name": "Buffalo, NY", "lat": 42.94, "lon": -78.74 }, { "id": "KCHS", "name": "Charleston, SC", "lat": 32.9, "lon": -80.04 }, { "id": "KCLT", "name": "Charlotte, NC", "lat": 35.22, "lon": -80.95 }, { "id": "KCYS", "name": "Cheyenne, WY", "lat": 41.16, "lon": -104.81 }, { "id": "KORD", "name": "Chicago, IL", "lat": 41.96, "lon": -87.93 }, { "id": "KCLE", "name": "Cleveland, OH", "lat": 41.41, "lon": -81.85 }, { "id": "KDFW", "name": "Dallas-Fort Worth, TX", "lat": 32.9, "lon": -97.02 }, { "id": "KDEN", "name": "Denver, CO", "lat": 39.85, "lon": -104.66 }, { "id": "KDTW", "name": "Detroit, MI", "lat": 42.23, "lon": -83.33 }, { "id": "KELP", "name": "El Paso, TX", "lat": 31.81, "lon": -106.38 }, { "id": "PAFA", "name": "Fairbanks, AK", "lat": 64.8, "lon": -147.88 }, { "id": "KFAR", "name": "Fargo, ND", "lat": 46.92, "lon": -96.81 }, { "id": "KIAH", "name": "Houston, TX", "lat": 29.98, "lon": -95.36 }, { "id": "KIND", "name": "Indianapolis, IN", "lat": 39.73, "lon": -86.28 }, { "id": "KJAN", "name": "Jackson, MS", "lat": 32.32, "lon": -90.08 }, { "id": "KJAX", "name": "Jacksonville, FL", "lat": 30.5, "lon": -81.69 }, { "id": "PAJN", "name": "Juneau, AK", "lat": 58.35, "lon": -134.56 }, { "id": "KMCI", "name": "Kansas City, MO", "lat": 39.32, "lon": -94.72 }, { "id": "KLAS", "name": "Las Vegas, NV", "lat": 36.07, "lon": -115.16 }, { "id": "KLIT", "name": "Little Rock, AR", "lat": 34.73, "lon": -92.24 }, { "id": "KLAX", "name": "Los Angeles, CA", "lat": 33.94, "lon": -118.39 }, { "id": "KMEM", "name": "Memphis, TN", "lat": 35.06, "lon": -89.99 }, { "id": "KMIA", "name": "Miami, FL", "lat": 25.79, "lon": -80.32 }, { "id": "KMKE", "name": "Milwaukee, WI", "lat": 42.95, "lon": -87.9 }, { "id": "KMSP", "name": "Minneapolis, MN", "lat": 44.89, "lon": -93.23 }, { "id": "KBNA", "name": "Nashville, TN", "lat": 36.11, "lon": -86.69 }, { "id": "KMSY", "name": "New Orleans, LA", "lat": 30, "lon": -90.28 }, { "id": "KJFK", "name": "New York (JFK), NY", "lat": 40.64, "lon": -73.76 }, { "id": "PAOM", "name": "Nome, AK", "lat": 64.51, "lon": -165.44 }, { "id": "KORF", "name": "Norfolk, VA", "lat": 36.9, "lon": -76.19 }, { "id": "KOKC", "name": "Oklahoma City, OK", "lat": 35.38, "lon": -97.6 }, { "id": "KOMA", "name": "Omaha, NE", "lat": 41.31, "lon": -95.9 }, { "id": "KMCO", "name": "Orlando, FL", "lat": 28.43, "lon": -81.31 }, { "id": "KPHL", "name": "Philadelphia, PA", "lat": 39.87, "lon": -75.23 }, { "id": "KPHX", "name": "Phoenix, AZ", "lat": 33.43, "lon": -112 }, { "id": "KPIT", "name": "Pittsburgh, PA", "lat": 40.48, "lon": -80.21 }, { "id": "KPDX", "name": "Portland, OR", "lat": 45.6, "lon": -122.61 }, { "id": "KPVD", "name": "Providence, RI", "lat": 41.72, "lon": -71.43 }, { "id": "KRDU", "name": "Raleigh-Durham, NC", "lat": 35.89, "lon": -78.78 }, { "id": "KRIC", "name": "Richmond, VA", "lat": 37.51, "lon": -77.32 }, { "id": "KSMF", "name": "Sacramento, CA", "lat": 38.7, "lon": -121.59 }, { "id": "KSLC", "name": "Salt Lake City, UT", "lat": 40.77, "lon": -111.96 }, { "id": "KSAT", "name": "San Antonio, TX", "lat": 29.54, "lon": -98.48 }, { "id": "KSAN", "name": "San Diego, CA", "lat": 32.74, "lon": -117.2 }, { "id": "KSFO", "name": "San Francisco, CA", "lat": 37.62, "lon": -122.37 }, { "id": "KSEA", "name": "Seattle, WA", "lat": 47.44, "lon": -122.31 }, { "id": "KFSD", "name": "Sioux Falls, SD", "lat": 43.58, "lon": -96.75 }, { "id": "KGEG", "name": "Spokane, WA", "lat": 47.62, "lon": -117.53 }, { "id": "KSTL", "name": "St. Louis, MO", "lat": 38.75, "lon": -90.37 }, { "id": "KTPA", "name": "Tampa, FL", "lat": 27.96, "lon": -82.54 }, { "id": "KDCA", "name": "Washington, DC", "lat": 38.85, "lon": -77.03 }, { "id": "KICT", "name": "Wichita, KS", "lat": 37.65, "lon": -97.43 }] }, "gauges": { "id": "gauges", "title": "River gauges (USGS)", "items": [{ "id": "03049500", "name": "Allegheny River at Natrona, PA", "lat": 40.6153, "lon": -79.7184 }, { "id": "02226000", "name": "Altamaha River at Doctortown, GA", "lat": 31.6547, "lon": -81.8275 }, { "id": "13206000", "name": "Boise River near Boise, ID", "lat": 43.6606, "lon": -116.2792 }, { "id": "08074000", "name": "Buffalo Bayou at Houston, TX", "lat": 29.7602, "lon": -95.4086 }, { "id": "06752260", "name": "Cache la Poudre River at Fort Collins, CO", "lat": 40.5881, "lon": -105.0692 }, { "id": "02105769", "name": "Cape Fear River near Kelly, NC", "lat": 34.4044, "lon": -78.2936 }, { "id": "08158000", "name": "Colorado River at Austin, TX", "lat": 30.2461, "lon": -97.6801 }, { "id": "09380000", "name": "Colorado River at Lees Ferry, AZ", "lat": 36.8643, "lon": -111.5879 }, { "id": "14105700", "name": "Columbia River at The Dalles, OR", "lat": 45.6083, "lon": -121.1899 }, { "id": "01463500", "name": "Delaware River at Trenton, NJ", "lat": 40.2217, "lon": -74.7781 }, { "id": "12113000", "name": "Green River near Auburn, WA", "lat": 47.3123, "lon": -122.204 }, { "id": "16103000", "name": "Hanalei River at Hanalei, HI", "lat": 22.1796, "lon": -159.4664 }, { "id": "02037500", "name": "James River near Richmond, VA", "lat": 37.5632, "lon": -77.5469 }, { "id": "15052500", "name": "Mendenhall River near Auke Bay, AK", "lat": 58.4294, "lon": -134.5746 }, { "id": "01100000", "name": "Merrimack River at Lowell, MA", "lat": 42.6459, "lon": -71.2984 }, { "id": "04087000", "name": "Milwaukee River at Milwaukee, WI", "lat": 43.1, "lon": -87.909 }, { "id": "07010000", "name": "Mississippi River at St. Louis, MO", "lat": 38.629, "lon": -90.1798 }, { "id": "05331000", "name": "Mississippi River at St. Paul, MN", "lat": 44.9444, "lon": -93.0881 }, { "id": "06934500", "name": "Missouri River at Hermann, MO", "lat": 38.7098, "lon": -91.4385 }, { "id": "06610000", "name": "Missouri River at Omaha, NE", "lat": 41.2591, "lon": -95.9232 }, { "id": "01357500", "name": "Mohawk River at Cohoes, NY", "lat": 42.7854, "lon": -73.7078 }, { "id": "02296750", "name": "Peace River at Arcadia, FL", "lat": 27.2209, "lon": -81.8762 }, { "id": "11162500", "name": "Pescadero Creek near Pescadero, CA", "lat": 37.2607, "lon": -122.3288 }, { "id": "01646500", "name": "Potomac River at Little Falls (Washington), DC", "lat": 38.9498, "lon": -77.1276 }, { "id": "08330000", "name": "Rio Grande at Albuquerque, NM", "lat": 35.0892, "lon": -106.6807 }, { "id": "11447650", "name": "Sacramento River at Freeport, CA", "lat": 38.4557, "lon": -121.5016 }, { "id": "02231000", "name": "St. Marys River near Macclenny, FL", "lat": 30.3588, "lon": -82.0815 }, { "id": "01570500", "name": "Susquehanna River at Harrisburg, PA", "lat": 40.2547, "lon": -76.8861 }] }, "stations": { "id": "stations", "title": "Tide stations (NOAA CO-OPS)", "items": [{ "id": "9455920", "name": "Anchorage, AK", "lat": 61.2375, "lon": -149.8904 }, { "id": "1630000", "name": "Apra Harbor, Guam", "lat": 13.4434, "lon": 144.6564 }, { "id": "9439040", "name": "Astoria, OR", "lat": 46.2073, "lon": -123.7683 }, { "id": "8534720", "name": "Atlantic City, NJ", "lat": 39.3567, "lon": -74.4181 }, { "id": "8574680", "name": "Baltimore, MD", "lat": 39.2667, "lon": -76.5783 }, { "id": "8443970", "name": "Boston, MA", "lat": 42.3539, "lon": -71.0503 }, { "id": "8665530", "name": "Charleston, SC", "lat": 32.7808, "lon": -79.9236 }, { "id": "9751639", "name": "Charlotte Amalie, VI", "lat": 18.3306, "lon": -64.9258 }, { "id": "8775870", "name": "Corpus Christi (Bob Hall Pier), TX", "lat": 27.58, "lon": -97.2167 }, { "id": "9419750", "name": "Crescent City, CA", "lat": 41.7456, "lon": -124.1844 }, { "id": "8735180", "name": "Dauphin Island, AL", "lat": 30.25, "lon": -88.075 }, { "id": "8651370", "name": "Duck, NC", "lat": 36.1833, "lon": -75.7467 }, { "id": "8410140", "name": "Eastport, ME", "lat": 44.9046, "lon": -66.9829 }, { "id": "8670870", "name": "Fort Pulaski (Savannah), GA", "lat": 32.0347, "lon": -80.903 }, { "id": "8771450", "name": "Galveston, TX", "lat": 29.31, "lon": -94.7933 }, { "id": "8761724", "name": "Grand Isle, LA", "lat": 29.2633, "lon": -89.9567 }, { "id": "1617760", "name": "Hilo, HI", "lat": 19.7303, "lon": -155.0556 }, { "id": "1612340", "name": "Honolulu, HI", "lat": 21.3033, "lon": -157.8645 }, { "id": "9452210", "name": "Juneau, AK", "lat": 58.2988, "lon": -134.4106 }, { "id": "1615680", "name": "Kahului, HI", "lat": 20.8949, "lon": -156.469 }, { "id": "8724580", "name": "Key West, FL", "lat": 24.5557, "lon": -81.8079 }, { "id": "9457292", "name": "Kodiak, AK", "lat": 57.7317, "lon": -152.512 }, { "id": "8557380", "name": "Lewes, DE", "lat": 38.7828, "lon": -75.1193 }, { "id": "9410660", "name": "Los Angeles, CA", "lat": 33.72, "lon": -118.272 }, { "id": "8510560", "name": "Montauk, NY", "lat": 41.0483, "lon": -71.9594 }, { "id": "9413450", "name": "Monterey, CA", "lat": 36.6089, "lon": -121.8914 }, { "id": "9443090", "name": "Neah Bay, WA", "lat": 48.3707, "lon": -124.6016 }, { "id": "8461490", "name": "New London, CT", "lat": 41.3717, "lon": -72.0956 }, { "id": "8452660", "name": "Newport, RI", "lat": 41.5043, "lon": -71.3261 }, { "id": "9468756", "name": "Nome, AK", "lat": 64.4946, "lon": -165.4396 }, { "id": "1770000", "name": "Pago Pago, American Samoa", "lat": -14.28, "lon": -170.69 }, { "id": "8545240", "name": "Philadelphia, PA", "lat": 39.9331, "lon": -75.142 }, { "id": "8418150", "name": "Portland, ME", "lat": 43.6581, "lon": -70.2442 }, { "id": "9410170", "name": "San Diego, CA", "lat": 32.7156, "lon": -117.1767 }, { "id": "9414290", "name": "San Francisco, CA", "lat": 37.8063, "lon": -122.4659 }, { "id": "9755371", "name": "San Juan, PR", "lat": 18.4589, "lon": -66.1164 }, { "id": "9447130", "name": "Seattle, WA", "lat": 47.6026, "lon": -122.3393 }, { "id": "8638610", "name": "Sewells Point (Norfolk), VA", "lat": 36.9428, "lon": -76.3286 }, { "id": "9451600", "name": "Sitka, AK", "lat": 57.0511, "lon": -135.3441 }, { "id": "9435380", "name": "South Beach (Newport), OR", "lat": 44.6254, "lon": -124.0449 }, { "id": "8726520", "name": "St. Petersburg, FL", "lat": 27.7606, "lon": -82.6269 }, { "id": "8518750", "name": "The Battery (New York), NY", "lat": 40.7006, "lon": -74.0142 }, { "id": "9462620", "name": "Unalaska, AK", "lat": 53.8792, "lon": -166.5403 }, { "id": "8594900", "name": "Washington, DC", "lat": 38.8733, "lon": -77.0217 }] } } });

// data/src/gate-handler.mjs
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

// src/log.mjs
import { createHmac } from "node:crypto";
var FIELDS = ["at", "app", "who", "call", "status", "ms", "cost_usd", "outcome", "reason", "out_tokens", "reasoning_tokens", "rate_retries", "members", "added", "removed"];
var REASONS = /* @__PURE__ */ new Set([
  "scope_refused",
  // the authorization server refused the scope
  "login_denied",
  // the player, or the server, said no at Bluesky
  "par_failed",
  // the pushed authorization request failed
  "token_failed",
  // the code exchange failed
  "resolve_failed",
  // the handle, DID document or server metadata didn't resolve
  "state_unknown",
  // a callback with a missing, unknown or reused state
  "state_mismatch",
  // a callback without the pre-login cookie that started it
  "callback_failed",
  // any other refusal inside the OAuth client's callback
  "key_failed",
  // the app's signing key couldn't be read or made
  "deadline",
  // the callback ran past its deadline
  "appview_failed",
  // a public AppView read failed
  "appview_malformed",
  // an AppView answer wasn't the expected shape
  "relationships_failed",
  // a public getRelationships read (blocks) failed
  "closeness_unavailable",
  // the player's own records couldn't all be read; the moot list kept the follows order, or what was read
  "store_failed",
  // a table or bucket write failed
  "store_busy",
  // the table was busy (a transaction conflict or throttling) and the write was tried again; as a failure, it stayed busy through every try
  "revoke_failed",
  // signing the token out failed (best effort)
  "avatar_unavailable",
  // a reference "avatar" job had no avatar the edit call takes (none, a GIF, or a failed read); it drew from the prompt alone
  "refused",
  // OpenAI refused a job's request on its content (a fixed error code); the job failed
  "ai_busy",
  // a run was turned away: as many AI jobs were running everywhere as the platform allows at once
  "text_truncated",
  // a text call's answer was cut at max_output_tokens (reasoning and answer used the limit), so it had no text
  "text_incomplete",
  // a text call's answer was incomplete for another reason
  "text_failed",
  // a text call's answer was failed or cancelled
  "text_empty",
  // a text call completed with no text in it
  "openai_rate_limited",
  // OpenAI answered 429
  "openai_unavailable",
  // OpenAI answered 5xx
  "openai_rejected",
  // OpenAI answered another error status (not a content refusal)
  "openai_timeout",
  // OpenAI did not answer in time
  "openai_unreachable",
  // the call to OpenAI failed before any answer
  "no_answer_image",
  // an image call answered without a usable image
  "audience_failed",
  // the audience refresh couldn't read every source; the last good list stays
  "audience_shrunk",
  // a source or the list shrank too far at once; the last good list stays
  "audience_growth",
  // a source added more people at once than allowed, or there was no list to compare with; held
  "audience_too_big",
  // the audience would pass its fixed size limit; held
  "internal"
]);
FIELDS.push("source", "age_s", "fetch_ms", "via");
for (const code of [
  "not_listed",
  // the source is not in the catalog (or the event is not a fetch request)
  "bad_params",
  // the parameters failed the source's rules
  "no_variant_room",
  // the source already has its maximum of live parameter combinations
  "too_soon",
  // inside the source's minimum interval or a failure's back-off
  "no_budget",
  // no upstream fetch token this minute (platform, member reserve or per-source cap)
  "address_refused",
  // the upstream resolved only to addresses outside the allowed set
  "dns_failed",
  // the upstream host did not resolve
  "connect_failed",
  // the connection or TLS failed
  "timeout",
  // the fetch passed its deadline
  "status",
  // the upstream answered a status other than 200
  "redirect",
  // the upstream answered a redirect (never followed)
  "type_refused",
  // the media type is not in the source's allow list
  "too_large",
  // the answer, or the trimmed row, passed its size cap
  "bad_json",
  // the answer was not JSON within the depth and node limits
  "no_match",
  // the answer matched none of the declared roots
  "lock_held",
  // another refresh of the same row is running
  "data_closed",
  // the gate: data is switched off (platform or app)
  "data_not_enabled",
  // the gate: the app may not use this source
  "data_bad_params",
  // the gate: the request's parameters were refused
  "data_limited",
  // the gate: a limiter or concurrency cap said busy
  "data_unavailable",
  // the gate: the cache or config could not be read
  "superseded",
  // the fetcher: a newer row for the same key landed while this fetch ran; this result was dropped
  "lock_stuck",
  // the fetcher: its lock could not be freed (it lapses by itself in 10 s); a fixed reason apart from store_failed
  "data_denied",
  // the gate: the app is in data_deny
  "registry_missing"
  // the gate: an app in data_apps has no registry entry (logged at most once a minute per app)
]) REASONS.add(code);
var logKey = null;
function pseudonym(fields) {
  if (!logKey || typeof fields.did !== "string" || fields.did === "") return void 0;
  const day = (typeof fields.at === "string" ? fields.at : (/* @__PURE__ */ new Date()).toISOString()).slice(0, 10);
  return createHmac("sha256", logKey).update(`${day}\0${fields.did}`).digest("hex").slice(0, 12);
}
var DID_IN_TEXT = /did:[a-z0-9]+:[A-Za-z0-9._:%-]+/gi;
function log(fields) {
  const out = {};
  for (const k of FIELDS) {
    const v = k === "who" ? fields ? pseudonym(fields) : void 0 : fields && Object.hasOwn(fields, k) ? fields[k] : void 0;
    if (v !== void 0) out[k] = typeof v === "string" ? v.replace(DID_IN_TEXT, "[did]") : v;
  }
  if (out.reason !== void 0 && !REASONS.has(out.reason)) out.reason = "internal";
  console.log(JSON.stringify(out));
}

// src/db.mjs
import {
  BatchWriteCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand
} from "@aws-sdk/lib-dynamodb";
var RETRY_CANCEL_CODES = /* @__PURE__ */ new Set(["TransactionConflict", "ThrottlingError", "ProvisionedThroughputExceeded"]);
var RETRY_REFUSED_NAMES = /* @__PURE__ */ new Set(["ThrottlingException", "ProvisionedThroughputExceededException", "RequestLimitExceeded"]);
var WRITE_ATTEMPTS = 6;
var BACKOFF_BASE_MS = 25;
var BACKOFF_CAP_MS = 400;
function isBusy(err) {
  if ((err?.$metadata?.attempts ?? 1) > 1) return false;
  if (RETRY_REFUSED_NAMES.has(err?.name)) return true;
  if (err?.name !== "TransactionCanceledException") return false;
  const codes = (err.CancellationReasons ?? []).map((r) => r?.Code).filter((c) => c && c !== "None");
  return codes.some((c) => RETRY_CANCEL_CODES.has(c)) && codes.every((c) => RETRY_CANCEL_CODES.has(c) || c === "ConditionalCheckFailed");
}
var sleepMs = (ms) => new Promise((res) => setTimeout(res, ms));
var isLive = (item, now) => item.expires_at === void 0 || item.expires_at > now;
function checkPrefix(p) {
  if (typeof p !== "string" || p === "") throw new TypeError("scan needs a non-empty pkPrefix");
}
function checkKey(pk, sk) {
  if (typeof pk !== "string" || pk === "" || typeof sk !== "string" || sk === "") {
    throw new TypeError("pk and sk must be non-empty strings");
  }
}
function checkLimit(limit) {
  if (limit !== void 0 && !(Number.isSafeInteger(limit) && limit >= 1)) {
    throw new TypeError("limit must be an integer of at least 1");
  }
}
function checkOps(ops) {
  if (!Array.isArray(ops) || ops.length === 0) throw new TypeError("addWithCaps needs at least one op");
  if (ops.length > 100) throw new RangeError("addWithCaps takes at most 100 ops");
  const seen = /* @__PURE__ */ new Set();
  for (const op of ops) {
    checkKey(op.pk, op.sk);
    const id = JSON.stringify([op.pk, op.sk]);
    if (seen.has(id)) throw new Error("addWithCaps: two ops on the same item");
    seen.add(id);
    const add = op.add ?? {};
    if (Object.keys(add).length === 0 && Object.keys(op.set ?? {}).length === 0 && (op.unset ?? []).length === 0) throw new TypeError("addWithCaps: each op needs an add, a set or an unset");
    for (const [f, v] of Object.entries(add)) {
      if (f === "pk" || f === "sk") throw new TypeError("addWithCaps: pk and sk cannot be added to");
      if (!Number.isSafeInteger(v)) throw new TypeError(`addWithCaps: add.${f} must be an integer`);
    }
    for (const [f, v] of Object.entries(op.caps ?? {})) {
      if (!(f in add)) throw new TypeError(`addWithCaps: cap on ${f} without an add`);
      if (!Number.isSafeInteger(v)) throw new TypeError(`addWithCaps: caps.${f} must be an integer`);
    }
    for (const f of Object.keys(op.set ?? {})) {
      if (f === "pk" || f === "sk" || f in add) throw new TypeError(`addWithCaps: cannot set ${f}`);
    }
    for (const f of op.unset ?? []) {
      if (f === "pk" || f === "sk" || f in add || f in (op.set ?? {})) throw new TypeError(`addWithCaps: cannot unset ${f}`);
    }
  }
}
function dynamoDb({ client, table, clock, sleep = sleepMs, random = Math.random, onRetry }) {
  const now = () => clock.now();
  const noteRetry = onRetry ?? (() => log({ at: new Date(now() * 1e3).toISOString(), call: "db write", outcome: "retried", reason: "store_busy" }));
  async function get(pk, sk) {
    checkKey(pk, sk);
    const r = await client.send(new GetCommand({ TableName: table, Key: { pk, sk }, ConsistentRead: true }));
    return r.Item && isLive(r.Item, now()) ? r.Item : null;
  }
  async function put(item, { ifAbsent = false } = {}) {
    checkKey(item?.pk, item?.sk);
    const input = { TableName: table, Item: item };
    if (ifAbsent) {
      input.ConditionExpression = "attribute_not_exists(pk) OR expires_at <= :now";
      input.ExpressionAttributeValues = { ":now": now() };
    }
    try {
      await client.send(new PutCommand(input));
      return true;
    } catch (e) {
      if (ifAbsent && e?.name === "ConditionalCheckFailedException") return false;
      throw e;
    }
  }
  async function query(pk, { skPrefix, limit } = {}) {
    checkKey(pk, "x");
    checkLimit(limit);
    const out = [];
    let start;
    do {
      const names = { "#pk": "pk" };
      const values = { ":pk": pk };
      let key = "#pk = :pk";
      if (skPrefix) {
        names["#sk"] = "sk";
        values[":p"] = skPrefix;
        key += " AND begins_with(#sk, :p)";
      }
      const input = {
        TableName: table,
        KeyConditionExpression: key,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ConsistentRead: true,
        ExclusiveStartKey: start
      };
      if (limit !== void 0) input.Limit = limit - out.length;
      const r = await client.send(new QueryCommand(input));
      const t = now();
      for (const it of r.Items ?? []) if (isLive(it, t)) out.push(it);
      start = r.LastEvaluatedKey;
    } while (start && (limit === void 0 || out.length < limit));
    return limit === void 0 ? out : out.slice(0, limit);
  }
  async function del(pk, sk) {
    checkKey(pk, sk);
    await client.send(new DeleteCommand({ TableName: table, Key: { pk, sk } }));
  }
  async function deletePartition(pk, { keep } = {}) {
    checkKey(pk, "x");
    let count = 0;
    let start;
    do {
      const r = await client.send(new QueryCommand({
        TableName: table,
        KeyConditionExpression: "#pk = :pk",
        ExpressionAttributeNames: { "#pk": "pk", "#sk": "sk" },
        ExpressionAttributeValues: { ":pk": pk },
        ProjectionExpression: "#pk, #sk",
        ConsistentRead: true,
        ExclusiveStartKey: start
      }));
      start = r.LastEvaluatedKey;
      const keys = (r.Items ?? []).filter(({ sk }) => !keep?.(sk)).map(({ pk: p, sk }) => ({ pk: p, sk }));
      for (let i = 0; i < keys.length; i += 25) {
        let pending = keys.slice(i, i + 25).map((Key) => ({ DeleteRequest: { Key } }));
        for (let attempt = 0; pending.length > 0; attempt++) {
          if (attempt >= 8) throw new Error("deletePartition: DynamoDB kept returning unprocessed deletes");
          if (attempt > 0) await new Promise((res) => setTimeout(res, 25 * 2 ** attempt));
          const b = await client.send(new BatchWriteCommand({ RequestItems: { [table]: pending } }));
          pending = b.UnprocessedItems?.[table] ?? [];
        }
        count += Math.min(25, keys.length - i);
      }
    } while (start);
    return count;
  }
  async function addWithCaps(ops) {
    checkOps(ops);
    const items = [];
    for (const op of ops) {
      const names = {};
      const values = {};
      const adds = [];
      const sets = [];
      const removes = [];
      const conds = [];
      let n = 0;
      for (const [f, v] of Object.entries(op.add ?? {})) {
        const i = n++;
        names[`#a${i}`] = f;
        values[`:a${i}`] = v;
        adds.push(`#a${i} :a${i}`);
        const cap = op.caps?.[f];
        if (cap !== void 0) {
          values[`:c${i}`] = cap - v;
          conds.push(v <= cap ? `(attribute_not_exists(#a${i}) OR #a${i} <= :c${i})` : `#a${i} <= :c${i}`);
        }
      }
      for (const [f, v] of Object.entries(op.set ?? {})) {
        const i = n++;
        names[`#s${i}`] = f;
        values[`:s${i}`] = v;
        sets.push(`#s${i} = :s${i}`);
      }
      for (const f of op.unset ?? []) {
        const i = n++;
        names[`#r${i}`] = f;
        removes.push(`#r${i}`);
      }
      if (op.exists === true) {
        names["#pk"] = "pk";
        conds.unshift("attribute_exists(#pk)");
      }
      const update = { TableName: table, Key: { pk: op.pk, sk: op.sk }, ExpressionAttributeNames: names, ExpressionAttributeValues: values };
      if (Object.keys(values).length === 0) delete update.ExpressionAttributeValues;
      update.UpdateExpression = [adds.length ? `ADD ${adds.join(", ")}` : "", sets.length ? `SET ${sets.join(", ")}` : "", removes.length ? `REMOVE ${removes.join(", ")}` : ""].filter(Boolean).join(" ");
      if (conds.length) update.ConditionExpression = conds.join(" AND ");
      items.push({ Update: update });
    }
    for (let attempt = 1; ; attempt++) {
      try {
        await client.send(new TransactWriteCommand({ TransactItems: items }));
        return true;
      } catch (e) {
        if (e?.name === "TransactionCanceledException") {
          const codes = (e.CancellationReasons ?? []).map((r) => r.Code).filter((c) => c && c !== "None");
          if (codes.length > 0 && codes.every((c) => c === "ConditionalCheckFailed")) return false;
        }
        if (!isBusy(e)) throw e;
        if (attempt >= WRITE_ATTEMPTS) throw e;
        noteRetry({ attempt });
        await sleep(Math.floor(random() * Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempt)));
      }
    }
  }
  async function scan({ pkPrefix } = {}) {
    checkPrefix(pkPrefix);
    const out = [];
    let start;
    do {
      const r = await client.send(new ScanCommand({
        TableName: table,
        FilterExpression: "begins_with(#pk, :p)",
        ExpressionAttributeNames: { "#pk": "pk" },
        ExpressionAttributeValues: { ":p": pkPrefix },
        ConsistentRead: true,
        ExclusiveStartKey: start
      }));
      const t = now();
      for (const it of r.Items ?? []) if (isLive(it, t)) out.push(it);
      start = r.LastEvaluatedKey;
    } while (start);
    return out;
  }
  return { get, put, query, delete: del, deletePartition, addWithCaps, scan };
}

// src/http.mjs
var BASE_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
function respond({ status, body, headers = {}, cookies } = {}) {
  const out = { ...BASE_HEADERS };
  let payload = "";
  if (typeof body === "string" || Buffer.isBuffer(body)) {
    payload = body;
  } else if (body !== void 0) {
    out["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = String(v);
  delete out.server;
  const res = { status, headers: out, body: payload };
  if (cookies?.length) res.cookies = [...cookies];
  return res;
}
function viewerIp(value) {
  if (typeof value !== "string") return null;
  const m = /^(.+):(\d{1,5})$/.exec(value.trim());
  return m ? m[1] : null;
}
function parseCookies(list) {
  const jar = /* @__PURE__ */ Object.create(null);
  for (const c of Array.isArray(list) ? list : []) {
    const i = typeof c === "string" ? c.indexOf("=") : -1;
    if (i <= 0) continue;
    const name = c.slice(0, i).trim();
    if (!(name in jar)) jar[name] = c.slice(i + 1).trim();
  }
  return jar;
}
function fromUrlEvent(event) {
  const headers = /* @__PURE__ */ Object.create(null);
  for (const [k, v] of Object.entries(event.headers ?? {})) headers[k.toLowerCase()] = String(v);
  const query = /* @__PURE__ */ Object.create(null);
  for (const [k, v] of new URLSearchParams(event.rawQueryString ?? "")) if (!(k in query)) query[k] = v;
  const raw = event.body ?? "";
  return {
    method: String(event.requestContext?.http?.method ?? "").toUpperCase(),
    path: String(event.rawPath ?? ""),
    query,
    headers,
    cookies: parseCookies(event.cookies),
    body: Buffer.from(raw, event.isBase64Encoded ? "base64" : "utf8"),
    ip: viewerIp(headers["cloudfront-viewer-address"])
  };
}
function toUrlResult(res) {
  const binary = Buffer.isBuffer(res.body);
  const out = {
    statusCode: res.status,
    headers: res.headers,
    body: binary ? res.body.toString("base64") : res.body,
    isBase64Encoded: binary
  };
  if (res.cookies?.length) out.cookies = res.cookies;
  return out;
}

// data/src/gate.mjs
import { createHash as createHash2, timingSafeEqual } from "node:crypto";

// src/audience.mjs
var MAX_SOURCES = 12;
var MAX_DENY = 50;
var MAX_ADD_DEFAULT = 25;
var MAX_ADD_CEILING = 500;
var DID_RE = /^did:(plc:[a-z2-7]{24}|web:[a-z0-9.-]{1,253}(%3[aA][0-9]{1,5})?)$/;
var LIST_URI_RE = /^at:\/\/(did:(?:plc:[a-z2-7]{24}|web:[a-z0-9.-]{1,253}(?:%3[aA][0-9]{1,5})?))\/app\.bsky\.graph\.list\/([A-Za-z0-9._~:-]{1,512})$/;
var PACK_URI_RE = /^at:\/\/(did:(?:plc:[a-z2-7]{24}|web:[a-z0-9.-]{1,253}(?:%3[aA][0-9]{1,5})?))\/app\.bsky\.graph\.starterpack\/([A-Za-z0-9._~:-]{1,512})$/;
var isObject2 = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var isDid = (v) => typeof v === "string" && DID_RE.test(v);
function parseAudience(raw) {
  if (!isObject2(raw)) return null;
  const known = /* @__PURE__ */ new Set(["lists", "starter_packs", "mutuals_of", "block_lists", "owner_did", "deny_dids", "max_add"]);
  if (!Object.keys(raw).every((k) => known.has(k))) return null;
  const arr = (k, ok, max) => {
    const v = raw[k] ?? [];
    return Array.isArray(v) && v.length <= max && v.every(ok) && new Set(v).size === v.length ? [...v] : null;
  };
  const lists = arr("lists", (u) => typeof u === "string" && LIST_URI_RE.test(u), MAX_SOURCES);
  const packs = arr("starter_packs", (u) => typeof u === "string" && PACK_URI_RE.test(u), MAX_SOURCES);
  const mutuals = arr("mutuals_of", isDid, MAX_SOURCES);
  const blocks = arr("block_lists", (u) => typeof u === "string" && LIST_URI_RE.test(u), MAX_SOURCES);
  const deny = arr("deny_dids", isDid, MAX_DENY);
  if (!lists || !packs || !mutuals || !blocks || !deny) return null;
  if (lists.length + packs.length + mutuals.length > MAX_SOURCES) return null;
  let ownerDid = null;
  if (raw.owner_did !== void 0) {
    if (!isDid(raw.owner_did)) return null;
    ownerDid = raw.owner_did;
  }
  if (blocks.length > 0 && (ownerDid === null || !blocks.every((u) => LIST_URI_RE.exec(u)[1] === ownerDid))) return null;
  let maxAdd = MAX_ADD_DEFAULT;
  if (raw.max_add !== void 0) {
    if (!Number.isSafeInteger(raw.max_add) || raw.max_add < 0 || raw.max_add > MAX_ADD_CEILING) return null;
    maxAdd = raw.max_add;
  }
  const sources = [
    ...lists.map((uri) => ({ kind: "list", uri })),
    ...packs.map((uri) => ({ kind: "pack", uri })),
    ...mutuals.map((did) => ({ kind: "mutuals", did }))
  ];
  sources.sort((a, b) => (a.kind + (a.uri ?? a.did)).localeCompare(b.kind + (b.uri ?? b.did)));
  if (sources.length === 0 && blocks.length === 0 && deny.length === 0) return null;
  return { sources, block_lists: blocks, owner_did: ownerDid, deny_dids: deny, max_add: maxAdd };
}

// src/manifest.mjs
import { createHash } from "node:crypto";
var MAX_MANIFEST_BYTES = 32 * 1024;
var MAX_DATA_USES = 4;
var DATA_ID = /^[a-z0-9][a-z0-9-]{0,30}$/;
var MANIFEST_KEYS = /* @__PURE__ */ new Set(["platform", "title", "uses", "recipes", "store_version", "store_since", "store_change", "caps"]);
var USES = ["auth", "bsky.moots", "bsky.posts", "ai", "store", "interview"];
var RECIPE_KEYS = /* @__PURE__ */ new Set(["kind", "input", "template", "size", "max_tokens", "choices", "reference", "shared", "background"]);
var REFERENCES = ["avatar"];
var RECIPE_NAME = /^[a-z0-9_-]{1,32}$/;
var PARAM_NAME2 = /^[a-z0-9_]{1,32}$/;
var IMAGE_SIZES = ["1024x1024", "1536x1024", "1024x1536"];
var DEFAULT_SIZE = "1024x1024";
var DEFAULT_MAX_TOKENS = 600;
var INPUT_NEEDS = /* @__PURE__ */ new Map([
  ["moot", "bsky.moots"],
  ["player.posts", "bsky.posts"],
  ["none", null]
]);
var INPUT_SLOTS = /* @__PURE__ */ new Map([
  ["moot", ["moot.handle", "moot.display_name", "moot.motifs"]],
  ["player.posts", ["posts.themes"]],
  ["none", []]
]);
var CAP_LIMITS = /* @__PURE__ */ new Map([
  ["ai_usd_per_player_day", 5],
  ["ai_usd_per_app_month", 100]
]);
var isObject3 = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var isInt3 = (v) => typeof v === "number" && Number.isInteger(v);
var isNumber2 = (v) => typeof v === "number" && Number.isFinite(v);
var isText2 = (v, lo, hi) => typeof v === "string" && v.isWellFormed() && v.length >= lo && v.length <= hi;
var shown2 = (keys) => [...keys].map((k) => k.replace(/[^\x20-\x7e]/g, "?").slice(0, 40)).sort().join(", ").slice(0, 80);
function recipeProblems(name, r, uses, out) {
  if (!RECIPE_NAME.test(name)) return ["a recipe name isn't 1-32 of a-z, 0-9, _ and -"];
  if (!isObject3(r)) return [`recipe ${name} isn't an object`];
  const problems = [];
  const extra = Object.keys(r).filter((k) => !RECIPE_KEYS.has(k));
  if (extra.length) problems.push(`recipe ${name} has unknown keys: ${shown2(extra)}`);
  const kind = r.kind;
  const input = typeof r.input === "string" ? r.input : null;
  const has2 = (k) => Object.hasOwn(r, k);
  if (kind !== "image" && kind !== "text") problems.push(`recipe ${name}: kind must be image or text`);
  if (!INPUT_NEEDS.has(input)) {
    problems.push(`recipe ${name}: input must be moot, player.posts or none`);
  } else if (INPUT_NEEDS.get(input) && !uses.has(INPUT_NEEDS.get(input))) {
    problems.push(`recipe ${name}: input ${input} needs ${INPUT_NEEDS.get(input)} in uses`);
  }
  if (has2("size") && (kind !== "image" || !IMAGE_SIZES.includes(r.size))) {
    problems.push(`recipe ${name}: size is for images only, one of ${IMAGE_SIZES.join(", ")}`);
  }
  if (has2("max_tokens") && (kind !== "text" || !isInt3(r.max_tokens) || r.max_tokens < 1 || r.max_tokens > 1e3)) {
    problems.push(`recipe ${name}: max_tokens is for text only, 1-1000`);
  }
  const forMootImage = kind === "image" && input === "moot";
  if (has2("reference") && (!forMootImage || !REFERENCES.includes(r.reference))) {
    problems.push(`recipe ${name}: reference must be avatar, on an image recipe with input moot`);
  }
  if (has2("background") && (kind !== "image" || r.background !== "transparent")) {
    problems.push(`recipe ${name}: background must be transparent, on an image recipe`);
  }
  if (has2("shared")) {
    if (r.shared !== true || !forMootImage) problems.push(`recipe ${name}: shared must be true, on an image recipe with input moot`);
    if (has2("choices")) problems.push(`recipe ${name}: a shared recipe can't have choices`);
  }
  const params = /* @__PURE__ */ new Set();
  if (has2("choices")) {
    const ch = r.choices;
    if (!isObject3(ch) || Object.keys(ch).length > 4) {
      problems.push(`recipe ${name}: choices must be an object of at most 4 params`);
    } else {
      for (const [p, opts] of Object.entries(ch)) {
        if (!PARAM_NAME2.test(p)) {
          problems.push(`recipe ${name}: a choice name isn't 1-32 of a-z, 0-9 and _`);
        } else if (!Array.isArray(opts) || opts.length < 1 || opts.length > 20 || !opts.every((o) => isText2(o, 1, 80))) {
          problems.push(`recipe ${name}: choice ${p} must list 1-20 strings of 1-80 characters`);
        } else {
          params.add(p);
        }
      }
    }
  }
  if (!isText2(r.template, 1, 4e3)) {
    problems.push(`recipe ${name}: template must be a string of 1-4000 characters`);
  } else {
    const allowed = /* @__PURE__ */ new Set([...INPUT_SLOTS.get(input) ?? [], ...[...params].map((p) => `params.${p}`)]);
    const slots = [...r.template.matchAll(/\{\{(.*?)\}\}/gs)].map((m) => m[1]);
    const leftover = r.template.replace(/\{\{(.*?)\}\}/gs, "");
    if (slots.some((s) => !allowed.has(s)) || leftover.includes("{{") || leftover.includes("}}")) {
      problems.push(`recipe ${name}: template has a slot it may not use`);
    }
  }
  if (!problems.length) {
    const size = kind === "image" ? r.size ?? DEFAULT_SIZE : null;
    const maxTokens = kind === "text" ? r.max_tokens ?? DEFAULT_MAX_TOKENS : null;
    const done = { kind, input, template: r.template };
    if (size) done.size = size;
    if (maxTokens !== null) done.max_tokens = maxTokens;
    if (has2("choices")) {
      done.choices = Object.fromEntries(Object.entries(r.choices).map(([p, o]) => [p, [...o]]));
    }
    if (has2("reference")) done.reference = r.reference;
    if (has2("shared")) done.shared = true;
    if (has2("background")) done.background = r.background;
    const hashed = [r.template, kind, input, size, maxTokens];
    if (has2("reference")) hashed.push(r.reference);
    if (has2("background")) hashed.push(r.background);
    done.template_hash = createHash("sha256").update(JSON.stringify(hashed)).digest("hex").slice(0, 16);
    out.push([name, done]);
  }
  return problems;
}
function validateManifest(data, rawBytesLength) {
  const problems = [];
  if (!Number.isInteger(rawBytesLength) || rawBytesLength < 0 || rawBytesLength > MAX_MANIFEST_BYTES) problems.push("it is over 32 KB");
  if (!isObject3(data)) return { ok: false, problems: [...problems, "it isn't a JSON object"] };
  const extra = Object.keys(data).filter((k) => !MANIFEST_KEYS.has(k));
  if (extra.length) problems.push(`unknown keys: ${shown2(extra)}`);
  const has2 = (k) => Object.hasOwn(data, k);
  if (!isInt3(data.platform) || data.platform !== 1) problems.push("platform must be 1");
  if (!isText2(data.title, 1, 80)) problems.push("title must be a string of 1-80 characters");
  const rawUses = data.uses;
  let uses = /* @__PURE__ */ new Set();
  const isDataUse = (u) => u.startsWith("data.") && DATA_ID.test(u.slice(5));
  if (!Array.isArray(rawUses) || rawUses.length === 0 || !rawUses.every((u) => typeof u === "string" && (USES.includes(u) || isDataUse(u))) || new Set(rawUses).size !== rawUses.length) {
    problems.push(`uses must list some of ${USES.join(", ")}, or data.<source>, each once`);
  } else {
    uses = new Set(rawUses);
    if (rawUses.filter((u) => u.startsWith("data.")).length > MAX_DATA_USES) problems.push(`uses may name at most ${MAX_DATA_USES} data sources`);
    if (!uses.has("auth") && rawUses.some((u) => !u.startsWith("data."))) problems.push("uses must include auth to use the others");
  }
  if (uses.has("ai") && !has2("recipes")) problems.push("an app that uses ai needs recipes");
  const recipes = [];
  if (has2("recipes")) {
    if (!uses.has("ai")) {
      problems.push("recipes need ai in uses");
    } else if (!isObject3(data.recipes) || Object.keys(data.recipes).length < 1 || Object.keys(data.recipes).length > 16) {
      problems.push("recipes must be an object of 1-16 recipes");
    } else {
      for (const [name, r] of Object.entries(data.recipes)) problems.push(...recipeProblems(name, r, uses, recipes));
    }
  }
  if (uses.has("store")) {
    const v = data.store_version;
    const since = data.store_since;
    if (!isInt3(v) || v < 1 || v > 1e3) problems.push("store_version must be an integer 1-1000");
    else if (!isInt3(since) || since < 1 || since > v) problems.push("store_since must be an integer from 1 to store_version");
  } else {
    for (const k of ["store_version", "store_since", "store_change"]) {
      if (has2(k)) problems.push(`${k} needs store in uses`);
    }
  }
  if (has2("store_change") && data.store_change !== "migrate" && data.store_change !== "reset") {
    problems.push("store_change must be migrate or reset");
  }
  if (has2("caps")) {
    const caps = data.caps;
    if (!isObject3(caps) || Object.keys(caps).some((k) => !CAP_LIMITS.has(k))) {
      problems.push(`caps may hold only ${[...CAP_LIMITS.keys()].join(", ")}`);
    } else {
      for (const [k, v] of Object.entries(caps)) {
        if (!isNumber2(v) || v < 0 || v > CAP_LIMITS.get(k)) {
          problems.push(`caps.${k} must be a number from 0 to ${CAP_LIMITS.get(k)}`);
        }
      }
    }
  }
  if (problems.length) return { ok: false, problems };
  const manifest = {
    platform: 1,
    title: data.title,
    uses: [...data.uses]
  };
  if (has2("recipes")) manifest.recipes = Object.fromEntries(recipes);
  if (uses.has("store")) {
    manifest.store_version = data.store_version;
    manifest.store_since = data.store_since;
  }
  if (has2("store_change")) manifest.store_change = data.store_change;
  if (has2("caps")) manifest.caps = { ...data.caps };
  return { ok: true, manifest };
}

// src/config.mjs
var CEILINGS = Object.freeze({
  month_usd: 100,
  app_month_usd: 100,
  player_day_usd: 5,
  images_per_player_day: 100,
  texts_per_player_day: 200,
  // AI jobs one player may have running at once, the most any app's config can set (ai.mjs).
  ai_slots_per_player: 4,
  // AI jobs running at once across every player and app: each is a worker holding one of the Lambda's
  // reserved concurrent executions (apps.tf: 25), and page requests need the rest (test/load.test.mjs).
  ai_jobs_at_once: 16
});
var NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/;
var CACHE_SECONDS = 60;
var systemClock = { now: () => Math.floor(Date.now() / 1e3) };
var isObject4 = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
function deepFreeze2(v) {
  if (typeof v === "object" && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze2(x);
  }
  return v;
}
var caches = /* @__PURE__ */ new WeakMap();
async function cachedRead(client, key, clock, read) {
  let cache = caches.get(client);
  if (!cache) caches.set(client, cache = /* @__PURE__ */ new Map());
  const now = clock.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_SECONDS) return hit.value;
  let value;
  try {
    value = await read();
  } catch (err) {
    cache.delete(key);
    throw err;
  }
  if (value === null) cache.delete(key);
  else cache.set(key, { value: deepFreeze2(value), at: now });
  return value;
}
function checkConfig(c) {
  if (!isObject4(c) || typeof c.platform_enabled !== "boolean" || !isObject4(c.apps)) return null;
  const apps = {};
  for (const [name, a] of Object.entries(c.apps)) {
    if (!NAME_RE.test(name) || !isObject4(a) || typeof a.enabled !== "boolean") return null;
    if (!Array.isArray(a.allowlist_dids) || !a.allowlist_dids.every((d) => typeof d === "string")) return null;
    if (a.caps !== void 0 && (!isObject4(a.caps) || !Object.values(a.caps).every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0))) {
      return null;
    }
    const audience = a.audience === void 0 ? void 0 : parseAudience(a.audience);
    if (audience === null) return null;
    apps[name] = { enabled: a.enabled, allowlist_dids: [...a.allowlist_dids], caps: { ...a.caps ?? {} }, ...audience ? { audience } : {}, ...a.ai_slots !== void 0 ? { ai_slots: a.ai_slots } : {} };
  }
  let dataApps = [];
  let dataDeny = [];
  let dataRegistry = false;
  let dataAppsOk = true;
  const nameList = (d) => Array.isArray(d) && d.length <= MAX_DATA_APPS && d.every((n) => typeof n === "string" && NAME_RE.test(n)) && new Set(d).size === d.length;
  if (c.data_apps !== void 0) nameList(c.data_apps) ? dataApps = c.data_apps : dataAppsOk = false;
  if (c.data_deny !== void 0) nameList(c.data_deny) ? dataDeny = c.data_deny : dataAppsOk = false;
  if (c.data_registry !== void 0) typeof c.data_registry === "boolean" ? dataRegistry = c.data_registry : dataAppsOk = false;
  for (const k of Object.keys(c)) if (TYPO_KEY.test(k) && !DATA_KEYS.has(k)) dataAppsOk = false;
  return {
    platform_enabled: c.platform_enabled,
    apps,
    data_apps: Object.freeze(dataAppsOk ? [...dataApps] : []),
    data_deny: Object.freeze(dataAppsOk ? [...dataDeny] : []),
    data_registry: dataRegistry && dataAppsOk,
    data_apps_ok: dataAppsOk
  };
}
var MAX_DATA_APPS = 64;
var DATA_KEYS = /* @__PURE__ */ new Set(["data_apps", "data_registry", "data_deny"]);
var TYPO_KEY = /data|deny|registry/i;
function dataStatus(config, name) {
  if (config?.platform_enabled !== true) return "platform_disabled";
  const key = entryKey(config.apps ?? {}, name);
  if (key !== null && config.apps[key].enabled === false) return "app_disabled";
  if (config.data_apps_ok === false) return "data_config_bad";
  if (Array.isArray(config.data_deny) && config.data_deny.includes(name)) return "denied";
  if (Array.isArray(config.data_apps) && config.data_apps.includes(name)) return "ok";
  if (config.data_registry === true) return "registry";
  return "not_listed";
}
async function loadConfig(ssm, clock, param = process.env.CONFIG_PARAM) {
  return cachedRead(ssm, `config:${param}`, clock, async () => {
    if (!param) return null;
    try {
      return checkConfig(JSON.parse(await ssm.getParameter(param)));
    } catch {
      return null;
    }
  });
}
var DEFAULT_APP = "default";
var OWN_ENTRY_ONLY = /* @__PURE__ */ new Set(["interview"]);
function entryKey(apps, name) {
  if (Object.hasOwn(apps, name)) return name;
  return !OWN_ENTRY_ONLY.has(name) && Object.hasOwn(apps, DEFAULT_APP) ? DEFAULT_APP : null;
}
var isMissing = (err) => err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404;
async function loadManifest(s3, name, clock = systemClock, bucket = process.env.BUCKET) {
  if (typeof name !== "string" || !NAME_RE.test(name)) return null;
  return cachedRead(s3, `registry:${bucket}/${name}`, clock, async () => {
    if (!bucket) return null;
    let raw;
    try {
      raw = await s3.getObject(bucket, `registry/${name}.json`);
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
    if (!Buffer.isBuffer(raw) || raw.length > MAX_MANIFEST_BYTES) return null;
    try {
      const r = validateManifest(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)), raw.length);
      return r.ok ? r.manifest : null;
    } catch {
      return null;
    }
  });
}

// data/src/cachedb.mjs
var LOCK_SECONDS = 10;
var MEMBER_MARK_SECONDS = 60;
var rowPk = (source) => `data#${source}`;
var rowSk = (canonical) => `row#${canonical}`;
var lockPk = "data#lock";
var lockSk = (source, canonical) => `${source}#${canonical}`;
async function readRow(db, source, canonical) {
  return db.get(rowPk(source), rowSk(canonical));
}
function rowData(row) {
  if (!row || typeof row.data !== "string") return null;
  try {
    return JSON.parse(row.data);
  } catch {
    return null;
  }
}
function ageOf(row, now) {
  if (!row || !Number.isFinite(row.fetched_at)) return null;
  return Math.max(0, now - row.fetched_at);
}
async function markMember(db, clock, source, canonical, row) {
  const now = clock.now();
  const cur = row === void 0 ? await readRow(db, source, canonical) : row;
  if (!cur) return false;
  if (Number.isFinite(cur.member_at) && now - cur.member_at < MEMBER_MARK_SECONDS) return false;
  return db.addWithCaps([{ pk: rowPk(source), sk: rowSk(canonical), exists: true, set: { member_at: now } }]);
}

// data/src/limiter.mjs
var GLOBAL_PER_SECOND = 40;
var GLOBAL_BURST = 80;
var APP_PER_SECOND = 20;
var APP_BURST = 40;
var MAX_APP_BUCKETS = 256;
var OVERFLOW = "\0overflow";
function createLimiter({ nowMs = () => Date.now(), globalRate = GLOBAL_PER_SECOND, globalBurst = GLOBAL_BURST, appRate = APP_PER_SECOND, appBurst = APP_BURST } = {}) {
  const global = { tokens: globalBurst, at: nowMs() };
  const apps = /* @__PURE__ */ new Map();
  const refill = (b, rate, burst, now) => {
    const dt = Math.max(0, now - b.at);
    b.tokens = Math.min(burst, b.tokens + dt / 1e3 * rate);
    b.at = now;
  };
  return {
    take(app) {
      const now = nowMs();
      refill(global, globalRate, globalBurst, now);
      let key = String(app);
      if (!apps.has(key) && apps.size >= MAX_APP_BUCKETS) {
        for (const [k, b2] of apps) {
          refill(b2, appRate, appBurst, now);
          if (b2.tokens >= appBurst) apps.delete(k);
        }
        if (apps.size >= MAX_APP_BUCKETS) key = OVERFLOW;
      }
      let b = apps.get(key);
      if (!b) apps.set(key, b = { tokens: appBurst, at: now });
      refill(b, appRate, appBurst, now);
      if (global.tokens < 1 || b.tokens < 1) return false;
      global.tokens -= 1;
      b.tokens -= 1;
      return true;
    }
  };
}

// data/src/params.mjs
var BAD_PARAMS = "bad params";
var MAX_VALUE_BYTES = 32;
var SAFE_VALUE = /^[A-Za-z0-9_.-]+$/;
var NAME = /^[A-Za-z0-9_]{1,32}$/;
var MAX_PAIRS = 64;
var bad2 = () => ({ ok: false, error: BAD_PARAMS });
var listIds = /* @__PURE__ */ new WeakMap();
function idsOf(list) {
  let s = listIds.get(list);
  if (!s) {
    s = new Set((list.items ?? []).map((i) => i.id));
    listIds.set(list, s);
  }
  return s;
}
var patterns = /* @__PURE__ */ new WeakMap();
function patternOf(rule) {
  let re = patterns.get(rule);
  if (re === void 0) {
    try {
      re = new RegExp(rule.pattern);
    } catch {
      re = null;
    }
    patterns.set(rule, re);
  }
  return re;
}
function valueOk(rule, value, catalog) {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_VALUE_BYTES) return false;
  if (!SAFE_VALUE.test(value)) return false;
  if (value === "." || value === "..") return false;
  if (rule === null || typeof rule !== "object") return false;
  if (Array.isArray(rule.enum)) return rule.enum.includes(value);
  if (typeof rule.list === "string") {
    const list = catalog.lists.get(rule.list);
    return list !== void 0 && idsOf(list).has(value);
  }
  if (typeof rule.pattern === "string") {
    if (Number.isSafeInteger(rule.max_len) && value.length > rule.max_len) return false;
    const re = patternOf(rule);
    if (re === null) return false;
    const m = re.exec(value);
    return m !== null && m.index === 0 && m[0] === value;
  }
  return false;
}
function toPairs(raw) {
  if (raw === void 0 || raw === null) return [];
  if (typeof URLSearchParams !== "undefined" && raw instanceof URLSearchParams) return [...raw.entries()];
  if (Array.isArray(raw)) {
    const out = [];
    for (const p of raw) {
      if (!Array.isArray(p) || p.length !== 2) return null;
      out.push([p[0], p[1]]);
    }
    return out;
  }
  if (typeof raw === "object") {
    const out = [];
    for (const k of Object.keys(raw)) {
      const v = raw[k];
      if (Array.isArray(v)) return null;
      out.push([k, v]);
    }
    return out;
  }
  return null;
}
function canonicalParams(source, catalog, rawQuery) {
  const src = typeof source === "string" ? catalog.sources.get(source) : source;
  if (!src || typeof src !== "object") return bad2();
  const rules = src.params ?? {};
  const pairs = toPairs(rawQuery);
  if (pairs === null || pairs.length > MAX_PAIRS) return bad2();
  const given = /* @__PURE__ */ new Map();
  for (const [name, value] of pairs) {
    if (typeof name !== "string" || !NAME.test(name)) return bad2();
    if (!Object.hasOwn(rules, name)) return bad2();
    if (given.has(name)) return bad2();
    given.set(name, value);
  }
  const values = /* @__PURE__ */ new Map();
  for (const name of Object.keys(rules).sort()) {
    const rule = rules[name];
    let v;
    if (given.has(name)) v = given.get(name);
    else if (rule !== null && typeof rule === "object" && Object.hasOwn(rule, "default")) v = rule.default;
    else return bad2();
    if (!valueOk(rule, v, catalog)) return bad2();
    values.set(name, v);
  }
  const canonical = [...values].map(([k, v]) => `${k}=${v}`).join("&");
  return { ok: true, canonical, values };
}

// data/src/gate.mjs
var PREFIX = "/_platform/v1/data/";
var ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
var DEADLINE_MS = 4e3;
var POLL_MS = 250;
var MAX_CACHE_S = 300;
var STALE_CACHE_S = 15;
var LIST_CACHE_S = 300;
var SHORT_LOCK_S = 2;
var MEMBER_WINDOW_S = 3600;
var NEGATIVE_MS = 6e4;
var NEGATIVE_REGISTRY_MS = 15e3;
var MAX_MISSING = 512;
var LOOKUP_PER_SECOND = 5;
var LOOKUP_BURST = 20;
var RAW_QUERY_REFUSED = /[%+]|[^\x20-\x7e]/;
var RAW_QUERY_SHAPE = /^[^=&]+=[^&]+(&[^=&]+=[^&]+)*$/;
var sha256 = (s) => createHash2("sha256").update(s).digest();
var sameSecret = (given, secret) => typeof given === "string" && given !== "" && timingSafeEqual(sha256(given), sha256(secret));
var defaultSleep = (ms) => new Promise((res) => setTimeout(res, ms).unref?.());
var iso = (s) => new Date(s * 1e3).toISOString().replace(/\.\d{3}Z$/, "Z");
function createGate(deps) {
  const { catalog, db, ssm, s3, lambda, clock, env } = deps;
  const maxMissing = deps.maxMissing ?? MAX_MISSING;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const sleep = deps.sleep ?? defaultSleep;
  const limiter = deps.limiter ?? createLimiter({ nowMs });
  async function originSecret() {
    try {
      const v = await cachedRead(ssm, `secret:${env.ORIGIN_SECRET_PARAM}`, clock, async () => {
        const value = await ssm.getParameter(env.ORIGIN_SECRET_PARAM);
        if (typeof value !== "string" || value === "") throw new Error("empty origin secret");
        return value;
      });
      return typeof v === "string" && v !== "" ? v : null;
    } catch {
      return null;
    }
  }
  const gateLockSk = (source, canonical) => `gate#${source}#${canonical}`;
  const takeGateLock = (source, canonical) => db.put({ pk: lockPk, sk: gateLockSk(source, canonical), expires_at: clock.now() + LOCK_SECONDS }, { ifAbsent: true });
  const endGateLock = (source, canonical, landed) => db.put({ pk: lockPk, sk: gateLockSk(source, canonical), expires_at: clock.now() + (landed ? 0 : SHORT_LOCK_S), done: true }).catch(() => {
  });
  const pollers = /* @__PURE__ */ new Set();
  const lookup = { tokens: LOOKUP_BURST, at: nowMs() };
  const lookupToken = () => {
    const now = nowMs();
    lookup.tokens = Math.min(LOOKUP_BURST, lookup.tokens + Math.max(0, now - lookup.at) / 1e3 * LOOKUP_PER_SECOND);
    lookup.at = now;
    if (!(lookup.tokens >= 1)) return false;
    lookup.tokens -= 1;
    return true;
  };
  const lookupBusy = Object.assign(new Error("lookup budget"), { name: "LookupBusy" });
  const inflightReads = /* @__PURE__ */ new Map();
  const reader = (spend) => ({
    getObject(bucket, key) {
      const id = `${bucket}/${key}`;
      const pending = inflightReads.get(id);
      if (pending) return pending;
      if (spend && !lookupToken()) return Promise.reject(lookupBusy);
      const p = Promise.resolve().then(() => s3.getObject(bucket, key)).finally(() => inflightReads.delete(id));
      inflightReads.set(id, p);
      return p;
    }
  });
  const registry = reader(true);
  const registryFree = reader(false);
  const remember = (app, value) => {
    if (!missing.has(app) && missing.size >= maxMissing) {
      for (const [k, v] of missing) if (nowMs() >= v.until) missing.delete(k);
      if (missing.size >= maxMissing) missing.delete(missing.keys().next().value);
    }
    missing.set(app, value);
  };
  const missing = /* @__PURE__ */ new Map();
  async function readUsable(source, canonical) {
    const row = await readRow(db, source, canonical);
    const data = rowData(row);
    const age = ageOf(row, clock.now());
    if (data === null || typeof data !== "object" || Array.isArray(data) || age === null) return { row, usable: null };
    return { row, usable: { data, age, fetchedAt: row.fetched_at } };
  }
  async function invoke(source, canonical, member, wait, remainingMs, entry) {
    const payload = { data_fetch: { source: source.id, params: canonical, member, wait } };
    let p;
    try {
      p = Promise.resolve(lambda.invokeFetcher(payload, { wait }));
    } catch {
      entry.reason = "data_unavailable";
      entry.settled = true;
      return null;
    }
    const started = nowMs();
    const result = await Promise.race([
      p.then((r) => {
        entry.settled = true;
        return wait ? r : null;
      }, () => {
        entry.settled = true;
        entry.reason = "data_unavailable";
        return null;
      }),
      sleep(Math.max(0, remainingMs)).then(() => {
        entry.reason = "data_unavailable";
        return null;
      })
    ]);
    if (wait) entry.fetch_ms = Math.round(nowMs() - started);
    return result;
  }
  async function inFlight(source, canonical) {
    const gl = await db.get(lockPk, gateLockSk(source, canonical));
    if (gl && gl.done !== true) return true;
    const fl = await db.get(lockPk, lockSk(source, canonical));
    return fl !== null && clock.now() - (fl.expires_at - LOCK_SECONDS) <= DEADLINE_MS / 1e3;
  }
  async function pollForNewer(source, canonical, baseline, t0) {
    const key = `${source.id}\0${canonical}`;
    if (pollers.has(key)) return null;
    pollers.add(key);
    try {
      for (; ; ) {
        const flying = await inFlight(source.id, canonical);
        const { row, usable } = await readUsable(source.id, canonical);
        if (usable && usable.fetchedAt > baseline) return usable;
        if (row && Number.isFinite(row.next_try_at) && row.next_try_at > clock.now()) return null;
        if (!flying) return null;
        const left = DEADLINE_MS - (nowMs() - t0);
        if (left <= 0) return null;
        await sleep(Math.min(POLL_MS, left));
      }
    } finally {
      pollers.delete(key);
    }
  }
  function answer(source, usable, entry, fromRefresh) {
    const ttl = source.cache.ttl_s;
    const maxStale = source.cache.max_stale_s;
    const base = { source: source.id };
    const tail = { credit: source.licence.credit, ...source.licence.notice ? { notice: source.licence.notice } : {}, licence: { name: source.licence.name, url: source.licence.url } };
    if (usable === null) {
      entry.age_s = void 0;
      return json(200, { ...base, ok: false, stale: true, fetched_at: null, age_s: null, next_check_s: STALE_CACHE_S, ...tail, data: null }, `public, max-age=${STALE_CACHE_S}`);
    }
    const age = usable.age;
    entry.age_s = age;
    if (age > maxStale) {
      return json(200, { ...base, ok: false, stale: true, fetched_at: iso(usable.fetchedAt), age_s: age, next_check_s: STALE_CACHE_S, ...tail, data: null }, `public, max-age=${STALE_CACHE_S}`);
    }
    if (age <= ttl) {
      const next = Math.max(1, Math.min(MAX_CACHE_S, ttl - age));
      return json(200, { ...base, ok: true, stale: false, fetched_at: iso(usable.fetchedAt), age_s: age, next_check_s: next, ...tail, data: usable.data }, `public, max-age=${next}`);
    }
    return json(200, { ...base, ok: true, stale: true, fetched_at: iso(usable.fetchedAt), age_s: age, next_check_s: STALE_CACHE_S, ...tail, data: usable.data }, `public, max-age=${STALE_CACHE_S}`);
  }
  const json = (status, body, cacheControl) => ({ status, body, headers: { "cache-control": `${cacheControl}, stale-if-error=0`, "content-type": "application/json" } });
  const fail = (status, error, entry, reason, headers) => {
    if (reason) entry.reason = reason;
    return { status, body: { error }, headers: { "cache-control": "no-store", "content-type": "application/json", ...headers } };
  };
  async function run(req, entry, t0) {
    if (req.method !== "GET" && req.method !== "HEAD") return fail(405, "method", entry);
    const path = typeof req.path === "string" ? req.path : "";
    const id = path.startsWith(PREFIX) ? path.slice(PREFIX.length) : null;
    if (id === null || !ID_RE.test(id)) return fail(404, "unknown source", entry);
    const secret = await originSecret();
    if (secret === null) return fail(503, "platform unavailable", entry, "data_unavailable");
    if (!sameSecret(req.headers?.["x-origin-verify"], secret)) return fail(403, "forbidden", entry);
    const app = req.headers["x-akmon-app"];
    if (typeof app !== "string" || !NAME_RE.test(app)) return fail(403, "data not enabled", entry, "data_not_enabled");
    entry.app = app;
    if (!limiter.take(app)) return fail(429, "busy", entry, "data_limited", { "retry-after": "2" });
    const config = await loadConfig(ssm, clock, env.CONFIG_PARAM);
    if (!config) return fail(503, "platform unavailable", entry, "data_unavailable");
    const status = dataStatus(config, app);
    if (status === "platform_disabled") return fail(503, "closed", entry, "data_closed");
    if (status === "app_disabled") return fail(410, "closed", entry, "data_closed");
    if (status === "data_config_bad") return fail(503, "platform unavailable", entry, "data_unavailable");
    if (status === "denied") return fail(403, "data not enabled", entry, "data_denied");
    if (status === "not_listed") return fail(403, "data not enabled", entry, "data_not_enabled");
    const source = catalog.sources.get(id);
    const list = source ? void 0 : catalog.lists.get(id);
    if (!source && !list) return fail(404, "unknown source", entry);
    const gone = missing.get(app);
    if (gone && nowMs() < gone.until) return fail(403, "data not enabled", entry, "data_not_enabled");
    let manifest;
    try {
      manifest = await loadManifest(status === "ok" ? registryFree : registry, app, clock, env.BUCKET);
    } catch (err) {
      if (err === lookupBusy) return fail(429, "busy", entry, "data_limited", { "retry-after": "2" });
      if (err?.name !== "AccessDenied" && err?.$metadata?.httpStatusCode !== 403) return fail(503, "platform unavailable", entry, "data_unavailable");
      manifest = null;
    }
    if (manifest === null || manifest === void 0) {
      const logged = gone?.logged ?? -Infinity;
      const hold = status === "ok" ? NEGATIVE_MS : NEGATIVE_REGISTRY_MS;
      if (status === "ok" && nowMs() - logged >= NEGATIVE_MS) {
        log({ at: new Date(clock.now() * 1e3).toISOString(), app, call: "data registry", outcome: "failed", reason: "registry_missing" });
        remember(app, { until: nowMs() + hold, logged: nowMs() });
      } else {
        remember(app, { until: nowMs() + hold, logged });
      }
      return fail(403, "data not enabled", entry, "data_not_enabled");
    }
    missing.delete(app);
    const uses = Array.isArray(manifest?.uses) ? manifest.uses : [];
    const allowed = source ? uses.includes(`data.${id}`) : uses.some((u) => u.startsWith("data."));
    if (!allowed) return fail(403, "data not enabled", entry, "data_not_enabled");
    const member = uses.includes("auth");
    entry.via = status === "ok" ? "listed" : "registry";
    const rawBad = typeof req.rawQuery === "string" && (RAW_QUERY_REFUSED.test(req.rawQuery) || req.rawQuery !== "" && !RAW_QUERY_SHAPE.test(req.rawQuery));
    if (list) {
      if (rawBad || (req.queryPairs ?? Object.keys(req.query ?? {})).length > 0) return fail(400, "bad params", entry, "data_bad_params");
      entry.source = id;
      const items = (list.items ?? []).map((i) => ({ id: i.id, name: i.name, lat: Number.isFinite(i.lat) ? i.lat : null, lon: Number.isFinite(i.lon) ? i.lon : null }));
      return json(200, { list: id, title: list.title, items }, `public, max-age=${LIST_CACHE_S}`);
    }
    if (rawBad) return fail(400, "bad params", entry, "data_bad_params");
    const params = canonicalParams(source, catalog, req.queryPairs ?? req.query);
    if (!params.ok) return fail(400, "bad params", entry, "data_bad_params");
    const canonical = params.canonical;
    entry.source = id;
    try {
      const { row, usable } = await readUsable(id, canonical);
      const maxStale = source.cache.max_stale_s;
      const fresh = usable !== null && usable.age <= source.cache.ttl_s;
      const servable = usable !== null && usable.age <= maxStale;
      const fetchMember = member || Boolean(row) && Number.isFinite(row.member_at) && clock.now() - row.member_at <= MEMBER_WINDOW_S;
      if (member && row && usable) await markMember(db, clock, id, canonical, row).catch(() => {
      });
      if (fresh) return answer(source, usable, entry);
      const backoff = row && Number.isFinite(row.next_try_at) && row.next_try_at > clock.now();
      if (servable) {
        if (!backoff && await takeGateLock(id, canonical)) await invoke(source, canonical, fetchMember, false, DEADLINE_MS - (nowMs() - t0), entry);
        return answer(source, usable, entry);
      }
      if (backoff) {
        entry.reason = "data_unavailable";
        return answer(source, usable, entry);
      }
      const baseline = row && Number.isFinite(row.fetched_at) ? row.fetched_at : -1;
      let after = null;
      if (await takeGateLock(id, canonical)) {
        await invoke(source, canonical, fetchMember, true, DEADLINE_MS - (nowMs() - t0), entry);
        const again = await readUsable(id, canonical);
        if (again.usable && again.usable.fetchedAt > baseline) after = again.usable;
        if (entry.settled) await endGateLock(id, canonical, after !== null);
      } else {
        after = await pollForNewer(source, canonical, baseline, t0);
      }
      if (after && after.age <= maxStale) {
        if (member) await markMember(db, clock, id, canonical).catch(() => {
        });
        return answer(source, after, entry);
      }
      entry.reason ??= "data_unavailable";
      return answer(source, usable ?? after, entry);
    } catch {
      return fail(503, "platform unavailable", entry, "data_unavailable");
    }
  }
  return {
    // For tests: how many missing names the container remembers.
    stats: () => ({ missing: missing.size }),
    async handle(req) {
      const t0 = nowMs();
      const entry = {};
      let res;
      try {
        res = await run(req, entry, t0);
      } catch {
        res = fail(503, "platform unavailable", entry, "data_unavailable");
      }
      const out = respond(req.method === "HEAD" ? { ...res, body: "" } : res);
      log({
        at: new Date(clock.now() * 1e3).toISOString(),
        app: entry.app,
        call: entry.source ? `GET data/${entry.source}` : "GET data",
        status: out.status,
        ms: Math.round(nowMs() - t0),
        reason: entry.reason,
        source: entry.source,
        age_s: entry.age_s,
        fetch_ms: entry.fetch_ms,
        via: entry.via
      });
      return out;
    }
  };
}

// data/src/gate-handler.mjs
var systemClock2 = { now: () => Math.floor(Date.now() / 1e3) };
var INVOKE_TIMEOUT_MS = 4e3;
function fetcherInvoker({ client, functionName, timeoutMs = INVOKE_TIMEOUT_MS }) {
  return {
    async invokeFetcher(payload, { wait } = {}) {
      if (!functionName) throw new Error("no fetcher function");
      const cmd = new InvokeCommand({ FunctionName: functionName, InvocationType: wait ? "RequestResponse" : "Event", Payload: Buffer.from(JSON.stringify(payload)) });
      const r = await client.send(cmd, { abortSignal: AbortSignal.timeout(timeoutMs) });
      if (!wait || !r?.Payload) return void 0;
      try {
        return JSON.parse(Buffer.from(r.Payload).toString("utf8"));
      } catch {
        return void 0;
      }
    }
  };
}
function registryReader(client) {
  return {
    async getObject(bucket, key) {
      let r;
      try {
        r = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      } catch (err) {
        if (err?.name === "AccessDenied" || err?.$metadata?.httpStatusCode === 403) throw Object.assign(new Error("no such key"), { name: "NoSuchKey" });
        throw err;
      }
      return Buffer.from(await r.Body.transformToByteArray());
    }
  };
}
function awsDeps(env) {
  const ssmClient = new SSMClient({});
  const s3Client = new S3Client({});
  return {
    db: dynamoDb({ client: DynamoDBDocumentClient.from(new DynamoDBClient({})), table: env.TABLE, clock: systemClock2 }),
    ssm: {
      async getParameter(name) {
        const r = await ssmClient.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
        const value = r.Parameter?.Value;
        if (typeof value !== "string") throw new Error("parameter has no value");
        return value;
      }
    },
    // Reads the registry only.
    s3: registryReader(s3Client),
    lambda: fetcherInvoker({ client: new LambdaClient({}), functionName: env.FETCHER_FUNCTION }),
    clock: systemClock2,
    env
  };
}
function toGateRequest(event) {
  const req = fromUrlEvent(event);
  req.rawQuery = String(event.rawQueryString ?? "");
  req.queryPairs = [...new URLSearchParams(req.rawQuery)];
  return req;
}
function createGateHandler(makeGate) {
  let gate;
  return async function handler2(event) {
    if (!event?.requestContext?.http) return void 0;
    gate ??= makeGate();
    return toUrlResult(await gate.handle(toGateRequest(event)));
  };
}
var makeHandler = (catalog) => createGateHandler(() => createGate({ catalog, ...awsDeps(process.env) }));

// data/src/gate-main.mjs
var handler = makeHandler(catalog_data_default);
export {
  handler
};
