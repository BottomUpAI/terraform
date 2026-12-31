// The request core. Every /_platform/* request passes these checks, in this
// order, before any route runs:
//
//   1. X-Origin-Verify is the origin secret (constant time)   else 403; secret unreadable 503
//   2. the config reads and the platform flag is on           else 503
//   3. x-akmon-app names an app with a valid registry entry   else 404
//   4. the app is enabled                                     else 410
//   5. a state-changing call comes from the app's own page    else 403
//   6. an auth route has a live session for this app, and its
//      DID is still on the app's allowlist                     else 401
//   7. 120 requests a minute per player; 10 logins per IP     else 429
//
// The function URL is reachable without CloudFront, so nothing in the request
// is trusted until the origin secret matches: x-akmon-app is set by CloudFront
// from the host, and only CloudFront knows the secret. Any check that can't
// be made (SSM, S3 or the Db failing) refuses the request.
//
// The platform's own calls are registered at the end of createPlatform
// (auth.mjs: the OAuth documents, login, callback, /v1/me and logout;
// bsky.mjs: GET /v1/bsky/moots and /v1/bsky/posts, POST
// /v1/bsky/moots/:ref/hide, DELETE /v1/bsky/moots/hidden; ai.mjs: POST /v1/ai/run,
// GET /v1/ai/jobs/:id, GET /v1/ai/budget and the "ai" worker; media.mjs:
// GET /v1/media/:id; store.mjs: GET /v1/store, GET, PUT and DELETE
// /v1/store/:key; erase.mjs: DELETE /v1/me). Later tasks add calls with .route(method, pattern, fn, { auth, mutating })
// and AI job workers with .worker(name, fn). A route gets
// fn(req, deps) with req = { method, path, query, headers, cookies, body, ip,
// app, manifest, settings, config, player, params } (player is { did, pk,
// handle } on auth routes, else null) and returns { status, body?, headers?,
// cookies? }.
import { createHash, timingSafeEqual } from "node:crypto";
import { performance } from "node:perf_hooks";
import { NAME_RE, appSettings, loadConfig, loadManifest } from "./config.mjs";
import { registerAi } from "./ai.mjs";
import { loadAudience, refreshAudiences, withAudience } from "./audience.mjs";
import { registerAuth } from "./auth.mjs";
import { registerBsky } from "./bsky.mjs";
import { registerErase } from "./erase.mjs";
import { registerInterview } from "./interview.mjs";
import { isBusy } from "./db.mjs";
import { busy, failure, respond } from "./http.mjs";
import { log, setLogKey } from "./log.mjs";
import { registerMedia } from "./media.mjs";
import { LOGIN_IP_PER_MINUTE, PLAYER_PER_MINUTE, allow, rateKey } from "./ratelimit.mjs";
import { registerStore } from "./store.mjs";
import { registerSuggest } from "./suggest.mjs";

export const SESSION_COOKIE = "__Host-akmon_session";
export const LOGIN_PATH = "/_platform/v1/auth/login";
const SECRET_CACHE_SECONDS = 60;
const SAFE_METHODS = new Set(["GET", "HEAD"]);
// Outcomes a route may name for its log line: the ones the CloudWatch metric filters count (apps.tf).
const COUNTED_OUTCOMES = new Set(["login_refused", "login_allowed"]);

const sha256 = (s) => createHash("sha256").update(s).digest();

/** The partition that holds everything one player has in one app. */
export const playerPk = (app, did) => `app#${app}/player#${did}`;

/**
 * The partition of an app's shared per-moot images (ai.mjs, media.mjs). No
 * player's partition can be it: theirs end in /player#<did>, this in /shared.
 */
export const sharedPk = (app) => `app#${app}/shared`;

/** Where a session lives: keyed by a hash of the cookie, so the Db never holds the cookie itself. */
export const sessionPk = (cookie) => `session#${sha256(cookie).toString("hex")}`;

function sameSecret(given, secret) {
  if (typeof given !== "string" || given === "") return false;
  return timingSafeEqual(sha256(given), sha256(secret));
}

// "/_platform/v1/store/:key" -> ["_platform", "v1", "store", ":key"]
const segments = (path) => path.split("/").slice(1);

