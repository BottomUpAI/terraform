// The per-player store: small JSON values an app keeps for each player, with
// versions so an app's revisions and rollbacks can change their shape.
//
//   GET    /_platform/v1/store          -> { key: value } of the visible values
//   GET    /_platform/v1/store/<key>    -> the visible value, or 404
//   PUT    /_platform/v1/store/<key>    -> 200 { ok: true }; the body is the JSON value
//   DELETE /_platform/v1/store/<key>    -> 204
//
// Items, in the player's partition (playerPk):
//   store#<key>#v<NNNN>   { value, bytes, expires_at }
// `value` is the JSON text as the page sent it, `bytes` its UTF-8 length and
// NNNN the store_version that wrote it, zero-padded. Keys are KEY_RE.
//
// Visible: the highest version v with store_since <= v <= store_version (the
// manifest's). A PUT writes at store_version. A DELETE removes the visible
// version only, so under `migrate` an older value in the window shows through
// again. A version outside the window is hidden: below store_since (a `reset`)
// or above store_version (a rollback across a bump). Any read that sees a
// hidden one lowers its expiry to 30 days from then (never raises it), so
// moving the window back within 30 days brings it back. A visible value read
// or written lives 90 days more (refreshed at most once a day).
//
// Limits: KEY_RE (400), 64 KB a value (413), 200 keys and 1 MB per player per
// app (413), counted from the player's store# items on every PUT, at every
// version, not from a counter that could drift. Two PUTs at once can both pass
// the count and land together, so a player can end up past 1 MB or 200 keys
// by what those PUTs carried; each is at most 64 KB, and every later PUT is
// refused until the player is back under. Any Db failure is 503.
import { failure, respond } from "./http.mjs";

export const KEY_RE = /^[a-z0-9_-]{1,64}$/;
export const MAX_VALUE_BYTES = 64 * 1024;
export const MAX_KEYS = 200;
export const MAX_PLAYER_BYTES = 1024 * 1024;
export const IDLE_SECONDS = 90 * 86400;
export const HIDDEN_SECONDS = 30 * 86400;
// A visible value's expiry is moved on at most once a day.
const REFRESH_AFTER_SECONDS = 86400;
const PREFIX = "store#";
const SK_RE = /^store#([a-z0-9_-]{1,64})#v(\d{4})$/;

export const storeSk = (key, version) => `${PREFIX}${key}#v${String(version).padStart(4, "0")}`;

// { key, version } from a store sk, or null.
function parseSk(sk) {
  const m = SK_RE.exec(sk);
  return m ? { key: m[1], version: Number(m[2]) } : null;
}

const uses = (manifest, what) => Array.isArray(manifest?.uses) && manifest.uses.includes(what);

// The manifest's window, or null for an app without a store.
function windowOf(manifest) {
  if (!uses(manifest, "store")) return null;
  const { store_since: since, store_version: version } = manifest;
  if (!Number.isInteger(since) || !Number.isInteger(version) || since < 1 || since > version) return null;
  return { since, version };
}

/**
 * The player's store items (all of them, or one key's), each with its key and
 * version. Items outside the window have their expiry lowered to 30 days; the
 * visible ones are returned as a Map key -> item.
 */
async function read({ db, clock }, pk, win, key) {
  const items = await db.query(pk, { skPrefix: key ? `${PREFIX}${key}#v` : PREFIX });
  const now = clock.now();
  const all = [];
  const visible = new Map();
  for (const it of items) {
    const id = parseSk(it.sk);
    if (!id || typeof it.value !== "string") continue;
    const item = { ...it, ...id };
    all.push(item);
    if (id.version > win.version || id.version < win.since) {
      if (!(typeof it.expires_at === "number" && it.expires_at <= now + HIDDEN_SECONDS)) {
        await db.addWithCaps([{ pk, sk: it.sk, set: { expires_at: now + HIDDEN_SECONDS }, exists: true }]);
      }
    } else {
      const best = visible.get(id.key);
      if (!best || id.version > best.version) visible.set(id.key, item);
    }
  }
  return { all, visible };
}

