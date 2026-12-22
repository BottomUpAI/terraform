import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);

// src/handler.mjs
import { randomBytes } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DeleteObjectCommand, GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

// src/app.mjs
import { createHash as createHash2, timingSafeEqual } from "node:crypto";
import { performance } from "node:perf_hooks";

// src/manifest.mjs
import { createHash } from "node:crypto";
var MAX_MANIFEST_BYTES = 32 * 1024;
var MANIFEST_KEYS = /* @__PURE__ */ new Set(["platform", "title", "uses", "recipes", "store_version", "store_since", "store_change", "caps"]);
var USES = ["auth", "bsky.moots", "bsky.posts", "ai", "store"];
var RECIPE_KEYS = /* @__PURE__ */ new Set(["kind", "input", "template", "size", "max_tokens", "choices"]);
var RECIPE_NAME = /^[a-z0-9_-]{1,32}$/;
var PARAM_NAME = /^[a-z0-9_]{1,32}$/;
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
  ["ai_usd_per_app_month", 20]
]);
var isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var isInt = (v) => typeof v === "number" && Number.isInteger(v);
var isNumber = (v) => typeof v === "number" && Number.isFinite(v);
var isText = (v, lo, hi) => typeof v === "string" && v.isWellFormed() && v.length >= lo && v.length <= hi;
var shown = (keys) => [...keys].map((k) => k.replace(/[^\x20-\x7e]/g, "?").slice(0, 40)).sort().join(", ").slice(0, 80);
function recipeProblems(name, r, uses2, out) {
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
  } else if (INPUT_NEEDS.get(input) && !uses2.has(INPUT_NEEDS.get(input))) {
    problems.push(`recipe ${name}: input ${input} needs ${INPUT_NEEDS.get(input)} in uses`);
  }
  if (has("size") && (kind !== "image" || !IMAGE_SIZES.includes(r.size))) {
    problems.push(`recipe ${name}: size is for images only, one of ${IMAGE_SIZES.join(", ")}`);
  }
  if (has("max_tokens") && (kind !== "text" || !isInt(r.max_tokens) || r.max_tokens < 1 || r.max_tokens > 1e3)) {
    problems.push(`recipe ${name}: max_tokens is for text only, 1-1000`);
  }
  const params = /* @__PURE__ */ new Set();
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
  if (!isText(r.template, 1, 4e3)) {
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
    if (has("choices")) {
      done.choices = Object.fromEntries(Object.entries(r.choices).map(([p, o]) => [p, [...o]]));
    }
    done.template_hash = createHash("sha256").update(JSON.stringify([r.template, kind, input, size, maxTokens])).digest("hex").slice(0, 16);
    out.push([name, done]);
  }
  return problems;
}
function validateManifest(data, rawBytesLength) {
  const problems = [];
  if (!Number.isInteger(rawBytesLength) || rawBytesLength < 0 || rawBytesLength > MAX_MANIFEST_BYTES) problems.push("it is over 32 KB");
  if (!isObject(data)) return { ok: false, problems: [...problems, "it isn't a JSON object"] };
  const extra = Object.keys(data).filter((k) => !MANIFEST_KEYS.has(k));
  if (extra.length) problems.push(`unknown keys: ${shown(extra)}`);
  const has = (k) => Object.hasOwn(data, k);
  if (!isInt(data.platform) || data.platform !== 1) problems.push("platform must be 1");
  if (!isText(data.title, 1, 80)) problems.push("title must be a string of 1-80 characters");
  const rawUses = data.uses;
  let uses2 = /* @__PURE__ */ new Set();
  if (!Array.isArray(rawUses) || rawUses.length === 0 || !rawUses.every((u) => typeof u === "string" && USES.includes(u)) || new Set(rawUses).size !== rawUses.length) {
    problems.push(`uses must list some of ${USES.join(", ")}, each once`);
  } else {
    uses2 = new Set(rawUses);
    if (!uses2.has("auth")) problems.push("uses must include auth to use the others");
  }
  if (uses2.has("ai") && !has("recipes")) problems.push("an app that uses ai needs recipes");
  const recipes = [];
  if (has("recipes")) {
    if (!uses2.has("ai")) {
      problems.push("recipes need ai in uses");
    } else if (!isObject(data.recipes) || Object.keys(data.recipes).length < 1 || Object.keys(data.recipes).length > 16) {
      problems.push("recipes must be an object of 1-16 recipes");
    } else {
      for (const [name, r] of Object.entries(data.recipes)) problems.push(...recipeProblems(name, r, uses2, recipes));
    }
  }
  if (uses2.has("store")) {
    const v = data.store_version;
    const since = data.store_since;
    if (!isInt(v) || v < 1 || v > 1e3) problems.push("store_version must be an integer 1-1000");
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
    uses: [...data.uses]
  };
  if (has("recipes")) manifest.recipes = Object.fromEntries(recipes);
  if (uses2.has("store")) {
    manifest.store_version = data.store_version;
    manifest.store_since = data.store_since;
  }
  if (has("store_change")) manifest.store_change = data.store_change;
  if (has("caps")) manifest.caps = { ...data.caps };
  return { ok: true, manifest };
}

