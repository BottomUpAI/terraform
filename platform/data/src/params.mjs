// Parameter rules for the live data service (plans/live-data.md, "Parameter
// rules"). The app supplies only VALUES; this file decides which values are
// acceptable and builds the upstream URL from the reviewed template. Nothing
// else in the service may put app-supplied text into a URL.
//
// Every accepted value is 1 to 32 characters of [A-Za-z0-9_.-], is never "."
// or "..", and matches its rule over the WHOLE value. So no "/", "\", "%", "?",
// "#", "@", ":", whitespace, control or non-ASCII character can ever reach a URL.
// Names are looked up with Object.hasOwn and Maps, never as keys of a plain
// object built from input, so "__proto__" is just an unknown name.

export const BAD_PARAMS = "bad params";
export const MAX_VALUE_BYTES = 32;
const SAFE_VALUE = /^[A-Za-z0-9_.-]+$/;
const NAME = /^[A-Za-z0-9_]{1,32}$/;
const MAX_PAIRS = 64; // far above any source's parameter count; bounds the work an attacker can ask for

const bad = () => ({ ok: false, error: BAD_PARAMS });

// A list's item ids as a Set, built once per list object.
const listIds = new WeakMap();
function idsOf(list) {
  let s = listIds.get(list);
  if (!s) {
    s = new Set((list.items ?? []).map((i) => i.id));
    listIds.set(list, s);
  }
  return s;
}

// Compiled patterns, once per rule object. A pattern that does not compile is a source bug: refuse the value.
const patterns = new WeakMap();
function patternOf(rule) {
  let re = patterns.get(rule);
  if (re === undefined) {
    try {
      re = new RegExp(rule.pattern);
    } catch {
      re = null;
    }
    patterns.set(rule, re);
  }
  return re;
}

/** Does `value` satisfy `rule`? Whole-value, case-sensitive. */
function valueOk(rule, value, catalog) {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_VALUE_BYTES) return false;
  if (!SAFE_VALUE.test(value)) return false;
  if (value === "." || value === "..") return false;
  if (rule === null || typeof rule !== "object") return false;
  if (Array.isArray(rule.enum)) return rule.enum.includes(value);
  if (typeof rule.list === "string") {
    const list = catalog.lists.get(rule.list);
    return list !== undefined && idsOf(list).has(value);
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

/** Turn a query (object, URLSearchParams or [[k,v]...]) into a list of pairs; null if it is none of those. */
function toPairs(raw) {
  if (raw === undefined || raw === null) return [];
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
      // An array value is a repeated name (`a[]=1`, `a=1&a=2` parsed by a framework): a duplicate.
      if (Array.isArray(v)) return null;
      out.push([k, v]);
    }
    return out;
  }
  return null;
}

/**
 * Split a canonical string ("a=b&c=d", "" for none) into pairs, no decoding. null when malformed.
 * The gate passes the pairs from the request; the fetcher gets the canonical string from the event.
 */
export function splitCanonical(str) {
  if (typeof str !== "string" || str.length > 1024) return null;
  if (str === "") return [];
  const out = [];
  for (const part of str.split("&")) {
    const i = part.indexOf("=");
    if (i < 0) return null;
    out.push([part.slice(0, i), part.slice(i + 1)]);
  }
  return out;
}

/**
 * Validate a request's parameters against a source. Returns
 * { ok: true, canonical, values: Map<name, value> } or { ok: false, error: "bad params" }.
 * `source` is a catalog source object (or its id). Defaults are applied before the canonical string is formed.
 */
export function canonicalParams(source, catalog, rawQuery) {
  const src = typeof source === "string" ? catalog.sources.get(source) : source;
  if (!src || typeof src !== "object") return bad();
  const rules = src.params ?? {};
  const pairs = toPairs(rawQuery);
  if (pairs === null || pairs.length > MAX_PAIRS) return bad();

  const given = new Map();
  for (const [name, value] of pairs) {
    if (typeof name !== "string" || !NAME.test(name)) return bad();
    if (!Object.hasOwn(rules, name)) return bad(); // unknown (also "__proto__", "constructor")
    if (given.has(name)) return bad(); // duplicate
    given.set(name, value);
  }

  const values = new Map();
  for (const name of Object.keys(rules).sort()) {
    const rule = rules[name];
    let v;
    if (given.has(name)) v = given.get(name);
    else if (rule !== null && typeof rule === "object" && Object.hasOwn(rule, "default")) v = rule.default;
    else return bad(); // required and absent
    if (!valueOk(rule, v, catalog)) return bad();
    values.set(name, v);
  }
  const canonical = [...values].map(([k, v]) => `${k}=${v}`).join("&");
  return { ok: true, canonical, values };
}

const pad = (n, w) => String(n).padStart(w, "0");
const ymd = (ms) => {
  const d = new Date(ms);
  return `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1, 2)}${pad(d.getUTCDate(), 2)}`;
};

/**
 * Platform-supplied macros for a moment (epoch seconds): a Map of name -> string.
 * today_utc = YYYYMMDD in UTC; today_utc_plusN / today_utc_minusN for N 1..30 (that date +/- N days).
 * Add a macro here only with a source that needs it.
 */
export function makeMacros(nowSec) {
  const ms = nowSec * 1000;
  const m = new Map([["today_utc", ymd(ms)]]);
  for (let n = 1; n <= 30; n++) {
    m.set(`today_utc_plus${n}`, ymd(ms + n * 86400000));
    m.set(`today_utc_minus${n}`, ymd(ms - n * 86400000));
  }
  return m;
}

const PLACEHOLDER = /\{([A-Za-z0-9_]+)\}/g;
const STRUCTURAL = /[/?#&=:@\\%;]/g;
const count = (s) => (s.match(STRUCTURAL) ?? []).length;

/**
 * The URL for one upstream part: the reviewed template with `{name}` replaced by a validated value (a Map from
 * canonicalParams) or a platform macro (a Map from makeMacros). Throws on an unknown name or an unsafe result;
 * the fetcher turns a throw into reason "internal" (a source bug), never into a fetch.
 */
export function buildUrl(part, values, macros) {
  const template = part?.url;
  if (typeof template !== "string" || !Array.isArray(part.hosts) || part.hosts.length === 0) throw new Error("bad part");
  const skeleton = template.replace(PLACEHOLDER, "");
  if (/[{}]/.test(skeleton)) throw new Error("bad template");
  const url = template.replace(PLACEHOLDER, (_, name) => {
    let v;
    if (values?.has(name)) v = values.get(name);
    else if (macros?.has(name)) v = macros.get(name);
    else throw new Error("unknown placeholder");
    if (typeof v !== "string" || !SAFE_VALUE.test(v) || v === "." || v === ".." || v.length > MAX_VALUE_BYTES) throw new Error("unsafe value");
    return v;
  });
  // Values add no structure: the URL has exactly the "/", "?", "&", "=", ":" ... the template has.
  if (count(url) !== count(skeleton)) throw new Error("unsafe url");
  const u = new URL(url); // throws when not a URL
  if (u.protocol !== "https:" || u.port !== "" || u.username !== "" || u.password !== "" || u.hash !== "") throw new Error("unsafe url");
  if (!part.hosts.includes(u.hostname)) throw new Error("unsafe url");
  if (u.pathname.split("/").some((seg) => seg === "." || seg === "..")) throw new Error("unsafe url");
  if (u.href !== url) throw new Error("unsafe url"); // the parser changed something: not what the file says
  return url;
}
