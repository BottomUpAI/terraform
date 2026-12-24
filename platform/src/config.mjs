// The platform's config (SSM /apps/config) and the app registry
// (registry/<name>.json in the apps bucket). Both are cached for 60 s per warm
// Lambda. A config that can't be read or has the wrong shape is null. A
// registry entry that is missing or invalid is null; any other failed registry
// read throws. Neither a null nor a failure is cached, so every caller fails
// closed and the next request tries again.
//
// ssm.getParameter(name) -> string and s3.getObject(bucket, key) -> Buffer are
// the small adapters handler.mjs builds over the AWS SDK; both throw on failure.
import { parseAudience } from "./audience.mjs";
import { MAX_MANIFEST_BYTES, validateManifest } from "./manifest.mjs";

// The public, fixed ceilings (the same as apps_ceilings in apps.tf). Config can
// lower a cap, never raise it past these.
export const CEILINGS = Object.freeze({
  month_usd: 100,
  app_month_usd: 100,
  player_day_usd: 5,
  images_per_player_day: 100,
  texts_per_player_day: 200,
  // AI jobs one player may have running at once, the most any app's config can set (ai.mjs).
  ai_slots_per_player: 4,
  // AI jobs running at once across every player and app: each is a worker holding one of the Lambda's
  // reserved concurrent executions (apps.tf: 25), and page requests need the rest (test/load.test.mjs).
  ai_jobs_at_once: 16,
});
// What an app gets when its config doesn't say: three at once, under the ceiling.
export const DEFAULT_AI_SLOTS = 3;

export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/;
const CACHE_SECONDS = 60;
const systemClock = { now: () => Math.floor(Date.now() / 1000) };

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

// Cached values are shared by every request, so no caller may change one.
function deepFreeze(v) {
  if (typeof v === "object" && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

// One cache per client, so each warm Lambda (one client) keeps its own and
// tests (a fresh fake each) never share one.
const caches = new WeakMap();
export async function cachedRead(client, key, clock, read) {
  let cache = caches.get(client);
  if (!cache) caches.set(client, (cache = new Map()));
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
  if (!isObject(c) || typeof c.platform_enabled !== "boolean" || !isObject(c.apps)) return null;
  const apps = {};
  for (const [name, a] of Object.entries(c.apps)) {
    if (!NAME_RE.test(name) || !isObject(a) || typeof a.enabled !== "boolean") return null;
    if (!Array.isArray(a.allowlist_dids) || !a.allowlist_dids.every((d) => typeof d === "string")) return null;
    if (a.caps !== undefined && (!isObject(a.caps) || !Object.values(a.caps).every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0))) {
      return null;
    }
    // An audience that doesn't parse refuses the whole config (503), never a silent "no audience":
    // a block list that was typed wrong must not be ignored.
    const audience = a.audience === undefined ? undefined : parseAudience(a.audience);
    if (audience === null) return null;
    apps[name] = { enabled: a.enabled, allowlist_dids: [...a.allowlist_dids], caps: { ...(a.caps ?? {}) }, ...(audience ? { audience } : {}), ...(a.ai_slots !== undefined ? { ai_slots: a.ai_slots } : {}) };
  }
  // The apps Nathan has switched live data on for (plans/live-data.md, Ruling 4). Absent means none. Anything but an
  // array of distinct valid app names (at most 64) switches live data off for everyone (data_apps [] and
  // data_apps_ok false: the data gate answers 503) but never refuses the config: live data must not be able to
  // take down login and the store for every other app.
  let dataApps = [];
  let dataAppsOk = true;
  if (c.data_apps !== undefined) {
    const d = c.data_apps;
    if (!Array.isArray(d) || d.length > MAX_DATA_APPS || !d.every((n) => typeof n === "string" && NAME_RE.test(n)) || new Set(d).size !== d.length) {
      dataAppsOk = false;
    } else {
      dataApps = d;
    }
  }
  return { platform_enabled: c.platform_enabled, apps, data_apps: Object.freeze([...dataApps]), data_apps_ok: dataAppsOk };
}

const MAX_DATA_APPS = 64;

/**
 * Why live data is or is not on for an app, as one of: "ok", "platform_disabled" (platform_enabled false),
 * "app_disabled" (the app is enabled:false in the config), "data_config_bad" (data_apps was malformed: data is off
 * for every app and the gate answers 503), "not_listed" (the app is not in data_apps).
 * Checked in that order, which is the order the data gate answers 503, 410, 503, 403.
 */
export function dataStatus(config, name) {
  if (config?.platform_enabled !== true) return "platform_disabled";
  if (Object.hasOwn(config.apps ?? {}, name) && config.apps[name].enabled === false) return "app_disabled";
  if (config.data_apps_ok === false) return "data_config_bad";
  if (!Array.isArray(config.data_apps) || !config.data_apps.includes(name)) return "not_listed";
  return "ok";
}

/** True when live data is on for the app: platform on, app not disabled, app in data_apps. */
export const dataEnabledFor = (config, name) => dataStatus(config, name) === "ok";

/** The config, or null when it can't be read or has the wrong shape. */
export async function loadConfig(ssm, clock, param = process.env.CONFIG_PARAM) {
  return cachedRead(ssm, `config:${param}`, clock, async () => {
    if (!param) return null;
    try {
      return checkConfig(JSON.parse(await ssm.getParameter(param)));
    } catch {
      return null;
    }
  });
}

const capOf = (caps, key, ceiling) => {
  const v = caps?.[key];
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(v, ceiling) : 0;
};

/** One app's settings. An app the config doesn't name is on, invites no one and may spend nothing. */
export function appSettings(config, name) {
  const a = Object.hasOwn(config.apps, name) ? config.apps[name] : null;
  return {
    enabled: a ? a.enabled === true : true,
    allowlist: new Set(a?.allowlist_dids ?? []),
    // AI jobs at once per player: the config's `ai_slots` (a whole number 1 to the ceiling; anything else is 1,
    // the old one-at-a-time), or DEFAULT_AI_SLOTS when the config says nothing.
    ai_slots: a?.ai_slots === undefined ? DEFAULT_AI_SLOTS : Number.isInteger(a.ai_slots) && a.ai_slots >= 1 ? Math.min(a.ai_slots, CEILINGS.ai_slots_per_player) : 1,
    // The audience Nathan's config names, if any (audience.mjs adds the stored people to the allowlist).
    audience: a?.audience ?? null,
    caps: {
      app_month_usd: capOf(a?.caps, "ai_usd_per_app_month", CEILINGS.app_month_usd),
      player_day_usd: capOf(a?.caps, "ai_usd_per_player_day", CEILINGS.player_day_usd),
    },
  };
}

// S3 says NoSuchKey (404) for a key that isn't there, since the role may list the bucket.
const isMissing = (err) => err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404;

/**
 * The app's validated manifest from the registry, or null when the app has no
 * entry (NoSuchKey) or its entry is oversize, unparseable or invalid (404).
 * Any other read failure (throttle, outage, access denied) throws, so the
 * caller answers 503; a failure is never cached.
 */
export async function loadManifest(s3, name, clock = systemClock, bucket = process.env.BUCKET) {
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