// src/config.mjs
var CEILINGS = Object.freeze({ month_usd: 50, app_month_usd: 20, player_day_usd: 5, images_per_player_day: 20, texts_per_player_day: 40 });
var NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/;
var CACHE_SECONDS = 60;
var systemClock = { now: () => Math.floor(Date.now() / 1e3) };
var isObject2 = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
function deepFreeze(v) {
  if (typeof v === "object" && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}
var caches = /* @__PURE__ */ new WeakMap();
async function cached(client, key, clock, read) {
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
  else cache.set(key, { value: deepFreeze(value), at: now });
  return value;
}
function checkConfig(c) {
  if (!isObject2(c) || typeof c.platform_enabled !== "boolean" || !isObject2(c.apps)) return null;
  const apps = {};
  for (const [name, a] of Object.entries(c.apps)) {
    if (!NAME_RE.test(name) || !isObject2(a) || typeof a.enabled !== "boolean") return null;
    if (!Array.isArray(a.allowlist_dids) || !a.allowlist_dids.every((d) => typeof d === "string")) return null;
    if (a.caps !== void 0 && (!isObject2(a.caps) || !Object.values(a.caps).every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0))) {
      return null;
    }
    apps[name] = { enabled: a.enabled, allowlist_dids: [...a.allowlist_dids], caps: { ...a.caps ?? {} } };
  }
  return { platform_enabled: c.platform_enabled, apps };
}
async function loadConfig(ssm, clock, param = process.env.CONFIG_PARAM) {
  return cached(ssm, `config:${param}`, clock, async () => {
    if (!param) return null;
    try {
      return checkConfig(JSON.parse(await ssm.getParameter(param)));
    } catch {
      return null;
    }
  });
}
var capOf = (caps, key, ceiling) => {
  const v = caps?.[key];
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(v, ceiling) : 0;
};
function appSettings(config, name) {
  const a = Object.hasOwn(config.apps, name) ? config.apps[name] : null;
  return {
    enabled: a ? a.enabled === true : true,
    allowlist: new Set(a?.allowlist_dids ?? []),
    caps: {
      app_month_usd: capOf(a?.caps, "ai_usd_per_app_month", CEILINGS.app_month_usd),
      player_day_usd: capOf(a?.caps, "ai_usd_per_player_day", CEILINGS.player_day_usd)
    }
  };
}
var isMissing = (err) => err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404;
async function loadManifest(s3, name, clock = systemClock, bucket = process.env.BUCKET) {
  if (typeof name !== "string" || !NAME_RE.test(name)) return null;
  return cached(s3, `registry:${bucket}/${name}`, clock, async () => {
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
var failure = (status, error) => respond({ status, body: { error } });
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

// src/bsky.mjs
var APPVIEW = "https://public.api.bsky.app/xrpc/";
var APPVIEW_CALLS = /* @__PURE__ */ new Set([
  "app.bsky.graph.getFollows",
  "app.bsky.graph.getFollowers",
  "app.bsky.actor.getProfiles",
  "app.bsky.feed.getAuthorFeed"
]);
var MOOTS_SK = "bsky#moots";
var POSTS_SK = "bsky#posts";
var MAX_MOOTS = 50;
var MAX_POSTS = 50;
var CACHE_SECONDS2 = 24 * 3600;
var PAGE = 100;
var POST_PAGES = 3;
var APPVIEW_TIMEOUT_MS = 5e3;
var MAX_ANSWER_BYTES = 4 * 1024 * 1024;
function publicAppView({ fetch = globalThis.fetch, base = APPVIEW, timeoutMs = APPVIEW_TIMEOUT_MS } = {}) {
  return {
    async get(nsid, params = {}) {
      if (!APPVIEW_CALLS.has(nsid)) throw new Error("not an allowed AppView call");
      const url = new URL(nsid, base);
      for (const [k, v] of Object.entries(params)) {
        if (v === void 0 || v === null) continue;
        for (const one of Array.isArray(v) ? v : [v]) url.searchParams.append(k, String(one));
      }
      const res = await fetch(url, { method: "GET", headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`AppView answered ${res.status}`);
      const text2 = await res.text();
      if (text2.length > MAX_ANSWER_BYTES) throw new Error("AppView answer too large");
      return JSON.parse(text2);
    }
  };
}
var text = (v, max) => typeof v === "string" ? v.trim().slice(0, max) : "";
function parseLimit(query, max) {
  const raw = query?.limit;
  if (raw === void 0) return max;
  if (typeof raw !== "string" || !/^\d{1,6}$/.test(raw)) return null;
  return Math.min(max, Math.max(1, Number(raw)));
}
var uses = (req, what) => Array.isArray(req.manifest?.uses) && req.manifest.uses.includes(what);
async function fetchOwnPosts(bsky, did) {
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  let cursor;
  for (let i = 0; i < POST_PAGES && out.length < MAX_POSTS; i++) {
    const r = await bsky.get("app.bsky.feed.getAuthorFeed", { actor: did, limit: PAGE, filter: "posts_no_replies", ...cursor ? { cursor } : {} });
    const feed = Array.isArray(r?.feed) ? r.feed : [];
    for (const item of feed) {
      const post = item?.post;
      const record = post?.record;
      if (item.reason && item.reason.$type !== "app.bsky.feed.defs#reasonPin") continue;
      if (post?.author?.did !== did || record?.$type !== "app.bsky.feed.post" || record.reply) continue;
      if (typeof post.uri !== "string" || seen.has(post.uri)) continue;
      seen.add(post.uri);
      const t = text(record.text, 3e3);
      if (t === "") continue;
      out.push({ text: t });
      if (out.length >= MAX_POSTS) break;
    }
    cursor = typeof r?.cursor === "string" && r.cursor !== "" ? r.cursor : void 0;
    if (!cursor || feed.length === 0) break;
  }
  return out;
}
async function getMoots(req, deps) {
  if (!uses(req, "bsky.moots")) return failure(403, "forbidden");
  const limit = parseLimit(req.query, MAX_MOOTS);
  if (limit === null) return failure(400, "bad limit");
  const item = await deps.db.get(req.player.pk, MOOTS_SK);
  if (!Array.isArray(item?.moots)) return { status: 401, body: { relogin: true } };
  return { status: 200, body: item.moots.slice(0, limit).map(({ ref, handle, display_name }) => ({ ref, handle, display_name })) };
}
async function getPosts(req, deps) {
  if (!uses(req, "bsky.posts")) return failure(403, "forbidden");
  const limit = parseLimit(req.query, MAX_POSTS);
  if (limit === null) return failure(400, "bad limit");
  const { db, bsky, clock } = deps;
  let posts = (await db.get(req.player.pk, POSTS_SK))?.posts;
  if (!Array.isArray(posts)) {
    if (!bsky) return failure(503, "platform unavailable");
    try {
      posts = await fetchOwnPosts(bsky, req.player.did);
    } catch {
      return failure(502, "bluesky unavailable");
    }
    await db.put({ pk: req.player.pk, sk: POSTS_SK, posts, expires_at: clock.now() + CACHE_SECONDS2 });
  }
  return { status: 200, body: posts.slice(0, limit).map(({ text: t }) => ({ text: t })) };
}
function registerBsky(platform) {
  platform.route("GET", "/_platform/v1/bsky/moots", getMoots, { auth: true });
  platform.route("GET", "/_platform/v1/bsky/posts", getPosts, { auth: true });
}

// src/log.mjs
var FIELDS = ["at", "app", "did", "call", "status", "ms", "cost_usd", "outcome"];
function log(fields) {
  const out = {};
  for (const k of FIELDS) {
    if (fields && Object.hasOwn(fields, k) && fields[k] !== void 0) out[k] = fields[k];
  }
  console.log(JSON.stringify(out));
}

// src/ratelimit.mjs
import { createHmac } from "node:crypto";
var PLAYER_PER_MINUTE = 120;
var LOGIN_IP_PER_MINUTE = 10;
function rateKey(kind, value, secret) {
  return `rate#${kind}#${createHmac("sha256", secret).update(`${kind}\0${value}`).digest("hex")}`;
}
async function allow(db, clock, pk, limit) {
  const minute = Math.floor(clock.now() / 60);
  return db.addWithCaps([{ pk, sk: `minute#${minute}`, add: { n: 1 }, caps: { n: limit }, set: { expires_at: (minute + 2) * 60 } }]);
}

// src/app.mjs
var SESSION_COOKIE = "__Host-akmon_session";
var LOGIN_PATH = "/_platform/v1/auth/login";
var SECRET_CACHE_SECONDS = 60;
var SAFE_METHODS = /* @__PURE__ */ new Set(["GET", "HEAD"]);
var sha256 = (s) => createHash2("sha256").update(s).digest();
var playerPk = (app, did) => `app#${app}/player#${did}`;
var sessionPk = (cookie) => `session#${sha256(cookie).toString("hex")}`;
function sameSecret(given, secret) {
  if (typeof given !== "string" || given === "") return false;
  return timingSafeEqual(sha256(given), sha256(secret));
}
var segments = (path) => path.split("/").slice(1);
function matchPattern(parts, path) {
  const got = segments(path);
  if (got.length !== parts.length) return null;
  const params = /* @__PURE__ */ Object.create(null);
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].startsWith(":")) {
      if (got[i] === "") return null;
      try {
        params[parts[i].slice(1)] = decodeURIComponent(got[i]);
      } catch {
        return null;
      }
    } else if (parts[i] !== got[i]) {
      return null;
    }
  }
  return params;
}
function createPlatform(deps) {
  const { db, s3, ssm, clock, env } = deps;
  const routes = [];
  const workers = /* @__PURE__ */ new Map();
  let secretCache = null;
  async function originSecret() {
    const now = clock.now();
    if (secretCache && now - secretCache.at < SECRET_CACHE_SECONDS) return secretCache.value;
    try {
      const value = await ssm.getParameter(env.ORIGIN_SECRET_PARAM);
      if (typeof value !== "string" || value === "") throw new Error("empty origin secret");
      secretCache = { value, at: now };
      return value;
    } catch {
      secretCache = null;
      return null;
    }
  }
  function findRoute(method, path) {
    let pathKnown = false;
    for (const r of routes) {
      const params = matchPattern(r.parts, path);
      if (!params) continue;
      if (r.method === method) return { route: r, params };
      pathKnown = true;
    }
    return pathKnown ? { wrongMethod: true } : null;
  }
  async function session(req, app) {
    const cookie = req.cookies?.[SESSION_COOKIE];
    if (typeof cookie !== "string" || cookie === "" || cookie.length > 512) return null;
    const s = await db.get(sessionPk(cookie), "session");
    if (!s || s.app !== app || typeof s.did !== "string" || s.did === "") return null;
    if (typeof s.expires_at !== "number" || s.expires_at <= clock.now()) return null;
    return { did: s.did, pk: playerPk(app, s.did), handle: s.handle };
  }
  async function run(req, entry) {
    const secret = await originSecret();
    if (secret === null) return failure(503, "platform unavailable");
    if (!sameSecret(req.headers?.["x-origin-verify"], secret)) return failure(403, "forbidden");
    const config = await loadConfig(ssm, clock, env.CONFIG_PARAM);
    if (!config) return failure(503, "platform unavailable");
    if (!config.platform_enabled) return failure(503, "closed");
    const app = req.headers["x-akmon-app"];
    if (typeof app !== "string" || !NAME_RE.test(app)) return failure(404, "not found");
    let manifest;
    try {
      manifest = await loadManifest(s3, app, clock, env.BUCKET);
    } catch {
      return failure(503, "platform unavailable");
    }
    if (!manifest) return failure(404, "not found");
    entry.app = app;
    const settings = appSettings(config, app);
    if (!settings.enabled) return failure(410, "closed");
    const found = findRoute(req.method, req.path);
    const route = found?.route;
    if (!SAFE_METHODS.has(req.method) || route?.mutating) {
      if (!env.DOMAIN) return failure(503, "platform unavailable");
      if (req.headers.origin !== `https://${app}.${env.DOMAIN}` || req.headers["x-platform"] !== "1") {
        return failure(403, "forbidden");
      }
    }
    let player = null;
    try {
      if (route?.auth) {
        player = await session(req, app);
        if (!player) return failure(401, "not signed in");
        entry.did = player.did;
        if (!await allow(db, clock, rateKey("player", player.pk, secret), PLAYER_PER_MINUTE)) {
          return failure(429, "too many requests");
        }
      }
      if (req.method === "GET" && req.path === LOGIN_PATH) {
        if (!req.ip) return failure(503, "platform unavailable");
        if (!await allow(db, clock, rateKey("ip", req.ip, secret), LOGIN_IP_PER_MINUTE)) {
          return failure(429, "too many requests");
        }
      }
    } catch {
      return failure(503, "platform unavailable");
    }
    if (!found) return failure(404, "not found");
    if (found.wrongMethod) return failure(405, "method not allowed");
    entry.call = `${route.method} ${route.pattern}`;
    let out;
    try {
      out = await route.fn({ ...req, app, manifest, settings, config, player, params: found.params }, deps);
    } catch {
      entry.outcome = "error";
      return failure(500, "internal error");
    }
    if (!Number.isInteger(out?.status) || out.status < 200 || out.status > 599) {
      entry.outcome = "error";
      return failure(500, "internal error");
    }
    return respond(out);
  }
  const platform = {
    route(method, pattern, fn, { auth = false, mutating = false } = {}) {
      const m = String(method).toUpperCase();
      if (typeof pattern !== "string" || !pattern.startsWith("/_platform/")) throw new Error(`route ${pattern}: must start with /_platform/`);
      if (typeof fn !== "function") throw new Error(`route ${m} ${pattern}: needs a function`);
      if (routes.some((r) => r.method === m && r.pattern === pattern)) throw new Error(`route ${m} ${pattern}: already registered`);
      routes.push({ method: m, pattern, parts: segments(pattern), fn, auth: auth === true, mutating: mutating === true || !SAFE_METHODS.has(m) });
    },
    worker(name, fn) {
      if (workers.has(name)) throw new Error(`worker ${name}: already registered`);
      workers.set(name, fn);
    },
    async handle(req) {
      const started = performance.now();
      const entry = {};
      let res;
      try {
        res = await run(req, entry);
      } catch {
        res = failure(500, "internal error");
      }
      log({
        at: new Date(clock.now() * 1e3).toISOString(),
        app: entry.app,
        did: entry.did,
        call: entry.call,
        status: res.status,
        ms: Math.round(performance.now() - started),
        outcome: entry.outcome
      });
      return res;
    },
    // Events the platform sends itself (AI jobs, Task 9). An unknown worker is logged and dropped;
    // a failed one is logged and not retried.
    async work(event) {
      const fn = workers.get(event?.worker);
      if (!fn) return log({ at: new Date(clock.now() * 1e3).toISOString(), outcome: "unknown worker" });
      try {
        await fn(event, deps);
      } catch {
        log({ at: new Date(clock.now() * 1e3).toISOString(), call: `worker ${event.worker}`, outcome: "error" });
      }
    }
  };
  registerBsky(platform);
  return platform;
}

// src/db.mjs
import {
  BatchWriteCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand
} from "@aws-sdk/lib-dynamodb";
var isLive = (item, now) => item.expires_at === void 0 || item.expires_at > now;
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
    if (Object.keys(add).length === 0) throw new TypeError("addWithCaps: each op needs an add");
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
  }
}
function dynamoDb({ client, table, clock }) {
  const now = () => clock.now();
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
  async function deletePartition(pk) {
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
      const keys = (r.Items ?? []).map(({ pk: p, sk }) => ({ pk: p, sk }));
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
      const conds = [];
      let n = 0;
      for (const [f, v] of Object.entries(op.add)) {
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
      const update = { TableName: table, Key: { pk: op.pk, sk: op.sk }, ExpressionAttributeNames: names, ExpressionAttributeValues: values };
      update.UpdateExpression = `ADD ${adds.join(", ")}` + (sets.length ? ` SET ${sets.join(", ")}` : "");
      if (conds.length) update.ConditionExpression = conds.join(" AND ");
      items.push({ Update: update });
    }
    try {
      await client.send(new TransactWriteCommand({ TransactItems: items }));
      return true;
    } catch (e) {
      if (e?.name === "TransactionCanceledException") {
        const codes = (e.CancellationReasons ?? []).map((r) => r.Code).filter((c) => c && c !== "None");
        if (codes.length > 0 && codes.every((c) => c === "ConditionalCheckFailed")) return false;
      }
      throw e;
    }
  }
  return { get, put, query, delete: del, deletePartition, addWithCaps };
}

