// Images in and out of the platform.
//
// In: a moot's avatar, read for the motif step (ai.mjs) and, for a recipe
// with reference "avatar", as the image input of the edit call. It goes to
// OpenAI (it is public Bluesky data) and is never stored or logged.
// avatarReader() reads only https://cdn.bsky.app/, follows a redirect only to
// that host (at most 3 hops), wants an image content-type, stops at 2 MB
// counted as the bytes arrive, and gives up after 10 s.
//
//   avatars.get(url) -> { bytes: Buffer, type: "image/jpeg" | ... }   throws on anything else
//
// Out: generated PNGs, one per image job, kept per player per app:
//   S3   media/<app>/<sha256(did)[:16]>/<id>.png
//   Db   <playerPk> / media#<id>   { ref, key, recipe, stored_at, expires_at }
// `ref` is the moot's ref, or "-" for a recipe whose input isn't a moot
// (bsky.mjs dropStale deletes a dropped moot's media by it). The item lives
// 30 days from last use. The bucket's lifecycle deletes media/ objects 31 days
// after they were written, so a use that finds the object older than a day
// copies it onto itself to restart that clock: the object then outlives the
// item (31 days from at most a day before the use, against 30 from the use).
// That is at most one copy per object per day.
//
// Shared per-moot images (a recipe with shared: true, see ai.mjs) are kept
// once per app, not per player:
//   S3   media/<app>/shared/<sha256(sharedSk)[:32]>.png
//   Db   <sharedPk(app)> / <sharedSk>   { status, job, media_key, created_at, stored_at?, expires_at }
//   sharedSk = shared#<recipe>#<rh16>#<sha256(moot did)[:16]>#<cid>
// rh16 is ai.mjs's hash of the recipe (template_hash plus the image model and
// quality); cid is the avatar's CID from its CDN URL (avatarCid), "u" and
// sha256(the URL)[:16] for an avatar whose CID can't be read, or "none".
// The item is "pending" (the job making it, for LOCK_SECONDS) or "done" (30
// days from last use, the object refreshed by the same copy-onto-itself rule).
// Under media/, so the bucket's 31-day lifecycle, the Lambda's media/* access
// and purge-app's sweep of media/<app>/ cover it. A player's own folder is 16
// hex characters, never "shared", so DELETE /me (which empties
// media/<app>/<sha256(did)[:16]>/) and dropStale (which deletes only under it)
// never touch a shared object. A player who has a shared image holds their own
// media#<id> item for it, { ref, key, shared: <sharedSk>, recipe, stored_at,
// expires_at }, and loses only that item when they erase, drop or hide the moot.
//
// GET /_platform/v1/media/<id> answers the PNG, only to the player whose
// partition holds media#<id> in this app, and only when that item's key is
// theirs: under their own folder, or, for a shared item, exactly the shared
// object of its sharedSk in this app, with the moot's ref still resolving in
// the player's own list now (bsky.mjs resolveRef: blocked, hidden and dropped
// moots don't) to the moot whose sha256(did)[:16] is in that sharedSk.
// Anything else is 404. ?size=small answers a copy of at most 384 px, drawn again from the pixels (no marks): see thumb.mjs.
import { createHash } from "node:crypto";
import { sharedPk } from "./app.mjs";
import { resolveRef } from "./bsky.mjs";
import { failure, readCapped } from "./http.mjs";
import { shrinkPng } from "./thumb.mjs";

export const AVATAR_HOST = "cdn.bsky.app";
export const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
// A Lambda function URL answer is at most 6 MB, and base64 adds a third.
export const MAX_MEDIA_BYTES = 4 * 1024 * 1024;
export const MEDIA_RETAIN_SECONDS = 30 * 86400;
export const MEDIA_COPY_AFTER_SECONDS = 86400;
export const MEDIA_ID_RE = /^[0-9a-f]{32}$/;
const AVATAR_TIMEOUT_MS = 10_000;
const MAX_HOPS = 3;
// The image types OpenAI's vision input takes.
const AVATAR_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const sha16 = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** The player's own media folder in one app. */
export const mediaDir = (app, did) => `media/${app}/${sha16(did)}/`;
export const mediaKey = (app, did, id) => `${mediaDir(app, did)}${id}.png`;
export const mediaSk = (id) => `media#${id}`;

