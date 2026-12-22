// Images in and out of the platform.
//
// In: a moot's avatar, read for the motif step (ai.mjs) and never stored or
// logged. avatarReader() reads only https://cdn.bsky.app/, follows a redirect
// only to that host (at most 3 hops), wants an image content-type, stops at
// 2 MB counted as the bytes arrive, and gives up after 10 s.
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
// GET /_platform/v1/media/<id> answers the PNG, only to the player whose
// partition holds media#<id> in this app; anything else is 404.
import { createHash } from "node:crypto";
import { failure, readCapped } from "./http.mjs";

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

/**
 * A use of stored media: its item lives until `until`, and an object older
 * than a day is copied onto itself. false when the item or the object is
 * gone (the caller makes it again); any other failure throws.
 */
export async function refreshMedia({ db, s3, clock, env }, pk, id, until) {
  const item = await db.get(pk, mediaSk(id));
  if (!item || typeof item.key !== "string") return false;
  const now = clock.now();
  let storedAt = Number.isFinite(item.stored_at) ? item.stored_at : 0;
  if (now - storedAt > MEDIA_COPY_AFTER_SECONDS) {
    if (!env.BUCKET) throw new Error("no bucket");
    try {
      await s3.copyObject(env.BUCKET, item.key);
    } catch (err) {
      if (err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404) return false;
      throw err;
    }
    storedAt = now;
  }
  await db.put({ ...item, stored_at: storedAt, expires_at: until });
  return true;
}

async function getMedia(req, deps) {
  const id = req.params.id;
  if (!MEDIA_ID_RE.test(id)) return failure(404, "not found");
  const item = await deps.db.get(req.player.pk, mediaSk(id));
  // The key must be this player's own, in this app, whatever the item says.
  if (!item || item.key !== mediaKey(req.app, req.player.did, id)) return failure(404, "not found");
  if (!deps.env.BUCKET) return failure(503, "platform unavailable");
  let png;
  try {
    png = await deps.s3.getObject(deps.env.BUCKET, item.key);
  } catch (err) {
    if (err?.name === "NoSuchKey" || err?.$metadata?.httpStatusCode === 404) return failure(404, "not found");
    return failure(503, "platform unavailable");
  }
  return { status: 200, headers: { "content-type": "image/png", "cache-control": "private, max-age=3600" }, body: png };
}

/** Registers GET /_platform/v1/media/:id (a signed-in call). */
export function registerMedia(platform) {
  platform.route("GET", "/_platform/v1/media/:id", getMedia, { auth: true });
}