// src/handler.mjs
var systemClock2 = { now: () => Math.floor(Date.now() / 1e3) };
function awsDeps(env) {
  const ssmClient = new SSMClient({});
  const s3Client = new S3Client({});
  const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  return {
    db: dynamoDb({ client: docClient, table: env.TABLE, clock: systemClock2 }),
    ssm: {
      async getParameter(name) {
        const r = await ssmClient.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
        const value = r.Parameter?.Value;
        if (typeof value !== "string") throw new Error("parameter has no value");
        return value;
      }
    },
    s3: {
      async getObject(bucket, key) {
        const r = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return Buffer.from(await r.Body.transformToByteArray());
      },
      async deleteObject(bucket, key) {
        await s3Client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      }
    },
    // The public Bluesky AppView, no token (bsky.mjs).
    bsky: publicAppView(),
    // Added by the tasks that use them (AI jobs, OpenAI, OAuth).
    lambda: null,
    openai: null,
    oauth: null,
    clock: systemClock2,
    random: (n) => randomBytes(n),
    env
  };
}
function createHandler(makePlatform) {
  let platform;
  return async function handler2(event) {
    platform ??= makePlatform();
    if (event?.requestContext?.http) return toUrlResult(await platform.handle(fromUrlEvent(event)));
    if (typeof event?.worker === "string") await platform.work(event);
  };
}
var handler = createHandler(() => createPlatform(awsDeps(process.env)));
export {
  createHandler,
  createPlatform,
  handler
};
