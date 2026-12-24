// Validators for the live-data catalog: one source file, one list file, and the whole set.
// Hand-written, no schema library (like src/manifest.mjs); source.schema.json is the same
// shape written down for readers and editors, this file is the authority.
//
// Why so strict: a source file is the only thing that tells the fetcher where to go. Every
// rule below closes one way a reviewed-looking file could send the fetcher somewhere else,
// exceed a limit, or breach a licence. Unknown keys are rejected at every level so a typo
// can't silently turn a rule off.
//
// Each function returns { ok, problems[], <value> }; problems are plain sentences.
// Nothing here reads the disk or the network.
import { compilePick } from "./pick.mjs";

export const SOURCE_ID = /^[a-z0-9][a-z0-9-]{0,30}$/;
export const LIST_ITEM_ID = /^[A-Za-z0-9_-]{1,16}$/;
export const PARAM_NAME = /^[a-z][a-z0-9_]{0,23}$/;
export const ENUM_VALUE = /^[A-Za-z0-9_.-]{1,32}$/;
// Platform-supplied values for URL templates (never from the app). today_utc is YYYYMMDD.
export const MACROS = Object.freeze(["today_utc"]);
export const TRANSFORMS = Object.freeze(["to_number", "scale", "round", "map", "first", "last", "find", "get", "null_if", "to_iso_time", "to_iso_time_utc"]);
export const PICK_TYPES = Object.freeze(["string", "number", "integer", "bool", "time"]);
export const MAX_BYTES_CEILING = 1048576;
export const TIMEOUT_CEILING_S = 3;
export const MIN_INTERVAL_FLOOR_S = 30;
export const MAX_VARIANTS_CEILING = 64;
export const LIST_LIMIT_CEILING = 100;

const SOURCE_KEYS = ["id", "summary", "method", "upstream", "pick", "params", "limits", "cache", "licence", "key", "client", "reviewed", "fixture"];
const PART_KEYS = ["hosts", "url", "accept", "pick", "optional"];
const LIMIT_KEYS = ["max_bytes", "timeout_s", "min_interval_s", "max_variants"];
const CACHE_KEYS = ["ttl_s", "max_stale_s", "on_error"];
const LICENCE_KEYS = ["name", "url", "credit", "notice", "rules", "redistribute"];
const CLIENT_KEYS = ["user_agent", "rate_note"];
const REVIEWED_KEYS = ["date", "by", "terms_read"];
const LIST_KEYS = ["id", "title", "items"];
const ITEM_KEYS = ["id", "name", "lat", "lon", "url_values"];

const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/;
const OUT_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const POISON = new Set(["__proto__", "constructor", "prototype"]);
const URL_CHARS = /^[A-Za-z0-9._~\-/?&=,:{}]+$/;
const USER_AGENT = /^[A-Za-z0-9._/-]{1,60}$/;
const FIXTURE_NAME = /^[a-z0-9][a-z0-9-]{0,30}\.upstream\.json$/;

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v) => typeof v === "number" && Number.isInteger(v);
const isNumber = (v) => typeof v === "number" && Number.isFinite(v);
const isText = (v, lo, hi) => typeof v === "string" && v.isWellFormed() && v.length >= lo && v.length <= hi && !/[\x00-\x1f\x7f]/.test(v);
const has = (o, k) => Object.hasOwn(o, k);
const isDate = (v) => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
};
const isHttps = (v) => typeof v === "string" && v.length <= 300 && /^https:\/\/[a-z0-9]/.test(v) && /^[\x21-\x7e]+$/.test(v);
// A dangerous value for a URL: nothing in an enum, default or list id may ever be one.
const isDots = (v) => v === "." || v === "..";

// Untrusted names, made safe to put in a sentence.
const shown = (keys) => [...keys].map((k) => String(k).replace(/[^\x20-\x7e]/g, "?").slice(0, 40)).sort().join(", ").slice(0, 100);

function unknownKeys(obj, allowed, where, problems) {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (extra.length) problems.push(`${where}: unknown keys: ${shown(extra)}`);
}