// A sharedSk, with its did hash in group 3.
export const SHARED_SK_RE = /^shared#([a-z0-9_-]{1,32})#([0-9a-f]{16})#([0-9a-f]{16})#([a-z0-9]{8,128}|none)$/;
const CID_RE = /^[a-z0-9]{8,128}$/;
// The CDN's image path: /img/<kind>/plain/<did>/<cid>@<format>.
const CDN_PATH_RE = /^\/img\/[a-z_]{1,32}\/plain\/([^/]{1,256})\/([^/@]{1,256})@[a-z]{1,8}$/;

/**
 * The avatar part of a sharedSk: the CID from the avatar's CDN URL; for an
 * avatar URL whose CID can't be read (another shape, another DID), "u" and
 * sha256(the URL)[:16], so a changed avatar still makes a new image (a real
 * CID is multibase base32, starting "b"); "none" when there is no avatar.
 */
export function avatarCid(url, did) {
  if (typeof url !== "string" || url === "") return "none";
  const unread = `u${sha16(url)}`;
  let u;
  try {
    u = new URL(url);
  } catch {
    return unread;
  }
  if (u.protocol !== "https:" || u.hostname !== AVATAR_HOST || u.port !== "" || u.search !== "") return unread;
  const m = CDN_PATH_RE.exec(u.pathname);
  if (!m || m[1] !== did || !CID_RE.test(m[2])) return unread;
  return m[2];
}

/** The key of a shared image in its app's shared partition (see the header). */
export const sharedSk = ({ recipe, recipeHash, did, cid }) => `shared#${recipe}#${recipeHash}#${sha16(did)}#${cid}`;
/** The shared folder of one app: never a player's (theirs are 16 hex characters). */
export const sharedDir = (app) => `media/${app}/shared/`;
export const sharedMediaKey = (app, sk) => `${sharedDir(app)}${createHash("sha256").update(sk).digest("hex").slice(0, 32)}.png`;

// An https URL on the Bluesky CDN, with no user, password or port, or null.
function cdnUrl(raw, base) {
  let u;
  try {
    u = new URL(raw, base);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.hostname !== AVATAR_HOST || u.port !== "" || u.username !== "" || u.password !== "") return null;
  return u;
}

/** The real avatar reader (see the header). */
export function avatarReader({ fetch = globalThis.fetch, timeoutMs = AVATAR_TIMEOUT_MS, maxBytes = MAX_AVATAR_BYTES } = {}) {
  return {
    async get(url) {
      if (typeof url !== "string") throw new Error("not a Bluesky CDN image");
      let u = cdnUrl(url);
      const signal = AbortSignal.timeout(timeoutMs);
      for (let hop = 0; hop <= MAX_HOPS; hop++) {
        if (!u) throw new Error("not a Bluesky CDN image");
        const res = await fetch(u.href, { method: "GET", headers: { accept: "image/*" }, redirect: "manual", signal });
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel().catch(() => {});
          const loc = res.headers.get("location");
          u = loc ? cdnUrl(loc, u) : null;
          continue;
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          throw new Error(`avatar answered ${res.status}`);
        }
        const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
        if (!AVATAR_TYPES.has(type)) {
          await res.body?.cancel().catch(() => {});
          throw new Error("avatar is not an image");
        }
        const bytes = await readCapped(res, maxBytes);
        if (bytes.length === 0) throw new Error("empty avatar");
        return { bytes, type };
      }
      throw new Error("too many redirects");
    },
  };
}

/** True when `buf` is a PNG the platform will keep and serve. */
export const isPng = (buf) => Buffer.isBuffer(buf) && buf.length > PNG_SIGNATURE.length && buf.length <= MAX_MEDIA_BYTES && buf.subarray(0, 8).equals(PNG_SIGNATURE);

/** Store a job's PNG: the object first, then the item that points at it. */
export async function storeMedia({ db, s3, clock, env }, { app, did, pk, id, ref, recipe, png }) {
  if (!env.BUCKET) throw new Error("no bucket");
  const key = mediaKey(app, did, id);
  await s3.putObject(env.BUCKET, key, png, "image/png");
  const now = clock.now();
  await db.put({ pk, sk: mediaSk(id), ref, key, recipe, stored_at: now, expires_at: now + MEDIA_RETAIN_SECONDS });
  return key;
}

// The object behind an item, copied onto itself when the item's stored_at is
// over a day old. -> the stored_at to keep, or null when the object is gone.
async function touchObject({ s3, clock, env }, item) {
  const now = clock.now();
  const storedAt = Number.isFinite(item.stored_at) ? item.stored_at : 0;
  if (now - storedAt <= MEDIA_COPY_AFTER_SECONDS) return storedAt;
  if (!env.BUCKET) throw new Error("no bucket");
  try {
    await s3.copyObject(env.BUCKET, item.key);
  } catch (err) {
    if (err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404) return null;
    throw err;
  }
  return now;
}