// A visible value was used: 90 more days, written at most once a day.
async function touch({ db, clock }, pk, item) {
  const until = clock.now() + IDLE_SECONDS;
  if (typeof item.expires_at === "number" && item.expires_at > until - REFRESH_AFTER_SECONDS) return;
  await db.addWithCaps([{ pk, sk: item.sk, set: { expires_at: until }, exists: true }]);
}

/** The version of the player's visible data: the highest visible version, 0 when nothing is visible. */
export async function dataVersion(deps, pk, manifest) {
  const win = windowOf(manifest);
  if (!win) return 0;
  const { visible } = await read(deps, pk, win);
  let v = 0;
  for (const it of visible.values()) v = Math.max(v, it.version);
  return v;
}

const json = (status, text) => respond({ status, body: text, headers: { "content-type": "application/json" } });

function parseValue(body) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
    JSON.parse(text);
    return text;
  } catch {
    return null;
  }
}

// Each route: the app must use the store, and any Db failure is 503.
const route = (fn) => async (req, deps) => {
  const win = windowOf(req.manifest);
  if (!win) return failure(403, "forbidden");
  if (req.params?.key !== undefined && !KEY_RE.test(req.params.key)) return failure(400, "bad key");
  try {
    return await fn(req, deps, win);
  } catch {
    return failure(503, "platform unavailable");
  }
};

async function getAll(req, deps, win) {
  const pk = req.player.pk;
  const { visible } = await read(deps, pk, win);
  const entries = [];
  for (const [key, item] of [...visible.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    await touch(deps, pk, item);
    entries.push([key, JSON.parse(item.value)]);
  }
  // fromEntries makes each key its own property, "__proto__" included.
  return { status: 200, body: Object.fromEntries(entries) };
}

async function getOne(req, deps, win) {
  const pk = req.player.pk;
  const item = (await read(deps, pk, win, req.params.key)).visible.get(req.params.key);
  if (!item) return failure(404, "not found");
  await touch(deps, pk, item);
  return json(200, item.value);
}

async function putOne(req, deps, win) {
  const { key } = req.params;
  if (req.body.length > MAX_VALUE_BYTES) return failure(413, "value too large");
  const value = parseValue(req.body);
  if (value === null) return failure(400, "the value isn't JSON");
  const bytes = Buffer.byteLength(value);
  const pk = req.player.pk;
  const sk = storeSk(key, win.version);
  // Counted from what is stored, every version included.
  const { all } = await read(deps, pk, win);
  const keys = new Set(all.map((it) => it.key));
  if (!keys.has(key) && keys.size >= MAX_KEYS) return failure(413, "too many keys");
  let total = bytes;
  for (const it of all) if (it.sk !== sk) total += Buffer.byteLength(it.value);
  if (total > MAX_PLAYER_BYTES) return failure(413, "store full");
  await deps.db.put({ pk, sk, value, bytes, expires_at: deps.clock.now() + IDLE_SECONDS });
  return { status: 200, body: { ok: true } };
}

async function deleteOne(req, deps, win) {
  const pk = req.player.pk;
  const item = (await read(deps, pk, win, req.params.key)).visible.get(req.params.key);
  if (item) await deps.db.delete(pk, item.sk);
  return { status: 204 };
}

/** Registers the store calls (signed-in; PUT and DELETE are state-changing). */
export function registerStore(platform) {
  platform.route("GET", "/_platform/v1/store", route(getAll), { auth: true });
  platform.route("GET", "/_platform/v1/store/:key", route(getOne), { auth: true });
  platform.route("PUT", "/_platform/v1/store/:key", route(putOne), { auth: true });
  platform.route("DELETE", "/_platform/v1/store/:key", route(deleteOne), { auth: true });
}
