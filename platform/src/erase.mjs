// DELETE /_platform/v1/me: everything this app holds about the signed-in
// player, gone, and the session ended.
//
// eraseAll deletes, in this order:
//   1. every object under the player's media/<app>/<sha256(did)[:16]>/
//   2. the player's partition (playerPk): store values, account, moots, hidden
//      moots, posts, jobs, gens, motifs, media items and the session pointers
//   3. every session of this player in this app, found by those pointers
//      (sk session#<sha256(cookie)>, written at login next to the session)
// Sessions go last, so a failure part way leaves the player signed in to try
// again; any failure is 503.
//
// Two things in the partition are never deleted: the day's meter
// (meter#day#*) and the running-job lock (lock#ai). They hold no content, they
// expire on their own (3 days, 10 minutes), and erasing them would let a
// player reset the day's caps or start a second job by deleting their data.
// They are left in place (not deleted and then restored), so no erase, however
// it overlaps another or fails, can reset them.
//
// An AI job running during the erase writes nothing back: the worker's end
// needs its job item, and when the item is gone it undoes what it wrote (ai.mjs).
//
// Shared per-moot images (media.mjs) are not the player's data: the app's
// shared partition (app#<app>/shared) and its objects under
// media/<app>/shared/ stay, for every other player whose list has that moot.
// The player's own media# items that point at them go with the partition.
// Only purge-app.mjs and purge-shared.mjs delete shared images (they are kept, see media.mjs).
import { LOCK_SK } from "./ai.mjs";
import { SESSION_COOKIE, playerPk, sessionPk } from "./app.mjs";
import { failure } from "./http.mjs";
import { mediaDir } from "./media.mjs";

const SESSION_PTR_PREFIX = "session#";
// A function, not a constant: app.mjs and this module import each other.
const clearCookie = () => `${SESSION_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
// What an erase leaves in the partition (see the header). A function for the same reason.
const kept = (sk) => sk.startsWith("meter#day#") || sk.startsWith(LOCK_SK);

/** The pointer a login writes in the player's partition: its sk is the session's pk. */
export const sessionPointer = (app, did, cookie, expiresAt) => ({ pk: playerPk(app, did), sk: sessionPk(cookie), expires_at: expiresAt });

/**
 * Erase one player in one app (see the header). `bucket` is the apps bucket;
 * `cookie` is the caller's own session, ended even if its pointer is missing.
 * Returns counts. Throws on any failure.
 */
export async function eraseAll(db, s3, app, did, { bucket, cookie } = {}) {
  if (!bucket) throw new Error("no bucket");
  const pk = playerPk(app, did);
  const dir = mediaDir(app, did);

  const pointers = await db.query(pk, { skPrefix: SESSION_PTR_PREFIX });

  let objects = 0;
  for (const key of await s3.listObjects(bucket, dir)) {
    if (!key.startsWith(dir)) continue;
    await s3.deleteObject(bucket, key);
    objects++;
  }

  const items = await db.deletePartition(pk, { keep: kept });

  const sessions = new Set(pointers.map((p) => p.sk));
  if (typeof cookie === "string" && cookie !== "" && cookie.length <= 512) sessions.add(sessionPk(cookie));
  for (const spk of sessions) {
    const s = await db.get(spk, "session");
    // Only this player's sessions in this app, whatever a pointer says.
    if (s && s.app === app && s.did === did) await db.delete(spk, "session");
  }
  return { items, objects, sessions: sessions.size };
}

async function deleteMe(req, deps) {
  if (!deps.env?.BUCKET) return failure(503, "platform unavailable");
  try {
    await eraseAll(deps.db, deps.s3, req.app, req.player.did, { bucket: deps.env.BUCKET, cookie: req.cookies?.[SESSION_COOKIE] });
  } catch {
    return failure(503, "platform unavailable");
  }
  return { status: 204, headers: { "clear-site-data": '"cache"' }, cookies: [clearCookie()] };
}

/** Registers DELETE /_platform/v1/me (signed-in, state-changing). */
export function registerErase(platform) {
  platform.route("DELETE", "/_platform/v1/me", deleteMe, { auth: true });
}