/** Store a shared job's PNG at its shared object key (the shared item is ai.mjs's to write). -> the key. */
export async function storeSharedMedia({ s3, env }, { app, sk, png }) {
  if (!env.BUCKET) throw new Error("no bucket");
  const key = sharedMediaKey(app, sk);
  await s3.putObject(env.BUCKET, key, png, "image/png");
  return key;
}

/**
 * A use of stored media: its item lives until `until`, and an object older
 * than a day is copied onto itself. false when the item or the object is
 * gone (the caller makes it again); any other failure throws.
 */
export async function refreshMedia(deps, pk, id, until) {
  const item = await deps.db.get(pk, mediaSk(id));
  if (!item || typeof item.key !== "string") return false;
  const storedAt = await touchObject(deps, item);
  if (storedAt === null) return false;
  await deps.db.put({ ...item, stored_at: storedAt, expires_at: until });
  return true;
}

/**
 * A use of a shared image: the same rule as refreshMedia, for the shared item
 * `sk` of `app`. -> the refreshed item when it is done and its object is
 * there, else null. A done item whose object is gone is deleted, so the next
 * run can make it again; any other failure throws.
 */
export async function refreshShared(deps, app, sk, until) {
  const pk = sharedPk(app);
  const item = await deps.db.get(pk, sk);
  if (item?.status !== "done" || item.media_key !== sharedMediaKey(app, sk)) return null;
  const storedAt = await touchObject(deps, { ...item, key: item.media_key });
  if (storedAt === null) {
    await deps.db.delete(pk, sk);
    return null;
  }
  const out = { ...item, stored_at: storedAt, expires_at: until };
  await deps.db.put(out);
  return out;
}

// What a browser may keep of a picture: this player's own browser only (private), 36 hours (to the next evening), not immutable.
// Short on purpose: a refused picture (hidden, blocked, erased) can still show from the browser's copy until it ends, so a page must not keep paths of its own. An id's picture does not change: an id is one job's, its object is written once, and a shared object is only
// written again after it was lost, which can't happen while a media# item of any player still points at it (their
// 30 days run from a use, and a use also renews the object). Hiding, erasing and signing out refuse the id here
// (404 or 401, never kept: failure() says no-store), and the page only learns an id from /ai/run, which refuses too.
// The edge must pass this header on: build.tf's /_platform/v1/media/* behavior (the rest of /_platform/* says no-store).
export const MEDIA_CACHE = "private, max-age=129600";

async function getMedia(req, deps) {
  const id = req.params.id;
  if (!MEDIA_ID_RE.test(id)) return failure(404, "not found");
  // ?size=small: a copy of at most 384 px (thumb.mjs) for lists and play; the original is what is saved.
  if (req.query.size !== undefined && req.query.size !== "small") return failure(400, "bad request");
  const item = await deps.db.get(req.player.pk, mediaSk(id));
  if (!item) return failure(404, "not found");
  if (item.shared !== undefined) {
    // A shared image: its own shared object in this app, for a moot still in the player's list.
    const m = typeof item.shared === "string" ? SHARED_SK_RE.exec(item.shared) : null;
    if (!m || item.key !== sharedMediaKey(req.app, item.shared)) return failure(404, "not found");
    const moot = await resolveRef(deps.db, req.player.pk, item.ref);
    if (!moot || typeof moot.did !== "string" || sha16(moot.did) !== m[3]) return failure(404, "not found");
  } else if (item.key !== mediaKey(req.app, req.player.did, id)) {
    // The key must be this player's own, in this app, whatever the item says.
    return failure(404, "not found");
  }
  if (!deps.env.BUCKET) return failure(503, "platform unavailable");
  let png;
  try {
    png = await deps.s3.getObject(deps.env.BUCKET, item.key);
  } catch (err) {
    if (err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404) return failure(404, "not found");
    return failure(503, "platform unavailable");
  }
  return { status: 200, headers: { "content-type": "image/png", "cache-control": MEDIA_CACHE }, body: (req.query.size && shrinkPng(png)) || png };
}

/** Registers GET /_platform/v1/media/:id (a signed-in call). */
export function registerMedia(platform) {
  platform.route("GET", "/_platform/v1/media/:id", getMedia, { auth: true });
}