function matchPattern(parts, path) {
  const got = segments(path);
  if (got.length !== parts.length) return null;
  const params = Object.create(null);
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

export function createPlatform(deps) {
  const { db, s3, ssm, clock, env } = deps;
  const routes = [];
  const workers = new Map();
  let secretCache = null; // { value, at }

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

  // A live session for this app whose DID is still on the app's allowlist.
  async function session(req, app, settings) {
    const cookie = req.cookies?.[SESSION_COOKIE];
    if (typeof cookie !== "string" || cookie === "" || cookie.length > 512) return null;
    const s = await db.get(sessionPk(cookie), "session");
    if (!s || s.app !== app || typeof s.did !== "string" || s.did === "") return null;
    // A session without an expiry is not a session.
    if (typeof s.expires_at !== "number" || s.expires_at <= clock.now()) return null;
    // Taking a player off the allowlist ends their sessions at once.
    if (!settings.allowlist.has(s.did)) return null;
    return { did: s.did, pk: playerPk(app, s.did), handle: s.handle };
  }

  // Checks 1-7, then the route. `entry` collects what the request log may say.
  async function run(req, entry) {
    const secret = await originSecret();
    setLogKey(secret);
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

    let settings = appSettings(config, app);
    if (!settings.enabled) return failure(410, "closed");
    // The stored audience (audience.mjs) joins the allowlist; if it can't be read, nobody is let in.
    if (settings.audience) {
      try {
        settings = withAudience(settings, settings.audience, await loadAudience(db, clock, settings.audience_key));
      } catch {
        entry.reason = "store_failed";
        return failure(503, "platform unavailable");
      }
    }

    const found = findRoute(req.method, req.path);
    const route = found?.route;
    if (!SAFE_METHODS.has(req.method) || route?.mutating) {
      if (!env.DOMAIN) return failure(503, "platform unavailable");
      // A form post (interview.mjs, which must work with no script) cannot add X-Platform; it still needs the exact Origin.
      if (req.headers.origin !== `https://${app}.${env.DOMAIN}` || (req.headers["x-platform"] !== "1" && !route?.form)) {
        return failure(403, "forbidden");
      }
    }

    let player = null;
    try {
      if (route?.auth) {
        player = await session(req, app, settings);
        // "optional": the route answers a visitor who is not signed in (the sign-in page) itself.
        if (!player && route.auth !== "optional") return failure(401, "not signed in");
        if (player) {
          entry.did = player.did;
          if (!(await allow(db, clock, rateKey("player", player.pk, secret), PLAYER_PER_MINUTE))) {
            return failure(429, "too many requests");
          }
        }
      }
      // On the path, not the route, so the limit holds whatever serves it.
      if (req.method === "GET" && req.path === LOGIN_PATH) {
        if (!req.ip) return failure(503, "platform unavailable");
        if (!(await allow(db, clock, rateKey("ip", req.ip, secret), LOGIN_IP_PER_MINUTE))) {
          return failure(429, "too many requests");
        }
      }
    } catch (err) {
      // Two requests of one player at one instant can conflict on the counter and still fail after
      // the db's retries; that is "busy", not a broken platform.
      if (isBusy(err)) {
        entry.reason = "store_busy";
        return busy();
      }
      entry.reason = "store_failed";
      return failure(503, "platform unavailable");
    }

    if (!found) return failure(404, "not found");
    if (found.wrongMethod) return failure(405, "method not allowed");
    entry.call = `${route.method} ${route.pattern}`;
    let out;
    try {
      // `limit` counts one request against a named per-minute counter (the secret stays here).
      const limit = (kind, value, max) => allow(db, clock, rateKey(kind, value, secret), max);
      out = await route.fn({ ...req, app, manifest, settings, config, player, params: found.params, limit }, deps);
    } catch {
      entry.outcome = "error";
      return failure(500, "internal error");
    }
    if (!Number.isInteger(out?.status) || out.status < 200 || out.status > 599) {
      entry.outcome = "error";
      return failure(500, "internal error");
    }
    // A route may say why it failed, as a code from log.mjs's REASONS (never sent to the page).
    if (typeof out.reason === "string") entry.reason = out.reason;
    // Likewise a fixed outcome the metric filters count (apps.tf).
    if (COUNTED_OUTCOMES.has(out.outcome)) entry.outcome = out.outcome;
    return respond(out);
  }

  const platform = {
    route(method, pattern, fn, { auth = false, mutating = false, form = false } = {}) {
      const m = String(method).toUpperCase();
      if (typeof pattern !== "string" || !pattern.startsWith("/_platform/")) throw new Error(`route ${pattern}: must start with /_platform/`);
      if (typeof fn !== "function") throw new Error(`route ${m} ${pattern}: needs a function`);
      if (routes.some((r) => r.method === m && r.pattern === pattern)) throw new Error(`route ${m} ${pattern}: already registered`);
      // A method that changes state always gets the Origin check, whatever the option says.
      routes.push({ method: m, pattern, parts: segments(pattern), fn, auth: auth === true || auth === "optional" ? auth : false, form: form === true, mutating: mutating === true || !SAFE_METHODS.has(m) });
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
        at: new Date(clock.now() * 1000).toISOString(),
        app: entry.app,
        did: entry.did,
        call: entry.call,
        status: res.status,
        ms: Math.round(performance.now() - started),
        outcome: entry.outcome,
        reason: entry.reason,
      });
      return res;
    },

    // The scheduled refresh of the audiences, and an attended one ({ app, accept }): audience.mjs.
    async audiences(opts) {
      return refreshAudiences(deps, opts);
    },

    // Events the platform sends itself (AI jobs, Task 9). An unknown worker is logged and dropped;
    // a failed one is logged and not retried.
    async work(event) {
      setLogKey(await originSecret());
      const fn = workers.get(event?.worker);
      if (!fn) return log({ at: new Date(clock.now() * 1000).toISOString(), outcome: "unknown worker" });
      try {
        await fn(event, deps);
      } catch {
        log({ at: new Date(clock.now() * 1000).toISOString(), call: `worker ${event.worker}`, outcome: event.worker === "ai" ? "ai_failed" : "error", did: event.did });
      }
    },
  };

  // The platform's own calls.
  registerAuth(platform);
  registerSuggest(platform);
  registerBsky(platform);
  registerAi(platform);
  registerMedia(platform);
  registerStore(platform);
  registerErase(platform);
  registerInterview(platform);
  return platform;
}
