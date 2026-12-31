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
  // Live data (plans/live-data.md Ruling 4, and plans/live-data-switch.md). Three optional keys, all read here, none able to
  // refuse the config: live data must not be able to take down login and the store for every other app.
  //   data_apps     the apps data is switched on for by name (absent: none)
  //   data_registry true: also every app whose registry manifest names the source (absent or false: only data_apps)
  //   data_deny     apps data is refused for, whatever else says (absent: none); beats data_apps and data_registry
  // A data_apps or data_deny that is not an array of distinct valid app names (at most 64 each), a data_registry that is
  // not a boolean, or any other top-level key starting with "data" (a typo), switches live data OFF for every app (data_apps_ok false: the data gate answers 503) and keeps the rest
  // of the config. A malformed value is never read as "on".
  let dataApps = [];
  let dataDeny = [];
  let dataRegistry = false;
  let dataAppsOk = true;
  const nameList = (d) => Array.isArray(d) && d.length <= MAX_DATA_APPS && d.every((n) => typeof n === "string" && NAME_RE.test(n)) && new Set(d).size === d.length;
  if (c.data_apps !== undefined) (nameList(c.data_apps) ? (dataApps = c.data_apps) : (dataAppsOk = false));
  if (c.data_deny !== undefined) (nameList(c.data_deny) ? (dataDeny = c.data_deny) : (dataAppsOk = false));
  if (c.data_registry !== undefined) (typeof c.data_registry === "boolean" ? (dataRegistry = c.data_registry) : (dataAppsOk = false));
  // A top-level key that looks like a data switch but is not one (data_denny, Data_registry, dataDeny, data.deny, " data_deny") is a typo in an off
  // switch or an on switch: read as neither, data is off for everyone until it is fixed.
  for (const k of Object.keys(c)) if (TYPO_KEY.test(k) && !DATA_KEYS.has(k)) dataAppsOk = false;
  return {
    platform_enabled: c.platform_enabled,
    apps,
    data_apps: Object.freeze(dataAppsOk ? [...dataApps] : []),
    data_deny: Object.freeze(dataAppsOk ? [...dataDeny] : []),
    data_registry: dataRegistry && dataAppsOk,
    data_apps_ok: dataAppsOk,
  };
}

const MAX_DATA_APPS = 64;
const DATA_KEYS = new Set(["data_apps", "data_registry", "data_deny"]);
// Anything that looks like a try at a data switch: "data", "deny" or "registry" anywhere in the key, whatever the case or the
// blanks and look-alike characters around it (no \s: JavaScript's and Terraform's differ). No legitimate key has any of them.
const TYPO_KEY = /data|deny|registry/i;

/**
 * Why live data is or is not on for an app, as one of: "platform_disabled" (platform_enabled false),
 * "app_disabled" (the app is enabled:false in the config), "data_config_bad" (a data key was malformed: data is off for
 * every app and the gate answers 503), "denied" (the app is in data_deny), "ok" (the app is in data_apps), "registry"
 * (data_registry is on and the app is not named: the gate goes on only if the app's registry manifest names the source),
 * "not_listed" (neither).
 * Checked in that order, which is the order the data gate answers 503, 410, 503, 403, then goes on.
 */
export function dataStatus(config, name) {
  if (config?.platform_enabled !== true) return "platform_disabled";
  const key = entryKey(config.apps ?? {}, name);
  if (key !== null && config.apps[key].enabled === false) return "app_disabled";
  if (config.data_apps_ok === false) return "data_config_bad";
  if (Array.isArray(config.data_deny) && config.data_deny.includes(name)) return "denied";
  if (Array.isArray(config.data_apps) && config.data_apps.includes(name)) return "ok";
  if (config.data_registry === true) return "registry";
  return "not_listed";
}

/** True when the config alone switches live data on for the app (by name, not denied). "registry" is not enough by itself. */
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

// An app the config names, without a cap of its own, gets the ceiling: one household budget holds for all of them, and a
// per-app number is only for lowering it. A cap that isn't a number is 0, and so is every cap of an app the config doesn't name.
const CAP_KEYS = new Set(["ai_usd_per_app_month", "ai_usd_per_player_day"]);
const capOf = (caps, key, ceiling) => {
  const v = caps?.[key];
  if (caps && Object.keys(caps).some((k) => !CAP_KEYS.has(k))) return 0; // a misspelled cap was meant to lower something
  if (caps && v === undefined) return ceiling;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(v, ceiling) : 0;
};

// The entry that holds for every app the config doesn't name: who may play, and what it may spend.
export const DEFAULT_APP = "default";
// Apps that never take it: without an entry of their own they invite no one. `interview` files builds in Nathan's name.
const OWN_ENTRY_ONLY = new Set(["interview"]);

// The entry that holds for an app: its own, else `default`, else none (null).
function entryKey(apps, name) {
  if (Object.hasOwn(apps, name)) return name;
  return !OWN_ENTRY_ONLY.has(name) && Object.hasOwn(apps, DEFAULT_APP) ? DEFAULT_APP : null;
}

/**
 * One app's settings: its own entry, else the `default` entry, else on, inviting no one and spending nothing.
 * `audience_key` is the app whose stored audience holds (audience.mjs): one list serves every app on the default.
 */
export function appSettings(config, name) {
  const key = entryKey(config.apps, name);
  const a = key === null ? null : config.apps[key];
  return {
    audience_key: key ?? name,
    enabled: a ? a.enabled === true : true,
    allowlist: new Set(a?.allowlist_dids ?? []),
    // AI jobs at once per player: the config's `ai_slots` (a whole number 1 to the ceiling; anything else is 1,
    // the old one-at-a-time), or DEFAULT_AI_SLOTS when the config says nothing.
    ai_slots: a?.ai_slots === undefined ? DEFAULT_AI_SLOTS : Number.isInteger(a.ai_slots) && a.ai_slots >= 1 ? Math.min(a.ai_slots, CEILINGS.ai_slots_per_player) : 1,
    // The audience Nathan's config names, if any (audience.mjs adds the stored people to the allowlist).
    audience: a?.audience ?? null,
    caps: {
      app_month_usd: capOf(a ? (a.caps ?? {}) : null, "ai_usd_per_app_month", CEILINGS.app_month_usd),
      player_day_usd: capOf(a ? (a.caps ?? {}) : null, "ai_usd_per_player_day", CEILINGS.player_day_usd),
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