// ---------- the pick path grammar ----------
// A path is dot-separated pieces. A piece is a key of [A-Za-z0-9_@-]+ followed by any number
// of [n] / [-n] / [*]. The first piece may be only brackets (a document whose root is an
// array). Returns a list of segments or null.
export function parsePath(s) {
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
const stars = (segs) => segs.filter((s) => s.star).length;

// ---------- pick ----------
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
      if (!isInt(arg) || arg < 0 || arg > 6) problems.push(`${where}: round needs an integer 0-6 (decimal places)`);
    } else if (name === "map") {
      const ok =
        isObject(arg) &&
        Object.keys(arg).length >= 1 &&
        Object.keys(arg).length <= 16 &&
        Object.entries(arg).every(([k, v]) => isText(k, 1, 16) && (v === null || isText(v, 0, 32) || isNumber(v) || typeof v === "boolean"));
      if (!ok) problems.push(`${where}: map needs a table of 1-16 short keys to short values`);
    } else if (name === "find") {
      // find picks the array element whose path equals a value; the element stays an object,
      // so a following {get} descends into it (the engine's own shape, see pick.mjs).
      const p = isObject(arg) ? parsePath(arg.path) : null;
      const ok =
        isObject(arg) &&
        Object.keys(arg).every((k) => ["path", "equals"].includes(k)) &&
        has(arg, "path") && has(arg, "equals") &&
        p && stars(p) === 0 &&
        (isText(arg.equals, 1, 32) || isNumber(arg.equals) || typeof arg.equals === "boolean");
      if (!ok) problems.push(`${where}: find needs {path, equals}: a wildcard-free path and a short value`);
    } else if (name === "null_if") {
      if (!isNumber(arg)) problems.push(`${where}: null_if needs a number (the value that means no reading)`);
    } else if (name === "get") {
      const p = parsePath(arg);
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

// A top-level entry may also say "required": true (nothing else, and never inside a group or list).
function requiredProblem(node, where, problems) {
  if (has(node, "required") && node.required !== true) problems.push(`${where}: required is only ever true`);
}

function fieldProblems(f, where, problems, top = false, inList = false) {
  if (!isObject(f)) return problems.push(`${where}: a field is an object`);
  unknownKeys(f, top ? ["from", "type", "max_len", "transforms", "required"] : ["from", "type", "max_len", "transforms"], where, problems);
  if (top) requiredProblem(f, where, problems);
  const segs = parsePath(f.from);
  if (!segs) problems.push(`${where}: from is not a valid path`);
  else if (inList && stars(segs)) problems.push(`${where}: a single field can't use [*] inside a list`);
  else if (stars(segs) > 1) problems.push(`${where}: a field can use at most one [*]`); // outside a list one [*] gives an array to reduce with first/last
  if (!PICK_TYPES.includes(f.type)) problems.push(`${where}: type must be one of ${PICK_TYPES.join(", ")}`);
  if (f.type === "string") {
    if (!isInt(f.max_len) || f.max_len < 1 || f.max_len > 500) problems.push(`${where}: a string needs max_len 1-500`);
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

// Returns the list of top-level output names so the caller can check collisions.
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
      fieldProblems(node, w, problems, true); // a single value
      continue;
    }
    // With fields: a list when from ends in [*] (limit required), else a group (an object).
    unknownKeys(node, ["from", "fields", "limit", "required"], w, problems);
    requiredProblem(node, w, problems);
    // a group may leave out from (its fields are then relative to the document root)
    const segs = has(node, "from") || has(node, "limit") ? parsePath(node.from) : [];
    if (!segs) problems.push(`${w}: from is not a valid path`);
    else if (segs.length && segs[segs.length - 1].star) {
      if (stars(segs) !== 1) problems.push(`${w}: a list path has exactly one [*], at the end`);
      if (!isInt(node.limit) || node.limit < 1 || node.limit > LIST_LIMIT_CEILING) {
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

// ---------- params ----------
// The pattern subset: ^ atoms $ where an atom is a literal [A-Za-z0-9_-], \. , \d, \w, or a
// class [..] of those members and ranges, optionally followed by ?, *, +, {n} or {n,m}.
// No groups, alternation, dot-any, lookaround or negation, so every value it can match is
// made of [A-Za-z0-9_.-] and the backtracking is bounded (values are length-capped).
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
  unknownKeys(rule, [kind, "default", ...(kind === "pattern" ? ["max_len"] : [])], w, problems);
  let combos = 0;
  if (kind === "enum") {
    const e = rule.enum;
    if (!Array.isArray(e) || e.length < 1 || e.length > MAX_VARIANTS_CEILING) return problems.push(`${w}: enum must list 1-${MAX_VARIANTS_CEILING} values`), 0;
    if (!e.every((v) => typeof v === "string" && ENUM_VALUE.test(v) && !isDots(v))) problems.push(`${w}: enum values must match ${ENUM_VALUE} and not be . or ..`);
    if (new Set(e).size !== e.length) problems.push(`${w}: enum values must be distinct`);
    if (has(rule, "default") && !e.includes(rule.default)) problems.push(`${w}: default must be one of the enum values`);
    combos = e.length;
  } else if (kind === "list") {
    const l = typeof rule.list === "string" ? lists.get(rule.list) : undefined;
    if (!l) return problems.push(`${w}: list ${shown([rule.list])} does not exist`), 0;
    const ids = l.items.map((i) => i.id);
    if (has(rule, "default") && !ids.includes(rule.default)) problems.push(`${w}: default must be an id in the list`);
    combos = ids.length;
  } else {
    const bad = patternProblem(rule.pattern);
    if (bad) problems.push(`${w}: ${bad}`);
    if (!isInt(rule.max_len) || rule.max_len < 1 || rule.max_len > 32) problems.push(`${w}: a pattern needs max_len 1-32 (a parameter value is at most 32 characters)`);
    if (!bad && has(rule, "default")) {
      const d = rule.default;
      const fits = typeof d === "string" && isInt(rule.max_len) && d.length <= rule.max_len && new RegExp(rule.pattern).test(d) && !isDots(d);
      if (!fits) problems.push(`${w}: default must match the pattern within max_len`);
    }
    combos = Infinity;
  }
  return combos;
}

// ---------- the url template ----------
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
  // A literal dot segment would climb out of the path whatever the params are.
  if (url.split(/[?#]/)[0].split("/").some((s) => isDots(s))) problems.push(`${where}: url has a . or .. path segment`);
  return hostPart;
}

// ---------- one source ----------
// lists: Map or plain object of name -> already-validated list (only items[].id is read).
export function validateSource(json, { lists = new Map() } = {}) {
  const problems = [];
  const listMap = lists instanceof Map ? lists : new Map(Object.entries(lists));
  if (!isObject(json)) return { ok: false, problems: ["the source is not a JSON object"] };
  unknownKeys(json, SOURCE_KEYS, "source", problems);
  if (typeof json.id !== "string" || !SOURCE_ID.test(json.id)) problems.push("id must match ^[a-z0-9][a-z0-9-]{0,30}$");
  if (!isText(json.summary, 1, 120)) problems.push("summary must be a string of 1-120 characters");
  if (json.method !== "GET") problems.push("method must be GET");
  if (json.key !== null) problems.push("key must be null (a source that needs a key is not allowed yet)");

  // params first: the url check needs the names
  let combos = 1;
  const declared = new Set();
  if (!isObject(json.params) || Object.keys(json.params).length > 4) problems.push("params must be an object of at most 4 parameters");
  else {
    for (const [n, rule] of Object.entries(json.params)) {
      declared.add(n);
      combos *= paramProblems(n, rule, listMap, problems);
    }
  }

  // upstream parts
  const parts = [];
  const usedParams = new Set();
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
        else if (pick !== undefined && isObject(pick) && Object.values(pick).some((n) => isObject(n) && has(n, "required"))) problems.push(`${w}: an optional part cannot have a required output`);
      }
      if (!multi) {
        if (has(part, "pick") === has(json, "pick")) problems.push("give pick exactly once: at the top or in the part");
        else if (has(json, "pick")) pick = json.pick;
      } else if (!has(part, "pick")) problems.push(`${w}: a merged part needs its own pick`);
      if (pick !== undefined) {
        const before = problems.length;
        outNames.push(...pickProblems(pick, `${w}.pick`, problems));
        // The engine that will run the pick is the last word: whatever it refuses is a problem here, so
        // this file and the fetcher can never disagree about what a pick means.
        if (problems.length === before) {
          try {
            compilePick(pick);
          } catch (e) {
            problems.push(`${w}.pick: the pick engine refuses it (${shown([String(e?.message ?? "").slice(0, 80)])})`);
          }
        }
      }
      parts.push({ hosts: part.hosts, url: part.url, accept: part.accept, pick, ...(part.optional === true ? { optional: true } : {}) });
    });
    if (new Set(outNames).size !== outNames.length) problems.push("output keys collide across upstream parts");
  }
  for (const n of declared) if (!usedParams.has(n)) problems.push(`params.${n}: is not used in any url`);

  // limits
  const L = json.limits;
  if (!isObject(L)) problems.push("limits must be an object");
  else {
    unknownKeys(L, LIMIT_KEYS, "limits", problems);
    if (!isInt(L.max_bytes) || L.max_bytes < 1 || L.max_bytes > MAX_BYTES_CEILING) problems.push(`limits.max_bytes must be an integer 1-${MAX_BYTES_CEILING}`);
    if (!isNumber(L.timeout_s) || L.timeout_s <= 0 || L.timeout_s > TIMEOUT_CEILING_S) problems.push(`limits.timeout_s must be above 0 and at most ${TIMEOUT_CEILING_S}`);
    if (!isInt(L.min_interval_s) || L.min_interval_s < MIN_INTERVAL_FLOOR_S) problems.push(`limits.min_interval_s must be an integer of at least ${MIN_INTERVAL_FLOOR_S}`);
    if (!isInt(L.max_variants) || L.max_variants < 1 || L.max_variants > MAX_VARIANTS_CEILING) problems.push(`limits.max_variants must be an integer 1-${MAX_VARIANTS_CEILING}`);
    else if (Number.isFinite(combos) && L.max_variants < combos) {
      problems.push(`limits.max_variants (${L.max_variants}) is below the ${combos} combinations the params allow`);
    }
  }
  // cache
  const C = json.cache;
  if (!isObject(C)) problems.push("cache must be an object");
  else {
    unknownKeys(C, CACHE_KEYS, "cache", problems);
    if (!isInt(C.ttl_s) || C.ttl_s < 1 || C.ttl_s > 86400) problems.push("cache.ttl_s must be an integer 1-86400");
    else if (isObject(L) && isInt(L.min_interval_s) && C.ttl_s < L.min_interval_s) problems.push("cache.ttl_s must be at least limits.min_interval_s");
    if (!isInt(C.max_stale_s) || C.max_stale_s > 604800) problems.push("cache.max_stale_s must be an integer up to 604800");
    else if (isInt(C.ttl_s) && C.max_stale_s < C.ttl_s) problems.push("cache.max_stale_s must be at least cache.ttl_s");
    if (C.on_error !== "serve_stale") problems.push("cache.on_error must be serve_stale");
  }
  // licence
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
  // client
  const Cl = json.client;
  if (!isObject(Cl)) problems.push("client must be an object");
  else {
    unknownKeys(Cl, CLIENT_KEYS, "client", problems);
    if (typeof Cl.user_agent !== "string" || !USER_AGENT.test(Cl.user_agent)) problems.push("client.user_agent must be a short name like akmon-platform/1");
    if (!isText(Cl.rate_note, 1, 200)) problems.push("client.rate_note must be a string of 1-200 characters");
  }
  // reviewed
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
    fixture: json.fixture,
  };
  return { ok: true, problems, source };
}

// ---------- one list ----------
export function validateList(json) {
  const problems = [];
  if (!isObject(json)) return { ok: false, problems: ["the list is not a JSON object"] };
  unknownKeys(json, LIST_KEYS, "list", problems);
  if (typeof json.id !== "string" || !SOURCE_ID.test(json.id)) problems.push("id must match ^[a-z0-9][a-z0-9-]{0,30}$");
  if (!isText(json.title, 1, 80)) problems.push("title must be a string of 1-80 characters");
  if (!Array.isArray(json.items) || json.items.length < 1 || json.items.length > MAX_VARIANTS_CEILING) {
    problems.push(`items must be a list of 1-${MAX_VARIANTS_CEILING} entries`);
  } else {
    const seen = new Set();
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

// ---------- the whole catalog ----------
// sources / lists: objects keyed by file stem (sources/<key>.json, lists/<key>.json).
// fixtures: optional list of the file names present in fixtures/; omit to skip that check
// (the bundler has no use for it, CI and the tests pass it).
// Problems are prefixed with the file they come from.
export function validateCatalog({ sources = {}, lists = {}, fixtures } = {}) {
  const problems = [];
  const good = new Map();
  for (const key of Object.keys(lists).sort()) {
    const where = `lists/${key}.json`;
    const r = validateList(lists[key]);
    if (!r.ok) problems.push(...r.problems.map((p) => `${where}: ${p}`));
    else if (r.list.id !== key) problems.push(`${where}: id must equal the file name (${key})`);
    else good.set(key, r.list);
  }
  const used = new Set();
  const ids = new Set();
  const norm = new Map();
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
    if (fixtures !== undefined && !new Set(fixtures).has(r.source.fixture)) problems.push(`${where}: fixture file fixtures/${r.source.fixture} is missing`);
  }
  for (const name of good.keys()) {
    if (ids.has(name) || has(sources, name)) problems.push(`lists/${name}.json: a list name must not equal a source id`);
    if (!used.has(name) && norm.size === Object.keys(sources).length) problems.push(`lists/${name}.json: no source uses this list`);
  }
  return { ok: problems.length === 0, problems, sources: norm, lists: good };
}
